import { Schema } from "effect";

const isString = Schema.is(Schema.String);

/** Credential syntax shared by publication validation and CLI presentation. */
const credentialWords =
  "password|passwd|pwd|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?key|signing[-_]?key|tls[-_]?key|authorization|cookie|credential";
const credentialIdentifiers =
  "credentialValue|privateKey|signingKey|tlsKey|accessToken|refreshToken|apiKey|clientSecret|setCookie|proxyAuthorization";
const referenceIdentifiers = "(?:credential|secret|signingKey|tlsKey)(?:Reference|References|Ref|Name|Names)";

const credentialName = (end: string): string =>
  `(?!${referenceIdentifiers}${end})`
  + `(?:(?:[A-Za-z0-9_-]*[-_])?(?:${credentialWords})|${credentialIdentifiers})`;
const secretName = new RegExp(`^(?:${credentialName("$")})$`, "iu");
export const isSecretField = (name: string): boolean => secretName.test(name);

const environmentName = "[A-Za-z_][A-Za-z0-9_]*";
const environmentSymbol = `(?:\\$\\{(?:env:)?${environmentName}\\}|\\$${environmentName}|\\{env:${environmentName}\\})`;
const environmentReference = new RegExp(
  `^(?:(?:Bearer|Basic|Token)\\s+)?${environmentSymbol}$`,
  "u",
);
/** A symbolic reference carries no credential material. */
export const isEnvironmentReference = (value: string): boolean => environmentReference.test(value);
const embeddedEnvironmentReference = `(?:(?:Bearer|Basic|Token)\\s+)?${environmentSymbol}(?=$|[\\s&,;\\]}"'])`;

const embeddedName = credentialName("(?![A-Za-z0-9_-])");
const quotedValue = "\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'";
/**
 * Gaps between a credential name and its value. Redaction (`wide`) keeps `\s`:
 * masking something that isn't a credential costs nothing. Refusing a file
 * (`admitted`) needs the name and value on one line, or the value on the next
 * indented line as YAML allows; otherwise prose such as "without printing a
 * token:" followed by a code fence reads as a literal credential and fails
 * export, publication and every backup of that file.
 */
const wide = { around: "\\s*", after: "\\s*", flag: "\\s+" };
const admitted = { around: "[ \\t]*", after: "[ \\t]*(?:\\r?\\n[ \\t]+)?", flag: "[ \\t]+" };

const authHeaderName = /^(?:authorization|proxy-authorization)$/iu;
const wideAuthSchemeFollow = /^(?:Bearer|Basic|Token)\s+(?:\\(?!")|[^\s"',;}\]\\])/iu;
const admittedAuthSchemeFollow = /^(?:Bearer|Basic|Token)[ \t]+(?:\\(?!")|[^\s"',;}\]\\])/iu;

/**
 * True when an `assignedCredential` match only captured the scheme word
 * (`Bearer`, `Basic`, or `Token`) of an Authorization header that
 * `authorizationCredential` handles in full with its following secret.
 */
export const isSupersededAuthSchemeMatch = (
  text: string,
  match: RegExpExecArray,
  valueGroup: number,
  allowNewline = true,
): boolean => {
  if (valueGroup !== 4) return false;
  const field = match[2];
  const encoded = match[4];
  if (field === undefined || encoded === undefined || !authHeaderName.test(field)) return false;
  if (!/^(?:Bearer|Basic|Token)$/iu.test(encoded)) return false;
  const valueStart = match.index + match[0].length - encoded.length;
  return (allowNewline ? wideAuthSchemeFollow : admittedAuthSchemeFollow).test(text.slice(valueStart));
};

const assignmentPatterns = (gap: typeof wide) => {
  const assigned = new RegExp(
    `(?<![A-Za-z0-9_-])(--)?(${embeddedName})(${gap.around}[=:]${gap.after})`
    + `(\\[REDACTED\\]|${quotedValue}|${embeddedEnvironmentReference}|(?:${environmentSymbol}|\\\\(?!")|[^\\s&,;\\]}"\\\\])+)`,
    "giu",
  );
  const spacedFlag = new RegExp(
    `(--(?:${embeddedName}))(${gap.flag})(${quotedValue}|${embeddedEnvironmentReference}|(?:${environmentSymbol}|\\\\(?!")|[^\\s&,;\\]}"'\\\\])+)`,
    "giu",
  );
  const authorization = new RegExp(
    `(\\b(?:authorization|proxy-authorization)${gap.around}[:=]${gap.after})((?:Bearer|Basic|Token)${gap.flag}(?:${environmentSymbol}(?=$|[\\s"',;}\\]])|(?:${environmentSymbol}|\\\\(?!")|[^\\s"',;}\\]\\\\])+))`,
    "giu",
  );
  return { assigned, spacedFlag, authorization };
};

const widePatterns = assignmentPatterns(wide);
export const assignedCredential = widePatterns.assigned;
// JSON values are quoted, so a JSON key can't take unrelated text as its value: both sets share this pattern.
export const quotedCredentialKey = new RegExp(
  `("(?:${embeddedName})")(\\s*:\\s*)("(?:\\\\.|[^"\\\\])*"|true|false|null|-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)`,
  "giu",
);
export const commandFlag = /^--([A-Za-z][A-Za-z0-9_-]*)(?:=(.*))?$/su;
export const spacedCredentialFlag = widePatterns.spacedFlag;
export const privateKeyBlock = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/gu;
export const urlUserInformation = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/"]*@/giu;
export const authorizationCredential = widePatterns.authorization;
/** Patterns for masking output: match broadly, since an extra mask is harmless. */
export const credentialAssignments = [
  [assignedCredential, 4],
  [quotedCredentialKey, 3],
  [spacedCredentialFlag, 3],
  [authorizationCredential, 2],
] as const;
const admittedPatterns = assignmentPatterns(admitted);
/** Patterns for refusing a file: a value must belong to its name, since a false match fails the whole job. */
const admittedCredentialAssignments = [
  [admittedPatterns.assigned, 4],
  [quotedCredentialKey, 3],
  [admittedPatterns.spacedFlag, 3],
  [admittedPatterns.authorization, 2],
] as const;
const embeddedUrl = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"<>]+/gu;

const unquote = (value: string): string => {
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isString(parsed)) return parsed;
    } catch {
      return value;
    }
  }
  return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value;
};

/** Recognize references in either plain or quoted credential values. */
export const isEncodedEnvironmentReference = (value: string): boolean =>
  isEnvironmentReference(unquote(value));

const readQuotedString = (text: string, start: number) => {
  let end = start + 1;
  while (end < text.length) {
    const ch = text[end];
    if (ch === "\\" && end + 1 < text.length && text[end + 1] !== "\n" && text[end + 1] !== "\r") {
      end += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") return { end, closed: false };
    if (ch === "\"") return { end: end + 1, closed: true };
    end += 1;
  }
  return { end, closed: false };
};

const matchJsonCredentialValue = (text: string, token: string, endIndex: number): string | undefined => {
  const assignment = /\s*:\s*("(?:\\[\s\S]|[^"\\])*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/uy;
  assignment.lastIndex = endIndex;
  const match = assignment.exec(text);
  if (match === null) return undefined;
  try {
    const key: unknown = JSON.parse(token);
    if (isString(key) && isSecretField(key)) return match[1]!;
  } catch { /* Invalid JSON retains the ordinary text safeguards. */ }
  return undefined;
};

function* scanJsonStrings(text: string): Generator<string> {
  // Advance linearly past complete and unterminated quoted strings so malformed
  // inputs with repeated escaped quotes never trigger quadratic retries.
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("\"", index);
    if (start === -1) break;
    const { end, closed } = readQuotedString(text, start);
    if (!closed) {
      index = end;
      continue;
    }
    const value = matchJsonCredentialValue(text, text.slice(start, end), end);
    if (value !== undefined) {
      yield value;
      index = end;
      continue;
    }
    // In free-text comments a stray quote can pair with a following key's opening
    // quote; resume from the closing quote so each character is scanned at most twice.
    index = end - 1;
  }
}

function* jsonCredentialValues(text: string): Generator<string> {
  // Single-pass advancing lexer over JSONC comments and single-line JSON strings:
  // guarantees linear time even on unterminated strings with many escaped quotes,
  // isolates unmatched quotes in comments or earlier lines from later JSON keys,
  // and still inspects comment interiors for escaped credential assignments.
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "/" && text[index + 1] === "/") {
      let end = index + 2;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
      yield* scanJsonStrings(text.slice(index + 2, end));
      index = end;
      continue;
    }
    if (ch === "/" && text[index + 1] === "*") {
      const blockEnd = text.indexOf("*/", index + 2);
      const end = blockEnd === -1 ? text.length : blockEnd + 2;
      yield* scanJsonStrings(text.slice(index + 2, blockEnd === -1 ? text.length : blockEnd));
      index = end;
      continue;
    }
    if (ch === "\"") {
      const { end, closed } = readQuotedString(text, index);
      const start = index;
      if (!closed) {
        index = end;
        continue;
      }
      const value = matchJsonCredentialValue(text, text.slice(start, end), end);
      if (value !== undefined) {
        yield value;
        index = end;
        continue;
      }
      // A stray quote on the same line can pair with a following JSON key's
      // opening quote; resume from the closing quote so keys stay synchronized.
      index = end - 1;
      continue;
    }
    index += 1;
  }
}

const decodeUriPart = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Collect only credential-shaped literals already present in this output. */
export const collectLiteralCredentialValues = (text: string): Array<string> => {
  const values = new Set<string>();
  const collect = (encoded: string): void => {
    const value = unquote(encoded);
    if (value.length === 0 || value === "[REDACTED]" || isEnvironmentReference(value)) return;
    values.add(value);
    if ((encoded.startsWith('"') && encoded.endsWith('"'))
      || (encoded.startsWith("'") && encoded.endsWith("'"))) {
      values.add(encoded.slice(1, -1));
    }
    const authorization = /^(?:Bearer|Basic|Token)\s+(.+)$/iu.exec(value);
    if (authorization?.[1] !== undefined) values.add(authorization[1]);
  };
  for (const [pattern, valueGroup] of credentialAssignments) {
    for (const match of text.matchAll(pattern)) {
      if (isSupersededAuthSchemeMatch(text, match, valueGroup, true)) continue;
      const encoded = match[valueGroup]!;
      // JSON non-string scalars are masked at their assignment position, not
      // treated as credential strings that poison unrelated output-wide text.
      if (pattern === quotedCredentialKey && !encoded.startsWith('"')) continue;
      collect(encoded);
    }
  }
  for (const encoded of jsonCredentialValues(text)) {
    if (encoded.startsWith('"')) collect(encoded);
  }
  for (const match of text.matchAll(privateKeyBlock)) collect(match[0]);
  // A recognizable userinfo prefix need not have a valid host. Parse just
  // that prefix against a synthetic host so repeated values still get scrubbed.
  for (const match of text.matchAll(urlUserInformation)) {
    try {
      const url = new URL(`${match[0]}redaction.invalid`);
      for (const encoded of [url.username, url.password]) {
        const decoded = decodeUriPart(encoded);
        if (isEnvironmentReference(decoded)) continue;
        collect(encoded);
        collect(decoded);
      }
    } catch {
      // A malformed host or backslash must not hide recognizable userinfo
      // from repeated-value redaction. Retain both encoded and decoded forms.
      const userinfo = match[0].slice(match[1]!.length, -1);
      const colon = userinfo.indexOf(":");
      const parts = colon === -1 ? [userinfo] : [userinfo.slice(0, colon), userinfo.slice(colon + 1)];
      for (const encoded of parts) {
        const decoded = decodeUriPart(encoded);
        if (isEnvironmentReference(decoded)) continue;
        collect(encoded);
        collect(decoded);
      }
    }
  }
  for (const match of text.matchAll(embeddedUrl)) {
    try {
      const url = new URL(match[0].replace(/'+$/u, ""));
      for (const encoded of [url.username, url.password]) {
        if (encoded.length === 0) continue;
        const decoded = decodeUriPart(encoded);
        if (decoded.length === 0 || isEnvironmentReference(decoded)) continue;
        collect(decoded);
        collect(encoded);
      }
      for (const [name, value] of url.searchParams) {
        if (isSecretField(name)) collect(value);
      }
    } catch {
      // Assignment and authorization patterns still cover malformed URL text.
    }
  }
  return [...values];
};

/** Detect recognizable literal credentials without rewriting reviewed bytes. */
export const containsLiteralCredential = (text: string): boolean => {
  if (text.matchAll(privateKeyBlock).next().done === false) return true;
  for (const [pattern, valueGroup] of admittedCredentialAssignments) {
    for (const match of text.matchAll(pattern)) {
      if (isSupersededAuthSchemeMatch(text, match, valueGroup, false)) continue;
      const value = unquote(match[valueGroup]!);
      if (value.length > 0 && !isEnvironmentReference(value)) return true;
    }
  }
  for (const encoded of jsonCredentialValues(text)) {
    const value = unquote(encoded);
    if (value.length > 0 && !isEnvironmentReference(value)) return true;
  }
  for (const match of text.matchAll(embeddedUrl)) {
    try {
      const url = new URL(match[0].replace(/'+$/u, ""));
      if (url.username.length > 0 && !isEnvironmentReference(decodeUriPart(url.username))) return true;
      if (url.password.length > 0 && !isEnvironmentReference(decodeUriPart(url.password))) return true;
      for (const [name, value] of url.searchParams) {
        if (isSecretField(name) && value.length > 0 && !isEnvironmentReference(value)) return true;
      }
    } catch {
      // Malformed URLs with user information still carry recognizable credentials.
      if (match[0].matchAll(urlUserInformation).next().done === false) return true;
    }
  }
  return false;
};
