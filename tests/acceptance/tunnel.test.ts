import { createHash, X509Certificate } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";
import { generate } from "selfsigned";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fakeSsh } from "../fixtures/tunnel-forwarder.ts";
import {
  CertificateFingerprint,
  GroupName,
  InvitationCode,
  Timestamp,
} from "../../src/domain/brand.ts";
import {
  consumeInvitationEnvelope,
  deliverInvitationEnvelope,
  readInvitationEnvelope,
} from "../../src/enrollment/invitation-envelope.ts";
import { invitationEnvelopeEof } from "../../src/enrollment/invitation-envelope-format.ts";
import { TunnelLive } from "../../src/enrollment/tunnel.layer.ts";
import { Tunnel } from "../../src/enrollment/tunnel.service.ts";
import type { EnrollmentInvitationGrant } from "../../src/enrollment/enrollment.types.ts";
import {
  TunnelRecordSchema,
  sshHostKeyFingerprint,
  type TunnelConfigureInput,
} from "../../src/enrollment/tunnel.types.ts";

const decode = Schema.decodeUnknownSync;
const decodeTunnelRecord = decode(Schema.fromJsonString(TunnelRecordSchema));
const roots: Array<string> = [];
const cleanups: Array<() => Promise<void> | void> = [];
const fingerprint = decode(CertificateFingerprint)("a".repeat(64));
const sourceFingerprint = decode(CertificateFingerprint)("b".repeat(64));
const hostKey = `ssh-ed25519 ${Buffer.alloc(32, 1).toString("base64")}`;

const grant: EnrollmentInvitationGrant = {
  code: decode(InvitationCode)("invitation-code"),
  nonce: "invitation-nonce",
  endpoint: "https://127.0.0.1:17342",
  sourceFingerprint,
  tlsFingerprint: fingerprint,
  groups: [decode(GroupName)("developers")],
  expiresAt: decode(Timestamp)("2026-09-12T15:00:00.000Z"),
};

const temporaryRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "canonfig-tunnel-"));
  roots.push(root);
  return root;
};

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

/** A loopback Source that answers the unauthenticated descriptor probe. */
const fakeSource = async (gate: Promise<void> = Promise.resolve()): Promise<{
  readonly port: number;
  readonly tlsFingerprint: typeof CertificateFingerprint.Type;
}> => {
  const certificate = await generate([{ name: "commonName", value: "loopback-test" }], {
    keyType: "ec",
    curve: "P-256",
    extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] }],
  });
  const tlsFingerprint = decode(CertificateFingerprint)(
    createHash("sha256").update(new X509Certificate(certificate.cert).raw).digest("hex"),
  );
  const server: Server = createHttpsServer(
    { key: certificate.private, cert: certificate.cert },
    (request, response) => {
      request.resume();
      void gate.then(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          source: { keyId: "source-key", publicKeyFingerprint: sourceFingerprint },
          tlsFingerprint,
        }));
      });
    },
  );
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise<void>((resolveClose) => {
    server.closeAllConnections();
    server.close(() => resolveClose());
  }));
  const address = server.address();
  return {
    port: address !== null && !Schema.is(Schema.String)(address) ? address.port : 0,
    tlsFingerprint,
  };
};

describe("on-demand ephemeral SSH tunnel", () => {
  it("delivers one bounded private envelope with explicit EOF and consumes it", async () => {
    const root = await temporaryRoot();
    const path = join(root, "invite.txt");
    await Effect.runPromise(deliverInvitationEnvelope({ grant, path, timeoutMilliseconds: 1_000 }));
    expect(await readFile(path, "utf8")).toMatch(
      new RegExp(`^[A-Za-z0-9_-]+\\n${invitationEnvelopeEof}\\n$`, "u"),
    );
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect(await Effect.runPromise(readInvitationEnvelope({ path }))).toEqual(grant);
    expect(await Effect.runPromise(consumeInvitationEnvelope({ path }))).toEqual(grant);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects host-key bypass flags and unsafe arguments before starting a process", async () => {
    const root = await temporaryRoot();
    const sshExecutable = join(root, "never-runs");
    await writeFile(sshExecutable, "#!/bin/sh\nexit 99\n");
    await chmod(sshExecutable, 0o700);
    const base: TunnelConfigureInput = {
      sshHost: "source.example",
      sshPort: 22,
      sshUser: "operator",
      sshHostKey: hostKey,
      remoteHost: "127.0.0.1",
      remotePort: 17342,
      tlsFingerprint: fingerprint,
      sourceFingerprint,
      stateDirectory: root,
      sshExecutable,
    };
    for (const sshArguments of [
      ["-o", "StrictHostKeyChecking=no"],
      ["-o", "UserKnownHostsFile=/dev/null"],
      ["-L", "127.0.0.1:9999:127.0.0.1:17342"],
      ["-D", "1080"],
      ["-R", "8080:127.0.0.1:80"],
      ["-F", "/tmp/ssh_config"],
    ]) {
      const error = await Effect.runPromise(
        Effect.flip(Effect.flatMap(Tunnel, (tunnel) => tunnel.configureTunnel({ ...base, sshArguments }))).pipe(
          Effect.provide(TunnelLive),
        ),
      );
      expect(error._tag).toBe("TunnelHostKeyBypassError");
    }
  });

  it("rejects malformed SSH host keys and validates fingerprints", async () => {
    const root = await temporaryRoot();
    expect(sshHostKeyFingerprint(hostKey)).toMatch(/^SHA256:/u);
    const error = await Effect.runPromise(
      Effect.flip(Effect.flatMap(Tunnel, (tunnel) => tunnel.configureTunnel({
        sshHost: "source.example",
        sshPort: 22,
        sshUser: "operator",
        sshHostKey: "not-a-valid-key",
        remoteHost: "127.0.0.1",
        remotePort: 17342,
        tlsFingerprint: fingerprint,
        sourceFingerprint,
        stateDirectory: root,
      }))).pipe(Effect.provide(TunnelLive)),
    );
    expect(error._tag).toBe("TunnelConfigurationError");
  });

  it.skipIf(process.platform === "win32")("configures, verifies pins on a free loopback port, tears down SSH, and supports withTunnel + removeTunnel", async () => {
    const root = await temporaryRoot();
    const stateDirectory = join(root, "tunnel");
    await mkdir(stateDirectory, { recursive: true });
    const source = await fakeSource();
    const sshExecutable = await fakeSsh(root);

    // Initially unconfigured
    const initial = await Effect.runPromise(
      Effect.flatMap(Tunnel, (tunnel) => tunnel.tunnelStatus({ stateDirectory })).pipe(Effect.provide(TunnelLive)),
    );
    expect(initial.configured).toBe(false);

    // Configure verifies connectivity through a one-shot ephemeral tunnel and tears down the child process
    const configured = await Effect.runPromise(
      Effect.flatMap(Tunnel, (tunnel) => tunnel.configureTunnel({
        sshHost: "source.example",
        sshPort: 2222,
        sshUser: "operator",
        sshHostKey: hostKey,
        remoteHost: "127.0.0.1",
        remotePort: source.port,
        tlsFingerprint: source.tlsFingerprint,
        sourceFingerprint,
        stateDirectory,
        sshExecutable,
      })).pipe(Effect.provide(TunnelLive)),
    );
    expect(configured).toMatchObject({
      configured: true,
      endpoint: `https://127.0.0.1:${source.port}`,
      sshHost: "source.example",
      sshPort: 2222,
      sshUser: "operator",
      identity: {
        sshHostKeyFingerprint: sshHostKeyFingerprint(hostKey),
        tlsPinnedFingerprint: source.tlsFingerprint,
        sourcePinnedFingerprint: sourceFingerprint,
      },
    });

    // Verify saved config file is v3 and private
    const saved = decodeTunnelRecord(await readFile(join(stateDirectory, "tunnel.json"), "utf8"));
    expect(saved.version).toBe(3);
    expect((await stat(join(stateDirectory, "tunnel.json"))).mode & 0o777).toBe(0o600);

    // Verify the one-shot SSH process exited after configureTunnel returned
    const configurePid = Number(await readFile(join(root, "ssh.pid"), "utf8"));
    expect(() => process.kill(configurePid, 0)).toThrow();

    // withTunnel allocates a fresh free loopback port, runs the effect against it, and tears down SSH cleanly
    let ephemeralEndpoint = "";
    let withTunnelPid = 0;
    const probed = await Effect.runPromise(
      Effect.flatMap(Tunnel, (tunnel) => tunnel.withTunnel(
        { stateDirectory, sourceEndpoint: `https://127.0.0.1:${source.port}` },
        (endpoint) => Effect.tryPromise(async () => {
          ephemeralEndpoint = endpoint;
          withTunnelPid = Number(await readFile(join(root, "ssh.pid"), "utf8"));
          expect(withTunnelPid).not.toBe(configurePid);
          // Process is alive during use
          process.kill(withTunnelPid, 0);
          return endpoint;
        }),
      )).pipe(Effect.provide(TunnelLive)),
    );
    expect(probed).toBe(ephemeralEndpoint);
    expect(ephemeralEndpoint).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/u);
    expect(ephemeralEndpoint).not.toBe(`https://127.0.0.1:${source.port}`);
    // Process is terminated after withTunnel completes
    expect(() => process.kill(withTunnelPid, 0)).toThrow();

    // withTunnel passes through directly when sourceEndpoint does not match configured remote
    const direct = await Effect.runPromise(
      Effect.flatMap(Tunnel, (tunnel) => tunnel.withTunnel(
        { stateDirectory, sourceEndpoint: "https://other.tailnet.ts.net:17342" },
        (endpoint) => Effect.succeed(endpoint),
      )).pipe(Effect.provide(TunnelLive)),
    );
    expect(direct).toBe("https://other.tailnet.ts.net:17342");

    // removeTunnel deletes saved config
    const removed = await Effect.runPromise(
      Effect.flatMap(Tunnel, (tunnel) => tunnel.removeTunnel({ stateDirectory })).pipe(Effect.provide(TunnelLive)),
    );
    expect(removed).toEqual({ removed: true });
    const afterRemove = await Effect.runPromise(
      Effect.flatMap(Tunnel, (tunnel) => tunnel.tunnelStatus({ stateDirectory })).pipe(Effect.provide(TunnelLive)),
    );
    expect(afterRemove.configured).toBe(false);
  });

  it.skipIf(process.platform === "win32")("reports when SSH is connected but the Source is not answering through the forward", async () => {
    const root = await temporaryRoot();
    const stateDirectory = join(root, "tunnel");
    await mkdir(stateDirectory, { recursive: true });
    const sshExecutable = await fakeSsh(root);
    // Use an unused loopback port so the forward opens, then upstream refuses the connection.
    const unused = await fakeSource();
    await cleanups.pop()?.();

    const error = await Effect.runPromise(
      Effect.flip(Effect.flatMap(Tunnel, (tunnel) => tunnel.configureTunnel({
        sshHost: "source.example",
        sshPort: 22,
        sshUser: "operator",
        sshHostKey: hostKey,
        remoteHost: "127.0.0.1",
        remotePort: unused.port,
        tlsFingerprint: unused.tlsFingerprint,
        sourceFingerprint,
        stateDirectory,
        sshExecutable,
        timeoutMilliseconds: 3_000,
      }))).pipe(Effect.provide(TunnelLive)),
    );
    expect(error._tag).toBe("TunnelReadinessError");
    expect(error.message).toContain("could not be probed");
  });

  it.skipIf(process.platform === "win32")("fails fast with TunnelHostKeyError when SSH reports host key mismatch", async () => {
    const root = await temporaryRoot();
    const stateDirectory = join(root, "tunnel");
    await mkdir(stateDirectory, { recursive: true });
    const failingSsh = join(root, "fail-ssh");
    await writeFile(failingSsh, "#!/bin/sh\necho 'REMOTE HOST IDENTIFICATION HAS CHANGED' >&2\nexit 255\n");
    await chmod(failingSsh, 0o700);

    const error = await Effect.runPromise(
      Effect.flip(Effect.flatMap(Tunnel, (tunnel) => tunnel.configureTunnel({
        sshHost: "source.example",
        sshPort: 22,
        sshUser: "operator",
        sshHostKey: hostKey,
        remoteHost: "127.0.0.1",
        remotePort: 17342,
        tlsFingerprint: fingerprint,
        sourceFingerprint,
        stateDirectory,
        sshExecutable: failingSsh,
      }))).pipe(Effect.provide(TunnelLive)),
    );
    expect(error._tag).toBe("TunnelHostKeyError");
    expect(error.message).toContain("SSH host key verification failed");
  });
});
