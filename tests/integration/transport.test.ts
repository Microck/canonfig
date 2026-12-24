import { connect, createServer } from "node:net";
import { defaultScheduledInvocation, sourceAnswerTimeout } from "../../src/synchronization/follower-sync-config.ts";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  X509Certificate,
} from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Effect, Layer, ManagedRuntime, Redacted, Schema } from "effect";
import { generate } from "selfsigned";
import { afterEach, describe, expect, it } from "vitest";

import {
  BlobId,
  CertificateFingerprint,
  GroupName,
  ProfileId,
  ProfileRevisionId,
  ResourceId,
  SourceSignature,
} from "../../src/domain/brand.ts";
import {
  type MachineProfile,
  type ProfileRevision,
  type PublishedResource,
} from "../../src/domain/profile.ts";
import {
  EnrollmentConfigurationError,
  RevokedFollowerCredentialError,
  EnrollmentTransportError,
  TransportIntegrityError,
  TransportInterruptedError,
  TransportResourceNotFoundError,
  TransportSizeLimitError,
} from "../../src/enrollment/enrollment.errors.ts";
import { SourceVersionMismatchError } from "../../src/enrollment/enrollment.errors.ts";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { buildIdentity } from "../../src/runtime/build-identity.ts";
import { peerVersionCompatible } from "../../src/enrollment/version-handshake.ts";
import { makeEnrollment } from "../../src/enrollment/enrollment.ts";
import {
  enrollFollower,
  atomicCacheWrite,
  fetchRevision,
  getRevisionBundle,
  getRevisionMetadata,
  listRevisions,
  probeSourceDescriptor,
} from "../../src/enrollment/follower-client.ts";
import { startSourceServer } from "../../src/enrollment/source-server.ts";
import type {
  FollowerEnrollment,
  SourceServerHandle,
} from "../../src/enrollment/enrollment.types.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import {
  canonicalJson,
  sha256BytesHex,
  sha256Hex,
  type JsonValue,
} from "../../src/profile/profile-codec.ts";
import { revisionSigningPayload } from "../../src/profile/publication.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import { describeRuntimeError } from "../../src/cli/failure-taxonomy.ts";

const decode = Schema.decodeUnknownSync;
const temporaryDirectories: Array<string> = [];
const openServers: Array<SourceServerHandle> = [];
const runtimes: Array<SourceRuntime> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

interface SourceRuntime {
  readonly runPromise: <Value, Failure>(
    effect: Effect.Effect<
      Value,
      Failure,
      MachineState | StateRepository
    >,
  ) => Promise<Value>;
  readonly dispose: () => Promise<void>;
}

interface Fixture {
  readonly root: string;
  readonly database: string;
  readonly sourceMachine: ReturnType<typeof linuxMachineStateLayer>;
  readonly followerMachine: ReturnType<typeof linuxMachineStateLayer>;
  readonly runtime: SourceRuntime;
}

const machineLayer = (root: string) =>
  linuxMachineStateLayer({
    environment: [
      { name: "HOME", value: join(root, "home") },
      { name: "PATH", value: join(root, "bin") },
    ],
    credentialDirectory: join(root, "credentials"),
  });

const sourceLayer = (
  database: string,
  machine: ReturnType<typeof linuxMachineStateLayer>,
) =>
  Layer.merge(stateRepositoryLayer(database), machine);

const fixture = (): Fixture => {
  const root = mkdtempSync(join(tmpdir(), "canonfig-transport-"));
  temporaryDirectories.push(root);
  const database = join(root, "source.sqlite");
  const sourceMachine = machineLayer(join(root, "source"));
  const followerMachine = machineLayer(join(root, "follower"));
  const runtime = ManagedRuntime.make(sourceLayer(database, sourceMachine));
  runtimes.push(runtime);
  return { root, database, sourceMachine, followerMachine, runtime };
};

const asJson = <Value>(value: Value): JsonValue =>
  decode(Schema.MutableJson)(JSON.parse(JSON.stringify(value)));

const group = (name: string) => decode(GroupName)(name);

const publishFixtureRevision = (
  setup: Fixture,
  includeCrossGroupDependent = false,
  includeShared = true,
  revisionSequence = 1,
  sharedContents = "shared\n",
): Promise<{
  readonly revision: ProfileRevision;
  readonly blobs: ReadonlyArray<typeof BlobId.Type>;
  readonly blobBytes: ReadonlyArray<number>;
}> =>
  setup.runtime.runPromise(Effect.gen(function*() {
    const enrollment = yield* makeEnrollment();
    const machine = yield* MachineState;
    const repository = yield* StateRepository;
    const source = yield* enrollment.initializeSource();
    const storedKey = yield* machine.loadCredential({
      reference: source.signingKeyReference,
    });
    const privateKey = createPrivateKey(Redacted.value(storedKey));
    const publicKey = createPublicKey(privateKey);
    // Each file item reads its bytes from a source file, as publication does.
    const contents = [
      sharedContents,
      `alpha-${revisionSequence}\n`,
      `beta-${revisionSequence}\n`,
      `cross-group-${revisionSequence}\n`,
    ];
    const sources = join(setup.root, `sources-${revisionSequence}`);
    yield* Effect.promise(() => mkdir(sources, { recursive: true }));
    const specs = contents.map((content, index) => {
      const source = join(sources, `item-${index}.txt`);
      writeFileSync(source, content);
      return { kind: "file" as const, source, executable: false };
    });
    const profile: MachineProfile = {
      id: decode(ProfileId)("transport-profile"),
      version: 2,
      name: "Transport profile",
      groups: [
        { name: group("alpha") },
        { name: group("beta") },
      ],
      resources: [
        ...(includeShared
          ? [{
            id: decode(ResourceId)("shared"),
            kind: "file" as const,
            policy: "replace" as const,
            target: "~/.shared",
            dependsOn: [],
            spec: specs[0]!,
            verify: { method: "digest" as const, digest: sha256Hex(contents[0]!) },
          }]
          : []),
        {
          id: decode(ResourceId)("alpha-only"),
          kind: "file",
          policy: "replace",
          target: "~/.alpha",
          groups: [group("alpha")],
          dependsOn: includeShared ? [decode(ResourceId)("shared")] : [],
          spec: specs[1],
          verify: { method: "digest", digest: sha256Hex(contents[1]!) },
        },
        {
          id: decode(ResourceId)("beta-only"),
          kind: "file",
          policy: "replace",
          target: "~/.beta",
          groups: [group("beta")],
          dependsOn: includeShared ? [decode(ResourceId)("shared")] : [],
          spec: specs[2],
          verify: { method: "digest", digest: sha256Hex(contents[2]!) },
        },
        ...(includeCrossGroupDependent
          ? [{
            id: decode(ResourceId)("alpha-needs-beta"),
            kind: "file" as const,
            policy: "replace" as const,
            target: "~/.alpha-needs-beta",
            groups: [group("alpha")],
            dependsOn: [decode(ResourceId)("beta-only")],
            spec: specs[3]!,
            verify: {
              method: "digest" as const,
              digest: sha256Hex(contents[3]!),
            },
          }]
          : []),
      ],
      scheduleDefault: {
        type: "daily",
        at: "00:00",
        timezone: "local",
      },
    };
    const resources: ReadonlyArray<PublishedResource> = profile.resources.map(
      (resource) => {
        if (resource.spec.kind !== "file") {
          throw new Error("transport fixture resources must be files");
        }
        const content = readFileSync(resource.spec.source);
        const blob = decode(BlobId)(sha256BytesHex(content));
        return {
          id: decode(ResourceId)(resource.id),
          kind: resource.kind,
          policy: resource.policy ?? "replace",
          target: resource.target,
          groups: resource.groups,
          dependsOn: (resource.dependsOn ?? []).map((dependency) =>
            decode(ResourceId)(dependency)
          ),
          spec: {
            kind: "file",
            blob,
            bytes: content.byteLength,
            executable: resource.spec.executable ?? false,
          },
          blobs: [blob],
        };
      },
    );
    const canonicalBytes = canonicalJson(asJson({
      ...profile,
      resources: resources.map((resource, index) => ({
        ...resource,
        verify: profile.resources[index]!.verify,
      })),
    }));
    const digest = sha256Hex(canonicalBytes);
    const id = decode(ProfileRevisionId)(`${profile.id}:${digest}`);
    const unsigned = {
      id,
      profileId: profile.id,
      sequence: revisionSequence,
      canonicalBytes,
      digest,
      publishedAt: "2026-08-15T12:00:00Z",
      resources,
      groups: profile.groups,
      signingKeyId: source.source.keyId,
    };
    const signature = decode(SourceSignature)(
      `ed25519:${
        sign(
          null,
          Buffer.from(revisionSigningPayload(unsigned)),
          privateKey,
        ).toString("base64url")
      }`,
    );
    expect(verify(
      null,
      Buffer.from(revisionSigningPayload(unsigned)),
      publicKey,
      Buffer.from(signature.slice("ed25519:".length), "base64url"),
    )).toBe(true);
    const revision: ProfileRevision = {
      id,
      profileId: profile.id,
      sequence: revisionSequence,
      canonicalBytes,
      digest,
      signature,
      publishedAt: unsigned.publishedAt,
      resources,
      groups: profile.groups,
    };
    yield* repository.publishRevision({
      revision,
      blobs: profile.resources.map((resource, index) => {
        if (resource.spec.kind !== "file") {
          throw new Error("transport fixture resources must be files");
        }
        return {
          id: resources[index]!.blobs[0]!,
          bytes: readFileSync(resource.spec.source).byteLength,
          path: resource.spec.source,
        };
      }),
    });
    return {
      revision,
      blobs: resources.flatMap((resource) =>
        resource.blobs.map((blob) => decode(BlobId)(blob))
      ),
      blobBytes: resources.map((resource) => {
        if (resource.spec?.kind !== "file") {
          throw new Error("transport fixture published resource is not a file");
        }
        return resource.spec.bytes;
      }),
    };
  }));

const start = async (
  setup: Fixture,
  hostname = "127.0.0.1",
): Promise<SourceServerHandle> => {
  const server = await setup.runtime.runPromise(startSourceServer({ hostname }));
  openServers.push(server);
  return server;
};

const enroll = async (
  setup: Fixture,
  server: SourceServerHandle,
): Promise<FollowerEnrollment> => {
  const invitation = await setup.runtime.runPromise(
    Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      return yield* enrollment.createInvitation({
        endpoint: server.endpoint,
        expiresInMilliseconds: 60_000,
        groups: [group("alpha")],
      });
    }),
  );
  return Effect.runPromise(
    enrollFollower({
      invitation,
      followerName: "Transport Follower",
    }).pipe(Effect.provide(setup.followerMachine)),
  );
};

const transportInput = (
  server: SourceServerHandle,
  enrolled: FollowerEnrollment,
) => ({
  endpoint: server.endpoint,
  tlsFingerprint: enrolled.tlsFingerprint,
  credentialReference: enrolled.credentialReference,
  sourceFingerprint: enrolled.source.publicKeyFingerprint,
});

const runFollower = <Value, Failure>(
  setup: Fixture,
  effect: Effect.Effect<Value, Failure, MachineState>,
): Promise<Value> =>
  Effect.runPromise(effect.pipe(Effect.provide(setup.followerMachine)));

describe("authenticated content-addressed transport", () => {
  it("writes cache files atomically with private POSIX permissions", async () => {
    const setup = fixture();
    const directory = join(setup.root, "atomic-cache");
    await mkdir(directory);
    const path = join(directory, "blob");
    await atomicCacheWrite(path, Buffer.from("verified"));
    expect(await readdir(directory)).toEqual(["blob"]);
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it.runIf(process.platform === "win32")(
    "uses a Windows-compatible flush and rename path for verified cache files",
    async () => {
      const setup = fixture();
      const directory = join(setup.root, "windows-atomic-cache");
      await mkdir(directory);
      const path = join(directory, "blob");
      await atomicCacheWrite(path, Buffer.from("verified"));
      await atomicCacheWrite(join(directory, "second"), Buffer.from("second"));
      expect((await readdir(directory)).sort()).toEqual(["blob", "second"]);
    },
  );

  it("preserves the filesystem cause when cache creation fails", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup);
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const blocked = join(setup.root, "blocked-cache");
    writeFileSync(blocked, "not a directory");
    const error = await Effect.runPromise(Effect.flip(
      fetchRevision({
        ...transportInput(server, enrolled),
        revisionId: published.revision.id,
        cacheDirectory: blocked,
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(error).toBeInstanceOf(EnrollmentTransportError);
    expect(error).toMatchObject({
      operation: "create follower transport cache",
      message: expect.stringMatching(/E(?:NOTDIR|EXIST)/u),
    });
  });

  it.each(["127.0.0.1", "::1"])("filters groups, caches and resumes authenticated blobs over %s", async (hostname) => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup);
    const server = await start(setup, hostname);
    const enrolled = await enroll(setup, server);
    const input = transportInput(server, enrolled);
    const cacheDirectory = join(setup.root, "cache");

    const listed = await runFollower(setup, listRevisions(input));
    expect(listed.revisions.map((revision) => revision.id)).toEqual([
      published.revision.id,
    ]);

    const first = await runFollower(setup, fetchRevision({
      ...input,
      revisionId: published.revision.id,
      cacheDirectory,
    }));
    expect(first.metadata.resources.map((resource) => resource.id)).toEqual([
      "shared",
      "alpha-only",
    ]);
    expect(first.downloadedBlobs).toBe(2);
    expect(first.reusedBlobs).toBe(0);
    expect(server.revisionRequests()).toBe(1);

    writeFileSync(first.blobs[1]!.path, "tampered cache content");
    const repaired = await runFollower(setup, fetchRevision({
      ...input,
      revisionId: published.revision.id,
      cacheDirectory,
    }));
    expect(repaired.downloadedBlobs).toBe(1);
    expect(repaired.reusedBlobs).toBe(1);
    expect(server.revisionRequests()).toBe(2);

    const converged = await runFollower(setup, fetchRevision({
      ...input,
      revisionId: published.revision.id,
      cacheDirectory,
    }));
    expect(converged.downloadedBlobs).toBe(0);
    expect(converged.reusedBlobs).toBe(2);
  });

  it("authenticates by pin across address changes and refuses a mismatched pin before HTTP", async () => {
    const certificate = await generate([{ name: "commonName", value: "relocated-source" }], {
      keyType: "ec",
      curve: "P-256",
      extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] }],
    });
    const tlsFingerprint = decode(CertificateFingerprint)(
      new X509Certificate(certificate.cert).fingerprint256.replaceAll(":", "").toLowerCase(),
    );
    const sourceFingerprint = sha256Hex("source-public-key");
    let requests = 0;
    const server = createHttpsServer(
      { key: certificate.private, cert: certificate.cert },
      (_request, response) => {
        requests += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ source: { publicKeyFingerprint: sourceFingerprint }, tlsFingerprint }));
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "::1", resolve));
    try {
      const address = server.address();
      if (address === null || Schema.is(Schema.String)(address)) throw new Error("no address");
      const endpoint = `https://[::1]:${address.port}`;
      const refused = await Effect.runPromise(probeSourceDescriptor({
        endpoint,
        tlsFingerprint: decode(CertificateFingerprint)(sha256Hex("another-certificate")),
      }));
      expect(refused).toMatchObject({ tlsMatch: false, sourceFingerprint: undefined });
      expect(requests).toBe(0);

      const verified = await Effect.runPromise(probeSourceDescriptor({ endpoint, tlsFingerprint }));
      expect(verified).toMatchObject({
        tlsMatch: true,
        observedTlsFingerprint: tlsFingerprint,
        sourceFingerprint,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });



  it("publishes and reuses an empty verified blob", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup, false, true, 1, "");
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const cacheDirectory = join(setup.root, "cache");
    const request = { ...transportInput(server, enrolled), revisionId: published.revision.id, cacheDirectory };
    const first = await runFollower(setup, fetchRevision(request));
    expect(readFileSync(join(cacheDirectory, "blobs", published.blobs[0]!))).toHaveLength(0);
    expect(first.downloadedBlobs).toBe(2);
    const second = await runFollower(setup, fetchRevision(request));
    expect(second.reusedBlobs).toBe(2);
  });

  it("uses the persisted blob index across historical revisions and invalidates cached validation", async () => {
    const setup = fixture();
    const history: Array<Awaited<ReturnType<typeof publishFixtureRevision>>> = [];
    for (let sequence = 1; sequence <= 64; sequence += 1) {
      history.push(await publishFixtureRevision(setup, false, true, sequence));
    }
    const latest = history.at(-1)!;
    const database = new DatabaseSync(setup.database);
    const indexedCandidates = database.prepare(
      "SELECT count(*) AS count FROM revision_blobs WHERE blob_id = ?",
    ).get(latest.blobs[1]!);
    database.close();
    expect(indexedCandidates).toMatchObject({ count: 1 });

    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const input = transportInput(server, enrolled);
    const first = await runFollower(setup, getRevisionBundle({
      ...input,
      revisionId: latest.revision.id,
    }));
    const second = await runFollower(setup, getRevisionBundle({
      ...input,
      revisionId: latest.revision.id,
    }));
    expect(first.blobs[latest.blobs[1]!]).toEqual(second.blobs[latest.blobs[1]!]);

    const missing = await Effect.runPromise(Effect.flip(
      getRevisionBundle({
        ...input,
        revisionId: "profile-transport:missing",
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(missing).toBeInstanceOf(TransportResourceNotFoundError);

    const tamperedDatabase = new DatabaseSync(setup.database);
    tamperedDatabase.exec("DROP TRIGGER profile_revisions_immutable_update");
    const stored = decode(Schema.Struct({ revision_json: Schema.String }))(
      tamperedDatabase.prepare(
        "SELECT revision_json FROM profile_revisions WHERE id = ?",
      ).get(latest.revision.id),
    );
    const tampered = JSON.parse(stored.revision_json);
    tampered.signature = `ed25519:${"A".repeat(86)}`;
    tamperedDatabase.prepare(
      "UPDATE profile_revisions SET signature = ?, revision_json = ? WHERE id = ?",
    ).run(tampered.signature, JSON.stringify(tampered), latest.revision.id);
    tamperedDatabase.close();

    const invalidated = await Effect.runPromise(Effect.flip(
      getRevisionBundle({
        ...input,
        revisionId: latest.revision.id,
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(invalidated).toBeInstanceOf(TransportIntegrityError);
  });

  it("invalidates signing-key and authorization caches after out-of-band source key rotation", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup);
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const input = transportInput(server, enrolled);
    await runFollower(setup, getRevisionBundle({
      ...input,
      revisionId: published.revision.id,
    }));

    await setup.runtime.runPromise(Effect.gen(function*() {
      const machine = yield* MachineState;
      const generated = generateKeyPairSync("ed25519");
      const privateKey = generated.privateKey.export({
        type: "pkcs8",
        format: "pem",
      }).toString();
      const publicKeyDer = generated.publicKey.export({
        type: "spki",
        format: "der",
      });
      const fingerprint = decode(CertificateFingerprint)(
        sha256BytesHex(publicKeyDer),
      );
      const signingKeyReference = yield* machine.storeCredential({
        name: "canonfig-rotated-source-signing-key",
        value: Redacted.make(privateKey),
      });
      // Source initialization is create-only. Simulate an external state change,
      // not a supported identity replacement, to exercise both transport caches.
      const database = new DatabaseSync(setup.database);
      try {
        database.exec("BEGIN");
        database.prepare("UPDATE source_identity SET key_id = ?, public_key_fingerprint = ? WHERE singleton = 1")
          .run(`ed25519:${fingerprint}`, fingerprint);
        database.prepare("UPDATE enrollment_source SET signing_key_reference = ? WHERE singleton = 1")
          .run(signingKeyReference);
        database.exec("COMMIT");
      } finally { database.close(); }
    }));

    const rotated = await Effect.runPromise(Effect.flip(
      getRevisionBundle({
        ...input,
        revisionId: published.revision.id,
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(rotated).toBeInstanceOf(TransportIntegrityError);
  });

  it("omits dependents whose cross-group dependency is unavailable", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup, true);
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const metadata = await runFollower(setup, getRevisionMetadata({
      ...transportInput(server, enrolled),
      revisionId: published.revision.id,
    }));

    expect(metadata.resources.map((resource) => resource.id)).toEqual([
      "shared",
      "alpha-only",
    ]);
    expect(metadata.resources.some((resource) =>
      resource.id === "alpha-needs-beta"
    )).toBe(false);
  });

  it("keeps an empty authorized view selectable after access is removed", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup, false, false);
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const input = transportInput(server, enrolled);

    const authorized = await runFollower(setup, getRevisionMetadata({
      ...input,
      revisionId: published.revision.id,
    }));
    expect(authorized.resources.map((resource) => resource.id)).toEqual([
      "alpha-only",
    ]);

    await setup.runtime.runPromise(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.updateFollowerGroups(enrolled.follower.id, []);
    }));
    const listed = await runFollower(setup, listRevisions(input));
    expect(listed.revisions.map((revision) => revision.id)).toEqual([
      published.revision.id,
    ]);
    const empty = await runFollower(setup, getRevisionMetadata({
      ...input,
      revisionId: published.revision.id,
    }));
    expect(empty.resources).toEqual([]);
    expect(empty.scheduleDefault).toEqual({
      type: "daily",
      at: "00:00",
      timezone: "local",
    });
  });

  it("rechecks current groups and revocation without revealing unauthorized blobs", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup);
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const input = transportInput(server, enrolled);

    const metadata = await runFollower(setup, getRevisionMetadata({
      ...input,
      revisionId: published.revision.id,
    }));
    expect(metadata.resources).toHaveLength(2);

    await setup.runtime.runPromise(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.updateFollowerGroups(enrolled.follower.id, []);
    }));
    const updated = await runFollower(setup, getRevisionMetadata({
      ...input,
      revisionId: published.revision.id,
    }));
    expect(updated.resources.map((resource) => resource.id)).toEqual(["shared"]);

    const updatedBundle = await runFollower(setup, getRevisionBundle({
      ...input,
      revisionId: published.revision.id,
    }));
    expect(Object.keys(updatedBundle.blobs)).toEqual([published.blobs[0]]);

    await setup.runtime.runPromise(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.revokeFollower(enrolled.follower.id);
    }));
    const revoked = await Effect.runPromise(Effect.flip(
      listRevisions(input).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(revoked).toBeInstanceOf(RevokedFollowerCredentialError);
  });

  it("waits for a Source that answers slowly, and says so when it never does", async () => {
    const setup = fixture();
    await publishFixtureRevision(setup);
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    // Accepts at once, as a busy Source's kernel does, and holds back every reply.
    let delay = 300;
    const slow = createServer((client) => {
      const upstream = connect(Number(new URL(server.endpoint).port), "127.0.0.1");
      client.pipe(upstream);
      upstream.on("data", (chunk) => setTimeout(() => client.destroyed || client.write(chunk), delay));
      for (const socket of [client, upstream]) socket.on("error", () => undefined).on("close", () => { client.destroy(); upstream.destroy(); });
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = decode(Schema.Struct({ port: Schema.Number }))(slow.address());
      const input = { ...transportInput(server, enrolled), endpoint: `https://127.0.0.1:${port}`, timeoutMilliseconds: 100 };
      const answered = await runFollower(setup, listRevisions({ ...input, answerTimeoutMilliseconds: 10_000 }));
      expect(answered.revisions).toHaveLength(1);
      delay = 60_000;
      await expect(runFollower(setup, listRevisions({ ...input, answerTimeoutMilliseconds: 500 })))
        .rejects.toThrow("did not answer within 0.5 s");
    } finally {
      slow.close();
    }
  });

  it("gives a Source at least a minute to answer, whatever limit enrollment saved", () => {
    const answer = (timeoutMilliseconds: number) =>
      sourceAnswerTimeout({ scheduledInvocation: { ...defaultScheduledInvocation, timeoutMilliseconds } });
    expect(answer(defaultScheduledInvocation.timeoutMilliseconds)).toBe(60_000);
    expect(answer(120_000)).toBe(120_000);
  });

  it("rejects tampered signatures, oversized metadata, and interrupted requests", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup);
    const server = await start(setup);
    const enrolled = await enroll(setup, server);
    const input = transportInput(server, enrolled);

    const oversized = await Effect.runPromise(Effect.flip(
      getRevisionMetadata({
        ...input,
        revisionId: published.revision.id,
        maximumMetadataBytes: 32,
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(oversized).toBeInstanceOf(TransportSizeLimitError);

    const oversizedBundle = await Effect.runPromise(Effect.flip(
      getRevisionBundle({
        ...input,
        revisionId: published.revision.id,
        maximumBundleBytes: 32,
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(oversizedBundle).toBeInstanceOf(TransportSizeLimitError);

    const controller = new AbortController();
    controller.abort();
    const interrupted = await Effect.runPromise(Effect.flip(
      listRevisions({
        ...input,
        signal: controller.signal,
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(interrupted).toBeInstanceOf(TransportInterruptedError);

    const database = new DatabaseSync(setup.database);
    database.exec("DROP TRIGGER profile_revisions_immutable_update");
    const stored = decode(Schema.Struct({ revision_json: Schema.String }))(
      database.prepare(
      "SELECT revision_json FROM profile_revisions WHERE id = ?",
      ).get(published.revision.id),
    );
    const revision = JSON.parse(stored.revision_json);
    revision.signature = `ed25519:${"A".repeat(86)}`;
    database.prepare(
      "UPDATE profile_revisions SET signature = ?, revision_json = ? WHERE id = ?",
    ).run(revision.signature, JSON.stringify(revision), published.revision.id);
    database.close();

    const tampered = await Effect.runPromise(Effect.flip(
      getRevisionMetadata({
        ...input,
        revisionId: published.revision.id,
      }).pipe(Effect.provide(setup.followerMachine)),
    ));
    expect(tampered).toBeInstanceOf(TransportIntegrityError);
  });

  it("persists verified cache blobs across source restart", async () => {
    const setup = fixture();
    const published = await publishFixtureRevision(setup);
    const firstServer = await start(setup);
    const enrolled = await enroll(setup, firstServer);
    const cacheDirectory = join(setup.root, "restart-cache");
    await runFollower(setup, fetchRevision({
      ...transportInput(firstServer, enrolled),
      revisionId: published.revision.id,
      cacheDirectory,
    }));
    await firstServer.close();
    openServers.splice(openServers.indexOf(firstServer), 1);

    const secondServer = await start(setup);
    const result = await runFollower(setup, fetchRevision({
      ...transportInput(secondServer, enrolled),
      revisionId: published.revision.id,
      cacheDirectory,
    }));
    expect(result.downloadedBlobs).toBe(0);
    expect(result.reusedBlobs).toBe(2);
  });
});

describe("Source/follower version handshake", () => {
  it("accepts current-line patches but rejects mismatched minor and major peers", () => {
    const [major, minor] = buildIdentity.packageVersion.split(".").map(Number);
    expect(peerVersionCompatible(`${major}.${minor}.0`)).toBe(true);
    expect(peerVersionCompatible(`${major}.${minor}.999`)).toBe(true);
    expect(peerVersionCompatible(`${major}.${minor! + 1}.0`)).toBe(false);
    expect(peerVersionCompatible(`${major! + 1}.${minor}.0`)).toBe(false);
    expect(peerVersionCompatible("7.1.12")).toBe(false);
  });

  it("refuses a follower from before the handshake with a version message it renders", async () => {
    const setup = fixture();
    await publishFixtureRevision(setup);
    const server = await start(setup);
    const endpoint = new URL(server.endpoint);
    // A follower before 3.2.1 sends no version header and renders only the
    // message of the failures it knows.
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpsRequest({
        hostname: endpoint.hostname,
        port: endpoint.port,
        path: "/v1/transport/revisions",
        method: "GET",
        rejectUnauthorized: false,
        headers: { authorization: `Bearer ${"a".repeat(43)}` },
      }, (incoming) => {
        const chunks: Array<Buffer> = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () =>
          resolve({
            status: incoming.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }));
      });
      request.once("error", reject);
      request.end();
    });
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toMatchObject({
      error: "MalformedEnrollmentRequestError",
      message: expect.stringContaining(
        `source/follower version mismatch: source ${buildIdentity.packageVersion} vs follower before 3.2.1`,
      ),
    });
  });

  it("reports a Source that announces no version as a version mismatch, not tampering", async () => {
    const setup = fixture();
    const certificate = await generate([{ name: "commonName", value: "old-source" }], {
      keyType: "ec",
      curve: "P-256",
      extensions: [{ name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] }],
    });
    const oldSource = createHttpsServer(
      { key: certificate.private, cert: certificate.cert },
      (request, response) => {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ revisions: [] }));
      },
    );
    await new Promise<void>((resolve) => oldSource.listen(0, "127.0.0.1", resolve));
    try {
      const address = oldSource.address();
      if (address === null || Schema.is(Schema.String)(address)) throw new Error("no address");
      const credentialReference = await runFollower(
        setup,
        Effect.flatMap(MachineState, (machine) =>
          machine.storeCredential({
            name: "canonfig-follower-skew",
            value: Redacted.make("b".repeat(43)),
          })),
      );
      const refused = await Effect.runPromise(Effect.flip(
        listRevisions({
          endpoint: `https://127.0.0.1:${address.port}`,
          tlsFingerprint: decode(CertificateFingerprint)(
            new X509Certificate(certificate.cert).fingerprint256.replaceAll(":", "").toLowerCase(),
          ),
          credentialReference,
          sourceFingerprint: "c".repeat(64),
        }).pipe(Effect.provide(setup.followerMachine)),
      ));
      expect(refused).toBeInstanceOf(SourceVersionMismatchError);
      const described = describeRuntimeError(refused);
      expect(described.category).toBe("usage-or-configuration");
      expect(described.message).toContain(
        `source/follower version mismatch: source before 3.2.1 vs follower ${buildIdentity.packageVersion}`,
      );
    } finally {
      await new Promise<void>((resolve) => oldSource.close(() => resolve()));
    }
  });
});


it.each([32, 1048575, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1048576.5])(
  "rejects a Source metadata limit incompatible with publication: %s", async (maximumMetadataBytes) => {
    const setup = fixture();
    const failure = await setup.runtime.runPromise(Effect.flip(startSourceServer({ maximumMetadataBytes })));
    expect(failure).toBeInstanceOf(EnrollmentConfigurationError);
    expect(failure.message).toContain("at least 1048576");
  },
);

it("serves admitted revisions with an explicitly increased Source metadata limit", async () => {
  const setup = fixture();
  const published = await publishFixtureRevision(setup);
  const server = await setup.runtime.runPromise(startSourceServer({ maximumMetadataBytes: 2 * 1024 * 1024 }));
  openServers.push(server);
  const enrolled = await enroll(setup, server);
  const metadata = await runFollower(setup, getRevisionMetadata({
    ...transportInput(server, enrolled), revisionId: published.revision.id,
  }));
  expect(metadata.id).toBe(published.revision.id);
});

it("rejects oversized revision bundles before reading blob bytes from storage", async () => {
  const setup = fixture();
  const published = await publishFixtureRevision(setup, false, true, 1, "x".repeat(8192));
  const server = await start(setup);
  const enrolled = await enroll(setup, server);
  const credential = await Effect.runPromise(
    Effect.flatMap(MachineState, (machine) =>
      machine.loadCredential({ reference: enrolled.credentialReference })
    ).pipe(Effect.provide(setup.followerMachine)),
  );
  let blobReads = 0;
  const guardedRepo = Layer.effect(StateRepository, Effect.map(StateRepository, (repo) => ({
    ...repo,
    readRevisionBlobs: (ids: ReadonlyArray<typeof BlobId.Type>) => {
      blobReads += 1;
      return repo.readRevisionBlobs(ids);
    },
  }))).pipe(Layer.provide(stateRepositoryLayer(setup.database)));
  const guardedLayer = Layer.merge(guardedRepo, setup.sourceMachine);
  const failure = await Effect.runPromise(
    Effect.flatMap(makeEnrollment(), (enrollment) =>
      enrollment.getAuthorizedRevision(
        Redacted.value(credential),
        published.revision.id,
        { maximumBundleBytes: 4096 },
      )
    ).pipe(Effect.flip, Effect.provide(guardedLayer)),
  );
  expect(failure).toBeInstanceOf(TransportSizeLimitError);
  expect(blobReads).toBe(0);
});
