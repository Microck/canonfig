import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { DeniedAgentCapabilityError } from "./agent-resolution.errors.ts";
import type { PipRequirementFileAuthorization } from "./agent-resolution.types.ts";
import {
  canonicalPath,
  ensureAllowedOrigin,
  ensureAllowedPath,
  lexicalPath,
  normalizeOrigin,
  type AuthorizationBounds,
} from "./authorization-bounds.ts";
import {
  canonicalRegistryUrl,
  packageManagerName,
  safeRegistryValue,
} from "./package-manager-policy.ts";

const pipRequirementOption = (
  argument: string,
): { readonly kind: "include" | "index"; readonly value?: string } | undefined => {
  const separator = argument.indexOf("=");
  const name = (separator > 0 ? argument.slice(0, separator) : argument).toLowerCase();
  const inline = separator > 0 ? argument.slice(separator + 1) : undefined;
  if (name === "-r" || name === "--requirement") {
    return { kind: "include", value: inline };
  }
  if (name === "-c" || name === "--constraint") {
    return { kind: "include", value: inline };
  }
  if (name === "-i" || name === "--index-url" || name === "--extra-index-url"
    || name === "-f" || name === "--find-links") {
    return { kind: "index", value: inline };
  }
  if (argument.length > 2 && (argument.startsWith("-r") || argument.startsWith("-c"))) {
    return { kind: "include", value: argument.slice(2) };
  }
  if (argument.length > 2 && (argument.startsWith("-i") || argument.startsWith("-f"))) {
    return { kind: "index", value: argument.slice(2) };
  }
  return undefined;
};

const pipRequirementOptionName = (
  argument: string,
): boolean => argument.startsWith("-");

/**
 * pip accepts URLs and VCS/direct references for requirement files. Treating
 * one of those as a filesystem path before authorization would let the
 * lexical shadow path pass the path allowlist while pip fetched the original
 * remote reference. Requirement includes therefore use a deliberately
 * narrower grammar than general command paths.
 */
type PipRequirementFileReferenceKind = "local" | "remote";

const classifyPipRequirementFileReference = (
  value: string,
): PipRequirementFileReferenceKind => {
  if (
    value.length === 0
    || value === "-"
    || value.trim() !== value
    || value.includes("\u0000")
    || value.startsWith("-")
    || value.startsWith("~")
    || value.startsWith("//")
    || value.startsWith("\\")
    || value.includes("@")
    || /%[0-9A-Fa-f]{2}/u.test(value)
  ) return "remote";
  // A drive-rooted Windows path is local syntax; every other scheme-like
  // colon, including drive-relative paths, is remote/ambiguous syntax.
  if (/^[A-Za-z]:[\\/](?![\\/])/u.test(value)) {
    return value.slice(2).includes(":") ? "remote" : "local";
  }
  if (value.includes(":")) return "remote";
  return "local";
};

const pipRequirementTokens = (line: string): ReadonlyArray<string> | undefined => {
  const tokens: Array<string> = [];
  let token = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of line) {
    if (escaped) {
      token += character === "\\" || character === "'" || character === '"'
        || /\s/u.test(character)
        ? character
        : `\\${character}`;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else token += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (/\s/u.test(character)) {
      if (token.length > 0) {
        tokens.push(token);
        token = "";
      }
      continue;
    }
    token += character;
  }
  if (escaped || quote !== undefined) return undefined;
  if (token.length > 0) tokens.push(token);
  return tokens;
};

const pipRequirementLogicalLines = (
  text: string,
): ReadonlyArray<string> | undefined => {
  if (text.includes("\u0000")) return undefined;
  const physical = text.replace(/\r\n?/gu, "\n").split("\n");
  const logical: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (const line of physical) {
    let content = "";
    let escaped = false;
    for (const character of line) {
      if (escaped) {
        content += character;
        escaped = false;
        continue;
      }
      if (character === "\\" && quote !== "'") {
        escaped = true;
        content += character;
        continue;
      }
      if (quote !== undefined) {
        if (character === quote) quote = undefined;
        content += character;
        continue;
      }
      if (character === "'" || character === '"') {
        quote = character;
        content += character;
        continue;
      }
      if (
        character === "#"
          && (content.length === 0 || /\s/u.test(content.at(-1) ?? ""))
      ) break;
      content += character;
    }
    if (quote !== undefined) {
      if (!line.endsWith("\\")) return undefined;
    }
    const continuation = /(?<!\\)(?:\\\\)*\\$/u.test(content);
    if (continuation) {
      current += `${content.slice(0, -1)} `;
      continue;
    }
    current += content;
    if (current.trim().length > 0) logical.push(current.trim());
    current = "";
    quote = undefined;
  }
  return current.trim().length === 0 && quote === undefined ? logical : undefined;
};

const pipRequirementPackage = (line: string): boolean => {
  if (
    line.length === 0
    || line.startsWith("-")
    || /[\\/@:]/u.test(line)
    || /(?:^|\s)https?:/iu.test(line)
    || /(?:^|\s)(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|file:|link:|editable)/iu.test(line)
  ) return false;
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[([A-Za-z0-9._,-]+)\])?(.*)$/u.exec(line);
  if (match === null) return false;
  const remainder = match[3] ?? "";
  const markerSeparator = remainder.indexOf(";");
  const specifier = markerSeparator === -1
    ? remainder
    : remainder.slice(0, markerSeparator);
  const marker = markerSeparator === -1
    ? undefined
    : remainder.slice(markerSeparator + 1);
  if (!/^\s*(?:(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+(?:\s*,\s*(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+)*)?\s*$/u.test(specifier)) {
    return false;
  }
  if (
    marker !== undefined
      && !/^\s*[A-Za-z0-9_.-]+\s*(?:===|==|!=|<=|>=|<|>|in|not\s+in)\s*["'A-Za-z0-9_.!*+<>=(), -]+\s*$/u.test(marker)
  ) {
    return false;
  }
  return !/--/u.test(remainder);
};

const pipRequirementSafeOption = (tokens: ReadonlyArray<string>): boolean => {
  const name = tokens[0]?.toLowerCase();
  if (name === "--isolated") return tokens.length === 1;
  if (name !== "--only-binary" && !name.startsWith("--only-binary=")) return false;
  const value = name === "--only-binary"
    ? tokens[1]?.toLowerCase()
    : name.slice("--only-binary=".length);
  return tokens.length === (name === "--only-binary" ? 2 : 1) && value === ":all:";
};

const requirementFileIdentityEqual = (
  left: { readonly dev: number; readonly ino: number; readonly size: number },
  right: { readonly dev: number; readonly ino: number; readonly size: number },
): boolean => left.dev === right.dev && left.ino === right.ino && left.size === right.size;

const readPipRequirementFile = async (
  path: string,
): Promise<{
  readonly content: string;
  readonly authorization: PipRequirementFileAuthorization;
}> => {
  const maximumBytes = 128 * 1024;
  const before = await lstat(path);
  if (!before.isFile() || before.size > maximumBytes) {
    throw new Error("requirement file is not a bounded regular file");
  }
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat();
    if (!requirementFileIdentityEqual(before, opened)) {
      throw new Error("requirement file identity changed before reading");
    }
    const buffer = Buffer.alloc(maximumBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (bytesRead > maximumBytes) throw new Error("requirement file exceeds size limit");
    const after = await lstat(path);
    if (!requirementFileIdentityEqual(before, after)) {
      throw new Error("requirement file identity changed while reading");
    }
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, bytesRead),
    );
    const content = decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
    return {
      content,
      authorization: {
        path,
        canonicalPath: await realpath(path),
        identity: {
          dev: before.dev,
          ino: before.ino,
          size: before.size,
        },
        digest: createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex"),
      },
    };
  } finally {
    await handle.close();
  }
};

export interface PipRequirementAuthorization {
  readonly arguments: ReadonlyArray<string>;
  readonly files: ReadonlyArray<PipRequirementFileAuthorization>;
}

const deniedRequirements = (value: string): DeniedAgentCapabilityError =>
  new DeniedAgentCapabilityError({
    capability: "package-manager-requirements",
    value,
  });

const extractPipRequirementFileOptions = (
  executable: string,
  arguments_: ReadonlyArray<string>,
  workingDirectory: string,
): Effect.Effect<
  { readonly normalizedArguments: ReadonlyArray<string>; readonly fileOptions: ReadonlyArray<{ readonly path: string }> },
  DeniedAgentCapabilityError
> =>
  Effect.gen(function*() {
    const normalizedArguments = [...arguments_];
    const fileOptions: Array<{ readonly path: string }> = [];
    for (let index = 0; index < arguments_.length; index += 1) {
      const optionIndex = index;
      const option = pipRequirementOption(arguments_[optionIndex]!);
      if (option?.kind !== "include") continue;
      const value = option.value ?? arguments_[optionIndex + 1];
      if (option.value === undefined) index += 1;
      if (
        value === undefined
        || classifyPipRequirementFileReference(value) !== "local"
        || normalizeOrigin(value) !== undefined
      ) {
        return yield* deniedRequirements(executable);
      }
      const normalized = lexicalPath(value, workingDirectory);
      if (option.value !== undefined) {
        const separator = arguments_[optionIndex]!.indexOf("=");
        const prefix = separator > 0
          ? arguments_[optionIndex]!.slice(0, separator + 1)
          : arguments_[optionIndex]!.slice(0, 2);
        normalizedArguments[optionIndex] = `${prefix}${normalized}`;
      } else {
        normalizedArguments[optionIndex + 1] = normalized;
      }
      fileOptions.push({ path: normalized });
    }
    return { normalizedArguments, fileOptions };
  });

const validatePipRequirementLine = (
  line: string,
  file: string,
  executable: string,
  depth: number,
  task: Pick<AuthorizationBounds, "allowedPaths" | "allowedOrigins">,
  harness: Pick<AuthorizationBounds, "allowedPaths" | "allowedOrigins">,
  visit: (nestedFile: string, nestedDepth: number) => Effect.Effect<void, DeniedAgentCapabilityError>,
): Effect.Effect<void, DeniedAgentCapabilityError> =>
  Effect.gen(function*() {
    const tokens = pipRequirementTokens(line);
    if (tokens === undefined || tokens.length === 0) {
      return yield* deniedRequirements(file);
    }
    const option = pipRequirementOption(tokens[0]!);
    if (option?.value !== undefined && tokens.length !== 1) {
      return yield* deniedRequirements(file);
    }
    if (option?.kind === "include") {
      const include = option.value ?? (tokens.length === 2 ? tokens[1] : undefined);
      if (include === undefined || (option.value === undefined && tokens.length !== 2)) {
        return yield* deniedRequirements(file);
      }
      if (classifyPipRequirementFileReference(include) !== "local") {
        return yield* deniedRequirements(file);
      }
      yield* visit(lexicalPath(include, dirname(file)), depth + 1);
      return;
    }
    if (option?.kind === "index") {
      const value = option.value ?? (tokens.length === 2 ? tokens[1] : undefined);
      if (value === undefined || (option.value === undefined && tokens.length !== 2)) {
        return yield* new DeniedAgentCapabilityError({
          capability: "network-origin",
          value: executable,
        });
      }
      if (canonicalRegistryUrl(value) === undefined) {
        return yield* new DeniedAgentCapabilityError({
          capability: "network-origin",
          value: safeRegistryValue(value),
        });
      }
      yield* ensureAllowedOrigin(value, task.allowedOrigins, harness.allowedOrigins);
      return;
    }
    if (
      pipRequirementOptionName(tokens[0]!)
        ? !pipRequirementSafeOption(tokens)
        : !pipRequirementPackage(line)
    ) {
      return yield* deniedRequirements(file);
    }
  });

export const validatePipRequirementInputs = (
  executable: string,
  arguments_: ReadonlyArray<string>,
  workingDirectory: string,
  task: Pick<AuthorizationBounds, "allowedPaths" | "allowedOrigins">,
  harness: Pick<AuthorizationBounds, "allowedPaths" | "allowedOrigins">,
): Effect.Effect<PipRequirementAuthorization, DeniedAgentCapabilityError> =>
  Effect.gen(function*() {
    if (packageManagerName(executable) !== "pip") {
      return { arguments: arguments_, files: [] };
    }
    const { normalizedArguments, fileOptions } = yield* extractPipRequirementFileOptions(
      executable,
      arguments_,
      workingDirectory,
    );
    const visited: Array<string> = [];
    const authorizations: Array<PipRequirementFileAuthorization> = [];
    let fileCount = 0;
    let totalBytes = 0;
    const visit = (
      file: string,
      depth: number,
    ): Effect.Effect<void, DeniedAgentCapabilityError> =>
      Effect.gen(function*() {
        if (depth > 8 || fileCount >= 64) return yield* deniedRequirements(file);
        yield* ensureAllowedPath(file, workingDirectory, task.allowedPaths, harness.allowedPaths);
        const canonical = yield* Effect.promise(() => canonicalPath(file, workingDirectory));
        if (visited.includes(canonical)) return yield* deniedRequirements(file);
        visited.push(canonical);
        fileCount += 1;
        const read = yield* Effect.tryPromise({
          try: () => readPipRequirementFile(file),
          catch: () => deniedRequirements(file),
        });
        if (read.authorization.canonicalPath !== canonical) return yield* deniedRequirements(file);
        authorizations.push(read.authorization);
        totalBytes += Buffer.byteLength(read.content, "utf8");
        if (totalBytes > 1024 * 1024) return yield* deniedRequirements(file);
        const lines = pipRequirementLogicalLines(read.content);
        if (lines === undefined) return yield* deniedRequirements(file);
        for (const line of lines) {
          yield* validatePipRequirementLine(line, file, executable, depth, task, harness, visit);
        }
        visited.pop();
      });
    for (const entry of fileOptions) yield* visit(entry.path, 0);
    return { arguments: normalizedArguments, files: authorizations };
  });

const samePipRequirementAuthorization = (
  left: PipRequirementFileAuthorization,
  right: PipRequirementFileAuthorization,
): boolean =>
  left.path === right.path
  && left.canonicalPath === right.canonicalPath
  && left.identity.dev === right.identity.dev
  && left.identity.ino === right.identity.ino
  && left.identity.size === right.identity.size
  && left.digest === right.digest;

export const revalidatePipRequirementFiles = (
  executable: string,
  arguments_: ReadonlyArray<string>,
  workingDirectory: string,
  task: Pick<AuthorizationBounds, "allowedPaths" | "allowedOrigins">,
  harness: Pick<AuthorizationBounds, "allowedPaths" | "allowedOrigins">,
  expected: ReadonlyArray<PipRequirementFileAuthorization>,
): Effect.Effect<void, DeniedAgentCapabilityError> =>
  validatePipRequirementInputs(
    executable,
    arguments_,
    workingDirectory,
    task,
    harness,
  ).pipe(
    Effect.flatMap((actual) =>
      actual.files.length === expected.length
        && actual.files.every((entry, index) =>
          samePipRequirementAuthorization(entry, expected[index]!))
        ? Effect.void
        : Effect.fail(new DeniedAgentCapabilityError({
          capability: "package-manager-requirements",
          value: executable,
        }))
    ),
  );
