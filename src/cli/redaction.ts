import { Schema } from "effect";

/** Redact recognizable credential syntax before text crosses a CLI output boundary. */

import {
  collectLiteralCredentialValues,
  credentialAssignments,
  commandFlag,
  isEnvironmentReference,
  isSecretField,
  isEncodedEnvironmentReference,
  isSupersededAuthSchemeMatch,
  privateKeyBlock,
  quotedCredentialKey,
  urlUserInformation,
} from "../secrets/credential-policy.ts";

const replacement = "[REDACTED]";

interface RedactionRange { start: number; end: number; quoted?: boolean }

const renderRanges = (text: string, ranges: Array<RedactionRange>): string => {
  ranges.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: Array<RedactionRange> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start <= previous.end) {
      if (range.start === previous.start && range.end === previous.end) previous.quoted ||= range.quoted === true;
      else if (range.end > previous.end) previous.quoted = false;
      previous.end = Math.max(previous.end, range.end);
    }
    else merged.push({ ...range });
  }
  let cursor = 0;
  let result = "";
  for (const range of merged) {
    result += text.slice(cursor, range.start) + (range.quoted ? JSON.stringify(replacement) : replacement);
    cursor = range.end;
  }
  return result + text.slice(cursor);
};

const literalRanges = (
  text: string,
  secrets: ReadonlyArray<string>,
): Array<RedactionRange> => {
  const markers: Array<RedactionRange> = [];
  for (let start = text.indexOf(replacement); start !== -1;
    start = text.indexOf(replacement, start + replacement.length)) {
    markers.push({ start, end: start + replacement.length });
  }
  const ranges = [...markers];
  for (const secret of new Set(secrets)) {
    if (secret.length === 0 || secret === replacement) continue;
    let pending: RedactionRange | undefined;
    let markerIndex = 0;
    for (let start = text.indexOf(secret); start !== -1;
      start = text.indexOf(secret, start + 1)) {
      const end = start + secret.length;
      while (markerIndex < markers.length && markers[markerIndex]!.end <= start) markerIndex += 1;
      const marker = markers[markerIndex];
      if (marker !== undefined && start >= marker.start && end <= marker.end) continue;
      // Coalesce before allocating: a megabyte of repeated one-character
      // credentials must not allocate a million ranges or expand tenfold.
      if (pending !== undefined && start <= pending.end) pending.end = Math.max(pending.end, end);
      else {
        if (pending !== undefined) ranges.push(pending);
        pending = { start, end };
      }
    }
    if (pending !== undefined) ranges.push(pending);
  }
  return ranges;
};

/** Scrub in-scope literal values without interpreting them as regular expressions. */
export const redactKnownValues = (text: string, secrets: ReadonlyArray<string>): string =>
  renderRanges(text, literalRanges(text, secrets));

const hasOnlySymbolicUrlCredentials = (prefix: string): boolean => {
  try {
    const url = new URL(`${prefix}redaction.invalid`);
    return [url.username, url.password].every((value) =>
      value === "" || isEncodedEnvironmentReference(decodeURIComponent(value)));
  } catch {
    return false;
  }
};

/**
 * This is a presentation safeguard, not a parser for arbitrary shell programs.
 * Callers must still avoid collecting raw authentication files or process output.
 */
export const redactText = (
  text: string,
  secrets: ReadonlyArray<string> = [],
): string => {
  const ranges: Array<RedactionRange> = [];
  for (const match of text.matchAll(privateKeyBlock)) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  for (const match of text.matchAll(urlUserInformation)) {
    if (!hasOnlySymbolicUrlCredentials(match[0])) {
      ranges.push({ start: match.index + match[1]!.length, end: match.index + match[0].length - 1 });
    }
  }
  for (const [pattern, valueGroup] of credentialAssignments) {
    for (const match of text.matchAll(pattern)) {
      if (isSupersededAuthSchemeMatch(text, match, valueGroup, true)) continue;
      const value = match[valueGroup]!;
      const end = match.index + match[0].length;
      const start = end - value.length;
      if (isEncodedEnvironmentReference(value)) continue;
      // Preserve JSON string delimiters; other assignment forms retain their
      // established unquoted redaction marker. All offsets refer to original text.
      const quotedJson = pattern === quotedCredentialKey && value.startsWith('"') && value.endsWith('"');
      ranges.push({ start: start + (quotedJson ? 1 : 0), end: end - (quotedJson ? 1 : 0), quoted: pattern === quotedCredentialKey && !quotedJson });
    }
  }
  // Escaped JSON keys need decoding too. Non-string values are not collected
  // as secret strings, so mask their own token without touching other scalars.
  for (const match of text.matchAll(/("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gu)) {
    const encoded = match[2]!;
    if (encoded.startsWith('"')) continue;
    try {
      const key = Schema.decodeUnknownSync(Schema.String)(JSON.parse(match[1]!));
      if (isSecretField(key)) {
        const end = match.index + match[0].length;
        ranges.push({ start: end - encoded.length, end, quoted: true });
      }
    } catch { /* Ordinary text assignment safeguards remain active. */ }
  }
  const known = [...new Set([...collectLiteralCredentialValues(text), ...secrets])]
    .filter((value) => value.length > 0 && value !== replacement);
  // Native JSON may spell the same value with different Unicode/slash escapes.
  // Compare decoded string values, then mask the whole original string body;
  // do not recursively decode literal backslash sequences or rewrite the input.
  for (const match of text.matchAll(/"(?:\\.|[^"\\])*"/gu)) {
    try {
      const decoded = Schema.decodeUnknownSync(Schema.String)(JSON.parse(match[0]));
      if (known.some((value) => decoded.includes(value))) {
        ranges.push({ start: match.index + 1, end: match.index + match[0].length - 1 });
      }
    } catch { /* Not a valid JSON string: raw literal matching still applies. */ }
  }
  return renderRanges(text, [...ranges, ...literalRanges(text, known)]);
};

/** Collect secret values bound to secret-shaped CLI flags (`--name=value` or `--name value`). */
export const collectArgumentSecretValues = (
  values: ReadonlyArray<string>,
): Array<string> => {
  const found = new Set<string>();
  const add = (raw: string): void => {
    if (raw.length === 0 || raw === replacement || isEncodedEnvironmentReference(raw)) return;
    found.add(raw);
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed !== raw && trimmed !== replacement && !isEncodedEnvironmentReference(trimmed)) {
      found.add(trimmed);
    }
    const authorization = /^(?:Bearer|Basic|Token)\s+(.+)$/iu.exec(trimmed);
    if (
      authorization?.[1] !== undefined
      && authorization[1] !== replacement
      && !isEncodedEnvironmentReference(authorization[1])
    ) {
      found.add(authorization[1]);
    }
  };
  let nextIsSecret = false;
  for (const value of values) {
    if (nextIsSecret) {
      nextIsSecret = false;
      add(value);
      continue;
    }
    const flag = commandFlag.exec(value);
    if (flag !== null && isSecretField(flag[1]!)) {
      if (flag[2] !== undefined) add(flag[2]);
      else nextIsSecret = true;
    }
  }
  return [...found];
};

/** Preserve argv structure while recognizing both --name=value and --name value. */
export const redactArguments = (
  values: ReadonlyArray<string>,
  secrets: ReadonlyArray<string> = [],
): Array<string> => {
  const combined = [...new Set([...secrets, ...collectArgumentSecretValues(values)])];
  let redactNext = false;
  return values.map((value) => {
    if (redactNext) {
      redactNext = false;
      return replacement;
    }
    const flag = commandFlag.exec(value);
    if (flag !== null && (isSecretField(flag[1]!) || flag[1] === "remote")) {
      if (flag[2] !== undefined) return `--${flag[1]}=${replacement}`;
      redactNext = true;
      return value;
    }
    return redactText(value, combined);
  });
};

const StringArray = Schema.Array(Schema.String);

const collectJsonSecrets = (value: Schema.Json): Array<string> => {
  if (Array.isArray(value)) {
    return Schema.is(StringArray)(value)
      ? [
        ...collectArgumentSecretValues(value),
        ...value.flatMap((entry) => collectLiteralCredentialValues(entry)),
      ]
      : value.flatMap(collectJsonSecrets);
  }
  if (Schema.is(Schema.String)(value)) return collectLiteralCredentialValues(value);
  if (
    value === null
    || Schema.is(Schema.Number)(value)
    || Schema.is(Schema.Boolean)(value)
  ) return [];
  const found: Array<string> = [];
  const namedSecret = "name" in value
    && Schema.is(Schema.String)(value.name)
    && isSecretField(value.name);
  for (const [key, entry] of Object.entries(value)) {
    if (
      Schema.is(Schema.String)(entry)
      && (isSecretField(key) || (namedSecret && key === "value"))
      && entry !== replacement
      && !isEnvironmentReference(entry)
    ) {
      found.push(entry);
    } else {
      found.push(...collectJsonSecrets(entry));
    }
  }
  return found;
};

const redactJsonNode = (
  value: Schema.Json,
  secrets: ReadonlyArray<string>,
): Schema.Json => {
  if (Array.isArray(value)) {
    return Schema.is(StringArray)(value)
      ? redactArguments(value, secrets)
      : value.map((entry) => redactJsonNode(entry, secrets));
  }
  if (Schema.is(Schema.String)(value)) return redactText(value, secrets);
  if (
    value === null
    || Schema.is(Schema.Number)(value)
    || Schema.is(Schema.Boolean)(value)
  ) return value;
  const result: { [key: string]: Schema.Json } = {};
  const namedSecret = "name" in value
    && Schema.is(Schema.String)(value.name)
    && isSecretField(value.name);
  for (const [key, entry] of Object.entries(value)) {
    Object.defineProperty(result, key, {
      enumerable: true,
      configurable: true,
      writable: true,
      value: (isSecretField(key) || (namedSecret && key === "value"))
          && !(Schema.is(Schema.String)(entry) && isEnvironmentReference(entry))
        ? replacement
        : redactJsonNode(entry, secrets),
    });
  }
  return result;
};

/** Structurally redact a JSON value without regex-rewriting serialized JSON syntax. */
export const redactJson = (
  value: Schema.Json,
  secrets: ReadonlyArray<string> = [],
): Schema.Json => {
  const known = [...new Set([...collectJsonSecrets(value), ...secrets])];
  return redactJsonNode(value, known);
};
