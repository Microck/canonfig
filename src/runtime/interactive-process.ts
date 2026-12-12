import { spawn } from "node:child_process";
import { constants } from "node:os";

import { Cache, Effect, Predicate, Redacted } from "effect";

import type { SecretValue } from "../projection/model.ts";
import { loadNamedSecret } from "../secrets/secret-bindings.ts";

export const LAUNCH_EXIT = { configuration: 2, missingSecret: 20, storage: 21, launch: 22 } as const;

export class ProcessLaunchError extends Error {
  constructor(message: string, readonly exitCode: number) {
    super(message);
    this.name = "ProcessLaunchError";
  }
}

export const resolveLaunchValue = (
  value: SecretValue,
  environment: NodeJS.ProcessEnv,
  retry: string,
  load = loadNamedSecret,
) =>
  Effect.gen(function*() {
    if (Predicate.isString(value)) return value;
    if ("fromEnv" in value) {
      const resolved = environment[value.fromEnv] ?? value.default;
      if (resolved === undefined) return yield* Effect.fail(new ProcessLaunchError(
        `Environment variable ${value.fromEnv} is missing. Set it and ${retry}.`,
        LAUNCH_EXIT.configuration,
      ));
      return resolved;
    }
    const storageFailure = () => new ProcessLaunchError(
      `Secret ${value.fromSecret} could not be read from the private credential directory. Check permissions on the credential directory or retry canonfig secrets sync.`,
      LAUNCH_EXIT.storage,
    );
    const loaded = yield* load(value.fromSecret).pipe(Effect.mapError(storageFailure));
    if (loaded === undefined) return yield* Effect.fail(new ProcessLaunchError(
      `Secret ${value.fromSecret} is missing. Run canonfig secrets sync on an enrolled follower in canonfig:secrets, or canonfig secrets set ${value.fromSecret}, then ${retry}.`,
      LAUNCH_EXIT.missingSecret,
    ));
    return Redacted.value(loaded);
  });

export const resolveLaunchFields = (fields: Readonly<Record<string, SecretValue>>, environment: NodeJS.ProcessEnv, retry: string) =>
  Effect.gen(function*() {
    const entries = Object.entries(fields);
    if (entries.length === 0) return [];
    // Share repeated references within one launch. The next launch sees any rotation.
    const secrets = yield* Cache.make({ lookup: loadNamedSecret, capacity: entries.length });
    const resolved = yield* Effect.forEach(entries, ([name, value]) =>
      resolveLaunchValue(value, environment, retry, (key) => Cache.get(secrets, key)).pipe(
        Effect.map((text) => [name, text] as const),
        Effect.result,
      ), { concurrency: 2 });
    // Report the first authored failure even when a later read finishes first.
    return yield* Effect.forEach(resolved, Effect.fromResult);
  });

export const withProcessEnvironment = (
  environment: NodeJS.ProcessEnv,
  fields: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const env = { ...environment };
  for (const [name, value] of fields) {
    if (platform === "win32") {
      const folded = name.toUpperCase();
      for (const key of Object.keys(env)) if (key.toUpperCase() === folded) delete env[key];
    }
    Object.defineProperty(env, name, { value, enumerable: true, configurable: true, writable: true });
  }
  return env;
};

export interface InteractiveInvocation {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string | undefined;
}

/** Inherit the terminal or protocol descriptors without capturing the child output. */
export const launchInteractiveProcess = (
  invocation: InteractiveInvocation,
  { platform, onSpawn, failure }: {
    readonly platform: NodeJS.Platform;
    readonly onSpawn?: (() => void) | undefined;
    readonly failure: (reason: "batch" | "spawn") => Error;
  },
): Promise<number> => new Promise((resolve, reject) => {
  // CRT argument quoting does not protect cmd.exe expansion (%VAR%, !VAR!)
  // or batch-file reparsing. Keep arbitrary child arguments out of a shell.
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(invocation.command)) {
    reject(failure("batch"));
    return;
  }
  const child = spawn(invocation.command, invocation.args, {
    env: invocation.env, cwd: invocation.cwd, stdio: "inherit", windowsHide: true,
  });
  // After spawn, only the already-loaded signal and exit handlers run.
  if (onSpawn !== undefined) child.once("spawn", onSpawn);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const handlers = signals.map((signal) => {
    const handler = () => { child.kill(signal); };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  const cleanup = () => {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
  child.once("error", () => {
    cleanup();
    reject(failure("spawn"));
  });
  child.once("exit", (code, signal) => {
    cleanup();
    resolve(code ?? (signal === null ? LAUNCH_EXIT.launch : 128 + constants.signals[signal]));
  });
});

export const runPreparedLaunch = async (
  prepare: () => Effect.Effect<InteractiveInvocation, ProcessLaunchError>,
  launch: (invocation: InteractiveInvocation) => Promise<number>,
  unexpectedFailure: string,
): Promise<number> => {
  try {
    // Match errors into plain values so Effect never formats a cause that
    // could contain private process input into stderr or command logs.
    const prepared = await Effect.runPromise(prepare().pipe(
      Effect.match({ onFailure: (error) => error, onSuccess: (invocation) => invocation }),
    ));
    if (prepared instanceof ProcessLaunchError) throw prepared;
    return await launch(prepared);
  } catch (error) {
    const safe = error instanceof ProcessLaunchError ? error : new ProcessLaunchError(unexpectedFailure, LAUNCH_EXIT.launch);
    process.stderr.write(`${safe.message}\n`);
    return safe.exitCode;
  }
};
