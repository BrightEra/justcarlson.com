import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema, Sink, Stream } from "effect";
import * as Stdio from "effect/Stdio";
import {
  MAX_LOG_LINES,
  escapeShellSingleQuoted,
  formatVaultMessage,
  parseDotenv,
  parseHookInput,
  runSessionStart,
} from "./session-start.mts";

const HookOutputSchema = Schema.Struct({
  hookSpecificOutput: Schema.Struct({
    hookEventName: Schema.Literal("SessionStart"),
    additionalContext: Schema.String,
  }),
});
const decodeHookOutput = Schema.decodeUnknownSync(Schema.fromJsonString(HookOutputSchema));

const BUNDLE_PATH = resolve(".claude/hooks/session-start.mjs");

const decodeChunk = (chunk: string | Uint8Array): string =>
  typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);

const makeCapturedStdio = (stdinText: string) => {
  const stdoutChunks: Array<string> = [];
  const stderrChunks: Array<string> = [];
  const layer = Stdio.layerTest({
    stdin: Stream.make(new TextEncoder().encode(stdinText)),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          stdoutChunks.push(decodeChunk(chunk));
        }),
      ),
    stderr: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          stderrChunks.push(decodeChunk(chunk));
        }),
      ),
  });
  return {
    layer,
    getStdout: () => stdoutChunks.join(""),
    getStderr: () => stderrChunks.join(""),
  };
};

const withTempDir = <A, E, R>(
  use: (dir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "session-start-test-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

const BasePlatformLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("parseDotenv", () => {
  it.effect(
    "parses comments, export prefixes, quotes, inline comments, empty, and duplicates",
    () =>
      Effect.sync(() => {
        const content = [
          "# leading comment",
          "  # indented comment",
          "",
          "SIMPLE=hello",
          "export EXPORTED=world",
          "SPACED = trimmed value ",
          "INLINE=val # strip me",
          "HASH_URL=https://example.com#frag",
          "ONLY_COMMENT=#strip all",
          "SINGLE='single # keep \\'quoted\\' \\\\slash'",
          'DOUBLE="line1\\nline2\\t\\"hi\\"\\\\$DOLLAR # keep"',
          'MULTI="alpha\nbeta"',
          "EMPTY=",
          "BARE_KEY",
          "123INVALID=skip",
          "DUPE=first\r",
          "DUPE=second\r",
        ].join("\n");

        assert.deepStrictEqual(parseDotenv(content), [
          ["SIMPLE", "hello"],
          ["EXPORTED", "world"],
          ["SPACED", "trimmed value"],
          ["INLINE", "val"],
          ["HASH_URL", "https://example.com#frag"],
          ["ONLY_COMMENT", ""],
          ["SINGLE", "single # keep 'quoted' \\slash"],
          ["DOUBLE", 'line1\nline2\t"hi"\\$DOLLAR # keep'],
          ["MULTI", "alpha\nbeta"],
          ["EMPTY", ""],
          ["DUPE", "second"],
        ]);
      }),
  );

  it.effect("escapes single quotes for POSIX single-quoted export lines", () =>
    Effect.sync(() => {
      assert.strictEqual(escapeShellSingleQuoted("a'b'c"), `a'"'"'b'"'"'c`);
    }),
  );
});

describe("parseHookInput", () => {
  it.effect("treats empty, malformed, empty-object, and non-object JSON as Empty", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(parseHookInput(""), { _tag: "Empty" });
      assert.deepStrictEqual(parseHookInput("   \n"), { _tag: "Empty" });
      assert.deepStrictEqual(parseHookInput("{invalid"), { _tag: "Empty" });
      assert.deepStrictEqual(parseHookInput("{}"), { _tag: "Empty" });
      assert.deepStrictEqual(parseHookInput("[1, 2, 3]"), { _tag: "Empty" });
      assert.deepStrictEqual(parseHookInput("null"), { _tag: "Empty" });
      assert.deepStrictEqual(parseHookInput('"text"'), { _tag: "Empty" });
    }),
  );

  it.effect("extracts source, session_id, and pretty JSON from objects", () =>
    Effect.sync(() => {
      const parsed = parseHookInput('{"source":"resume","session_id":"abc-123"}');
      assert.deepStrictEqual(parsed, {
        _tag: "Parsed",
        source: "resume",
        sessionId: "abc-123",
        prettyJson: '{\n  "source": "resume",\n  "session_id": "abc-123"\n}',
      });
    }),
  );

  it.effect("formats scalar source/session_id and falls back to unknown for non-scalars", () =>
    Effect.sync(() => {
      const parsed = parseHookInput('{"source":42,"session_id":true}');
      assert.deepStrictEqual(parsed, {
        _tag: "Parsed",
        source: "42",
        sessionId: "true",
        prettyJson: '{\n  "source": 42,\n  "session_id": true\n}',
      });

      const nullField = parseHookInput('{"source":null}');
      assert.deepStrictEqual(nullField, {
        _tag: "Parsed",
        source: "unknown",
        sessionId: "unknown",
        prettyJson: '{\n  "source": null\n}',
      });
    }),
  );
});

describe("formatVaultMessage", () => {
  it.effect("renders every VaultStatus variant exhaustively", () =>
    Effect.sync(() => {
      assert.strictEqual(
        formatVaultMessage({ _tag: "NotConfigured" }),
        "No vault configured. Run /blog:install to set up publishing.",
      );
      assert.strictEqual(
        formatVaultMessage({ _tag: "PathNotFound", vaultPath: "/missing" }),
        "Vault path configured but not found: /missing",
      );
      assert.strictEqual(
        formatVaultMessage({ _tag: "Ready", vaultPath: "/v", publishedCount: 3 }),
        "Ready: 3 post(s) with Published status. Run /blog:publish to continue.",
      );
      assert.strictEqual(
        formatVaultMessage({ _tag: "Empty", vaultPath: "/v" }),
        "Vault connected. No posts ready to publish.",
      );
      assert.strictEqual(
        formatVaultMessage({ _tag: "ConfigError", message: "bad json" }),
        "Error reading vault config: bad json",
      );
      assert.strictEqual(
        formatVaultMessage({ _tag: "CheckError", message: "eacces" }),
        "Error checking vault: eacces",
      );
    }),
  );
});

describe("runSessionStart", () => {
  it.effect(
    "loads .env into CLAUDE_ENV_FILE, counts Published posts without symlink loops, and rotates logs",
    () =>
      withTempDir((root) =>
        Effect.gen(function* () {
          const projectDir = join(root, "project");
          const scriptDir = join(root, "hooks");
          const vaultDir = join(root, "vault");
          const envFile = join(root, "claude-env.sh");
          const logFile = join(scriptDir, "session_start.log");

          yield* Effect.promise(async () => {
            await mkdir(join(projectDir, ".claude"), { recursive: true });
            await mkdir(scriptDir, { recursive: true });
            await mkdir(join(vaultDir, "nested"), { recursive: true });
            await writeFile(
              join(projectDir, ".env"),
              [
                "API_KEY=alpha",
                'export QUOTE_VAL="it\'s #1"',
                "INLINE=ok # comment",
                "EMPTY=",
                "BARE_KEY",
              ].join("\n"),
              "utf8",
            );
            await writeFile(
              join(projectDir, ".claude", "settings.local.json"),
              JSON.stringify({ obsidianVaultPath: vaultDir }),
              "utf8",
            );
            await writeFile(
              join(vaultDir, "one.md"),
              "---\ntitle: One\nstatus:\n  - Published\n---\n",
              "utf8",
            );
            await writeFile(
              join(vaultDir, "nested", "two.md"),
              "---\ntitle: Two\nstatus:\n  - published\n---\n",
              "utf8",
            );
            await writeFile(
              join(vaultDir, "nested", "draft.md"),
              "---\ntitle: Draft\nstatus:\n  - Draft\n---\n",
              "utf8",
            );
            await writeFile(join(vaultDir, "ignored.txt"), "status:\n  - Published\n", "utf8");
            await symlink(vaultDir, join(vaultDir, "loop"));
            await writeFile(envFile, "", "utf8");
            const oldLog = Array.from({ length: MAX_LOG_LINES + 100 }, (_, i) => `old-${i}`).join(
              "\n",
            );
            await writeFile(logFile, `${oldLog}\n`, "utf8");
          });

          const stdio = makeCapturedStdio('{"source":"startup","session_id":"sess-42"}');
          yield* runSessionStart({
            env: { CLAUDE_PROJECT_DIR: projectDir, CLAUDE_ENV_FILE: envFile },
            cwd: root,
            scriptDir,
          }).pipe(Effect.provide(Layer.mergeAll(BasePlatformLayer, stdio.layer)));

          const output = decodeHookOutput(stdio.getStdout().trim());
          assert.strictEqual(output.hookSpecificOutput.hookEventName, "SessionStart");
          assert.strictEqual(
            output.hookSpecificOutput.additionalContext,
            "SessionStart hook ran (source: startup). Loaded environment variables: API_KEY, QUOTE_VAL, INLINE, EMPTY Ready: 2 post(s) with Published status. Run /blog:publish to continue.",
          );

          const envContent = yield* Effect.promise(() => readFile(envFile, "utf8"));
          assert.strictEqual(
            envContent,
            [
              "export API_KEY='alpha'",
              `export QUOTE_VAL='it'"'"'s #1'`,
              "export INLINE='ok'",
              "export EMPTY=''",
              "",
            ].join("\n"),
          );

          const logContent = yield* Effect.promise(() => readFile(logFile, "utf8"));
          assert.isFalse(logContent.includes("old-0\n"));
          assert.isTrue(logContent.includes("old-599"));
          assert.isTrue(logContent.includes("SessionStart Complete!"));
          assert.isTrue(stdio.getStderr().includes("Published posts: 2"));
        }),
      ),
  );

  it.effect(
    "handles missing env file, malformed stdin, malformed settings, and missing vault path",
    () =>
      withTempDir((root) =>
        Effect.gen(function* () {
          const projectDir = join(root, "project");
          const scriptDir = join(root, "hooks");
          const missingVault = join(root, "does-not-exist");

          yield* Effect.promise(async () => {
            await mkdir(join(projectDir, ".claude"), { recursive: true });
            await mkdir(scriptDir, { recursive: true });
            await writeFile(join(projectDir, ".env"), "SHOULD_NOT_LOAD=1\n", "utf8");
            await writeFile(
              join(projectDir, ".claude", "settings.local.json"),
              "{not valid json",
              "utf8",
            );
          });

          const badConfigStdio = makeCapturedStdio("{bad");
          yield* runSessionStart({
            env: { CLAUDE_PROJECT_DIR: projectDir, CLAUDE_ENV_FILE: "" },
            cwd: root,
            scriptDir,
          }).pipe(Effect.provide(Layer.mergeAll(BasePlatformLayer, badConfigStdio.layer)));

          const badConfigOutput = decodeHookOutput(badConfigStdio.getStdout().trim());
          assert.isTrue(
            badConfigOutput.hookSpecificOutput.additionalContext.startsWith(
              "SessionStart hook ran (source: unknown). Error reading vault config:",
            ),
          );

          yield* Effect.promise(() =>
            writeFile(
              join(projectDir, ".claude", "settings.local.json"),
              JSON.stringify({ obsidianVaultPath: missingVault }),
              "utf8",
            ),
          );
          const missingVaultStdio = makeCapturedStdio('{"source":"compact","session_id":"s-2"}');
          yield* runSessionStart({
            env: { CLAUDE_PROJECT_DIR: projectDir },
            cwd: root,
            scriptDir,
          }).pipe(Effect.provide(Layer.mergeAll(BasePlatformLayer, missingVaultStdio.layer)));

          const missingVaultOutput = decodeHookOutput(missingVaultStdio.getStdout().trim());
          assert.strictEqual(
            missingVaultOutput.hookSpecificOutput.additionalContext,
            `SessionStart hook ran (source: compact). Vault path configured but not found: ${missingVault}`,
          );

          const emptyVault = join(root, "empty-vault");
          yield* Effect.promise(async () => {
            await mkdir(emptyVault, { recursive: true });
            await writeFile(
              join(projectDir, ".claude", "settings.local.json"),
              JSON.stringify({ obsidianVaultPath: emptyVault }),
              "utf8",
            );
          });
          const emptyVaultStdio = makeCapturedStdio('{"source":"clear"}');
          yield* runSessionStart({
            env: { CLAUDE_PROJECT_DIR: projectDir },
            cwd: root,
            scriptDir,
          }).pipe(Effect.provide(Layer.mergeAll(BasePlatformLayer, emptyVaultStdio.layer)));

          const emptyVaultOutput = decodeHookOutput(emptyVaultStdio.getStdout().trim());
          assert.strictEqual(
            emptyVaultOutput.hookSpecificOutput.additionalContext,
            "SessionStart hook ran (source: clear). Vault connected. No posts ready to publish.",
          );
        }),
      ),
  );

  it.effect(
    "runs standalone bundled .mjs from cwd=/ with empty HOME, cleared NODE_PATH, and no node_modules",
    () =>
      withTempDir((root) =>
        Effect.promise(async () => {
          const standaloneDir = join(root, "bin");
          const projectDir = join(root, "proj");
          const envFile = join(root, "env.sh");
          const bundleCopy = join(standaloneDir, "session-start.mjs");

          await mkdir(standaloneDir, { recursive: true });
          await mkdir(projectDir, { recursive: true });
          await cp(BUNDLE_PATH, bundleCopy);
          await writeFile(join(projectDir, ".env"), "HOOK_OK=yes\n", "utf8");
          await writeFile(envFile, "", "utf8");

          const result = spawnSync(bundleCopy, [], {
            input: '{"source":"startup","session_id":"standalone"}',
            cwd: "/",
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              HOME: "",
              NODE_PATH: "",
              CLAUDE_PROJECT_DIR: projectDir,
              CLAUDE_ENV_FILE: envFile,
            },
          });

          assert.strictEqual(result.status, 0);
          const output = decodeHookOutput(result.stdout.trim());
          assert.strictEqual(
            output.hookSpecificOutput.additionalContext,
            "SessionStart hook ran (source: startup). Loaded environment variables: HOOK_OK No vault configured. Run /blog:install to set up publishing.",
          );
          const writtenEnv = await readFile(envFile, "utf8");
          assert.strictEqual(writtenEnv, "export HOOK_OK='yes'\n");
        }),
      ),
  );
});
