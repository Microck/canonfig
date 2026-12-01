import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";
import { Cause, Effect, Fiber, Layer, Redacted } from "effect";
import { openAnchoredDirectory } from "../src/machine/anchored-directory.ts";
import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { MachineState } from "../src/machine/machine-state.service.ts";
import { makeWindowsAclWorker, windowsAclWorkerModules, windowsAclWorkerScript } from "../src/machine/windows-acl-worker.ts";
import { readWindowsCredential, windowsCredentialReader, windowsCredentialAssemblyScript, windowsCredentialNativeSource, windowsPowerShellExecutable } from "../src/machine/windows-credentials.ts";
import { ActionId, ResourceId, RunId, resourcesOwner, surfaceResourceId } from "../src/domain/brand.ts";
import { CredentialStorageError } from "../src/machine/machine-state.errors.ts";
import { stateRepositoryLayer } from "../src/state/state-repository.layer.ts";
import { StateRepository } from "../src/state/state-repository.service.ts";
import { sha256BytesHex } from "../src/profile/profile-codec.ts";
import { mcpProxyBindingFile, newMcpProxyBinding, readMcpProxyBinding } from "../src/projection/mcp-launcher.ts";
import { defaultSynchronizationExecutionLimits, removeRunTemporaryEntries } from "../src/synchronization/executor.ts";
import {
  prepareResourceAction,
  type ResourceExecutionContext,
} from "../src/synchronization/resource-executors.ts";

import {
  decodeWindowsTaskXml,
  parseWindowsTaskRuntime,
  windowsMachineStateLayer,
  windowsAccountPrincipal,
  windowsPrivateAclArguments,
  windowsRecurrenceIntervalMatches,
  windowsTaskQueryReportsAbsence,
  windowsTaskProbeReportsAbsence,
  windowsTaskRegistration,
  windowsTaskTriggerEnabled,
  windowsTaskBatteryPolicyMatches,
  windowsWeekdaysMatch,
  windowsPathLimitFromRegistry,
} from "../src/machine/windows.layer.ts";
import { machineStateContract } from "./contract/machine-state.contract.ts";
import { adapterFor } from "../src/projection/adapters/index.ts";
import type { CanonicalModel, TargetId } from "../src/projection/model.ts";
import { rootContext } from "../src/projection/plan.ts";
import { SkillReader } from "../src/projection/import-skills.ts";

// Windows adapter paths must stay Windows-shaped while still addressing real
// host storage. Each contract test supplies its own temporary root; keep a
// stable per-root Windows drive mapping so repeated calls for one root agree,
// which is what the adapter's path normalization and the contract's expected
// values both require.
const windowsRoots = new Map<string, string>();

const windowsRoot = (root: string): string => {
  for (const mapped of windowsRoots.values()) {
    const remainder = win32.relative(mapped, root);
    if (
      remainder === ""
      || (!remainder.startsWith(`..${win32.sep}`)
        && remainder !== ".."
        && !win32.isAbsolute(remainder))
    ) {
      return root;
    }
  }
  const existing = windowsRoots.get(root);
  if (existing !== undefined) return existing;
  const created = win32.join(
    mkdtempSync(join(root, "canonfig-windows-drive-")).replaceAll("/", "\\"),
    "root",
  );
  windowsRoots.set(root, created);
  return created;
};

const environment = (root: string) => {
  const nativeRoot = windowsRoot(root);
  return [
    { name: "USERPROFILE", value: win32.join(nativeRoot, "home") },
    { name: "APPDATA", value: win32.join(nativeRoot, "config") },
    { name: "LOCALAPPDATA", value: win32.join(nativeRoot, "data") },
    { name: "PATH", value: dirname(process.execPath) },
    { name: "PATHEXT", value: ".COM;.EXE;.BAT;.CMD" },
    { name: "SystemRoot", value: process.env.SystemRoot ?? "C:\\Windows" },
  ];
};

it.skipIf(process.platform !== "win32")("pins Windows ancestors without moving the home directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "canonfig-directory-lease-"));
  const inside = join(root, "inside");
  const renamed = join(root, "renamed");
  try {
    await mkdir(inside);
    const held = await openAnchoredDirectory(root, inside);
    try {
      await expect(rename(inside, renamed)).rejects.toThrow();
      await writeFile(join(held.base, "probe.txt"), "inside");
      expect(await readFile(join(inside, "probe.txt"), "utf8")).toBe("inside");
      await held.verify();
    } finally {
      await held.close();
    }
    await rename(inside, renamed);
    await symlink(renamed, inside, "junction");
    await expect(openAnchoredDirectory(root, inside)).rejects.toThrow(/real directory/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32")("opens a Windows directory lease with only the unattended environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "canonfig-unattended-lease-"));
  try {
    const module = new URL("../src/machine/anchored-directory.ts", import.meta.url).href;
    const script = `
      import { openAnchoredDirectory } from ${JSON.stringify(module)};
      const lease = await openAnchoredDirectory(process.env.USERPROFILE, process.env.USERPROFILE);
      await lease.verify();
      await lease.close();
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-"], {
      env: { USERPROFILE: root, HOME: root, TMPDIR: root, PATH: root },
      input: script,
      encoding: "utf8",
      timeout: 45_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it.skipIf(process.platform !== "win32")("skips missing Windows ancestors while cleaning an interrupted authored write", async () => {
  const root = await mkdtemp(join(tmpdir(), "canonfig-recovery-lease-"));
  const localEnvironment = environment(root);
  const home = win32.join(windowsRoot(root), "home");
  try {
    await mkdir(home, { recursive: true });
    const removed = await Effect.runPromise(removeRunTemporaryEntries([{
      id: ActionId.make("action:recovery-lease:0:write"),
      kind: "write-file",
      resource: surfaceResourceId(resourcesOwner, "recovery-lease"),
      detail: {
        kind: "write-file", target: win32.join(home, "new", "nested", "profile"),
        digest: sha256BytesHex(Buffer.from("pending")), executable: false,
        mode: 0o600, textTransition: { kind: "whole-file" },
      },
      before: [],
    }], RunId.make("run-recovery-lease")).pipe(
      Effect.provide(windowsMachineStateLayer({ environment: localEnvironment })),
    ));
    expect(removed).toEqual([]);
    expect(await readdir(home)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== "win32")("Windows executable lookup", () => {
  it("finds a tool an installer added to the saved PATH after this process started", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-saved-path-"));
    const installed = join(root, "installed");
    try {
      mkdirSync(installed);
      writeFileSync(join(installed, "late-tool.exe"), "");
      let savedPathReads = 0;
      const lookup = (kind: "verification" | "detection" | "general" | "explicit") => Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const query = kind === "verification"
          ? { name: "late-tool", installMethods: [{ method: "winget" }], includeSavedPath: true }
          : kind === "detection"
          ? { name: "late-tool", installMethods: [{ method: "winget" }] }
          : kind === "general"
          ? { name: "late-tool" }
          : { name: "late-tool", installMethods: [{ method: "winget" }], includeSavedPath: true, searchPath: [yield* machine.normalizePath({ path: dirname(process.execPath) })] };
        return yield* machine.findExecutable(query).pipe(
          Effect.match({ onFailure: (error) => error._tag, onSuccess: (found) => found.path.absolute }),
        );
      }).pipe(Effect.provide(windowsMachineStateLayer({
        environment: environment(root),
        readPersistedPath: () => Effect.sync(() => { savedPathReads += 1; return `C:\\Windows;${installed}`; }),
      }))));
      expect((await lookup("verification")).toLowerCase()).toBe(win32.join(installed, "late-tool.exe").toLowerCase());
      expect(savedPathReads).toBe(1);
      // Harness detection names install methods too, but runs inside doctor's
      // time-bounded probe; it, a general lookup, and an explicit search path
      // never read the saved PATH.
      expect(await lookup("detection")).toBe("ExecutableNotFoundError");
      expect(await lookup("general")).toBe("ExecutableNotFoundError");
      expect(await lookup("explicit")).toBe("ExecutableNotFoundError");
      expect(savedPathReads).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "win32")("Windows credential staging ownership", () => {
  it("does not write credential bytes when beforeStore fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-windows-hook-failure-"));
    const store = join(root, "credentials");
    try {
      const error = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* Effect.flip(machine.storeCredential({
          name: "not-written", value: Redacted.make("private fixture value"),
          beforeStore: () => Effect.fail(new CredentialStorageError({
            operation: "stage", reference: "fixture", message: "ownership write failed",
          })),
        }));
      }).pipe(Effect.provide(windowsMachineStateLayer({
        credentialPolicy: { kind: "local-file", path: store }, environment: environment(root),
      }))));
      expect(error.message).toBe("ownership write failed");
      expect(existsSync(store) ? readdirSync(store) : []).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["before-write", "after-write"])("recovers staged ownership after a disposable child exits %s", async (phase) => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-windows-hook-interruption-"));
    const store = join(root, "credentials");
    const path = join(root, "state.sqlite");
    const moduleUrl = (relative: string) => JSON.stringify(pathToFileURL(
      join(import.meta.dirname, "../src", relative),
    ).href);
    const child = `
      import { Effect, Layer, Redacted } from "effect";
      import { windowsMachineStateLayer } from ${moduleUrl("machine/windows.layer.ts")};
      import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { MachineState } from ${moduleUrl("machine/machine-state.service.ts")};
      import { stateRepositoryLayer } from ${moduleUrl("state/state-repository.layer.ts")};
      import { StateRepository } from ${moduleUrl("state/state-repository.service.ts")};
      await Effect.runPromise(Effect.gen(function*() {
        const repository = yield* StateRepository;
        const machine = yield* MachineState;
        yield* machine.storeCredential({
          name: "interrupted", value: Redacted.make("private fixture value"),
          beforeStore: (reference) => repository.stageEnrollmentCredential(reference).pipe(
            Effect.orDie,
            Effect.tap(() => Effect.sync(() => {
              if (${JSON.stringify(phase)} === "before-write") process.exit(73);
            }))
          ),
        });
        process.exit(73);
      }).pipe(Effect.provide(Layer.merge(
        stateRepositoryLayer(${JSON.stringify(path)}),
        windowsMachineStateLayer({
          credentialPolicy: { kind: "local-file", path: ${JSON.stringify(store)} }
        })
      ))));
    `;
    try {
      const exited = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", child], {
        encoding: "utf8", timeout: 30_000,
        env: { ...process.env, HOME: root, USERPROFILE: root,
          APPDATA: join(root, "config"), LOCALAPPDATA: join(root, "data") },
      });
      expect(exited.status, exited.stderr).toBe(73);
      expect(existsSync(store) ? readdirSync(store).length : 0).toBe(phase === "after-write" ? 1 : 0);
      await Effect.runPromise(Effect.gen(function*() {
        const repository = yield* StateRepository;
        const machine = yield* MachineState;
        yield* repository.recoverEnrollmentCredentialStaging();
        const owned = yield* repository.listEnrollmentCredentialRetirements();
        expect(owned).toHaveLength(1);
        for (const entry of owned) {
          yield* machine.removeCredential(entry.credentialReference);
          yield* repository.completeEnrollmentCredentialRetirement(entry.credentialReference);
        }
        expect(yield* repository.listEnrollmentCredentialRetirements()).toEqual([]);
      }).pipe(Effect.provide(Layer.merge(
        stateRepositoryLayer(path),
        windowsMachineStateLayer({ credentialPolicy: { kind: "local-file", path: store }, environment: environment(root) }),
      ))));
      expect(existsSync(store) ? readdirSync(store) : []).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps local deletion failures visible and ignores only missing files", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-windows-remove-"));
    const store = join(root, "credentials");
    try {
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const reference = yield* machine.storeCredential({ name: "remove", value: Redacted.make("private fixture value") });
        yield* machine.removeCredential(reference);
        yield* machine.removeCredential(reference);
        mkdirSync(String(reference).slice("local-file:".length));
        expect((yield* Effect.result(machine.removeCredential(reference)))._tag).toBe("Failure");
      }).pipe(Effect.provide(windowsMachineStateLayer({
        credentialPolicy: { kind: "local-file", path: store }, environment: environment(root),
      }))));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe.skipIf(process.platform !== "win32")("Windows file permission ownership", () => {
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const inspectAcl = async (path: string) => {
    const output = await promisify(execFile)(powershell, [
      "-NoProfile", "-NonInteractive", "-Command",
      // Use .NET directly: PowerShell 7 launchers can pass a module search
      // path that prevents Windows PowerShell from loading Get-Acl.
      "$acl = if ([System.IO.Directory]::Exists($env:CANONFIG_TEST_PATH)) { "
        + "[System.IO.Directory]::GetAccessControl($env:CANONFIG_TEST_PATH) "
        + "} else { [System.IO.File]::GetAccessControl($env:CANONFIG_TEST_PATH) }; "
        + "$acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All)",
    ], { env: { ...process.env, CANONFIG_TEST_PATH: path } });
    return output.stdout.trim();
  };

  it("accepts a private MCP proxy binding and rejects a broadened ACL", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-proxy-acl-"));
    const target = join(root, mcpProxyBindingFile);
    const binding = newMcpProxyBinding(17343);
    try {
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: target });
        yield* machine.atomicWrite({ path, content: Buffer.from(JSON.stringify(binding)), mode: 0o600, noReplace: true });
      }).pipe(Effect.provide(windowsMachineStateLayer())));
      await expect(readMcpProxyBinding(root)).resolves.toEqual(binding);
      await promisify(execFile)(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"),
        [target, "/grant", "*S-1-1-0:(R)"]);
      await expect(readMcpProxyBinding(root)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["file", "directory"] as const)("restores persisted %s permissions in a fresh process", async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-native-rollback-"));
    const managed = join(root, "managed");
    const nested = join(managed, "nested");
    const target = join(nested, "settings.json");
    try {
      await mkdir(nested, { recursive: true });
      await writeFile(target, "original content");
      // An administrator token can create files owned by its default group.
      // Capture a user-owned preimage so replacement must restore the owner too.
      await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; $path=$env:CANONFIG_TEST_PATH; "
          + "$acl=[IO.File]::GetAccessControl($path); "
          + "$acl.SetOwner([Security.Principal.WindowsIdentity]::GetCurrent().User); "
          + "[IO.File]::SetAccessControl($path,$acl)",
      ], { env: { ...process.env, CANONFIG_TEST_PATH: target } });
      const ownedPaths = kind === "directory" ? [managed, nested, target] : [target];
      const originalAcls = await Promise.all(ownedPaths.map(inspectAcl));
      const parentAcl = await inspectAcl(root);
      const resource = ResourceId.make("permission-fixture");
      const content = Buffer.from("desired content");
      const digest = sha256BytesHex(content);
      const relative = "nested/settings.json";
      const resourceTarget = kind === "directory" ? managed : target;
      const detail = kind === "directory"
        ? { kind: "mirror-directory" as const, target: managed, adds: [relative], removes: [] }
        : { kind: "write-file" as const, target, digest, executable: false, mode: 0o600, textTransition: { kind: "whole-file" as const } };
      const context: ResourceExecutionContext = {
        run: RunId.make("run-native-permissions"),
        action: { id: ActionId.make("action:native-permissions:0:write"), resource, kind: detail.kind, detail, before: [] },
        resource: { id: resource, kind, policy: kind === "directory" ? "mirror-owned" : "replace",
          target: resourceTarget, dependsOn: [], blobs: [] },
        desired: kind === "directory"
          ? { kind, mode: 0o700, directories: [], files: [{ path: relative, digest, mode: 0o600, executable: false }] }
          : { kind, digest, mode: 0o600, executable: false },
        verification: { method: "digest", digest },
        artifacts: new Map([[digest, { digest, content }]]),
        limits: defaultSynchronizationExecutionLimits,
      };
      const localEnvironment = Object.entries(process.env).flatMap(([name, value]) =>
        value === undefined || name.toUpperCase() === "LOCALAPPDATA" ? [] : [{ name, value }]
      );
      localEnvironment.push({ name: "LOCALAPPDATA", value: join(root, "cache") });
      const layer = () => windowsMachineStateLayer({ environment: localEnvironment });
      const reference = await Effect.runPromise(Effect.gen(function*() {
        const prepared = yield* prepareResourceAction(context);
        yield* prepared.execute;
        return prepared.rollbackReference;
      }).pipe(Effect.provide(layer())));
      if (reference === undefined) throw new Error("expected a persisted rollback journal");
      expect(await readFile(target, "utf8")).toBe("desired content");
      expect(await inspectAcl(target)).not.toBe(originalAcls.at(-1));

      // Reconstruct recovery from disk in a fresh process, then replay it.
      // Compare against native observations, not the adapter's snapshot reader.
      for (let attempt = 0; attempt < 2; attempt++) {
        await promisify(execFile)(process.execPath, ["--import=tsx", "--input-type=module", "--eval", `
          import { Effect } from "effect";
          import { windowsMachineStateLayer } from "./src/machine/windows.layer.ts";
          import { restoreRollbackReference } from "./src/synchronization/resource-executors.ts";
          const context = JSON.parse(process.env.CANONFIG_TEST_CONTEXT);
          context.artifacts = new Map();
          await Effect.runPromise(restoreRollbackReference(context, process.env.CANONFIG_TEST_REFERENCE)
            .pipe(Effect.provide(windowsMachineStateLayer())));
        `], {
          cwd: dirname(import.meta.dirname),
          env: { ...process.env, LOCALAPPDATA: join(root, "cache"),
            CANONFIG_TEST_CONTEXT: JSON.stringify({ ...context, artifacts: [] }),
            CANONFIG_TEST_REFERENCE: reference },
          timeout: 30_000,
        });
        expect(await readFile(target, "utf8")).toBe("original content");
        expect(await Promise.all(ownedPaths.map(inspectAcl))).toEqual(originalAcls);
        expect(await inspectAcl(root)).toBe(parentAcl);
      }
      // The restore helper is compiled once into the data directory and loaded
      // from there by every later restore, including the second process above.
      expect(await readdir(join(root, "cache", "canonfig", "native"))).toEqual([
        expect.stringMatching(/^CanonfigPermissionRestore-[0-9a-f]{16}\.dll$/u),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  // The parent provisions this disposable directory with a non-user owner.
  // An ordinary user cannot manufacture a foreign-owner fixture without the
  // very owner-assignment authority whose absence this regression exercises.
  it.skipIf(process.env.CANONFIG_TEST_FOREIGN_OWNER_DIRECTORY === undefined)(
    "restores a changed DACL on a guarded directory without reassigning its non-user owner",
    async () => {
      const target = process.env.CANONFIG_TEST_FOREIGN_OWNER_DIRECTORY!;
      const root = dirname(target);
      const relative = win32.relative(tmpdir(), root);
      if (relative.startsWith("..") || win32.isAbsolute(relative)
        || !win32.basename(root).startsWith("canonfig-foreign-owner-")) {
        throw new Error("Foreign-owner fixture must be inside a disposable canonfig-foreign-owner-* temporary directory");
      }
      const child = join(target, `child-${randomUUID()}.txt`);
      try {
        const identity = await promisify(execFile)(powershell, [
          "-NoProfile", "-NonInteractive", "-Command",
          "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        ]);
        const originalAcl = await inspectAcl(target);
        expect(originalAcl).not.toContain(`O:${identity.stdout.trim()}G:`);
        await writeFile(child, "keep child content");
        await Effect.runPromise(Effect.gen(function*() {
          const machine = yield* MachineState;
          const path = yield* machine.normalizePath({ path: target });
          const managedRoot = yield* machine.normalizePath({ path: root });
          const permissions = yield* machine.snapshotPermissions(path);
          yield* machine.setPermissions({ path, mode: 0o700 });
          expect(yield* Effect.promise(() => inspectAcl(target))).not.toBe(originalAcl);
          const childAcl = yield* Effect.promise(() => inspectAcl(child));
          yield* machine.mutateWithinRoot({
            root: managedRoot,
            path,
            mutation: { kind: "directory", permissions },
          });
          expect(yield* Effect.promise(() => inspectAcl(target))).toBe(originalAcl);
          expect(yield* Effect.promise(() => inspectAcl(child))).toBe(childAcl);
          expect(yield* Effect.promise(() => readFile(child, "utf8"))).toBe("keep child content");
        }).pipe(Effect.provide(windowsMachineStateLayer({
          environment: [
            ...Object.entries(process.env).flatMap(([name, value]) =>
              value === undefined || name.toUpperCase() === "LOCALAPPDATA" ? [] : [{ name, value }]
            ),
            { name: "LOCALAPPDATA", value: join(root, "cache") },
          ],
        }))));
      } finally {
        await rm(child, { force: true });
      }
    },
    60_000,
  );

  it("keeps real bounded reads on the FileSizeLimitError contract", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-size-limit-"));
    const target = join(root, "oversized.cmd");
    try {
      await writeFile(target, "@ECHO off\r\n" + "\r\n".repeat(2048));
      const error = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: target });
        return yield* machine.readFile({ path, maximumBytes: 4096 }).pipe(Effect.flip);
      }).pipe(Effect.provide(windowsMachineStateLayer({ environment: environment(root) }))));
      expect(error).toMatchObject({ _tag: "FileSizeLimitError", maximumBytes: 4096 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports an impossible owner change without accepting a partial permission restore", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-owner-change-"));
    const target = join(root, "managed");
    try {
      await mkdir(target);
      const originalAcl = await inspectAcl(target);
      const error = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: target });
        const snapshot = yield* machine.snapshotPermissions(path);
        if (snapshot.platform !== "windows") throw new Error("expected a Windows snapshot");
        // SYSTEM is not the user or an owner-eligible group in an ordinary
        // interactive token. WRITE_OWNER alone does not authorize this SID.
        const securityDescriptor = snapshot.securityDescriptor.replace(/^O:[^G]+G:/u, "O:SYG:");
        expect(securityDescriptor).not.toBe(snapshot.securityDescriptor);
        return yield* machine.setPermissions({
          path, permissions: { ...snapshot, securityDescriptor },
        }).pipe(Effect.flip);
      }).pipe(Effect.provide(windowsMachineStateLayer({
        environment: [
          ...Object.entries(process.env).flatMap(([name, value]) =>
            value === undefined || name.toUpperCase() === "LOCALAPPDATA" ? [] : [{ name, value }]
          ),
          { name: "LOCALAPPDATA", value: join(root, "cache") },
        ],
      }))));
      expect(error).toMatchObject({
        _tag: "MachineFilesystemError",
        operation: "restore Windows permissions",
      });
      expect(await inspectAcl(target)).toBe(originalAcl);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("restores exact permissions while a reader denies content-write sharing", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-read-share-"));
    const target = join(root, "managed.txt");
    const script = join(root, "restore.mjs");
    const cache = join(root, "cache");
    try {
      await writeFile(target, "preserved content");
      const originalAcl = await inspectAcl(target);
      const permissions = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: target });
        const snapshot = yield* machine.snapshotPermissions(path);
        yield* machine.setPermissions({ path, mode: 0o700 });
        return snapshot;
      }).pipe(Effect.provide(windowsMachineStateLayer({
        environment: [
          ...Object.entries(process.env).flatMap(([name, value]) =>
            value === undefined || name.toUpperCase() === "LOCALAPPDATA" ? [] : [{ name, value }]
          ),
          { name: "LOCALAPPDATA", value: cache },
        ],
      }))));
      expect(await inspectAcl(target)).not.toBe(originalAcl);
      const moduleUrl = (relative: string) => JSON.stringify(pathToFileURL(
        join(import.meta.dirname, "../src", relative),
      ).href);
      await writeFile(script, `
        import { Effect } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("effect")).href)};
        import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { MachineState } from ${moduleUrl("machine/machine-state.service.ts")};
        import { windowsMachineStateLayer } from ${moduleUrl("machine/windows.layer.ts")};
        await Effect.runPromise(Effect.gen(function*() {
          const machine = yield* MachineState;
          const path = yield* machine.normalizePath({ path: process.env.CANONFIG_TEST_TARGET });
          yield* machine.setPermissions({
            path, permissions: JSON.parse(process.env.CANONFIG_TEST_PERMISSIONS),
          });
        }).pipe(Effect.provide(windowsMachineStateLayer())));
      `);
      await promisify(execFile)(powershell, [
        "-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; "
          + "$reader=[IO.File]::Open($env:CANONFIG_TEST_TARGET,[IO.FileMode]::Open,[IO.FileAccess]::Read,"
          + "([IO.FileShare]::Read -bor [IO.FileShare]::Delete)); "
          + "try { $blocked=$false; "
          + "try { $writer=[IO.File]::Open($env:CANONFIG_TEST_TARGET,[IO.FileMode]::Open,[IO.FileAccess]::Write,"
          + "([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)); $writer.Dispose() } "
          + "catch [IO.IOException] { $cause=$_.Exception; while($cause.InnerException){$cause=$cause.InnerException}; "
          + "if(($cause.HResult -band 0xffff) -ne 32){throw}; $blocked=$true }; "
          + "if(-not $blocked){throw 'Fixture reader did not deny content writes'}; "
          + "& $env:CANONFIG_TEST_NODE --import=tsx $env:CANONFIG_TEST_SCRIPT; "
          + "if($LASTEXITCODE -ne 0){throw 'Native permission restore failed with the reader open'} "
          + "} finally { $reader.Dispose() }",
      ], {
        cwd: dirname(import.meta.dirname),
        env: {
          ...process.env, LOCALAPPDATA: cache,
          CANONFIG_TEST_TARGET: target, CANONFIG_TEST_SCRIPT: script,
          CANONFIG_TEST_NODE: process.execPath,
          CANONFIG_TEST_PERMISSIONS: JSON.stringify(permissions),
        },
        timeout: 30_000,
      });
      expect(await inspectAcl(target)).toBe(originalAcl);
      expect(await readFile(target, "utf8")).toBe("preserved content");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([{ parents: [] }, { parents: ["new", "nested"] }])(
    "preserves existing ACLs and protects new file paths ($parents)",
    async ({ parents }) => {
      const root = await mkdtemp(join(tmpdir(), "canonfig-file-permissions-"));
      const target = join(root, ...parents, "settings.json");
      const sibling = join(root, "unmanaged.txt");
      const source = join(root, "source.txt");
      try {
        const parentAcl = await inspectAcl(root);
        if (parents.length > 0) {
          const failingAclEnvironment = Object.entries(process.env).flatMap(([name, value]) =>
            value === undefined || name === "CANONFIG_ICACLS" ? [] : [{ name, value }]
          );
          failingAclEnvironment.push({
            name: "CANONFIG_ICACLS", value: join(root, "missing-icacls.exe"),
          });
          await expect(Effect.runPromise(Effect.gen(function*() {
            const machine = yield* MachineState;
            const path = yield* machine.normalizePath({ path: target });
            yield* machine.atomicWrite({ path, content: Buffer.from("must not be written") });
          }).pipe(Effect.provide(windowsMachineStateLayer({
            environment: failingAclEnvironment,
          }))))).rejects.toThrow();
          expect(await readdir(root)).toEqual([]);
        }
        await writeFile(sibling, "keep sibling");
        await writeFile(source, "file-source content");
        const siblingAcl = await inspectAcl(sibling);
        await Effect.runPromise(Effect.gen(function*() {
          const machine = yield* MachineState;
          const path = yield* machine.normalizePath({ path: target });
          yield* machine.atomicWrite({ path, content: Buffer.from("buffer content") });
          expect(yield* Effect.promise(() => readFile(target, "utf8"))).toBe("buffer content");
          const sourcePath = yield* machine.normalizePath({ path: source });
          const digest = (yield* machine.digestFile({ path: sourcePath })).value;
          yield* machine.atomicWrite({ path, content: { file: source, digest } });
          expect(yield* Effect.promise(() => readFile(target, "utf8"))).toBe("file-source content");
        }).pipe(Effect.provide(windowsMachineStateLayer())));
        expect(await inspectAcl(root)).toBe(parentAcl);
        expect(await inspectAcl(sibling)).toBe(siblingAcl);
        expect(await readFile(sibling, "utf8")).toBe("keep sibling");
        expect((await readdir(root)).sort()).toEqual([
          parents[0] ?? "settings.json", "source.txt", "unmanaged.txt",
        ]);
        for (let index = 1; index <= parents.length; index++) {
          const acl = await inspectAcl(join(root, ...parents.slice(0, index)));
          expect(acl).not.toMatch(/;;;(?:WD|AU|BU)\)/u);
        }
        const targetAcl = await inspectAcl(target);
        // Protected DACLs do not regain inherited broad access on publication.
        expect(targetAcl).toContain("D:P");
        expect(targetAcl).not.toMatch(/;;;(?:WD|AU|BU)\)/u);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("surfaces the tagged error of a failing guarded mutation step", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-guarded-mutation-error-"));
    try {
      // A missing icacls makes the ACL step inside the guarded write fail with
      // ProcessStartError. That tag must reach the caller as is, not rewrapped
      // as a filesystem error about the managed path.
      const failingAclEnvironment = Object.entries(process.env).flatMap(([name, value]) =>
        value === undefined || name === "CANONFIG_ICACLS" ? [] : [{ name, value }]
      );
      failingAclEnvironment.push({ name: "CANONFIG_ICACLS", value: join(root, "missing-icacls.exe") });
      const exit = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const managedRoot = yield* machine.normalizePath({ path: root });
        const path = yield* machine.normalizePath({ path: join(root, "nested", "settings.json") });
        return yield* machine.mutateWithinRoot({
          root: managedRoot,
          path,
          mutation: { kind: "write", content: Buffer.from("must not be written") },
        }).pipe(Effect.exit);
      }).pipe(Effect.provide(windowsMachineStateLayer({ environment: failingAclEnvironment }))));
      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "ProcessStartError" });
      // The guarded parent is moved back into place; the content never lands.
      expect(await readdir(join(root, "nested"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("fails a no-replace write over an existing file and keeps its bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-no-replace-"));
    const target = join(root, "out.tar.gz");
    try {
      await writeFile(target, "keep me");
      const error = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: target });
        return yield* machine.atomicWrite({ path, noReplace: true, content: Buffer.from("replaced"), mode: 0o600 }).pipe(Effect.flip);
      }).pipe(Effect.provide(windowsMachineStateLayer())));
      expect(error.message).toContain("EEXIST");
      expect(await readFile(target, "utf8")).toBe("keep me");
      // The staging directory and its temporary copy are gone too.
      expect(await readdir(root)).toEqual(["out.tar.gz"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("protects a new local credential directory without changing its parent", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-credential-permissions-"));
    const credentials = join(root, "credentials");
    try {
      const parentAcl = await inspectAcl(root);
      const reference = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* machine.storeCredential({
          name: "acl-fixture",
          value: Redacted.make("public test fixture"),
        });
      }).pipe(Effect.provide(windowsMachineStateLayer({
        credentialPolicy: { kind: "local-file", path: credentials },
      }))));
      const credentialPath = String(reference).slice("local-file:".length);
      expect(await readFile(credentialPath, "utf8")).toBe("public test fixture");
      for (const path of [credentials, credentialPath]) {
        const acl = await inspectAcl(path);
        expect(acl).toContain("D:P");
        expect(acl).not.toMatch(/;;;(?:WD|AU|BU)\)/u);
      }
      expect(await inspectAcl(root)).toBe(parentAcl);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("restores exact permissions on paths with quotes, dollars and Unicode through one worker", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-acl-worker-"));
    const targets = [
      { path: join(root, "it's $HOME & [x] (1).txt"), directory: false },
      { path: join(root, "ünïcødé 🙂 spaced.txt"), directory: false },
      { path: join(root, "dir $(whoami) ü"), directory: true },
    ];
    const layer = windowsMachineStateLayer({
      environment: [
        ...Object.entries(process.env).flatMap(([name, value]) =>
          value === undefined || name.toUpperCase() === "LOCALAPPDATA" ? [] : [{ name, value }]
        ),
        { name: "LOCALAPPDATA", value: join(root, "cache") },
      ],
    });
    try {
      for (const target of targets) {
        if (target.directory) await mkdir(target.path);
        else await writeFile(target.path, "content");
      }
      const originals = await Promise.all(targets.map(({ path }) => inspectAcl(path)));
      const snapshots = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const captured = [];
        for (const target of targets) {
          const path = yield* machine.normalizePath({ path: target.path });
          captured.push(yield* machine.snapshotPermissions(path));
          yield* machine.setPermissions({ path, mode: 0o700 });
        }
        return captured;
      }).pipe(Effect.provide(layer)));
      for (const [index, target] of targets.entries()) {
        expect(await inspectAcl(target.path)).not.toBe(originals[index]);
      }
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        for (const [index, target] of targets.entries()) {
          const path = yield* machine.normalizePath({ path: target.path });
          yield* machine.setPermissions({ path, permissions: snapshots[index]! });
        }
      }).pipe(Effect.provide(layer)));
      expect(await Promise.all(targets.map(({ path }) => inspectAcl(path)))).toEqual(originals);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe.skipIf(process.platform !== "win32")("Windows native skill import boundaries", () => {
  const contextFor = (home: string) => {
    const variables = [
      { name: "USERPROFILE", value: home },
      { name: "APPDATA", value: join(home, "AppData", "Roaming") },
      { name: "LOCALAPPDATA", value: join(home, "AppData", "Local") },
    ];
    return Effect.runSync(rootContext((name) => variables.find((entry) => entry.name === name)?.value).pipe(
      Effect.provide(windowsMachineStateLayer({ environment: variables })),
    ));
  };

  it("rejects a raw forward slash in a link target before path normalization", async () => {
    const home = await mkdtemp(join(tmpdir(), "canonfig-import-raw-windows-link-"));
    const skill = join(home, "demo");
    const resource = join(skill, "resources", "entry.txt");
    const link = join(skill, "linked.txt");
    const target = "resources/entry.txt";
    try {
      await mkdir(dirname(resource), { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "---\nname: demo\ndescription: Native link fixture\n---\n");
      await writeFile(resource, "public skill resource");

      // Node's symlink API replaces '/' with '\'. Call the native API in a
      // disposable child, then prove readlink preserved the malformed target.
      // If Windows normalizes it too, fail the fixture rather than claim the
      // reader's raw-target guard was exercised.
      const powershell = join(process.env.SystemRoot ?? "C:\\Windows",
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class NativeSkillLink {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.U1)]
  public static extern bool CreateSymbolicLinkW(string link, string target, uint flags);
}
'@
if (-not [NativeSkillLink]::CreateSymbolicLinkW($env:CANONFIG_TEST_LINK, $env:CANONFIG_TEST_TARGET, 2)) {
  throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
}
      `], {
        cwd: home,
        env: { ...process.env, CANONFIG_TEST_LINK: link, CANONFIG_TEST_TARGET: target },
        timeout: 30_000,
      });
      expect(await readlink(link)).toBe(target);

      const reader = await SkillReader.create(contextFor(home), [], join(home, ".canonfig"), []);
      const ordinary = await reader.bytes(resource);
      expect(ordinary.kind).toBe("bytes");
      if (ordinary.kind === "bytes") {
        expect(Buffer.from(ordinary.content).toString("utf8")).toBe("public skill resource");
      }
      expect((await reader.bytes(link)).kind).toBe("skip");
      expect((await reader.tree(skill)).kind).toBe("skip");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses linked skill resources that case-alias a protected config file", async () => {
    const home = await mkdtemp(join(tmpdir(), "canonfig-import-windows-config-case-"));
    const config = join(home, "harness", "settings.json");
    const caseAlias = join(home, "HARNESS", "SETTINGS.JSON");
    const skill = join(home, "demo");
    const link = join(skill, "resource.json");
    const content = '{"owned":{},"privateFixture":"must stay outside skills"}';
    try {
      await mkdir(dirname(config), { recursive: true });
      await mkdir(skill);
      await writeFile(config, content);
      await writeFile(join(skill, "SKILL.md"), "---\nname: demo\ndescription: Config alias fixture\n---\n");
      // This observation requires the real case-insensitive Windows fixture,
      // not a path spelling that happens to name a missing file.
      expect(await readFile(caseAlias, "utf8")).toBe(content);
      await symlink(caseAlias, link, "file");
      expect(await readFile(link, "utf8")).toBe(content);

      const reader = await SkillReader.create(contextFor(home), [], join(home, ".canonfig"), [config]);
      expect((await reader.bytes(link)).kind).toBe("skip");
      expect((await reader.tree(skill)).kind).toBe("skip");
      expect(await readFile(config, "utf8")).toBe(content);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects case-aliased protected ancestors before resolving parent segments", async () => {
    const home = await mkdtemp(join(tmpdir(), "canonfig-import-windows-ancestor-"));
    const protectedDirectory = join(home, "protected");
    const skill = join(home, "demo");
    const resource = join(home, "public-resource.txt");
    const link = join(skill, "resource.txt");
    const target = "..\\PROTECTED\\..\\public-resource.txt";
    try {
      await mkdir(protectedDirectory);
      await mkdir(skill);
      await writeFile(resource, "public skill resource");
      await writeFile(join(skill, "SKILL.md"), "---\nname: demo\ndescription: Protected ancestor fixture\n---\n");
      expect(await readdir(join(home, "PROTECTED"))).toEqual([]);
      await symlink(target, link, "file");
      expect(await readlink(link)).toBe(target);
      const reader = await SkillReader.create(contextFor(home), [protectedDirectory], join(home, ".canonfig"), []);
      const ordinary = await reader.bytes(resource);
      expect(ordinary.kind).toBe("bytes");
      if (ordinary.kind === "bytes") {
        expect(Buffer.from(ordinary.content).toString("utf8")).toBe("public skill resource");
      }
      expect((await reader.bytes(link)).kind).toBe("skip");
      expect((await reader.tree(skill)).kind).toBe("skip");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("Windows long path limit", () => {
  it("reads LongPathsEnabled from reg query output and assumes MAX_PATH otherwise", () => {
    const output = (value: string) =>
      `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\FileSystem\r\n    LongPathsEnabled    REG_DWORD    ${value}\r\n\r\n`;
    const classic = { maximum: 260, longPathsEnabled: false };
    expect(windowsPathLimitFromRegistry(output("0x1"))).toEqual({ maximum: 32_767, longPathsEnabled: true });
    expect(windowsPathLimitFromRegistry(output("0x0"))).toEqual(classic);
    expect(windowsPathLimitFromRegistry(undefined)).toEqual(classic);
    expect(windowsPathLimitFromRegistry("ERROR: The system was unable to find the specified registry key or value.")).toEqual(classic);
  });

  // A real executable stands in for reg.exe; the adapter runs it like the
  // native tool and reads only its exit code and output.
  it.skipIf(process.platform === "win32").each([
    { exit: 0, value: "0x1", expected: { maximum: 32_767, longPathsEnabled: true } },
    { exit: 0, value: "0x0", expected: { maximum: 260, longPathsEnabled: false } },
    { exit: 1, value: "0x1", expected: { maximum: 260, longPathsEnabled: false } },
  ])("queries the FileSystem key through reg (exit $exit, $value)", async ({ exit, value, expected }) => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-reg-"));
    try {
      const reg = join(root, "reg");
      const log = join(root, "arguments");
      await writeFile(reg, [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > '${log}'`,
        `printf '    LongPathsEnabled    REG_DWORD    ${value}\\n'`,
        `exit ${exit}`,
        "",
      ].join("\n"), { mode: 0o755 });
      const limit = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* machine.pathLengthLimit();
      }).pipe(Effect.provide(windowsMachineStateLayer({
        environment: [...environment(root), { name: "CANONFIG_REG", value: reg }],
      }))));
      expect(limit).toEqual(expected);
      expect((await readFile(log, "utf8")).trim().split("\n")).toEqual([
        "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Windows ACL command rendering", () => {
  // Command discovery without PSModulePath stalled the worker's first cmdlet
  // for 45s or more on hosted Windows runners, longer than a whole run takes.
  it("imports every module the ACL worker uses before its first cmdlet", () => {
    const lines = windowsAclWorkerScript("C:\\cache\\helper.dll").split("\n");
    const cmdlets = (text: string) => [...text.matchAll(/\b[A-Z][A-Za-z]+-[A-Z][A-Za-z]+\b/gu)].map(([name]) => name);
    const firstCmdletLine = lines.findIndex((line) => cmdlets(line).length > 0);
    expect(lines[firstCmdletLine]).toBe("Import-Module Microsoft.PowerShell.Utility,Microsoft.PowerShell.Management");
    expect(new Set(cmdlets(lines.slice(firstCmdletLine + 1).join("\n"))))
      .toEqual(new Set(Object.values(windowsAclWorkerModules).flat()));
  });

  it("renders shell-free current-user-only ACL arguments", () => {
    expect(windowsPrivateAclArguments(
      "C:\\Users\\operator\\secret & echo exposed",
      "DOMAIN\\operator",
      false,
    )).toEqual([
      "C:\\Users\\operator\\secret & echo exposed",
      "/inheritance:r",
      "/grant:r",
      "DOMAIN\\operator:(F)",
      "/remove:g",
      "*S-1-1-0",
      "*S-1-5-11",
      "*S-1-5-32-545",
    ]);
    expect(windowsPrivateAclArguments(
      "C:\\Users\\operator\\.canonfig",
      "DOMAIN\\operator",
      true,
    )).toEqual([
      "C:\\Users\\operator\\.canonfig",
      "/inheritance:r",
      "/grant:r",
      "DOMAIN\\operator:(OI)(CI)(F)",
      "/remove:g",
      "*S-1-1-0",
      "*S-1-5-11",
      "*S-1-5-32-545",
    ]);
  });

  it("uses the computer account namespace for local OpenSSH users", () => {
    expect(windowsAccountPrincipal([
      { name: "USERNAME", value: "crabbox" },
      { name: "USERDOMAIN", value: "WORKGROUP" },
      { name: "COMPUTERNAME", value: "CANONFIG-ARM64" },
    ], "C:\\Users\\crabbox")).toBe("CANONFIG-ARM64\\crabbox");

    expect(windowsAccountPrincipal([
      { name: "USERNAME", value: "operator" },
      { name: "USERDOMAIN", value: "MICR" },
      { name: "USERDNSDOMAIN", value: "micr.example" },
      { name: "COMPUTERNAME", value: "WORKSTATION" },
    ], "C:\\Users\\operator")).toBe("MICR\\operator");
  });
});

// A real process stands in for powershell.exe: it speaks the worker's JSON
// line protocol, logs every start, request and exit, never answers a path
// containing "hang", and rejects a path containing "denied".
describe.skipIf(process.platform === "win32")("Windows ACL worker protocol", () => {
  type LogEntry =
    | { readonly start: number; readonly argv: ReadonlyArray<string> }
    | { readonly request: { readonly id: number; readonly op: string; readonly path: string; readonly directory: boolean; readonly descriptor?: string } }
    | { readonly exit: number };

  const fakeWorker = async (root: string) => {
    const log = join(root, "worker.log");
    const program = join(root, "fake-worker.mjs");
    const executable = join(root, "powershell");
    await writeFile(program, `
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const log = (entry) => appendFileSync(process.env.CANONFIG_TEST_ACL_LOG, JSON.stringify(entry) + "\\n");
      log({ start: process.pid, argv: process.argv.slice(2) });
      for await (const line of createInterface({ input: process.stdin })) {
        const request = JSON.parse(line);
        log({ request });
        if (request.path.includes("hang")) continue;
        const reply = request.path.includes("denied")
          ? { id: request.id, ok: false, error: "Access to the path is denied." }
          : { id: request.id, ok: true, descriptor: request.descriptor ?? "O:BAG:BAD:P(A;;FA;;;BA)" };
        process.stdout.write(JSON.stringify(reply) + "\\n");
      }
      log({ exit: process.pid });
    `);
    await writeFile(executable, `#!/bin/sh\nexec '${process.execPath}' '${program}' "$@"\n`, { mode: 0o755 });
    // SAFETY: Only the fake worker above writes this log, one LogEntry per line.
    const entries = async (): Promise<ReadonlyArray<LogEntry>> =>
      existsSync(log)
        ? (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as LogEntry)
        : [];
    return {
      executable,
      entries,
      starts: async () => (await entries()).flatMap((entry) => "start" in entry ? [entry] : []),
      requests: async () => (await entries()).flatMap((entry) => "request" in entry ? [entry.request] : []),
      environment: [
        ...environment(root),
        { name: "CANONFIG_POWERSHELL", value: executable },
        { name: "CANONFIG_TEST_ACL_LOG", value: log },
      ],
    };
  };

  const running = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("snapshots and restores every path of a run through one worker and stops it with the run", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-acl-protocol-"));
    try {
      const worker = await fakeWorker(root);
      const targets = [
        { path: join(root, "it's $HOME & \"quoted\" (1).txt"), directory: false },
        { path: join(root, "ünïcødé 🙂 spaced`$(whoami).txt"), directory: false },
        { path: join(root, "dir; Remove-Item -Recurse C:\\"), directory: true },
      ];
      for (const target of targets) {
        if (target.directory) await mkdir(target.path);
        else await writeFile(target.path, "content");
      }
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const snapshots = [];
        for (const target of targets) {
          snapshots.push(yield* machine.snapshotPermissions({ platform: "windows", absolute: target.path }));
        }
        for (const [index, target] of targets.entries()) {
          yield* machine.setPermissions({ path: { platform: "windows", absolute: target.path }, permissions: snapshots[index]! });
        }
        expect(snapshots.map((snapshot) => snapshot.platform === "windows" && snapshot.securityDescriptor))
          .toEqual(targets.map(() => "O:BAG:BAD:P(A;;FA;;;BA)"));
      }).pipe(Effect.provide(windowsMachineStateLayer({ environment: worker.environment }))));

      const starts = await worker.starts();
      expect(starts).toHaveLength(1);
      // Paths travel only as JSON data on standard input, never in the script.
      const [script] = starts[0]!.argv.slice(4);
      expect(starts[0]!.argv.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
      for (const target of targets) expect(script).not.toContain(target.path);
      expect((await worker.requests()).map(({ op, path, directory, descriptor }) => ({ op, path, directory, descriptor })))
        .toEqual([
          ...targets.map(({ path, directory }) => ({ op: "snapshot", path, directory, descriptor: undefined })),
          ...targets.map(({ path, directory }) => ({ op: "restore", path, directory, descriptor: "O:BAG:BAD:P(A;;FA;;;BA)" })),
        ]);
      // Closing the layer closed the worker's input and waited for it to exit.
      expect(await worker.entries()).toContainEqual({ exit: starts[0]!.start });
      expect(running(starts[0]!.start)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports a denied path, keeps the worker for the next path and stops it when the run fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-acl-reject-"));
    try {
      const worker = await fakeWorker(root);
      const denied = join(root, "denied.txt");
      const allowed = join(root, "allowed.txt");
      await writeFile(denied, "content");
      await writeFile(allowed, "content");
      const errors = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const capture = yield* machine.snapshotPermissions({ platform: "windows", absolute: denied }).pipe(Effect.flip);
        const snapshot = yield* machine.snapshotPermissions({ platform: "windows", absolute: allowed });
        const restore = yield* machine.setPermissions({
          path: { platform: "windows", absolute: denied }, permissions: snapshot,
        }).pipe(Effect.flip);
        return yield* Effect.fail({ capture, restore });
      }).pipe(
        Effect.provide(windowsMachineStateLayer({ environment: worker.environment })),
        Effect.flip,
      ));
      expect(errors.capture).toMatchObject({
        _tag: "MachineFilesystemError", operation: "capture Windows permissions", path: denied,
        message: "Access to the path is denied.",
      });
      expect(errors.restore).toMatchObject({
        _tag: "MachineFilesystemError", operation: "restore Windows permissions", path: denied,
        message: "Access to the path is denied.",
      });
      const starts = await worker.starts();
      expect(starts).toHaveLength(1);
      expect(await worker.requests()).toHaveLength(3);
      expect(running(starts[0]!.start)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports a worker that cannot start as a process start failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-acl-missing-"));
    try {
      const target = join(root, "managed.txt");
      await writeFile(target, "content");
      const error = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* machine.snapshotPermissions({ platform: "windows", absolute: target }).pipe(Effect.flip);
      }).pipe(Effect.provide(windowsMachineStateLayer({
        environment: [...environment(root), { name: "CANONFIG_POWERSHELL", value: join(root, "missing-powershell") }],
      }))));
      expect(error).toMatchObject({ _tag: "ProcessStartError", executable: join(root, "missing-powershell") });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops a worker that times out or is interrupted and starts a fresh one for the next path", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-acl-stuck-"));
    try {
      const worker = await fakeWorker(root);
      const environmentObject = Object.fromEntries(worker.environment.map(({ name, value }) => [name, value]));
      const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const acl = yield* makeWindowsAclWorker({
          executable: worker.executable,
          arguments: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "worker"],
          environment: environmentObject,
          timeoutMilliseconds: 500,
        });
        const timedOut = yield* acl.request({ op: "snapshot", path: "C:\\hang-timeout", directory: false }).pipe(Effect.flip);
        const interrupted = yield* Effect.forkChild(acl.request({ op: "snapshot", path: "C:\\hang-interrupt", directory: false }));
        // Interrupt only once the second worker holds the request.
        while (!(yield* Effect.promise(worker.requests)).some(({ path }) => path === "C:\\hang-interrupt")) {
          yield* Effect.sleep("20 millis");
        }
        yield* Fiber.interrupt(interrupted);
        const after = yield* acl.request({ op: "snapshot", path: "C:\\after", directory: false });
        return { timedOut, after, startsBeforeClose: yield* Effect.promise(worker.starts) };
      })));
      expect(outcome.timedOut).toMatchObject({ _tag: "ProcessTimeoutError", timeoutMilliseconds: 500 });
      expect(outcome.after).toEqual({ ok: true, descriptor: "O:BAG:BAD:P(A;;FA;;;BA)" });
      // One worker per stuck request plus the one that answered last.
      expect(outcome.startsBeforeClose).toHaveLength(3);
      for (const { start } of outcome.startsBeforeClose) expect(running(start)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("Windows credential reader cache", () => {
  it("publishes one complete executable for simultaneous first reads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "canonfig-wincred-build-"));
    try {
      const prepare = windowsCredentialReader(directory, async (source, output) => {
        expect(await readFile(source, "utf8")).toContain("public static int Main()");
        // A second compiler would fail the exclusive create, even if it won the rename.
        await writeFile(join(directory, "compile-count"), "one", { flag: "wx" });
        await writeFile(output, "complete fixture");
      });
      const readers = await Promise.all(Array.from({ length: 9 }, () => Effect.runPromise(prepare)));
      expect(new Set(readers).size).toBe(1);
      expect(await readFile(readers[0]!, "utf8")).toBe("complete fixture");
      expect((await readdir(directory)).sort()).toEqual([win32.basename(readers[0]!), "compile-count", "wincred-build.sqlite"].sort());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses a cached executable, preserves vault failures and falls back on build or start failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "canonfig-wincred-read-"));
    const windows = process.platform === "win32";
    const shell = windows ? win32.join(process.env.SystemRoot!, "System32", "cmd.exe") : "/bin/sh";
    try {
      const codes = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const read = (exit: number) => readWindowsCredential(directory, join(directory, "missing-framework"), (absolute) =>
          machine.runProcess({
            executable: { platform: "linux", absolute },
            arguments: windows ? ["/d", "/c", `exit ${exit}`] : ["-c", `exit ${exit}`],
            timeoutMilliseconds: 5_000, maximumOutputBytes: 1024,
          }), () => Effect.succeed({ exitCode: 42, signal: null, standardOutput: Buffer.alloc(0), standardError: Buffer.alloc(0) }));
        const noCompiler = yield* read(0);
        const reader = yield* windowsCredentialReader(directory, (_, output) => copyFile(shell, output));
        const warm = yield* read(0);
        const vaultFailure = yield* read(1);
        yield* Effect.promise(async () => { await unlink(reader); await mkdir(reader); });
        const cannotStart = yield* read(0);
        return [noCompiler, warm, vaultFailure, cannotStart].map(({ exitCode }) => exitCode);
      }).pipe(Effect.provide(linuxMachineStateLayer())));
      expect(codes).toEqual([42, 0, 1, 42]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "win32")("Windows Credential Manager generation lifetime", () => {
  it("holds the selected generation through a concurrent rotation and reclaims chunks after removal", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonfig-native-credential-"));
    const variables = environment(root);
    const layer = windowsMachineStateLayer({ credentialPolicy: { kind: "secure-store" }, environment: variables });
    const use = <A, E>(operation: (machine: MachineState["Service"]) => Effect.Effect<A, E>) =>
      Effect.runPromise(Effect.flatMap(MachineState, operation).pipe(Effect.provide(layer)));
    const name = `canonfig-rotation-fixture-${randomUUID()}`;
    const previous = "first fixture".repeat(700);
    const replacement = "第二 fixture 🔐".repeat(650);
    const store = (value: string) => use((machine) => machine.storeCredential({ name, value: Redacted.make(value) }));
    const children: Array<{ child: ReturnType<typeof spawn>; completed: Promise<unknown> }> = [];
    try {
      const reference = await store(previous);
      const load = () => use((machine) => machine.loadCredential({ reference })).then(Redacted.value);
      const remove = () => use((machine) => machine.removeCredential(reference));
      const target = `dev.canonfig.${String(reference).slice("credential-manager:".length)}`;
      const orphan = `${target}.canonfig.v1.${randomUUID().replaceAll("-", "")}.0`;
      const script = windowsCredentialAssemblyScript() + "\n$flags=[Reflection.BindingFlags]'NonPublic,Static';";
      const activePart = "$header=[CanonfigWinCred].GetMethod('ReadHeader',$flags).Invoke($null,[object[]]@($env:CANONFIG_TARGET,$false));"
        + "$id=$header.GetType().GetField('Id').GetValue($header);"
        + "$part=[CanonfigWinCred].GetMethod('PartName',$flags).Invoke($null,[object[]]@($env:CANONFIG_TARGET,$id,[int]0));";
      const runNative = async (command: string, part = orphan) => {
        const { stdout } = await promisify(execFile)(windowsPowerShellExecutable(), [
          "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script + command,
        ], {
          encoding: "utf8", timeout: 30_000,
          env: { ...process.env, ...Object.fromEntries(variables.map(({ name, value }) => [name, value])),
            CANONFIG_TARGET: target, CANONFIG_TEST_PART: part },
        });
        return stdout;
      };
      // Instrument only the native fixture assembly. Both processes call
      // the public operations with the same lock and generation logic as production.
      const selection = "Header header = ReadHeader(target, false);";
      const wait = "mutex.WaitOne();";
      expect(windowsCredentialNativeSource.split(selection)).toHaveLength(2);
      expect(windowsCredentialNativeSource.split(wait)).toHaveLength(2);
      const instrumented = windowsCredentialAssemblyScript(windowsCredentialNativeSource
        .replace(selection, selection + '\n        Console.WriteLine("selected"); Console.ReadLine();')
        .replace(wait, 'if (!mutex.WaitOne(0)) { Console.WriteLine("blocked"); mutex.WaitOne(); }'));
      const startNative = (command: string, signal: "selected" | "blocked") => {
        const processOptions = { ...process.env, ...Object.fromEntries(variables.map(({ name, value }) => [name, value])),
          CANONFIG_TARGET: target };
        const child = spawn(windowsPowerShellExecutable(), [
          "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", instrumented + "\n" + command,
        ], { stdio: "pipe", env: processOptions });
        const lines = createInterface({ input: child.stdout });
        let output = "";
        let stderr = "";
        lines.on("line", (line) => { if (line !== signal) output += line; });
        child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
        const deadline = setTimeout(() => child.kill(), 25_000);
        const completed = once(child, "close")
          .then(([code]) => ({ code, output, stderr }))
          .finally(() => clearTimeout(deadline));
        children.push({ child, completed });
        const ready = Promise.race([
          once(lines, "line", { signal: AbortSignal.timeout(20_000) }).then(([line]) => { expect(line).toBe(signal); }),
          completed.then((outcome) => { throw new Error(`Windows credential fixture exited before ${signal}: ${outcome.stderr}`); }),
        ]);
        return { child, completed, ready };
      };
      const nativeChecks = `
function Test-Part([string]$name){
  return $null -ne [CanonfigWinCred].GetMethod('ReadBytes',$flags).Invoke($null,[object[]]@($name,$true))
}
function Add-Orphan(){
  [CanonfigWinCred].GetMethod('WriteBytes',$flags).Invoke($null,[object[]]@($env:CANONFIG_TEST_PART,[byte[]]@(1,2,3)))
}
`;
      try {
        const oldPart = await runNative(nativeChecks + activePart + `
Add-Orphan
if (!(Test-Part $env:CANONFIG_TEST_PART)){throw 'The orphan fixture was not created'}
[Console]::Write($part)
`);
        const reader = startNative(
          "[Console]::Out.WriteLine([CanonfigWinCred]::Load($env:CANONFIG_TARGET))", "selected",
        );
        await reader.ready;
        const writer = startNative(
          "[CanonfigWinCred]::Store($env:CANONFIG_TARGET,[Console]::In.ReadToEnd())", "blocked",
        );
        writer.child.stdin.end(replacement);
        await writer.ready;
        // A third process can read the old part while the rotation waits.
        expect(await runNative(nativeChecks + "[Console]::Write((Test-Part $env:CANONFIG_TEST_PART))", oldPart)).toBe("True");
        expect(writer.child.exitCode).toBeNull();
        reader.child.stdin.end("\n");
        expect(await reader.completed).toMatchObject({ code: 0, output: previous });
        expect(await writer.completed).toMatchObject({ code: 0 });
        expect(await load()).toBe(replacement);
        const withoutPowerShell = windowsMachineStateLayer({ environment: [
          ...variables, { name: "CANONFIG_POWERSHELL", value: join(root, "missing-powershell.exe") },
        ] });
        const cached = await Effect.runPromise(Effect.flatMap(MachineState, (machine) => machine.loadCredential({ reference }))
          .pipe(Effect.provide(withoutPowerShell)));
        expect(Redacted.value(cached)).toBe(replacement);

        await runNative(nativeChecks + activePart + `
if (Test-Part ${JSON.stringify(oldPart)}){throw 'The retired generation survived rotation'}
if (Test-Part $env:CANONFIG_TEST_PART){throw 'The orphan survived rotation'}
if (!(Test-Part $part)){throw 'The current generation is missing'}
[CanonfigWinCred]::Remove($env:CANONFIG_TARGET)
if (Test-Part $part){throw 'The current generation survived removal'}
Add-Orphan
if (!(Test-Part $env:CANONFIG_TEST_PART)){throw 'The interrupted removal fixture was not created'}
try {
  [CanonfigWinCred]::Remove($env:CANONFIG_TARGET)
  throw 'Removal did not report the missing root'
} catch {
  if ($_.Exception.InnerException.NativeErrorCode -ne 1168){throw}
}
if (Test-Part $env:CANONFIG_TEST_PART){throw 'The interrupted generation survived removal'}
`);
      } finally {
        for (const { child } of children) {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }
        await Promise.allSettled(children.map(({ completed }) => completed));
        await remove().catch(() => undefined);
      }
      await expect(load()).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 150_000);
});

describe.skipIf(process.platform !== "win32")("Windows scheduled task policy repair", () => {
  it.each([
    ["priority", "$task.Settings.Priority=7;"],
    ["battery start", "$task.Settings.DisallowStartIfOnBatteries=$true;"],
    ["battery stop", "$task.Settings.StopIfGoingOnBatteries=$true;"],
  ])("repairs drifted %s settings", async (_setting, change) => {
    await Effect.runPromise(Effect.gen(function*() {
      const machine = yield* MachineState;
      const name = `canonfig-priority-${randomUUID()}`;
      const rendered = yield* machine.renderSchedulerJob({
        name,
        description: "Canonfig scheduled credential priority regression",
        executable: yield* machine.normalizePath({ path: process.execPath }),
        arguments: ["--version"],
        calendar: { kind: "daily", localTime: "00:00" },
      });
      try {
        yield* machine.installSchedulerJob(rendered);
        const powershell = yield* machine.normalizePath({
          path: join(process.env.SystemRoot ?? "C:\\Windows",
            "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        });
        const changed = yield* machine.runProcess({
          executable: powershell,
          arguments: [
            "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop';"
              + "$task=Get-ScheduledTask -TaskPath '\\Canonfig\\' -TaskName $env:CANONFIG_TEST_TASK;"
              + change + "$task|Set-ScheduledTask|Out-Null",
          ],
          environment: [{ name: "CANONFIG_TEST_TASK", value: name }],
          timeoutMilliseconds: 60_000,
          maximumOutputBytes: 1024 * 1024,
        });
        expect(changed.exitCode).toBe(0);
        const drifted = yield* machine.inspectSchedulerJob(rendered);
        expect(drifted.installed).toBe(true);
        expect(drifted.calendarMatches).toBe(true);
        expect(drifted.matches).toBe(false);
        yield* machine.installSchedulerJob(rendered);
        expect((yield* machine.inspectSchedulerJob(rendered)).matches).toBe(true);
      } finally {
        yield* machine.removeSchedulerJob(rendered);
      }
    }).pipe(Effect.provide(windowsMachineStateLayer())));
  });
});

describe("Windows Task Scheduler inspection", () => {
  it("requires both explicit battery-safe settings, including on existing jobs", () => {
    expect(windowsTaskBatteryPolicyMatches("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>")).toBe(true);
    for (const start of ["true", "false", undefined]) for (const stop of ["true", "false", undefined]) {
      const xml = (start === undefined ? "" : `<DisallowStartIfOnBatteries>${start}</DisallowStartIfOnBatteries>`)
        + (stop === undefined ? "" : `<StopIfGoingOnBatteries>${stop}</StopIfGoingOnBatteries>`);
      expect(windowsTaskBatteryPolicyMatches(xml)).toBe(start === "false" && stop === "false");
    }
  });
  it("decodes UTF-16LE task exports with a byte-order mark", () => {
    const xml = "<?xml version=\"1.0\"?><Task><Enabled>true</Enabled></Task>";
    const encoded = Buffer.from(`\ufeff${xml}`, "utf16le");
    expect(decodeWindowsTaskXml(encoded)).toBe(xml);
    expect(decodeWindowsTaskXml(Buffer.from(xml, "utf8"))).toBe(xml);
  });

  it("requires the installed weekly trigger to have the exact day set", () => {
    const exact = "<DaysOfWeek><Friday /><Monday /></DaysOfWeek>";
    const extra = "<DaysOfWeek><Monday /><Friday /><Sunday /></DaysOfWeek>";
    expect(windowsWeekdaysMatch(exact, ["Mon", "Fri"])).toBe(true);
    expect(windowsWeekdaysMatch(extra, ["Mon", "Fri"])).toBe(false);
  });

  it("requires daily and weekly recurrence intervals of one", () => {
    expect(windowsRecurrenceIntervalMatches("<DaysInterval>1</DaysInterval>", "daily")).toBe(true);
    expect(windowsRecurrenceIntervalMatches("<DaysInterval>2</DaysInterval>", "daily")).toBe(false);
    expect(windowsRecurrenceIntervalMatches("<WeeksInterval>1</WeeksInterval>", "weekly")).toBe(true);
    expect(windowsRecurrenceIntervalMatches("<WeeksInterval>2</WeeksInterval>", "weekly")).toBe(false);
  });

  it("requires the calendar trigger itself to be enabled", () => {
    expect(windowsTaskTriggerEnabled("<Enabled>true</Enabled>")).toBe(true);
    expect(windowsTaskTriggerEnabled("<Enabled>false</Enabled>")).toBe(false);
    expect(windowsTaskTriggerEnabled("<StartBoundary>2000-01-01T00:00:00</StartBoundary>"))
      .toBe(true);
  });

  it("reads the logon type and registration time from the exported task", () => {
    // H4: the task's InteractiveToken logon is what skips runs while logged off.
    const native = "<Task><RegistrationInfo><Date>2026-10-13T07:20:00Z</Date><Description>d</Description>"
      + "</RegistrationInfo><Principals><Principal id=\"Author\"><UserId>S-1-5-21-1</UserId>"
      + "<LogonType>InteractiveToken</LogonType></Principal></Principals></Task>";
    expect(windowsTaskRegistration(native)).toEqual({
      registeredAt: "2026-10-13T07:20:00Z",
      runsOnlyWhileLoggedOn: true,
    });
    expect(windowsTaskRegistration(native.replace("InteractiveToken", "Password")))
      .toMatchObject({ runsOnlyWhileLoggedOn: false });
    // Tasks from earlier releases carry no registration date.
    expect(windowsTaskRegistration("<Task><RegistrationInfo><Description>d</Description></RegistrationInfo></Task>"))
      .toEqual({ registeredAt: undefined, runsOnlyWhileLoggedOn: undefined });
  });

  it("keeps the last start time separate from the last completed result", () => {
    // Observed after a 07:34 trigger was skipped while logged off.
    expect(parseWindowsTaskRuntime("3|0|2026-10-13T07:22:01.0000000Z|2026-10-14T07:34:00.0000000Z"))
      .toEqual({
        state: 3,
        nextRun: "2026-10-14T07:34:00.0000000Z",
        lastStartedAt: "2026-10-13T07:22:01.0000000Z",
        lastResult: {
          succeeded: true,
          detail: "Task Scheduler last result 0x0",
          at: "2026-10-13T07:22:01.0000000Z",
        },
      });
    // 0x41303 (267011): the task has not run yet.
    expect(parseWindowsTaskRuntime("3|267011||2026-10-13T07:01:00.0000000Z"))
      .toMatchObject({ lastStartedAt: undefined, lastResult: undefined });
    // 0x41301: running now; it started, but has no result yet.
    expect(parseWindowsTaskRuntime("4|267009|2026-10-13T07:39:01.0000000Z|"))
      .toMatchObject({ lastStartedAt: "2026-10-13T07:39:01.0000000Z", lastResult: undefined, nextRun: undefined });
    expect(parseWindowsTaskRuntime("garbage")).toBeUndefined();
  });

  it("distinguishes a missing task from scheduler query failures", () => {
    const query = (exitCode: number, standardError: string) => ({
      exitCode,
      standardOutput: new Uint8Array(),
      standardError: Buffer.from(standardError),
    });
    expect(windowsTaskQueryReportsAbsence(
      query(1, "ERROR: 0x80070002"),
    )).toBe(true);
    expect(windowsTaskQueryReportsAbsence(
      query(1, "FEHLER: Das System kann die angegebene Datei nicht finden."),
    )).toBe(false);
    expect(windowsTaskQueryReportsAbsence(
      query(1, "ERROR: Access is denied."),
    )).toBe(false);
    expect(windowsTaskQueryReportsAbsence(query(0, ""))).toBe(false);
    expect(windowsTaskProbeReportsAbsence(query(3, ""))).toBe(true);
    expect(windowsTaskProbeReportsAbsence(query(2, ""))).toBe(false);
  });
});

machineStateContract("Windows", {
  platform: "windows",
  executable: process.execPath,
  nativeOperations: process.platform === "win32",
  pathJoin: (first, ...parts) => win32.join(windowsRoot(first), ...parts),
  expectedUserDirectories: (root) => {
    const nativeRoot = windowsRoot(root);
    return {
      home: win32.join(nativeRoot, "home"),
      config: win32.join(nativeRoot, "config"),
      data: win32.join(nativeRoot, "data"),
      cache: win32.join(nativeRoot, "data"),
    };
  },
  localFileLayer: (root) => {
    const nativeRoot = windowsRoot(root);
    return windowsMachineStateLayer({
      credentialPolicy: {
        kind: "local-file",
        path: win32.join(nativeRoot, "credentials"),
      },
      environment: environment(root),
    });
  },
  secureStoreLayer: (root) =>
    windowsMachineStateLayer({
      credentialPolicy: { kind: "secure-store" },
      credentialStoreAccess: "unavailable",
      environment: environment(root),
    }),
  schedulerAssertions: (rendered) => {
    expect(rendered.service).toContain("New-ScheduledTaskAction");
    expect(rendered.service).toContain("-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries");
    expect(rendered.service).toContain("\"a value\"");
    expect(rendered.schedule).toContain("New-ScheduledTaskTrigger -Daily -At '00:00'");
    expect(rendered.schedule).toContain("Register-ScheduledTask");
  },
});

describe("Windows harness roots", () => {
  const profile = "C:\\Users\\operator";
  const appData = "C:\\Users\\operator\\AppData\\Roaming";
  const model: CanonicalModel = {
    folder: `${profile}\\.canonfig`,
    harnesses: ["devin", "copilot-cli"],
    rules: [],
    skills: [],
    agents: [],
    commands: [],
    hooks: [],
    mcp: [],
    settings: {},
  };
  const layout = (harness: TargetId, extra: ReadonlyArray<{ name: string; value: string }> = []) => {
    const environment = [
      { name: "USERPROFILE", value: profile },
      { name: "APPDATA", value: appData },
      { name: "LOCALAPPDATA", value: `${profile}\\AppData\\Local` },
      ...extra,
    ];
    const context = Effect.runSync(rootContext((name) => environment.find((entry) => entry.name === name)?.value).pipe(
      Effect.provide(windowsMachineStateLayer({ environment })),
    ));
    return adapterFor(harness).layout(context, model);
  };

  it("puts Devin under %APPDATA% and keeps its credentials out of every surface", () => {
    const devin = layout("devin");
    expect(devin.root).toBe(`${appData}\\devin`);
    expect(devin.neverTouch).toContain(`${appData}\\devin\\credentials.toml`);
    for (const surface of devin.surfaces) {
      expect(surface.target.startsWith(profile)).toBe(true);
      expect(surface.target).not.toBe(`${appData}\\devin\\credentials.toml`);
    }
  });

  it("puts Copilot under %USERPROFILE% unless COPILOT_HOME is set", () => {
    expect(layout("copilot-cli").root).toBe(`${profile}\\.copilot`);
    expect(layout("copilot-cli", [{ name: "COPILOT_HOME", value: `${profile}\\copilot-home` }]).root)
      .toBe(`${profile}\\copilot-home`);
  });
});
