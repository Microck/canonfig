import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { Effect, Layer, Redacted, Schema } from "effect";
import selfsigned from "selfsigned";
import { describe, expect, it } from "vitest";

import {
  CertificateFingerprint,
  FollowerId,
  InvitationCode,
  ProfileId,
  ProfileRevisionId,
  SourceSignature,
  Timestamp,
} from "../../src/domain/brand.ts";
import { defaultScheduledInvocation, type FollowerSynchronizationConfiguration } from "../../src/synchronization/follower-sync-config.ts";
import { makeEnrollment } from "../../src/enrollment/enrollment.ts";
import { fleetSource } from "../../src/enrollment/fleet-update.ts";
import { getRevisionBundle } from "../../src/enrollment/follower-client.ts";
import { encodeInvitationEnvelope, readInvitationEnvelope } from "../../src/enrollment/invitation-envelope.ts";
import { startSourceServer } from "../../src/enrollment/source-server.ts";
import { describeTailnet, sourceEndpointUrl } from "../../src/enrollment/tailnet.ts";
import { configureTunnel } from "../../src/enrollment/tunnel.ts";
import { tunnelMatchesEndpoint, type TunnelConfiguration } from "../../src/enrollment/tunnel.types.ts";
import { canonfigVersionHeader, peerVersionCompatible } from "../../src/enrollment/version-handshake.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import { asJson, canonicalJson, sha256Hex } from "../../src/profile/profile-codec.ts";
import { revisionSigningPayload } from "../../src/profile/publication.ts";
import { buildIdentity } from "../../src/runtime/build-identity.ts";
import { runDoctorProbes } from "../../src/runtime/doctor.ts";
import { readEnrollmentInput } from "../../src/runtime/enrollment-input.ts";
import { prepareFleetSync } from "../../src/runtime/follower-fleet-update.ts";
import { currentScheduleFires, describeUnattendedRuns } from "../../src/runtime/readiness.ts";
import { selectManualRelease } from "../../src/runtime/update/core.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import { stateFormatVersion } from "../../src/state/state-schema.ts";

const decode = Schema.decodeUnknownSync;
const fp0 = decode(CertificateFingerprint)("0".repeat(64));
const sampleHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@host";
const PortAddressSchema = Schema.Struct({ port: Schema.Number });

const rawTlsExchange = (endpoint: string, payload: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const socket = tlsConnect(
      { host: url.hostname, port: Number(url.port), rejectUnauthorized: false },
      () => {
        socket.write(payload);
      },
    );
    const chunks: Array<Buffer> = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });

describe("enrollment, tunnel, fleet-update, and doctor hardening", () => {
  it("rejects space-separated -o options and attached forwarding/config flags in configureTunnel", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-tunnel-guard-"));
    try {
      const base = {
        sshHost: "source.example.internal",
        sshPort: 22,
        sshUser: "alice",
        sshHostKey: sampleHostKey,
        remoteHost: "127.0.0.1" as const,
        remotePort: 17342,
        tlsFingerprint: fp0,
        sourceFingerprint: fp0,
        stateDirectory: root,
        sshExecutable: process.execPath,
      };
      for (const sshArguments of [
        ["-o", "StrictHostKeyChecking no"],
        ["-oStrictHostKeyChecking no"],
        ["-o", "StrictHostKeyChecking accept-new"],
        ["-o", "UserKnownHostsFile /dev/null"],
        ["-o", "GlobalKnownHostsFile none"],
        ["-o", "NoHostAuthenticationForLocalhost yes"],
        ["-o", "NoHostAuthenticationForLocalhost=yes # trailing comment"],
        ["-o", "CheckHostIP no"],
        ["-o", "ProxyCommand sh -c id"],
        ["-o", "LocalCommand id"],
        ["-o", "PermitLocalCommand=yes"],
        ["-o", "ForkAfterAuthentication yes"],
        ["-L8080:127.0.0.1:80"],
        ["-R9090:127.0.0.1:80"],
        ["-D1080"],
        ["-W127.0.0.1:17342"],
        ["-F/tmp/evil_ssh_config"],
        ["-fN"],
        ["-Nf"],
      ]) {
        const error = await Effect.runPromise(
          Effect.flip(configureTunnel({ ...base, sshArguments })),
        );
        expect(error._tag).toBe("TunnelHostKeyBypassError");
      }
      // Disabling values must not be rejected as command execution bypasses.
      for (const sshArguments of [["-o", "PermitLocalCommand=no"], ["-o", "ProxyCommand=none"]]) {
        const error = await Effect.runPromise(
          Effect.flip(configureTunnel({ ...base, sshArguments, timeoutMilliseconds: 500 })),
        );
        expect(error._tag).not.toBe("TunnelHostKeyBypassError");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("normalizes localhost and rejects non-origin URLs in tunnelMatchesEndpoint", () => {
    const config: TunnelConfiguration = {
      sshHost: "source.example.internal",
      sshPort: 22,
      sshUser: "alice",
      sshHostKey: sampleHostKey,
      sshHostKeyFingerprint: "SHA256:test",
      remoteHost: "127.0.0.1",
      remotePort: 17342,
      tlsFingerprint: fp0,
      sourceFingerprint: fp0,
      configuredAt: decode(Timestamp)("2026-01-01T00:00:00.000Z"),
    };
    expect(tunnelMatchesEndpoint(config, "https://localhost:17342")).toBe(true);
    expect(tunnelMatchesEndpoint(config, "https://127.0.0.1:17342/extra")).toBe(false);
    expect(tunnelMatchesEndpoint(config, "https://user:pass@127.0.0.1:17342")).toBe(false);
    expect(tunnelMatchesEndpoint(config, "https://127.0.0.1:17342/?q=1")).toBe(false);
    expect(tunnelMatchesEndpoint(config, "https://127.0.0.1:17342/#frag")).toBe(false);
  });

  it("rejects revision-id substitution in getRevisionBundle", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-rev-sub-"));
    try {
      const db = join(root, "source.sqlite");
      const layer = Layer.merge(
        stateRepositoryLayer(db),
        linuxMachineStateLayer({
          environment: [{ name: "HOME", value: root }],
          credentialDirectory: join(root, "creds"),
        }),
      );
      const prepared = await Effect.runPromise(
        Effect.gen(function*() {
          const enrollment = yield* makeEnrollment();
          const repo = yield* StateRepository;
          const machine = yield* MachineState;
          const material = yield* enrollment.initializeSource();
          const keyRaw = yield* machine.loadCredential({ reference: material.signingKeyReference });
          const privateKey = createPrivateKey(Redacted.value(keyRaw));

          const resources: ReadonlyArray<never> = [];
          const profile = {
            id: decode(ProfileId)("prof-1"),
            version: 2 as const,
            name: "Test",
            groups: [],
            resources: [],
          };
          const canonicalBytes = canonicalJson(asJson(profile));
          const digest = sha256Hex(canonicalBytes);
          const rev1 = decode(ProfileRevisionId)("rev-1");
          const publishedAt = decode(Timestamp)("2026-01-01T00:00:00.000Z");
          const payload = revisionSigningPayload({
            id: rev1,
            profileId: profile.id,
            sequence: 1,
            canonicalBytes,
            digest,
            publishedAt,
            resources,
            groups: [],
            scheduleDefault: undefined,
            signingKeyId: material.source.keyId,
          });
          const signature = decode(SourceSignature)(
            `ed25519:${sign(null, Buffer.from(payload), privateKey).toString("base64url")}`,
          );
          yield* repo.publishRevision({
            revision: { id: rev1, profileId: profile.id, sequence: 1, canonicalBytes, digest, publishedAt, resources, groups: [], signature },
            blobs: [],
          });
          const inv = yield* enrollment.createInvitation({ endpoint: "https://127.0.0.1:17342", expiresInMilliseconds: 60_000, groups: [] });
          const enr = yield* enrollment.enrollFollower({ code: inv.code, nonce: inv.nonce, sourceFingerprint: inv.sourceFingerprint, tlsFingerprint: inv.tlsFingerprint, followerName: "f-sub" });
          yield* enrollment.finalizeFollower(enr.credential);
          const bundle = yield* enrollment.getAuthorizedRevision(enr.credential, rev1);
          const credRef = yield* machine.storeCredential({ name: "sub-cred", value: Redacted.make(enr.credential) });
          return { bundle, sourceFp: material.source.publicKeyFingerprint, credRef };
        }).pipe(Effect.provide(layer)),
      );

      const pems = await selfsigned.generate([{ name: "commonName", value: "127.0.0.1" }], { keySize: 2048 });
      const tlsDer = Buffer.from(
        pems.cert.replace(/-----(?:BEGIN|END) CERTIFICATE-----|\s+/gu, ""),
        "base64",
      );
      const tlsFp = decode(CertificateFingerprint)(createHash("sha256").update(tlsDer).digest("hex"));
      // Serve the genuinely signed rev-1 bundle even when the follower asks for rev-2
      const server = createHttpsServer({ key: pems.private, cert: pems.cert }, (_req, res) => {
        const body = JSON.stringify(prepared.bundle);
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          [canonfigVersionHeader]: buildIdentity.packageVersion,
        });
        res.end(body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const { port } = decode(PortAddressSchema)(server.address());
      try {
        const err = await Effect.runPromise(
          Effect.flip(
            getRevisionBundle({
              endpoint: `https://127.0.0.1:${port}`,
              tlsFingerprint: tlsFp,
              sourceFingerprint: prepared.sourceFp,
              credentialReference: prepared.credRef,
              revisionId: decode(ProfileRevisionId)("rev-2"),
            }),
          ).pipe(Effect.provide(layer)),
        );
        expect(err._tag).toBe("TransportIntegrityError");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns restart:true in prepareFleetSync when target binary is already on disk while running an older version", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-fleet-disk-"));
    try {
      const parts = buildIdentity.packageVersion.split(".").map(Number);
      const targetVersion = `${parts[0]}.${parts[1]}.${(parts[2] ?? 0) + 1}`;
      const homeDir = join(root, "home");
      const installRoot = join(
        homeDir,
        "npm-global",
        ...(process.platform === "win32" ? [] : ["lib"]),
        "node_modules",
        "@microck",
        "canonfig",
      );
      mkdirSync(join(installRoot, "dist", "runtime"), { recursive: true });
      for (let dir = installRoot; ; dir = dirname(dir)) {
        chmodSync(dir, 0o700);
        if (dir === homeDir) break;
      }
      writeFileSync(join(installRoot, "dist", "runtime", "main.js"), "#!/usr/bin/env node\n");
      writeFileSync(join(installRoot, "package.json"), JSON.stringify({ name: "@microck/canonfig", version: targetVersion, bin: { canonfig: "dist/runtime/main.js" } }));

      const pems = await selfsigned.generate([{ name: "commonName", value: "127.0.0.1" }], { keySize: 2048 });
      const tlsDer = Buffer.from(
        pems.cert.replace(/-----(?:BEGIN|END) CERTIFICATE-----|\s+/gu, ""),
        "base64",
      );
      const tlsFp = decode(CertificateFingerprint)(createHash("sha256").update(tlsDer).digest("hex"));
      const signing = generateKeyPairSync("ed25519");
      const pubPem = signing.publicKey.export({ type: "spki", format: "pem" }).toString();
      const sourceFp = decode(CertificateFingerprint)(
        createHash("sha256").update(signing.publicKey.export({ type: "spki", format: "der" })).digest("hex"),
      );
      const followerId = decode(FollowerId)("follower-1");
      const integrity = `sha512-${Buffer.alloc(64, 9).toString("base64")}`;
      const directive = {
        schema: "canonfig.fleet-directive/v2" as const,
        rollout: "rollout-1",
        sequence: 1,
        follower: followerId,
        source: sourceFp,
        version: targetVersion,
        integrity,
        stateFormat: stateFormatVersion,
        attempt: "attempt-1",
      };
      const signed = {
        directive,
        publicKey: pubPem,
        signature: `ed25519:${sign(null, Buffer.from(canonicalJson(asJson(directive))), signing.privateKey).toString("base64url")}`,
      };

      const server = createHttpsServer({ key: pems.private, cert: pems.cert }, (_req, res) => {
        const body = JSON.stringify({ directive: signed });
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          [canonfigVersionHeader]: targetVersion,
        });
        res.end(body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const { port } = decode(PortAddressSchema)(server.address());
      try {
        const db = join(root, "state.sqlite");
        const layer = Layer.merge(
          stateRepositoryLayer(db),
          linuxMachineStateLayer({
            environment: [{ name: "HOME", value: root }],
            credentialDirectory: join(root, "creds"),
          }),
        );
        const result = await Effect.runPromise(
          Effect.gen(function*() {
            const machine = yield* MachineState;
            const repo = yield* StateRepository;
            const credRef = yield* machine.storeCredential({
              name: "fleet-disk-cred",
              value: Redacted.make("c".repeat(48)),
            });
            const configuration: FollowerSynchronizationConfiguration = {
              schemaVersion: 1,
              lifecycle: { _tag: "Active" },
              follower: {
                id: followerId,
                name: "f1",
                groups: [],
                revoked: false,
                credentialReference: credRef,
                enrolledAt: decode(Timestamp)("2026-01-01T00:00:00.000Z"),
              },
              profile: decode(ProfileId)("prof-1"),
              source: {
                endpoint: `https://127.0.0.1:${port}`,
                tlsFingerprint: tlsFp,
                signingFingerprint: sourceFp,
              },
              credentialReference: credRef,
              cacheDirectory: join(root, "cache"),
              stateLocation: db,
              agentPolicy: "deterministic-only",
              scheduledInvocation: defaultScheduledInvocation,
              updatedAt: decode(Timestamp)("2026-01-01T00:00:00.000Z"),
            };
            yield* repo.saveFollowerSynchronizationConfiguration({
              sourceIdentity: {
                keyId: "key-1",
                publicKey: pubPem,
                publicKeyFingerprint: sourceFp,
                createdAt: decode(Timestamp)("2026-01-01T00:00:00.000Z"),
              },
              configuration,
            });
            return yield* prepareFleetSync(installRoot, {
              release: async () => ({ version: targetVersion, integrity, tarball: "fixture" }),
              updateOptions: { home: homeDir },
            });
          }).pipe(Effect.provide(layer)),
        );
        expect(result.restart).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles CRLF invitation envelopes and rejects corrupted base64url payloads", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-invite-env-"));
    try {
      const grant = {
        code: decode(InvitationCode)("inv-code-1234"),
        nonce: "nonce-1234",
        endpoint: "https://127.0.0.1:17342",
        sourceFingerprint: fp0,
        tlsFingerprint: fp0,
        groups: [],
        expiresAt: decode(Timestamp)("2026-12-31T00:00:00.000Z"),
      };
      const lfEncoded = encodeInvitationEnvelope(grant);
      const crlfEncoded = lfEncoded.replace(/\n/gu, "\r\n");

      const crlfPath = join(root, "crlf.txt");
      writeFileSync(crlfPath, crlfEncoded, "utf8");
      const parsedFile = await Effect.runPromise(readInvitationEnvelope({ path: crlfPath }));
      expect(parsedFile.code).toBe(grant.code);

      const parsedStream = await readEnrollmentInput(Readable.from([Buffer.from(crlfEncoded, "utf8")], { objectMode: false }));
      expect(parsedStream).toBe(lfEncoded.split("\n")[0]);

      const corruptedPath = join(root, "corrupted.txt");
      writeFileSync(corruptedPath, ` ${lfEncoded}`, "utf8");
      const err = await Effect.runPromise(Effect.flip(readInvitationEnvelope({ path: corruptedPath })));
      expect(err._tag).toBe("EnrollmentConfigurationError");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects version handshake trailing garbage, degenerate DNS hostnames, and Go zero KeyExpiry false positive", () => {
    expect(peerVersionCompatible(buildIdentity.packageVersion)).toBe(true);
    expect(peerVersionCompatible(`${buildIdentity.packageVersion}junk`)).toBe(false);
    expect(peerVersionCompatible(`${buildIdentity.packageVersion}.1`)).toBe(false);
    expect(peerVersionCompatible(`${buildIdentity.packageVersion}:evil`)).toBe(false);

    expect(sourceEndpointUrl("https://127.0.2.1:17342").hostname).toBe("127.0.2.1");
    for (const bad of ["https://..:17342", "https://-bad.example.com:17342", "https://a..b.ts.net:17342"]) {
      expect(() => sourceEndpointUrl(bad)).toThrow();
    }

    const report = describeTailnet(
      JSON.stringify({
        BackendState: "Running",
        TUN: true,
        TailscaleIPs: ["100.64.0.10"],
        Self: { DNSName: "node.tail.ts.net.", Expired: false, KeyExpiry: "0001-01-01T00:00:00Z" },
        CurrentTailnet: { Name: "tail.ts.net", MagicDNSEnabled: true },
        CertDomains: [],
      }),
      JSON.stringify({ ControlURL: "https://controlplane.tailscale.com" }),
      Date.parse("2026-06-01T00:00:00Z"),
    );
    expect(report.ready).toBe(true);
  });

  it("skips leading-zero registry versions in selectManualRelease and sorts schedule fires chronologically", () => {
    expect(selectManualRelease("9.3.0", ["01.0.0", "9.3.1", "9999999999999999999999.0.0"])).toEqual({
      candidate: "9.3.1",
      newMajor: null,
    });

    const fires = [
      { generation: "g1", startedAt: "2026-01-01T10:00:00.500Z", at: "2026-01-01T10:00:01Z", outcome: "failed", reason: "boom" },
      { generation: "g1", startedAt: "2026-01-01T10:00:00Z", at: "2026-01-01T10:00:00Z", outcome: "completed" },
    ];
    const current = currentScheduleFires({ generation: "g1", installedAt: "2026-01-01T09:00:00Z" }, fires);
    expect(current.at(-1)?.outcome).toBe("failed");
    expect(describeUnattendedRuns(fires).completed).toBe(false);
  });

  it("returns HTTP 400 on malformed raw request URLs and invalid follower names and handles concurrent fleet update lock contention", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-src-srv-"));
    try {
      const db = join(root, "state.sqlite");
      const layer = Layer.merge(
        stateRepositoryLayer(db),
        linuxMachineStateLayer({
          environment: [{ name: "HOME", value: join(root, "home") }],
          credentialDirectory: join(root, "creds"),
        }),
      );
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const enrollment = yield* makeEnrollment();
            const repository = yield* StateRepository;
            yield* enrollment.initializeSource();
            const controller = fleetSource({
              repository,
              credentials: enrollment.sourceCredentials,
              authenticate: enrollment.authenticate,
              release: async (version) => ({
                version,
                integrity: `sha512-${Buffer.alloc(64, 7).toString("base64")}`,
                tarball: "fixture-only",
              }),
            });
            const server = yield* Effect.acquireRelease(
              startSourceServer({ hostname: "127.0.0.1" }, { ...enrollment, ...controller }),
              (started) => Effect.promise(() => started.close()),
            );

            const inv = yield* enrollment.createInvitation({
              endpoint: server.endpoint,
              expiresInMilliseconds: 60_000,
              groups: [],
            });
            const enrolled = yield* enrollment.enrollFollower({
              code: inv.code,
              nonce: inv.nonce,
              sourceFingerprint: inv.sourceFingerprint,
              tlsFingerprint: inv.tlsFingerprint,
              followerName: "alice",
            });
            yield* enrollment.finalizeFollower(enrolled.credential);

            const rawResp = yield* Effect.promise(() =>
              rawTlsExchange(
                server.endpoint,
                `GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\n${canonfigVersionHeader}: ${buildIdentity.packageVersion}\r\nConnection: close\r\n\r\n`,
              )
            );
            expect(rawResp.startsWith("HTTP/1.1 400 ")).toBe(true);

            const inv2 = yield* enrollment.createInvitation({
              endpoint: server.endpoint,
              expiresInMilliseconds: 60_000,
              groups: [],
            });
            const badNameErr = yield* Effect.flip(
              enrollment.enrollFollower({
                code: inv2.code,
                nonce: inv2.nonce,
                sourceFingerprint: inv2.sourceFingerprint,
                tlsFingerprint: inv2.tlsFingerprint,
                followerName: "   ",
              }),
            );
            expect(badNameErr._tag).toBe("MalformedEnrollmentRequestError");

            const [started, polled] = yield* Effect.all(
              [controller.startFleetUpdate({ apply: true }), controller.pollFleetUpdate(enrolled.credential)],
              { concurrency: "unbounded" },
            );
            expect(started.status).toBe("running");
            expect(polled).toBeDefined();
          }),
        ).pipe(Effect.provide(layer)),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("classifies clean mid-response EOF truncation immediately as transport in doctor sourceProbe", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-doc-eof-"));
    try {
      const pems = await selfsigned.generate([{ name: "commonName", value: "127.0.0.1" }], { keySize: 2048 });
      const tlsDer = Buffer.from(
        pems.cert.replace(/-----(?:BEGIN|END) CERTIFICATE-----|\s+/gu, ""),
        "base64",
      );
      const tlsFp = decode(CertificateFingerprint)(createHash("sha256").update(tlsDer).digest("hex"));
      const server = createHttpsServer({ key: pems.private, cert: pems.cert }, (_req, res) => {
        res.writeHead(200, { "content-length": "100", "content-type": "application/json" });
        res.write("partial");
        res.socket?.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const { port } = decode(PortAddressSchema)(server.address());
      try {
        const db = join(root, "state.sqlite");
        const layer = Layer.merge(
          stateRepositoryLayer(db),
          linuxMachineStateLayer({
            environment: [{ name: "HOME", value: root }],
            credentialDirectory: join(root, "creds"),
          }),
        );
        const start = Date.now();
        const report = await Effect.runPromise(
          Effect.gen(function*() {
            const machine = yield* MachineState;
            const credRef = yield* machine.storeCredential({
              name: "doctor-cred",
              value: Redacted.make("b".repeat(48)),
            });
            return yield* runDoctorProbes({
              noInput: true,
              timeoutMilliseconds: 10_000,
              statePath: db,
              environment: () => undefined,
              source: {
                endpoint: `https://127.0.0.1:${port}`,
                tlsFingerprint: tlsFp,
                credentialReference: credRef,
              },
            });
          }).pipe(Effect.provide(layer)),
        );
        const elapsed = Date.now() - start;
        const sourceProbe = report.probes.find((p) => p.name === "source");
        expect(sourceProbe?.status).toBe("fail");
        expect(sourceProbe?.message).not.toContain("timed out");
        expect(elapsed).toBeLessThan(6_000);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
