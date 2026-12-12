import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, Redacted, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { CredentialReference } from "../../src/domain/brand.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { windowsMachineStateLayer, windowsPowerShellExecutable } from "../../src/machine/windows.layer.ts";
import { CredentialStorageError } from "../../src/machine/machine-state.errors.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import { applyTransferredSecrets } from "../../src/secrets/secret-store.ts";

const ManifestSchema = Schema.Struct({
  secrets: Schema.Array(Schema.Struct({
    name: Schema.String,
    reference: CredentialReference,
  })),
  retiredReferences: Schema.Array(CredentialReference),
});

const readManifest = async (home: string) =>
  Schema.decodeUnknownSync(ManifestSchema)(
    JSON.parse(
      await readFile(join(home, ".canonfig", "secrets.json"), "utf8"),
    ),
  );

describe("shared-secret cleanup retry", () => {
  it("does not create another credential while retired cleanup is blocked", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-secret-retry-"));
    const home = join(root, "home");
    const secure = linuxMachineStateLayer({
      environment: [
        { name: "HOME", value: home },
        { name: "PATH", value: join(root, "bin") },
      ],
      credentialDirectory: join(root, "credentials"),
    });
    let credentialWrites = 0;
    const blocked = Layer.effect(
      MachineState,
      Effect.map(MachineState, (machine) => ({
        ...machine,
        storeCredential: (input: Parameters<typeof machine.storeCredential>[0]) =>
          machine.storeCredential(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                credentialWrites += 1;
              })
            ),
          ),
        removeCredential: (reference: typeof CredentialReference.Type) =>
          Effect.fail(new CredentialStorageError({
            operation: "remove credential",
            reference: String(reference),
            message: "injected persistent removal failure",
          })),
      })),
    ).pipe(Layer.provide(secure));

    try {
      await Effect.runPromise(
        applyTransferredSecrets({
          schemaVersion: 1,
          secrets: [{ name: "rotated", value: "first" }],
        }).pipe(Effect.provide(secure)),
      );

      await expect(
        Effect.runPromise(
          applyTransferredSecrets({
            schemaVersion: 1,
            secrets: [{ name: "rotated", value: "second" }],
          }).pipe(Effect.provide(blocked)),
        ),
      ).rejects.toMatchObject({
        category: "storage",
        operation: "replace shared secrets",
      });
      const afterFirstFailure = await readManifest(home);
      const activeReference = afterFirstFailure.secrets[0]!.reference;
      expect(credentialWrites).toBe(1);
      expect(afterFirstFailure.retiredReferences).toHaveLength(1);

      await expect(
        Effect.runPromise(
          applyTransferredSecrets({
            schemaVersion: 1,
            secrets: [{ name: "rotated", value: "third" }],
          }).pipe(Effect.provide(blocked)),
        ),
      ).rejects.toMatchObject({
        category: "storage",
        operation: "clean retired secrets",
      });
      const afterSecondFailure = await readManifest(home);
      expect(credentialWrites).toBe(1);
      expect(afterSecondFailure.secrets[0]!.reference).toBe(activeReference);
      expect(afterSecondFailure.retiredReferences).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes bounded standard input through the machine process boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-process-input-"));
    const layer = linuxMachineStateLayer({
      environment: [
        { name: "HOME", value: join(root, "home") },
        { name: "PATH", value: process.env.PATH ?? "" },
      ],
      credentialDirectory: join(root, "credentials"),
    });
    const input = "bounded-standard-input";

    try {
      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const executable = yield* machine.normalizePath({
            path: process.execPath,
          });
          return yield* machine.runProcess({
            executable,
            arguments: [
              "-e",
              "process.stdin.pipe(process.stdout)",
            ],
            standardInput: new TextEncoder().encode(input),
            timeoutMilliseconds: 5_000,
            maximumOutputBytes: 4_096,
          });
        }).pipe(Effect.provide(layer)),
      );

      expect(result.exitCode).toBe(0);
      expect(Buffer.from(result.standardOutput).toString("utf8")).toBe(input);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects oversized standard input before starting a process", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-process-limit-"));
    const layer = linuxMachineStateLayer({
      environment: [
        { name: "HOME", value: join(root, "home") },
        { name: "PATH", value: process.env.PATH ?? "" },
      ],
      credentialDirectory: join(root, "credentials"),
    });

    try {
      await expect(
        Effect.runPromise(
          Effect.gen(function*() {
            const machine = yield* MachineState;
            const executable = yield* machine.normalizePath({
              path: process.execPath,
            });
            return yield* machine.runProcess({
              executable,
              arguments: ["-e", "process.exit(0)"],
              standardInput: new Uint8Array(64 * 1024 + 1),
              timeoutMilliseconds: 5_000,
              maximumOutputBytes: 4_096,
            });
          }).pipe(Effect.provide(layer)),
        ),
      ).rejects.toMatchObject({
        _tag: "ProcessStartError",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")(
    "decodes multibyte Windows standard input as UTF-8",
    async () => {
      const secret = "é🔐-windows-round-trip";
      const layer = windowsMachineStateLayer();
      const powershell = windowsPowerShellExecutable();
      const script = [
        "$ErrorActionPreference='Stop'",
        "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)",
        "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
        "$value=[Console]::In.ReadToEnd()",
        "[Console]::Out.Write($value)",
      ].join(";");

      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const executable = yield* machine.normalizePath({ path: powershell });
          return yield* machine.runProcess({
            executable,
            arguments: [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              script,
            ],
            standardInput: new TextEncoder().encode(secret),
            timeoutMilliseconds: 5_000,
            maximumOutputBytes: 4_096,
          });
        }).pipe(Effect.provide(layer)),
      );

      expect(result.exitCode).toBe(0);
      expect(Buffer.from(result.standardOutput).toString("utf8")).toBe(secret);
      expect(Buffer.from(result.standardError).toString("utf8")).toBe("");
    },
  );
});

describe("Windows private outside-folder credential contract", () => {
  it.runIf(process.platform === "win32").each([
    { label: "ASCII", secret: "native-vault-fixture" },
    { label: "Unicode", secret: "é🔐日本語-native-vault" },
    { label: "BOM", secret: "\uFEFFnative-vault" },
    { label: "16KiB ASCII", secret: "x".repeat(16_384) },
    { label: "16KiB Unicode", secret: "é🔐\n".repeat(2340) + "tail" },
    { label: "quoted multiline", secret: "quote \"; slash \\ and newline\nsecond line\n" },
  ])("round-trips and removes $label through private Windows credentials", async ({ secret }) => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-win-cred-"));
    const name = `canonfig-cred-test-${randomUUID()}`;
    const layer = windowsMachineStateLayer({ credentialDirectory: join(root, "credentials") });
    try {
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const stored = yield* machine.storeCredential({ name, value: Redacted.make(secret) });
        const loaded = yield* machine.loadCredential({ reference: stored });
        expect(Redacted.value(loaded)).toBe(secret);
        yield* machine.removeCredential(stored);
        const missing = yield* machine.loadCredential({ reference: stored }).pipe(Effect.exit);
        expect(missing._tag).toBe("Failure");
      }).pipe(Effect.provide(layer)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
