import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";

import { Cause, Effect, Exit, Layer, ManagedRuntime, Redacted, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { fakeSsh, freePort, stopFakeSsh } from "../fixtures/tunnel-forwarder.ts";
import {
  CertificateFingerprint,
  CredentialReference,
  GroupName,
} from "../../src/domain/brand.ts";
import { makeEnrollment } from "../../src/enrollment/enrollment.ts";
import { enrollFollower } from "../../src/enrollment/follower-client.ts";
import { startSourceServer } from "../../src/enrollment/source-server.ts";
import { configureTunnel } from "../../src/enrollment/tunnel.ts";
import type {
  FollowerEnrollment,
  SourceServerHandle,
} from "../../src/enrollment/enrollment.types.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { macosMachineStateLayer } from "../../src/machine/macos.layer.ts";
import {
  CredentialStorageError,
  HumanActionRequiredError,
  MachineFilesystemError,
  UnconfirmedPublicationError,
} from "../../src/machine/machine-state.errors.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import { windowsMachineStateLayer } from "../../src/machine/windows.layer.ts";
import { createRuntimeCommands, runtimeLayer } from "../../src/runtime/layers.ts";
import {
  applyTransferredSecrets,
  clearTransferredSecrets,
  loadSharedSecrets,
  listSecrets,
  maximumSecretBytes,
  maximumSharedSecretPayloadBytes,
  removeSecret,
  SECRET_SHARE_GROUP,
  storeSecret,
} from "../../src/secrets/secret-store.ts";
import { readSecretInput, runSecretsCli } from "../../src/secrets/cli.ts";
import { fetchSharedSecrets } from "../../src/secrets/secret-client.ts";
import { loadNamedSecret, resolveSecretBindings } from "../../src/secrets/secret-bindings.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";

const temporaryDirectories: Array<string> = [];
const openServers: Array<SourceServerHandle> = [];
const runtimes: Array<SourceRuntime> = [];
const SecretManifestReferenceSchema = Schema.Struct({
  secrets: Schema.Array(Schema.Struct({
    name: Schema.String,
    reference: CredentialReference,
  })),
  retiredReferences: Schema.Array(CredentialReference),
});

type SecretManifestReference = typeof SecretManifestReferenceSchema.Type;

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
  readonly sourceHome: string;
  readonly followerHome: string;
  readonly sourceMachine: Layer.Layer<MachineState>;
  readonly followerMachine: Layer.Layer<MachineState>;
  readonly runtime: SourceRuntime;
}

interface RawResponse {
  readonly status: number;
  readonly body: string;
}

type TestPlatform = "linux" | "macos" | "windows";

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const localFileMachineLayer = (
  platform: TestPlatform,
  root: string,
  available = true,
): Layer.Layer<MachineState> => {
  const options = {
    environment: [
      { name: "HOME", value: join(root, "home") },
      { name: "PATH", value: join(root, "bin") },
    ],
    credentialDirectory: join(root, "credentials"),
    credentialAvailable: available,
  };
  switch (platform) {
    case "macos":
      return macosMachineStateLayer(options);
    case "windows":
      return windowsMachineStateLayer(options);
    case "linux":
      return linuxMachineStateLayer(options);
  }
};

const secureTestMachineLayer = (
  layer: Layer.Layer<MachineState>,
): Layer.Layer<MachineState> => layer;

const failingRemovalMachineLayer = (
  layer: Layer.Layer<MachineState>,
): Layer.Layer<MachineState> =>
  Layer.effect(
    MachineState,
    Effect.map(MachineState, (machine) => ({
      ...machine,
      removeCredential: (reference: typeof CredentialReference.Type) =>
        Effect.fail(new CredentialStorageError({
          operation: "remove credential",
          reference: String(reference),
          message: "injected credential removal failure",
        })),
    })),
  ).pipe(Layer.provide(layer));

const machineLayer = (root: string) => {
  const home = join(root, "home");
  const local = localFileMachineLayer("linux", root);
  return {
    home,
    layer: secureTestMachineLayer(local),
  };
};

const fixture = (): Fixture => {
  const root = mkdtempSync(join(tmpdir(), "canonfig-secrets-"));
  temporaryDirectories.push(root);
  const source = machineLayer(join(root, "source"));
  const follower = machineLayer(join(root, "follower"));
  const runtime = ManagedRuntime.make(
    Layer.merge(stateRepositoryLayer(join(root, "source.sqlite")), source.layer),
  );
  runtimes.push(runtime);
  return {
    root,
    sourceHome: source.home,
    followerHome: follower.home,
    sourceMachine: source.layer,
    followerMachine: follower.layer,
    runtime,
  };
};

const group = (name: string) => Schema.decodeUnknownSync(GroupName)(name);

const start = async (
  setup: Fixture,
  hostname = "127.0.0.1",
): Promise<SourceServerHandle> => {
  await setup.runtime.runPromise(Effect.gen(function*() {
    const enrollment = yield* makeEnrollment();
    yield* enrollment.initializeSource();
  }));
  const server = await setup.runtime.runPromise(startSourceServer({ hostname }));
  openServers.push(server);
  return server;
};

const enroll = async (
  setup: Fixture,
  server: SourceServerHandle,
  groups: ReadonlyArray<typeof GroupName.Type>,
): Promise<FollowerEnrollment> => {
  const invitation = await setup.runtime.runPromise(Effect.gen(function*() {
    const enrollment = yield* makeEnrollment();
    return yield* enrollment.createInvitation({
      endpoint: server.endpoint,
      expiresInMilliseconds: 60_000,
      groups,
    });
  }));
  return Effect.runPromise(
    enrollFollower({
      invitation,
      followerName: "Secret Follower",
    }).pipe(Effect.provide(setup.followerMachine)),
  );
};

const runFollower = <Value, Failure>(
  setup: Fixture,
  effect: Effect.Effect<Value, Failure, MachineState>,
): Promise<Value> =>
  Effect.runPromise(effect.pipe(Effect.provide(setup.followerMachine)));

const requestRaw = async (
  setup: Fixture,
  server: SourceServerHandle,
  enrolled: FollowerEnrollment,
  path: string,
): Promise<RawResponse> => {
  const credential = await runFollower(setup, Effect.gen(function*() {
    const machine = yield* MachineState;
    return yield* machine.loadCredential({
      reference: enrolled.credentialReference,
    });
  }));
  const endpoint = new URL(server.endpoint);
  return new Promise<RawResponse>((resolveResponse, rejectResponse) => {
    const request = httpsRequest({
      protocol: "https:",
      hostname: endpoint.hostname.replaceAll("[", "").replaceAll("]", ""),
      port: endpoint.port,
      path,
      method: "GET",
      rejectUnauthorized: false,
      headers: {
        authorization: `Bearer ${Redacted.value(credential)}`,
      },
    }, (response) => {
      const chunks: Array<Buffer> = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolveResponse({
        status: response.statusCode ?? 500,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("error", rejectResponse);
    request.end();
  });
};

const readSecretManifest = async (
  setup: Fixture,
): Promise<SecretManifestReference> =>
  Schema.decodeUnknownSync(SecretManifestReferenceSchema)(
    JSON.parse(
      await readFile(
        join(setup.followerHome, ".canonfig", "secrets.json"),
        "utf8",
      ),
    ),
  );

const storedValue = async (
  setup: Fixture,
  name: string,
): Promise<string | undefined> => {
  try {
    const manifest = await readSecretManifest(setup);
    const entry = manifest.secrets.find((secret) => secret.name === name);
    if (entry === undefined) return undefined;
    const value = await runFollower(setup, Effect.gen(function*() {
      const machine = yield* MachineState;
      return yield* machine.loadCredential({ reference: entry.reference });
    }));
    return Redacted.value(value);
  } catch (cause) {
    if (
      cause instanceof Error
      && "code" in cause
      && String(cause.code) === "ENOENT"
    ) return undefined;
    throw cause;
  }
};

describe("secure secret transfer", () => {
  it("reports safe transport codes without exposing the follower credential", async () => {
    const setup = fixture();
    const server = await start(setup);
    const token = "synthetic-private-token\ninvalid-header";
    const credentialReference = await runFollower(setup, Effect.flatMap(MachineState, (machine) =>
      machine.storeCredential({ name: "invalid-header", value: Redacted.make(token) })));
    const request = { endpoint: server.endpoint, tlsFingerprint: server.fingerprint, credentialReference };

    const headerError = await runFollower(setup, Effect.flip(fetchSharedSecrets(request)));
    expect(headerError).toMatchObject({
      category: "transport", operation: "fetch shared secrets", message: expect.stringContaining("ERR_INVALID_CHAR"),
    });
    expect(JSON.stringify(headerError)).not.toContain("synthetic-private-token");
    expect(String(headerError)).not.toContain("synthetic-private-token");

    await server.close();
    const refused = await runFollower(setup, Effect.flip(fetchSharedSecrets(request)));
    expect(refused).toMatchObject({
      category: "transport", operation: "inspect secret source", message: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it.skipIf(process.platform === "win32").each([false, true])(
    "syncs shared secrets over an on-demand ephemeral SSH tunnel (drop mid-transfer: %s)",
    async (dropSecretTransfer) => {
      const setup = fixture();
      const sourceStatePath = join(setup.sourceHome, ".canonfig", "state.sqlite");
      const source = ManagedRuntime.make(runtimeLayer({ statePath: sourceStatePath }, setup.sourceMachine));
      const followerFolder = join(setup.followerHome, ".canonfig");
      const followerStatePath = join(followerFolder, "state.sqlite");
      const follower = ManagedRuntime.make(runtimeLayer({ statePath: followerStatePath }, setup.followerMachine));
      const sourceCommands = await source.runPromise(createRuntimeCommands({ statePath: sourceStatePath }));
      const followerCommands = await follower.runPromise(createRuntimeCommands({ statePath: followerStatePath }));
      const tunnelDirectory = join(followerFolder, "tunnel");
      await mkdir(tunnelDirectory, { recursive: true });
      let server: SourceServerHandle | undefined;
      try {
        const sourceFolder = join(setup.sourceHome, ".canonfig");
        await source.runPromise(sourceCommands.source.initialize());
        await writeFile(join(sourceFolder, "canonfig.jsonc"), JSON.stringify({ version: 1, profile: { id: "secrets", name: "Secrets" }, harnesses: [] }));
        await writeFile(join(sourceFolder, "AGENTS.md"), "Published instructions.\n");
        await source.runPromise(sourceCommands.source.publish({ reviewer: "test" }));
        await source.runPromise(storeSecret("tunnel-token", "synthetic-shared-value"));
        const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(SecretManifestReferenceSchema))(
          await readFile(join(sourceFolder, "secrets.json"), "utf8"),
        );
        const reference = manifest.secrets[0]?.reference;
        if (reference === undefined) throw new Error("No shared credential was stored");
        let dropConnections = false;
        const { invitation } = await source.runPromise(Effect.gen(function*() {
          const enrollment = yield* makeEnrollment();
          const machine = yield* MachineState;
          const credentials = yield* enrollment.sourceCredentials();
          const started = yield* startSourceServer({ hostname: "127.0.0.1" }).pipe(
            Effect.provideService(MachineState, {
              ...machine,
              loadCredential: (input) => machine.loadCredential(input).pipe(Effect.tap(() =>
                dropConnections && dropSecretTransfer && input.reference === reference
                  ? Effect.promise(() => stopFakeSsh(tunnelDirectory))
                  : Effect.void)),
            }),
          );
          server = started;
          const sshExecutable = yield* Effect.promise(() => fakeSsh(tunnelDirectory));
          const configured = yield* configureTunnel({
            sshHost: "source.example", sshPort: 22, sshUser: "operator",
            sshHostKey: `ssh-ed25519 ${Buffer.alloc(32, 1).toString("base64")}`,
            remoteHost: "127.0.0.1", remotePort: Number(new URL(started.endpoint).port),
            tlsFingerprint: credentials.material.tlsFingerprint,
            sourceFingerprint: credentials.material.source.publicKeyFingerprint,
            stateDirectory: tunnelDirectory, sshExecutable,
          });
          expect(configured.configured).toBe(true);
          const invitation = yield* enrollment.createInvitation({
            endpoint: started.endpoint, expiresInMilliseconds: 60_000, groups: [group(SECRET_SHARE_GROUP)],
          });
          return { invitation };
        }));
        await follower.runPromise(followerCommands.follower.enroll({ invitation, followerName: "Secret Follower", replace: false }));
        dropConnections = true;
        const receipt = { outcome: { outcome: "Converged" } };
        const synchronized = await follower.runPromise(Effect.exit(
          followerCommands.follower.synchronize({ mode: "apply", noInput: true, scheduled: true })));
        if (!dropSecretTransfer) {
          expect(synchronized).toMatchObject({ _tag: "Success", value: receipt });
          expect(await follower.runPromise(listSecrets())).toEqual([{ name: "tunnel-token", origin: "source" }]);
          expect(await readFile(join(followerFolder, "AGENTS.md"), "utf8")).toBe("Published instructions.\n");
        } else {
          if (!Exit.isFailure(synchronized)) throw new Error("Expected shared-secret synchronization to fail");
          const failure = Cause.findErrorOption(synchronized.cause);
          expect(failure._tag).toBe("Some");
          if (failure._tag === "Some") {
            expect(failure.value).toMatchObject({ category: "transport" });
          }
          expect(JSON.stringify(failure)).not.toContain("synthetic-shared-value");
        }
        const invocations = await follower.runPromise(Effect.flatMap(StateRepository, (repository) => repository.listScheduledInvocations()));
        expect(invocations).toMatchObject([{ _tag: dropSecretTransfer ? "Failed" : "Completed" }]);
      } finally {
        await stopFakeSsh(tunnelDirectory);
        await server?.close();
        await follower.dispose();
        await source.dispose();
      }
    },
  );

  it.each(["127.0.0.1", "::1"])("transfers authorized secrets over pinned TLS at %s and removes stale values", async (hostname) => {
    const setup = fixture();
    const secretValue = "github-token-value-that-never-belongs-in-json";
    await setup.runtime.runPromise(storeSecret("github-token", secretValue));
    const server = await start(setup, hostname);
    const enrolled = await enroll(setup, server, [group(SECRET_SHARE_GROUP)]);

    const fetchSecrets = () => runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));
    const [fetched, concurrent] = await Promise.all([fetchSecrets(), fetchSecrets()]);
    expect(concurrent).toEqual(fetched);
    expect(fetched.status).toBe("shared");
    if (fetched.status !== "shared") throw new Error("expected shared secrets");
    expect(fetched.payload.secrets).toEqual([{
      name: "github-token",
      value: secretValue,
    }]);

    await runFollower(setup, applyTransferredSecrets(fetched.payload));
    expect(await storedValue(setup, "github-token")).toBe(secretValue);
    expect(await runFollower(setup, loadSharedSecrets())).toEqual({
      schemaVersion: 1,
      secrets: [],
    });

    const sourceManifest = join(setup.sourceHome, ".canonfig", "secrets.json");
    const followerManifest = join(setup.followerHome, ".canonfig", "secrets.json");
    expect(await readFile(sourceManifest, "utf8")).not.toContain(secretValue);
    expect(await readFile(followerManifest, "utf8")).not.toContain(secretValue);
    if (process.platform !== "win32") {
      expect((await stat(sourceManifest)).mode & 0o777).toBe(0o600);
      expect((await stat(followerManifest)).mode & 0o777).toBe(0o600);
    }

    await setup.runtime.runPromise(removeSecret("github-token"));
    const empty = await runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));
    expect(empty.status).toBe("shared");
    if (empty.status !== "shared") throw new Error("expected shared secrets");
    expect(empty.payload.secrets).toEqual([]);
    await runFollower(setup, applyTransferredSecrets(empty.payload));
    expect(await storedValue(setup, "github-token")).toBeUndefined();
  });

  it("resolves a rotated native reference by symbolic name at launch time", async () => {
    const setup = fixture();
    await runFollower(setup, storeSecret("launcher-token", "old-value"));
    await runFollower(setup, storeSecret("unrelated-token", "must-not-load"));

    const first = await runFollower(
      setup,
      resolveSecretBindings([{ name: "API_TOKEN", secret: "launcher-token" }]),
    );
    expect(first).toEqual([{ name: "API_TOKEN", value: "old-value" }]);

    await runFollower(setup, storeSecret("launcher-token", "new-value"));
    const rotated = await runFollower(
      setup,
      resolveSecretBindings([{ name: "API_TOKEN", secret: "launcher-token" }]),
    );
    expect(rotated).toEqual([{ name: "API_TOKEN", value: "new-value" }]);
  });

  it("normalizes localhost to the canonical loopback address before dialing", async () => {
    const setup = fixture();
    await setup.runtime.runPromise(storeSecret("localhost-token", "loopback-only"));
    const server = await start(setup);
    const enrolled = await enroll(setup, server, [group(SECRET_SHARE_GROUP)]);

    const fetched = await runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint.replace("127.0.0.1", "localhost"),
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));

    expect(fetched.status).toBe("shared");
    if (fetched.status !== "shared") throw new Error("expected shared secrets");
    expect(fetched.payload.secrets).toEqual([{
      name: "localhost-token",
      value: "loopback-only",
    }]);
  });

  it("clears source-owned secrets when the sharing grant disappears", async () => {
    const setup = fixture();
    await setup.runtime.runPromise(storeSecret("revoked-token", "remove-me"));
    const server = await start(setup);
    const enrolled = await enroll(setup, server, [group(SECRET_SHARE_GROUP)]);
    const fetched = await runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));
    if (fetched.status !== "shared") throw new Error("expected shared secrets");
    await runFollower(setup, applyTransferredSecrets(fetched.payload));
    expect(await storedValue(setup, "revoked-token")).toBe("remove-me");

    await setup.runtime.runPromise(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.updateFollowerGroups(enrolled.follower.id, []);
    }));
    const revoked = await runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));

    expect(revoked).toEqual({
      status: "not-shared",
      secrets: ["revoked-token"],
    });
    expect(await storedValue(setup, "revoked-token")).toBeUndefined();
  });

  it("clears source-owned secrets when the follower credential is revoked", async () => {
    const setup = fixture();
    await setup.runtime.runPromise(storeSecret("revoked-device-token", "remove-me-too"));
    const server = await start(setup);
    const enrolled = await enroll(setup, server, [group(SECRET_SHARE_GROUP)]);
    const fetched = await runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));
    if (fetched.status !== "shared") throw new Error("expected shared secrets");
    await runFollower(setup, applyTransferredSecrets(fetched.payload));

    await setup.runtime.runPromise(Effect.gen(function*() {
      const enrollment = yield* makeEnrollment();
      yield* enrollment.revokeFollower(enrolled.follower.id);
    }));
    await expect(
      runFollower(setup, fetchSharedSecrets({
        endpoint: server.endpoint,
        tlsFingerprint: server.fingerprint,
        credentialReference: enrolled.credentialReference,
      })),
    ).rejects.toMatchObject({
      category: "authentication",
      operation: "authenticate secret transfer",
    });
    expect(await storedValue(setup, "revoked-device-token")).toBeUndefined();
  });

  it("does not reveal whether secrets exist to unauthorized followers", async () => {
    const setup = fixture();
    await setup.runtime.runPromise(storeSecret("private-token", "do-not-transfer"));
    const server = await start(setup);
    const enrolled = await enroll(setup, server, []);

    const fetched = await runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));
    const [secretsResponse, missingResponse] = await Promise.all([
      requestRaw(setup, server, enrolled, "/v1/transport/secrets"),
      requestRaw(setup, server, enrolled, "/v1/transport/not-a-route"),
    ]);

    expect(fetched).toEqual({ status: "not-shared", secrets: [] });
    expect(secretsResponse).toEqual(missingResponse);
    await expect(
      access(join(setup.followerHome, ".canonfig", "secrets.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unavailable private credential storage before opening the secret transport", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-secret-preflight-"));
    temporaryDirectories.push(root);
    const fingerprint = Schema.decodeUnknownSync(CertificateFingerprint)(
      "a".repeat(64),
    );
    const reference = Schema.decodeUnknownSync(CredentialReference)(
      `local-file:${join(root, "follower.credential")}`,
    );

    await expect(
      Effect.runPromise(
        fetchSharedSecrets({
          endpoint: "https://127.0.0.1:1",
          tlsFingerprint: fingerprint,
          credentialReference: reference,
          timeoutMilliseconds: 100,
        }).pipe(
          Effect.provide(localFileMachineLayer("linux", root, false)),
        ),
      ),
    ).rejects.toMatchObject({
      category: "storage",
      operation: "fetch shared secrets",
    });
  });

  it("rejects source values that collide with a local secret", async () => {
    const setup = fixture();
    await runFollower(setup, storeSecret("collision", "local-value"));

    await expect(
      runFollower(setup, applyTransferredSecrets({
        schemaVersion: 1,
        secrets: [{ name: "collision", value: "source-value" }],
      })),
    ).rejects.toMatchObject({
      category: "usage",
      operation: "apply transferred secrets",
    });
    expect(await storedValue(setup, "collision")).toBe("local-value");
  });

  it("keeps replaced source credentials tracked until removal can retry", async () => {
    const setup = fixture();
    await runFollower(setup, applyTransferredSecrets({
      schemaVersion: 1,
      secrets: [{ name: "rotated", value: "old-value" }],
    }));
    const oldReference = (await readSecretManifest(setup)).secrets[0]!.reference;
    const failingLayer = failingRemovalMachineLayer(setup.followerMachine);

    await expect(
      Effect.runPromise(
        applyTransferredSecrets({
          schemaVersion: 1,
          secrets: [{ name: "rotated", value: "new-value" }],
        }).pipe(Effect.provide(failingLayer)),
      ),
    ).rejects.toMatchObject({
      category: "storage",
      operation: "replace shared secrets",
    });
    expect((await readSecretManifest(setup)).retiredReferences)
      .toContain(oldReference);

    await runFollower(setup, applyTransferredSecrets({
      schemaVersion: 1,
      secrets: [{ name: "rotated", value: "new-value" }],
    }));
    expect((await readSecretManifest(setup)).retiredReferences).toEqual([]);
    expect(await storedValue(setup, "rotated")).toBe("new-value");
  });

  it("keeps deleted source credentials tracked until removal can retry", async () => {
    const setup = fixture();
    await runFollower(setup, applyTransferredSecrets({
      schemaVersion: 1,
      secrets: [{ name: "deleted", value: "old-value" }],
    }));
    const oldReference = (await readSecretManifest(setup)).secrets[0]!.reference;
    const failingLayer = failingRemovalMachineLayer(setup.followerMachine);

    await expect(
      Effect.runPromise(
        applyTransferredSecrets({
          schemaVersion: 1,
          secrets: [],
        }).pipe(Effect.provide(failingLayer)),
      ),
    ).rejects.toMatchObject({
      category: "storage",
      operation: "replace shared secrets",
    });
    expect((await readSecretManifest(setup)).retiredReferences)
      .toContain(oldReference);

    await runFollower(setup, applyTransferredSecrets({
      schemaVersion: 1,
      secrets: [],
    }));
    expect((await readSecretManifest(setup)).retiredReferences).toEqual([]);
  });

  it("keeps revoked source credentials tracked until removal can retry", async () => {
    const setup = fixture();
    await runFollower(setup, applyTransferredSecrets({
      schemaVersion: 1,
      secrets: [{ name: "grant-revoked", value: "old-value" }],
    }));
    const oldReference = (await readSecretManifest(setup)).secrets[0]!.reference;
    const failingLayer = failingRemovalMachineLayer(setup.followerMachine);

    await expect(
      Effect.runPromise(
        clearTransferredSecrets().pipe(Effect.provide(failingLayer)),
      ),
    ).rejects.toMatchObject({
      category: "storage",
      operation: "clear transferred secrets",
    });
    expect((await readSecretManifest(setup)).retiredReferences)
      .toContain(oldReference);

    await runFollower(setup, clearTransferredSecrets());
    expect((await readSecretManifest(setup)).retiredReferences).toEqual([]);
  });

  it("rejects an encoded payload that would exceed the transport ceiling", async () => {
    const setup = fixture();
    const value = "\u0001".repeat(maximumSecretBytes);
    const accepted: Array<{ readonly name: string; readonly value: string }> = [];
    while (
      new TextEncoder().encode(JSON.stringify({
        schemaVersion: 1,
        secrets: [...accepted, { name: `secret-${accepted.length}`, value }],
      })).byteLength <= maximumSharedSecretPayloadBytes
    ) {
      const secret = { name: `secret-${accepted.length}`, value };
      await setup.runtime.runPromise(storeSecret(secret.name, secret.value));
      accepted.push(secret);
    }

    await expect(
      setup.runtime.runPromise(storeSecret(`secret-${accepted.length}`, value)),
    ).rejects.toMatchObject({
      category: "usage",
      operation: "store secret",
    });
  });

  it("rejects unavailable private credential storage on every platform seam", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-secret-policy-"));
    temporaryDirectories.push(root);

    for (const platform of ["linux", "macos", "windows"] as const) {
      await expect(
        Effect.runPromise(
          storeSecret("blocked", "never-write-when-unavailable").pipe(
            Effect.provide(localFileMachineLayer(platform, join(root, platform), false)),
          ),
        ),
      ).rejects.toMatchObject({
        category: "storage",
        operation: "store secret",
      });
    }
  });

  it("enforces the secret limit in UTF-8 bytes", async () => {
    const setup = fixture();
    const oversized = "é".repeat(Math.floor(maximumSecretBytes / 2) + 1);

    await expect(
      setup.runtime.runPromise(storeSecret("oversized", oversized)),
    ).rejects.toMatchObject({
      category: "usage",
      operation: "validate secret value",
    });
  });
});

interface RecordedOutput {
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
}

const recordingIo = () => {
  const output: RecordedOutput = { stdout: "", stderr: "", exitCode: undefined };
  return {
    output,
    io: {
      writeStdout: (text: string) => {
        output.stdout += text;
      },
      writeStderr: (text: string) => {
        output.stderr += text;
      },
      setExitCode: (exitCode: number) => {
        output.exitCode = exitCode;
      },
    },
  };
};

const pipedInput = (bytes: string): PassThrough => {
  const input = new PassThrough();
  input.end(Buffer.from(bytes, "utf8"));
  return input;
};

const terminalInput = () => {
  const rawModes: Array<boolean> = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode);
    },
  });
  return { input, rawModes };
};

const failingCredentialStore = new HumanActionRequiredError({
  action: "unlock Linux credential storage",
  recovery: "run the fixture unlock command in this session",
});

describe("secret input", () => {
  it("keeps piped trailing newlines byte for byte from secrets set to the follower", async () => {
    const setup = fixture();
    const values = { "double-newline": "X\n\n", "crlf-ending": "line\r\n" };
    for (const [name, value] of Object.entries(values)) {
      const { io, output } = recordingIo();
      await setup.runtime.runPromise(runSecretsCli(["set", name], io, pipedInput(value)));
      expect(output, output.stderr).toMatchObject({ exitCode: 0 });
    }
    const server = await start(setup);
    const enrolled = await enroll(setup, server, [group(SECRET_SHARE_GROUP)]);
    const fetched = await runFollower(setup, fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }));
    if (fetched.status !== "shared") throw new Error("expected shared secrets");
    expect(Object.fromEntries(fetched.payload.secrets.map((secret) => [secret.name, secret.value])))
      .toEqual(values);

    await runFollower(setup, applyTransferredSecrets(fetched.payload));
    expect(await storedValue(setup, "double-newline")).toBe("X\n\n");
    expect(await storedValue(setup, "crlf-ending")).toBe("line\r\n");
  });

  it("hides terminal entry and drops only the Enter that ends it", async () => {
    const { input, rawModes } = terminalInput();
    const { io, output } = recordingIo();
    const read = Effect.runPromise(readSecretInput("api-token", input, io.writeStderr));
    // Backspace erases the whole two-byte character, not one byte of it.
    input.write(Buffer.from(" a\u00e9\u007fb \r\n", "utf8"));

    expect(await read).toBe(" ab ");
    expect(rawModes).toEqual([true, false]);
    expect(output.stderr).toBe("Secret for api-token (input hidden): \n");
  });

  it("treats terminal Ctrl-C as an interrupt and Ctrl-D on empty entry as a cancel", async () => {
    const interrupted = terminalInput();
    const interruptedRead = Effect.runPromiseExit(
      readSecretInput("api-token", interrupted.input, () => undefined),
    );
    interrupted.input.write("abc\u0003");
    const interruptedExit = await interruptedRead;
    expect(Exit.isFailure(interruptedExit) && Cause.hasInterruptsOnly(interruptedExit.cause))
      .toBe(true);
    expect(interrupted.rawModes).toEqual([true, false]);

    const cancelled = terminalInput();
    const cancelledRead = Effect.runPromise(
      readSecretInput("api-token", cancelled.input, () => undefined),
    );
    cancelled.input.write("\u0004");
    await expect(cancelledRead).rejects.toMatchObject({
      category: "usage",
      message: "secrets set was cancelled: no secret was entered",
    });
    expect(cancelled.rawModes).toEqual([true, false]);
  });

  it("bounds a piped read by EOF time and by size", async () => {
    // A real, deliberately short timer: the bound under test is wall-clock
    // time spent waiting for the producer to close the pipe.
    const open = new PassThrough();
    open.write("partial");
    await expect(Effect.runPromise(
      readSecretInput("api-token", open, () => undefined, { timeoutMilliseconds: 20 }),
    )).rejects.toMatchObject({
      category: "usage",
      message:
        "secrets set timed out after 0.02 s waiting for end of input on stdin; pipe the secret and close the pipe (printf '%s' \"$VALUE\" | canonfig secrets set api-token)",
    });

    // Still open and under the default 10 s bound: only the size can end it.
    const oversized = new PassThrough();
    const read = Effect.runPromise(readSecretInput("api-token", oversized, () => undefined));
    oversized.write(Buffer.alloc(maximumSecretBytes + 1, 0x61));
    await expect(read).rejects.toMatchObject({
      category: "usage",
      message: expect.stringContaining(`exceeds the ${maximumSecretBytes} byte limit`),
    });
  });
});

describe("local credential-store failures", () => {
  it("reports a native store failure as local storage with its recovery", async () => {
    const setup = fixture();
    const server = await start(setup);
    const enrolled = await enroll(setup, server, [group(SECRET_SHARE_GROUP)]);
    const locked = Layer.effect(
      MachineState,
      Effect.map(MachineState, (machine) => ({
        ...machine,
        loadCredential: () => Effect.fail(failingCredentialStore),
        storeCredential: () => Effect.fail(failingCredentialStore),
      })),
    ).pipe(Layer.provide(setup.followerMachine));
    const detail =
      "unlock Linux credential storage: run the fixture unlock command in this session";

    await expect(Effect.runPromise(fetchSharedSecrets({
      endpoint: server.endpoint,
      tlsFingerprint: server.fingerprint,
      credentialReference: enrolled.credentialReference,
    }).pipe(Effect.provide(locked)))).rejects.toMatchObject({
      category: "storage",
      message: expect.stringContaining(detail),
    });
    await expect(Effect.runPromise(
      storeSecret("api-token", "never-in-a-message").pipe(Effect.provide(locked)),
    )).rejects.toMatchObject({
      category: "storage",
      message: `secure credential storage is unavailable: ${detail}`,
    });
  });
});

describe("canonical secrets CLI envelopes", () => {
  it("uses the documented success schema without exposing secret values", async () => {
    const setup = fixture();
    const { io, output } = recordingIo();
    await setup.runtime.runPromise(runSecretsCli(["list", "--json"], io));
    expect(output.exitCode).toBe(0);
    expect(output.stderr).toBe("");
    expect(JSON.parse(output.stdout)).toMatchObject({ schema: "canonfig.cli/v1", command: "secrets.list", status: "success", exitCode: 0 });
  });

  it.each(["json", "human"])("renders usage failures consistently in %s", async (format) => {
    const setup = fixture();
    const { io, output } = recordingIo();
    await setup.runtime.runPromise(runSecretsCli(["bogus", ...(format === "json" ? ["--json"] : [])], io));
    expect(output.exitCode).toBe(2);
    expect(output.stdout).toBe("");
    if (format === "json") expect(JSON.parse(output.stderr)).toMatchObject({ schema: "canonfig.cli/v1", command: "secrets.bogus", status: "error", exitCode: 2 });
    else expect(output.stderr).toContain("exit 2:");
  });
});


it("refuses a local overwrite of a Source-owned name without blocking later transfers", async () => {
  const setup = fixture();
  await runFollower(setup, applyTransferredSecrets({ schemaVersion: 1, secrets: [
    { name: "API_TOKEN", value: "source-first" }, { name: "multi.line", value: "other-first" },
  ] }));
  const before = await readSecretManifest(setup);
  await expect(runFollower(setup, storeSecret("API_TOKEN", "local-override"))).rejects.toMatchObject({
    category: "usage", operation: "store secret",
    message: "Secret API_TOKEN is Source-owned. Update it on the Source, or use a different local name; it has not been changed.",
  });
  for (const format of ["human", "json"]) {
    const { io, output } = recordingIo();
    await runFollower(setup, runSecretsCli(["set", "API_TOKEN", ...(format === "json" ? ["--json"] : [])], io, pipedInput("local-override")));
    expect(output.exitCode).toBe(2);
    expect(output.stdout).toBe("");
    expect(output.stderr).toContain("Source-owned");
    expect(output.stderr).not.toContain("local-override");
    if (format === "json") expect(JSON.parse(output.stderr)).toMatchObject({ command: "secrets.set", exitCode: 2 });
  }
  expect(await readSecretManifest(setup)).toEqual(before);
  expect(await storedValue(setup, "API_TOKEN")).toBe("source-first");
  await runFollower(setup, applyTransferredSecrets({ schemaVersion: 1, secrets: [
    { name: "API_TOKEN", value: "source-next" }, { name: "multi.line", value: "other-next" },
  ] }));
  expect(await storedValue(setup, "API_TOKEN")).toBe("source-next");
  expect(await storedValue(setup, "multi.line")).toBe("other-next");
  await runFollower(setup, storeSecret("local-name", "first"));
  await runFollower(setup, storeSecret("local-name", "second"));
  expect(await storedValue(setup, "local-name")).toBe("second");
});

it("gives explicit recovery for an existing local/source name collision", async () => {
  const setup = fixture();
  await runFollower(setup, storeSecret("collision", "local-value"));
  const transferred = { schemaVersion: 1 as const, secrets: [{ name: "collision", value: "source-value" }] };
  await expect(runFollower(setup, applyTransferredSecrets(transferred))).rejects.toMatchObject({
    category: "usage", message: expect.stringContaining("canonfig secrets remove <name>"),
  });
  expect(await storedValue(setup, "collision")).toBe("local-value");
  await runFollower(setup, removeSecret("collision"));
  await runFollower(setup, applyTransferredSecrets(transferred));
  expect(await storedValue(setup, "collision")).toBe("source-value");
});


it("excludes a concurrent local write while a Source transfer owns the manifest lock", async () => {
  const setup = fixture();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let paused = false;
  const delayed = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    storeCredential: (input: Parameters<typeof machine.storeCredential>[0]) => {
      if (paused) return machine.storeCredential(input);
      paused = true;
      reached.resolve();
      return Effect.promise(() => release.promise).pipe(Effect.flatMap(() => machine.storeCredential(input)));
    },
  }))).pipe(Layer.provide(setup.followerMachine));
  const transfer = Effect.runPromise(applyTransferredSecrets({ schemaVersion: 1, secrets: [
    { name: "race-name", value: "source-value" }, { name: "other-name", value: "other-value" },
  ] }).pipe(Effect.provide(delayed)));
  await reached.promise;
  try {
    await expect(runFollower(setup, storeSecret("race-name", "local-value"))).rejects.toMatchObject({
      category: "storage", message: expect.stringContaining("Another secret operation is in progress"),
    });
    await expect(runFollower(setup, removeSecret("race-name"))).rejects.toMatchObject({ category: "storage" });
  } finally { release.resolve(); await transfer; }
  expect(await storedValue(setup, "race-name")).toBe("source-value");
  expect(await storedValue(setup, "other-name")).toBe("other-value");
  await expect(runFollower(setup, storeSecret("race-name", "local-value"))).rejects.toMatchObject({ category: "usage" });
  await runFollower(setup, storeSecret("independent", "local-value"));
  expect(await storedValue(setup, "independent")).toBe("local-value");
});

it.each(["local", "source"] as const)("preserves active %s credentials after unconfirmed manifest publication", async(origin)=>{
  const setup=fixture();
  let unconfirmed=false;
  const published=Layer.effect(MachineState,Effect.map(MachineState,machine=>({
    ...machine,
    atomicWrite:(input:Parameters<typeof machine.atomicWrite>[0])=>machine.atomicWrite(input).pipe(
      Effect.flatMap(()=>{
        if(unconfirmed||!input.path.absolute.endsWith("secrets.json"))return Effect.void;
        unconfirmed=true;
        return Effect.fail(new UnconfirmedPublicationError({path:input.path.absolute,state:"in-place",
          published:{dev:1n,ino:1n},message:"directory flush failed after publication"}));
      }),
    ),
  }))).pipe(Layer.provide(setup.followerMachine));
  const operation=origin==="local"?storeSecret("published","retained-value"):applyTransferredSecrets({
    schemaVersion:1,secrets:[{name:"published",value:"retained-value"}],
  });
  await expect(Effect.runPromise(operation.pipe(Effect.provide(published)))).rejects.toMatchObject({category:"storage"});
  expect(await storedValue(setup,"published")).toBe("retained-value");
  const recovered=await runFollower(setup,loadSharedSecrets());
  expect(recovered.secrets).toEqual(origin==="local"?[{name:"published",value:"retained-value"}]:[]);
  expect(await storedValue(setup,"published")).toBe("retained-value");
  await expect(access(join(setup.followerHome,".canonfig","secrets-transaction.json"))).rejects.toMatchObject({code:"ENOENT"});
});

it("retains credential ownership when an unconfirmed manifest disappears", async () => {
  const setup = fixture();
  let created: typeof CredentialReference.Type | undefined;
  const replaced = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    storeCredential: (input: Parameters<typeof machine.storeCredential>[0]) =>
      machine.storeCredential(input).pipe(Effect.tap((reference) => Effect.sync(() => { created = reference; }))),
    atomicWrite: (input: Parameters<typeof machine.atomicWrite>[0]) => machine.atomicWrite(input).pipe(
      Effect.flatMap((published) => input.path.absolute.endsWith("secrets.json")
        ? Effect.promise(() => rm(input.path.absolute)).pipe(Effect.andThen(Effect.fail(
          new UnconfirmedPublicationError({
            path: input.path.absolute, state: "replaced", published, message: "published name disappeared",
          }),
        )))
        : Effect.void),
    ),
  }))).pipe(Layer.provide(setup.followerMachine));
  await expect(Effect.runPromise(storeSecret("uncertain", "retained-value").pipe(Effect.provide(replaced))))
    .rejects.toMatchObject({ publication: "published-unconfirmed" });
  await expect(runFollower(setup, storeSecret("other", "new-value")))
    .rejects.toMatchObject({ message: expect.stringContaining("manifest disappeared") });
  if (created === undefined) throw new Error("the fixture did not create its credential");
  const reference = created;
  expect(await runFollower(setup, Effect.flatMap(MachineState, (machine) =>
    machine.loadCredential({ reference }).pipe(Effect.map(Redacted.value))))).toBe("retained-value");
  await access(join(setup.followerHome, ".canonfig", "secrets-transaction.json"));
});

it("records native item ownership before a credential write can lose its reference",async()=>{
  const setup=fixture();
  let credentialName="";
  const interrupted=Layer.effect(MachineState,Effect.map(MachineState,machine=>({
    ...machine,
    storeCredential:(input:Parameters<typeof machine.storeCredential>[0])=>Effect.gen(function*(){
      credentialName=input.name;
      const text=yield* Effect.promise(()=>readFile(join(setup.followerHome,".canonfig","secrets-transaction.json"),"utf8"));
      const journal=JSON.parse(text);
      expect(journal.state).toMatchObject({_tag:"Storing",credentialName});
      yield* machine.storeCredential(input);
      return yield* Effect.fail(new CredentialStorageError({operation:"store credential",
        reference:credentialName,message:"provider lost response after write"}));
    }),
  }))).pipe(Layer.provide(setup.followerMachine));
  await expect(Effect.runPromise(storeSecret("interrupted","retained-value").pipe(Effect.provide(interrupted)))).rejects.toMatchObject({category:"storage"});
  await expect(runFollower(setup,storeSecret("other","new-value"))).rejects.toMatchObject({
    category:"state",message:expect.stringContaining(credentialName),
  });
});


it("honors a manifest lock held by another Node process and permits retry after release", async () => {
  const setup = fixture();
  await runFollower(setup, storeSecret("existing", "preserved"));
  const module = pathToFileURL(resolve(import.meta.dirname, "../../src/synchronization/run-lock.ts")).href;
  const manifest = join(setup.followerHome, ".canonfig", "secrets.json");
  const code = `import { Effect } from "effect"; import { withRunLock } from ${JSON.stringify(module)};
    await Effect.runPromise(withRunLock(${JSON.stringify(manifest)}, "test holder", Effect.promise(() => new Promise(resolve => {
      process.stdin.resume(); process.stdin.on("end", resolve); process.stdout.write("LOCKED\\n");
    }))));`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
    cwd: resolve(import.meta.dirname, "../.."), stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = ""; child.stderr.on("data", (data) => { stderr += data.toString(); });
  const exited = once(child, "exit");
  try {
    await new Promise<void>((resolveReady, reject) => {
      const timer = setTimeout(() => reject(new Error("Manifest lock fixture timed out")), 10000);
      child.stdout.on("data", (data) => { if (data.toString().includes("LOCKED")) { clearTimeout(timer); resolveReady(); } });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(stderr || "Lock holder exited before readiness")); });
    });
    const before = await readSecretManifest(setup);
    await expect(runFollower(setup, storeSecret("existing", "overwrite"))).rejects.toMatchObject({ category: "storage" });
    expect(await readSecretManifest(setup)).toEqual(before);
    expect(await storedValue(setup, "existing")).toBe("preserved");
  } finally { child.stdin.end(); await exited; }
  await runFollower(setup, storeSecret("existing", "retried"));
  expect(await storedValue(setup, "existing")).toBe("retried");
});

it("recovers cleanly when the first secret manifest publish fails before writing secrets.json", async () => {
  const setup = fixture();
  let created: typeof CredentialReference.Type | undefined;
  const failingPublish = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    storeCredential: (input: Parameters<typeof machine.storeCredential>[0]) =>
      machine.storeCredential(input).pipe(Effect.tap((reference) => Effect.sync(() => { created = reference; }))),
    atomicWrite: (input: Parameters<typeof machine.atomicWrite>[0]) =>
      input.path.absolute.endsWith("secrets.json")
        ? Effect.fail(new MachineFilesystemError({
          operation: "atomicWrite",
          path: input.path.absolute,
          message: "simulated disk-full error before manifest rename",
        }))
        : machine.atomicWrite(input),
  }))).pipe(Layer.provide(setup.followerMachine));

  await expect(Effect.runPromise(storeSecret("first", "secret-v1").pipe(Effect.provide(failingPublish))))
    .rejects.toMatchObject({ category: "storage", publication: "not-published" });
  expect(created).toBeDefined();
  await expect(access(join(setup.followerHome, ".canonfig", "secrets.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(join(setup.followerHome, ".canonfig", "secrets-transaction.json"))).rejects.toMatchObject({ code: "ENOENT" });

  // Retry succeeds cleanly without getting bricked by a missing manifest.
  await runFollower(setup, storeSecret("first", "secret-v2"));
  expect(await storedValue(setup, "first")).toBe("secret-v2");
  if (created !== undefined) {
    const orphaned = created;
    await expect(runFollower(setup, Effect.flatMap(MachineState, (machine) =>
      machine.loadCredential({ reference: orphaned })))).rejects.toBeDefined();
  }
});

it("recovers a Publishing journal with an empty previous manifest when secrets.json never existed, but refuses when previous was non-empty", async () => {
  const setup = fixture();
  const txPath = join(setup.followerHome, ".canonfig", "secrets-transaction.json");
  await mkdir(join(setup.followerHome, ".canonfig"), { recursive: true });
  const emptyPrevTx = {
    version: 1,
    state: {
      _tag: "Publishing",
      previous: { schemaVersion: 1, secrets: [], retiredReferences: [] },
      created: [],
      next: { schemaVersion: 1, secrets: [], retiredReferences: [] },
    },
  };
  await writeFile(txPath, `${JSON.stringify(emptyPrevTx, null, 2)}\n`);
  await runFollower(setup, storeSecret("recovered", "ok"));
  expect(await storedValue(setup, "recovered")).toBe("ok");
  await expect(access(txPath)).rejects.toMatchObject({ code: "ENOENT" });

  const setupNonEmpty = fixture();
  await runFollower(setupNonEmpty, storeSecret("existing", "keep"));
  const before = await readSecretManifest(setupNonEmpty);
  await rm(join(setupNonEmpty.followerHome, ".canonfig", "secrets.json"));
  const nonEmptyPrevTx = {
    version: 1,
    state: {
      _tag: "Publishing",
      previous: {
        schemaVersion: 1,
        secrets: before.secrets.map((entry) => ({
          name: entry.name,
          reference: entry.reference,
          origin: "local",
        })),
        retiredReferences: [],
      },
      created: [],
      next: { schemaVersion: 1, secrets: [], retiredReferences: [] },
    },
  };
  await writeFile(
    join(setupNonEmpty.followerHome, ".canonfig", "secrets-transaction.json"),
    `${JSON.stringify(nonEmptyPrevTx, null, 2)}\n`,
  );
  await expect(runFollower(setupNonEmpty, storeSecret("other", "new")))
    .rejects.toMatchObject({ message: expect.stringContaining("manifest disappeared") });
});

it("rejects storing a 129th secret before creating a transaction journal or credential", async () => {
  const setup = fixture();
  const initialSecrets = Array.from({ length: 127 }, (_, index) => ({
    name: `secret-${index}`,
    value: `value-${index}`,
  }));
  await runFollower(setup, applyTransferredSecrets({ schemaVersion: 1, secrets: initialSecrets }));
  await runFollower(setup, storeSecret("local-127", "local-value"));
  const manifestBefore = await readSecretManifest(setup);
  expect(manifestBefore.secrets).toHaveLength(128);

  await expect(runFollower(setup, storeSecret("secret-128", "overflow")))
    .rejects.toMatchObject({ category: "usage", message: expect.stringContaining("128") });
  await expect(access(join(setup.followerHome, ".canonfig", "secrets-transaction.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readSecretManifest(setup)).secrets).toHaveLength(128);

  await runFollower(setup, storeSecret("local-127", "updated-local"));
  expect(await storedValue(setup, "local-127")).toBe("updated-local");

  // Combined local + transferred secrets exceeding 128 must fail before creating a transaction or credentials.
  const combined = fixture();
  await runFollower(combined, storeSecret("local-a", "a"));
  await runFollower(combined, storeSecret("local-b", "b"));
  const transferred127 = Array.from({ length: 127 }, (_, index) => ({
    name: `transferred-${index}`,
    value: `value-${index}`,
  }));
  await expect(runFollower(combined, applyTransferredSecrets({ schemaVersion: 1, secrets: transferred127 })))
    .rejects.toMatchObject({ category: "usage", message: expect.stringContaining("128") });
  await expect(access(join(combined.followerHome, ".canonfig", "secrets-transaction.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readSecretManifest(combined)).secrets.map((entry) => entry.name)).toEqual(["local-a", "local-b"]);

  // A single batch over 128 fails at decode before touching secrets-transaction.json or secrets.json.
  const fresh = fixture();
  const oversizedBatch = Array.from({ length: 129 }, (_, index) => ({
    name: `batch-${index}`,
    value: `value-${index}`,
  }));
  await expect(runFollower(fresh, applyTransferredSecrets({ schemaVersion: 1, secrets: oversizedBatch })))
    .rejects.toMatchObject({ category: "transport" });
  await expect(access(join(fresh.followerHome, ".canonfig", "secrets-transaction.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(join(fresh.followerHome, ".canonfig", "secrets.json"))).rejects.toMatchObject({ code: "ENOENT" });
}, 30_000);

it("retries resolveSecretBindings and loadNamedSecret across concurrent secret rotation and stops on unchanged or bounded failures", async () => {
  const setup = fixture();
  await runFollower(setup, storeSecret("api-key", "value-v1"));
  const initialRef = (await readSecretManifest(setup)).secrets[0]!.reference;

  let rotatedOnce = false;
  const rotatingLayer = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    loadCredential: (input: Parameters<typeof machine.loadCredential>[0]) => {
      if (!rotatedOnce && input.reference === initialRef) {
        rotatedOnce = true;
        return storeSecret("api-key", "value-v2").pipe(
          Effect.provideService(MachineState, machine),
          Effect.andThen(machine.loadCredential(input)),
        );
      }
      return machine.loadCredential(input);
    },
  }))).pipe(Layer.provide(setup.followerMachine));

  const resolved = await Effect.runPromise(
    resolveSecretBindings([{ name: "API_TOKEN", secret: "api-key" }]).pipe(Effect.provide(rotatingLayer)),
  );
  expect(resolved).toEqual([{ name: "API_TOKEN", value: "value-v2" }]);

  const v2Ref = (await readSecretManifest(setup)).secrets[0]!.reference;
  let rotatedNamed = false;
  const rotatingNamedLayer = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    loadCredential: (input: Parameters<typeof machine.loadCredential>[0]) => {
      if (!rotatedNamed && input.reference === v2Ref) {
        rotatedNamed = true;
        return storeSecret("api-key", "value-v3").pipe(
          Effect.provideService(MachineState, machine),
          Effect.andThen(machine.loadCredential(input)),
        );
      }
      return machine.loadCredential(input);
    },
  }))).pipe(Layer.provide(setup.followerMachine));

  const loaded = await Effect.runPromise(loadNamedSecret("api-key").pipe(Effect.provide(rotatingNamedLayer)));
  expect(loaded !== undefined ? Redacted.value(loaded) : undefined).toBe("value-v3");

  let unchangedAttempts = 0;
  const lockedLayer = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    loadCredential: (input: Parameters<typeof machine.loadCredential>[0]) => Effect.sync(() => {
      unchangedAttempts += 1;
    }).pipe(Effect.andThen(Effect.fail(new CredentialStorageError({
      operation: "load credential",
      reference: input.reference,
      message: "keychain locked",
    })))),
  }))).pipe(Layer.provide(setup.followerMachine));

  await expect(Effect.runPromise(
    resolveSecretBindings([{ name: "API_TOKEN", secret: "api-key" }]).pipe(Effect.provide(lockedLayer)),
  )).rejects.toMatchObject({ category: "storage", message: expect.stringContaining("binding API_TOKEN") });
  expect(unchangedAttempts).toBe(1);

  let removedDuringLoad = false;
  const removingLayer = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    loadCredential: (input: Parameters<typeof machine.loadCredential>[0]) => {
      if (!removedDuringLoad) {
        removedDuringLoad = true;
        return removeSecret("api-key").pipe(
          Effect.provideService(MachineState, machine),
          Effect.andThen(machine.loadCredential(input)),
        );
      }
      return machine.loadCredential(input);
    },
  }))).pipe(Layer.provide(setup.followerMachine));

  await expect(Effect.runPromise(
    resolveSecretBindings([{ name: "API_TOKEN", secret: "api-key" }]).pipe(Effect.provide(removingLayer)),
  )).rejects.toMatchObject({ category: "usage", message: expect.stringContaining("unknown secret for binding API_TOKEN") });

  await runFollower(setup, storeSecret("churn", "v0"));
  let churnCount = 0;
  const churningLayer = Layer.effect(MachineState, Effect.map(MachineState, (machine) => ({
    ...machine,
    loadCredential: (input: Parameters<typeof machine.loadCredential>[0]) => {
      churnCount += 1;
      return storeSecret("churn", `v${churnCount}`).pipe(
        Effect.provideService(MachineState, machine),
        Effect.andThen(machine.loadCredential(input)),
      );
    },
  }))).pipe(Layer.provide(setup.followerMachine));

  await expect(Effect.runPromise(
    resolveSecretBindings([{ name: "CHURN_TOKEN", secret: "churn" }]).pipe(Effect.provide(churningLayer)),
  )).rejects.toMatchObject({ category: "storage", message: expect.stringContaining("binding CHURN_TOKEN") });
  expect(churnCount).toBe(4);
});
