import { installedSystemdCommand } from "./installed-scheduler-command.ts";
import { fileSchedulerIdentity } from "./scheduler-identity.ts";
import { atomicWriteLeaf, mutatePosixLeaf, prepareManagedLeafKind, removeMatchingFile, setPosixLeafMode } from "./atomic-file.ts";
import { createPrivateCredentialStore } from "./credential-store.ts";
import { directoryEntries, pathEntryMetadata, regularFileBytes, regularFileDigest, sameIdentity } from "./regular-file.ts";
import { spawn, type ChildProcess } from "node:child_process";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  rename,
  rmdir,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { constants as filesystemConstants } from "node:fs";
import { homedir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";

import { Effect, Layer, Schema } from "effect";

import { ContentDigest } from "../domain/brand.ts";
import {
  ExecutableNotFoundError,
  FileSizeLimitError,
  HumanActionRequiredError,
  InvalidMachinePathError,
  InvalidSchedulerJobError,
  MachineFilesystemError,
  UnconfirmedPublicationError,
  type MachineStateError,
  ProcessOutputLimitError,
  ProcessStartError,
  ProcessTimeoutError,
} from "./machine-state.errors.ts";
import { MachineState } from "./machine-state.service.ts";
import { installDestinationDirectories } from "./install-destinations.ts";
import { linuxSystemExecutable } from "./system-executable.ts";
import {
  removeTemporaryEntriesAt,
  temporaryEntryName,
} from "./temporary-entries.ts";
import type {
  AtomicWriteInput,
  DigestFileInput,
  DiscoveredExecutable,
  EnsureDirectoryInput,
  ExecutableQuery,
  FileDigest,
  FileContent,
  FileIdentity,
  FilePermissions,
  LinuxMachineStateOptions,
  MachinePath,
  MachineDirectoryEntry,
  MachineObject,
  NormalizePathInput,
  ProcessEnvironmentEntry,
  ProcessInvocation,
  ProcessResult,
  ReadFileInput,
  RemoveEmptyDirectoryInput,
  RemoveFileInput,
  RemoveTemporaryEntriesInput,
  RenderedSchedulerJob,
  SafeRootMutationInput,
  SchedulerBackend,
  SchedulerCalendar,
  SchedulerJob,
  SchedulerSnapshot,
  SetPermissionsInput,
  SymlinkInput,
  UserDirectories,
  ValidatePathWithinRootInput,
} from "./machine-state.types.ts";

const decode = Schema.decodeUnknownSync;
const defaultDirectoryMode = 0o700;
const defaultFileMode = 0o600;
const maximumProcessInputBytes = 64 * 1024;

class ProcessTimeoutSignal extends Error {}
class ProcessOutputLimitSignal extends Error {}
class ProcessStartSignal extends Error {}

/** Stops a child and its descendants: its process group on POSIX, `taskkill /T` on Windows. */
export const terminateProcessTree = (child: ChildProcess): void => {
  if (child.pid === undefined) {
    child.kill("SIGKILL");
    return;
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    return;
  }

  const taskkill = spawn(
    join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
    ["/PID", String(child.pid), "/T", "/F"],
    { shell: false, stdio: "ignore", windowsHide: true },
  );
  const fallback = setTimeout(() => child.kill("SIGKILL"), 5_000);
  taskkill.once("error", () => {
    clearTimeout(fallback);
    child.kill("SIGKILL");
  });
  taskkill.once("close", () => {
    clearTimeout(fallback);
    child.kill("SIGKILL");
  });
};

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const errorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && "code" in cause
    ? String(cause.code)
    : undefined;

const filesystemError = (
  operation: string,
  path: string,
) => (cause: unknown): MachineFilesystemError =>
  new MachineFilesystemError({
    operation,
    path,
    message: cause instanceof HumanActionRequiredError
      ? `${cause.action}: ${cause.recovery}`
      : messageOf(cause),
  });

const promiseEffect = <Value>(
  operation: string,
  path: string,
  run: (signal: AbortSignal) => Promise<Value>,
): Effect.Effect<Value, MachineFilesystemError> =>
  Effect.tryPromise({
    try: run,
    catch: filesystemError(operation, path),
  });

const checkLinuxPath = (
  path: MachinePath,
): Effect.Effect<string, InvalidMachinePathError> => {
  if (path.platform !== "linux") {
    return Effect.fail(new InvalidMachinePathError({
      path: path.absolute,
      message: `expected a Linux path, received ${path.platform}`,
    }));
  }
  if (!isAbsolute(path.absolute) || path.absolute.includes("\0")) {
    return Effect.fail(new InvalidMachinePathError({
      path: path.absolute,
      message: "a normalized absolute path without NUL bytes is required",
    }));
  }
  return Effect.succeed(path.absolute);
};

const linuxPath = (absolute: string): MachinePath => ({
  platform: "linux",
  absolute: normalize(absolute),
});

const isWithin = (root: string, candidate: string): boolean => {
  const remainder = relative(root, candidate);
  return remainder === ""
    || (!remainder.startsWith(`..${sep}`) && remainder !== ".." && !isAbsolute(remainder));
};

const environmentValue = (
  entries: ReadonlyArray<ProcessEnvironmentEntry>,
  name: string,
): string | undefined => entries.find((entry) => entry.name === name)?.value;

const processEnvironmentEntries = (): ReadonlyArray<ProcessEnvironmentEntry> =>
  Object.entries(process.env).flatMap(([name, value]) =>
    value === undefined ? [] : [{ name, value }]
  );

const environmentObject = (
  base: ReadonlyArray<ProcessEnvironmentEntry>,
  additions: ReadonlyArray<ProcessEnvironmentEntry>,
  unset: ReadonlyArray<string> = [],
  unsetPrefixes: ReadonlyArray<string> = [],
): NodeJS.ProcessEnv => {
  const output: NodeJS.ProcessEnv = {};
  const blocked = new Set(unset.map((name) => name.toLowerCase()));
  const prefixes = unsetPrefixes.map((prefix) => prefix.toLowerCase());
  for (const entry of base) {
    const lower = entry.name.toLowerCase();
    if (blocked.has(lower) || prefixes.some((prefix) => lower.startsWith(prefix))) continue;
    output[entry.name] = entry.value;
  }
  for (const entry of additions) output[entry.name] = entry.value;
  return output;
};

const makeTemporarySibling = (path: string): string =>
  join(dirname(path), temporaryEntryName());

const atomicWriteFile = (
  path: string,
  content: FileContent,
  mode: number,
  noReplace?: boolean | undefined,
): Effect.Effect<FileIdentity, MachineFilesystemError | UnconfirmedPublicationError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true, mode: defaultDirectoryMode });
      return await atomicWriteLeaf(dirname(path), path, content, mode, { noReplace });
    },
    catch: (cause) =>
      cause instanceof UnconfirmedPublicationError ? cause : filesystemError("atomically write file", path)(cause),
  }).pipe(Effect.uninterruptible);

const safeRootMutation = (
  input: SafeRootMutationInput,
): Effect.Effect<FileIdentity | void, MachineStateError> =>
  Effect.gen(function*() {
    const root = yield* checkLinuxPath(input.root);
    const path = yield* checkLinuxPath(input.path);
    if (!isWithin(root, path) || path === root) {
      return yield* new MachineFilesystemError({
        operation: "mutate managed path",
        path,
        message: `path is not a descendant of managed root ${root}`,
      });
    }
    const symlinkTarget = input.mutation.kind === "symlink"
      ? input.mutation.target
      : undefined;
    if (symlinkTarget !== undefined && (symlinkTarget.length === 0 || symlinkTarget.includes("\0"))) {
      return yield* new InvalidMachinePathError({
        path: symlinkTarget,
        message: "symlink target must not be empty or contain NUL bytes",
      });
    }
    return yield* Effect.tryPromise({
      try: async () => {
        const rootStats = await lstat(root);
        if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
          throw new Error(`managed root is not a real directory: ${root}`);
        }
        const parts = relative(root, path).split(sep);
        let parent = root;
        for (const part of parts.slice(0, -1)) {
          const candidate = join(parent, part);
          try {
            const ancestor = await lstat(candidate);
            if (ancestor.isSymbolicLink() || !ancestor.isDirectory()) {
              throw new Error(`managed ancestor is not a directory: ${candidate}`);
            }
          } catch (cause) {
            if (errorCode(cause) !== "ENOENT") throw cause;
            if (input.mutation.kind === "remove") return;
            await mkdir(candidate, { mode: defaultDirectoryMode });
          }
          parent = candidate;
        }
        return await mutatePosixLeaf(parent, path, input.mutation, defaultFileMode);
      },
      catch: (cause) =>
        cause instanceof UnconfirmedPublicationError || cause instanceof HumanActionRequiredError
          ? cause
          : filesystemError("mutate managed path", path)(cause),
    });
  }).pipe(Effect.uninterruptible);

const normalizedInputPath = (
  input: NormalizePathInput,
  home: string,
): Effect.Effect<MachinePath, InvalidMachinePathError> => {
  if (input.path.length === 0 || input.path.includes("\0")) {
    return Effect.fail(new InvalidMachinePathError({
      path: input.path,
      message: "path must not be empty or contain NUL bytes",
    }));
  }
  const expanded = input.path === "~"
    ? home
    : input.path.startsWith("~/")
    ? join(home, input.path.slice(2))
    : input.path;
  if (isAbsolute(expanded)) return Effect.succeed(linuxPath(resolve(expanded)));
  if (input.base !== undefined && input.base.platform !== "linux") {
    return Effect.fail(new InvalidMachinePathError({
      path: input.path,
      message: `relative Linux paths cannot use a ${input.base.platform} base`,
    }));
  }
  return Effect.succeed(linuxPath(resolve(input.base?.absolute ?? process.cwd(), expanded)));
};

const readBounded = (
  input: ReadFileInput,
): Effect.Effect<Uint8Array, MachineFilesystemError | FileSizeLimitError | InvalidMachinePathError> =>
  Effect.gen(function*() {
    const path = yield* checkLinuxPath(input.path);
    if (!Number.isSafeInteger(input.maximumBytes) || input.maximumBytes < 0) {
      return yield* new FileSizeLimitError({
        path,
        maximumBytes: input.maximumBytes,
      });
    }
    if (input.prefixBytes !== undefined
      && (!Number.isSafeInteger(input.prefixBytes) || input.prefixBytes < 0)) {
      return yield* new FileSizeLimitError({
        path,
        maximumBytes: input.prefixBytes,
      });
    }
    return yield* Effect.tryPromise({
      try: () => regularFileBytes(path, input.maximumBytes, input.prefixBytes),
      catch: (cause) =>
        cause instanceof FileSizeLimitError
          ? new FileSizeLimitError({ path, maximumBytes: input.maximumBytes })
          : filesystemError("read file", path)(cause),
    });
  });

const digest = (
  input: DigestFileInput,
): Effect.Effect<FileDigest, MachineStateError> =>
  Effect.gen(function*() {
    const path = yield* checkLinuxPath(input.path);
    const maximumBytes = input.maximumBytes ?? Number.MAX_SAFE_INTEGER;
    const value = yield* Effect.tryPromise({
      try: () => regularFileDigest(path, maximumBytes),
      catch: (cause) =>
        cause instanceof FileSizeLimitError
          ? cause
          : filesystemError("digest file", path)(cause),
    });
    return {
      algorithm: "sha256",
      value: decode(ContentDigest)(value),
    };
  });

const runBoundedProcess = (
  invocation: ProcessInvocation,
  baseEnvironment: ReadonlyArray<ProcessEnvironmentEntry>,
): Effect.Effect<ProcessResult, MachineStateError> =>
  Effect.gen(function*() {
    const executable = yield* checkLinuxPath(invocation.executable);
    const workingDirectory = invocation.workingDirectory === undefined
      ? undefined
      : yield* checkLinuxPath(invocation.workingDirectory);
    if (
      !Number.isSafeInteger(invocation.timeoutMilliseconds)
      || invocation.timeoutMilliseconds <= 0
    ) {
      return yield* new ProcessTimeoutError({
        executable,
        timeoutMilliseconds: invocation.timeoutMilliseconds,
      });
    }
    if (
      !Number.isSafeInteger(invocation.maximumOutputBytes)
      || invocation.maximumOutputBytes < 0
    ) {
      return yield* new ProcessOutputLimitError({
        executable,
        maximumOutputBytes: invocation.maximumOutputBytes,
      });
    }
    if (
      invocation.standardInput !== undefined
      && invocation.standardInput.byteLength > maximumProcessInputBytes
    ) {
      return yield* new ProcessStartError({
        executable,
        message: `standard input exceeds ${maximumProcessInputBytes} bytes`,
      });
    }
    return yield* Effect.tryPromise({
      try: (signal) => new Promise<ProcessResult>((resolveProcess, rejectProcess) => {
        const output: Array<Buffer> = [];
        const errors: Array<Buffer> = [];
        let outputBytes = 0;
        let failure: Error | undefined;
        const child = spawn(executable, [...invocation.arguments], {
          cwd: workingDirectory,
          env: environmentObject(
            baseEnvironment,
            invocation.environment ?? [],
            invocation.environmentUnset ?? [],
            invocation.environmentUnsetPrefixes ?? [],
          ),
          shell: false,
          stdio: [
            invocation.standardInput === undefined ? "ignore" : "pipe",
            "pipe",
            "pipe",
          ],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
        const terminate = (reason: Error): void => {
          if (failure !== undefined) return;
          failure = reason;
          terminateProcessTree(child);
        };
        const capture = (target: Array<Buffer>) => (chunk: Buffer): void => {
          outputBytes += chunk.byteLength;
          if (outputBytes > invocation.maximumOutputBytes) {
            terminate(new ProcessOutputLimitSignal());
            return;
          }
          target.push(chunk);
        };
        if (child.stdout === null || child.stderr === null) {
          terminate(new ProcessStartSignal("process output streams are unavailable"));
        } else {
          child.stdout.on("data", capture(output));
          child.stderr.on("data", capture(errors));
        }
        child.once("error", (cause) => {
          failure = new ProcessStartSignal(messageOf(cause));
        });
        if (invocation.standardInput !== undefined && child.stdin !== null) {
          child.stdin.once("error", (cause) => {
            terminate(new ProcessStartSignal(messageOf(cause)));
          });
          child.stdin.end(invocation.standardInput);
        }
        const timer = setTimeout(
          () => terminate(new ProcessTimeoutSignal()),
          invocation.timeoutMilliseconds,
        );
        const abort = (): void => {
          terminateProcessTree(child);
        };
        signal.addEventListener("abort", abort, { once: true });
        child.once("close", (exitCode, childSignal) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          if (failure !== undefined) {
            rejectProcess(failure);
            return;
          }
          resolveProcess({
            exitCode,
            signal: childSignal,
            standardOutput: Buffer.concat(output),
            standardError: Buffer.concat(errors),
          });
        });
      }),
      catch: (cause) => {
        if (cause instanceof ProcessTimeoutSignal) {
          return new ProcessTimeoutError({
            executable,
            timeoutMilliseconds: invocation.timeoutMilliseconds,
          });
        }
        if (cause instanceof ProcessOutputLimitSignal) {
          return new ProcessOutputLimitError({
            executable,
            maximumOutputBytes: invocation.maximumOutputBytes,
          });
        }
        return new ProcessStartError({
          executable,
          message: messageOf(cause),
        });
      },
    });
  });

const schedulerExpression = (
  calendar: SchedulerCalendar,
): Effect.Effect<string, InvalidSchedulerJobError> => {
  const validTime = /^([01]\d|2[0-3]):[0-5]\d$/u;
  const timezoneSuffix = (): Effect.Effect<string, InvalidSchedulerJobError> => {
    if (calendar.timezone === undefined) return Effect.succeed("");
    if (
      calendar.timezone.trim() !== calendar.timezone
      || calendar.timezone.length === 0
      || /[\n\r\0]/u.test(calendar.timezone)
    ) {
      return Effect.fail(new InvalidSchedulerJobError({
        field: "calendar.timezone",
        message: "systemd calendar timezone must be a non-empty single-line name",
      }));
    }
    let timezone: string;
    try {
      timezone = new Intl.DateTimeFormat("en-US", { timeZone: calendar.timezone }).resolvedOptions().timeZone;
      if (/^[+-]/u.test(timezone)) throw new RangeError("numeric offsets are not IANA timezone names");
    } catch {
      return Effect.fail(new InvalidSchedulerJobError({
        field: "calendar.timezone",
        message: `unsupported systemd calendar timezone: ${calendar.timezone}`,
      }));
    }
    if (
      calendar.kind === "systemd-on-calendar"
      && (
        calendar.expression.startsWith("@")
        || /(?:^|\s)(?:UTC|GMT|[A-Za-z0-9._+-]+\/[A-Za-z0-9._+-]+)\s*$/u.test(
          calendar.expression,
        )
      )
    ) {
      return Effect.fail(new InvalidSchedulerJobError({
        field: "calendar.timezone",
        message: "custom systemd expressions with shortcuts or an existing timezone cannot add a named timezone",
      }));
    }
    return Effect.succeed(` ${timezone}`);
  };
  if (calendar.kind === "systemd-on-calendar") {
    if (
      calendar.expression.trim().length === 0
      || /[\n\r\0]/u.test(calendar.expression)
    ) {
      return Effect.fail(new InvalidSchedulerJobError({
        field: "calendar.expression",
        message: "systemd calendar expression must be non-empty and single-line",
      }));
    }
    return timezoneSuffix().pipe(
      Effect.map((timezone) => `${calendar.expression}${timezone}`),
    );
  }
  if (!validTime.test(calendar.localTime)) {
    return Effect.fail(new InvalidSchedulerJobError({
      field: "calendar.localTime",
      message: "local time must use 24-hour HH:mm format",
    }));
  }
  const prefix = calendar.kind === "daily"
    ? "*-*-*"
    : `${calendar.weekdays.join(",")} *-*-*`;
  return timezoneSuffix().pipe(
    Effect.map((timezone) => `${prefix} ${calendar.localTime}:00${timezone}`),
  );
};

const systemdQuote = (
  value: string,
  field: string,
  role: "executable" | "argument",
): Effect.Effect<string, InvalidSchedulerJobError> => {
  if (/[\n\r\0]/u.test(value)) {
    return Effect.fail(new InvalidSchedulerJobError({
      field,
      message: "systemd command values must be single-line and contain no NUL bytes",
    }));
  }
  // systemd applies three passes to ExecStart=, so three escapes are needed:
  // "%" specifiers (%h, %i, ...) expand on the raw line before word splitting,
  // then the shell-like unquoting removes "\\" and "\"" escapes, and at start
  // time "$VAR" / "${VAR}" expand inside argument words, quoted or not. A
  // literal "%" survives only as "%%" and a literal "$" only as "$$"
  // (systemd.unit(5) "Specifiers", systemd.service(5) "Command lines"). The
  // first word is exempt from the last pass: systemd never expands variables
  // in the program path, so "$$" there names a file that does not exist.
  // Home-directory runtime paths from nvm or an npm prefix land here, so both
  // characters are real.
  const quoted = value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("%", "%%");
  return Effect.succeed(
    `"${role === "argument" ? quoted.replaceAll("$", () => "$$") : quoted}"`,
  );
};

const renderSystemdJob = (
  job: SchedulerJob,
): Effect.Effect<RenderedSchedulerJob, MachineStateError> =>
  Effect.gen(function*() {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/u.test(job.name)) {
      return yield* new InvalidSchedulerJobError({
        field: "name",
        message: "job name must be a portable systemd unit stem",
      });
    }
    if (job.description.trim().length === 0 || /[\n\r\0]/u.test(job.description)) {
      return yield* new InvalidSchedulerJobError({
        field: "description",
        message: "description must be non-empty and single-line",
      });
    }
    const executable = yield* checkLinuxPath(job.executable);
    const command = [
      yield* systemdQuote(executable, "executable", "executable"),
      ...yield* Effect.forEach(
        job.arguments,
        (argument, index) => systemdQuote(argument, `arguments[${index}]`, "argument"),
      ),
    ].join(" ");
    const calendar = yield* schedulerExpression(job.calendar);
    const executableDirectory = dirname(executable);
    const servicePath = [...new Set([executableDirectory, "/usr/local/bin", "/usr/bin", "/bin"])]
      .join(":");
    const serviceName = `${job.name}.service`;
    return {
      platform: "linux",
      mechanism: "systemd-user-timer",
      serviceName,
      service: [
        "[Unit]",
        `Description=${job.description}`,
        "",
        "[Service]",
        "Type=oneshot",
        // Keep systemd's default control-group cleanup. Long-lived managed
        // routes recovered by this job belong to separate user services.
        // ExecStart remains absolute. The scheduled process gets only the
        // installing runtime's bin directory plus standard system locations,
        // so npm-managed tools installed beside that runtime remain verifiable
        // without inheriting shell startup state.
        `Environment="PATH=${servicePath}"`,
        `ExecStart=${command}`,
        "",
      ].join("\n"),
      schedule: [
        "[Unit]",
        `Description=${job.description} schedule`,
        "",
        "[Timer]",
        `OnCalendar=${calendar}`,
        "Persistent=true",
        `Unit=${serviceName}`,
        "",
        "[Install]",
        "WantedBy=timers.target",
        "",
      ].join("\n"),
    };
  });

const systemdBackend = (
  home: string,
  environment: ReadonlyArray<ProcessEnvironmentEntry>,
): SchedulerBackend => {
  const unitDirectory = join(home, ".config", "systemd", "user");
  const searchPath = environmentValue(environment, "PATH");
  const systemctl = environmentValue(environment, "CANONFIG_SYSTEMCTL")
    ?? linuxSystemExecutable("systemctl", searchPath);
  const loginctl = environmentValue(environment, "CANONFIG_LOGINCTL")
    ?? linuxSystemExecutable("loginctl", searchPath);
  // Persistent=true timers remember their last trigger in this stamp file.
  const timerStampDirectory = join(
    environmentValue(environment, "XDG_DATA_HOME") ?? join(home, ".local", "share"),
    "systemd",
    "timers",
  );
  const paths = (definition: RenderedSchedulerJob) => {
    const timerName = definition.serviceName.endsWith(".service")
      ? `${definition.serviceName.slice(0, -".service".length)}.timer`
      : `${definition.serviceName}.timer`;
    return {
      service: join(unitDirectory, definition.serviceName),
      timer: join(unitDirectory, timerName),
      timerName,
    };
  };
  const runSystemctl = (
    arguments_: ReadonlyArray<string>,
  ): Effect.Effect<ProcessResult, MachineStateError> =>
    runBoundedProcess({
      executable: linuxPath(systemctl),
      arguments: ["--user", ...arguments_],
      timeoutMilliseconds: 10_000,
      maximumOutputBytes: 1024 * 1024,
    }, environment);
  const requireSuccess = (
    arguments_: ReadonlyArray<string>,
    action: string,
  ): Effect.Effect<void, MachineStateError> =>
    runSystemctl(arguments_).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.void
          : Effect.fail(new HumanActionRequiredError({
            action,
            recovery:
              "Ensure the systemd user manager is running for this follower, then retry.",
          }))
      ),
    );
  /**
   * The effective state of the timer and its service as the user manager
   * sees them: `ActiveState`, the unit file state, drop-ins, and the calendar
   * it actually uses. The unit files alone cannot show a timer that was
   * stopped, or whose calendar a drop-in replaced.
   */
  const showUnits = (
    timerName: string,
    serviceName: string,
    action: string,
  ): Effect.Effect<
    { readonly timer: Record<string, string>; readonly service: Record<string, string> },
    MachineStateError
  > =>
    runSystemctl([
      "show",
      timerName,
      serviceName,
      "--property=Id,LoadState,ActiveState,UnitFileState,DropInPaths,TimersCalendar,NextElapseUSecRealtime,Result,ExecMainStatus,ExecMainExitTimestamp",
    ]).pipe(
      Effect.flatMap((result) => {
        const units = new Map(
          Buffer.from(result.standardOutput).toString("utf8").split(/\n\s*\n/u).map((block) => {
            const properties: Record<string, string> = {};
            for (const line of block.split("\n")) {
              const separator = line.indexOf("=");
              if (separator > 0) properties[line.slice(0, separator)] = line.slice(separator + 1).trim();
            }
            return [properties.Id ?? "", properties] as const;
          }),
        );
        const timer = units.get(timerName);
        const service = units.get(serviceName);
        // Accept only a complete answer, never an arbitrary query failure.
        if (
          result.exitCode !== 0 || timer?.LoadState === undefined
          || timer.ActiveState === undefined || service === undefined
        ) {
          return Effect.fail(new HumanActionRequiredError({
            action,
            recovery:
              "The systemd user manager returned an indeterminate scheduler state; ensure it is running (`systemctl --user status`) and retry.",
          }));
        }
        return Effect.succeed({ timer, service });
      }),
    );
  const timerEnabled = (timer: Record<string, string>): boolean =>
    timer.LoadState === "loaded"
    && (timer.UnitFileState === "enabled" || timer.UnitFileState === "enabled-runtime");
  /** Undefined when logind cannot answer; linger is advisory, not a scheduler failure. */
  const lingering = (): Effect.Effect<boolean | undefined> =>
    runBoundedProcess({
      executable: linuxPath(loginctl),
      arguments: ["show-user", String(process.getuid?.() ?? ""), "--property=Linger"],
      timeoutMilliseconds: 5_000,
      maximumOutputBytes: 64 * 1024,
    }, environment).pipe(
      Effect.map((result) => {
        const value = /^Linger=(yes|no)$/mu.exec(Buffer.from(result.standardOutput).toString("utf8"))?.[1];
        return result.exitCode !== 0 || value === undefined ? undefined : value === "yes";
      }),
      Effect.catch(() => Effect.succeed(undefined)),
    );
  const readUnit = (
    path: string,
  ): Effect.Effect<
    { readonly content: string; readonly mode: number } | undefined,
    MachineStateError
  > =>
    Effect.tryPromise({
      try: async () => {
        try {
          const [content, metadata] = await Promise.all([
            readFile(path, "utf8"),
            lstat(path),
          ]);
          return { content, mode: metadata.mode & 0o777 };
        } catch (cause) {
          if (errorCode(cause) === "ENOENT") return undefined;
          throw cause;
        }
      },
      catch: filesystemError("snapshot systemd user schedule", path),
    });
  return {
    inspect: (expected) =>
      Effect.gen(function*() {
        const path = paths(expected);
        const service = yield* readUnit(path.service);
        const timer = yield* readUnit(path.timer);
        if (service === undefined || timer === undefined) {
          return { installed: false, enabled: false, matches: false };
        }
        const identity = yield* Effect.promise(() => fileSchedulerIdentity([path.service, path.timer], [service.content, timer.content]));
        const units = yield* showUnits(
          path.timerName,
          expected.serviceName,
          "inspect the systemd user timer",
        );
        const overrides = (units.timer.DropInPaths ?? "").split(/\s+/u).filter((entry) => entry.length > 0);
        const calendars = [...(units.timer.TimersCalendar ?? "").matchAll(/OnCalendar=(.+?) ;/gu)]
          .map((match) => match[1]!);
        const exitedAt = units.service.ExecMainExitTimestamp;
        const ran = exitedAt !== undefined && exitedAt !== "" && exitedAt !== "n/a";
        return {
          installed: true,
          generation: identity?.generation,
          installedAt: identity?.installedAt,
          enabled: timerEnabled(units.timer),
          matches: service.content === expected.service && timer.content === expected.schedule,
          bindingInspected: true,
          installedCommand: installedSystemdCommand(service.content),
          calendarMatches: timer.content === expected.schedule,
          active: units.timer.ActiveState === "active",
          overrides,
          effectiveCalendar: calendars.length === 0 ? undefined : calendars.join("; "),
          nextElapse: units.timer.NextElapseUSecRealtime || undefined,
          lastResult: ran
            ? {
              succeeded: units.service.Result === "success" && units.service.ExecMainStatus === "0",
              detail: `systemd service result ${units.service.Result ?? "unknown"}, exit status ${units.service.ExecMainStatus ?? "unknown"}`,
              at: exitedAt,
            }
            : undefined,
          lingering: yield* lingering(),
        };
      }),
    snapshot: (expected) =>
      Effect.gen(function*() {
        const path = paths(expected);
        const service = yield* readUnit(path.service);
        const timer = yield* readUnit(path.timer);
        if (service === undefined && timer === undefined) {
          return {
            state: "absent",
            platform: expected.platform,
            mechanism: expected.mechanism,
            serviceName: expected.serviceName,
          } satisfies SchedulerSnapshot;
        }
        const units = timer === undefined
          ? undefined
          : yield* showUnits(
            path.timerName,
            expected.serviceName,
            "capture the systemd user timer",
          );
        const enabled = units === undefined ? false : timerEnabled(units.timer);
        const active = units?.timer.ActiveState === "active";
        return {
          state: "present",
          platform: expected.platform,
          mechanism: expected.mechanism,
          serviceName: expected.serviceName,
          enabled,
          active,
          servicePresent: service !== undefined,
          schedulePresent: timer !== undefined,
          service: service?.content,
          schedule: timer?.content,
          serviceMode: service?.mode,
          scheduleMode: timer?.mode,
        } satisfies SchedulerSnapshot;
      }),
    install: (definition) =>
      Effect.gen(function*() {
        const path = paths(definition);
        yield* atomicWriteFile(path.service, new TextEncoder().encode(definition.service), 0o600);
        yield* atomicWriteFile(path.timer, new TextEncoder().encode(definition.schedule), 0o600);
        // Persistent=true catches up an elapse missed since the last trigger
        // when the timer starts. A calendar set to a time already passed today
        // would therefore run at once. Restart the timer with its stamp at
        // now, so only elapses after this install count; a later downtime is
        // still caught up.
        yield* runSystemctl(["stop", path.timerName]).pipe(Effect.ignore);
        const stamp = join(timerStampDirectory, `stamp-${path.timerName}`);
        yield* promiseEffect("reset the systemd timer stamp", stamp, async () => {
          await mkdir(timerStampDirectory, { recursive: true });
          await writeFile(stamp, "", { flag: "a" });
          const now = new Date(Date.now() - 1_000);
          await utimes(stamp, now, now);
        });
        yield* requireSuccess(["daemon-reload"], "reload the systemd user manager");
        yield* requireSuccess(
          ["enable", "--now", path.timerName],
          "enable the Canonfig systemd user timer",
        );
      }),
    start: (definition) =>
      requireSuccess(
        ["start", "--no-block", definition.serviceName],
        "start the Canonfig systemd user service",
      ),
    remove: (definition) =>
      Effect.gen(function*() {
        const path = paths(definition);
        yield* runSystemctl(["disable", "--now", path.timerName]).pipe(Effect.ignore);
        yield* promiseEffect("remove systemd service", path.service, () =>
          rm(path.service, { force: true }));
        yield* promiseEffect("remove systemd timer", path.timer, () =>
          rm(path.timer, { force: true }));
        yield* requireSuccess(["daemon-reload"], "reload the systemd user manager");
      }),
    restore: (expected, snapshot) =>
      Effect.gen(function*() {
        const path = paths(expected);
        yield* runSystemctl(["disable", "--now", path.timerName]).pipe(Effect.ignore);
        if (snapshot.state === "absent") {
          yield* promiseEffect("remove systemd service", path.service, () =>
            rm(path.service, { force: true }));
          yield* promiseEffect("remove systemd timer", path.timer, () =>
            rm(path.timer, { force: true }));
          yield* requireSuccess(["daemon-reload"], "reload the systemd user manager");
          return;
        }
        if (snapshot.servicePresent) {
          if (snapshot.service === undefined) {
            return yield* new HumanActionRequiredError({
              action: "restore the Canonfig systemd service",
              recovery: "The captured systemd service contents were incomplete; inspect the user unit manually.",
            });
          }
          yield* atomicWriteFile(
            path.service,
            new TextEncoder().encode(snapshot.service),
            snapshot.serviceMode ?? defaultFileMode,
          );
        } else {
          yield* promiseEffect("remove systemd service", path.service, () =>
            rm(path.service, { force: true }));
        }
        if (snapshot.schedulePresent) {
          if (snapshot.schedule === undefined) {
            return yield* new HumanActionRequiredError({
              action: "restore the Canonfig systemd timer",
              recovery: "The captured systemd timer contents were incomplete; inspect the user unit manually.",
            });
          }
          yield* atomicWriteFile(
            path.timer,
            new TextEncoder().encode(snapshot.schedule),
            snapshot.scheduleMode ?? defaultFileMode,
          );
        } else {
          yield* promiseEffect("remove systemd timer", path.timer, () =>
            rm(path.timer, { force: true }));
        }
        yield* requireSuccess(["daemon-reload"], "reload the systemd user manager");
        if (!snapshot.schedulePresent) return;
        yield* requireSuccess(
          [snapshot.enabled ? "enable" : "disable", path.timerName],
          snapshot.enabled
            ? "enable the restored Canonfig systemd user timer"
            : "disable the restored Canonfig systemd user timer",
        );
        const active = snapshot.active ?? snapshot.enabled;
        yield* requireSuccess(
          [active ? "start" : "stop", path.timerName],
          active
            ? "start the restored Canonfig systemd user timer"
            : "stop the restored Canonfig systemd user timer",
        );
      }),
  };
};

export const linuxMachineStateLayer = (
  options: LinuxMachineStateOptions = {},
): Layer.Layer<MachineState> =>
  Layer.sync(
    MachineState,
    () => {
      const environment = options.environment ?? processEnvironmentEntries();
      const home = environmentValue(environment, "HOME") ?? homedir();
      const xdgData = environmentValue(environment, "XDG_DATA_HOME");
      const dataDirectory = xdgData !== undefined && xdgData.length > 0
        ? xdgData
        : join(home, ".local", "share");
      const defaultCredentialDirectory = join(home, ".local", "share", "canonfig", "credentials");
      const credentialDirectory = options.credentialDirectory
        ?? join(dataDirectory, "canonfig", "credentials");
      // Accept existing references from the platform default store when a parent
      // wrapper (such as an isolated harness launcher, Flatpak, or Nix) overrides
      // XDG_DATA_HOME. Explicit credentialDirectory overrides stay strictly isolated.
      const additionalDirectories = options.credentialDirectory === undefined
        ? [defaultCredentialDirectory]
        : [];
      const credentials = createPrivateCredentialStore({
        platform: "linux",
        directory: credentialDirectory,
        additionalDirectories,
        available: options.credentialAvailable,
        unavailableRecovery: `Ensure ${credentialDirectory} is writable by this user, then retry.`,
      });
      const scheduler = options.schedulerBackend ?? systemdBackend(home, environment);

      const normalizePath = Effect.fn("MachineState.normalizePath")(
        function*(input: NormalizePathInput): Effect.fn.Return<MachinePath, MachineStateError> {
          return yield* normalizedInputPath(input, home);
        },
      );

      const userDirectories = Effect.fn("MachineState.userDirectories")(
        (): Effect.Effect<UserDirectories, MachineStateError> =>
          Effect.succeed({
            home: linuxPath(home),
            config: linuxPath(environmentValue(environment, "XDG_CONFIG_HOME") ?? join(home, ".config")),
            data: linuxPath(dataDirectory),
            cache: linuxPath(environmentValue(environment, "XDG_CACHE_HOME") ?? join(home, ".cache")),
          }),
      );

      const ensureDirectory = Effect.fn("MachineState.ensureDirectory")(
        function*(input: EnsureDirectoryInput): Effect.fn.Return<void, MachineStateError> {
          const path = yield* checkLinuxPath(input.path);
          yield* promiseEffect(
            "ensure directory",
            path,
            () => mkdir(path, { recursive: true, mode: input.mode ?? defaultDirectoryMode }).then(() => undefined),
          );
        },
      );

      const atomicWrite = Effect.fn("MachineState.atomicWrite")(
        function*(input: AtomicWriteInput): Effect.fn.Return<FileIdentity, MachineStateError> {
          const path = yield* checkLinuxPath(input.path);
          return yield* atomicWriteFile(
            path,
            input.content,
            input.permissions?.mode ?? input.mode ?? defaultFileMode,
            input.noReplace,
          );
        },
      );

      const replaceSymlink = Effect.fn("MachineState.replaceSymlink")(
        function*(input: SymlinkInput): Effect.fn.Return<void, MachineStateError> {
          const path = yield* checkLinuxPath(input.path);
          if (input.target.length === 0 || input.target.includes("\0")) {
            return yield* new InvalidMachinePathError({
              path: input.target,
              message: "symlink target must not be empty or contain NUL bytes",
            });
          }
          yield* promiseEffect("replace symlink", path, async () => {
            await mkdir(dirname(path), { recursive: true, mode: defaultDirectoryMode });
            const temporary = makeTemporarySibling(path);
            try {
              await symlink(input.target, temporary);
              await prepareManagedLeafKind(path, "non-directory");
              await rename(temporary, path);
            } finally {
              await unlink(temporary).catch(() => undefined);
            }
          });
        },
      );

      const removeFile = Effect.fn("MachineState.removeFile")(
        function*(input: RemoveFileInput): Effect.fn.Return<void, MachineStateError> {
          const path = yield* checkLinuxPath(input.path);
          yield* promiseEffect("remove file", path, () => removeMatchingFile(path, input.identity)).pipe(
            Effect.uninterruptible,
          );
        },
      );

      const removeEmptyDirectory = Effect.fn("MachineState.removeEmptyDirectory")(
        function*(input: RemoveEmptyDirectoryInput): Effect.fn.Return<void, MachineStateError> {
          const path = yield* checkLinuxPath(input.path);
          yield* promiseEffect("remove empty directory", path, () => rmdir(path)).pipe(
            Effect.uninterruptible,
          );
        },
      );

      const removeTemporaryEntries = Effect.fn("MachineState.removeTemporaryEntries")(
        function*(input: RemoveTemporaryEntriesInput): Effect.fn.Return<ReadonlyArray<string>, MachineStateError> {
          const directory = yield* checkLinuxPath(input.directory);
          return yield* promiseEffect("remove temporary entries", directory, () =>
            removeTemporaryEntriesAt(directory, input.recursive, posix),
          ).pipe(Effect.uninterruptible);
        },
      );

      const validatePathWithinRoot = Effect.fn("MachineState.validatePathWithinRoot")(
        function*(
          input: ValidatePathWithinRootInput,
        ): Effect.fn.Return<void, MachineStateError> {
          const root = yield* checkLinuxPath(input.root);
          const path = yield* checkLinuxPath(input.path);
          if (!isWithin(root, path) || path === root) {
            return yield* new MachineFilesystemError({
              operation: "validate managed path containment",
              path,
              message: `path is not a descendant of managed root ${root}`,
            });
          }
          yield* promiseEffect("validate managed path containment", path, async () => {
            const actualRoot = await realpath(root);
            const ancestors: Array<string> = [];
            for (let ancestor = dirname(path);; ancestor = dirname(ancestor)) {
              ancestors.push(ancestor);
              if (ancestor === root) break;
              if (ancestor === dirname(ancestor)) {
                throw new Error(`managed path ancestry did not reach root ${root}`);
              }
            }
            ancestors.reverse();
            for (const ancestor of ancestors) {
              let before: Awaited<ReturnType<typeof lstat>>;
              try {
                before = await lstat(ancestor);
              } catch (cause) {
                if (errorCode(cause) === "ENOENT") break;
                throw cause;
              }
              const actualAncestor = await realpath(ancestor);
              const after = await lstat(ancestor);
              if (!sameIdentity(before, after)) {
                throw new Error(`ancestor identity changed during validation: ${ancestor}`);
              }
              if (!isWithin(actualRoot, actualAncestor)) {
                throw new Error(
                  `ancestor resolves outside managed root ${root}: ${ancestor}`,
                );
              }
            }
          });
        },
      );

      const mutateWithinRoot = Effect.fn("MachineState.mutateWithinRoot")(
        function*(
          input: SafeRootMutationInput,
        ): Effect.fn.Return<FileIdentity | void, MachineStateError> {
          return yield* safeRootMutation(input);
        },
      );

      const readSymlink = Effect.fn("MachineState.readSymlink")(
        function*(machinePath: MachinePath): Effect.fn.Return<string, MachineStateError> {
          const path = yield* checkLinuxPath(machinePath);
          return yield* promiseEffect("read symlink", path, () => readlink(path));
        },
      );

      const inspectPath = Effect.fn("MachineState.inspectPath")(
        function*(machinePath: MachinePath): Effect.fn.Return<MachineObject, MachineStateError> {
          const path = yield* checkLinuxPath(machinePath);
          const metadata = yield* promiseEffect("inspect path", path, () => pathEntryMetadata(path));
          return { kind: metadata.objectKind, identity: metadata.identity };
        },
      );

      const listDirectory = Effect.fn("MachineState.listDirectory")(
        function*(machinePath: MachinePath):
          Effect.fn.Return<ReadonlyArray<MachineDirectoryEntry>, MachineStateError> {
          const root = yield* checkLinuxPath(machinePath);
          const entries: Array<MachineDirectoryEntry> = [];
          const walk = Effect.fn("MachineState.listDirectory.walk")(
            function*(absolute: string, relativePath: string): Effect.fn.Return<void, MachineStateError> {
              const found = yield* promiseEffect("list directory", absolute, () => directoryEntries(absolute));
              for (const entry of found) {
                const path = relativePath === "" ? entry.path : `${relativePath}/${entry.path}`;
                entries.push({ path, kind: entry.kind });
                if (entry.kind === "directory") yield* walk(join(absolute, entry.path), path);
              }
            },
          );
          yield* walk(root, "");
          return entries;
        },
      );

      const setPermissions = Effect.fn("MachineState.setPermissions")(
        function*(input: SetPermissionsInput): Effect.fn.Return<void, MachineStateError> {
          const path = yield* checkLinuxPath(input.path);
          const mode = input.permissions === undefined ? input.mode : input.permissions.mode;
          yield* promiseEffect("set permissions", path, () =>
            input.identity === undefined
              ? chmod(path, mode)
              : setPosixLeafMode(path, mode, input.identity),
          ).pipe(Effect.uninterruptible);
        },
      );

      const permissions = Effect.fn("MachineState.permissions")(
        function*(machinePath: MachinePath): Effect.fn.Return<FilePermissions, MachineStateError> {
          const path = yield* checkLinuxPath(machinePath);
          const { mode } = yield* promiseEffect("read permissions", path, () => pathEntryMetadata(path));
          return { mode, executableByOwner: (mode & 0o100) !== 0 };
        },
      );

      const findExecutable = Effect.fn("MachineState.findExecutable")(
        function*(query: ExecutableQuery): Effect.fn.Return<DiscoveredExecutable, MachineStateError> {
          if (
            query.name.length === 0
            || query.name.includes("/")
            || query.name.includes("\0")
          ) {
            return yield* new ExecutableNotFoundError({ executable: query.name, searched: [] });
          }
          const search = [
            ...installDestinationDirectories({
              platform: "linux",
              home,
              environment: (name) => environmentValue(environment, name),
              methods: query.installMethods ?? [],
              runtimeExecutable: process.execPath,
            }).map(linuxPath),
            ...(query.searchPath ?? (environmentValue(environment, "PATH") ?? "").split(":")
              .filter((entry) => entry.length > 0)
              .map(linuxPath)),
          ];
          for (const directory of search) {
            const directoryPath = yield* checkLinuxPath(directory);
            const candidate = join(directoryPath, query.name);
            const available = yield* Effect.promise(() =>
              access(candidate, filesystemConstants.X_OK)
                .then(() => true)
                .catch(() => false)
            );
            if (available) {
              return { name: query.name, path: linuxPath(candidate) };
            }
          }
          return yield* new ExecutableNotFoundError({
            executable: query.name,
            searched: [...new Set(search.map((directory) => directory.absolute))],
          });
        },
      );

      return MachineState.of({
        normalizePath,
        pathLengthLimit: () => Effect.succeed(undefined),
        userDirectories,
        ensureDirectory,
        atomicWrite,
        readFile: Effect.fn("MachineState.readFile")(readBounded),
        removeFile,
        removeEmptyDirectory,
        removeTemporaryEntries,
        validatePathWithinRoot,
        mutateWithinRoot,
        replaceSymlink,
        readSymlink,
        inspectPath,
        listDirectory,
        setPermissions,
        permissions,
        snapshotPermissions: Effect.fn("MachineState.snapshotPermissions")((path: MachinePath) =>
          permissions(path).pipe(Effect.map(({ mode }) => ({ platform: "posix" as const, mode })))
        ),
        findExecutable,
        runProcess: Effect.fn("MachineState.runProcess")(
          (invocation: ProcessInvocation) =>
            runBoundedProcess(invocation, environment),
        ),
        digestFile: Effect.fn("MachineState.digestFile")(digest),
        credentialCapability: credentials.capability,
        storeCredential: credentials.store,
        loadCredential: credentials.load,
        removeCredential: credentials.remove,
        renderSchedulerJob: Effect.fn("MachineState.renderSchedulerJob")(renderSystemdJob),
        inspectSchedulerJob: Effect.fn("MachineState.inspectSchedulerJob")(scheduler.inspect),
        snapshotSchedulerJob: Effect.fn("MachineState.snapshotSchedulerJob")(scheduler.snapshot),
        installSchedulerJob: Effect.fn("MachineState.installSchedulerJob")(scheduler.install),
        startSchedulerJob: Effect.fn("MachineState.startSchedulerJob")(scheduler.start),
        removeSchedulerJob: Effect.fn("MachineState.removeSchedulerJob")(scheduler.remove),
        restoreSchedulerJob: Effect.fn("MachineState.restoreSchedulerJob")(scheduler.restore),
      });
    },
  );
