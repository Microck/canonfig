import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, isAbsolute, posix, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { prospectiveRealPath } from "../machine/real-path.ts";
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
const normalizedPackageManager = (value: string): string => {
  const base = normalizedCommand(value)
    .replace(/^npm-cli\.js$/u, "npm")
    .replace(/^npx-cli\.js$/u, "npx")
    .replace(/^pnpm\.(?:cjs|mjs|js)$/u, "pnpm")
    .replace(/^pnpx\.(?:cjs|mjs|js)$/u, "pnpx")
    .replace(/^yarn\.(?:cjs|mjs|js)$/u, "yarn")
    .replace(/^bunx\.(?:cjs|mjs|js)$/u, "bunx");
  return /^pip(?:3(?:\.\d+(?:\.\d+)*)?|-3(?:\.\d+(?:\.\d+)*)?)?$/u.test(base)
    ? "pip"
    : base;
};

const nestedCommandLaunchers = new Set([
  "at", "awk", "batch", "bazel", "bazelisk", "brew", "buck", "bun", "bundle", "bunx",
  "cargo", "ccl", "clisp", "cmd", "command", "compose", "cscript", "deno",
  "doas", "docker", "docker-compose", "dotnet", "env", "erl", "escript",
  "exec", "expect", "fd", "find", "flock", "gawk", "git", "gmake", "go",
  "gradle", "groovy", "guile", "helm", "hg", "homebrew", "java", "javaw", "jshell",
  "julia", "just", "kubectl", "login", "logon", "ltrace", "lua", "luajit",
  "mage", "make", "mawk", "mix", "mshta", "mvn", "nerdctl", "nice", "ninja",
  "nohup", "npx", "open", "osascript", "parallel", "perf", "perl", "php",
  "pipx", "pkexec", "pnpm", "pnpx", "podman", "qjs", "racket", "rake", "regsvr32",
  "rscript", "ruby", "runas", "rundll32", "sbcl", "screen", "script",
  "sqlite3", "ssh", "stdbuf", "strace", "su", "sudo", "svn", "swipl",
  "systemd-run", "tar", "task", "tclsh", "time", "timeout", "tmux", "tsx",
  "uvx", "valgrind", "watch", "wish", "wmic", "wscript", "xargs", "yarn",
]);

/** True when the executable runs nested commands that coarse allowlists cannot bound. */
export const isNestedCommandLauncher = (value: string): boolean =>
  nestedCommandLaunchers.has(normalizedPackageManager(value));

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

const managedPackageManagers = new Set(["npm", "uv", "pip"]);

const npmAllowedSubcommands = new Set([
  "install", "i", "ci", "uninstall", "remove", "rm", "update", "up",
  "list", "ls", "view", "info", "outdated", "audit", "root", "prefix", "bin",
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


const infoOnlyFlags = new Set(["--version", "-v", "-V", "--help", "-h"]);
const booleanLiteralPattern = /^(?:true|false|0|1|yes|no|null)$/iu;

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

]);

const subcommandPrefixLength = (
  manager: string,
  arguments_: ReadonlyArray<string>,
): number | undefined => {
  if (arguments_.length === 0) return undefined;
  const first = arguments_[0]!;
  if (arguments_.length === 1 && infoOnlyFlags.has(first)) return 1;
  if (first.startsWith("-")) return undefined;
  const second = arguments_[1];
  switch (manager) {
    case "npm":
      return npmAllowedSubcommands.has(first) ? 1 : undefined;
    case "pip":
      return pipAllowedSubcommands.has(first) ? 1 : undefined;
    case "uv":
      if (first === "version") return 1;
      if (first === "pip" && second !== undefined && uvPipAllowedSubcommands.has(second)) return 2;
      if (first === "tool" && second !== undefined && uvToolAllowedSubcommands.has(second)) return 2;
      return undefined;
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
    if (!token.startsWith("-")) {
      if (token.trimStart().startsWith("-")) return false;
      continue;
    }
    if (token === "--" || token.startsWith("---")) return false;
    if (policy.booleanFlags.has(token)) {
      // Reject separated Boolean overrides (for example npm's --offline false).
      const next = arguments_[index + 1];
      if (next !== undefined && booleanLiteralPattern.test(next)) return false;
      continue;
    }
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
 * Fail-closed check for package-manager invocations: only exact lowercase
 * allowlisted subcommands placed at argv[0] with exact allowlisted flags are
 * permitted. Unknown subcommands, bare 0-arg invocations, leading options,
 * separated Boolean overrides, and non-allowlisted flags are denied.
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

const npmRegistrySubcommands = new Set([
  "install", "i", "ci", "update", "up", "outdated", "audit", "view", "info",
]);
const pipRegistrySubcommands = new Set(["install", "download"]);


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
  const first = arguments_[0];
  const second = arguments_[1];
  if (manager === "npm") {
    if (arguments_.includes("--offline")) return undefined;
    if (first === undefined || !npmRegistrySubcommands.has(first)) return undefined;
    if (hasExplicitRegistryFlag(arguments_, new Set(["--registry"]))) return undefined;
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

const isUncPath = (value: string): boolean =>
  value.startsWith("\\\\") || (process.platform === "win32" && value.startsWith("//"));

const uncRoot = (value: string): string | undefined => {
  const match = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/u.exec(value);
  if (match === null) return undefined;
  const host = match[1]!;
  const share = match[2]!;
  if (host === "?" || host === ".") return undefined;
  return `\\\\${host.toLowerCase()}\\${share.toLowerCase()}`;
};

const isWindowsDrivePath = (value: string): boolean =>
  /^[A-Za-z]:[\\/]/u.test(value);

const isWindowsPath = (value: string): boolean =>
  isWindowsDrivePath(value) || isUncPath(value);

/**
 * Whether `path` is `root` or below it, compared per path segment (so `bin2`
 * is not inside `bin`) and case-insensitively for Windows paths. UNC paths
 * only match inside an explicitly allowed matching `\\host\share` root.
 */
export const pathWithin = (path: string, root: string): boolean => {
  if (isUncPath(path) || isUncPath(root)) {
    const pathRoot = uncRoot(path);
    const allowedRoot = uncRoot(root);
    if (pathRoot === undefined || allowedRoot === undefined || pathRoot !== allowedRoot) {
      return false;
    }
    const difference = win32.relative(win32.normalize(root), win32.normalize(path));
    return difference === "" || (
      difference !== ".."
      && !difference.startsWith("..\\")
      && !win32.isAbsolute(difference)
    );
  }
  const pathDrive = isWindowsDrivePath(path);
  const rootDrive = isWindowsDrivePath(root);
  if (pathDrive !== rootDrive) return false;
  const difference = pathDrive
    ? win32.relative(win32.resolve(root), win32.resolve(path))
    : relative(resolve(root), resolve(path));
  return difference === "" || (
    difference !== ".."
    && !difference.startsWith(pathDrive ? "..\\" : "../")
    && !(pathDrive ? win32.isAbsolute(difference) : isAbsolute(difference))
  );
};

const pathApi = (value: string, base: string): typeof posix =>
  isWindowsPath(value) || isWindowsPath(base) || base.includes("\\")
    ? win32
    : posix;

const expandTilde = (
  value: string,
): { readonly path: string; readonly baseOverride?: string } | undefined => {
  if (value === "~") return { path: homedir() };
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return { path: value.slice(2), baseOverride: homedir() };
  }
  if (value.startsWith("~")) return undefined;
  return { path: value };
};

export const lexicalPath = (value: string, base: string): string => {
  const expanded = expandTilde(value);
  if (expanded === undefined) return value;
  const effectiveBase = expanded.baseOverride ?? base;
  const api = pathApi(expanded.path, effectiveBase);
  return api.resolve(effectiveBase, expanded.path);
};

export const canonicalPath = async (value: string, base: string): Promise<string> => {
  const expanded = expandTilde(value);
  if (expanded === undefined) {
    throw new Error(`Unsupported tilde user path: ${value}`);
  }
  const effectiveBase = expanded.baseOverride ?? base;
  if (
    (isWindowsPath(expanded.path) || isWindowsPath(effectiveBase))
    && process.platform !== "win32"
  ) {
    const normalized = win32.normalize(
      isWindowsPath(expanded.path) ? expanded.path : win32.resolve(effectiveBase, expanded.path),
    );
    return normalized.toLowerCase();
  }
  return prospectiveRealPath(expanded.path, effectiveBase);
};

export const optionValue = (argument: string): string | undefined => {
  if (!argument.startsWith("-")) return undefined;
  const separator = argument.indexOf("=");
  if (separator > 0) return argument.slice(separator + 1);
  if (/^-[A-Za-z].+$/u.test(argument)) return argument.slice(2);
  return undefined;
};

const shortPathFlags = new Set(["o", "O", "f", "C", "t", "T", "d", "I", "L", "w"]);

const combinedShortOptionPath = (argument: string): string | undefined => {
  if (!argument.startsWith("-") || argument.startsWith("--") || argument.includes("=")) return undefined;
  const match = /^-[A-Za-z]{2,}(\.\.(?:[\\/].*)?|~(?:[\\/].*)?|[A-Za-z]:[\\/].*|\\\\.*|(?:git\+file|file|link|portal|workspace):.+)$/iu
    .exec(argument);
  return match?.[1];
};

const packageTarget = (value: string, npmOperand: boolean): string => {
  const trimmed = value.trim();
  if (!npmOperand) {
    const target = trimmed
      .replace(/^(?:@[^@\s/\\]+\/)?[A-Za-z0-9._~-]+(?:\s*\[[^\]]+\])?\s*@\s*(?=.+)/u, "")
      .trim();
    // Preserve SCP-style user@host:path unless the target names a package protocol.
    if (/^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:/u.test(trimmed)
      && !/^(?:file|link|portal|workspace|npm|github|gitlab|bitbucket|gist|ssh|ftp|sftp|git|https?):/iu.test(target)) return trimmed;
    // Python accepts literal directory names containing @. Only unwrap a direct URI.
    return /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(target) ? target : trimmed;
  }
  let current = trimmed;
  while (true) {
    const withoutNpm = current.replace(/^npm:\s*/iu, "").trim();
    const target = withoutNpm
      .replace(/^(?:@[^@\s/\\]+\/)?[A-Za-z0-9._~-]+(?:\s*\[[^\]]+\])?\s*@\s*(?=.+)/u, "")
      .trim();
    // Preserve SCP-style user@host:path unless the target names a package protocol.
    const next = /^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:/u.test(withoutNpm)
      && !/^(?:file|link|portal|workspace|npm|github|gitlab|bitbucket|gist|ssh|ftp|sftp|git|https?):/iu.test(target)
      ? withoutNpm
      : target.replace(/^npm:\s*/iu, "").trim();
    if (next === current) return current;
    current = next;
  }
};

const unwrapPathSpecifier = (value: string) => {
  const fileUrlMatch = /^(?:git\+)?(file:\/\/.+)$/iu.exec(value);
  if (fileUrlMatch !== null) {
    const fileUrl = fileUrlMatch[1]!;
    try {
      return { value: fileURLToPath(fileUrl), explicitPath: true };
    } catch {
      // Keep the leading slashes so host-bearing URLs like file://private/package
      // stay absolute (//private/package) instead of resolving inside cwd.
      return { value: fileUrl.slice("file:".length), explicitPath: true };
    }
  }
  const prefixed = /^(?:git\+file|file|link|portal|workspace):(.+)$/iu.exec(value);
  if (prefixed !== null) return { value: prefixed[1]!, explicitPath: true };
  return { value, explicitPath: false };
};

const argumentPath = (argument: string, raw: string): string | undefined => {
  if (raw.length === 0 || raw.startsWith("-")) return undefined;
  if (normalizeOrigin(raw) !== undefined) return undefined;
  const { value, explicitPath } = unwrapPathSpecifier(raw);
  if (value.length === 0) return undefined;
  const optionName = argument.includes("=")
    ? argument.slice(0, argument.indexOf("=")).replace(/^-+/u, "")
    : undefined;
  const shortFlag = !argument.includes("=") && /^-[A-Za-z].+$/u.test(argument)
    ? argument[1]
    : undefined;
  const pathOption = (optionName !== undefined
    && /(?:^|[-_])(?:output|path|file|dir|directory|destination|dest|target|prefix|root|cwd|config|cache|store|write)(?:$|[-_])/iu
      .test(optionName))
    || (shortFlag !== undefined && shortPathFlags.has(shortFlag));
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

export const argumentBounds = (argument: string, executable: string, previousArgument?: string) => {
  const manager = normalizedPackageManager(executable);
  const option = optionValue(argument);
  const isOperand = !argument.startsWith("-")
    && !allowedPackageManagerFlags.get(manager)?.valueFlags.has(previousArgument ?? "");
  const npmOperand = isOperand && (manager === "npm" || manager === "pnpm");
  const packageOperand = npmOperand || (isOperand && (manager === "pip" || manager === "uv"));
  const raw = packageOperand ? packageTarget(argument, npmOperand) : option ?? argument;
  const paths: Array<string> = [];
  const primaryPath = argumentPath(argument, raw);
  if (primaryPath !== undefined) paths.push(primaryPath);
  const combinedPath = combinedShortOptionPath(argument);
  if (combinedPath !== undefined) {
    const resolved = argumentPath(argument, combinedPath);
    if (resolved !== undefined && !paths.includes(resolved)) paths.push(resolved);
  }
  return { paths, origins: argumentOrigins(argument, raw, npmOperand) };
};

const argumentOrigins = (argument: string, raw: string, npmOperand: boolean): ReadonlyArray<string> => {
  const origins = [...argument.matchAll(/https?:\/\/[^\s"'<>]+/giu)].map((match) => match[0]);
  if (raw.length === 0 || raw.startsWith("-")) return origins;
  // Non-HTTP remote schemes and SCP-style git specs (git@host:owner/repo.git) fail closed.
  if (
    /^(?:git\+ssh|git\+file|git|ssh|ftp|sftp|hg\+|svn\+|bzr\+):/iu.test(raw)
    || /^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:/u.test(raw)
  ) {
    origins.push(raw);
    return origins;
  }
  const shorthand = /^(github|gitlab|bitbucket|gist):/iu.exec(raw);
  if (shorthand !== null) {
    const mapped = shorthandOrigins.get(shorthand[1]!.toLowerCase());
    if (mapped !== undefined) origins.push(mapped);
    return origins;
  }
  if (npmOperand && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[^\s]+)?$/u.test(raw) && !raw.startsWith(".")) {
    origins.push("https://github.com");
  }
  return origins;
};

export const ensureAllowedPath = (
  path: string,
  workingDirectory: string,
  taskRoots: ReadonlyArray<string>,
  harnessRoots: ReadonlyArray<string>,
): Effect.Effect<void, DeniedAgentCapabilityError> =>
  Effect.tryPromise(async () => {
    const canonical = await canonicalPath(path, workingDirectory);
    const taskBoundsRoots = await Promise.all(taskRoots.map((root) =>
      canonicalPath(root, process.cwd())
    ));
    const harnessBoundsRoots = await Promise.all(harnessRoots.map((root) =>
      canonicalPath(root, process.cwd())
    ));
    return taskBoundsRoots.some((root) => pathWithin(canonical, root))
      && harnessBoundsRoots.some((root) => pathWithin(canonical, root));
  }).pipe(
    Effect.orElseSucceed(() => false),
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
