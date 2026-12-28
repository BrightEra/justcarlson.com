import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { Effect, Schema } from "effect";
import { rolldown } from "rolldown";

const ENTRY_FILE = resolve(".claude/hooks/session-start.mts");
const OUT_FILE = resolve(".claude/hooks/session-start.mjs");
const SHEBANG = "#!/usr/bin/env node\n";

class BuildFailure extends Schema.TaggedError<BuildFailure>()("BuildFailure", {
  message: Schema.String,
}) {}

const normalizeShebang = (code: string): string => {
  let body = code;
  while (body.startsWith("#!")) {
    const newlineIndex = body.indexOf("\n");
    body = newlineIndex === -1 ? "" : body.slice(newlineIndex + 1);
  }
  return `${SHEBANG}${body}`;
};

const bundleHook = Effect.tryPromise({
  try: async () => {
    const build = await rolldown({ input: ENTRY_FILE, platform: "node" });
    const result = await build.generate({
      format: "esm",
      codeSplitting: false,
      minify: true,
    });
    await build.close();
    const chunk = result.output[0];
    if (chunk === undefined || chunk.type !== "chunk") {
      return undefined;
    }
    return normalizeShebang(chunk.code);
  },
  catch: (cause) => new BuildFailure({ message: `Rolldown build failed: ${cause}` }),
});

const main = Effect.gen(function* () {
  const checkMode = process.argv.includes("--check");
  const bundled = yield* bundleHook;
  if (bundled === undefined) {
    return yield* new BuildFailure({ message: "Rolldown emitted no output chunk." });
  }

  if (bundled.split("\n")[1]?.startsWith("#!")) {
    return yield* new BuildFailure({ message: "Double shebang detected in bundled output." });
  }

  if (checkMode) {
    const [existing, info] = yield* Effect.tryPromise({
      try: () => Promise.all([readFile(OUT_FILE, "utf8"), stat(OUT_FILE)]),
      catch: () =>
        new BuildFailure({
          message: `${OUT_FILE} is missing or unreadable; run npm run hooks:build.`,
        }),
    });
    if (existing !== bundled) {
      return yield* new BuildFailure({
        message: `${OUT_FILE} is stale; run npm run hooks:build and commit the updated bundle.`,
      });
    }
    if ((info.mode & 0o777) !== 0o755) {
      return yield* new BuildFailure({
        message: `${OUT_FILE} mode is ${(info.mode & 0o777).toString(8)}, expected 755.`,
      });
    }
    return;
  }

  yield* Effect.tryPromise({
    try: async () => {
      await writeFile(OUT_FILE, bundled, "utf8");
      await chmod(OUT_FILE, 0o755);
    },
    catch: (cause) => new BuildFailure({ message: `Failed writing ${OUT_FILE}: ${cause}` }),
  });
});

NodeRuntime.runMain(main);
