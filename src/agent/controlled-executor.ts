import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

import { Effect } from "effect";

import { redactKnownValues } from "../cli/redaction.ts";
import {
  AgentExecutionCancelledError,
  AgentExecutionTimeoutError,
  AgentInputLimitError,
  AgentOutputLimitError,
  AgentProcessError,
  type AgentResolutionError,
} from "./agent-resolution.errors.ts";
import type {
  CapturedProcess,
  ControlledProcessInput,
} from "./agent-resolution.types.ts";

const decoder = new TextDecoder();

type SpawnedChild = ReturnType<typeof spawn>;

const terminateProcessTree = (child: SpawnedChild): Promise<void> => {
  const processId = child.pid;
  if (processId === undefined) {
    child.kill("SIGKILL");
    return Promise.resolve();
  }
  if (process.platform === "win32") {
    return new Promise<void>((resolveTermination) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        child.kill("SIGKILL");
        resolveTermination();
      };
      const killer = spawn(
        win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/pid", String(processId), "/t", "/f"],
        {
          shell: false,
          stdio: "ignore",
          windowsHide: true,
        },
      );
      killer.once("error", finish);
      killer.once("close", finish);
      timer = setTimeout(() => {
        killer.kill();
        finish();
      }, 5_000);
    });
  }
  try {
    process.kill(-processId, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
  return Promise.resolve();
};

export const redactText = (
  value: string,
  secrets: ReadonlyArray<string>,
): string => redactKnownValues(value, secrets);

const packageManagerName = (value: string): string => {
  const name = value
    .replaceAll("\\", "/")
    .split("/")
    .at(-1)
    ?.toLowerCase()
    .replace(/\.(?:cmd|exe|bat|com|ps1)$/u, "")
    .replace(/^(?:npm)-cli\.js$/u, "npm")
    .replace(/^(?:pnpm)\.(?:cjs|js)$/u, "pnpm")
    .replace(/^(?:yarn)\.js$/u, "yarn")
    ?? "";
  return /^pip(?:3(?:\.\d+(?:\.\d+)*)?|-3(?:\.\d+(?:\.\d+)*)?)?$/u.test(name)
    ? "pip"
    : name;
};

const isPackageManager = (manager: string): boolean =>
  manager === "npm"
  || manager === "pnpm"
  || manager === "yarn"
  || manager === "bun"
  || manager === "pip"
  || manager === "uv"
  || manager === "brew";

const protectedPackageEnvironment = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower.startsWith("npm_config_")
    || lower.startsWith("pnpm_config_")
    || lower.startsWith("bun_config_")
    || lower.startsWith("yarn_")
    || lower.startsWith("uv_")
    || lower.startsWith("pip_")
    || lower === "http_proxy"
    || lower === "https_proxy"
    || lower === "ftp_proxy"
    || lower === "all_proxy"
    || lower === "no_proxy"
    || lower === "netrc"
    || lower === "requests_ca_bundle"
    || lower === "curl_ca_bundle"
    || lower === "ssl_cert_file"
    || lower === "ssl_cert_dir"
    || lower === "node_tls_reject_unauthorized"
    || lower === "node_extra_ca_certs";
};

const safePackageManagerEnvironment = (
  executable: string,
): ReadonlyArray<{ readonly name: string; readonly value: string }> => {
  const manager = packageManagerName(executable);
  const emptyConfiguration = process.platform === "win32" ? "NUL" : "/dev/null";
  const shared: Array<{ readonly name: string; readonly value: string }> = [
    { name: "CI", value: "1" },
    { name: "GIT_TERMINAL_PROMPT", value: "0" },
    { name: "COREPACK_ENABLE_NETWORK", value: "0" },
    { name: "RUSTUP_AUTO_INSTALL", value: "0" },
  ];
  if (manager === "npm" || manager === "pnpm") {
    // Distinct paths per config level: npm v11 rejects pointing user and global
    // config at the same null-device path. Missing files read as empty.
    const cacheBase = process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : (process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"));
    const npmConfigDirectory = join(cacheBase, "canonfig", "npm-config");
    return [
      ...shared,
      { name: "NPM_CONFIG_IGNORE_SCRIPTS", value: "true" },
      { name: "PNPM_CONFIG_IGNORE_SCRIPTS", value: "true" },
      { name: "NPM_CONFIG_USERCONFIG", value: join(npmConfigDirectory, "user.npmrc") },
      { name: "NPM_CONFIG_GLOBALCONFIG", value: join(npmConfigDirectory, "global.npmrc") },
      { name: "NPM_CONFIG_LOCATION", value: "global" },
    ];
  }
  if (manager === "bun") {
    return [
      ...shared,
      { name: "BUN_CONFIG_FILE", value: emptyConfiguration },
    ];
  }
  if (manager === "uv") {
    return [
      ...shared,
      { name: "UV_CONFIG_FILE", value: emptyConfiguration },
      { name: "PIP_CONFIG_FILE", value: emptyConfiguration },
      { name: "UV_NO_BUILD", value: "1" },
      { name: "UV_PYTHON_DOWNLOADS", value: "never" },
    ];
  }
  if (manager === "pip") {
    return [
      ...shared,
      { name: "PIP_CONFIG_FILE", value: emptyConfiguration },
      { name: "PIP_ONLY_BINARY", value: ":all:" },
    ];
  }
  if (manager === "yarn") {
    return [
      ...shared,
      { name: "YARN_RC_FILENAME", value: emptyConfiguration },
      { name: "YARN_ENABLE_SCRIPTS", value: "false" },
    ];
  }
  if (manager === "brew") {
    return [
      ...shared,
      { name: "HOMEBREW_NO_AUTO_UPDATE", value: "1" },
    ];
  }
  return [];
};

/**
 * Strips ambient package-manager/proxy overrides and injects non-interactive,
 * script-safe defaults when running a package manager under agent control.
 */
export const sanitizedPackageManagerEnvironment = (
  executable: string,
  environment: ReadonlyArray<{ readonly name: string; readonly value: string }> = [],
): ReadonlyArray<{ readonly name: string; readonly value: string }> => {
  if (!isPackageManager(packageManagerName(executable))) return environment;
  return [
    ...environment.filter((entry) => !protectedPackageEnvironment(entry.name)),
    ...safePackageManagerEnvironment(executable),
  ];
};

export const controlledEnvironment = (
  entries: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  unset: ReadonlyArray<string> = [],
): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  const blocked = new Set(unset.map((name) => name.toLowerCase()));
  for (const name of Object.keys(environment)) {
    if (blocked.has(name.toLowerCase())) delete environment[name];
  }
  for (const entry of entries) {
    if (entry.name.includes("=") || entry.name.length === 0) continue;
    if (process.platform === "win32") {
      const existing = Object.keys(environment).find(
        (name) => name.toLowerCase() === entry.name.toLowerCase(),
      );
      if (existing !== undefined) delete environment[existing];
    }
    environment[entry.name] = entry.value;
  }
  return environment;
};

const cancelled = (input: ControlledProcessInput): AgentExecutionCancelledError =>
  new AgentExecutionCancelledError({ executable: input.executable });

type ProcessLifecycle =
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Running" }
  | { readonly _tag: "Stopping"; readonly cause: AgentResolutionError; readonly termination: Promise<void> }
  | { readonly _tag: "Closing"; readonly result: CapturedProcess | AgentResolutionError }
  | { readonly _tag: "Settled" };

type ProcessEvent =
  | { readonly _tag: "Start" }
  | { readonly _tag: "Stop"; readonly cause: AgentResolutionError }
  | { readonly _tag: "Close"; readonly result: CapturedProcess | AgentResolutionError }
  | { readonly _tag: "Settle" };

export const executeControlledProcess = (
  input: ControlledProcessInput,
): Effect.Effect<CapturedProcess, AgentResolutionError> => {
  const inputBytes = input.standardInput?.byteLength ?? 0;
  if (inputBytes > input.maximumInputBytes) {
    return Effect.fail(new AgentInputLimitError({
      actualBytes: inputBytes,
      maximumBytes: input.maximumInputBytes,
    }));
  }
  if (input.signal?.aborted === true) return Effect.fail(cancelled(input));

  return Effect.tryPromise({
    try: async (effectSignal) => {
      if (effectSignal.aborted || input.signal?.aborted) throw cancelled(input);
      return new Promise<CapturedProcess>((resolve, reject) => {
        const output: Array<Buffer> = [];
        const errors: Array<Buffer> = [];
        let capturedBytes = 0;
        let lifecycle: ProcessLifecycle = { _tag: "Starting" };
        let inputError: NodeJS.ErrnoException | undefined;
        const child = spawn(input.executable, [...input.arguments], {
          cwd: input.workingDirectory,
          detached: process.platform !== "win32",
          env: (() => {
            const packageManager = isPackageManager(packageManagerName(input.executable));
            const inherited = input.environment ?? [];
            const protectedInput = packageManager
              ? inherited
                .filter((entry) => protectedPackageEnvironment(entry.name))
                .map((entry) => entry.name)
              : [];
            const environment = sanitizedPackageManagerEnvironment(
              input.executable,
              inherited,
            );
            return controlledEnvironment(
              environment,
              [
                ...(input.environmentUnset ?? []),
                ...protectedInput,
                ...(input.environmentUnsetPrefixes ?? []).flatMap((prefix) =>
                  Object.keys(process.env).filter((name) =>
                    name.toLowerCase().startsWith(prefix.toLowerCase())
                  )
                ),
                ...(packageManager
                  ? Object.keys(process.env).filter(protectedPackageEnvironment)
                  : []),
              ],
            );
          })(),
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        // First stop cause wins. Later timeout/abort observations cannot replace
        // the reason that actually initiated process-tree termination.
        const transition = (event: ProcessEvent): ProcessLifecycle => {
          switch (event._tag) {
            case "Start":
              if (lifecycle._tag !== "Starting") {
                throw new AgentProcessError({
                  executable: input.executable,
                  message: `invalid process start from ${lifecycle._tag}`,
                });
              }
              lifecycle = { _tag: "Running" };
              return lifecycle;
            case "Stop":
              if (lifecycle._tag === "Starting") {
                throw new AgentProcessError({
                  executable: input.executable,
                  message: "cannot stop a process before start",
                });
              }
              if (lifecycle._tag === "Running") {
                lifecycle = {
                  _tag: "Stopping",
                  cause: event.cause,
                  termination: terminateProcessTree(child),
                };
              }
              return lifecycle;
            case "Close": {
              if (lifecycle._tag !== "Running" && lifecycle._tag !== "Stopping") {
                throw new AgentProcessError({
                  executable: input.executable,
                  message: `invalid process close from ${lifecycle._tag}`,
                });
              }
              const stopping = lifecycle._tag === "Stopping" ? lifecycle : undefined;
              lifecycle = { _tag: "Closing", result: stopping?.cause ?? event.result };
              if (stopping === undefined) complete();
              else void stopping.termination.then(complete);
              return lifecycle;
            }
            case "Settle":
              if (lifecycle._tag !== "Closing") {
                throw new AgentProcessError({
                  executable: input.executable,
                  message: `invalid process settlement from ${lifecycle._tag}`,
                });
              }
              lifecycle = { _tag: "Settled" };
              return lifecycle;
          }
        };
        const capture = (target: Array<Buffer>) => (chunk: Buffer): void => {
          capturedBytes += chunk.byteLength;
          if (capturedBytes > input.maximumOutputBytes) {
            transition({
              _tag: "Stop",
              cause: new AgentOutputLimitError({
                executable: input.executable,
                maximumBytes: input.maximumOutputBytes,
              }),
            });
            return;
          }
          target.push(chunk);
        };
        child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
          inputError = cause;
          if (cause.code !== "EPIPE" && cause.code !== "ERR_STREAM_DESTROYED") {
            transition({
              _tag: "Stop",
              cause: new AgentProcessError({
                executable: input.executable,
                message: `standard input write failed: ${redactText(String(cause), input.secrets)}`,
              }),
            });
          }
        });
        child.stdout.on("data", capture(output));
        child.stderr.on("data", capture(errors));
        child.once("error", (cause) => {
          transition({
            _tag: "Stop",
            cause: new AgentProcessError({
              executable: input.executable,
              message: redactText(String(cause), input.secrets),
            }),
          });
        });
        const timer = setTimeout(() => {
          transition({
            _tag: "Stop",
            cause: new AgentExecutionTimeoutError({
              executable: input.executable,
              timeoutMilliseconds: input.timeoutMilliseconds,
            }),
          });
        }, input.timeoutMilliseconds);
        const abort = (): void => {
          transition({ _tag: "Stop", cause: cancelled(input) });
        };
        effectSignal.addEventListener("abort", abort, { once: true });
        input.signal?.addEventListener("abort", abort, { once: true });
        const complete = (): void => {
          clearTimeout(timer);
          effectSignal.removeEventListener("abort", abort);
          input.signal?.removeEventListener("abort", abort);
          if (lifecycle._tag !== "Closing") {
            throw new AgentProcessError({
              executable: input.executable,
              message: `cannot complete a process from ${lifecycle._tag}`,
            });
          }
          const result = lifecycle.result;
          transition({ _tag: "Settle" });
          if ("_tag" in result) reject(result);
          else resolve(result);
        };
        child.once("close", (exitCode, signal) => {
          const result = inputError !== undefined && (exitCode === 0 || inputError.code !== "EPIPE"
            && inputError.code !== "ERR_STREAM_DESTROYED")
            ? new AgentProcessError({
              executable: input.executable,
              message: `standard input write failed: ${redactText(String(inputError), input.secrets)}`,
            })
            : {
              executable: input.executable,
              arguments: input.arguments,
              exitCode,
              signal,
              outputBytes: capturedBytes,
              stdout: redactText(decoder.decode(Buffer.concat(output)), input.secrets),
              stderr: redactText(decoder.decode(Buffer.concat(errors)), input.secrets),
            };
          transition({ _tag: "Close", result });
        });
        transition({ _tag: "Start" });
        if (effectSignal.aborted || input.signal?.aborted) abort();
        if (input.standardInput === undefined) child.stdin.end();
        else child.stdin.end(input.standardInput);
      });
    },
    catch: (cause) => cause instanceof AgentInputLimitError
      || cause instanceof AgentExecutionCancelledError
      || cause instanceof AgentExecutionTimeoutError
      || cause instanceof AgentOutputLimitError
      || cause instanceof AgentProcessError
      ? cause
      : new AgentProcessError({
        executable: input.executable,
        message: redactText(String(cause), input.secrets),
      }),
  });
};
