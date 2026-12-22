import { Schema } from "effect";
import { parse as parseToml, stringify as stringifyToml, TomlDate, type TomlTable, type TomlValue } from "smol-toml";

import { formatConfigPath } from "../domain/config-path.ts";
import {
  type ConfigObject,
  ConfigRepresentationError,
  isNativeBigInt,
  isNativeObject,
  isNativeScalar,
  type NativeConfigObject,
  type NativeConfigValue,
  nativeToConfigJson,
  nativeValueAt,
  nativeValuesEqual,
  nestNativeValue,
  segmentsEqual,
  segmentsStartWith,
} from "./config-value.ts";

/**
 * TOML config edits rewrite only the statements that define owned keys.
 * Comments, blank lines, key order and the literal spelling of every other
 * value (`1.0`, dates, big integers, string styles) keep their exact bytes,
 * which parse-and-stringify through smol-toml could not do.
 */

interface TomlHeader {
  readonly path: ReadonlyArray<string>;
  readonly array: boolean;
  /** Inside an array of tables, where config paths cannot address values. */
  readonly inArray: boolean;
  readonly start: number;
  readonly lineEnd: number;
}

interface TomlPair {
  readonly table: ReadonlyArray<string>;
  readonly path: ReadonlyArray<string>;
  readonly inArray: boolean;
  /** Index into headers; -1 for the root table. */
  readonly header: number;
  readonly start: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly lineEnd: number;
}

interface ScannedToml {
  readonly headers: ReadonlyArray<TomlHeader>;
  readonly pairs: ReadonlyArray<TomlPair>;
}

interface InlineTableEntry {
  readonly start: number;
  readonly key: ReadonlyArray<string>;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly comma?: number | undefined;
}

const BasicEscape = Schema.Literals(["b", "t", "n", "f", "r", "e", "\"", "\\"]);

const basicEscapes = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\u001b",
  "\"": "\"",
  "\\": "\\",
} satisfies Record<typeof BasicEscape.Type, string>;

const createTomlScanner = (text: string) => {
  let position = 0;
  const fail = (message: string): never => {
    const before = text.slice(0, position);
    throw new SyntaxError(
      `${message} at line ${before.split("\n").length} column ${position - before.lastIndexOf("\n")}`,
    );
  };
  const skipBlanks = (): void => {
    while (text[position] === " " || text[position] === "\t") position += 1;
  };
  const skipTrivia = (): void => {
    while (position < text.length) {
      const character = text[position];
      if (character === " " || character === "\t" || character === "\r" || character === "\n") {
        position += 1;
        continue;
      }
      if (character === "#") {
        while (position < text.length && text[position] !== "\n") position += 1;
        continue;
      }
      return;
    }
  };
  const skipLineRest = (): number => {
    skipBlanks();
    if (text[position] === "#") {
      while (position < text.length && text[position] !== "\n" && text[position] !== "\r") position += 1;
    }
    const end = position;
    if (text.startsWith("\r\n", position)) position += 2;
    else if (text[position] === "\n") position += 1;
    else if (position < text.length) fail("expected the end of the line");
    return end;
  };
  const scanBasicString = (): string => {
    position += 1;
    let value = "";
    while (text[position] !== "\"") {
      const character = text[position];
      if (character === undefined || character === "\n") fail("unterminated string");
      if (character === "\\") {
        const escape = text[position + 1]!;
        const width = escape === "u" ? 4 : escape === "U" ? 8 : escape === "x" ? 2 : 0;
        if (width > 0) {
          value += String.fromCodePoint(Number.parseInt(text.slice(position + 2, position + 2 + width), 16));
          position += 2 + width;
          continue;
        }
        const decoded = Schema.is(BasicEscape)(escape) ? basicEscapes[escape] : undefined;
        if (decoded === undefined) fail("invalid string escape");
        value += decoded;
        position += 2;
        continue;
      }
      value += character;
      position += 1;
    }
    position += 1;
    return value;
  };
  const scanKey = (): ReadonlyArray<string> => {
    const segments: Array<string> = [];
    for (;;) {
      skipBlanks();
      if (text[position] === "\"") {
        segments.push(scanBasicString());
      } else if (text[position] === "'") {
        const end = text.indexOf("'", position + 1);
        if (end === -1 || text.slice(position, end).includes("\n")) fail("unterminated literal string");
        segments.push(text.slice(position + 1, end));
        position = end + 1;
      } else {
        const start = position;
        while (position < text.length && /[A-Za-z0-9_-]/u.test(text[position]!)) position += 1;
        if (position === start) fail("expected a key");
        segments.push(text.slice(start, position));
      }
      skipBlanks();
      if (text[position] !== ".") return segments;
      position += 1;
    }
  };
  const skipQuoted = (): boolean => {
    for (const delimiter of ["\"\"\"", "'''"]) {
      if (!text.startsWith(delimiter, position)) continue;
      position += 3;
      for (;;) {
        if (position >= text.length) fail("unterminated multi-line string");
        if (delimiter === "\"\"\"" && text[position] === "\\") {
          position += 2;
          continue;
        }
        if (text.startsWith(delimiter, position)) {
          position += 3;
          // Up to two quote characters directly before the closing delimiter
          // belong to the string content.
          for (let extra = 0; extra < 2 && text[position] === delimiter[0]; extra += 1) position += 1;
          return true;
        }
        position += 1;
      }
    }
    if (text[position] === "\"") {
      scanBasicString();
      return true;
    }
    if (text[position] === "'") {
      const end = text.indexOf("'", position + 1);
      if (end === -1) fail("unterminated literal string");
      position = end + 1;
      return true;
    }
    return false;
  };
  const scanValue = (): void => {
    if (skipQuoted()) return;
    if (text[position] === "[" || text[position] === "{") {
      let depth = 0;
      do {
        if (skipQuoted()) continue;
        const character = text[position];
        if (character === undefined) fail("unterminated array or inline table");
        if (character === "#") {
          while (position < text.length && text[position] !== "\n") position += 1;
          continue;
        }
        if (character === "[" || character === "{") depth += 1;
        if (character === "]" || character === "}") depth -= 1;
        position += 1;
      } while (depth > 0);
      return;
    }
    const start = position;
    while (position < text.length && !/[\s,\]}#]/u.test(text[position]!)) position += 1;
    // An offset date-time may separate the date and time with one space.
    if (/^\d{4}-\d{2}-\d{2}$/u.test(text.slice(start, position)) && /^ \d{2}:/u.test(text.slice(position, position + 4))) {
      position += 1;
      while (position < text.length && !/[\s,\]}#]/u.test(text[position]!)) position += 1;
    }
    if (position === start) fail("expected a value");
  };
  return {
    get position() { return position; },
    set position(next: number) { position = next; },
    fail,
    skipBlanks,
    skipTrivia,
    skipLineRest,
    scanKey,
    scanValue,
  };
};

const splitBom = (text: string): readonly [bom: string, body: string] =>
  text.startsWith("\uFEFF") ? ["\uFEFF", text.slice(1)] : ["", text];

const scanToml = (text: string): ScannedToml => {
  const headers: Array<TomlHeader> = [];
  const pairs: Array<TomlPair> = [];
  const arrayTables: Array<ReadonlyArray<string>> = [];
  const scanner = createTomlScanner(text);
  let table: ReadonlyArray<string> = [];
  let tableInArray = false;
  while (scanner.position < text.length) {
    const character = text[scanner.position]!;
    if (character === " " || character === "\t" || character === "\r" || character === "\n") {
      scanner.position += 1;
      continue;
    }
    if (character === "#") {
      scanner.skipLineRest();
      continue;
    }
    const start = scanner.position;
    if (character === "[") {
      const array = text[scanner.position + 1] === "[";
      scanner.position += array ? 2 : 1;
      const path = scanner.scanKey();
      if (!text.startsWith(array ? "]]" : "]", scanner.position)) scanner.fail("expected the end of a table header");
      scanner.position += array ? 2 : 1;
      const lineEnd = scanner.skipLineRest();
      const inArray = array || arrayTables.some((entry) => entry.length < path.length && segmentsStartWith(path, entry));
      if (array) arrayTables.push(path);
      headers.push({ path, array, inArray, start, lineEnd });
      table = path;
      tableInArray = inArray;
      continue;
    }
    const key = scanner.scanKey();
    if (text[scanner.position] !== "=") scanner.fail("expected '=' after a key");
    scanner.position += 1;
    scanner.skipBlanks();
    const valueStart = scanner.position;
    scanner.scanValue();
    const valueEnd = scanner.position;
    const lineEnd = scanner.skipLineRest();
    pairs.push({
      table,
      path: [...table, ...key],
      inArray: tableInArray,
      header: headers.length - 1,
      start,
      valueStart,
      valueEnd,
      lineEnd,
    });
  }
  return { headers, pairs };
};

const scanInlineTable = (tableText: string): ReadonlyArray<InlineTableEntry> => {
  const scanner = createTomlScanner(tableText);
  if (tableText[0] !== "{") scanner.fail("expected '{' to start an inline table");
  scanner.position = 1;
  const entries: Array<InlineTableEntry> = [];
  for (;;) {
    scanner.skipTrivia();
    if (tableText[scanner.position] === "}") {
      scanner.position += 1;
      return entries;
    }
    const start = scanner.position;
    const key = scanner.scanKey();
    scanner.skipTrivia();
    if (tableText[scanner.position] !== "=") scanner.fail("expected '=' after an inline table key");
    scanner.position += 1;
    scanner.skipTrivia();
    const valueStart = scanner.position;
    scanner.scanValue();
    const valueEnd = scanner.position;
    scanner.skipTrivia();
    let comma: number | undefined;
    if (tableText[scanner.position] === ",") {
      comma = scanner.position;
      scanner.position += 1;
    }
    entries.push({ start, key, valueStart, valueEnd, comma });
    if (comma === undefined) {
      scanner.skipTrivia();
      if (tableText[scanner.position] !== "}") scanner.fail("expected ',' or '}' inside an inline table");
    }
  }
};

const readTomlRaw = (text: string): TomlTable => parseToml(text, { integersAsBigInt: "asNeeded" });

const toNativeValue = (value: TomlValue): NativeConfigValue => {
  if (value instanceof TomlDate || isNativeBigInt(value) || isNativeScalar(value)) return value;
  if (Array.isArray(value)) return value.map(toNativeValue);
  return toNativeObject(value);
};

const toNativeObject = (table: TomlTable): NativeConfigObject =>
  Object.fromEntries(Object.entries(table).map(([key, entry]) => [key, toNativeValue(entry)]));

/**
 * Parse a TOML document preserving native `TomlDate` and out-of-range 64-bit
 * `bigint` values.
 */
export const readTomlNativeDocument = (text: string): NativeConfigObject => toNativeObject(readTomlRaw(text));

/**
 * Parse a TOML document into JSON-shaped config values. Datetimes read as their
 * TOML text and integers outside the safe range as the nearest number.
 */
export const readTomlDocument = (text: string): ConfigObject =>
  Object.fromEntries(
    Object.entries(readTomlNativeDocument(text)).map(([key, entry]) => [key, nativeToConfigJson(entry)]),
  );

const eolOf = (text: string): string => text.includes("\r\n") ? "\r\n" : "\n";

const lineStart = (text: string, position: number): number => text.lastIndexOf("\n", position - 1) + 1;

const afterLineBreak = (text: string, position: number): number =>
  text.startsWith("\r\n", position) ? position + 2 : text[position] === "\n" ? position + 1 : position;

const tomlKey = (segments: ReadonlyArray<string>): string =>
  segments.map((segment) =>
    /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : stringifyToml({ v: segment }).slice(4).trimEnd()
  ).join(".");

const floatLiteral = (literal: string): boolean =>
  /^[+-]?(?:inf|nan)$/u.test(literal)
  || (/^[+-]?\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?[\d_]+)?$/u.test(literal) && /[.eE]/u.test(literal));

/** Throw a ConfigRepresentationError naming the key when a value holds null, which TOML cannot write. */
export const rejectNull = (value: NativeConfigValue, path: ReadonlyArray<string>): void => {
  if (value === null) {
    throw new ConfigRepresentationError(`TOML has no null value, so ${formatConfigPath(path)} cannot be written`);
  }
  if (Array.isArray(value)) value.forEach((entry: NativeConfigValue) => rejectNull(entry, path));
  else if (isNativeObject(value)) {
    for (const [key, entry] of Object.entries(value)) rejectNull(entry, [...path, key]);
  }
};

/** An inline TOML value; an integral number replacing a float literal stays a float. */
const inlineValue = (value: NativeConfigValue, previousLiteral?: string): string => {
  if (Array.isArray(value)) {
    return value.length === 0 ? "[]" : `[ ${value.map((entry: NativeConfigValue) => inlineValue(entry)).join(", ")} ]`;
  }
  if (isNativeObject(value)) {
    const entries = Object.entries(value);
    return entries.length === 0
      ? "{}"
      : `{ ${entries.map(([key, entry]) => `${tomlKey([key])} = ${inlineValue(entry)}`).join(", ")} }`;
  }
  if (
    Schema.is(Schema.Number)(value)
    && Number.isSafeInteger(value)
    && previousLiteral !== undefined
    && floatLiteral(previousLiteral.trim())
  ) {
    return `${value}.0`;
  }
  return stringifyToml({ v: value }).slice(4).trimEnd();
};

const replacePairValue = (text: string, pair: TomlPair, value: NativeConfigValue): string => {
  rejectNull(value, pair.path);
  return text.slice(0, pair.valueStart)
    + inlineValue(value, text.slice(pair.valueStart, pair.valueEnd))
    + text.slice(pair.valueEnd);
};

const pairLineSpan = (text: string, pair: TomlPair): readonly [number, number] =>
  [lineStart(text, pair.start), afterLineBreak(text, pair.lineEnd)];

/** Start of the comment lines written directly above a header, which belong to it. */
const attachedCommentStart = (text: string, header: TomlHeader): number => {
  let start = lineStart(text, header.start);
  while (start > 0) {
    const previous = lineStart(text, start - 1);
    if (!text.slice(previous, start).trimStart().startsWith("#")) break;
    start = previous;
  }
  return start;
};

const regionEnd = (text: string, scanned: ScannedToml, index: number): number => {
  const next = scanned.headers[index + 1];
  return next === undefined ? text.length : attachedCommentStart(text, next);
};

/** A pair inside an inline value takes its whole new value from the target document. */
const rerenderPair = (text: string, pair: TomlPair, target: NativeConfigObject): string => {
  const value = nativeValueAt(target, pair.path);
  if (value === undefined) {
    const [start, end] = pairLineSpan(text, pair);
    return text.slice(0, start) + text.slice(end);
  }
  return replacePairValue(text, pair, value);
};

const removeInlineEntry = (
  tableText: string,
  entries: ReadonlyArray<InlineTableEntry>,
  index: number,
): string => {
  if (entries.length === 1) return "{}";
  if (index < entries.length - 1) {
    return tableText.slice(0, entries[index]!.start) + tableText.slice(entries[index + 1]!.start);
  }
  const previous = entries[index - 1]!;
  const current = entries[index]!;
  const end = current.comma !== undefined ? current.comma + 1 : current.valueEnd;
  return tableText.slice(0, previous.valueEnd) + tableText.slice(end);
};

/** Remove a nested path from a TOML inline table without rewriting unrelated siblings. */
const deleteInInlineTable = (tableText: string, path: ReadonlyArray<string>): string => {
  const entries = scanInlineTable(tableText);
  const containerIndex = entries.findIndex((entry) =>
    entry.key.length < path.length && segmentsStartWith(path, entry.key)
  );
  if (containerIndex !== -1) {
    const container = entries[containerIndex]!;
    if (tableText[container.valueStart] !== "{") return tableText;
    const updated = deleteInInlineTable(
      tableText.slice(container.valueStart, container.valueEnd),
      path.slice(container.key.length),
    );
    if (scanInlineTable(updated).length === 0) return removeInlineEntry(tableText, entries, containerIndex);
    return tableText.slice(0, container.valueStart) + updated + tableText.slice(container.valueEnd);
  }
  let next = tableText;
  for (;;) {
    const current = scanInlineTable(next);
    const index = current.findIndex((entry) => segmentsStartWith(entry.key, path));
    if (index === -1) return next;
    next = removeInlineEntry(next, current, index);
  }
};

const updateInlineTableObject = (
  tableText: string,
  current: NativeConfigObject,
  value: NativeConfigObject,
): string => {
  let updated = tableText;
  for (const [key, entry] of Object.entries(value)) updated = setInInlineTable(updated, [key], entry);
  for (const key of Object.keys(current)) {
    if (!Object.hasOwn(value, key)) updated = deleteInInlineTable(updated, [key]);
  }
  return updated;
};

/** Set a path inside a TOML inline table while leaving untouched siblings byte-exact. */
const setInInlineTable = (tableText: string, path: ReadonlyArray<string>, value: NativeConfigValue): string => {
  const entries = scanInlineTable(tableText);
  const exact = entries.find((entry) => segmentsEqual(entry.key, path));
  if (exact !== undefined) {
    if (tableText[exact.valueStart] === "{" && isNativeObject(value)) {
      const nestedText = tableText.slice(exact.valueStart, exact.valueEnd);
      const nested = readTomlNativeDocument(`v = ${nestedText}`)["v"];
      if (isNativeObject(nested)) {
        return tableText.slice(0, exact.valueStart)
          + updateInlineTableObject(nestedText, nested, value)
          + tableText.slice(exact.valueEnd);
      }
    }
    const previousLiteral = tableText.slice(exact.valueStart, exact.valueEnd);
    const previousRaw = readTomlRaw(`v = ${previousLiteral}`)["v"];
    if (previousRaw !== undefined && nativeValuesEqual(toNativeValue(previousRaw), value)) {
      return tableText;
    }
    return tableText.slice(0, exact.valueStart) + inlineValue(value, previousLiteral) + tableText.slice(exact.valueEnd);
  }
  const container = entries.find((entry) => entry.key.length < path.length && segmentsStartWith(path, entry.key));
  if (container !== undefined) {
    const updated = setInInlineTable(
      tableText.slice(container.valueStart, container.valueEnd),
      path.slice(container.key.length),
      value,
    );
    return tableText.slice(0, container.valueStart) + updated + tableText.slice(container.valueEnd);
  }
  if (entries.some((entry) => entry.key.length > path.length && segmentsStartWith(entry.key, path))) {
    if (isNativeObject(value)) {
      let updated = tableText;
      for (const [key, entry] of Object.entries(value)) updated = setInInlineTable(updated, [...path, key], entry);
      const currentSub = nativeValueAt(readTomlNativeDocument(`v = ${updated}`)["v"], path);
      if (isNativeObject(currentSub)) {
        for (const key of Object.keys(currentSub)) {
          if (!Object.hasOwn(value, key)) updated = deleteInInlineTable(updated, [...path, key]);
        }
      }
      return Object.keys(value).length === 0 && nativeValueAt(readTomlNativeDocument(`v = ${updated}`)["v"], path) === undefined
        ? setInInlineTable(updated, path, {})
        : updated;
    }
    return setInInlineTable(deleteInInlineTable(tableText, path), path, value);
  }
  // Use a dotted key when a sibling already opened a prefix table via dotted keys.
  const sharesDottedPrefix = path.length > 1 && entries.some((entry) => entry.key[0] === path[0]);
  const pairText = sharesDottedPrefix || path.length === 1
    ? `${tomlKey(path)} = ${inlineValue(value)}`
    : `${tomlKey([path[0]!])} = ${inlineValue(nestNativeValue(path.slice(1), value))}`;
  if (entries.length === 0) return `{ ${pairText} }`;
  const last = entries.at(-1)!;
  if (last.comma !== undefined) {
    return `${tableText.slice(0, last.comma + 1)} ${pairText}${tableText.slice(last.comma + 1)}`;
  }
  return `${tableText.slice(0, last.valueEnd)}, ${pairText}${tableText.slice(last.valueEnd)}`;
};

const deleteSubtree = (text: string, path: ReadonlyArray<string>, target: NativeConfigObject): string => {
  const scanned = scanToml(text);
  const container = scanned.pairs.find((pair) =>
    !pair.inArray && pair.path.length < path.length && segmentsStartWith(path, pair.path)
  );
  if (container !== undefined) {
    if (text[container.valueStart] === "{") {
      const updated = deleteInInlineTable(
        text.slice(container.valueStart, container.valueEnd),
        path.slice(container.path.length),
      );
      if (scanInlineTable(updated).length === 0) {
        const [start, end] = pairLineSpan(text, container);
        return text.slice(0, start) + text.slice(end);
      }
      return text.slice(0, container.valueStart) + updated + text.slice(container.valueEnd);
    }
    return rerenderPair(text, container, target);
  }
  const ranges: Array<readonly [number, number]> = [];
  scanned.headers.forEach((header, index) => {
    if (segmentsStartWith(header.path, path)) {
      ranges.push([lineStart(text, header.start), regionEnd(text, scanned, index)]);
    }
  });
  for (const pair of scanned.pairs) {
    if (!segmentsStartWith(pair.path, path)) continue;
    const span = pairLineSpan(text, pair);
    if (!ranges.some(([start, end]) => span[0] >= start && span[1] <= end)) ranges.push(span);
  }
  return ranges
    .sort((left, right) => right[0] - left[0])
    .reduce((result, [start, end]) => result.slice(0, start) + result.slice(end), text);
};

const insertAfterLine = (text: string, lineEnd: number, line: string): string =>
  `${text.slice(0, lineEnd)}${eolOf(text)}${line}${text.slice(lineEnd)}`;

const insertBlock = (text: string, position: number, block: string): string => {
  const eol = eolOf(text);
  let before = text.slice(0, position);
  const after = text.slice(position);
  if (before.length > 0 && !before.endsWith("\n")) before += eol;
  if (before.trim().length > 0 && !before.endsWith(`${eol}${eol}`)) before += eol;
  const body = block.replaceAll("\n", eol);
  return before + body + (after.length > 0 && !after.startsWith(eol) ? eol : "") + after;
};

const sectionPosition = (text: string, scanned: ScannedToml, path: ReadonlyArray<string>): number => {
  let best = -1;
  let bestShared = 0;
  scanned.headers.forEach((header, index) => {
    let shared = 0;
    while (shared < Math.min(header.path.length, path.length) && header.path[shared] === path[shared]) shared += 1;
    if (shared > 0 && shared >= bestShared) {
      best = index;
      bestShared = shared;
    }
  });
  return best === -1 ? text.length : regionEnd(text, scanned, best);
};

const insertValue = (text: string, path: ReadonlyArray<string>, value: NativeConfigValue): string => {
  rejectNull(value, path);
  const scanned = scanToml(text);
  const asSection = isNativeObject(value)
    || (Array.isArray(value) && value.length > 0 && value.every(isNativeObject));
  if (asSection) {
    const section = isNativeObject(value) && Object.keys(value).length === 0
      ? `[${tomlKey(path)}]\n`
      : stringifyToml(nestNativeValue(path, value));
    return insertBlock(text, sectionPosition(text, scanned, path), section);
  }
  const parent = path.slice(0, -1);
  const pairLine = (relative: ReadonlyArray<string>, indentation: string) =>
    `${indentation}${tomlKey(relative)} = ${inlineValue(value)}`;
  const indentationOf = (pair: TomlPair) => /^[ \t]*/u.exec(text.slice(lineStart(text, pair.start)))![0];
  if (parent.length === 0) {
    const last = scanned.pairs.filter((pair) => pair.header === -1).at(-1);
    if (last !== undefined) return insertAfterLine(text, last.lineEnd, pairLine(path, indentationOf(last)));
    const first = scanned.headers[0];
    if (first === undefined) return insertBlock(text, text.length, `${pairLine(path, "")}\n`);
    const position = attachedCommentStart(text, first);
    const eol = eolOf(text);
    return `${text.slice(0, position)}${pairLine(path, "")}${eol}${eol}${text.slice(position)}`;
  }
  const hostIndex = scanned.headers.findIndex((header) =>
    !header.array && !header.inArray && segmentsEqual(header.path, parent)
  );
  if (hostIndex !== -1) {
    const last = scanned.pairs.filter((pair) => pair.header === hostIndex).at(-1);
    return last === undefined
      ? insertAfterLine(text, scanned.headers[hostIndex]!.lineEnd, pairLine(path.slice(-1), ""))
      : insertAfterLine(text, last.lineEnd, pairLine(path.slice(-1), indentationOf(last)));
  }
  // A parent built from dotted keys (`[a]` holding `b.c = 1`) grows by another
  // dotted key in the same table, which keeps the table defined in one place.
  const dotted = scanned.pairs.filter((pair) =>
    !pair.inArray
    && pair.path.length > parent.length
    && segmentsStartWith(pair.path, parent)
    && segmentsStartWith(parent, pair.table)
  ).at(-1);
  if (dotted !== undefined) {
    return insertAfterLine(text, dotted.lineEnd, pairLine(path.slice(dotted.table.length), indentationOf(dotted)));
  }
  return insertBlock(
    text,
    sectionPosition(text, scanned, parent),
    `[${tomlKey(parent)}]\n${pairLine(path.slice(-1), "")}\n`,
  );
};

const setTomlBody = (
  text: string,
  path: ReadonlyArray<string>,
  value: NativeConfigValue,
  target: NativeConfigObject,
): string => {
  rejectNull(value, path);
  const current = nativeValueAt(readTomlNativeDocument(text), path);
  if (current !== undefined && nativeValuesEqual(current, value)) return text;
  const scanned = scanToml(text);
  const container = scanned.pairs.find((pair) =>
    !pair.inArray && pair.path.length < path.length && segmentsStartWith(path, pair.path)
  );
  if (container !== undefined) {
    if (text[container.valueStart] === "{") {
      const updated = setInInlineTable(
        text.slice(container.valueStart, container.valueEnd),
        path.slice(container.path.length),
        value,
      );
      return text.slice(0, container.valueStart) + updated + text.slice(container.valueEnd);
    }
    return rerenderPair(text, container, target);
  }
  const exact = scanned.pairs.find((pair) => !pair.inArray && segmentsEqual(pair.path, path));
  if (exact !== undefined) {
    if (text[exact.valueStart] === "{" && isNativeObject(value) && isNativeObject(current)) {
      return text.slice(0, exact.valueStart)
        + updateInlineTableObject(text.slice(exact.valueStart, exact.valueEnd), current, value)
        + text.slice(exact.valueEnd);
    }
    return replacePairValue(text, exact, value);
  }
  if (isNativeObject(value) && isNativeObject(current)) {
    // A table defined by a header or dotted keys is edited key by key, so
    // comments and untouched values inside it survive.
    let next = text;
    for (const [key, entry] of Object.entries(value)) next = setTomlBody(next, [...path, key], entry, target);
    for (const key of Object.keys(current)) {
      if (!Object.hasOwn(value, key)) next = deleteSubtree(next, [...path, key], target);
    }
    return nativeValueAt(readTomlNativeDocument(next), path) === undefined ? insertValue(next, path, {}) : next;
  }
  return insertValue(current === undefined ? text : deleteSubtree(text, path, target), path, value);
};

/**
 * Set the value at literal key segments. `target` is the whole document the
 * edit sequence is converging on; it supplies the new text of an inline table
 * or array that contains the key.
 */
export const setTomlValue = (
  text: string,
  path: ReadonlyArray<string>,
  value: NativeConfigValue,
  target: NativeConfigObject,
): string => {
  const [bom, body] = splitBom(text);
  return bom + setTomlBody(body, path, value, target);
};

/**
 * Remove the value at literal key segments, then every ancestor table left
 * empty, matching removeConfigPath on the parsed document.
 */
export const removeTomlValue = (text: string, path: ReadonlyArray<string>, target: NativeConfigObject): string => {
  const [bom, body] = splitBom(text);
  const document = readTomlNativeDocument(body);
  for (let depth = 1; depth < path.length; depth += 1) {
    if (!isNativeObject(nativeValueAt(document, path.slice(0, depth)))) return text;
  }
  let next = deleteSubtree(body, path, target);
  let remaining: NativeConfigObject | undefined;
  for (let depth = path.length - 1; depth > 0; depth -= 1) {
    remaining ??= readTomlNativeDocument(next);
    const ancestor = nativeValueAt(remaining, path.slice(0, depth));
    if (ancestor === undefined) continue;
    if (!isNativeObject(ancestor) || Object.keys(ancestor).length > 0) break;
    next = deleteSubtree(next, path.slice(0, depth), target);
    remaining = undefined;
  }
  return bom + next;
};
