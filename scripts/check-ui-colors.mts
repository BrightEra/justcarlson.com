#!/usr/bin/env node
/**
 * Static UI craft check (Constitution #7):
 * Rejects raw hardcoded hex (#rgb, #rgba, #rrggbb, #rrggbbaa) and rgb()/rgba()
 * colors in UI source files outside designated theme token files, ratcheting
 * pre-existing legacy colors downward so 0 new hardcoded colors can land.
 */
import { realpathSync } from "node:fs";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import { Effect, FileSystem, Layer, Match, Path, Predicate, Schema, Stream } from "effect";
import { Stdio } from "effect/Stdio";

export const DESIGNATED_THEME_TOKEN_FILES: ReadonlyArray<string> = ["src/styles/global.css"];
export const DEFAULT_BASELINE_RELATIVE_PATH = "scripts/ui-color-baseline.json";

const SRC_UI_EXTENSIONS: ReadonlySet<string> = new Set([
  ".astro",
  ".css",
  ".html",
  ".js",
  ".jsx",
  ".mdx",
  ".mjs",
  ".mts",
  ".svelte",
  ".svg",
  ".ts",
  ".tsx",
  ".vue",
]);

const PUBLIC_UI_EXTENSIONS: ReadonlySet<string> = new Set([".css", ".js", ".mjs"]);
const EXCLUDED_RELATIVE_DIRS: ReadonlySet<string> = new Set(["src/content"]);
const MARKUP_EXTENSIONS: ReadonlySet<string> = new Set([
  ".astro",
  ".html",
  ".mdx",
  ".svelte",
  ".svg",
  ".vue",
]);

const RAW_RGB_PATTERN = /(?<![A-Za-z0-9_-])rgba?\(\s*(?:\d|\.\d)[^)]*\)/gi;
const RAW_HEX_PATTERN =
  /(?<![.&/A-Za-z0-9-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![A-Za-z0-9-])/g;
const NON_COLOR_HASH_PREFIX_PATTERN =
  /(?:(?:xlink:)?href\s*=\s*\{?\s*|(?:querySelector(?:All)?|closest|matches)\(\s*|url\(\s*)["'`]?$/i;
const PRIVATE_FIELD_ASSIGNMENT_PATTERN = /^\s*=(?!=)/;

const ColorCountMapSchema = Schema.Record(Schema.String, Schema.Int);
export const UiColorBaselineSchema = Schema.Struct({
  designatedThemeTokenFiles: Schema.Array(Schema.String),
  files: Schema.Record(Schema.String, ColorCountMapSchema),
});
export type UiColorBaseline = typeof UiColorBaselineSchema.Type;

const UiColorBaselineJsonSchema = Schema.fromJsonString(UiColorBaselineSchema);
const UiColorBaselinePrettyJsonSchema = Schema.fromJsonString(UiColorBaselineSchema, {
  space: 2,
});

const decodeBaseline = Schema.decodeUnknownEffect(UiColorBaselineJsonSchema);
const encodeBaselinePretty = Schema.encodeSync(UiColorBaselinePrettyJsonSchema);

export type ColorOccurrence = {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly raw: string;
  readonly normalized: string;
  readonly kind: "hex" | "rgb";
};

export type NewColorViolation = {
  readonly file: string;
  readonly normalized: string;
  readonly allowedCount: number;
  readonly actualCount: number;
  readonly occurrences: ReadonlyArray<ColorOccurrence>;
};

export type StaleBaselineAllowance = {
  readonly file: string;
  readonly normalized: string;
  readonly allowedCount: number;
  readonly actualCount: number;
};

export type UiColorCheckMode = "check" | "ratchet";

export type UiColorCheckOptions = {
  readonly rootDir: string;
  readonly baselinePath?: string;
  readonly mode?: UiColorCheckMode;
  readonly designatedThemeTokenFiles?: ReadonlyArray<string>;
};

export type UiColorCheckOutcome =
  | {
      readonly _tag: "Passed";
      readonly scannedFileCount: number;
      readonly ratchetedFileCount: number;
      readonly ratchetedColorCount: number;
      readonly baselineUpdated: boolean;
    }
  | {
      readonly _tag: "Failed";
      readonly scannedFileCount: number;
      readonly violations: ReadonlyArray<NewColorViolation>;
      readonly staleAllowances: ReadonlyArray<StaleBaselineAllowance>;
      readonly report: string;
    };

export class UiColorIoFailure extends Schema.TaggedError<UiColorIoFailure>()("UiColorIoFailure", {
  message: Schema.String,
}) {}

export class UiColorCheckFailure extends Schema.TaggedError<UiColorCheckFailure>()(
  "UiColorCheckFailure",
  {
    message: Schema.String,
  },
) {}

const toPosixPath = (filePath: string): string => filePath.replaceAll("\\", "/");

const getExtension = (filePath: string): string => {
  const normalized = toPosixPath(filePath);
  const slashIndex = normalized.lastIndexOf("/");
  const base = slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
  const dotIndex = base.lastIndexOf(".");
  return dotIndex === -1 ? "" : base.slice(dotIndex).toLowerCase();
};

const maskSpanWithSpaces = (chars: Array<string>, start: number, endExclusive: number): void => {
  for (let i = start; i < endExclusive; i += 1) {
    const ch = chars[i];
    if (ch !== "\n" && ch !== "\r") {
      chars[i] = " ";
    }
  }
};

const isAsciiIdentChar = (ch: string): boolean =>
  (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_";

const isTagStartChar = (ch: string): boolean =>
  (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "/" || ch === "!" || ch === "?";

const skipQuotedLiteral = (
  content: string,
  startQuoteIndex: number,
  endExclusive: number,
): number => {
  const quote = content[startQuoteIndex] ?? '"';
  const allowMultiline = quote === "`";
  let i = startQuoteIndex + 1;
  while (i < endExclusive) {
    const ch = content[i] ?? "";
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (!allowMultiline && (ch === "\n" || ch === "\r")) {
      return i;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return endExclusive;
};

const scanCodeRange = (
  content: string,
  chars: Array<string>,
  start: number,
  endExclusive: number,
  allowLineComments: boolean,
): void => {
  let i = start;
  while (i < endExclusive) {
    const ch = content[i] ?? "";
    const next = content[i + 1] ?? "";

    if (ch === "/" && next === "*") {
      const closeIndex = content.indexOf("*/", i + 2);
      const commentEnd =
        closeIndex === -1 || closeIndex + 2 > endExclusive ? endExclusive : closeIndex + 2;
      maskSpanWithSpaces(chars, i, commentEnd);
      i = commentEnd;
      continue;
    }

    if (allowLineComments && ch === "/" && next === "/") {
      let lineEnd = i + 2;
      while (lineEnd < endExclusive && content[lineEnd] !== "\n" && content[lineEnd] !== "\r") {
        lineEnd += 1;
      }
      maskSpanWithSpaces(chars, i, lineEnd);
      i = lineEnd;
      continue;
    }

    if (ch === '"' || (allowLineComments && ch === "`")) {
      i = skipQuotedLiteral(content, i, endExclusive);
      continue;
    }

    if (ch === "'") {
      const prev = i > start ? (content[i - 1] ?? "") : "";
      if (!allowLineComments || !isAsciiIdentChar(prev)) {
        i = skipQuotedLiteral(content, i, endExclusive);
        continue;
      }
    }

    i += 1;
  }
};

const findFrontmatterEnd = (content: string): number => {
  if (!content.startsWith("---")) return 0;
  const firstNewline = content.indexOf("\n");
  if (firstNewline === -1) return 0;
  if (content.slice(3, firstNewline).trim().length !== 0) return 0;

  let searchFrom = firstNewline + 1;
  while (searchFrom < content.length) {
    const candidate = content.indexOf("\n---", searchFrom);
    if (candidate === -1) return 0;
    const afterFence = candidate + 4;
    const lineEnd = content.indexOf("\n", afterFence);
    const trailing =
      lineEnd === -1 ? content.slice(afterFence) : content.slice(afterFence, lineEnd);
    if (trailing.trim().length === 0) {
      return lineEnd === -1 ? content.length : lineEnd;
    }
    searchFrom = afterFence;
  }
  return 0;
};

const matchCaseInsensitiveAt = (content: string, index: number, targetLower: string): boolean =>
  content.slice(index, index + targetLower.length).toLowerCase() === targetLower;

const findTagOpenEnd = (content: string, start: number): number => {
  let i = start;
  while (i < content.length) {
    const ch = content[i] ?? "";
    if (ch === '"' || ch === "'") {
      i = skipQuotedLiteral(content, i, content.length);
      continue;
    }
    if (ch === ">") {
      return i + 1;
    }
    i += 1;
  }
  return content.length;
};

const findClosingRawTag = (content: string, start: number, tagNameLower: string): number => {
  const needle = `</${tagNameLower}`;
  let searchFrom = start;
  while (searchFrom < content.length) {
    let i = searchFrom;
    let found = -1;
    while (i <= content.length - needle.length) {
      if (matchCaseInsensitiveAt(content, i, needle)) {
        const boundary = content[i + needle.length] ?? "";
        if (
          boundary === ">" ||
          boundary === " " ||
          boundary === "\t" ||
          boundary === "\n" ||
          boundary === "\r"
        ) {
          found = i;
          break;
        }
      }
      i += 1;
    }
    if (found === -1) return content.length;
    return found;
  }
  return content.length;
};

const scanMarkupDocument = (content: string, chars: Array<string>, ext: string): void => {
  let i = 0;
  if (ext === ".astro" || ext === ".mdx") {
    const fmEnd = findFrontmatterEnd(content);
    if (fmEnd > 0) {
      if (ext === ".astro") {
        scanCodeRange(content, chars, 3, fmEnd - 3, true);
      }
      i = fmEnd;
    }
  }

  let inTag = false;
  let braceDepth = 0;

  while (i < content.length) {
    const ch = content[i] ?? "";
    const next = content[i + 1] ?? "";

    if (braceDepth > 0) {
      if (ch === "/" && next === "*") {
        const closeIndex = content.indexOf("*/", i + 2);
        const commentEnd = closeIndex === -1 ? content.length : closeIndex + 2;
        maskSpanWithSpaces(chars, i, commentEnd);
        i = commentEnd;
        continue;
      }
      if (ch === "/" && next === "/") {
        let lineEnd = i + 2;
        while (lineEnd < content.length && content[lineEnd] !== "\n" && content[lineEnd] !== "\r") {
          lineEnd += 1;
        }
        maskSpanWithSpaces(chars, i, lineEnd);
        i = lineEnd;
        continue;
      }
      if (ch === '"' || ch === "`") {
        i = skipQuotedLiteral(content, i, content.length);
        continue;
      }
      if (ch === "'") {
        const prev = i > 0 ? (content[i - 1] ?? "") : "";
        if (!isAsciiIdentChar(prev)) {
          i = skipQuotedLiteral(content, i, content.length);
          continue;
        }
      }
      if (ch === "{") {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "}") {
        braceDepth -= 1;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (inTag) {
      if (ch === '"' || ch === "'") {
        i = skipQuotedLiteral(content, i, content.length);
        continue;
      }
      if (ch === "{" && ext !== ".html" && ext !== ".svg") {
        braceDepth = 1;
        i += 1;
        continue;
      }
      if (ch === ">") {
        inTag = false;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (content.startsWith("<!--", i)) {
      const closeIndex = content.indexOf("-->", i + 4);
      const commentEnd = closeIndex === -1 ? content.length : closeIndex + 3;
      maskSpanWithSpaces(chars, i, commentEnd);
      i = commentEnd;
      continue;
    }

    if (
      ch === "<" &&
      matchCaseInsensitiveAt(content, i + 1, "script") &&
      !isAsciiIdentChar(content[i + 7] ?? "")
    ) {
      const openEnd = findTagOpenEnd(content, i + 7);
      const selfClosing = content.slice(i, openEnd).trimEnd().endsWith("/>");
      if (selfClosing) {
        i = openEnd;
        continue;
      }
      const closeStart = findClosingRawTag(content, openEnd, "script");
      scanCodeRange(content, chars, openEnd, closeStart, true);
      i = findTagOpenEnd(content, closeStart);
      continue;
    }

    if (
      ch === "<" &&
      matchCaseInsensitiveAt(content, i + 1, "style") &&
      !isAsciiIdentChar(content[i + 6] ?? "")
    ) {
      const openEnd = findTagOpenEnd(content, i + 6);
      const selfClosing = content.slice(i, openEnd).trimEnd().endsWith("/>");
      if (selfClosing) {
        i = openEnd;
        continue;
      }
      const closeStart = findClosingRawTag(content, openEnd, "style");
      scanCodeRange(content, chars, openEnd, closeStart, false);
      i = findTagOpenEnd(content, closeStart);
      continue;
    }

    if (ch === "<" && isTagStartChar(next)) {
      inTag = true;
      i += 1;
      continue;
    }

    if (ch === "{" && ext !== ".html" && ext !== ".svg") {
      braceDepth = 1;
      i += 1;
      continue;
    }

    if (ext === ".mdx" && ch === "/" && next === "*" && content[i - 1] === "{") {
      const closeIndex = content.indexOf("*/", i + 2);
      const commentEnd = closeIndex === -1 ? content.length : closeIndex + 2;
      maskSpanWithSpaces(chars, i, commentEnd);
      i = commentEnd;
      continue;
    }

    i += 1;
  }
};

export const stripCommentsPreservingOffsets = (content: string, filePath: string): string => {
  const ext = getExtension(filePath);
  // Use UTF-16 code units (`split("")`), NOT `Array.from(content)`, so indices match RegExp offsets on astral Unicode.
  const chars = content.split("");

  if (ext === ".css") {
    scanCodeRange(content, chars, 0, content.length, false);
    return chars.join("");
  }

  if (MARKUP_EXTENSIONS.has(ext)) {
    scanMarkupDocument(content, chars, ext);
    return chars.join("");
  }

  scanCodeRange(content, chars, 0, content.length, true);
  return chars.join("");
};

const buildLineStarts = (content: string): ReadonlyArray<number> => {
  const starts: Array<number> = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
};

const offsetToPosition = (
  lineStarts: ReadonlyArray<number>,
  offset: number,
): { readonly line: number; readonly column: number; readonly lineStart: number } => {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const midStart = lineStarts[mid] ?? 0;
    if (midStart <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const lineIndex = Math.max(0, high);
  const lineStart = lineStarts[lineIndex] ?? 0;
  return {
    line: lineIndex + 1,
    column: offset - lineStart + 1,
    lineStart,
  };
};

const isStatementBoundary = (ch: string): boolean => ch === "{" || ch === "}" || ch === ";";

const isCssOrPrivateSelectorId = (
  strippedContent: string,
  matchStart: number,
  matchEnd: number,
): boolean => {
  if (PRIVATE_FIELD_ASSIGNMENT_PATTERN.test(strippedContent.slice(matchEnd, matchEnd + 16))) {
    return true;
  }

  let stmtStart = matchStart;
  while (stmtStart > 0 && !isStatementBoundary(strippedContent[stmtStart - 1] ?? "")) {
    stmtStart -= 1;
  }
  const beforeInStmt = strippedContent.slice(stmtStart, matchStart);
  if (
    beforeInStmt.includes('"') ||
    beforeInStmt.includes("'") ||
    beforeInStmt.includes("`") ||
    beforeInStmt.includes("[") ||
    beforeInStmt.includes("=") ||
    beforeInStmt.includes("(")
  ) {
    return false;
  }

  let nextBoundary = matchEnd;
  while (
    nextBoundary < strippedContent.length &&
    !isStatementBoundary(strippedContent[nextBoundary] ?? "")
  ) {
    nextBoundary += 1;
  }
  if (nextBoundary >= strippedContent.length) {
    return false;
  }
  const boundaryChar = strippedContent[nextBoundary];
  const prevChar = nextBoundary > 0 ? strippedContent[nextBoundary - 1] : "";
  return boundaryChar === "{" && prevChar !== "$";
};

const normalizeRgb = (raw: string): string =>
  raw.toLowerCase().replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");

export const scanSourceColors = (
  filePath: string,
  content: string,
): ReadonlyArray<ColorOccurrence> => {
  const normalizedFile = toPosixPath(filePath);
  const stripped = stripCommentsPreservingOffsets(content, normalizedFile);
  const lineStarts = buildLineStarts(stripped);
  const occurrences: Array<ColorOccurrence & { readonly offset: number }> = [];

  for (const match of stripped.matchAll(RAW_RGB_PATTERN)) {
    const raw = match[0];
    const pos = offsetToPosition(lineStarts, match.index);
    occurrences.push({
      file: normalizedFile,
      line: pos.line,
      column: pos.column,
      raw,
      normalized: normalizeRgb(raw),
      kind: "rgb",
      offset: match.index,
    });
  }

  for (const match of stripped.matchAll(RAW_HEX_PATTERN)) {
    const raw = match[0];
    const pos = offsetToPosition(lineStarts, match.index);
    const linePrefix = stripped.slice(Math.max(pos.lineStart, match.index - 64), match.index);
    if (NON_COLOR_HASH_PREFIX_PATTERN.test(linePrefix)) {
      continue;
    }
    if (isCssOrPrivateSelectorId(stripped, match.index, match.index + raw.length)) {
      continue;
    }
    occurrences.push({
      file: normalizedFile,
      line: pos.line,
      column: pos.column,
      raw,
      normalized: raw.toLowerCase(),
      kind: "hex",
      offset: match.index,
    });
  }

  occurrences.sort((a, b) => a.offset - b.offset);
  return occurrences.map(({ offset: _offset, ...rest }) => rest);
};

export const buildColorCountMap = (
  occurrences: ReadonlyArray<ColorOccurrence>,
): Record<string, Record<string, number>> => {
  const byFile = new Map<string, Map<string, number>>();
  for (const occurrence of occurrences) {
    let fileCounts = byFile.get(occurrence.file);
    if (Predicate.isUndefined(fileCounts)) {
      fileCounts = new Map<string, number>();
      byFile.set(occurrence.file, fileCounts);
    }
    fileCounts.set(occurrence.normalized, (fileCounts.get(occurrence.normalized) ?? 0) + 1);
  }

  const sortedFiles = Array.from(byFile.keys()).sort();
  const result: Record<string, Record<string, number>> = {};
  for (const file of sortedFiles) {
    const counts = byFile.get(file);
    if (Predicate.isUndefined(counts)) continue;
    const sortedColors = Array.from(counts.keys()).sort();
    const colorRecord: Record<string, number> = {};
    for (const color of sortedColors) {
      const value = counts.get(color);
      if (Predicate.isNotUndefined(value) && value > 0) {
        colorRecord[color] = value;
      }
    }
    if (Object.keys(colorRecord).length > 0) {
      result[file] = colorRecord;
    }
  }
  return result;
};

export const formatBaselineJson = (baseline: UiColorBaseline): string => {
  const sortedTokens = [...baseline.designatedThemeTokenFiles].sort();
  const sortedFileKeys = Object.keys(baseline.files).sort();
  const sortedFiles: Record<string, Record<string, number>> = {};
  for (const fileKey of sortedFileKeys) {
    const rawColors = baseline.files[fileKey];
    if (Predicate.isUndefined(rawColors)) continue;
    const colorKeys = Object.keys(rawColors).sort();
    const sortedColors: Record<string, number> = {};
    for (const colorKey of colorKeys) {
      const count = rawColors[colorKey];
      if (Predicate.isNotUndefined(count) && count > 0) {
        sortedColors[colorKey] = count;
      }
    }
    if (Object.keys(sortedColors).length > 0) {
      sortedFiles[fileKey] = sortedColors;
    }
  }
  const pretty = encodeBaselinePretty({
    designatedThemeTokenFiles: sortedTokens,
    files: sortedFiles,
  }).replace(
    /"designatedThemeTokenFiles": \[\n\s+("[^"\n]+")\n\s+\]/,
    '"designatedThemeTokenFiles": [$1]',
  );
  return `${pretty}\n`;
};

const walkUiDirectory = (
  rootDir: string,
  relativeDir: string,
  allowedExtensions: ReadonlySet<string>,
  tokenFileSet: ReadonlySet<string>,
): Effect.Effect<ReadonlyArray<string>, UiColorIoFailure, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fullDir = path.join(rootDir, relativeDir);
    const exists = yield* fs.exists(fullDir).pipe(Effect.catch(() => Effect.succeed(false)));
    if (!exists) {
      return [];
    }

    const entries = yield* fs.readDirectoryEntries(fullDir).pipe(
      Effect.mapError(
        (platformError) =>
          new UiColorIoFailure({
            message: `Failed reading ${fullDir}: ${platformError.message}`,
          }),
      ),
    );

    const sortedEntries = [...entries].sort((a, b) => a.name.localeCompare(b.name));
    const discovered: Array<string> = [];

    for (const entry of sortedEntries) {
      const relPath = toPosixPath(path.join(relativeDir, entry.name));
      if (EXCLUDED_RELATIVE_DIRS.has(relPath)) {
        continue;
      }
      if (entry.type === "Directory") {
        const nested = yield* walkUiDirectory(rootDir, relPath, allowedExtensions, tokenFileSet);
        discovered.push(...nested);
        continue;
      }
      if (entry.type !== "File") {
        continue;
      }
      if (tokenFileSet.has(relPath)) {
        continue;
      }
      if (!allowedExtensions.has(getExtension(relPath))) {
        continue;
      }
      discovered.push(relPath);
    }

    return discovered;
  });

export const discoverUiSourceFiles = Effect.fnUntraced(function* (
  rootDir: string,
  designatedThemeTokenFiles: ReadonlyArray<string> = DESIGNATED_THEME_TOKEN_FILES,
): Effect.fn.Return<ReadonlyArray<string>, UiColorIoFailure, FileSystem.FileSystem | Path.Path> {
  const tokenSet = new Set(designatedThemeTokenFiles.map(toPosixPath));
  const srcFiles = yield* walkUiDirectory(rootDir, "src", SRC_UI_EXTENSIONS, tokenSet);
  const publicFiles = yield* walkUiDirectory(rootDir, "public", PUBLIC_UI_EXTENSIONS, tokenSet);
  return [...srcFiles, ...publicFiles].sort();
});

export const collectWorkspaceColors = Effect.fnUntraced(function* (
  rootDir: string,
  designatedThemeTokenFiles: ReadonlyArray<string> = DESIGNATED_THEME_TOKEN_FILES,
): Effect.fn.Return<
  {
    readonly scannedFiles: ReadonlyArray<string>;
    readonly occurrences: ReadonlyArray<ColorOccurrence>;
  },
  UiColorIoFailure,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scannedFiles = yield* discoverUiSourceFiles(rootDir, designatedThemeTokenFiles);
  const occurrences: Array<ColorOccurrence> = [];

  for (const relFile of scannedFiles) {
    const absFile = path.join(rootDir, relFile);
    const content = yield* fs.readFileString(absFile, "utf-8").pipe(
      Effect.mapError(
        (platformError) =>
          new UiColorIoFailure({
            message: `Failed reading ${absFile}: ${platformError.message}`,
          }),
      ),
    );
    occurrences.push(...scanSourceColors(relFile, content));
  }

  return { scannedFiles, occurrences };
});

const writeStdout = Effect.fnUntraced(function* (text: string) {
  const stdio = yield* Stdio;
  yield* Stream.make(text).pipe(
    Stream.run(stdio.stdout({ endOnDone: false })),
    Effect.mapError((platformError) => new UiColorIoFailure({ message: platformError.message })),
  );
});

const writeStderr = Effect.fnUntraced(function* (text: string) {
  const stdio = yield* Stdio;
  yield* Stream.make(text).pipe(
    Stream.run(stdio.stderr({ endOnDone: false })),
    Effect.mapError((platformError) => new UiColorIoFailure({ message: platformError.message })),
  );
});

const formatFailureReport = (
  violations: ReadonlyArray<NewColorViolation>,
  staleAllowances: ReadonlyArray<StaleBaselineAllowance>,
  designatedThemeTokenFiles: ReadonlyArray<string>,
): string => {
  const lines: Array<string> = [];
  if (violations.length > 0) {
    lines.push(
      `UI color check failed: raw hardcoded hex or rgb()/rgba() colors found outside designated theme token files (${designatedThemeTokenFiles.join(", ")}).`,
    );
    for (const violation of violations) {
      lines.push(
        `  ${violation.file}: "${violation.normalized}" found ${violation.actualCount}x (ratcheted allowance: ${violation.allowedCount})`,
      );
      for (const occurrence of violation.occurrences) {
        lines.push(
          `    - ${occurrence.file}:${occurrence.line}:${occurrence.column}  ${occurrence.raw}`,
        );
      }
    }
    lines.push(
      `Remediation: define light + dark semantic tokens in ${designatedThemeTokenFiles.join(" or ")} and reference them via Tailwind theme utilities or var(--token).`,
    );
  }

  if (staleAllowances.length > 0) {
    lines.push("UI color baseline has stale legacy allowances that should be ratcheted down:");
    for (const stale of staleAllowances) {
      lines.push(
        `  - ${stale.file}: "${stale.normalized}" allowed ${stale.allowedCount}x, found ${stale.actualCount}x`,
      );
    }
    lines.push(
      "Run `npm run check:colors -- --ratchet` to tighten scripts/ui-color-baseline.json.",
    );
  }

  return `${lines.join("\n")}\n`;
};

export const evaluateUiColorCheck = Effect.fn("evaluateUiColorCheck")(function* (
  options: UiColorCheckOptions,
): Effect.fn.Return<UiColorCheckOutcome, UiColorIoFailure, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mode: UiColorCheckMode = options.mode ?? "check";
  const designatedTokens = options.designatedThemeTokenFiles ?? DESIGNATED_THEME_TOKEN_FILES;
  const baselinePath =
    options.baselinePath ?? path.join(options.rootDir, DEFAULT_BASELINE_RELATIVE_PATH);

  const rawBaseline = yield* fs.readFileString(baselinePath, "utf-8").pipe(
    Effect.mapError(
      (platformError) =>
        new UiColorIoFailure({
          message: `Failed reading UI color baseline at ${baselinePath}: ${platformError.message}`,
        }),
    ),
  );
  const baseline = yield* decodeBaseline(rawBaseline).pipe(
    Effect.mapError(
      (schemaError) =>
        new UiColorIoFailure({
          message: `Invalid UI color baseline JSON at ${baselinePath}: ${schemaError.message}`,
        }),
    ),
  );

  const { scannedFiles, occurrences } = yield* collectWorkspaceColors(
    options.rootDir,
    designatedTokens,
  );
  const actualCounts = buildColorCountMap(occurrences);

  const occurrencesByFileAndColor = new Map<string, Array<ColorOccurrence>>();
  for (const occurrence of occurrences) {
    const key = `${occurrence.file}\u0000${occurrence.normalized}`;
    let bucket = occurrencesByFileAndColor.get(key);
    if (Predicate.isUndefined(bucket)) {
      bucket = [];
      occurrencesByFileAndColor.set(key, bucket);
    }
    bucket.push(occurrence);
  }

  const violations: Array<NewColorViolation> = [];
  for (const file of Object.keys(actualCounts).sort()) {
    const fileMap = actualCounts[file];
    if (Predicate.isUndefined(fileMap)) continue;
    const baselineFileMap = baseline.files[file] ?? {};
    for (const normalized of Object.keys(fileMap).sort()) {
      const actualCount = fileMap[normalized] ?? 0;
      const allowedCount = baselineFileMap[normalized] ?? 0;
      if (actualCount > allowedCount) {
        violations.push({
          file,
          normalized,
          allowedCount,
          actualCount,
          occurrences: occurrencesByFileAndColor.get(`${file}\u0000${normalized}`) ?? [],
        });
      }
    }
  }

  const staleAllowances: Array<StaleBaselineAllowance> = [];
  const ratchetedFiles: Record<string, Record<string, number>> = {};
  for (const file of Object.keys(baseline.files).sort()) {
    const baselineFileMap = baseline.files[file];
    if (Predicate.isUndefined(baselineFileMap)) continue;
    const actualFileMap = actualCounts[file] ?? {};
    const nextColorMap: Record<string, number> = {};

    for (const normalized of Object.keys(baselineFileMap).sort()) {
      const allowedCount = baselineFileMap[normalized] ?? 0;
      const actualCount = actualFileMap[normalized] ?? 0;
      if (actualCount < allowedCount) {
        staleAllowances.push({
          file,
          normalized,
          allowedCount,
          actualCount,
        });
      }
      const tightenedCount = Math.min(allowedCount, actualCount);
      if (tightenedCount > 0) {
        nextColorMap[normalized] = tightenedCount;
      }
    }

    if (Object.keys(nextColorMap).length > 0) {
      ratchetedFiles[file] = nextColorMap;
    }
  }

  let baselineUpdated = false;
  if (mode === "ratchet" && staleAllowances.length > 0) {
    const nextJson = formatBaselineJson({
      designatedThemeTokenFiles: [...designatedTokens],
      files: ratchetedFiles,
    });
    yield* fs.writeFileString(baselinePath, nextJson).pipe(
      Effect.mapError(
        (platformError) =>
          new UiColorIoFailure({
            message: `Failed writing ratcheted baseline ${baselinePath}: ${platformError.message}`,
          }),
      ),
    );
    baselineUpdated = true;
  }

  const effectiveStaleAllowances = mode === "ratchet" ? [] : staleAllowances;
  if (violations.length > 0 || effectiveStaleAllowances.length > 0) {
    return {
      _tag: "Failed",
      scannedFileCount: scannedFiles.length,
      violations,
      staleAllowances: effectiveStaleAllowances,
      report: formatFailureReport(violations, effectiveStaleAllowances, designatedTokens),
    };
  }

  const effectiveBaselineFiles = mode === "ratchet" ? ratchetedFiles : baseline.files;
  let ratchetedFileCount = 0;
  let ratchetedColorCount = 0;
  for (const file of Object.keys(effectiveBaselineFiles)) {
    const colors = effectiveBaselineFiles[file];
    if (Predicate.isUndefined(colors)) continue;
    ratchetedFileCount += 1;
    for (const color of Object.keys(colors)) {
      ratchetedColorCount += colors[color] ?? 0;
    }
  }

  return {
    _tag: "Passed",
    scannedFileCount: scannedFiles.length,
    ratchetedFileCount,
    ratchetedColorCount,
    baselineUpdated,
  };
});

export const runUiColorCheck = Effect.fn("runUiColorCheck")(function* (
  options: UiColorCheckOptions,
): Effect.fn.Return<
  void,
  UiColorCheckFailure | UiColorIoFailure,
  FileSystem.FileSystem | Path.Path | Stdio
> {
  const outcome = yield* evaluateUiColorCheck(options);
  return yield* Match.value(outcome).pipe(
    Match.tag(
      "Passed",
      ({ scannedFileCount, ratchetedFileCount, ratchetedColorCount, baselineUpdated }) => {
        const ratchetSuffix = baselineUpdated ? " [baseline ratcheted down]" : "";
        return writeStdout(
          `UI color check passed: ${scannedFileCount} UI files scanned (${ratchetedColorCount} legacy colors ratcheted across ${ratchetedFileCount} files, 0 new raw hardcoded colors).${ratchetSuffix}\n`,
        );
      },
    ),
    Match.tag("Failed", ({ report }) =>
      Effect.gen(function* () {
        yield* writeStderr(report);
        return yield* new UiColorCheckFailure({ message: report.trim() });
      }),
    ),
    Match.exhaustive,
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
  const mode: UiColorCheckMode = process.argv.includes("--ratchet") ? "ratchet" : "check";
  yield* runUiColorCheck({
    rootDir: process.cwd(),
    mode,
  });
}).pipe(Effect.provide(PlatformLayer));

if (Predicate.isNotUndefined(process.argv[1])) {
  NodeRuntime.runMain(main, { disableErrorReporting: true });
}
