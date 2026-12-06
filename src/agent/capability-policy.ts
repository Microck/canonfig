import { basename, win32 } from "node:path";

export const portableBasename = (value: string): string =>
  value.includes("\\") ? win32.basename(value) : basename(value);

const elevationExecutables = new Set(["sudo", "doas", "pkexec", "runas"]);
const loginExecutables = new Set(["login", "logon", "su"]);
const rebootExecutables = new Set(["halt", "poweroff", "reboot", "shutdown"]);
const restartExecutables = new Set(["restart", "restart-service"]);
const rebootCommandExecutables = new Set([
  "init",
  "launchctl",
  "rc-service",
  "service",
  "systemctl",
  "telinit",
]);
const systemctlPowerStateVerbs = new Set([
  "emergency",
  "halt",
  "kexec",
  "poweroff",
  "reboot",
  "rescue",
  "soft-reboot",
]);
const systemctlPowerStateTargets = new Set([
  "ctrl-alt-del.target",
  "emergency.target",
  "halt.target",
  "kexec.target",
  "poweroff.target",
  "reboot.target",
  "rescue.target",
  "soft-reboot.target",
  // systemd's SysV runlevel aliases for the power-state targets above.
  "runlevel0.target",
  "runlevel1.target",
  "runlevel6.target",
  "shutdown.target",
  "sigpwr.target",
]);
const systemctlUnitOperations = new Set([
  "isolate",
  "reload-or-restart",
  "restart",
  "start",
  "try-reload-or-restart",
  "try-restart",
]);
const systemctlEnableOperations = new Set(["enable", "preset", "reenable"]);
const commandWrappers = new Set([
  "cmd",
  "doas",
  "pkexec",
  "runas",
  "sudo",
]);
export type PrivilegedCapability = "elevation" | "login" | "restart" | "reboot";

export type InterpreterKind = "node" | "python" | "posix-shell" | "powershell";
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

export const interpreterKind = (value: string): InterpreterKind | undefined => {
  const command = portableBasename(value)
    .toLowerCase()
    .replace(/\.(?:cmd|exe)$/u, "");
  if (command === "node" || command === "nodejs") return "node";
  if (/^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/u.test(command) || command === "py") {
    return "python";
  }
  if (posixShellExecutables.has(command)) {
    return "posix-shell";
  }
  if (command === "powershell" || command === "pwsh") return "powershell";
  return undefined;
};

/**
 * Executables that run a nested command not derivable from their argv: the
 * descendant is selected by an argument, read from a Makefile or project
 * manifest, or embedded in program text. Neither a leaf nor a bounded
 * script-file classification can bound such a descendant, so these are denied
 * before any allowlist comparison and no configuration can authorize them.
 * This closes the nested-command bypass reported through `xargs`, `find`,
 * `awk`, `perl`, `make`, `npx`, and related wrappers and launchers.
 *
 * Package-manager operations are classified separately below. A registry
 * origin does not bound lifecycle scripts, project configuration, plugins, or
 * installers, so a package manager is a leaf only for structurally recognized
 * non-executing operations or when its canonical script-disable option is
 * present. Runner forms that select a command to execute (`npx`, `uvx`,
 * `make`, `go run`, ...) do not qualify.
 * Recognized script-file interpreters (`interpreterKind`) keep the bounded
 * script-file model. Every other executable still requires an explicit
 * matching classification from both the task and the harness.
 */
const nestedCommandLaunchers = new Set([
  // argument dispatch: a later argument names the command to run
  "at",
  "batch",
  "cmd",
  "command",
  "env",
  "exec",
  "flock",
  "ltrace",
  "nice",
  "nohup",
  "open",
  "osascript",
  "parallel",
  "perf",
  "screen",
  "script",
  "ssh",
  "stdbuf",
  "strace",
  "systemd-run",
  "time",
  "timeout",
  "tmux",
  "valgrind",
  "watch",
  "wmic",
  "xargs",
  // runners: an argument selects a package, target, file, or task to execute
  "bazel",
  "bazelisk",
  "buck",
  "bunx",
  "bundle",
  "cargo",
  "compose",
  "deno",
  "docker",
  "docker-compose",
  "dotnet",
  "go",
  "gmake",
  "gradle",
  "helm",
  "java",
  "javaw",
  "jshell",
  "just",
  "kubectl",
  "mage",
  "make",
  "mix",
  "mvn",
  "nerdctl",
  "ninja",
  "npx",
  "pipx",
  "pnpx",
  "podman",
  "qjs",
  "rake",
  "task",
  "tsx",
  "uvx",
  // program-text interpreters outside the bounded script-file model
  "awk",
  "ccl",
  "cscript",
  "clisp",
  "erl",
  "escript",
  "expect",
  "gawk",
  "groovy",
  "guile",
  "julia",
  "lua",
  "luajit",
  "mawk",
  "mshta",
  "perl",
  "php",
  "racket",
  "regsvr32",
  "rscript",
  "ruby",
  "rundll32",
  "sbcl",
  "swipl",
  "tclsh",
  "wish",
  "wscript",
  // tools with exec predicates, hooks, filters, or command escapes
  "fd",
  "find",
  "git",
  "hg",
  "sqlite3",
  "svn",
  "tar",
  // elevation and session wrappers; capability derivation gates these too
  "doas",
  "login",
  "logon",
  "pkexec",
  "runas",
  "su",
  "sudo",
]);

/** True when the executable runs nested commands that argv cannot bound. */
export const isNestedCommandLauncher = (value: string): boolean =>
  nestedCommandLaunchers.has(
    portableBasename(value).toLowerCase().replace(/\.(?:cmd|exe|bat|com|ps1)$/u, ""),
  );


export interface InterpreterInvocation {
  readonly executable: string;
}

export const interpreterInvocation = (
  executable: string,
): InterpreterInvocation | undefined => {
  const direct = interpreterKind(executable);
  return direct === undefined
    ? undefined
    : { executable };
};

const normalizedCommand = (value: string): string =>
  portableBasename(value)
    .toLowerCase()
    .replace(/\.(?:bat|cmd|com|exe|ps1)$/u, "");

type OptionArity = 0 | 1;

const systemctlGlobalOptionArity = new Map<string, OptionArity>([
  ["--all", 0],
  ["--boot-loader-entry", 1],
  ["--boot-loader-menu", 1],
  ["--check-inhibitors", 1],
  ["--dry-run", 0],
  ["--failed", 0],
  ["--firmware-setup", 0],
  ["--force", 0],
  ["--full", 0],
  ["--global", 0],
  ["--help", 0],
  ["--host", 1],
  ["--job-mode", 1],
  ["--kill-value", 1],
  ["--kill-whom", 1],
  ["--legend", 1],
  ["--machine", 1],
  ["--marked", 0],
  ["--mkdir", 0],
  ["--no-ask-password", 0],
  ["--no-block", 0],
  ["--no-legend", 0],
  ["--no-pager", 0],
  ["--no-reload", 0],
  ["--no-warn", 0],
  ["--no-wall", 0],
  ["--now", 0],
  ["--output", 1],
  ["--plain", 0],
  ["--preset-mode", 1],
  ["--property", 1],
  ["--quiet", 0],
  ["--read-only", 0],
  ["--recursive", 0],
  ["--reverse", 0],
  ["--root", 1],
  ["--runtime", 0],
  ["--show-transaction", 0],
  ["--show-types", 0],
  ["--signal", 1],
  ["--state", 1],
  ["--system", 0],
  ["--timestamp", 1],
  ["--type", 1],
  ["--user", 0],
  ["--value", 0],
  ["--version", 0],
  ["--wait", 0],
  ["--what", 1],
  ["--with-dependencies", 0],
  ["-H", 1],
  ["-M", 1],
  ["-P", 1],
  ["-T", 0],
  ["-a", 0],
  ["-f", 0],
  ["-h", 0],
  ["-i", 0],
  ["-l", 0],
  ["-n", 1],
  ["-o", 1],
  ["-p", 1],
  ["-q", 0],
  ["-r", 0],
  ["-s", 1],
  ["-t", 1],
]);

// systemctl accepts the same options before and after a command. Keeping the
// option grammar explicit means an option value such as "reboot" can never
// become a guessed command or unit.
const systemctlOptionArity = systemctlGlobalOptionArity;

const normalizedSystemctlTarget = (value: string): string => {
  return normalizedCommand(value);
};

const isSystemctlPowerStateTarget = (value: string): boolean =>
  systemctlPowerStateTargets.has(normalizedSystemctlTarget(value));

const wrapperOptionTakesValue = (argument: string): boolean =>
  new Set([
    "-a",
    "-c",
    "-d",
    "-g",
    "-r",
    "-t",
    "-u",
    "--close-from",
    "--command-timeout",
    "--group",
    "--other-user",
    "--role",
    "--type",
    "--user",
  ]).has(argument.split(/[=:]/u, 1)[0]!.toLowerCase());

const genericOptionTakesValue = (argument: string): boolean =>
  new Set([
    "-d",
    "-g",
    "-h",
    "-m",
    "-p",
    "-t",
    "-u",
    "--chdir",
    "--directory",
    "--group",
    "--host",
    "--machine",
    "--property",
    "--root",
    "--setenv",
    "--state",
    "--type",
    "--job-mode",
  ]).has(argument.split(/[=:]/u, 1)[0]!.toLowerCase());

interface ParsedSystemctlArguments {
  readonly valid: boolean;
  readonly positionals: ReadonlyArray<{ readonly command: string; readonly index: number }>;
  readonly options: ReadonlySet<string>;
}

const invalidSystemctlArguments = (): ParsedSystemctlArguments => ({
  valid: false,
  positionals: [],
  options: new Set(),
});

const parseLongSystemctlOption = (
  arguments_: ReadonlyArray<string>,
  index: number,
): { readonly option: string; readonly nextIndex: number } | undefined => {
  const match = /^([^=]+)(?:=(.*))?$/u.exec(arguments_[index]!);
  const option = match?.[1]?.toLowerCase();
  const arity = option === undefined ? undefined : systemctlOptionArity.get(option);
  if (option === undefined || arity === undefined) return undefined;
  const inlineValue = match?.[2];
  if (arity === 1 && (inlineValue === undefined || inlineValue.length === 0)) {
    if (arguments_[index + 1] === undefined || inlineValue !== undefined) return undefined;
    return { option, nextIndex: index + 1 };
  }
  if (arity === 0 && inlineValue !== undefined) return undefined;
  return { option, nextIndex: index };
};

const parseShortSystemctlOptions = (
  arguments_: ReadonlyArray<string>,
  index: number,
  options: Set<string>,
): number | undefined => {
  const shortOptions = arguments_[index]!.slice(1);
  let nextIndex = index;
  for (let shortIndex = 0; shortIndex < shortOptions.length; shortIndex += 1) {
    const option = `-${shortOptions[shortIndex]!}`;
    const arity = systemctlOptionArity.get(option);
    if (arity === undefined) return undefined;
    if (arity === 1) {
      const remainder = shortOptions.slice(shortIndex + 1);
      if (remainder.length === 0) {
        if (arguments_[nextIndex + 1] === undefined) return undefined;
        nextIndex += 1;
      }
      shortIndex = shortOptions.length;
    }
    options.add(option);
  }
  return nextIndex;
};

const parseSystemctlArguments = (
  arguments_: ReadonlyArray<string>,
): ParsedSystemctlArguments => {
  const positionals: Array<{ readonly command: string; readonly index: number }> = [];
  const options = new Set<string>();
  let endOfOptions = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (endOfOptions || !argument.startsWith("-") || argument === "-") {
      positionals.push({ command: normalizedCommand(argument), index });
      continue;
    }
    if (argument === "--") {
      endOfOptions = true;
      continue;
    }
    if (argument.startsWith("--")) {
      const parsed = parseLongSystemctlOption(arguments_, index);
      if (parsed === undefined) return invalidSystemctlArguments();
      options.add(parsed.option);
      index = parsed.nextIndex;
      continue;
    }
    const nextIndex = parseShortSystemctlOptions(arguments_, index, options);
    if (nextIndex === undefined) return invalidSystemctlArguments();
    index = nextIndex;
  }
  return { valid: true, positionals, options };
};

export const systemctlArgumentsValid = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): boolean =>
  normalizedCommand(executable) !== "systemctl"
  || parseSystemctlArguments(arguments_).valid;

const commandArguments = (
  arguments_: ReadonlyArray<string>,
  takesValue: (argument: string) => boolean = genericOptionTakesValue,
): ReadonlyArray<{ readonly command: string; readonly index: number }> => {
  const positional: Array<{ readonly command: string; readonly index: number }> = [];
  let endOfOptions = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (!endOfOptions && argument === "--") {
      endOfOptions = true;
      continue;
    }
    if (
      !endOfOptions
      && (argument.startsWith("-") || /^\/[^/\\]+$/u.test(argument))
    ) {
      const separateValue = !argument.includes("=")
        && (!argument.startsWith("-") || argument.startsWith("--") || argument.length === 2);
      if (separateValue && takesValue(argument)) index += 1;
      continue;
    }
    positional.push({ command: normalizedCommand(argument), index });
  }
  return positional;
};

const commandArgument = (
  arguments_: ReadonlyArray<string>,
): { readonly command: string; readonly index: number } | undefined => {
  return commandArguments(arguments_, wrapperOptionTakesValue)[0];
};


const systemctlRestartCapabilities = (
  arguments_: ReadonlyArray<string>,
): ReadonlySet<"restart" | "reboot"> => {
  const parsed = parseSystemctlArguments(arguments_);
  if (!parsed.valid || parsed.positionals.length === 0) {
    // An unrecognized option makes the command grammar ambiguous. Treat it
    // as unsafe rather than allowing an option value to hide a power action.
    return parsed.valid ? new Set() : new Set(["restart", "reboot"]);
  }
  const subcommand = parsed.positionals[0]!.command;
  if (systemctlPowerStateVerbs.has(subcommand)) return new Set(["reboot"]);
  const targetsPowerState = () =>
    parsed.positionals.slice(1).some((unit) =>
      isSystemctlPowerStateTarget(arguments_[unit.index]!)
    );
  if (systemctlUnitOperations.has(subcommand) && targetsPowerState()) {
    return new Set(["reboot"]);
  }
  if (systemctlEnableOperations.has(subcommand) && parsed.options.has("--now") && targetsPowerState()) {
    return new Set(["reboot"]);
  }
  return subcommand === "restart" ? new Set(["restart"]) : new Set();
};

const serviceRestartCapabilities = (
  command: string,
  arguments_: ReadonlyArray<string>,
): ReadonlySet<"restart" | "reboot"> => {
  const positional = commandArguments(arguments_);
  const subcommand = command === "service" || command === "rc-service"
    ? positional.at(-1)?.command
    : positional[0]?.command;
  if (subcommand === undefined) return new Set();
  if (
    subcommand === "reboot" || subcommand === "shutdown"
    || subcommand === "halt" || subcommand === "poweroff"
    || ((command === "init" || command === "telinit") && ["0", "6"].includes(subcommand))
  ) {
    return new Set(["reboot"]);
  }
  return subcommand === "restart" ? new Set(["restart"]) : new Set();
};

const structuralRestartCapabilities = (
  executable: string,
  arguments_: ReadonlyArray<string>,
  depth = 0,
): ReadonlySet<"restart" | "reboot"> => {
  if (depth > 8) return new Set();
  const command = normalizedCommand(executable);
  if (commandWrappers.has(command)) {
    if (command === "cmd") {
      const switchIndex = arguments_.findIndex((argument) => /^\/(?:c|k|r)$/iu.test(argument));
      if (switchIndex >= 0) {
        const nested = commandArgument(arguments_.slice(switchIndex + 1));
        return nested === undefined
          ? new Set()
          : structuralRestartCapabilities(nested.command, arguments_.slice(switchIndex + 2), depth + 1);
      }
    }
    const nested = commandArgument(arguments_);
    return nested === undefined
      ? new Set()
      : structuralRestartCapabilities(nested.command, arguments_.slice(nested.index + 1), depth + 1);
  }
  if (rebootExecutables.has(command) || command === "restart-computer" || command === "stop-computer") {
    return new Set(["reboot"]);
  }
  if (restartExecutables.has(command)) return new Set(["restart"]);
  if (!rebootCommandExecutables.has(command)) return new Set();
  return command === "systemctl"
    ? systemctlRestartCapabilities(arguments_)
    : serviceRestartCapabilities(command, arguments_);
};

export const derivedCapabilities = (
  executable: string,
  arguments_: ReadonlyArray<string>,
): ReadonlySet<PrivilegedCapability> => {
  const capabilities = new Set<PrivilegedCapability>();
  const command = normalizedCommand(executable);
  const tokens = arguments_.map((argument) => argument.toLowerCase());
  const commandTokens = [
    command,
    ...tokens
      .filter((argument) =>
        !argument.startsWith("-")
        && !(/^\/[^/\\]+$/u.test(argument))
      )
      .map((argument) =>
        portableBasename(argument).replace(/\.(?:cmd|exe)$/u, "")
      ),
  ];
  if (
    elevationExecutables.has(command)
    || tokens.some((argument) =>
      argument === "--sudo" || argument === "--elevated" || argument.startsWith("/runas")
    )
  ) {
    capabilities.add("elevation");
  }
  if (
    commandTokens.some((token) => loginExecutables.has(token))
    || tokens.some((argument) =>
      argument === "login"
      || argument === "logout"
      || argument === "logon"
      || argument === "session"
    )
  ) {
    capabilities.add("login");
  }
  for (const capability of structuralRestartCapabilities(executable, arguments_)) {
    capabilities.add(capability);
  }
  return capabilities;
};
