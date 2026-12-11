import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { AgentTask } from "../domain/synchronization.ts";
import { DeniedAgentCapabilityError } from "./agent-resolution.errors.ts";
import type { AgentHarnessConfiguration } from "./agent-resolution.types.ts";
import { controlledEnvironment } from "./controlled-executor.ts";

export type PrivilegedCapability = "elevation" | "login" | "restart" | "reboot";

const hasPathSeparator = (value: string): boolean =>
  value.includes("/") || value.includes("\\");

export const portableBasename = (value: string): string =>
  value.includes("\\") ? win32.basename(value) : basename(value);

const normalizedCommand = (value: string): string =>
  portableBasename(value)
    .toLowerCase()
    .replace(/\.(?:bat|cmd|com|exe|ps1)$/u, "");

const elevationExecutables = new Set(["sudo", "doas", "pkexec", "runas"]);
const loginExecutables = new Set(["login", "logon", "su"]);
const rebootExecutables = new Set([
  "halt",
  "poweroff",
  "reboot",
  "restart-computer",
  "shutdown",
  "stop-computer",
]);
const restartExecutables = new Set(["restart", "restart-service"]);
const serviceManagerExecutables = new Set([
  "init",
  "launchctl",
  "rc-service",
  "service",
  "systemctl",
  "telinit",
]);
const posixShellExecutables = new Set([
  "ash",
  "bash",
  "dash",
  "fish",
  "ksh",
  "nu",
  "sh",
  "zsh",
]);

/**
 * Coarse set of shells, wrappers, and runners that launch arbitrary nested
 * commands. Denied before allowlist comparison so an agent cannot escape
 * executable allowlists through `sh`, `env`, `xargs`, `npx`, or `sudo`.
 */
const nestedCommandLaunchers = new Set([
  "at", "awk", "batch", "bazel", "bazelisk", "buck", "bundle", "bunx",
  "cargo", "ccl", "clisp", "cmd", "command", "compose", "cscript", "deno",
  "doas", "docker", "docker-compose", "dotnet", "env", "erl", "escript",
  "exec", "expect", "fd", "find", "flock", "gawk", "git", "gmake", "go",
  "gradle", "groovy", "guile", "helm", "hg", "java", "javaw", "jshell",
  "julia", "just", "kubectl", "login", "logon", "ltrace", "lua", "luajit",
  "mage", "make", "mawk", "mix", "mshta", "mvn", "nerdctl", "nice", "ninja",
  "nohup", "npx", "open", "osascript", "parallel", "perf", "perl", "php",
  "pipx", "pkexec", "pnpx", "podman", "qjs", "racket", "rake", "regsvr32",
  "rscript", "ruby", "runas", "rundll32", "sbcl", "screen", "script",
  "sqlite3", "ssh", "stdbuf", "strace", "su", "sudo", "svn", "swipl",
  "systemd-run", "tar", "task", "tclsh", "time", "timeout", "tmux", "tsx",
  "uvx", "valgrind", "watch", "wish", "wmic", "wscript", "xargs",
]);

/** True when the executable runs nested commands that coarse allowlists cannot bound. */
export const isNestedCommandLauncher = (value: string): boolean =>
  nestedCommandLaunchers.has(normalizedCommand(value));

export const isScriptInterpreter = (value: string): boolean => {
  const command = normalizedCommand(value);
  return command === "node"
    || command === "nodejs"
    || /^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/u.test(command)
    || command === "py"
    || posixShellExecutables.has(command)
    || command === "powershell"
    || command === "pwsh";
};

/**
 * Coarse privileged-capability classification from executable name and
 * top-level verb tokens. Replaces full CLI flag-grammar parsing.
 */
export const derivedCapabilities = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): ReadonlySet<PrivilegedCapability> => {
  const capabilities = new Set<PrivilegedCapability>();
  const command = normalizedCommand(executable);
  const tokens = arguments_.map((argument) => argument.toLowerCase());
  const words = tokens
    .filter((argument) => !argument.startsWith("-") && !(/^\/[^/\\]+$/u.test(argument)))
    .map((argument) => normalizedCommand(argument));

  if (
    elevationExecutables.has(command)
    || tokens.some((argument) =>
      argument === "--sudo" || argument === "--elevated" || argument.startsWith("/runas")
    )
  ) {
    capabilities.add("elevation");
  }
  if (
    loginExecutables.has(command)
    || words.some((word) => loginExecutables.has(word))
    || tokens.some((argument) =>
      argument === "login"
      || argument === "logout"
      || argument === "logon"
      || argument === "session"
    )
  ) {
    capabilities.add("login");
  }
  const wrappedServiceManager = elevationExecutables.has(command)
    && words.some((word) => serviceManagerExecutables.has(word));
  if (
    rebootExecutables.has(command)
    || (elevationExecutables.has(command) && words.some((word) => rebootExecutables.has(word)))
  ) {
    capabilities.add("reboot");
  }
  if (
    restartExecutables.has(command)
    || (elevationExecutables.has(command) && words.some((word) => restartExecutables.has(word)))
  ) {
    capabilities.add("restart");
  }
  if (serviceManagerExecutables.has(command) || wrappedServiceManager) {
    if (tokens.some((token) =>
      token === "reboot"
      || token === "poweroff"
      || token === "halt"
      || token === "shutdown"
      || token === "kexec"
      || token === "soft-reboot"
      || token === "emergency"
      || token === "rescue"
      || token === "0"
      || token === "6"
      || systemdPowerStateTargets.has(token)
    )) {
      capabilities.add("reboot");
    }
    if (tokens.some((token) =>
      token === "restart"
      || token === "reload"
      || token === "reload-or-restart"
      || token === "try-restart"
      || token === "try-reload-or-restart"
      || token === "isolate"
      || token === "reenable"
      || token === "preset"
      || token === "kickstart"
      || token === "start"
      || token === "stop"
      || token === "enable"
      || token === "disable"
    )) {
      capabilities.add("restart");
    }
  }
  return capabilities;
};

const systemdPowerStateTargets = new Set([
  "reboot.target",
  "poweroff.target",
  "halt.target",
  "shutdown.target",
  "kexec.target",
  "rescue.target",
  "emergency.target",
  "soft-reboot.target",
  "ctrl-alt-del.target",
  "sigpwr.target",
  "runlevel0.target",
  "runlevel1.target",
  "runlevel6.target",
]);

const normalizedPackageManager = (value: string): string => {
  const base = normalizedCommand(value)
    .replace(/^npm-cli\.js$/u, "npm")
    .replace(/^pnpm\.(?:cjs|js)$/u, "pnpm")
    .replace(/^yarn\.js$/u, "yarn");
  return /^pip(?:3(?:\.\d+(?:\.\d+)*)?|-3(?:\.\d+(?:\.\d+)*)?)?$/u.test(base)
    ? "pip"
    : base;
};

const managedPackageManagers = new Set(["npm", "pnpm", "yarn", "bun", "uv", "pip", "brew"]);

const npmAllowedSubcommands = new Set([
  "install", "i", "ci", "uninstall", "remove", "rm", "update", "up",
  "list", "ls", "view", "info", "outdated", "audit", "root", "prefix", "bin",
]);
const pnpmAllowedSubcommands = new Set([
  "add", "install", "i", "remove", "rm", "uninstall", "update", "up",
  "list", "ls", "info", "outdated", "audit", "root", "bin", "why",
]);
const yarnAllowedSubcommands = new Set([
  "add", "install", "remove", "up", "upgrade", "info", "list", "why", "audit", "bin",
]);
const bunAllowedSubcommands = new Set([
  "add", "install", "i", "remove", "rm", "uninstall", "update",
  "info", "outdated", "list", "ls", "audit", "why",
]);
const pipAllowedSubcommands = new Set([
  "install", "uninstall", "download", "list", "show", "freeze", "check",
]);
const uvPipAllowedSubcommands = new Set([
  "install", "uninstall", "list", "show", "freeze", "check", "download", "tree",
]);
const uvToolAllowedSubcommands = new Set([
  "install", "uninstall", "upgrade", "list", "dir",
]);
const brewAllowedSubcommands = new Set([
  "install", "reinstall", "uninstall", "remove", "upgrade", "update",
  "list", "ls", "info", "search", "outdated", "--prefix",
]);

const infoOnlyFlags = new Set(["--version", "-v", "-V", "--help", "-h"]);

const allowedPackageManagerFlags = new Map<
  string,
  { readonly booleanFlags: ReadonlySet<string>; readonly valueFlags: ReadonlySet<string> }
>([
  ["npm", {
    booleanFlags: new Set([
      "-g", "--global", "--json", "--save-exact", "-E", "--no-audit", "--no-fund",
      "--no-save", "--frozen-lockfile", "--offline", "--ignore-scripts=true",
    ]),
    valueFlags: new Set(["--prefix", "--registry", "--depth"]),
  }],
  ["pnpm", {
    booleanFlags: new Set([
      "-g", "--global", "--json", "--save-exact", "-E", "--no-save",
      "--frozen-lockfile", "--offline", "--ignore-scripts=true",
    ]),
    valueFlags: new Set(["--prefix", "--registry", "--depth"]),
  }],
  ["bun", {
    booleanFlags: new Set([
      "-g", "--global", "--save-exact", "-E", "--frozen-lockfile", "--offline",
    ]),
    valueFlags: new Set(["--prefix", "--registry"]),
  }],
  ["yarn", {
    booleanFlags: new Set(["--json", "--frozen-lockfile", "--offline"]),
    valueFlags: new Set(["--depth"]),
  }],
  ["pip", {
    booleanFlags: new Set([
      "--no-index", "--no-deps", "--upgrade", "-U", "--user", "--quiet", "-q",
      "--outdated", "--only-binary=:all:",
    ]),
    valueFlags: new Set(["--index-url", "-i", "--target", "-t", "--prefix", "--format"]),
  }],
  ["uv", {
    booleanFlags: new Set([
      "--offline", "--no-index", "--quiet", "-q", "--upgrade", "-U", "--no-deps",
    ]),
    valueFlags: new Set(["--index-url", "-i", "--default-index", "--target", "--prefix"]),
  }],
  ["brew", {
    booleanFlags: new Set([
      "--json", "--json=v2", "--quiet", "-q", "--formula", "--cask", "--installed",
    ]),
    valueFlags: new Set([]),
  }],
]);

const subcommandPrefixLength = (
  manager: string,
  arguments_: ReadonlyArray<string>,
): number | undefined => {
  if (arguments_.length === 0) return undefined;
  const first = arguments_[0]!;
  if (arguments_.length === 1 && infoOnlyFlags.has(first)) return 1;
  const lowerFirst = first.toLowerCase();
  if (lowerFirst.startsWith("-") && !(manager === "brew" && lowerFirst === "--prefix")) {
    return undefined;
  }
  const lowerSecond = arguments_[1]?.toLowerCase();
  switch (manager) {
    case "npm":
      return npmAllowedSubcommands.has(lowerFirst) ? 1 : undefined;
    case "pnpm":
      return pnpmAllowedSubcommands.has(lowerFirst) ? 1 : undefined;
    case "yarn":
      return yarnAllowedSubcommands.has(lowerFirst) ? 1 : undefined;
    case "bun":
      return bunAllowedSubcommands.has(lowerFirst) ? 1 : undefined;
    case "pip":
      return pipAllowedSubcommands.has(lowerFirst) ? 1 : undefined;
    case "uv":
      if (lowerFirst === "version") return 1;
      if (lowerFirst === "pip" && lowerSecond !== undefined && uvPipAllowedSubcommands.has(lowerSecond)) return 2;
      if (lowerFirst === "tool" && lowerSecond !== undefined && uvToolAllowedSubcommands.has(lowerSecond)) return 2;
      return undefined;
    case "brew":
      return brewAllowedSubcommands.has(lowerFirst) ? 1 : undefined;
    default:
      return 0;
  }
};

const arePackageManagerFlagsAllowed = (
  manager: string,
  arguments_: ReadonlyArray<string>,
  startIndex: number,
): boolean => {
  const policy = allowedPackageManagerFlags.get(manager);
  if (policy === undefined) return true;
  for (let index = startIndex; index < arguments_.length; index += 1) {
    const token = arguments_[index]!;
    if (!token.startsWith("-")) continue;
    if (token === "--" || token.startsWith("---")) return false;
    if (policy.booleanFlags.has(token)) continue;
    const separator = token.indexOf("=");
    if (separator > 0) {
      const name = token.slice(0, separator);
      const value = token.slice(separator + 1);
      if (policy.valueFlags.has(name) && value.length > 0 && !value.startsWith("-")) {
        continue;
      }
      return false;
    }
    if (policy.valueFlags.has(token)) {
      const next = arguments_[index + 1];
      if (next === undefined || next.length === 0 || next.startsWith("-")) return false;
      index += 1;
      continue;
    }
    return false;
  }
  return true;
};

/**
 * Fail-closed check for package-manager invocations: only allowlisted package
 * management subcommands placed at argv[0] with exact allowlisted flags are
 * permitted. Unknown subcommands (such as pnpm/yarn script dispatch, npm exec,
 * uv run, bun pm trust, bun script.js), bare 0-arg invocations (such as yarn),
 * leading options, and non-allowlisted or abbreviated flags are denied.
 */
export const isPackageManagerCommandRunner = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): boolean => {
  const manager = normalizedPackageManager(executable);
  if (!managedPackageManagers.has(manager)) return false;
  const prefixLength = subcommandPrefixLength(manager, arguments_);
  if (prefixLength === undefined) return true;
  return !arePackageManagerFlagsAllowed(manager, arguments_, prefixLength);
};

const nodeRegistrySubcommands = new Set([
  "install", "i", "add", "ci", "update", "up", "upgrade", "outdated", "audit", "view", "info",
]);
const nodePackageSpecSubcommands = new Set([
  "install", "i", "add", "update", "up", "upgrade",
]);
const pipRegistrySubcommands = new Set(["install", "download"]);
const brewRegistrySubcommands = new Set([
  "install", "reinstall", "upgrade", "update", "search", "info", "outdated",
]);

const hasExplicitRegistryFlag = (
  arguments_: ReadonlyArray<string>,
  flags: ReadonlySet<string>,
): boolean => {
  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]!;
    const separator = token.indexOf("=");
    if (separator > 0) {
      const name = token.slice(0, separator);
      const value = token.slice(separator + 1);
      if (flags.has(name) && normalizeOrigin(value) !== undefined) return true;
      continue;
    }
    if (flags.has(token)) {
      const next = arguments_[index + 1];
      if (next !== undefined && normalizeOrigin(next) !== undefined) return true;
    }
  }
  return false;
};

/**
 * Returns the default registry origin a package manager implicitly contacts
 * when no offline mode or explicit replacement registry flag is provided.
 */
export const implicitPackageManagerOrigin = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): string | undefined => {
  const manager = normalizedPackageManager(executable);
  const first = arguments_[0]?.toLowerCase();
  const second = arguments_[1]?.toLowerCase();
  if (manager === "npm" || manager === "pnpm" || manager === "bun" || manager === "yarn") {
    if (arguments_.includes("--offline")) return undefined;
    if (first === undefined || !nodeRegistrySubcommands.has(first)) return undefined;
    // Yarn v2+ ignores --registry, so only npm/pnpm/bun override the default registry via CLI flag.
    if (manager !== "yarn" && hasExplicitRegistryFlag(arguments_, new Set(["--registry"]))) {
      return undefined;
    }
    return "https://registry.npmjs.org";
  }
  if (manager === "pip") {
    if (arguments_.includes("--no-index")) return undefined;
    const outdatedList = first === "list" && arguments_.includes("--outdated");
    if ((first === undefined || !pipRegistrySubcommands.has(first)) && !outdatedList) {
      return undefined;
    }
    if (hasExplicitRegistryFlag(arguments_, new Set(["--index-url", "-i"]))) return undefined;
    return "https://pypi.org";
  }
  if (manager === "uv") {
    if (arguments_.includes("--offline") || arguments_.includes("--no-index")) return undefined;
    const needsRegistry = (first === "pip" && (
      (second !== undefined && pipRegistrySubcommands.has(second))
      || (second === "list" && arguments_.includes("--outdated"))
    ))
      || (first === "tool" && (second === "install" || second === "upgrade"));
    if (!needsRegistry) return undefined;
    if (hasExplicitRegistryFlag(arguments_, new Set(["--index-url", "-i", "--default-index"]))) {
      return undefined;
    }
    return "https://pypi.org";
  }
  if (manager === "brew") {
    if (first === undefined || !brewRegistrySubcommands.has(first)) return undefined;
    return "https://formulae.brew.sh";
  }
  return undefined;
};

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
      // Continue through PATH candidates.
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
 * is not inside `bin`) and case-insensitively for Windows paths.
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

const unwrapPathSpecifier = (value: string) => {
  const fileUrlMatch = /^(?:git\+)?(file:\/\/.+)$/iu.exec(value);
  if (fileUrlMatch !== null) {
    const fileUrl = fileUrlMatch[1]!;
    try {
      return { value: fileURLToPath(fileUrl), explicitPath: true };
    } catch {
      return { value: fileUrl.slice("file://".length), explicitPath: true };
    }
  }
  const scopedPrefixed = /^@[^@\s/\\]+\/[^@\s/\\]+@(?:git\+file|file|link|portal|workspace):(.+)$/iu.exec(value);
  if (scopedPrefixed !== null) {
    return { value: scopedPrefixed[1]!, explicitPath: true };
  }
  const prefixed = /^(?:[^@\s/\\]+@)?(?:git\+file|file|link|portal|workspace):(.+)$/iu.exec(value);
  if (prefixed !== null) {
    return { value: prefixed[1]!, explicitPath: true };
  }
  return { value, explicitPath: false };
};

export const argumentPath = (argument: string): string | undefined => {
  const raw = optionValue(argument) ?? argument;
  if (raw.length === 0 || raw.startsWith("-")) return undefined;
  if (normalizeOrigin(raw) !== undefined) return undefined;
  const { value, explicitPath } = unwrapPathSpecifier(raw);
  if (value.length === 0) return undefined;
  const optionName = argument.includes("=")
    ? argument.slice(0, argument.indexOf("=")).replace(/^-+/u, "")
    : undefined;
  const pathOption = optionName !== undefined
    && /(?:^|[-_])(?:output|path|file|dir|directory|destination|dest|target|prefix|root|cwd|config|cache|store|write)(?:$|[-_])/iu
      .test(optionName);
  return explicitPath
      || pathOption
      || posix.isAbsolute(value)
      || win32.isAbsolute(value)
      || value.startsWith(".")
      || value.startsWith("~")
      || value.includes("/")
      || value.includes("\\")
    ? value
    : undefined;
};

const shorthandOrigins = new Map([
  ["github", "https://github.com"],
  ["gitlab", "https://gitlab.com"],
  ["bitbucket", "https://bitbucket.org"],
  ["gist", "https://gist.github.com"],
]);

export const argumentOrigins = (
  argument: string,
  executable?: string,
  context?: { readonly subcommand?: string; readonly previousArgument?: string },
): ReadonlyArray<string> => {
  const origins = [...argument.matchAll(/https?:\/\/[^\s"'<>]+/giu)].map((match) => match[0]);
  const raw = optionValue(argument) ?? argument;
  if (raw.length === 0 || raw.startsWith("-")) return origins;
  // Non-HTTP remote schemes and SCP-style git specs (git@host:owner/repo.git) fail closed.
  if (
    /^(?:git\+ssh|git\+file|git|ssh|ftp|sftp|hg\+|svn\+|bzr\+):/iu.test(raw)
    || /^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:/u.test(raw)
  ) {
    origins.push(raw);
    return origins;
  }
  const shorthand = /^(?:(?:@[^@\s/\\]+\/[^@\s/\\]+|[^@\s/\\]+)@)?(github|gitlab|bitbucket|gist):/iu.exec(raw);
  if (shorthand !== null) {
    const mapped = shorthandOrigins.get(shorthand[1]!.toLowerCase());
    if (mapped !== undefined) origins.push(mapped);
    return origins;
  }
  // Only inspect bare owner/repo GitHub shorthand on positional package operands
  // (never option values like --prefix=workspace/tools or --prefix workspace/tools).
  if (executable !== undefined && !argument.startsWith("-")) {
    const manager = normalizedPackageManager(executable);
    const valueFlags = allowedPackageManagerFlags.get(manager)?.valueFlags;
    const isOptionValue = context?.previousArgument !== undefined
      && valueFlags?.has(context.previousArgument) === true;
    const subcommand = context?.subcommand?.toLowerCase();
    if (
      !isOptionValue
      && (manager === "npm" || manager === "pnpm" || manager === "yarn" || manager === "bun")
      && subcommand !== undefined
      && nodePackageSpecSubcommands.has(subcommand)
      && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[^\s]+)?$/u.test(raw)
      && !raw.startsWith(".")
    ) {
      origins.push("https://github.com");
    }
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
    const taskBoundsRoots = await Promise.all(taskRoots.map((root) =>
      canonicalPath(root, workingDirectory)
    ));
    const harnessBoundsRoots = await Promise.all(harnessRoots.map((root) =>
      canonicalPath(root, workingDirectory)
    ));
    return taskBoundsRoots.some((root) => pathWithin(canonical, root))
      && harnessBoundsRoots.some((root) => pathWithin(canonical, root));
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
