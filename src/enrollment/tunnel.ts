import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Option, Schema } from "effect";

import type { CertificateFingerprint } from "../domain/brand.ts";

import { probeSourceDescriptor } from "./follower-client.ts";
import {
  TunnelConfigurationError,
  TunnelHostKeyBypassError,
  TunnelHostKeyError,
  TunnelProcessError,
  TunnelReadinessError,
  type TunnelError,
} from "./tunnel.errors.ts";
export interface TunnelStateInput {
  readonly stateDirectory: string;
}

export interface TunnelRemoveResult {
  readonly removed: boolean;
}

export interface WithTunnelInput {
  readonly stateDirectory: string;
  readonly sourceEndpoint: string;
  readonly tlsFingerprint?: CertificateFingerprint | undefined;
  readonly sourceFingerprint?: CertificateFingerprint | undefined;
  readonly timeoutMilliseconds?: number | undefined;
}
import {
  remoteSourceEndpoint,
  sshHostKeyFingerprint,
  TunnelConfigureInputSchema,
  TunnelRecordSchema,
  tunnelMatchesEndpoint,
  type TunnelConfiguration,
  type TunnelConfigureInput,
  type TunnelIdentityEvidence,
  type TunnelLoopbackHost,
  type TunnelRecord,
  type TunnelStatusReport,
} from "./tunnel.types.ts";

const isEnoent = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

const decode = Schema.decodeUnknownSync;
const stateFileName = "tunnel.json";
const pollIntervalMilliseconds = 150;
const killGraceMilliseconds = 2_000;
const defaultTimeoutMilliseconds = 30_000;
/**
 * How long SSH may be forwarding while the Source behind it refuses before
 * readiness gives up. A Source that is starting answers well within this; one
 * that is not running never will, and waiting the full timeout only hides why.
 */
const sourceSilenceMilliseconds = 5_000;
const hostKeyFailurePattern =
  /host key verification failed|remote host identification has changed|offending (?:ecdsa|ed25519|rsa) key/iu;

const bypassOptionPatterns: ReadonlyArray<{ readonly pattern: RegExp; readonly flag: string }> = [
  {
    pattern: /^StrictHostKeyChecking(?:\s*=\s*|\s+)(?:["'])?(?:no|off|false|accept-new)(?:["'])?$/iu,
    flag: "StrictHostKeyChecking",
  },
  {
    pattern: /^(?:UserKnownHostsFile|GlobalKnownHostsFile)(?:\s*=\s*|\s+)(?:["'])?(?:\/dev\/null|none)(?:["'])?$/iu,
    flag: "UserKnownHostsFile",
  },
  {
    pattern: /^NoHostAuthenticationForLocalhost(?:\s*=\s*|\s+)(?:["'])?(?:yes|true|on)(?:["'])?$/iu,
    flag: "NoHostAuthenticationForLocalhost",
  },
  {
    pattern: /^CheckHostIP(?:\s*=\s*|\s+)(?:["'])?(?:no|off|false)(?:["'])?$/iu,
    flag: "CheckHostIP",
  },
  {
    pattern: /^(?:LocalForward|RemoteForward|DynamicForward)(?:\s*=\s*|\s+)/iu,
    flag: "extra forwarding (Forward directive)",
  },
  {
    pattern: /^ForkAfterAuthentication(?:\s*=\s*|\s+)(?:["'])?(?:yes|true|on)(?:["'])?$/iu,
    flag: "fork to background (ForkAfterAuthentication)",
  },
  {
    pattern: /^LocalCommand(?:\s*=\s*|\s+)/iu,
    flag: "command execution option",
  },
  {
    pattern: /^ProxyCommand(?:\s*=\s*|\s+)(?!(?:["'])?none(?:["'])?$)/iu,
    flag: "command execution option",
  },
  {
    pattern: /^PermitLocalCommand(?:\s*=\s*|\s+)(?!(?:["'])?no(?:["'])?$)/iu,
    flag: "command execution option",
  },
];

// Single-character OpenSSH options that consume the rest of the token (or the next token) as their operand.
const sshOptionsWithOperand = new Set(["B", "b", "c", "D", "E", "e", "F", "I", "i", "J", "L", "l", "m", "O", "o", "P", "p", "Q", "R", "S", "W", "w"]);

const forbiddenOptionFlag = (optionText: string): string | undefined => {
  const normalized = optionText.trim().replace(/\s+#.*$/u, "");
  for (const { pattern, flag } of bypassOptionPatterns) {
    if (pattern.test(normalized)) return flag;
  }
  return undefined;
};

const rejectBypassArguments = (
  extra: ReadonlyArray<string>,
): Effect.Effect<void, TunnelHostKeyBypassError> =>
  Effect.gen(function*() {
    const fail = (flag: string) =>
      new TunnelHostKeyBypassError({
        flag,
        message: `SSH argument ${flag} bypasses host-key verification or the approved forwarding and is rejected`,
      });

    for (let index = 0; index < extra.length; index += 1) {
      const token = extra[index]!;
      if (token === "--") break;
      if (!token.startsWith("-") || token === "-") continue;
      if (token.startsWith("--")) {
        const flag = forbiddenOptionFlag(token.slice(2));
        if (flag !== undefined) return yield* fail(flag);
        continue;
      }

      // Walk bundled short flags until an option that takes an operand is reached.
      for (let pos = 1; pos < token.length; pos += 1) {
        const ch = token[pos]!;
        if (ch === "f") return yield* fail("fork to background (-f)");
        if (ch === "F") return yield* fail("custom config file (-F)");
        if (ch === "L" || ch === "R" || ch === "D" || ch === "W") {
          return yield* fail("extra forwarding (-L/-R/-D/-W)");
        }
        if (ch === "o") {
          const attached = token.slice(pos + 1);
          const optionValue = attached.length > 0 ? attached : (extra[index + 1] ?? "");
          if (attached.length === 0) index += 1;
          const flag = forbiddenOptionFlag(optionValue);
          if (flag !== undefined) return yield* fail(flag);
          break;
        }
        if (sshOptionsWithOperand.has(ch)) {
          if (pos + 1 >= token.length) index += 1;
          break;
        }
      }
    }
  });

const knownHostsEntry = (host: string, port: number, key: string): string => {
  const trimmed = key.trim().replace(/\s+$/u, "");
  return port === 22 ? `${host} ${trimmed}\n` : `[${host}]:${port} ${trimmed}\n`;
};

const bracketHost = (host: TunnelLoopbackHost): string =>
  host === "::1" ? "[::1]" : host;

const buildSshArguments = (
  config: TunnelConfiguration,
  localHost: TunnelLoopbackHost,
  localPort: number,
  knownHostsPath: string,
  extra: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  "-N",
  "-T",
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  `UserKnownHostsFile=${knownHostsPath}`,
  "-o",
  "ExitOnForwardFailure=yes",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
  "-o",
  "ConnectTimeout=10",
  "-L",
  `${bracketHost(localHost)}:${localPort}:${bracketHost(config.remoteHost)}:${config.remotePort}`,
  "-p",
  String(config.sshPort),
  ...extra,
  `${config.sshUser}@${config.sshHost}`,
];

const allocateEphemeralLoopback = (): Effect.Effect<
  { readonly localHost: TunnelLoopbackHost; readonly localPort: number },
  TunnelProcessError
> =>
  allocateLocalPort("127.0.0.1").pipe(
    Effect.map((localPort) => ({ localHost: "127.0.0.1" as const, localPort })),
    Effect.catch(() =>
      allocateLocalPort("::1").pipe(
        Effect.map((localPort) => ({ localHost: "::1" as const, localPort })),
      )
    ),
  );

const stateFilePath = (directory: string): string => join(directory, stateFileName);

const readTunnelConfig = (
  directory: string,
): Effect.Effect<TunnelConfiguration | undefined, TunnelConfigurationError> =>
  Effect.tryPromise({
    try: async () => {
      let text: string;
      try {
        text = await readFile(stateFilePath(directory), "utf8");
      } catch (error) {
        if (isEnoent(error)) return undefined;
        throw error;
      }
      const parsed = JSON.parse(text);
      const record = decode(TunnelRecordSchema)(parsed);
      return record.config;
    },
    catch: () =>
      new TunnelConfigurationError({
        operation: "read tunnel configuration",
        message: `the saved SSH tunnel configuration at ${stateFilePath(directory)} is invalid or from an earlier format; run \`canonfig tunnel remove\` and reconfigure with \`canonfig tunnel configure\``,
      }),
  });

const writeTunnelConfig = (
  directory: string,
  config: TunnelConfiguration,
): Effect.Effect<void, TunnelConfigurationError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const record: TunnelRecord = { version: 3, config };
      const temporary = join(directory, `.tunnel-${randomUUID()}.json.part`);
      try {
        const handle = await open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(`${JSON.stringify(record, undefined, 2)}\n`);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, stateFilePath(directory));
        if (process.platform !== "win32") {
          const parent = await open(directory, "r");
          try {
            await parent.sync();
          } finally {
            await parent.close();
          }
        }
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
    },
    catch: () =>
      new TunnelConfigurationError({
        operation: "save tunnel configuration",
        message: `the SSH tunnel configuration could not be written in ${directory}`,
      }),
  }).pipe(Effect.uninterruptible);

const allocateLocalPort = (
  host: TunnelLoopbackHost,
): Effect.Effect<number, TunnelProcessError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<number>((resolvePort, rejectPort) => {
        const server = createNetServer();
        server.once("error", rejectPort);
        server.listen(0, host, () => {
          const decoded = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(server.address());
          const port = Option.isSome(decoded) ? decoded.value.port : 0;
          server.close((closeError) => {
            if (closeError !== undefined) rejectPort(closeError);
            else if (port <= 0) rejectPort(new Error("OS did not assign an ephemeral loopback port"));
            else resolvePort(port);
          });
        });
      }),
    catch: (cause) =>
      new TunnelProcessError({
        operation: "allocate loopback port",
        message: `could not allocate a local loopback port on ${host}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

const waitForTcpAccept = (host: TunnelLoopbackHost, port: number): Promise<boolean> =>
  new Promise((resolveAccept) => {
    const socket = netConnect({ host, port });
    const done = (ready: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolveAccept(ready);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });

const terminateChild = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
  if (process.platform === "win32" && child.pid !== undefined) {
    await new Promise<void>((resolveKill) => {
      const killer = spawn(
        `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`,
        ["/pid", String(child.pid), "/t", "/f"],
        { shell: false, stdio: "ignore", windowsHide: true },
      );
      const timer = setTimeout(() => resolveKill(), killGraceMilliseconds);
      killer.once("error", () => { clearTimeout(timer); child.kill(); resolveKill(); });
      killer.once("close", () => { clearTimeout(timer); resolveKill(); });
    });
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already exited */ }
    }
  }, killGraceMilliseconds);
  await Promise.race([
    exited,
    new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, killGraceMilliseconds + 500)),
  ]);
  clearTimeout(timer);
};

interface ActiveEphemeralTunnel {
  readonly endpoint: string;
  readonly identity: TunnelIdentityEvidence;
  readonly child: ChildProcess;
  readonly tempDir: string;
}

const openEphemeralTunnel = (
  config: TunnelConfiguration,
  timeoutOverride?: number | undefined,
): Effect.Effect<ActiveEphemeralTunnel, TunnelError> =>
  Effect.gen(function*() {
    const extra = config.sshArguments ?? [];
    yield* rejectBypassArguments(extra);
    const { localHost, localPort } = yield* allocateEphemeralLoopback();
    const endpoint = remoteSourceEndpoint(localHost, localPort);
    const tempDir = yield* Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "canonfig-ssh-")),
      catch: () =>
        new TunnelConfigurationError({
          operation: "create temporary SSH directory",
          message: "could not create a private temporary directory for SSH host-key verification",
        }),
    });
    const knownHostsPath = join(tempDir, "known_hosts");
    const setupKnownHosts = Effect.tryPromise({
      try: () =>
        writeFile(
          knownHostsPath,
          knownHostsEntry(config.sshHost, config.sshPort, config.sshHostKey),
          { mode: 0o600 },
        ),
      catch: () =>
        new TunnelConfigurationError({
          operation: "write pinned known_hosts",
          message: "could not write the pinned SSH host key file",
        }),
    });
    yield* setupKnownHosts.pipe(
      Effect.onError(() => Effect.promise(() => rm(tempDir, { recursive: true, force: true }))),
    );

    const executable = config.sshExecutable ?? "ssh";
    const argv = buildSshArguments(config, localHost, localPort, knownHostsPath, extra);
    const child = spawn(executable, [...argv], {
      detached: false,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });

    const stderrChunks: Array<Buffer> = [];
    let stderrBytes = 0;
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 8 * 1024) return;
      stderrChunks.push(chunk);
      stderrBytes += chunk.byteLength;
    });
    let spawnError: Error | undefined;
    let exitedEarly: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
    child.once("error", (error) => { spawnError = error; });
    child.once("exit", (code, signal) => { exitedEarly = { code, signal }; });

    const stderrTail = (): string | undefined => {
      const text = Buffer.concat(stderrChunks).toString("utf8");
      const lines = text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
      return lines.slice(-3).join(" ").slice(0, 500) || undefined;
    };

    const cleanup = () =>
      Effect.promise(async () => {
        await terminateChild(child);
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      });

    const timeout = timeoutOverride ?? config.timeoutMilliseconds ?? defaultTimeoutMilliseconds;
    const deadline = Date.now() + timeout;
    let firstForwardingAt: number | undefined;
    let lastProbeError: string | undefined;

    return yield* Effect.gen(function*() {
      while (Date.now() < deadline) {
        if (spawnError !== undefined) {
          return yield* new TunnelProcessError({
            operation: "spawn ssh",
            message: `could not start SSH executable ${executable}: ${spawnError.message}`,
          });
        }
        if (exitedEarly !== undefined) {
          const tail = stderrTail();
          if (tail !== undefined && hostKeyFailurePattern.test(tail)) {
            return yield* new TunnelHostKeyError({
              host: config.sshHost,
              message: `SSH host key verification failed for ${config.sshHost}: ${tail}`,
            });
          }
          return yield* new TunnelProcessError({
            operation: "open ephemeral SSH tunnel",
            message: `SSH exited before the tunnel became ready (code ${exitedEarly.code ?? "none"}${exitedEarly.signal ? `, signal ${exitedEarly.signal}` : ""})${tail ? `: ${tail}` : ""}`,
          });
        }

        const accepted = yield* Effect.promise(() => waitForTcpAccept(localHost, localPort));
        if (accepted) {
          firstForwardingAt ??= Date.now();
          const remaining = Math.max(500, Math.min(2_000, deadline - Date.now()));
          const probe = yield* probeSourceDescriptor({
            endpoint,
            tlsFingerprint: config.tlsFingerprint,
            timeoutMilliseconds: remaining,
          }).pipe(Effect.result);

          if (probe._tag === "Success") {
            const observedSource = probe.success.sourceFingerprint;
            const observedTls = probe.success.observedTlsFingerprint;
            const tlsMatch = probe.success.tlsMatch;
            const sourceMatch = observedSource === config.sourceFingerprint;
            if (!tlsMatch || !sourceMatch) {
              return yield* new TunnelReadinessError({
                endpoint,
                message: !tlsMatch
                  ? `the Source behind the SSH tunnel presented TLS fingerprint ${observedTls}, which does not match pinned ${config.tlsFingerprint}`
                  : `the Source behind the SSH tunnel presented signing identity ${observedSource ?? "none"}, which does not match pinned ${config.sourceFingerprint}`,
              });
            }
            const identity: TunnelIdentityEvidence = {
              sshHostKeyFingerprint: sshHostKeyFingerprint(config.sshHostKey),
              tlsPinnedFingerprint: config.tlsFingerprint,
              tlsObservedFingerprint: observedTls,
              tlsMatch: true,
              sourcePinnedFingerprint: config.sourceFingerprint,
              sourceObservedFingerprint: observedSource,
              sourceMatch: true,
            };
            return { endpoint, identity, child, tempDir };
          }

          lastProbeError = probe.failure.message;
          if (Date.now() - firstForwardingAt >= sourceSilenceMilliseconds) {
            return yield* new TunnelReadinessError({
              endpoint,
              message: `SSH connected to ${config.sshUser}@${config.sshHost}:${config.sshPort}, but the Canonfig Source behind ${remoteSourceEndpoint(config.remoteHost, config.remotePort)} did not answer (${lastProbeError}). Start the Source on the remote machine and retry.`,
            });
          }
        }
        yield* Effect.sleep(pollIntervalMilliseconds);
      }

      const tail = stderrTail();
      if (tail !== undefined && hostKeyFailurePattern.test(tail)) {
        return yield* new TunnelHostKeyError({
          host: config.sshHost,
          message: `SSH host key verification failed for ${config.sshHost}: ${tail}`,
        });
      }
      return yield* new TunnelReadinessError({
        endpoint: remoteSourceEndpoint(config.remoteHost, config.remotePort),
        message: `ephemeral SSH tunnel to ${config.sshUser}@${config.sshHost}:${config.sshPort} did not become ready within ${timeout}ms${lastProbeError ? ` (${lastProbeError})` : tail ? ` (${tail})` : ""}`,
      });
    }).pipe(Effect.onError(cleanup), Effect.onInterrupt(cleanup));
  });

const closeEphemeralTunnel = (active: ActiveEphemeralTunnel): Effect.Effect<void> =>
  Effect.promise(async () => {
    await terminateChild(active.child);
    await rm(active.tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

const statusReportOf = (
  config: TunnelConfiguration,
  identity?: TunnelIdentityEvidence,
): TunnelStatusReport => ({
  configured: true,
  mode: "on-demand",
  endpoint: remoteSourceEndpoint(config.remoteHost, config.remotePort),
  sshHost: config.sshHost,
  sshPort: config.sshPort,
  sshUser: config.sshUser,
  identity: identity ?? {
    sshHostKeyFingerprint: sshHostKeyFingerprint(config.sshHostKey),
    tlsPinnedFingerprint: config.tlsFingerprint,
    sourcePinnedFingerprint: config.sourceFingerprint,
  },
  detail: `opens on demand over SSH to ${config.sshUser}@${config.sshHost}:${config.sshPort} for ${remoteSourceEndpoint(config.remoteHost, config.remotePort)} and closes when each operation finishes`,
});

const unconfiguredStatus: TunnelStatusReport = {
  configured: false,
  mode: "direct",
  identity: undefined,
  detail: "no SSH tunnel is configured; Source requests connect directly",
};

export const configureTunnel = (rawInput: TunnelConfigureInput): Effect.Effect<TunnelStatusReport, TunnelError> =>
    Effect.gen(function*() {
      const parsed = yield* Schema.decodeUnknownEffect(TunnelConfigureInputSchema)(rawInput).pipe(
        Effect.mapError((cause) =>
          new TunnelConfigurationError({
            operation: "validate tunnel configuration",
            message: `invalid SSH tunnel configuration: ${String(cause)}`,
          })
        ),
      );
      const { stateDirectory, ...config } = parsed;
      yield* rejectBypassArguments(config.sshArguments ?? []);
      // Prove connectivity, host key, TLS pin, and Source identity right now, then tear down SSH immediately.
      const identity = yield* Effect.acquireUseRelease(
        openEphemeralTunnel(config),
        (active) => Effect.succeed(active.identity),
        closeEphemeralTunnel,
      );
      yield* writeTunnelConfig(stateDirectory, config);
      return statusReportOf(config, identity);
    });

export const tunnelStatus = ({ stateDirectory }: TunnelStateInput): Effect.Effect<TunnelStatusReport, TunnelError> =>
  readTunnelConfig(stateDirectory).pipe(
    Effect.map((config) => config === undefined ? unconfiguredStatus : statusReportOf(config)),
  );

export const removeTunnel = ({ stateDirectory }: TunnelStateInput): Effect.Effect<TunnelRemoveResult, TunnelError> =>
    Effect.tryPromise({
      try: async () => {
        try {
          await unlink(stateFilePath(stateDirectory));
          return { removed: true };
        } catch (error) {
          if (isEnoent(error)) return { removed: false };
          throw error;
        }
      },
      catch: () =>
        new TunnelConfigurationError({
          operation: "remove tunnel configuration",
          message: `could not remove the saved SSH tunnel configuration at ${stateFilePath(stateDirectory)}`,
        }),
    });

export const withTunnel = <A, E, R>(
    input: WithTunnelInput,
    use: (endpoint: string) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | TunnelError, R> =>
    Effect.gen(function*() {
      const config = yield* readTunnelConfig(input.stateDirectory);
      if (
        config === undefined
        || !tunnelMatchesEndpoint(config, input.sourceEndpoint, input.tlsFingerprint, input.sourceFingerprint)
      ) {
        return yield* use(input.sourceEndpoint);
      }
      return yield* Effect.acquireUseRelease(
        openEphemeralTunnel(config, input.timeoutMilliseconds),
        (active) => use(active.endpoint),
        closeEphemeralTunnel,
      );
    });
