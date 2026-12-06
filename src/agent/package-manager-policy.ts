import { Effect } from "effect";

import { parseNpmPackageSpecification } from "../domain/npm-package-spec.ts";
import { DeniedAgentCapabilityError } from "./agent-resolution.errors.ts";
import {
  hasExplicitUrlCredentialOrFragment,
  hasUnsafeUrlCharacter,
  optionValue,
} from "./authorization-bounds.ts";
import { portableBasename } from "./capability-policy.ts";

type PackageManagerPolicy =
  | {
    readonly kind: "scripts-disabled";
    readonly arguments: ReadonlyArray<string>;
  }
  | { readonly kind: "non-executing" }
  | { readonly kind: "denied" };

export const packageManagerName = (value: string): string => {
  const name = portableBasename(value)
    .toLowerCase()
    .replace(/\.(?:cmd|exe|bat|com|ps1)$/u, "")
    .replace(/^(npm)-cli\.js$/u, "$1")
    .replace(/^(pnpm)\.(?:cjs|js)$/u, "$1")
    .replace(/^(yarn)\.js$/u, "$1");
  return /^pip(?:3(?:\.\d+(?:\.\d+)*)?|-3(?:\.\d+(?:\.\d+)*)?)?$/u.test(name)
    ? "pip"
    : name;
};

const argumentsBeforeSeparator = (
  arguments_: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  const separator = arguments_.indexOf("--");
  return separator === -1 ? arguments_ : undefined;
};

const firstCommandIndex = (
  arguments_: ReadonlyArray<string>,
  optionsWithValues: ReadonlySet<string>,
): number | undefined => {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (!argument.startsWith("-") || argument === "-") return index;
    const option = argument.split("=", 1)[0]!.toLowerCase();
    if (
      !argument.includes("=")
      && (
        optionsWithValues.has(option)
        || /^--@[^:]+:registry$/iu.test(option)
      )
    ) {
      index += 1;
      if (index >= arguments_.length) return undefined;
    }
  }
  return undefined;
};

const hasEnabledOption = (
  arguments_: ReadonlyArray<string>,
  option: string,
): boolean =>
  arguments_.some((argument) =>
    argument.split("=", 1)[0]!.toLowerCase() === option.toLowerCase()
      && (
        !argument.includes("=")
        || argument.slice(argument.indexOf("=") + 1).toLowerCase() === "true"
      )
  );

const hasDisabledOption = (
  arguments_: ReadonlyArray<string>,
  option: string,
): boolean => arguments_.some((argument) => {
  const separator = argument.indexOf("=");
  return separator > 0
    && argument.slice(0, separator).toLowerCase() === option.toLowerCase()
    && argument.slice(separator + 1).toLowerCase() !== "true";
});

const hasSeparateOptionValue = (
  arguments_: ReadonlyArray<string>,
  option: string,
): boolean => arguments_.some((argument, index) =>
  argument.toLowerCase() === option.toLowerCase()
    && arguments_[index + 1] !== undefined
);

const hasOnlyBinaryAll = (
  arguments_: ReadonlyArray<string>,
): boolean => arguments_.some((argument, index) => {
  const separator = argument.indexOf("=");
  const name = (separator > 0 ? argument.slice(0, separator) : argument).toLowerCase();
  if (name !== "--only-binary") return false;
  const value = separator > 0 ? argument.slice(separator + 1) : arguments_[index + 1];
  return value?.toLowerCase() === ":all:";
});

const hasNonCanonicalBinaryOption = (
  arguments_: ReadonlyArray<string>,
): boolean => arguments_.some((argument, index) => {
  const separator = argument.indexOf("=");
  const name = (separator > 0 ? argument.slice(0, separator) : argument).toLowerCase();
  if (name === "--no-binary") return true;
  if (name !== "--only-binary") return false;
  const value = separator > 0 ? argument.slice(separator + 1) : arguments_[index + 1];
  return value?.toLowerCase() !== ":all:";
});

interface RegistryOption {
  readonly index: number;
  readonly value: string | undefined;
  readonly consumesNext: boolean;
}

const isUvFindLinksOption = (argument: string): boolean => {
  const lower = argument.toLowerCase();
  return lower === "--find-links"
    || lower.startsWith("--find-links=")
    || (
      lower.startsWith("-")
      && !lower.startsWith("--")
      && lower.slice(1).includes("f")
    );
};

const uvRequirementFileOptions = new Set([
  "--build-constraints",
  "--constraint",
  "--constraints",
  "--excludes",
  "--overrides",
  "--requirement",
  "--requirements",
  "--with-requirements",
]);

type UvInstallCommand = "pip" | "tool" | undefined;

const uvCommandOptionsWithValues = new Set([
  "--cache-dir",
  "--color",
  "--config-file",
  "--default-index",
  "--directory",
  "--extra-index-url",
  "--find-links",
  "--index",
  "--index-url",
  "--project",
  "-f",
]);

const uvInstallCommand = (
  arguments_: ReadonlyArray<string>,
): UvInstallCommand => {
  const commandIndex = firstCommandIndex(arguments_, uvCommandOptionsWithValues);
  const command = commandIndex === undefined
    ? undefined
    : arguments_[commandIndex]?.toLowerCase();
  return command === "pip" || command === "tool" ? command : undefined;
};

const hasUvRequirementFileShortOption = (
  argument: string,
  command: UvInstallCommand,
): boolean => {
  if (!argument.startsWith("-") || argument.startsWith("--")) return false;
  const optionsWithoutValues = new Set([
    "h",
    "n",
    "q",
    "U",
    "v",
    ...(command === "tool" ? ["e"] : []),
  ]);
  const requirementOptions = new Set([
    "b",
    "c",
    ...(command === "pip" ? ["r"] : []),
  ]);
  for (const option of argument.slice(1)) {
    if (requirementOptions.has(option)) return true;
    if (!optionsWithoutValues.has(option)) return false;
  }
  return false;
};

const isUvRequirementFileOption = (
  argument: string,
  command: UvInstallCommand,
): boolean => {
  const name = argument.split("=", 1)[0]!.toLowerCase();
  return uvRequirementFileOptions.has(name)
    || hasUvRequirementFileShortOption(argument, command);
};

const hasUvRequirementFileOption = (
  arguments_: ReadonlyArray<string>,
): boolean => {
  const command = uvInstallCommand(arguments_);
  return arguments_.some((argument) =>
    isUvRequirementFileOption(argument, command)
  );
};

const uvInsecureHostOptions = new Set([
  "--allow-insecure-host",
  "--trusted-host",
]);

const isUvInsecureHostOption = (argument: string): boolean =>
  uvInsecureHostOptions.has(
    argument.split("=", 1)[0]!.toLowerCase(),
  );

const registryOptions = (
  manager: string,
  arguments_: ReadonlyArray<string>,
): ReadonlyArray<RegistryOption> => {
  const options = new Set(
    manager === "uv"
      ? [
        "--default-index",
        "--index-url",
        "--extra-index-url",
        "-f",
        "--find-links",
        "--index",
      ]
      : manager === "pip"
      ? [
        "-i",
        "--index-url",
        "--extra-index-url",
        "-f",
        "--find-links",
      ]
      : ["--registry"],
  );
  const result: Array<RegistryOption> = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    const separator = argument.indexOf("=");
    const name = (separator > 0 ? argument.slice(0, separator) : argument)
      .toLowerCase();
    const scoped = manager !== "uv"
      && /^--@[^:]+:registry$/u.test(name);
    if (!options.has(name) && !scoped) continue;
    const inline = separator > 0 ? argument.slice(separator + 1) : undefined;
    const separate = inline === undefined && arguments_[index + 1] !== undefined;
    result.push({
      index,
      value: inline ?? (separate ? arguments_[index + 1] : undefined),
      consumesNext: separate,
    });
    if (separate) index += 1;
  }
  return result;
};

const untrustedPackageConfigOption = (
  manager: string,
  argument: string,
): boolean => {
  const name = argument.split("=", 1)[0]!.toLowerCase();
  if (manager === "npm" || manager === "pnpm") {
    return new Set([
      "--config",
      "--config-dir",
      "--globalconfig",
      "--global-config",
      "--userconfig",
      "--user-config",
    ]).has(name);
  }
  if (manager === "bun") return name === "--config";
  if (manager === "uv") return name === "--config-file";
  if (manager === "pip") {
    return new Set([
      "--cert",
      "--client-cert",
      "--config-settings",
      "--config-setting",
      "--proxy",
      "--trusted-host",
    ]).has(name);
  }
  if (manager === "yarn") {
    return name === "--use-yarnrc" || name === "--rc-file";
  }
  return false;
};

const registryOperation = (
  manager: string,
  arguments_: ReadonlyArray<string>,
): boolean => {
  const unambiguous = argumentsBeforeSeparator(arguments_);
  if (unambiguous === undefined) return false;
  const commandOptions = manager === "uv"
    ? uvCommandOptionsWithValues
    : manager === "pip"
    ? new Set([
      "--cache-dir",
      "--cert",
      "--client-cert",
      "--config-settings",
      "--config-setting",
      "--constraint",
      "-c",
      "--extra-index-url",
      "--find-links",
      "-f",
      "-i",
      "--index-url",
      "--isolated",
      "--no-binary",
      "--only-binary",
      "--proxy",
      "--requirement",
      "-r",
      "--trusted-host",
    ])
    : manager === "bun"
    ? new Set(["--config", "--cwd", "--filter", "--registry"])
    : new Set([
      "-C",
      "--cache",
      "--config-dir",
      "--dir",
      "--global-bin-dir",
      "--global-dir",
      "--prefix",
      "--registry",
      "--store-dir",
      "--userconfig",
      "--virtual-store-dir",
      "--workspace-dir",
    ]);
  const commandIndex = firstCommandIndex(unambiguous, commandOptions);
  const command = commandIndex === undefined
    ? undefined
    : unambiguous[commandIndex]?.toLowerCase();
  if (manager === "npm" || manager === "pnpm" || manager === "yarn") {
    return command !== undefined && new Set([
      "add",
      "i",
      "in",
      "ins",
      "inst",
      "insta",
      "instal",
      "install",
      "ci",
      "info",
      "list",
      "ls",
      "outdated",
      "prefix",
      "root",
      "search",
      "view",
      "why",
    ]).has(command);
  }
  if (manager === "bun") {
    return command !== undefined && new Set(["add", "i", "install", "update"]).has(command);
  }
  if (manager === "pip") {
    return command !== undefined && command === "install";
  }
  if (manager === "uv") {
    return command === "tool" && unambiguous[commandIndex! + 1]?.toLowerCase() === "install"
      || command === "pip" && unambiguous[commandIndex! + 1]?.toLowerCase() === "install";
  }
  return false;
};

const packageManagerOptionValues = (manager: string): ReadonlySet<string> =>
  manager === "uv"
    ? uvCommandOptionsWithValues
    : manager === "pip"
    ? new Set([
      "--cache-dir",
      "--cert",
      "--client-cert",
      "--config-setting",
      "--config-settings",
      "--constraint",
      "-c",
      "--extra-index-url",
      "--find-links",
      "--index-url",
      "--proxy",
      "--requirement",
      "-r",
      "--trusted-host",
      "-f",
      "-i",
    ])
    : new Set();

const nonOptionPackageManagerArguments = (
  manager: string,
  arguments_: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const values = packageManagerOptionValues(manager);
  const result: Array<string> = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (!argument.startsWith("-")) {
      result.push(argument);
      continue;
    }
    const name = argument.split("=", 1)[0]!.toLowerCase();
    if (!argument.includes("=") && values.has(name)) index += 1;
  }
  return result;
};

const packageScopes = (value: string): ReadonlyArray<string> =>
  [...new Set(
    [...value.matchAll(/@[A-Za-z0-9._~-]+\//gu)]
      .map((match) => match[0]!.slice(0, -1)),
  )].sort();

export const registryScopesForInvocation = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const manager = packageManagerName(executable);
  if (manager !== "npm" && manager !== "pnpm") return [];
  const indexes = npmDependencyArgumentIndexes(manager, arguments_);
  return [...new Set(
    [...indexes]
      .flatMap((index) => packageScopes(arguments_[index] ?? "")),
  )].sort();
};

const canonicalRegistryOrigin = (value: string): string | undefined => {
  return canonicalRegistryUrl(value)?.origin;
};

interface CanonicalRegistryUrl {
  readonly url: string;
  readonly origin: string;
}

export const canonicalRegistryUrl = (value: string): CanonicalRegistryUrl | undefined => {
  if (
    value.trim() !== value
    || hasUnsafeUrlCharacter(value)
    || hasExplicitUrlCredentialOrFragment(value)
  ) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:"
      || url.username.length > 0
      || url.password.length > 0
      || url.hash.length > 0
      || url.hostname.length === 0
    ) return undefined;
    const urlValue = url.pathname === "/" && url.search.length === 0
      ? url.origin
      : url.href;
    return {
      url: urlValue,
      origin: url.origin,
    };
  } catch {
    return undefined;
  }
};

export const registryOriginForInvocation = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): string | undefined => {
  const manager = packageManagerName(executable);
  const operation = registryOperation(manager, arguments_);
  if (!operation) return undefined;
  const option = registryOptions(manager, arguments_)[0];
  return option?.value === undefined
    ? undefined
    : canonicalRegistryUrl(option.value)?.url;
};

export const safeRegistryValue = (value: string): string => {
  try {
    const url = new URL(value);
    return url.username.length > 0 || url.password.length > 0
      ? "[REDACTED]"
      : value;
  } catch {
    return value.includes("@") ? "[REDACTED]" : value;
  }
};

const canonicalAllowedRegistry = (
  taskOrigins: ReadonlyArray<string>,
  harnessOrigins: ReadonlyArray<string>,
  actionOrigins: ReadonlyArray<string>,
): string | undefined => {
  const task = taskOrigins
    .map(canonicalRegistryUrl)
    .filter((registry): registry is CanonicalRegistryUrl => registry !== undefined);
  const harness = harnessOrigins
    .map(canonicalRegistryUrl)
    .filter((registry): registry is CanonicalRegistryUrl => registry !== undefined);
  const taskOriginsSet = new Set(
    task
      .map((registry) => registry.origin),
  );
  const harnessOriginsSet = new Set(
    harness
      .map((registry) => registry.origin),
  );
  const sharedOrigins = [...taskOriginsSet].filter((origin) => harnessOriginsSet.has(origin));
  const reviewed = actionOrigins
    .map(canonicalRegistryUrl)
    .filter((registry): registry is CanonicalRegistryUrl => registry !== undefined)
    .filter((registry) => sharedOrigins.includes(registry.origin));
  const taskCandidates = task.filter((registry) => sharedOrigins.includes(registry.origin));
  const harnessCandidates = harness.filter((registry) => sharedOrigins.includes(registry.origin));
  const candidates = reviewed.length > 0
    ? [...new Set(reviewed.map((registry) => registry.url))]
    : taskCandidates.length > 0
    ? [...new Set(taskCandidates.map((registry) => registry.url))]
    : [...new Set(harnessCandidates.map((registry) => registry.url))];
  return candidates.length === 1 ? candidates[0] : undefined;
};

const registryArguments = (
  manager: string,
  arguments_: ReadonlyArray<string>,
  registry: string,
): ReadonlyArray<string> => {
  const options = registryOptions(manager, arguments_);
  const removed = new Set<number>();
  for (const option of options) {
    removed.add(option.index);
    if (option.consumesNext) removed.add(option.index + 1);
  }
  const withoutOptions = arguments_.filter((_argument, index) => !removed.has(index));
  if (manager === "uv") {
    const command = withoutOptions.findIndex((argument) =>
      argument.toLowerCase() === "tool" || argument.toLowerCase() === "pip"
    );
    const flag = command >= 0 && withoutOptions[command]!.toLowerCase() === "pip"
      ? "--index-url"
      : "--default-index";
    return [...withoutOptions, `${flag}=${registry}`];
  }
  if (manager === "pip") {
    return [...withoutOptions, `--index-url=${registry}`];
  }
  const scopes = manager === "npm" || manager === "pnpm"
    ? registryScopesForInvocation(manager, withoutOptions)
    : [];
  return [
    ...withoutOptions,
    `--registry=${registry}`,
    ...scopes.map((scope) => `--${scope}:registry=${registry}`),
  ];
};

export const authorizeRegistryInvocation = (
  executable: string,
  arguments_: ReadonlyArray<string>,
  taskOrigins: ReadonlyArray<string>,
  harnessOrigins: ReadonlyArray<string>,
  actionOrigins: ReadonlyArray<string> = [],
): Effect.Effect<ReadonlyArray<string>, DeniedAgentCapabilityError> => {
  const manager = packageManagerName(executable);
  if (
    manager === "uv"
    && hasUvRequirementFileOption(arguments_)
  ) {
    return Effect.fail(new DeniedAgentCapabilityError({
      capability: "package-manager-requirements",
      value: executable,
    }));
  }
  if (
    manager === "uv"
    && arguments_.some(isUvInsecureHostOption)
  ) {
    return Effect.fail(new DeniedAgentCapabilityError({
      capability: "network-origin",
      value: executable,
    }));
  }
  if (!registryOperation(manager, arguments_)) return Effect.succeed(arguments_);
  if (arguments_.some((argument) => untrustedPackageConfigOption(manager, argument))) {
    return Effect.fail(new DeniedAgentCapabilityError({
      capability: "package-manager-config",
      value: executable,
    }));
  }
  if (
    manager === "uv"
    && arguments_.some((argument) =>
      isUvFindLinksOption(argument)
      || ["--extra-index-url", "--index"].includes(
        argument.split("=", 1)[0]!.toLowerCase(),
      )
    )
  ) {
    return Effect.fail(new DeniedAgentCapabilityError({
      capability: "network-origin",
      value: executable,
    }));
  }
  const registry = canonicalAllowedRegistry(taskOrigins, harnessOrigins, actionOrigins);
  if (registry === undefined) {
    return Effect.fail(new DeniedAgentCapabilityError({
      capability: "network-origin",
      value: executable,
    }));
  }
  const options = registryOptions(manager, arguments_);
  const registryOrigin = canonicalRegistryOrigin(registry);
  for (const option of options) {
    if (
      option.value === undefined
        || registryOrigin === undefined
        || canonicalRegistryOrigin(option.value) !== registryOrigin
    ) {
      return Effect.fail(new DeniedAgentCapabilityError({
        capability: "network-origin",
        value: option.value === undefined
          ? executable
          : safeRegistryValue(option.value),
      }));
    }
  }
  return Effect.succeed(registryArguments(manager, arguments_, registry));
};

const isUnboundedSourceDependency = (argument: string): boolean => {
  const value = optionValue(argument) ?? argument;
  const specification = parseNpmPackageSpecification(value);
  return specification.kind === "ambiguous";
};

const isExplicitSourceDependency = (argument: string): boolean => {
  const value = optionValue(argument) ?? argument;
  return /^(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|git@|file:|link:|workspace:|https?:\/\/)/iu
    .test(value)
    || /(?:^|@)(?:npm:|git\+|git:\/\/|github:|gitlab:|bitbucket:|git@|file:|link:|workspace:|https?:\/\/)/iu
      .test(value)
    || /\s+@\s*(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|git@|file:|https?:\/\/)/iu
      .test(value);
};

const isPipSourceDependency = (argument: string): boolean => {
  const value = optionValue(argument) ?? argument;
  return isExplicitSourceDependency(value)
    || /^(?:[.~]{0,2}[\\/]|[A-Za-z]:[\\/]|[\\/])/u.test(value)
    || /^(?:-e|--editable)(?:=|$)/iu.test(argument);
};

export const npmDependencyArgumentIndexes = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): ReadonlySet<number> => {
  const manager = packageManagerName(executable);
  if (manager !== "npm" && manager !== "pnpm") return new Set();
  const commandIndex = firstCommandIndex(
    arguments_,
    new Set([
      "-C",
      "--cache",
      "--config-dir",
      "--dir",
      "--global-bin-dir",
      "--global-dir",
      "--prefix",
      "--registry",
      "--store-dir",
      "--userconfig",
      "--virtual-store-dir",
      "--workspace-dir",
    ]),
  );
  if (commandIndex === undefined) return new Set();
  const command = arguments_[commandIndex]?.toLowerCase();
  if (
    command === undefined
    || !new Set([
      "add",
      "ci",
      "i",
      "in",
      "ins",
      "inst",
      "insta",
      "instal",
      "install",
      "info",
      "list",
      "ls",
      "outdated",
      "prefix",
      "root",
      "search",
      "view",
      "why",
    ]).has(command)
  ) return new Set();
  const optionValues = new Set([
    "-C",
    "--cache",
    "--config-dir",
    "--dir",
    "--global-bin-dir",
    "--global-dir",
    "--prefix",
    "--registry",
    "--store-dir",
    "--userconfig",
    "--virtual-store-dir",
    "--workspace-dir",
  ]);
  const indexes = new Set<number>();
  for (let index = commandIndex + 1; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (argument.startsWith("-")) {
      if (
        !argument.includes("=")
        && (
          optionValues.has(argument)
          || /^--@[^:]+:registry$/iu.test(argument)
        )
      ) index += 1;
      continue;
    }
    indexes.add(index);
  }
  return indexes;
};

const knownPackageManagers: ReadonlySet<string> = new Set([
  "apt", "apt-get", "brew", "bun", "composer", "dnf", "gem",
  "npm", "pip", "pipenv", "pnpm", "poetry", "uv", "winget", "yarn", "yum", "zypper",
]);

const npmCommandOptionsWithValues: ReadonlySet<string> = new Set([
  "-C", "--cache", "--config-dir", "--dir", "--global-bin-dir", "--global-dir",
  "--prefix", "--registry", "--store-dir", "--userconfig", "--virtual-store-dir", "--workspace-dir",
]);

const npmNonExecutingCommands: ReadonlySet<string> = new Set([
  "diff", "info", "list", "ls", "outdated", "ping", "prefix", "root", "search", "show", "view", "why",
]);

const npmMutatingCommands: ReadonlySet<string> = new Set([
  "add", "ci", "i", "in", "ins", "inst", "insta", "instal", "install",
  "isnt", "isnta", "isntal", "r", "remove", "rm", "un", "uninstall", "unlink",
]);

const bunCommandOptionsWithValues: ReadonlySet<string> = new Set(["--cwd", "--config", "--filter", "--registry"]);
const bunMutatingCommands: ReadonlySet<string> = new Set(["add", "install", "i", "remove", "rm", "update"]);

const pipCommandOptionsWithValues: ReadonlySet<string> = new Set([
  "--cache-dir", "--config-settings", "--constraint", "--extra-index-url", "--find-links",
  "--index-url", "--isolated", "--proxy", "--requirement", "-r", "-c", "--trusted-host", "-f", "-i",
]);
const pipNonExecutingCommands: ReadonlySet<string> = new Set(["check", "freeze", "index", "inspect", "list", "show"]);

const aptCommandOptionsWithValues: ReadonlySet<string> = new Set(["-c", "-o", "--config-file", "--option"]);
const aptNonExecutingCommands: ReadonlySet<string> = new Set(["check", "download", "indextargets"]);

const wingetCommandOptionsWithValues: ReadonlySet<string> = new Set([
  "--accept-source-agreements", "--disable-interactivity",
]);
const wingetNonExecutingCommands: ReadonlySet<string> = new Set(["download", "export", "list", "search", "show"]);

const uvNonExecutingCommands: ReadonlySet<string> = new Set(["help", "version"]);
const uvPipNonExecutingSubcommands: ReadonlySet<string> = new Set(["list", "show", "tree", "freeze"]);

const hasDisallowedSourceDependency = (
  manager: string,
  unambiguous: ReadonlyArray<string>,
): boolean => {
  if (manager === "npm" || manager === "pnpm") {
    const dependencyIndexes = npmDependencyArgumentIndexes(manager, unambiguous);
    return [...dependencyIndexes].some((index) =>
      isUnboundedSourceDependency(unambiguous[index] ?? "")
    );
  }
  const sourceArguments = manager === "uv" || manager === "pip"
    ? nonOptionPackageManagerArguments(manager, unambiguous)
    : unambiguous;
  return manager === "pip"
    ? sourceArguments.some(isPipSourceDependency)
    : sourceArguments.some(isExplicitSourceDependency);
};

const npmOrPnpmPolicy = (
  manager: "npm" | "pnpm",
  unambiguous: ReadonlyArray<string>,
  arguments_: ReadonlyArray<string>,
): PackageManagerPolicy => {
  const commandIndex = firstCommandIndex(unambiguous, npmCommandOptionsWithValues);
  const command = commandIndex === undefined ? undefined : unambiguous[commandIndex]?.toLowerCase();
  if (command !== undefined && npmNonExecutingCommands.has(command)) {
    if (manager === "npm") return { kind: "non-executing" };
    const canonical = "--ignore-pnpmfile";
    if (hasDisabledOption(unambiguous, canonical) || unambiguous.includes("--use-pnpmfile")) {
      return { kind: "denied" };
    }
    return {
      kind: "scripts-disabled",
      arguments: hasEnabledOption(unambiguous, canonical) ? arguments_ : [...arguments_, canonical],
    };
  }
  if (command === undefined || !npmMutatingCommands.has(command)) return { kind: "denied" };
  const canonical = "--ignore-scripts";
  if (
    hasDisabledOption(unambiguous, canonical)
    || unambiguous.includes("--no-ignore-scripts")
    || hasSeparateOptionValue(unambiguous, canonical)
  ) {
    return { kind: "denied" };
  }
  if (manager === "pnpm") {
    const projectHookGate = "--ignore-pnpmfile";
    if (hasDisabledOption(unambiguous, projectHookGate) || unambiguous.includes("--use-pnpmfile")) {
      return { kind: "denied" };
    }
    return {
      kind: "scripts-disabled",
      arguments: [
        ...arguments_,
        ...(hasEnabledOption(unambiguous, canonical) ? [] : [canonical]),
        ...(hasEnabledOption(unambiguous, projectHookGate) ? [] : [projectHookGate]),
      ],
    };
  }
  return {
    kind: "scripts-disabled",
    arguments: hasEnabledOption(unambiguous, canonical) ? arguments_ : [...arguments_, canonical],
  };
};

const bunPolicy = (
  unambiguous: ReadonlyArray<string>,
  arguments_: ReadonlyArray<string>,
): PackageManagerPolicy => {
  const commandIndex = firstCommandIndex(unambiguous, bunCommandOptionsWithValues);
  const command = commandIndex === undefined ? undefined : unambiguous[commandIndex]?.toLowerCase();
  if (command === "help") return { kind: "non-executing" };
  if (command === undefined || !bunMutatingCommands.has(command)) return { kind: "denied" };
  const canonical = "--ignore-scripts";
  if (hasDisabledOption(unambiguous, canonical) || hasSeparateOptionValue(unambiguous, canonical)) {
    return { kind: "denied" };
  }
  return {
    kind: "scripts-disabled",
    arguments: hasEnabledOption(unambiguous, canonical) ? arguments_ : [...arguments_, canonical],
  };
};

const pipPolicy = (
  unambiguous: ReadonlyArray<string>,
  arguments_: ReadonlyArray<string>,
): PackageManagerPolicy => {
  const commandIndex = firstCommandIndex(unambiguous, pipCommandOptionsWithValues);
  const command = commandIndex === undefined ? undefined : unambiguous[commandIndex]?.toLowerCase();
  if (command !== undefined && pipNonExecutingCommands.has(command)) {
    return { kind: "non-executing" };
  }
  if (command !== "install" || hasNonCanonicalBinaryOption(unambiguous)) {
    return { kind: "denied" };
  }
  const canonical = "--only-binary=:all:";
  return {
    kind: "scripts-disabled",
    arguments: [
      ...(hasOnlyBinaryAll(unambiguous) ? arguments_ : [...arguments_, canonical]),
      ...(hasEnabledOption(unambiguous, "--isolated") ? [] : ["--isolated"]),
    ],
  };
};

const nonExecutingCommandPolicy = (
  unambiguous: ReadonlyArray<string>,
  optionsWithValues: ReadonlySet<string>,
  allowedCommands: ReadonlySet<string>,
): PackageManagerPolicy => {
  const commandIndex = firstCommandIndex(unambiguous, optionsWithValues);
  return commandIndex !== undefined && allowedCommands.has(unambiguous[commandIndex]!.toLowerCase())
    ? { kind: "non-executing" }
    : { kind: "denied" };
};

const uvPolicy = (
  unambiguous: ReadonlyArray<string>,
  arguments_: ReadonlyArray<string>,
): PackageManagerPolicy => {
  // uv can execute arbitrary build backends and project configuration during
  // install/sync. Only binary-only installs avoid that execution surface.
  const commandIndex = firstCommandIndex(unambiguous, uvCommandOptionsWithValues);
  const command = commandIndex === undefined ? undefined : unambiguous[commandIndex]?.toLowerCase();
  if (command !== undefined && uvNonExecutingCommands.has(command)) {
    return { kind: "non-executing" };
  }
  const subcommand = commandIndex === undefined ? undefined : unambiguous[commandIndex + 1]?.toLowerCase();
  if (command === "tool" && subcommand === "install") {
    // `--only-binary` belongs to the pip interface, not `uv tool install`.
    // Keep the no-source-build guarantee without accepting conflicting flags.
    if (unambiguous.some((argument) => {
      const lower = argument.toLowerCase();
      const name = lower.split("=", 1)[0]!;
      return ["--only-binary", "--no-binary", "--no-binary-package", "--build"].includes(name)
        || lower.startsWith("--no-build=");
    })) return { kind: "denied" };
    if (hasDisabledOption(unambiguous, "--no-config") || hasSeparateOptionValue(unambiguous, "--no-config")) {
      return { kind: "denied" };
    }
    const canonical = "--no-build";
    return {
      kind: "scripts-disabled",
      arguments: [
        ...(unambiguous.includes(canonical) ? arguments_ : [...arguments_, canonical]),
        ...(hasEnabledOption(unambiguous, "--no-config") ? [] : ["--no-config"]),
      ],
    };
  }
  if (command === "pip") {
    if (subcommand !== undefined && uvPipNonExecutingSubcommands.has(subcommand)) {
      return { kind: "non-executing" };
    }
    if (subcommand === "install") {
      if (
        hasNonCanonicalBinaryOption(unambiguous)
        || hasDisabledOption(unambiguous, "--no-config")
        || hasSeparateOptionValue(unambiguous, "--no-config")
      ) {
        return { kind: "denied" };
      }
      const canonical = "--only-binary=:all:";
      return {
        kind: "scripts-disabled",
        arguments: [
          ...(hasOnlyBinaryAll(unambiguous) ? arguments_ : [...arguments_, canonical]),
          ...(hasEnabledOption(unambiguous, "--no-config") ? [] : ["--no-config"]),
        ],
      };
    }
  }
  return { kind: "denied" };
};

/**
 * Classify package-manager argv without consulting package/project metadata.
 * Unknown commands and ambiguous option layouts are denied: a package manager
 * may execute lifecycle hooks, project configuration, plugins, or downloaded
 * installers even though its top-level executable itself is allowlisted.
 */
const packageManagerPolicy = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): PackageManagerPolicy | undefined => {
  const resolvedName = packageManagerName(executable);
  const manager = /^(?:pip|pip3)(?:\d+(?:\.\d+)*)?$/u.test(resolvedName) ? "pip" : resolvedName;
  if (!knownPackageManagers.has(manager)) return undefined;
  const unambiguous = argumentsBeforeSeparator(arguments_);
  if (unambiguous === undefined || hasDisallowedSourceDependency(manager, unambiguous)) {
    return { kind: "denied" };
  }
  switch (manager) {
    case "npm":
    case "pnpm":
      return npmOrPnpmPolicy(manager, unambiguous, arguments_);
    case "bun":
      return bunPolicy(unambiguous, arguments_);
    case "pip":
      return pipPolicy(unambiguous, arguments_);
    case "apt":
    case "apt-get":
      return nonExecutingCommandPolicy(unambiguous, aptCommandOptionsWithValues, aptNonExecutingCommands);
    case "winget":
      return nonExecutingCommandPolicy(unambiguous, wingetCommandOptionsWithValues, wingetNonExecutingCommands);
    case "uv":
      return uvPolicy(unambiguous, arguments_);
    default:
      // Yarn and remaining managers have lifecycle hooks, plugins, build extensions,
      // or installer execution with no complete cross-version script-disable mode.
      return { kind: "denied" };
  }
};

export const authorizePackageManagerInvocation = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, DeniedAgentCapabilityError> => {
  const policy = packageManagerPolicy(executable, arguments_);
  if (policy === undefined || policy.kind === "non-executing") {
    return Effect.succeed(arguments_);
  }
  if (policy.kind === "scripts-disabled") {
    return Effect.succeed(policy.arguments);
  }
  return Effect.fail(new DeniedAgentCapabilityError({
    capability: "package-manager-scripts",
    value: executable,
  }));
};
