import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";

import { Effect } from "effect";

import { parseNpmPackageSpecification } from "../domain/npm-package-spec.ts";
import type { AgentTask } from "../domain/synchronization.ts";
import { DeniedAgentCapabilityError } from "./agent-resolution.errors.ts";
import type { AgentHarnessConfiguration } from "./agent-resolution.types.ts";
import { controlledEnvironment } from "./controlled-executor.ts";

const hasPathSeparator = (value: string): boolean =>
  value.includes("/") || value.includes("\\");

export type ProcessEnvironmentEntry = {
  readonly name: string;
  readonly value: string;
};

export const environmentValue = (
  environment: NodeJS.ProcessEnv,
  name: string,
): string | undefined => {
  if (process.platform !== "win32") return environment[name];
  const key = Object.keys(environment).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  );
  return key === undefined ? undefined : environment[key];
};

const executableCandidates = (
  value: string,
  environmentEntries: ReadonlyArray<ProcessEnvironmentEntry>,
  workingDirectory: string,
): ReadonlyArray<string> => {
  if (isAbsolute(value) || win32.isAbsolute(value) || hasPathSeparator(value)) {
    return [resolve(workingDirectory, value)];
  }
  const environment = controlledEnvironment(environmentEntries);
  const extensions = process.platform === "win32"
    ? (environmentValue(environment, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  const path = environmentValue(environment, "PATH") ?? "";
  return path.split(delimiter)
    .filter((directory) =>
      directory.length > 0
      && (isAbsolute(directory) || win32.isAbsolute(directory))
    )
    .flatMap((directory) =>
      extensions.map((extension) => resolve(directory, `${value}${extension}`))
    );
};

export const resolvedExecutableIdentity = async (
  value: string,
  environment: ReadonlyArray<ProcessEnvironmentEntry> = [],
  workingDirectory = process.cwd(),
): Promise<string | undefined> => {
  for (const candidate of executableCandidates(value, environment, workingDirectory)) {
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      // Continue through PATH candidates. A missing or non-executable path is
      // never treated as equivalent to an allowlisted executable.
    }
  }
  return undefined;
};

export const executableAllowed = (
  executable: string,
  allowed: ReadonlyArray<string>,
  environment: ReadonlyArray<ProcessEnvironmentEntry> = [],
  workingDirectory = process.cwd(),
): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const executableIdentity = await resolvedExecutableIdentity(
      executable,
      environment,
      workingDirectory,
    );
    if (executableIdentity === undefined) return false;
    for (const entry of allowed) {
      const allowedIdentity = await resolvedExecutableIdentity(
        entry,
        environment,
        workingDirectory,
      );
      if (allowedIdentity === executableIdentity) return true;
    }
    return false;
  });


const isWindowsPath = (value: string): boolean =>
  /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\");

/**
 * Whether `path` is `root` or below it, compared per path segment (so `bin2`
 * is not inside `bin`) and case-insensitively for Windows paths. The follower
 * also narrows Agent Task paths to its harness bounds with this.
 */
export const pathWithin = (path: string, root: string): boolean => {
  const windows = isWindowsPath(path) || isWindowsPath(root);
  const difference = windows
    ? win32.relative(win32.resolve(root), win32.resolve(path))
    : relative(resolve(root), resolve(path));
  return difference === "" || (
    !difference.startsWith("..")
    && !(windows ? win32.isAbsolute(difference) : isAbsolute(difference))
  );
};

const pathApi = (value: string, base: string): typeof posix =>
  isWindowsPath(value) || isWindowsPath(base) || base.includes("\\")
    ? win32
    : posix;

export const lexicalPath = (value: string, base: string): string => {
  const api = pathApi(value, base);
  return api.resolve(base, value);
};

export const canonicalPath = async (value: string, base: string): Promise<string> => {
  const absolute = lexicalPath(value, base);
  if (isWindowsPath(absolute) && process.platform !== "win32") {
    return win32.normalize(absolute).toLowerCase();
  }
  const suffix: Array<string> = [];
  let candidate = absolute;
  while (true) {
    try {
      const canonical = await realpath(candidate);
      return suffix.reduceRight((parent, part) => join(parent, part), canonical);
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return absolute;
      suffix.push(basename(candidate));
      candidate = parent;
    }
  }
};

export const optionValue = (argument: string): string | undefined => {
  if (!argument.startsWith("-")) return undefined;
  const separator = argument.indexOf("=");
  return separator > 0 ? argument.slice(separator + 1) : undefined;
};

export const argumentPath = (
  argument: string,
  npmPackageArgument = false,
): string | undefined => {
  const value = optionValue(argument) ?? argument;
  if (value.length === 0 || value.startsWith("-")) return undefined;
  if (normalizeOrigin(value) !== undefined) return undefined;
  if (npmPackageArgument) {
    const specification = parseNpmPackageSpecification(value);
    if (specification.kind === "remote" || specification.kind === "ambiguous") {
      return undefined;
    }
    if (specification.kind === "local") return specification.path;
    return undefined;
  }
  const optionName = argument.includes("=")
    ? argument.slice(0, argument.indexOf("=")).replace(/^-+/u, "")
    : undefined;
  const pathOption = optionName !== undefined
    && /(?:^|[-_])(?:output|path|file|dir|directory|destination|dest|target|prefix|root|cwd|config|cache|store|write)(?:$|[-_])/iu
      .test(optionName);
  return pathOption
      || posix.isAbsolute(value)
      || win32.isAbsolute(value)
      || value.startsWith(".")
      || value.startsWith("~")
      || value.includes("/")
      || value.includes("\\")
    ? value
    : undefined;
};

export const argumentOrigins = (
  argument: string,
  npmPackageArgument = false,
): ReadonlyArray<string> => {
  const origins = [...argument.matchAll(/https?:\/\/[^\s"'<>]+/giu)].map((match) => match[0]);
  if (!npmPackageArgument) return origins;
  if (argument.startsWith("-") && !argument.includes("=")) return origins;
  const value = optionValue(argument) ?? argument;
  const specification = parseNpmPackageSpecification(value);
  if (specification.kind === "remote") return [...origins, specification.origin];
  if (specification.kind === "ambiguous" && /(?:\/|:|@|\+)/u.test(value)) {
    return [...origins, value];
  }
  return origins;
};

export const ensureAllowedPath = (
  path: string,
  workingDirectory: string,
  taskRoots: ReadonlyArray<string>,
  harnessRoots: ReadonlyArray<string>,
): Effect.Effect<void, DeniedAgentCapabilityError> =>
  Effect.promise(async () => {
    const canonical = await canonicalPath(path, workingDirectory);
    const taskBounds = await Promise.all(taskRoots.map((root) =>
      canonicalPath(root, workingDirectory)
    ));
    const harnessBounds = await Promise.all(harnessRoots.map((root) =>
      canonicalPath(root, workingDirectory)
    ));
    return taskBounds.some((root) => pathWithin(canonical, root))
      && harnessBounds.some((root) => pathWithin(canonical, root));
  }).pipe(
    Effect.flatMap((allowed) =>
      allowed
        ? Effect.void
        : Effect.fail(new DeniedAgentCapabilityError({
          capability: "path",
          value: lexicalPath(path, workingDirectory),
        }))
    ),
  );

export const hasUnsafeUrlCharacter = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x20
      || (code >= 0x7f && code <= 0x9f)
      || "\"'<>\\ ".includes(character);
  });

export const hasExplicitUrlCredentialOrFragment = (value: string): boolean => {
  if (value.includes("#")) return true;
  const authority = /^https?:\/\/([^/?#]*)/iu.exec(value)?.[1];
  return authority?.includes("@") ?? false;
};

export const normalizeOrigin = (value: string): string | undefined => {
  if (
    value.trim() !== value
    || hasUnsafeUrlCharacter(value)
    || hasExplicitUrlCredentialOrFragment(value)
  ) return undefined;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:")
      || url.username.length > 0
      || url.password.length > 0
      || url.hash.length > 0
    ) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
};

export const ensureAllowedOrigin = (
  value: string,
  taskOrigins: ReadonlyArray<string>,
  harnessOrigins: ReadonlyArray<string>,
): Effect.Effect<void, DeniedAgentCapabilityError> => {
  const origin = normalizeOrigin(value);
  const taskAllowed = taskOrigins
    .map(normalizeOrigin)
    .filter((candidate) => candidate !== undefined);
  const harnessAllowed = harnessOrigins
    .map(normalizeOrigin)
    .filter((candidate) => candidate !== undefined);
  return origin !== undefined
      && taskAllowed.includes(origin)
      && harnessAllowed.includes(origin)
    ? Effect.void
    : Effect.fail(new DeniedAgentCapabilityError({
      capability: "network-origin",
      value,
    }));
};

export type AuthorizationBounds = Pick<
  AgentHarnessConfiguration,
  | "allowedPaths"
  | "allowedExecutables"
  | "executableAuthorizations"
  | "allowedOrigins"
  | "allowedCapabilities"
>;

export type AuthorizationEnvironment = {
  readonly environment?: ReadonlyArray<ProcessEnvironmentEntry> | undefined;
};

export const taskBounds = (task: AgentTask): AuthorizationBounds => ({
  allowedPaths: task.allowedPaths,
  allowedExecutables: task.allowedExecutables,
  executableAuthorizations: task.executableAuthorizations,
  allowedOrigins: task.allowedOrigins,
  allowedCapabilities: (["elevation", "login", "restart", "reboot"] as const)
    .filter((capability) => !task.forbidden.includes(capability)),
});
