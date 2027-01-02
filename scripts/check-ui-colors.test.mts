import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Match, Predicate } from "effect";
import {
  DESIGNATED_THEME_TOKEN_FILES,
  evaluateUiColorCheck,
  formatBaselineJson,
  scanSourceColors,
} from "./check-ui-colors.mts";

const BasePlatformLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

const withTempWorkspace = <A, E, R>(
  use: (dir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "ui-color-check-test-"))),
    use,
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

describe("scanSourceColors", () => {
  it.effect(
    "detects raw #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(), and rgba() literals across UI syntaxes",
    () =>
      Effect.sync(() => {
        const sample = [
          `<div class="bg-[#161616] text-[#fff] border-[1px_solid_#ff000080] hover:bg-[#0f08]">`,
          `  <span style="color: rgb(12, 34, 56); box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);">Hi</span>`,
          `</div>`,
        ].join("\n");

        const found = scanSourceColors("src/components/Sample.astro", sample);
        assert.deepStrictEqual(
          found.map((item) => ({
            line: item.line,
            normalized: item.normalized,
            kind: item.kind,
          })),
          [
            { line: 1, normalized: "#161616", kind: "hex" },
            { line: 1, normalized: "#fff", kind: "hex" },
            { line: 1, normalized: "#ff000080", kind: "hex" },
            { line: 1, normalized: "#0f08", kind: "hex" },
            { line: 2, normalized: "rgb(12, 34, 56)", kind: "rgb" },
            { line: 2, normalized: "rgba(0, 0, 0, 0.25)", kind: "rgb" },
          ],
        );
      }),
  );

  it.effect(
    "ignores non-color hash syntax, comments, CSS ID selectors, and tokenized rgb(var(--...))",
    () =>
      Effect.sync(() => {
        const astroSample = [
          "---",
          "// Full-line comment with #ff0000 and rgba(1, 2, 3, 0.5)",
          "const year = 2026; // trailing comment #abcdef",
          "class Counter { #add = 1; value() { return this.#add; } }",
          "---",
          "<!-- HTML comment #161616 and rgb(0, 0, 0) -->",
          `<a href="#feed">Feed</a>`,
          `<a href={"#2026"}>Year</a>`,
          `<a href="/posts.md#2026">Archive</a>`,
          `<a href="https://example.com/#deadbeef">Commit</a>`,
          `<svg><rect fill="url(#fade)" stroke="currentColor" /></svg>`,
          `<p>Copyright &#169; &#8212; <span>01 // FEATURED</span></p>`,
          `<style>`,
          `  /* Block comment #123456 */`,
          `  #fab, .dark #bed:hover {`,
          `    color: var(--foreground);`,
          `    background: rgb(var(--accent-rgb) / 0.2);`,
          `    animation-name: fade-in;`,
          `  }`,
          `  #fade-in { opacity: 1; }`,
          `</style>`,
          `<script>`,
          `  document.querySelector("#fab")?.closest("#bed");`,
          `</script>`,
        ].join("\n");

        assert.deepStrictEqual(scanSourceColors("src/components/Clean.astro", astroSample), []);
      }),
  );

  it.effect(
    "preserves UTF-16 offsets around astral emoji comments and does not mask across quoted /* ... */ strings",
    () =>
      Effect.sync(() => {
        const emojiCss = "a {color:/* 🎨 */#ff0000;}";
        assert.deepStrictEqual(scanSourceColors("src/styles/test.css", emojiCss), [
          {
            file: "src/styles/test.css",
            line: 1,
            column: 18,
            raw: "#ff0000",
            normalized: "#ff0000",
            kind: "hex",
          },
        ]);

        const quotedMarkup = `<div title="/*" class="bg-[#ff0000]">Justin's site — don't hide</div><div title="*/">End</div>`;
        assert.deepStrictEqual(
          scanSourceColors("src/components/Quoted.astro", quotedMarkup).map((c) => c.normalized),
          ["#ff0000"],
        );

        const quotedJs = `const open = "/*";\nconst color = "#00ff88";\nconst close = "*/";\n`;
        assert.deepStrictEqual(
          scanSourceColors("src/utils/quoted.ts", quotedJs).map((c) => ({
            line: c.line,
            normalized: c.normalized,
          })),
          [{ line: 2, normalized: "#00ff88" }],
        );
      }),
  );
});

describe("evaluateUiColorCheck", () => {
  it.effect(
    "exempts designated theme token files and blog markdown content while blocking new UI colors and ratcheting legacy allowances",
    () =>
      withTempWorkspace((root) =>
        Effect.gen(function* () {
          const baselinePath = join(root, "scripts", "ui-color-baseline.json");

          yield* Effect.promise(async () => {
            await mkdir(join(root, "scripts"), { recursive: true });
            await mkdir(join(root, "src", "styles"), { recursive: true });
            await mkdir(join(root, "src", "components"), { recursive: true });
            await mkdir(join(root, "src", "content", "blog", "2026"), { recursive: true });

            await writeFile(
              join(root, "src", "styles", "global.css"),
              ":root { --background: #f4f3ef; --dot: rgba(22, 22, 22, 0.1); }\nhtml[data-theme='dark'] { --background: #161616; }\n",
              "utf8",
            );
            await writeFile(
              join(root, "src", "content", "blog", "2026", "post.md"),
              "---\ntitle: Colors\n---\nProse mentioning `#ff0000` and rgb(255, 0, 0).\n",
              "utf8",
            );
            await writeFile(
              join(root, "src", "components", "Legacy.astro"),
              `<div class="bg-[#161616]">Legacy</div>\n`,
              "utf8",
            );
            await writeFile(
              join(root, "src", "components", "Clean.astro"),
              `<div class="bg-background text-foreground">Clean</div>\n`,
              "utf8",
            );
            await writeFile(
              baselinePath,
              formatBaselineJson({
                designatedThemeTokenFiles: [...DESIGNATED_THEME_TOKEN_FILES],
                files: {
                  "src/components/Legacy.astro": {
                    "#161616": 1,
                  },
                },
              }),
              "utf8",
            );
          });

          const initialPass = yield* evaluateUiColorCheck({ rootDir: root });
          assert.deepStrictEqual(initialPass, {
            _tag: "Passed",
            scannedFileCount: 2,
            ratchetedFileCount: 1,
            ratchetedColorCount: 1,
            baselineUpdated: false,
          });

          // Shifting line numbers in a ratcheted file without adding new colors stays green.
          yield* Effect.promise(() =>
            writeFile(
              join(root, "src", "components", "Legacy.astro"),
              `---\nconst label = "shifted";\n---\n<div class="bg-[#161616]">{label}</div>\n`,
              "utf8",
            ),
          );
          const shiftedPass = yield* evaluateUiColorCheck({ rootDir: root });
          assert.isTrue(Predicate.isTagged("Passed")(shiftedPass));

          // Swapping a ratcheted color (#161616 -> #ff0000) or adding a new hardcoded color fails.
          yield* Effect.promise(async () => {
            await writeFile(
              join(root, "src", "components", "Legacy.astro"),
              `<div class="bg-[#ff0000]">Swapped</div>\n`,
              "utf8",
            );
            await writeFile(
              join(root, "src", "components", "Clean.astro"),
              `<div style="background: rgba(10, 20, 30, 0.5)">Dirty</div>\n`,
              "utf8",
            );
          });
          const violationOutcome = yield* evaluateUiColorCheck({ rootDir: root });
          const violationSummary = Match.value(violationOutcome).pipe(
            Match.tag("Failed", ({ violations }) =>
              violations.map((v) => `${v.file}:${v.normalized}`),
            ),
            Match.tag("Passed", () => []),
            Match.exhaustive,
          );
          assert.deepStrictEqual(violationSummary, [
            "src/components/Clean.astro:rgba(10, 20, 30, 0.5)",
            "src/components/Legacy.astro:#ff0000",
          ]);

          // Replace hardcoded colors with theme tokens, then verify --ratchet tightens baseline to empty.
          yield* Effect.promise(async () => {
            await writeFile(
              join(root, "src", "components", "Legacy.astro"),
              `<div class="bg-background">Tokenized</div>\n`,
              "utf8",
            );
            await writeFile(
              join(root, "src", "components", "Clean.astro"),
              `<div class="bg-surface text-foreground">Clean</div>\n`,
              "utf8",
            );
          });

          const staleOutcome = yield* evaluateUiColorCheck({ rootDir: root, mode: "check" });
          const staleSummary = Match.value(staleOutcome).pipe(
            Match.tag("Failed", ({ staleAllowances }) =>
              staleAllowances.map(
                (s) => `${s.file}:${s.normalized}:${s.allowedCount}->${s.actualCount}`,
              ),
            ),
            Match.tag("Passed", () => []),
            Match.exhaustive,
          );
          assert.deepStrictEqual(staleSummary, ["src/components/Legacy.astro:#161616:1->0"]);

          const ratchetedOutcome = yield* evaluateUiColorCheck({ rootDir: root, mode: "ratchet" });
          assert.deepStrictEqual(ratchetedOutcome, {
            _tag: "Passed",
            scannedFileCount: 2,
            ratchetedFileCount: 0,
            ratchetedColorCount: 0,
            baselineUpdated: true,
          });

          const updatedBaselineText = yield* Effect.promise(() => readFile(baselinePath, "utf8"));
          assert.strictEqual(
            updatedBaselineText,
            formatBaselineJson({
              designatedThemeTokenFiles: [...DESIGNATED_THEME_TOKEN_FILES],
              files: {},
            }),
          );
        }),
      ).pipe(Effect.provide(BasePlatformLayer)),
  );
});
