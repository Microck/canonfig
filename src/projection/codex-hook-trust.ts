import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";

import { Effect, Option, Predicate, Schema } from "effect";

import { surfaceResourceId } from "../domain/brand.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { MachinePlatform } from "../machine/machine-state.types.ts";
import { windowsNpmShimCommand } from "../machine/npm-command.ts";
import { terminateProcessTree } from "../machine/process-tree.ts";
import { packageVersion } from "../runtime/build-identity.ts";
import { runCancellablePromise } from "../runtime/cancellable-promise.ts";
import type { DesiredResourceEntry, SynchronizationArtifact } from "../synchronization/synchronization.types.ts";
import { findDetectableExecutable } from "./detect.ts";
import type { HarnessPlan } from "./plan.ts";

/**
 * Codex runs a hook from `hooks.json` only after the user trusts its current
 * hash in the `/hooks` screen, and the hash covers the command. Canonfig's hook
 * commands name a content-hashed runner, so every hook change would leave all
 * Canonfig hooks untrusted, and silently not running, until someone opened
 * Codex. After a run, Canonfig asks Codex itself to trust exactly the hooks it
 * projected, over the `codex app-server` JSON-RPC protocol, the way the `/hooks`
 * screen does (openai/codex `codex-rs/tui/src/hooks_rpc.rs`). Codex computes
 * the hash, so Canonfig never depends on how a given Codex version derives it.
 *
 * Protocol (newline-delimited JSON over stdio, field names from
 * `codex-rs/app-server-protocol/src/protocol/v2/{plugin,config}.rs`):
 * `initialize` then the `initialized` notification, `hooks/list` with
 * `{ cwds: [home] }`, then `config/batchWrite` upserting
 * `hooks.state.<key>.trusted_hash = <currentHash>` in the user's config.toml.
 * Canonfig owns only `mcp_servers` in that file, so the `hooks.state` table
 * Codex writes is never Canonfig drift.
 */

/** How long Codex has to answer each request; the three requests bound a run to about 15 s. */
export const CODEX_REQUEST_TIMEOUT_MILLISECONDS = 5_000;

const MAX_STDOUT_BYTES = 4 * 1024 * 1024;

/** The parts of a JSON-RPC message the client reads; other fields are ignored. */
const RpcMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String, Schema.Null])),
  // Present on notifications and requests Codex sends; a reply has none.
  method: Schema.optionalKey(Schema.String),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String) })),
});
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(RpcMessage));

/** `HooksListResponse`: `HookMetadata` flattens the handler, so only command hooks carry `command`. */
const HooksList = Schema.Struct({
  data: Schema.Array(Schema.Struct({
    hooks: Schema.Array(Schema.Struct({
      key: Schema.String,
      command: Schema.optionalKey(Schema.String),
      sourcePath: Schema.String,
      currentHash: Schema.String,
      trustStatus: Schema.String,
    })),
    // `HookErrorInfo`: a source Codex could not load, which then lists no hooks.
    errors: Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
  })),
});
const decodeHooksList = Schema.decodeUnknownOption(HooksList);

/** The `hooks.json` Canonfig projects (`claudeStyleHooks`). */
const ProjectedHooks = Schema.Struct({
  hooks: Schema.Record(Schema.String, Schema.Array(Schema.Struct({
    hooks: Schema.Array(Schema.Struct({ command: Schema.String })),
  }))),
});
const decodeProjectedHooks = Schema.decodeUnknownOption(Schema.fromJsonString(ProjectedHooks));

export interface CodexHookTrustRequest {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly home: string;
  /** The Codex root Canonfig projected into; Codex gets it as `CODEX_HOME`. */
  readonly root: string;
  /** Spellings of the projected `hooks.json` a `sourcePath` may use. */
  readonly sourcePaths: ReadonlyArray<string>;
  readonly platform: MachinePlatform;
  /** The exact commands Canonfig projected into that file. */
  readonly commands: ReadonlySet<string>;
  /** Aborted when the run is interrupted: Codex is stopped and awaited before the promise settles. */
  readonly signal?: AbortSignal;
}

/**
 * Asks a running `codex app-server` to trust the projected hooks that need it.
 * Resolves with the number trusted; rejects with a short reason. The child and
 * its process group are always stopped.
 */
export const trustCodexHooks = (request: CodexHookTrustRequest): Promise<number> =>
  new Promise((resolve, reject) => {
    // Codex must read the home and root Canonfig projected into, whatever this
    // process inherited; they are the same values outside tests.
    const env = { ...process.env, [request.platform === "windows" ? "USERPROFILE" : "HOME"]: request.home, CODEX_HOME: request.root };
    const child = spawn(request.command, [...request.args], {
      cwd: request.home, env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true,
    });
    const pending = new Map<number, { readonly method: string; readonly settle: (result: Schema.Json) => void }>();
    let nextId = 0;
    let stdout = "";
    let stdoutBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Settles only once the child has exited, so a Codex stopped mid-write
    // cannot touch config.toml after the run lock is released.
    const finish = (failure: string | undefined, trusted = 0) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const done = () => failure === undefined ? resolve(trusted) : reject(new Error(failure));
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return done();
      child.once("exit", done);
      terminateProcessTree(child);
    };
    const call = (method: string, params: Schema.Json) =>
      new Promise<Schema.Json>((answer) => {
        const id = ++nextId;
        pending.set(id, { method, settle: answer });
        clearTimeout(timer);
        timer = setTimeout(() => finish(`Codex did not answer ${method} within ${CODEX_REQUEST_TIMEOUT_MILLISECONDS / 1000} s`), CODEX_REQUEST_TIMEOUT_MILLISECONDS);
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    const stage = () => [...pending.values()][0]?.method ?? "the handshake";
    if (request.signal?.aborted === true) finish("the synchronization was interrupted");
    request.signal?.addEventListener("abort", () => finish("the synchronization was interrupted"), { once: true });
    child.once("error", (error) => {
      finish(`could not start ${request.command} (${"code" in error ? String(error.code) : error.message})`);
    });
    child.once("close", (code, signal) => {
      finish(`Codex exited ${signal === null ? `with code ${code}` : `on ${signal}`} before answering ${stage()}`);
    });
    child.stdin.on("error", () => { /* The close handler reports the exit. */ });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > MAX_STDOUT_BYTES) return finish(`Codex wrote over ${MAX_STDOUT_BYTES} bytes before answering ${stage()}`);
      stdout += chunk;
      for (let newline = stdout.indexOf("\n"); newline >= 0; newline = stdout.indexOf("\n")) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        const message = Option.getOrUndefined(decodeMessage(line));
        if (message === undefined || message.method !== undefined || !Predicate.isNumber(message.id)) continue;
        const waiting = pending.get(message.id);
        if (waiting === undefined) continue;
        pending.delete(message.id);
        if (message.error !== undefined || message.result === undefined) {
          // An old Codex lists every method it knows in this message, so only its start is kept.
          const detail = (message.error?.message ?? "no result").slice(0, 160);
          return finish(`${waiting.method} failed: ${detail}`);
        }
        waiting.settle(message.result);
      }
    });

    void (async () => {
      await call("initialize", { clientInfo: { name: "canonfig", version: packageVersion } });
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
      const listed = Option.getOrUndefined(decodeHooksList(await call("hooks/list", { cwds: [request.home] })));
      if (listed === undefined) return finish("hooks/list returned an unexpected reply");
      const sameFile = (path: string) => request.sourcePaths.some((candidate) =>
        request.platform === "windows" ? candidate.toLowerCase() === path.toLowerCase() : candidate === path
      );
      // A projected hooks.json Codex cannot load, or does not list at all, means
      // its hooks will not run; say so rather than report nothing to trust.
      const loadError = listed.data.flatMap((entry) => entry.errors).find((error) => sameFile(error.path));
      if (loadError !== undefined) return finish(`Codex could not load ${loadError.path}: ${loadError.message.slice(0, 160)}`);
      const hooks = listed.data.flatMap((entry) => entry.hooks);
      if (!hooks.some((hook) => sameFile(hook.sourcePath))) return finish("Codex listed none of the hooks in the projected hooks.json");
      // Only Canonfig's own runner commands in the file it projected, never a
      // hook another tool, a plugin, a project or the user added.
      const updates = hooks.filter((hook) =>
        (hook.trustStatus === "untrusted" || hook.trustStatus === "modified")
        && hook.command !== undefined && request.commands.has(hook.command) && sameFile(hook.sourcePath)
      );
      if (updates.length === 0) return finish(undefined);
      await call("config/batchWrite", {
        edits: [{
          keyPath: "hooks.state",
          value: Object.fromEntries(updates.map((hook) => [hook.key, { trusted_hash: hook.currentHash }])),
          mergeStrategy: "upsert",
        }],
        reloadUserConfig: true,
      });
      finish(undefined, updates.length);
    })().catch((error: Error) => finish(error.message));
  });

/** The commands in a projected `hooks.json`. */
const projectedCommands = (content: Uint8Array): ReadonlySet<string> =>
  new Set(Option.match(decodeProjectedHooks(new TextDecoder().decode(content)), {
    onNone: () => [],
    onSome: (file) => Object.values(file.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks.map((hook) => hook.command))),
  }));

export interface CodexHookTrustInput {
  readonly harnesses: ReadonlyArray<HarnessPlan>;
  readonly desired: ReadonlyArray<DesiredResourceEntry>;
  readonly artifacts: ReadonlyArray<SynchronizationArtifact>;
  readonly home: string;
}

/**
 * After a run that projects Codex hooks, trust them in Codex. Returns warnings:
 * a failure never fails the run, it tells the user to trust the hooks by hand.
 */
export const trustProjectedCodexHooks = (input: CodexHookTrustInput) =>
  Effect.gen(function*() {
    const layout = input.harnesses.find((entry) => entry.harness === "codex")?.layout;
    const surface = layout?.surfaces.find((entry) => entry.id === "hooks");
    const resource = surfaceResourceId("codex", "hooks");
    const desired = input.desired.find((entry) => entry.resource === resource)?.desired;
    if (layout === undefined || surface === undefined || desired?.kind !== "file") return [];
    const content = input.artifacts.find((artifact) => artifact.digest === desired.digest)?.content;
    const commands = content === undefined ? new Set<string>() : projectedCommands(content);
    if (commands.size === 0) return [];
    const machine = yield* MachineState;
    const platform = (yield* machine.userDirectories()).home.platform;
    const executable = yield* findDetectableExecutable("codex", platform);
    if (executable === undefined) return yield* Effect.fail("the codex executable was not found");
    // Node cannot start an npm `.cmd` shim without a shell; run its script with Node instead.
    const invocation = platform === "windows" && /\.cmd$/iu.test(executable)
      ? windowsNpmShimCommand({ command: executable, args: ["app-server"] })
      : { command: executable, args: ["app-server"] };
    if (invocation === undefined) return yield* Effect.fail(`${executable} is not an npm launcher Canonfig can start without a shell`);
    // Codex names the file by its own resolved path (it canonicalizes CODEX_HOME).
    const resolved = yield* Effect.promise(() => realpath(surface.target).catch(() => surface.target));
    // An interrupted run (SIGINT, SIGTERM) waits here until Codex has exited, so
    // it cannot write config.toml after the run lock is released.
    let failure: string | undefined;
    yield* runCancellablePromise((signal) => trustCodexHooks({
      ...invocation, home: input.home, root: layout.root, sourcePaths: [surface.target, resolved], platform, commands, signal,
    }).then(() => undefined, (error: Error) => { failure = error.message; }));
    if (failure !== undefined) return yield* Effect.fail(failure);
    return [];
  }).pipe(Effect.catch((reason) => Effect.succeed([
    `Canonfig could not ask Codex to trust its hooks (${Predicate.isString(reason) ? reason : reason.message}), so Codex will not run them until you open Codex, run /hooks, and trust each Canonfig hook.`,
  ])));
