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

const optionTakesValue = new Set([
  "-c",
  "-i",
  "--prefix",
  "--directory",
  "--project",
  "--cwd",
  "--config",
  "--config-file",
  "--cache",
  "--cache-dir",
  "--userconfig",
  "--globalconfig",
  "--registry",
  "--index-url",
  "--default-index",
  "--extra-index-url",
  "--python",
]);

const positionalArguments = (arguments_: ReadonlyArray<string>): ReadonlyArray<string> => {
  const result: Array<string> = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]!;
    if (token === "--") {
      result.push(...arguments_.slice(index + 1));
      break;
    }
    if (token.startsWith("-")) {
      if (!token.includes("=") && optionTakesValue.has(token.toLowerCase())) {
        index += 1;
      }
      continue;
    }
    result.push(token);
  }
  return result;
};

const npmCommandRunners = new Set([
  "exec", "x", "run", "run-script", "rum", "urn", "start", "stop", "restart",
  "test", "t", "tst", "explore", "init", "create", "npx",
]);
const pnpmCommandRunners = new Set([
  "exec", "dlx", "run", "run-script", "start", "stop", "restart",
  "test", "t", "init", "create", "env",
]);
const yarnCommandRunners = new Set([
  "exec", "dlx", "run", "start", "stop", "restart", "test", "node", "create",
]);
const bunPackageSubcommands = new Set([
  "add", "install", "i", "remove", "rm", "uninstall", "update",
  "pm", "info", "outdated", "list", "ls", "audit", "why",
]);

/**
 * Package managers that also expose arbitrary command-execution subcommands
 * (for example uv run python -c, npm exec -c, pnpm dlx, bun run, or bun script.js).
 * Denied under the same nested-command-launcher rule so a package manager
 * allowlisted for installs cannot escape executable bounds.
 */
export const isPackageManagerCommandRunner = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): boolean => {
  const manager = normalizedPackageManager(executable);
  const positionals = positionalArguments(arguments_).map((token) => token.toLowerCase());
  const first = positionals[0];
  const second = positionals[1];
  switch (manager) {
    case "npm":
      return first !== undefined && npmCommandRunners.has(first);
    case "pnpm":
      return first !== undefined && pnpmCommandRunners.has(first);
    case "yarn":
      return first !== undefined && yarnCommandRunners.has(first);
    case "bun": {
      if (arguments_.some((token) =>
        token === "-e" || token === "--eval" || token === "-p" || token === "--print"
      )) {
        return true;
      }
      return first !== undefined && !bunPackageSubcommands.has(first);
    }
    case "uv":
      return first === "run"
        || first === "x"
        || first === "python"
        || (first === "tool" && second === "run");
    default:
      return false;
  }
};

const nodeRegistrySubcommands = new Set([
  "install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isnta", "isntal", "isntall",
  "add", "ci", "clean-install", "ic", "update", "up", "upgrade", "outdated", "audit",
  "view", "info", "show", "v", "search", "s", "se", "find", "publish", "unpublish",
  "pack", "login", "adduser", "whoami", "ping", "fund", "dist-tag", "owner", "access",
  "token", "fetch", "patch", "import",
]);
const pipRegistrySubcommands = new Set(["install", "download", "wheel", "search", "index"]);
const brewRegistrySubcommands = new Set([
  "install", "reinstall", "upgrade", "update", "fetch", "search", "info", "outdated", "tap",
]);

const hasExplicitRegistryFlag = (
  arguments_: ReadonlyArray<string>,
  flags: ReadonlySet<string>,
): boolean => {
  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]!;
    const separator = token.indexOf("=");
    if (separator > 0) {
      const name = token.slice(0, separator).toLowerCase();
      const value = token.slice(separator + 1);
      if (flags.has(name) && normalizeOrigin(value) !== undefined) return true;
      continue;
    }
    if (flags.has(token.toLowerCase())) {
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
  const lowerArgs = arguments_.map((token) => token.toLowerCase());
  const offline = lowerArgs.includes("--offline") || lowerArgs.includes("--no-index");
  if (offline) return undefined;
  const positionals = positionalArguments(arguments_).map((token) => token.toLowerCase());
  const first = positionals[0];
  const second = positionals[1];
  if (manager === "npm" || manager === "pnpm" || manager === "bun" || manager === "yarn") {
    if (first === undefined || !nodeRegistrySubcommands.has(first)) return undefined;
    // Yarn v2+ ignores --registry, so only npm/pnpm/bun override the default registry via CLI flag.
    if (manager !== "yarn" && hasExplicitRegistryFlag(arguments_, new Set(["--registry"]))) {
      return undefined;
    }
    return "https://registry.npmjs.org";
  }
  if (manager === "pip") {
    const outdatedList = first === "list" && lowerArgs.includes("--outdated");
    if ((first === undefined || !pipRegistrySubcommands.has(first)) && !outdatedList) {
      return undefined;
    }
    if (hasExplicitRegistryFlag(arguments_, new Set(["--index-url", "-i"]))) return undefined;
    return "https://pypi.org";
  }
  if (manager === "uv") {
    const needsRegistry = (first === "pip" && (
      (second !== undefined && (pipRegistrySubcommands.has(second) || second === "compile" || second === "sync"))
      || (second === "list" && lowerArgs.includes("--outdated"))
    ))
      || (first === "tool" && (second === "install" || second === "upgrade"))
      || first === "sync"
      || first === "lock"
      || first === "add"
      || first === "self";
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
  if (/^file:\/\//iu.test(value)) {
    try {
      return { value: fileURLToPath(value), explicitPath: true };
    } catch {
      return { value: value.slice("file://".length), explicitPath: true };
    }
  }
  const scopedPrefixed = /^@[^@\s/\\]+\/[^@\s/\\]+@(?:file|link|portal|workspace):(.+)$/iu.exec(value);
  if (scopedPrefixed !== null) {
    return { value: scopedPrefixed[1]!, explicitPath: true };
  }
  const prefixed = /^(?:[^@\s/\\]+@)?(?:file|link|portal|workspace):(.+)$/iu.exec(value);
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

export const argumentOrigins = (argument: string): ReadonlyArray<string> =>
  [...argument.matchAll(/https?:\/\/[^\s"'<>]+/giu)].map((match) => match[0]);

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
