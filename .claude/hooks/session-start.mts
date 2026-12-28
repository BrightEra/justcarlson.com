#!/usr/bin/env node
/**
 * Claude Code SessionStart Hook: Environment & Vault Status
 *
 * Triggered by: Session start, resume, clear, or compact
 * Purpose: Load environment variables from .env file into CLAUDE_ENV_FILE
 *          and report Obsidian vault status with published post count.
 */
import { realpathSync } from "node:fs";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import {
  Cause,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Match,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
  Stream,
} from "effect";
import { Stdio } from "effect/Stdio";

export const MAX_LOG_LINES = 500;
const SEPARATOR = "=".repeat(60);
const RULE = "-".repeat(60);
const PUBLISHED_STATUS_PATTERN = /status:\s*\n\s*-\s*published/i;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const INLINE_COMMENT_PATTERN = /\s+#/;
const EXPORT_PREFIX_PATTERN = /^export[ \t]+/;

const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const UnknownRecordJsonSchema = Schema.fromJsonString(UnknownRecordSchema);
const UnknownRecordPrettyJsonSchema = Schema.fromJsonString(UnknownRecordSchema, { space: 2 });

const VaultConfigSchema = Schema.Struct({
  obsidianVaultPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const VaultConfigJsonSchema = Schema.fromJsonString(VaultConfigSchema);

const HookOutputSchema = Schema.Struct({
  hookSpecificOutput: Schema.Struct({
    hookEventName: Schema.Literal("SessionStart"),
    additionalContext: Schema.String,
  }),
});
const HookOutputJsonSchema = Schema.fromJsonString(HookOutputSchema);
const HookOutputPrettyJsonSchema = Schema.fromJsonString(HookOutputSchema, { space: 2 });

const decodeUnknownRecord = Schema.decodeUnknownResult(UnknownRecordJsonSchema);
const encodeUnknownRecordPretty = Schema.encodeSync(UnknownRecordPrettyJsonSchema);
const decodeVaultConfig = Schema.decodeUnknownEffect(VaultConfigJsonSchema);
const encodeHookOutput = Schema.encodeSync(HookOutputJsonSchema);
const encodeHookOutputPretty = Schema.encodeSync(HookOutputPrettyJsonSchema);

export type HookInput =
  | { readonly _tag: "Empty" }
  | {
      readonly _tag: "Parsed";
      readonly source: string;
      readonly sessionId: string;
      readonly prettyJson: string;
    };

export type DotenvOutcome =
  | { readonly _tag: "NoEnvFile" }
  | { readonly _tag: "MissingDotenv"; readonly path: string }
  | { readonly _tag: "Loaded"; readonly path: string; readonly keys: ReadonlyArray<string> }
  | { readonly _tag: "Failed"; readonly path: string; readonly message: string };

export type VaultStatus =
  | { readonly _tag: "NotConfigured" }
  | { readonly _tag: "PathNotFound"; readonly vaultPath: string }
  | { readonly _tag: "Ready"; readonly vaultPath: string; readonly publishedCount: number }
  | { readonly _tag: "Empty"; readonly vaultPath: string }
  | { readonly _tag: "ConfigError"; readonly message: string }
  | { readonly _tag: "CheckError"; readonly message: string };

export type SessionStartOptions = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly scriptDir: string;
};

class HookIoFailure extends Schema.TaggedError<HookIoFailure>()("HookIoFailure", {
  message: Schema.String,
}) {}

class VaultConfigFailure extends Schema.TaggedError<VaultConfigFailure>()("VaultConfigFailure", {
  message: Schema.String,
}) {}

const isHorizontalWhitespace = (ch: string): boolean => ch === " " || ch === "\t";

const isLineBreak = (ch: string): boolean => ch === "\n" || ch === "\r";

const skipToNextLine = (content: string, start: number): number => {
  let i = start;
  while (i < content.length && content[i] !== "\n") {
    i += 1;
  }
  return i < content.length ? i + 1 : i;
};

const skipHorizontalWhitespace = (content: string, start: number): number => {
  let i = start;
  while (i < content.length && isHorizontalWhitespace(content[i] ?? "")) {
    i += 1;
  }
  return i;
};

const parseSingleQuoted = (content: string, start: number): readonly [string, number] => {
  let value = "";
  let i = start;
  while (i < content.length) {
    const ch = content[i] ?? "";
    if (ch === "\\" && i + 1 < content.length) {
      const next = content[i + 1] ?? "";
      if (next === "'" || next === "\\") {
        value += next;
        i += 2;
        continue;
      }
    }
    if (ch === "'") {
      return [value, skipToNextLine(content, i + 1)];
    }
    value += ch;
    i += 1;
  }
  return [value, i];
};

const DOUBLE_QUOTE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ['"', '"'],
  ["\\", "\\"],
  ["$", "$"],
]);

const unescapeDoubleQuoted = (next: string): string =>
  DOUBLE_QUOTE_ESCAPES.get(next) ?? `\\${next}`;

const parseDoubleQuoted = (content: string, start: number): readonly [string, number] => {
  let value = "";
  let i = start;
  while (i < content.length) {
    const ch = content[i] ?? "";
    if (ch === "\\" && i + 1 < content.length) {
      const next = content[i + 1] ?? "";
      value += unescapeDoubleQuoted(next);
      i += 2;
      continue;
    }
    if (ch === '"') {
      return [value, skipToNextLine(content, i + 1)];
    }
    value += ch;
    i += 1;
  }
  return [value, i];
};

const parseUnquoted = (content: string, start: number): readonly [string, number] => {
  let i = start;
  while (i < content.length && !isLineBreak(content[i] ?? "")) {
    i += 1;
  }
  const raw = content.slice(start, i);
  const trimmedStart = raw.trimStart();
  const value = trimmedStart.startsWith("#")
    ? ""
    : (() => {
        const match = INLINE_COMMENT_PATTERN.exec(raw);
        const withoutComment = Predicate.isNotNull(match) ? raw.slice(0, match.index) : raw;
        return withoutComment.trim();
      })();
  return [value, skipToNextLine(content, i)];
};

/**
 * Pure parser for .env files supporting comments, optional `export `,
 * single/double quotes (including multiline and basic escapes), CRLF,
 * inline `#` comments preceded by whitespace, empty values, and last-wins keys.
 */
export const parseDotenv = (content: string): ReadonlyArray<readonly [string, string]> => {
  const entries = new Map<string, string>();
  let i = 0;

  while (i < content.length) {
    const ch = content[i] ?? "";
    if (isHorizontalWhitespace(ch) || isLineBreak(ch)) {
      i += 1;
      continue;
    }
    if (ch === "#") {
      i = skipToNextLine(content, i);
      continue;
    }

    let lineEnd = i;
    while (lineEnd < content.length && !isLineBreak(content[lineEnd] ?? "")) {
      lineEnd += 1;
    }

    const eqIndex = content.indexOf("=", i);
    if (eqIndex === -1 || eqIndex >= lineEnd) {
      i = skipToNextLine(content, lineEnd);
      continue;
    }

    const rawKey = content.slice(i, eqIndex).replace(EXPORT_PREFIX_PATTERN, "").trim();
    if (!ENV_KEY_PATTERN.test(rawKey)) {
      i = skipToNextLine(content, lineEnd);
      continue;
    }

    const valueStart = skipHorizontalWhitespace(content, eqIndex + 1);
    if (valueStart >= content.length || isLineBreak(content[valueStart] ?? "")) {
      entries.set(rawKey, "");
      i = skipToNextLine(content, valueStart);
      continue;
    }

    const quote = content[valueStart] ?? "";
    const [parsedValue, nextIndex] =
      quote === "'"
        ? parseSingleQuoted(content, valueStart + 1)
        : quote === '"'
          ? parseDoubleQuoted(content, valueStart + 1)
          : parseUnquoted(content, valueStart);

    entries.set(rawKey, parsedValue);
    i = nextIndex;
  }

  return Array.from(entries.entries());
};

export const escapeShellSingleQuoted = (value: string): string => value.replaceAll("'", "'\"'\"'");

const splitLines = (text: string): ReadonlyArray<string> => {
  if (text.length === 0) return [];
  const normalized = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n") || text.endsWith("\r")
      ? text.slice(0, -1)
      : text;
  return normalized.split(/\r?\n|\r/);
};

const formatFieldValue = (record: Readonly<Record<string, unknown>>, key: string): string => {
  if (!Object.hasOwn(record, key)) return "unknown";
  const value = record[key];
  if (Predicate.isString(value)) return value;
  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return `${value}`;
  return "unknown";
};

export const parseHookInput = (rawStdin: string): HookInput => {
  if (rawStdin.trim().length === 0) return { _tag: "Empty" };
  return Result.match(decodeUnknownRecord(rawStdin), {
    onFailure: () => ({ _tag: "Empty" }),
    onSuccess: (record) => {
      if (Object.keys(record).length === 0) {
        return { _tag: "Empty" };
      }
      return {
        _tag: "Parsed",
        source: formatFieldValue(record, "source"),
        sessionId: formatFieldValue(record, "session_id"),
        prettyJson: encodeUnknownRecordPretty(record),
      };
    },
  });
};

const getHookInputSource = (input: HookInput): string =>
  Match.value(input).pipe(
    Match.tag("Empty", () => "unknown"),
    Match.tag("Parsed", (parsed) => parsed.source),
    Match.exhaustive,
  );

const getHookInputSessionId = (input: HookInput): string =>
  Match.value(input).pipe(
    Match.tag("Empty", () => "unknown"),
    Match.tag("Parsed", (parsed) => parsed.sessionId),
    Match.exhaustive,
  );

const getHookInputPrettyJson = (input: HookInput): string =>
  Match.value(input).pipe(
    Match.tag("Empty", () => "{}"),
    Match.tag("Parsed", (parsed) => parsed.prettyJson),
    Match.exhaustive,
  );

export const formatVaultMessage = (status: VaultStatus): string =>
  Match.value(status).pipe(
    Match.tag(
      "NotConfigured",
      () => "No vault configured. Run /blog:install to set up publishing.",
    ),
    Match.tag(
      "PathNotFound",
      ({ vaultPath }) => `Vault path configured but not found: ${vaultPath}`,
    ),
    Match.tag(
      "Ready",
      ({ publishedCount }) =>
        `Ready: ${publishedCount} post(s) with Published status. Run /blog:publish to continue.`,
    ),
    Match.tag("Empty", () => "Vault connected. No posts ready to publish."),
    Match.tag("ConfigError", ({ message }) => `Error reading vault config: ${message}`),
    Match.tag("CheckError", ({ message }) => `Error checking vault: ${message}`),
    Match.exhaustive,
  );

const rotateLog = Effect.fnUntraced(function* (logPath: string, maxLines: number = MAX_LOG_LINES) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(logPath).pipe(Effect.catch(() => Effect.succeed(false)));
  if (!exists) return;

  yield* Effect.gen(function* () {
    const text = yield* fs.readFileString(logPath);
    const lines = splitLines(text);
    if (lines.length > maxLines) {
      yield* fs.writeFileString(logPath, `${lines.slice(-maxLines).join("\n")}\n`);
    }
  }).pipe(Effect.catch(() => Effect.void));
});

const appendLogLine = Effect.fnUntraced(function* (logPath: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(logPath, content, { flag: "a" }).pipe(Effect.catch(() => Effect.void));
});

const writeStdout = Effect.fnUntraced(function* (text: string) {
  const stdio = yield* Stdio;
  yield* Stream.make(text).pipe(Stream.run(stdio.stdout({ endOnDone: false })));
});

const writeStderr = Effect.fnUntraced(function* (text: string) {
  const stdio = yield* Stdio;
  yield* Stream.make(text).pipe(
    Stream.run(stdio.stderr({ endOnDone: false })),
    Effect.catch(() => Effect.void),
  );
});

const makeLogger = Effect.fnUntraced(function* (logPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* DateTime.now;
  const timestamp = DateTime.formatIso(now);

  yield* fs
    .makeDirectory(path.dirname(logPath), { recursive: true })
    .pipe(Effect.catch(() => Effect.void));
  yield* appendLogLine(
    logPath,
    `\n${SEPARATOR}\n=== SessionStart Hook: ${timestamp} ===\n${SEPARATOR}\n`,
  );

  const log = Effect.fnUntraced(function* (message: string) {
    const line = `${message}\n`;
    yield* writeStderr(line);
    yield* appendLogLine(logPath, line);
  });

  const complete = Effect.fnUntraced(function* () {
    const completedAt = DateTime.formatIso(yield* DateTime.now);
    yield* appendLogLine(logPath, `\n=== SessionStart Hook Completed: ${completedAt} ===\n`);
  });

  return { log, complete };
});

const countPublishedPosts = (
  vaultPath: string,
): Effect.Effect<number, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* fs
      .readDirectoryEntries(vaultPath)
      .pipe(Effect.catch(() => Effect.succeed([])));

    let count = 0;
    for (const entry of entries) {
      const fullPath = path.join(vaultPath, entry.name);
      if (entry.type === "Directory") {
        count += yield* countPublishedPosts(fullPath);
        continue;
      }
      if (!entry.name.endsWith(".md")) {
        continue;
      }
      const isFile =
        entry.type === "File"
          ? true
          : entry.type === "SymbolicLink" || entry.type === "Unknown"
            ? yield* fs.stat(fullPath).pipe(
                Effect.map((info) => info.type === "File"),
                Effect.catch(() => Effect.succeed(false)),
              )
            : false;
      if (!isFile) {
        continue;
      }
      const matches = yield* fs.readFileString(fullPath, "utf-8").pipe(
        Effect.map((content) => PUBLISHED_STATUS_PATTERN.test(content)),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (matches) {
        count += 1;
      }
    }
    return count;
  });

const loadDotenv = Effect.fnUntraced(function* (
  projectDir: string,
  envFilePath: Option.Option<string>,
): Effect.fn.Return<DotenvOutcome, never, FileSystem.FileSystem | Path.Path> {
  if (Option.isNone(envFilePath)) {
    return { _tag: "NoEnvFile" };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dotenvPath = path.join(projectDir, ".env");
  const targetEnvFile = envFilePath.value;

  const exists = yield* fs.exists(dotenvPath).pipe(Effect.catch(() => Effect.succeed(false)));
  if (!exists) {
    return { _tag: "MissingDotenv", path: dotenvPath };
  }

  return yield* Effect.gen(function* () {
    const rawContent = yield* fs
      .readFileString(dotenvPath, "utf-8")
      .pipe(
        Effect.mapError((platformError) => new HookIoFailure({ message: platformError.message })),
      );
    const parsed = parseDotenv(rawContent);
    const exportLines = parsed
      .map(([key, value]) => `export ${key}='${escapeShellSingleQuoted(value)}'\n`)
      .join("");
    if (exportLines.length > 0) {
      yield* fs
        .writeFileString(targetEnvFile, exportLines, { flag: "a" })
        .pipe(
          Effect.mapError((platformError) => new HookIoFailure({ message: platformError.message })),
        );
    }
    return {
      _tag: "Loaded" as const,
      path: dotenvPath,
      keys: parsed.map(([key]) => key),
    };
  }).pipe(
    Effect.catchTag("HookIoFailure", (failure) =>
      Effect.succeed<DotenvOutcome>({
        _tag: "Failed",
        path: dotenvPath,
        message: failure.message,
      }),
    ),
  );
});

const checkVaultStatus = Effect.fnUntraced(function* (
  projectDir: string,
): Effect.fn.Return<VaultStatus, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsLocalPath = path.join(projectDir, ".claude", "settings.local.json");

  const exists = yield* fs
    .exists(settingsLocalPath)
    .pipe(Effect.catch(() => Effect.succeed(false)));
  if (!exists) {
    return { _tag: "NotConfigured" };
  }

  return yield* Effect.gen(function* () {
    const rawSettings = yield* fs
      .readFileString(settingsLocalPath, "utf-8")
      .pipe(
        Effect.mapError((platformError) => new HookIoFailure({ message: platformError.message })),
      );
    const config = yield* decodeVaultConfig(rawSettings).pipe(
      Effect.mapError((schemaError) => new VaultConfigFailure({ message: schemaError.message })),
    );
    const vaultPath = Option.fromNullishOr(config.obsidianVaultPath).pipe(
      Option.filter((value) => value.length > 0),
    );
    if (Option.isNone(vaultPath)) {
      return { _tag: "NotConfigured" as const };
    }

    const isDirectory = yield* fs.stat(vaultPath.value).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!isDirectory) {
      return { _tag: "PathNotFound" as const, vaultPath: vaultPath.value };
    }

    const publishedCount = yield* countPublishedPosts(vaultPath.value);
    if (publishedCount > 0) {
      return {
        _tag: "Ready" as const,
        vaultPath: vaultPath.value,
        publishedCount,
      };
    }
    return { _tag: "Empty" as const, vaultPath: vaultPath.value };
  }).pipe(
    Effect.catchTags({
      VaultConfigFailure: (failure) =>
        Effect.succeed<VaultStatus>({ _tag: "ConfigError", message: failure.message }),
      HookIoFailure: (failure) =>
        Effect.succeed<VaultStatus>({ _tag: "CheckError", message: failure.message }),
    }),
  );
});

const readStdinText = Effect.gen(function* () {
  const stdio = yield* Stdio;
  return yield* stdio.stdin.pipe(
    Stream.decodeText({ encoding: "utf-8" }),
    Stream.mkString,
    Effect.catch(() => Effect.succeed("")),
  );
});

export const runSessionStart = Effect.fn("runSessionStart")(function* (
  options: SessionStartOptions,
) {
  const path = yield* Path.Path;
  const logPath = path.join(options.scriptDir, "session_start.log");

  yield* rotateLog(logPath);
  const logger = yield* makeLogger(logPath);

  yield* Effect.gen(function* () {
    const rawStdin = yield* readStdinText;
    const hookInput = parseHookInput(rawStdin);
    const source = getHookInputSource(hookInput);
    const sessionId = getHookInputSessionId(hookInput);
    const projectDir = Option.fromUndefinedOr(options.env.CLAUDE_PROJECT_DIR).pipe(
      Option.getOrElse(() => options.cwd),
    );
    const envFilePath = Option.fromUndefinedOr(options.env.CLAUDE_ENV_FILE).pipe(
      Option.filter((value) => value.length > 0),
    );

    yield* logger.log("");
    yield* logger.log("HOOK INPUT (JSON received via stdin from Claude Code):");
    yield* logger.log(RULE);
    yield* logger.log(getHookInputPrettyJson(hookInput));
    yield* logger.log("");

    yield* logger.log("Claude Code SessionStart Hook: Loading Environment");
    yield* logger.log(RULE);
    yield* logger.log(`Source: ${source}`);
    yield* logger.log(`Session ID: ${sessionId}`);
    yield* logger.log(`Project directory: ${projectDir}`);
    yield* logger.log(`CLAUDE_ENV_FILE: ${Option.getOrElse(envFilePath, () => "not set")}`);
    yield* logger.log(`Log file: ${logPath}`);

    const contextParts: Array<string> = [`SessionStart hook ran (source: ${source}).`];

    const dotenvOutcome = yield* loadDotenv(projectDir, envFilePath);
    yield* Match.value(dotenvOutcome).pipe(
      Match.tag("NoEnvFile", () =>
        logger.log("\n>>> CLAUDE_ENV_FILE not available - cannot persist variables"),
      ),
      Match.tag("MissingDotenv", ({ path: dotenvPath }) =>
        logger.log(`\n>>> No .env file found at ${dotenvPath}`),
      ),
      Match.tag("Loaded", ({ path: dotenvPath, keys }) =>
        Effect.gen(function* () {
          yield* logger.log(`\n>>> Loading variables from ${dotenvPath}...`);
          for (const key of keys) {
            yield* logger.log(`  Loaded: ${key}`);
          }
          if (keys.length > 0) {
            contextParts.push(`Loaded environment variables: ${keys.join(", ")}`);
          }
        }),
      ),
      Match.tag("Failed", ({ path: dotenvPath, message }) =>
        Effect.gen(function* () {
          yield* logger.log(`\n>>> Loading variables from ${dotenvPath}...`);
          yield* logger.log(`  Error loading .env: ${message}`);
        }),
      ),
      Match.exhaustive,
    );

    yield* logger.log("\n>>> Checking vault configuration...");
    const vaultStatus = yield* checkVaultStatus(projectDir);
    const vaultMessage = formatVaultMessage(vaultStatus);
    yield* Match.value(vaultStatus).pipe(
      Match.tag("Ready", ({ vaultPath, publishedCount }) =>
        Effect.gen(function* () {
          yield* logger.log(`  Vault: ${vaultPath}`);
          yield* logger.log(`  Published posts: ${publishedCount}`);
          yield* logger.log(`  ${vaultMessage}`);
        }),
      ),
      Match.tag("Empty", ({ vaultPath }) =>
        Effect.gen(function* () {
          yield* logger.log(`  Vault: ${vaultPath}`);
          yield* logger.log("  Published posts: 0");
          yield* logger.log(`  ${vaultMessage}`);
        }),
      ),
      Match.tag("NotConfigured", () => logger.log(`  ${vaultMessage}`)),
      Match.tag("PathNotFound", () => logger.log(`  ${vaultMessage}`)),
      Match.tag("ConfigError", () => logger.log(`  ${vaultMessage}`)),
      Match.tag("CheckError", () => logger.log(`  ${vaultMessage}`)),
      Match.exhaustive,
    );
    contextParts.push(vaultMessage);

    yield* logger.log(`\n${RULE}`);
    yield* logger.log("SessionStart Complete!");
    yield* logger.log(RULE);

    const output = {
      hookSpecificOutput: {
        hookEventName: "SessionStart" as const,
        additionalContext: contextParts.join(" "),
      },
    };

    yield* logger.log("");
    yield* logger.log("HOOK OUTPUT (JSON returned via stdout to Claude Code):");
    yield* logger.log(RULE);
    yield* logger.log(encodeHookOutputPretty(output));
    yield* logger.complete();

    yield* writeStdout(`${encodeHookOutput(output)}\n`);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const message = Cause.pretty(cause);
        yield* logger.log(`\n!!! ERROR: ${message}`).pipe(Effect.catch(() => Effect.void));
        const fallbackOutput = {
          hookSpecificOutput: {
            hookEventName: "SessionStart" as const,
            additionalContext: `SessionStart hook error: ${message}`,
          },
        };
        yield* writeStdout(`${encodeHookOutput(fallbackOutput)}\n`).pipe(
          Effect.catch(() => Effect.void),
        );
      }),
    ),
  );
});

const PlatformLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, NodeStdio.layer);

const isDirectEntrypoint = Effect.gen(function* () {
  const entryArg = process.argv[1];
  if (Predicate.isUndefined(entryArg)) return false;
  const path = yield* Path.Path;
  const scriptPath = yield* path.fromFileUrl(new URL(import.meta.url));
  const resolvedEntry = path.resolve(entryArg);
  if (resolvedEntry === scriptPath) return true;
  return yield* Effect.try(() => realpathSync(resolvedEntry) === realpathSync(scriptPath)).pipe(
    Effect.catch(() => Effect.succeed(false)),
  );
});

const main = Effect.gen(function* () {
  const shouldRun = yield* isDirectEntrypoint;
  if (!shouldRun) return;
  const path = yield* Path.Path;
  const scriptPath = yield* path.fromFileUrl(new URL(import.meta.url));
  const scriptDir = path.dirname(scriptPath);
  yield* runSessionStart({
    env: process.env,
    cwd: process.cwd(),
    scriptDir,
  });
}).pipe(Effect.provide(PlatformLayer));

if (Predicate.isNotUndefined(process.argv[1])) {
  NodeRuntime.runMain(main, { disableErrorReporting: true });
}
