import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { Cause, Effect, Redacted, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { CredentialStorageError } from "../src/machine/machine-state.errors.ts";
import { MachineState } from "../src/machine/machine-state.service.ts";
import { CredentialReference } from "../src/domain/brand.ts";
import { installedSystemdCommand } from "../src/machine/installed-scheduler-command.ts";
import { linuxSystemExecutable } from "../src/machine/system-executable.ts";
import { machineStateContract } from "./contract/machine-state.contract.ts";
import { stateRepositoryLayer } from "../src/state/state-repository.layer.ts";
import { StateRepository } from "../src/state/state-repository.service.ts";

const environment = (root: string) => [
  { name: "HOME", value: join(root, "home") },
  { name: "XDG_CONFIG_HOME", value: join(root, "config") },
  { name: "XDG_DATA_HOME", value: join(root, "data") },
  { name: "XDG_CACHE_HOME", value: join(root, "cache") },
  { name: "PATH", value: dirnameOfExecutable },
];

const dirnameOfExecutable = dirname(process.execPath);

machineStateContract("Linux", {
  platform: "linux",
  executable: process.execPath,
  localFileLayer: (root) =>
    linuxMachineStateLayer({
      credentialDirectory: join(root, "credentials"),
      environment: environment(root),
    }),
  unavailableCredentialLayer: (root) =>
    linuxMachineStateLayer({
      credentialAvailable: false,
      environment: environment(root),
    }),
});

describe("npm executable discovery", () => {
  // A service manager or scheduler starts Canonfig without the shell's PATH,
  // so an npm-installed tool next to an nvm Node is not on PATH. The npm
  // destination must still find it beside the Node running Canonfig.
  it("finds a tool installed beside the running Node without PATH or an npm binding", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-npm-discovery-"));
    try {
      const found = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* machine.findExecutable({
          name: basename(process.execPath), installMethods: [{ method: "npm" }], searchPath: [],
        });
      }).pipe(Effect.provide(linuxMachineStateLayer({
        credentialDirectory: join(root, "credentials"), environment: environment(root),
      }))));
      expect(found.path.absolute).toBe(process.execPath);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("uses runtimeExecutable instead of process.execPath for npm install destinations when provided", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-npm-runtime-"));
    try {
      const otherBin = join(root, "other-node", "bin");
      mkdirSync(otherBin, { recursive: true });
      const otherNode = join(otherBin, "custom-node");
      const otherTool = join(otherBin, "scheduled-only-tool");
      writeFileSync(otherNode, "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(otherTool, "#!/bin/sh\n", { mode: 0o755 });
      const layer = linuxMachineStateLayer({
        credentialDirectory: join(root, "credentials"),
        environment: environment(root),
        runtimeExecutable: otherNode,
      });
      const found = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* machine.findExecutable({
          name: "scheduled-only-tool", installMethods: [{ method: "npm" }], searchPath: [],
        });
      }).pipe(Effect.provide(layer)));
      expect(found.path.absolute).toBe(otherTool);
      const missingSetup = await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* machine.findExecutable({
          name: basename(process.execPath), installMethods: [{ method: "npm" }], searchPath: [],
        });
      }).pipe(Effect.provide(layer), Effect.result));
      if (dirname(process.execPath) !== otherBin) expect(missingSetup._tag).toBe("Failure");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("system tool discovery", () => {
  const installed = (...paths: string[]) => (candidate: string) => paths.includes(candidate);

  it("finds systemctl in the NixOS system profile when /usr/bin has none", () => {
    expect(linuxSystemExecutable("systemctl", "", installed("/run/current-system/sw/bin/systemctl")))
      .toBe("/run/current-system/sw/bin/systemctl");
  });

  it("prefers system directories over PATH and ignores relative PATH entries", () => {
    expect(linuxSystemExecutable("systemctl", "./bin:/home/u/bin", installed(
      "/home/u/bin/systemctl", "/usr/bin/systemctl", "bin/systemctl",
    ))).toBe("/usr/bin/systemctl");
    expect(linuxSystemExecutable("loginctl", "./bin:/opt/systemd/bin", installed(
      "bin/loginctl", "/opt/systemd/bin/loginctl",
    ))).toBe("/opt/systemd/bin/loginctl");
  });

  it.skipIf(process.platform === "win32")("skips directories and non-executable files and accepts symlinked executables", () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-system-tool-"));
    try {
      const name = "canonfig-test-systemctl";
      mkdirSync(join(root, "first", name), { recursive: true });
      mkdirSync(join(root, "second"));
      mkdirSync(join(root, "store"));
      mkdirSync(join(root, "third"));
      const nonExecutable = join(root, "second", name);
      writeFileSync(nonExecutable, "#!/bin/sh\n");
      chmodSync(nonExecutable, 0o644);
      const target = join(root, "store", name);
      writeFileSync(target, "#!/bin/sh\n");
      chmodSync(target, 0o755);
      const linked = join(root, "third", name);
      symlinkSync(target, linked);
      expect(linuxSystemExecutable(name, `${join(root, "first")}:${join(root, "second")}:${join(root, "third")}`))
        .toBe(linked);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("names /usr/bin when the tool is nowhere", () => {
    expect(linuxSystemExecutable("systemd-run", "/opt/bin", installed())).toBe("/usr/bin/systemd-run");
  });
});

describe("credential staging ownership", () => {
  it("does not write credential bytes when beforeStore fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-hook-failure-"));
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
      }).pipe(Effect.provide(linuxMachineStateLayer({
        credentialDirectory: store, environment: environment(root),
      }))));
      expect(error.message).toBe("ownership write failed");
      expect(existsSync(store) ? readdirSync(store) : []).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["before-write", "after-write"])("recovers staged ownership after an isolated child exits %s", async (phase) => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-hook-interruption-"));
    const store = join(root, "credentials");
    const path = join(root, "state.sqlite");
    const moduleUrl = (relative: string) => JSON.stringify(pathToFileURL(
      join(import.meta.dirname, "../src", relative),
    ).href);
    // Only this disposable child exits abruptly; it cannot touch operator state.
    const child = `
      import { Effect, Layer, Redacted } from "effect";
      import { linuxMachineStateLayer } from ${moduleUrl("machine/linux.layer.ts")};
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
        linuxMachineStateLayer({
          credentialDirectory: ${JSON.stringify(store)}
        })
      ))));
    `;
    try {
      const exited = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", child], {
        encoding: "utf8", timeout: 30_000,
        env: {
          ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"),
          XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
        },
      });
      expect(exited.status, exited.stderr).toBe(73);
      expect(existsSync(store) ? readdirSync(store).length : 0).toBe(phase === "after-write" ? 1 : 0);
      const owned = await Effect.runPromise(Effect.gen(function*() {
        const repository = yield* StateRepository;
        yield* repository.recoverEnrollmentCredentialStaging();
        return yield* repository.listEnrollmentCredentialRetirements();
      }).pipe(Effect.provide(stateRepositoryLayer(path))));
      expect(owned).toHaveLength(1);
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        for (const entry of owned) yield* machine.removeCredential(entry.credentialReference);
      }).pipe(Effect.provide(linuxMachineStateLayer({
        credentialDirectory: store, environment: environment(root),
      }))));
      expect(existsSync(store) ? readdirSync(store) : []).toEqual([]);
      const remaining = await Effect.runPromise(Effect.gen(function*() {
        const repository = yield* StateRepository;
        for (const entry of owned) yield* repository.completeEnrollmentCredentialRetirement(entry.credentialReference);
        return yield* repository.listEnrollmentCredentialRetirements();
      }).pipe(Effect.provide(stateRepositoryLayer(path))));
      expect(remaining).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("keeps local deletion failures visible and ignores only missing files", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-linux-remove-"));
    const store = join(root, "credentials");
    try {
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const reference = yield* machine.storeCredential({ name: "remove", value: Redacted.make("private fixture value") });
        yield* machine.removeCredential(reference);
        yield* machine.removeCredential(reference);
        mkdirSync(String(reference).slice("local-file:".length));
        expect((yield* Effect.result(machine.removeCredential(reference)))._tag).toBe("Failure");
      }).pipe(Effect.provide(linuxMachineStateLayer({
        credentialDirectory: store, environment: environment(root),
      }))));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("portable safe-root mutation", () => {
  it("reads a bounded prefix without weakening the whole-file size limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-read-prefix-"));
    try {
      const file = join(root, "bytes");
      writeFileSync(file, Buffer.from([0, 1, 255, 4]));
      await Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: file });
        const prefix = yield* machine.readFile({ path, maximumBytes: 4, prefixBytes: 3 });
        expect([...prefix]).toEqual([0, 1, 255]);
        const refused = yield* machine.readFile({
          path, maximumBytes: 3, prefixBytes: 1,
        }).pipe(Effect.flip);
        expect(refused._tag).toBe("FileSizeLimitError");
      }).pipe(Effect.provide(linuxMachineStateLayer({ environment: environment(root) }))));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists every entry beneath a managed directory without following symlinks out", async () => {
    // Observation only ever inspected owned and desired paths, so a file the
    // operator added was invisible and therefore unremovable, which made
    // `replace` behave exactly like `mirror-owned` for anything foreign.
    const root = mkdtempSync(join(tmpdir(), "canonfig-list-directory-"));
    const managed = join(root, "managed");
    const outside = join(root, "outside");
    mkdirSync(join(managed, "nested"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(managed, "owned.txt"), "owned");
    writeFileSync(join(managed, "foreign.txt"), "foreign");
    writeFileSync(join(managed, "nested", "deep.txt"), "deep");
    writeFileSync(join(outside, "secret.txt"), "must not be listed");
    symlinkSync(outside, join(managed, "link"));

    const listed = await Effect.runPromise(
      Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: managed });
        return yield* machine.listDirectory(path);
      }).pipe(Effect.provide(
        linuxMachineStateLayer({
          credentialDirectory: join(root, "credentials"),
          environment: environment(root),
        }),
      )),
    );

    expect(listed.map((entry) => `${entry.path}:${entry.kind}`)).toEqual([
      "foreign.txt:regular",
      "link:symlink",
      "nested:directory",
      "nested/deep.txt:regular",
      "owned.txt:regular",
    ]);
    // The symlinked directory is reported but never descended into, so a link
    // cannot walk the listing out of the managed root.
    expect(listed.some((entry) => entry.path.includes("secret"))).toBe(false);
  });

  it("lists nothing for a directory that does not exist", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-list-absent-"));
    const listed = await Effect.runPromise(
      Effect.gen(function*() {
        const machine = yield* MachineState;
        const path = yield* machine.normalizePath({ path: join(root, "absent") });
        return yield* machine.listDirectory(path);
      }).pipe(Effect.provide(
        linuxMachineStateLayer({
          credentialDirectory: join(root, "credentials"),
          environment: environment(root),
        }),
      )),
    );
    expect(listed).toEqual([]);
  });

  it("replaces an empty directory with a standalone symlink but preserves non-empty directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-standalone-symlink-"));
    try {
      const empty = join(root, "empty");
      const blocked = join(root, "blocked");
      const target = join(root, "target.txt");
      mkdirSync(empty);
      mkdirSync(blocked);
      writeFileSync(join(blocked, "child.txt"), "preserve");
      writeFileSync(target, "target");
      const layer = linuxMachineStateLayer({ environment: environment(root) });

      await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const emptyPath = yield* machine.normalizePath({ path: empty });
          yield* machine.replaceSymlink({ path: emptyPath, target });
        }).pipe(Effect.provide(layer)),
      );
      expect(readlinkSync(empty)).toBe(target);

      await expect(Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const blockedPath = yield* machine.normalizePath({ path: blocked });
          yield* machine.replaceSymlink({ path: blockedPath, target });
        }).pipe(Effect.provide(layer)),
      )).rejects.toMatchObject({
        _tag: "MachineFilesystemError",
        operation: "replace symlink",
      });
      expect(readFileSync(join(blocked, "child.txt"), "utf8")).toBe("preserve");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("copies a root-contained source while atomically replacing a final symlink", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-portable-safe-root-"));
    try {
      const managed = join(root, "managed");
      const target = join(managed, "nested", "settings.json");
      const outside = join(root, "outside.json");
      const source = join(managed, "source.txt");
      mkdirSync(managed);
      writeFileSync(outside, "outside");
      writeFileSync(source, "managed");

      await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const managedPath = yield* machine.normalizePath({ path: managed });
          const targetPath = yield* machine.normalizePath({ path: target });
          const outsidePath = yield* machine.normalizePath({ path: outside });
          const sourcePath = yield* machine.normalizePath({ path: source });
          const sourceDigest = (yield* machine.digestFile({ path: sourcePath })).value;
          yield* machine.mutateWithinRoot({
            root: managedPath,
            path: targetPath,
            mutation: {
              kind: "symlink",
              target: outsidePath.absolute,
            },
          });
          const bounded = yield* machine.mutateWithinRoot({
            root: managedPath,
            path: targetPath,
            mutation: {
              kind: "write",
              content: { file: source, digest: sourceDigest, maximumBytes: 6 },
            },
          }).pipe(Effect.exit);
          expect(bounded._tag).toBe("Failure");
          expect(readFileSync(target, "utf8")).toBe("outside");
          yield* machine.mutateWithinRoot({
            root: managedPath,
            path: targetPath,
            mutation: {
              kind: "write",
              content: { file: source, digest: sourceDigest, maximumBytes: 7 },
            },
          });
        }).pipe(Effect.provide(linuxMachineStateLayer({
          environment: environment(root),
        }))),
      );

      expect(readFileSync(target, "utf8")).toBe("managed");
      expect(readFileSync(outside, "utf8")).toBe("outside");
      expect(readFileSync(source, "utf8")).toBe("managed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("replaces conflicting final object kinds but preserves non-empty directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-portable-safe-root-"));
    try {
      const managed = join(root, "managed");
      const target = join(managed, "entry");
      const blocked = join(managed, "blocked");
      mkdirSync(managed);
      writeFileSync(target, "file");
      mkdirSync(blocked);
      writeFileSync(join(blocked, "child.txt"), "preserve");
      const layer = linuxMachineStateLayer({
        environment: environment(root),
        safeRootMutationStrategy: "portable",
      });

      const kinds = await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const managedPath = yield* machine.normalizePath({ path: managed });
          const targetPath = yield* machine.normalizePath({ path: target });
          yield* machine.mutateWithinRoot({
            root: managedPath,
            path: targetPath,
            mutation: { kind: "directory", mode: 0o700 },
          });
          const directory = yield* machine.inspectPath(targetPath);
          yield* machine.mutateWithinRoot({
            root: managedPath,
            path: targetPath,
            mutation: {
              kind: "write",
              content: new TextEncoder().encode("replacement"),
            },
          });
          const regular = yield* machine.inspectPath(targetPath);
          return { directory, regular };
        }).pipe(Effect.provide(layer)),
      );

      expect(kinds).toMatchObject({
        directory: { kind: "directory" },
        regular: { kind: "regular" },
      });
      expect(readFileSync(target, "utf8")).toBe("replacement");

      await expect(Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const managedPath = yield* machine.normalizePath({ path: managed });
          const blockedPath = yield* machine.normalizePath({ path: blocked });
          yield* machine.mutateWithinRoot({
            root: managedPath,
            path: blockedPath,
            mutation: {
              kind: "write",
              content: new TextEncoder().encode("replacement"),
            },
          });
        }).pipe(Effect.provide(layer)),
      )).rejects.toMatchObject({
        _tag: "MachineFilesystemError",
        operation: "mutate managed path",
      });
      expect(readFileSync(join(blocked, "child.txt"), "utf8")).toBe("preserve");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when an ancestor is a symlink", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-portable-safe-root-"));
    try {
      const managed = join(root, "managed");
      const outside = join(root, "outside");
      const outsideFile = join(outside, "settings.json");
      mkdirSync(managed);
      mkdirSync(outside);
      writeFileSync(outsideFile, "outside");
      symlinkSync(outside, join(managed, "nested"));

      await expect(Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const managedPath = yield* machine.normalizePath({ path: managed });
          const targetPath = yield* machine.normalizePath({
            path: join(managed, "nested", "settings.json"),
          });
          yield* machine.mutateWithinRoot({
            root: managedPath,
            path: targetPath,
            mutation: {
              kind: "write",
              content: new TextEncoder().encode("managed"),
            },
          });
        }).pipe(Effect.provide(linuxMachineStateLayer({
          environment: environment(root),
        }))),
      )).rejects.toMatchObject({
        _tag: "MachineFilesystemError",
        operation: "mutate managed path",
      });
      expect(readFileSync(outsideFile, "utf8")).toBe("outside");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("inspects final objects without following links and refuses non-regular reads", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-no-follow-"));
    try {
      const outside = join(root, "outside.txt");
      const link = join(root, "link.txt");
      const directory = join(root, "directory");
      writeFileSync(outside, "outside");
      mkdirSync(directory);
      symlinkSync(outside, link);

      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const linkPath = yield* machine.normalizePath({ path: link });
          const directoryPath = yield* machine.normalizePath({ path: directory });
          const specialPath = yield* machine.normalizePath({ path: "/dev/null" });
          const linkKind = yield* machine.inspectPath(linkPath);
          const directoryKind = yield* machine.inspectPath(directoryPath);
          const specialKind = yield* machine.inspectPath(specialPath);
          const linkDigest = yield* machine.digestFile({ path: linkPath }).pipe(Effect.exit);
          const linkRead = yield* machine.readFile({
            path: linkPath,
            maximumBytes: 1024,
          }).pipe(Effect.exit);
          const directoryDigest = yield* machine.digestFile({ path: directoryPath }).pipe(Effect.exit);
          return { linkKind, directoryKind, specialKind, linkDigest, linkRead, directoryDigest };
        }).pipe(Effect.provide(linuxMachineStateLayer({
          environment: environment(root),
        }))),
      );

      expect(result.linkKind).toMatchObject({ kind: "symlink" });
      expect(result.directoryKind).toMatchObject({ kind: "directory" });
      expect(result.specialKind).toMatchObject({ kind: "special" });
      expect(result.linkDigest._tag).toBe("Failure");
      expect(result.linkRead._tag).toBe("Failure");
      expect(result.directoryDigest._tag).toBe("Failure");
      expect(readFileSync(outside, "utf8")).toBe("outside");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("systemd unit rendering", () => {
  it("canonicalizes IANA timezone spelling and rejects numeric offsets", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-systemd-timezone-"));
    try {
      const render = (timezone: string) => Effect.runPromise(Effect.gen(function*() {
        const machine = yield* MachineState;
        return yield* machine.renderSchedulerJob({
          name: "canonfig-sync", description: "timezone fixture",
          executable: { platform: "linux", absolute: "/usr/bin/node" }, arguments: ["sync"],
          calendar: { kind: "daily", localTime: "02:30", timezone },
        });
      }).pipe(Effect.provide(linuxMachineStateLayer({ environment: environment(root) }))));
      expect((await render("europe/berlin")).schedule).toContain("OnCalendar=*-*-* 02:30:00 Europe/Berlin");
      expect((await render("EUROPE/BERLIN")).schedule).toContain("OnCalendar=*-*-* 02:30:00 Europe/Berlin");
      await expect(render("+05:30")).rejects.toThrow("timezone");
      await expect(render("-08:00")).rejects.toThrow("timezone");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  // Checked against systemd 249 with a real user unit: "%%" collapses to "%" at
  // load time and "$$" to "$" at start time, inside double quotes too, while a
  // bare "%h" or "${HOME}" expands to the home directory. The program path is
  // the exception: systemd leaves "$" alone there and "$$" fails to start. The
  // asserted line is the one that parses back to the original argv.
  it("escapes specifier and variable characters so ExecStart parses back to the argv", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-systemd-render-"));
    try {
      const rendered = await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          return yield* machine.renderSchedulerJob({
            name: "canonfig-sync",
            description: "Canonfig follower synchronization",
            executable: { platform: "linux", absolute: "/home/user/.nvm/v24%h$1/bin/node" },
            arguments: ["sync", "--path", 'a "100%" ${HOME} $HOME \\ value'],
            calendar: { kind: "daily", localTime: "00:00" },
          });
        }).pipe(Effect.provide(linuxMachineStateLayer({ environment: environment(root) }))),
      );

      expect(rendered.service).toContain(
        'ExecStart="/home/user/.nvm/v24%%h$1/bin/node" "sync" "--path" '
          + '"a \\"100%%\\" $${HOME} $$HOME \\\\ value"',
      );
      expect(rendered.service).toContain(
        'Environment="PATH=/home/user/.nvm/v24%%h$1/bin:/usr/local/bin:/usr/bin:/bin"',
      );
      expect(installedSystemdCommand(rendered.service)).toEqual({
        executable: "/home/user/.nvm/v24%h$1/bin/node",
        arguments: ["sync", "--path", 'a "100%" ${HOME} $HOME \\ value'],
        searchPath: ["/home/user/.nvm/v24%h$1/bin", "/usr/local/bin", "/usr/bin", "/bin"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("escapes quotes, backslashes, specifiers, and control characters in Environment=PATH and round-trips cleanly", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-systemd-env-escape-"));
    try {
      const trickyDirectory = '/opt/my"dir\\a%20\t" "LD_PRELOAD=/tmp/pwn.so';
      const trickyExecutable = trickyDirectory + "/node";
      const rendered = await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          return yield* machine.renderSchedulerJob({
            name: "canonfig-sync",
            description: "Canonfig follower synchronization",
            executable: { platform: "linux", absolute: trickyExecutable },
            arguments: ["sync"],
            calendar: { kind: "daily", localTime: "00:00" },
          });
        }).pipe(Effect.provide(linuxMachineStateLayer({ environment: environment(root) }))),
      );

      const envLines = rendered.service.split("\n").filter((line) => line.startsWith("Environment="));
      expect(envLines).toHaveLength(1);
      expect(envLines[0]).toBe(
        'Environment="PATH=/opt/my\\"dir\\\\a%%20\\x09\\" \\"LD_PRELOAD=/tmp/pwn.so:/usr/local/bin:/usr/bin:/bin"',
      );
      expect(installedSystemdCommand(rendered.service)).toEqual({
        executable: trickyExecutable,
        arguments: ["sync"],
        searchPath: [trickyDirectory, "/usr/local/bin", "/usr/bin", "/bin"],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("bounded process cleanup", () => {
  it("terminates the process group after a timeout", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-process-tree-"));
    const childPidPath = join(root, "child.pid");
    try {
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(childPidPath)}, String(child.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const exit = await Effect.runPromise(
        Effect.gen(function*() {
          const machine = yield* MachineState;
          const executable = yield* machine.normalizePath({ path: process.execPath });
          return yield* machine.runProcess({
            executable,
            arguments: ["-e", parentScript],
            timeoutMilliseconds: 500,
            maximumOutputBytes: 1024,
          }).pipe(Effect.exit);
        }).pipe(Effect.provide(linuxMachineStateLayer({ environment: environment(root) }))),
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") return;
      expect(Cause.pretty(exit.cause)).toContain("ProcessTimeoutError");
      const childPid = Number(readFileSync(childPidPath, "utf8"));
      await expect.poll(() => {
        try {
          process.kill(childPid, 0);
          return true;
        } catch {
          return false;
        }
      }, { timeout: 2_000 }).toBe(false);
    } finally {
      if (existsSync(childPidPath)) {
        const childPid = Number(readFileSync(childPidPath, "utf8"));
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // The expected path: the timed-out process group is already gone.
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const roundTrip = (value: string) =>
  Effect.gen(function*() {
    const machine = yield* MachineState;
    const reference = yield* machine.storeCredential({
      name: "canonfig-shared-secret:big",
      value: Redacted.make(value),
    });
    const loaded = yield* machine.loadCredential({ reference });
    return { reference: String(reference), value: Redacted.value(loaded) };
  });

describe("Autonomous outside-folder private credential storage", () => {
  it("defaults outside ~/.canonfig/ under XDG_DATA_HOME or ~/.local/share", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-linux-cred-dir-"));
    try {
      const home = join(root, "home");
      const defaultCap = await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.credentialCapability()).pipe(
          Effect.provide(linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }] })),
        ),
      );
      expect(defaultCap).toEqual({
        kind: "local-file",
        path: { platform: "linux", absolute: join(home, ".local", "share", "canonfig", "credentials") },
      });

      const xdgCap = await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.credentialCapability()).pipe(
          Effect.provide(linuxMachineStateLayer({
            environment: [{ name: "HOME", value: home }, { name: "XDG_DATA_HOME", value: join(root, "xdg-data") }],
          })),
        ),
      );
      expect(xdgCap).toEqual({
        kind: "local-file",
        path: { platform: "linux", absolute: join(root, "xdg-data", "canonfig", "credentials") },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("round-trips 12000-byte UTF-8 secrets, BOM, and newlines byte-exact with 0700/0600 permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-linux-creds-"));
    const store = join(root, "xdg-data", "canonfig", "credentials");
    const layer = linuxMachineStateLayer({
      environment: [{ name: "HOME", value: join(root, "home") }, { name: "XDG_DATA_HOME", value: join(root, "xdg-data") }],
    });
    try {
      const big = `a${"é".repeat(5999)}z`;
      expect(Buffer.byteLength(big, "utf8")).toBe(12000);
      for (const value of [big, "\uFEFFleading BOM", "X\n\n", "value\r\n", "\n\nleading", "single\n"]) {
        const stored = await Effect.runPromise(roundTrip(value).pipe(Effect.provide(layer)));
        expect(stored.value).toBe(value);
        const filePath = stored.reference.slice("local-file:".length);
        expect(statSync(store).mode & 0o777).toBe(0o700);
        expect(statSync(filePath).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads and removes default-store credentials when XDG_DATA_HOME is overridden", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-linux-xdg-override-"));
    try {
      const home = join(root, "home");
      const defaultLayer = linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }] });
      const overriddenLayer = linuxMachineStateLayer({
        environment: [
          { name: "HOME", value: home },
          { name: "XDG_DATA_HOME", value: join(root, "wrapper-data") },
        ],
      });
      const reference = await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.storeCredential({
          name: "canonfig-shared-secret:xdg-override",
          value: Redacted.make("stored-under-default-home"),
        })).pipe(Effect.provide(defaultLayer)),
      );
      const loaded = await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.loadCredential({ reference })).pipe(Effect.provide(overriddenLayer)),
      );
      expect(Redacted.value(loaded)).toBe("stored-under-default-home");

      await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.removeCredential(reference)).pipe(Effect.provide(overriddenLayer)),
      );
      const afterRemove = await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.loadCredential({ reference })).pipe(
          Effect.provide(defaultLayer),
          Effect.flip,
        ),
      );
      expect(afterRemove._tag).toBe("CredentialStorageError");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects credentials outside both XDG_DATA_HOME and the platform default directory with a path-mismatch diagnostic", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-linux-xdg-outside-"));
    try {
      const home = join(root, "home");
      const otherLayer = linuxMachineStateLayer({
        environment: [
          { name: "HOME", value: home },
          { name: "XDG_DATA_HOME", value: join(root, "other-xdg") },
        ],
      });
      const overriddenLayer = linuxMachineStateLayer({
        environment: [
          { name: "HOME", value: home },
          { name: "XDG_DATA_HOME", value: join(root, "wrapper-data") },
        ],
      });
      const reference = await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.storeCredential({
          name: "canonfig-shared-secret:foreign-xdg",
          value: Redacted.make("stored-under-other-xdg"),
        })).pipe(Effect.provide(otherLayer)),
      );
      const failure = await Effect.runPromise(
        Effect.flatMap(MachineState, (m) => m.loadCredential({ reference })).pipe(
          Effect.provide(overriddenLayer),
          Effect.flip,
        ),
      );
      expect(failure._tag).toBe("CredentialStorageError");
      expect(failure.message).toContain("outside the private credential directory");
      expect(failure.message).toContain("XDG_DATA_HOME");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects symlinks inside the credential directory and symlinked credential roots on load", async () => {
    const root = mkdtempSync(join(tmpdir(), "canonfig-linux-cred-symlink-"));
    try {
      const store = join(root, "credentials");
      mkdirSync(store, { mode: 0o700 });
      const outside = join(root, "outside-secret.txt");
      writeFileSync(outside, "TOP_SECRET_OUTSIDE_FILE", { mode: 0o600 });

      const layer = linuxMachineStateLayer({
        credentialDirectory: store,
        environment: environment(root),
      });

      const realRef = await Effect.runPromise(
        Effect.flatMap(MachineState, (machine) =>
          machine.storeCredential({ name: "legit", value: Redacted.make("legit-value") }),
        ).pipe(Effect.provide(layer)),
      );

      const externalLink = join(store, "external.credential");
      symlinkSync(outside, externalLink);
      const externalFailure = await Effect.runPromise(
        Effect.flatMap(MachineState, (machine) =>
          machine.loadCredential({ reference: Schema.decodeUnknownSync(CredentialReference)("local-file:" + externalLink) }),
        ).pipe(Effect.provide(layer), Effect.flip),
      );
      expect(externalFailure._tag).toBe("CredentialStorageError");
      expect(externalFailure.message).toContain("symbolic link");

      const internalLink = join(store, "internal.credential");
      symlinkSync(String(realRef).slice("local-file:".length), internalLink);
      const internalFailure = await Effect.runPromise(
        Effect.flatMap(MachineState, (machine) =>
          machine.loadCredential({ reference: Schema.decodeUnknownSync(CredentialReference)("local-file:" + internalLink) }),
        ).pipe(Effect.provide(layer), Effect.flip),
      );
      expect(internalFailure._tag).toBe("CredentialStorageError");
      expect(internalFailure.message).toContain("symbolic link");

      const danglingLink = join(store, "dangling.credential");
      symlinkSync(join(root, "missing"), danglingLink);
      const danglingFailure = await Effect.runPromise(
        Effect.flatMap(MachineState, (machine) =>
          machine.loadCredential({ reference: Schema.decodeUnknownSync(CredentialReference)("local-file:" + danglingLink) }),
        ).pipe(Effect.provide(layer), Effect.flip),
      );
      expect(danglingFailure._tag).toBe("CredentialStorageError");
      expect(danglingFailure.message).toContain("symbolic link");

      const linkedStore = join(root, "linked-credentials");
      symlinkSync(store, linkedStore);
      const linkedLayer = linuxMachineStateLayer({
        credentialDirectory: linkedStore,
        environment: environment(root),
      });
      const linkedRef = Schema.decodeUnknownSync(CredentialReference)(
        "local-file:" + join(linkedStore, basename(String(realRef).slice("local-file:".length))),
      );
      const rootFailure = await Effect.runPromise(
        Effect.flatMap(MachineState, (machine) => machine.loadCredential({ reference: linkedRef })).pipe(
          Effect.provide(linkedLayer),
          Effect.flip,
        ),
      );
      expect(rootFailure._tag).toBe("CredentialStorageError");
      expect(rootFailure.message).toContain("real directory");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
