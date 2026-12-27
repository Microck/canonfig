import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Effect, Layer, Redacted, Schema } from "effect";
import { transportEnvironment } from "../../src/git/git-transport.ts";
import { afterEach, describe, expect, it } from "vitest";
import { requireCapturePermission, validateBackupPolicy } from "../../src/backup/backup-config.ts";
import { encodeBackup } from "../../src/backup/backup-codec.ts";
import { hashBackupFile } from "../../src/backup/backup-io.ts";
import { openBackupStorage } from "../../src/backup/backup-storage.ts";
import { backupCommand } from "../../src/backup/backup.ts";
import { defaultBackupPolicy, LocalBackups, retainedSnapshots, type BackupPolicy, type LocalBackupPolicy, type BackupRequest, BackupSnapshot } from "../../src/backup/backup.types.ts";
import { GuiBackupList } from "../../src/gui/contract/backup.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { encodeTar } from "../../src/projection/archive-tar.ts";
import { synchronizeLocal } from "../../src/projection/sync.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const fixture = (path = process.env.PATH ?? "") => {
  const root = mkdtempSync(join(tmpdir(), "canonfig-backup-test-"));
  roots.push(root);
  const home = join(root, "home");
  const folder = join(home, ".canonfig");
  mkdirSync(folder, { recursive: true });
  const original = "# Backup fixture\nPreserve these exact bytes.\n";
  writeFileSync(join(folder, "canonfig.jsonc"), '{"version":1,"harnesses":[]}\n');
  writeFileSync(join(folder, "AGENTS.md"), original);
  const statePath = join(folder, "state.sqlite");
  const machine = linuxMachineStateLayer({
    environment: [{ name: "HOME", value: home }, { name: "XDG_CACHE_HOME", value: join(home, ".cache") }, { name: "PATH", value: path }],
    credentialDirectory: join(home, "credentials"),
  });
  const layer = Layer.merge(stateRepositoryLayer(statePath), machine);
  const environment = new Map([["HOME", home], ["PATH", path]]);
  const command = (request: BackupRequest) => backupCommand({ statePath, sourceSigner: Effect.die("Standalone backups do not sign"),
    environment: name => environment.get(name) }, request).pipe(Effect.provide(layer));
  const run = (request: BackupRequest) => Effect.runPromise(command(request));
  const fail = (request: BackupRequest) => Effect.runPromise(command(request).pipe(Effect.flip));
  const policy = defaultBackupPolicy({ kind: "local", path: join(root, "destination") });
  const configure = (patch: Partial<LocalBackupPolicy> = {}, allowCredentials = false) => run({ action: "configure", name: "daily", policy: { ...policy, ...patch }, allowCredentials });
  const list = async () => Schema.decodeUnknownSync(GuiBackupList)(await run({ action: "list", name: "daily" }));
  // Apply the folder to this home's harnesses, so managed backups have applied records to collect.
  const sync = () => Effect.runPromise(synchronizeLocal(statePath, "apply", { environment: name => environment.get(name) }).pipe(Effect.provide(layer)));
  return { root, home, folder, original, run, fail, policy, configure, list, sync, environment };
};

describe("portable backup recovery", () => {
  it("previews filters, captures only the chosen local files and restores them offline byte for byte", async () => {
    const machine = fixture();
    const path = join(machine.home, ".agent-notes");
    const extraDirectory = { name: "notes", path };
    mkdirSync(join(path, "nested"), { recursive: true });
    const bytes = Buffer.from([0, 10, 128, 255]);
    writeFileSync(join(path, "nested", "memory.bin"), bytes);
    writeFileSync(join(path, "auth.json"), "private");
    writeFileSync(join(path, "ignored"), "excluded");
    symlinkSync(machine.folder, join(path, "link"), "dir");
    const policy = { ...machine.policy, include: ["extra/**"], exclude: ["extra/notes/ignored"] };
    expect(await machine.run({ action: "preview", policy })).toMatchObject({
      roots: [{ prefix: "folder/", files: 0 }], unmatched: ["extra/**"], warnings: [expect.stringContaining("matched no files")],
    });
    expect(existsSync(join(machine.folder, "backups.json"))).toBe(false);
    expect(await machine.fail({ action: "configure", name: "daily", policy: { ...policy, extraDirectory } }))
      .toMatchObject({ message: expect.stringContaining("encryption") });
    await machine.run({ action: "password", name: "safe", value: Redacted.make("isolated password") });
    const local = { ...policy, passwordReference: "safe", extraDirectory };
    expect(await machine.run({ action: "preview", policy: local })).toMatchObject({
      roots: [{ prefix: "folder/", files: 0 }, { prefix: "extra/notes/", files: 1 }],
      include: policy.include, exclude: policy.exclude, unmatched: [], skippedLinks: 1, warnings: [],
    });
    await machine.configure(local);
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { encrypted: true, files: 1 }, skippedLinks: 1 });
    expect(await machine.run({ action: "inspect", name: "daily", paths: ["extra/notes/nested/memory.bin", "extra/notes/ignored"] }))
      .toMatchObject({ matches: [{ path: "extra/notes/nested/memory.bin", size: 4, sha256: createHash("sha256").update(bytes).digest("hex") }], missing: ["extra/notes/ignored"] });
    expect(await machine.run({ action: "drill", name: "daily" })).toMatchObject({ restoredFiles: 1 });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, "extra", "notes", "nested", "memory.bin"))).toEqual(bytes);
    expect(readdirSync(join(output, "extra", "notes"))).toEqual(["nested"]);
    rmSync(join(path, "nested"), { recursive: true });
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ message: expect.stringContaining("extra directory selected no regular files") });
    expect((await machine.list()).snapshots).toHaveLength(1);
  }, 60_000);

  it.each([
    ["AGENTS.md", "AGENTS.md"],
    ["Agents.md", "AGENTS.md"],
    ["Archive/a", "archive/b"],
    ["archive", "archive/b"],
    ["archive/a", "archive"],
  ])("refuses to publish overlapping HOME paths from Codex (%s) and an extra folder (%s)", async (codexFile, extraFile) => {
    const machine = fixture();
    const codex = join(machine.home, "extra", "notes");
    const extraDirectory = { name: "notes", path: join(machine.home, "personal") };
    machine.environment.set("CODEX_HOME", codex);
    for (const [root, file] of [[codex, codexFile], [extraDirectory.path, extraFile]]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), "fixture");
    }
    await machine.run({ action: "password", name: "safe", value: Redacted.make("isolated password") });
    await machine.configure({ folder: false, passwordReference: "safe", harnesses: { mode: "full", targets: ["codex"] }, extraDirectory });
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("restored HOME") });
    expect((await machine.list()).snapshots).toHaveLength(0);
  });

  it("excludes credential sidecars from an extra folder even with harness consent", async () => {
    const machine = fixture();
    const codex = join(machine.home, "extra", "notes");
    const extraDirectory = { name: "notes", path: join(machine.home, "personal") };
    machine.environment.set("CODEX_HOME", codex);
    mkdirSync(codex, { recursive: true });
    mkdirSync(extraDirectory.path);
    writeFileSync(join(codex, "AGENTS.md"), "instructions");
    const privateFiles = ["auth", "auth-wal", "auth-shm", "auth-journal", "auth.json-wal"];
    for (const name of privateFiles) writeFileSync(join(extraDirectory.path, name), "private fixture");
    writeFileSync(join(extraDirectory.path, "notes-wal"), "ordinary file");
    await machine.run({ action: "password", name: "safe", value: Redacted.make("isolated password") });
    for (const includeCredentials of [false, true]) {
      const policy = { ...machine.policy, folder: false, passwordReference: "safe", harnesses: { mode: "full", targets: ["codex"] }, extraDirectory, includeCredentials } as const;
      const preview = await machine.run({ action: "preview", policy });
      expect(preview).toMatchObject({ roots: expect.arrayContaining([{ prefix: "extra/notes/", files: 1 }]) });
      await machine.configure(policy, includeCredentials);
      expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ skippedCredentials: privateFiles.length, snapshot: { files: 2 } });
      const paths = privateFiles.map(name => `extra/notes/${name}`);
      expect(await machine.run({ action: "inspect", name: "daily", paths })).toMatchObject({ matches: [], missing: paths });
    }
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readdirSync(join(output, "extra", "notes")).sort()).toEqual(["AGENTS.md", "notes-wal"]);
  }, 60_000);

  it("refuses extra roots outside HOME, in machine state, across a link or containing the destination", async () => {
    const machine = fixture();
    const outside = join(machine.root, "private-target");
    mkdirSync(join(outside, "notes"), { recursive: true });
    symlinkSync(outside, join(machine.home, "redirect"), "dir");
    const destination = join(machine.home, "subdir");
    mkdirSync(destination);
    for (const path of [machine.root, machine.home, machine.folder, join(machine.home, "redirect"), join(machine.home, "redirect", "notes"), destination]) {
      const policy = { ...machine.policy, extraDirectory: { name: "memory", path }, passwordReference: "safe", destination: { kind: "local" as const, path: join(destination, "copies") } };
      expect(await machine.fail({ action: "preview", policy })).toMatchObject({ code: "BACKUP_INVALID", message: expect.not.stringContaining("private-target") });
    }
  });

  it("refuses the real Canonical Folder and its ancestors or children as an extra root", async () => {
    const machine = fixture();
    const parent = join(machine.home, "config");
    const real = join(parent, "state");
    mkdirSync(parent);
    renameSync(machine.folder, real);
    symlinkSync(real, machine.folder, "dir");
    mkdirSync(join(real, "notes"));
    for (const path of [real, parent, join(real, "notes")]) {
      const policy = { ...machine.policy, folder: false, extraDirectory: { name: "notes", path }, passwordReference: "safe" };
      expect(await machine.fail({ action: "preview", policy })).toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("Canonical Folder") });
    }
  });

  it("limits provider settings to consenting harness captures, including relocated roots", async () => {
    const machine = fixture();
    const path = join(machine.home, "tools");
    for (const [variable, name] of [["KIMI_CODE_HOME", "kimi"], ["GROK_HOME", "grok"]]) {
      const root = join(path, name);
      machine.environment.set(variable, root);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "config.toml"), 'api_key = "private fixture"\n');
    }
    writeFileSync(join(path, "public.md"), "public");
    await machine.run({ action: "password", name: "safe", value: Redacted.make("isolated password") });
    const policy = { folder: false, passwordReference: "safe", extraDirectory: { name: "tools", path },
      harnesses: { mode: "full", targets: ["kimi", "grok-build"] } } as const;
    await machine.configure(policy);
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { files: 1 }, skippedCredentials: 4 });
    await machine.configure({ ...policy, includeCredentials: true,
      harnesses: { ...policy.harnesses, mode: "selected", categories: [] } }, true);
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { files: 3 }, skippedCredentials: 2 });
    const paths = ["extra/tools/kimi/config.toml", "extra/tools/grok/config.toml"];
    expect(await machine.run({ action: "inspect", name: "daily", paths })).toMatchObject({ matches: [], missing: paths });
  }, 60_000);

  it("previews without resolving the destination but checks physical overlap before active setup", async () => {
    const machine = fixture();
    const path = join(machine.home, "notes");
    mkdirSync(path);
    writeFileSync(join(path, "note.md"), "fixture");
    const alias = join(machine.home, "destination");
    symlinkSync(path, alias, "dir");
    const policy = { ...machine.policy, folder: false, passwordReference: "safe", extraDirectory: { name: "notes", path },
      destination: { kind: "local", path: join(alias, "copies") } } as const;
    expect(await machine.run({ action: "preview", policy })).toMatchObject({ roots: [{ prefix: "extra/notes/", files: 1 }] });
    await machine.run({ action: "password", name: "safe", value: Redacted.make("isolated password") });
    expect(await machine.fail({ action: "configure", name: "daily", policy })).toMatchObject({ message: expect.stringContaining("destination") });
  });

  it.skipIf(process.getuid?.() === 0)("checks access to selected regular files after filtering", async () => {
    const machine = fixture();
    const root = join(machine.home, ".config", "opencode");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "private", { mode: 0 });
    const policy = { ...machine.policy, passwordReference: "safe", harnesses: { mode: "selected", targets: ["opencode"], categories: ["configuration"] } } as const;
    await machine.run({ action: "password", name: "safe", value: Redacted.make("isolated password") });
    const denied = { code: "BACKUP_INVALID", message: expect.stringMatching(/opencode.*configuration.*denied access/u) };
    expect(await machine.fail({ action: "configure", name: "daily", policy })).toMatchObject(denied);
    expect(await machine.fail({ action: "check", name: "daily", policy })).toMatchObject(denied);
    await machine.configure({ ...policy, exclude: ["**/.config/opencode/AGENTS.md"] });
  });

  it("checks actual managed OpenCode targets before reading them or reconciling schedules", async () => {
    const bin = mkdtempSync(join(tmpdir(), "canonfig-backup-bin-"));
    roots.push(bin);
    writeFileSync(join(bin, "opencode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const machine = fixture(bin);
    const root = join(machine.home, ".config", "opencode");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(machine.folder, "canonfig.jsonc"), '{"version":1,"harnesses":["opencode"]}\n');
    expect((await machine.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("Backup fixture");
    const policy = { ...machine.policy, folder: false, harnesses: { mode: "managed", targets: ["opencode"] } } as const;
    await machine.configure(policy);
    renameSync(root, root + "-moved");
    symlinkSync(root + "-moved", root, "dir");
    const redirected = { message: expect.stringMatching(/opencode.*managed.*junction/u) };
    expect(await machine.fail({ action: "check", name: "daily" })).toMatchObject(redirected);
    expect(await machine.fail({ action: "configure", name: "daily", policy })).toMatchObject(redirected);
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject(redirected);
    expect((await machine.list()).snapshots).toHaveLength(0);
    const scheduled = { ...policy, schedule: { kind: "daily", localTime: "03:00" } };
    writeFileSync(join(machine.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["opencode"], backupPolicies: { scheduled } }));
    expect(await machine.run({ action: "schedule" })).toMatchObject({ installed: 0, refused: [{ name: "scheduled", ...redirected }] });
  });

  it.skipIf(process.getuid?.() === 0)("distinguishes an inaccessible OpenCode category from a redirected one", async () => {
    const machine = fixture();
    const root = join(machine.home, ".config", "opencode");
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0);
    try {
      const policy = { ...machine.policy, passwordReference: "test", harnesses: { mode: "selected", targets: ["opencode"], categories: ["configuration"] } } as const;
      const failure = await machine.fail({ action: "preview", policy });
      expect(failure).toMatchObject({ message: expect.stringMatching(/opencode.*configuration.*denied access/u) });
      expect(failure.message).not.toContain(root);
    } finally { chmodSync(root, 0o700); }
  });

  it("reads only the selected harness's managed files, so another harness's oversized file can't fail the backup", async () => {
    const bin = mkdtempSync(join(tmpdir(), "canonfig-backup-bin-"));
    roots.push(bin);
    for (const command of ["claude", "codex"]) { writeFileSync(join(bin, command), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, command), 0o755); }
    const machine = fixture(bin);
    writeFileSync(join(machine.folder, "canonfig.jsonc"), '{"version":1,"harnesses":["claude-code","codex"]}\n');
    mkdirSync(join(machine.folder, "skills", "notes"), { recursive: true });
    writeFileSync(join(machine.folder, "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes\n---\n");
    writeFileSync(join(machine.folder, "skills", "notes", "reference.md"), "Reference\n");
    mkdirSync(join(machine.home, ".claude"), { recursive: true });
    mkdirSync(join(machine.home, ".codex"), { recursive: true });
    expect((await machine.sync()).outcome).toMatchObject({ outcome: "Converged" });
    // A managed-only backup must never read the unrelated authoring content.
    writeFileSync(join(machine.folder, "AGENTS.md"), Buffer.alloc(20 * 1024 * 1024, 97));
    // Claude's projected instructions grow past the 8 MiB a backup reads from one harness file.
    writeFileSync(join(machine.home, ".claude", "CLAUDE.md"), Buffer.alloc(9 * 1024 * 1024, 97));
    await machine.configure({ folder: false, harnesses: { mode: "managed", targets: ["codex"] } });
    await machine.run({ action: "run", name: "daily" });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".codex", "AGENTS.md"), "utf8")).toBe(machine.original);
    expect(existsSync(join(output, ".claude"))).toBe(false);
    // An include glob naming files below a managed skill directory keeps them: the directory record isn't dropped
    // before its files are checked one by one. (The oversized CLAUDE.md is now drift, which a backup leaves out.)
    writeFileSync(join(machine.home, ".claude", "CLAUDE.md"), "edited\n");
    await machine.configure({ folder: false, harnesses: { mode: "managed", targets: ["claude-code"] }, include: ["harnesses/claude-code/.claude/skills/**"] });
    await machine.run({ action: "run", name: "daily" });
    const included = join(machine.root, "included");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: included, recoverCredentials: false } });
    expect(readFileSync(join(included, ".claude", "skills", "notes", "SKILL.md"), "utf8")).toContain("name: notes");
    expect(existsSync(join(included, ".claude", "CLAUDE.md"))).toBe(false);
    // A missing excluded file must not invalidate its unchanged sibling.
    rmSync(join(machine.home, ".claude", "skills", "notes", "SKILL.md"));
    await machine.configure({ folder: false, harnesses: { mode: "managed", targets: ["claude-code"] }, exclude: ["harnesses/claude-code/.claude/skills/notes/SKILL.md"] });
    await machine.run({ action: "run", name: "daily" });
    const excluded = join(machine.root, "excluded");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: excluded, recoverCredentials: false } });
    expect(readFileSync(join(excluded, ".claude", "skills", "notes", "reference.md"), "utf8")).toBe("Reference\n");
    expect(existsSync(join(excluded, ".claude", "skills", "notes", "SKILL.md"))).toBe(false);
  }, 60_000);

  it("refuses folders whose names differ only by case, which a case-insensitive restore would merge", async () => {
    const machine = fixture();
    for (const [spelling, file] of [["Foo", "a.json"], ["foo", "b.json"]] as const) {
      mkdirSync(join(machine.home, ".claude", "projects", spelling), { recursive: true });
      writeFileSync(join(machine.home, ".claude", "projects", spelling, file), "{}\n");
    }
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    await machine.configure({ folder: false, harnesses: { mode: "full", targets: ["claude-code"] }, passwordReference: "recovery" });
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ code: "BACKUP_INVALID", message: "Captured paths collide on a case-insensitive filesystem" });
  }, 60_000);

  it.each(["fast", "balanced"] as const)("restores %s bytes without copying runtime state and refuses occupied destinations", async compression => {
    const machine = fixture();
    await machine.configure({ compression });
    await machine.run({ action: "run", name: "daily" });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".canonfig", "AGENTS.md"), "utf8")).toBe(machine.original);
    expect(readFileSync(join(output, ".canonfig", "canonfig.jsonc"))).toEqual(readFileSync(join(machine.folder, "canonfig.jsonc")));
    expect(readdirSync(join(output, ".canonfig")).sort()).toEqual(["AGENTS.md", "canonfig.jsonc"]);
    const refused = await machine.fail({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(refused._tag).toBe("BackupError");
    expect(readFileSync(join(output, ".canonfig", "AGENTS.md"), "utf8")).toBe(machine.original);
    expect(await machine.run({ action: "drill", name: "daily" })).toMatchObject({ verified: true, restoredFiles: 2 });
    // The status the GUI reads carries the latest run and drill of the policy.
    expect(await machine.run({ action: "status" })).toMatchObject({ runs: { daily: { run: { ok: true, files: 2 }, drill: { ok: true, files: 2 } } } });
  });

  it("backs up to a folder reached through a symbolic link, as /tmp and /var are on macOS", async () => {
    const machine = fixture();
    const real = join(machine.root, "real-destination");
    mkdirSync(real);
    const linked = join(machine.root, "linked-destination");
    symlinkSync(real, linked);
    await machine.configure({ destination: { kind: "local", path: join(linked, "backups") } });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { files: 2 } });
    expect(readdirSync(join(real, "backups", "canonfig-backup", "daily"))).toHaveLength(1);
  }, 60_000);

  it("never reads an excluded Canonical Folder file, so a file over the content budget can be excluded", async () => {
    const machine = fixture();
    mkdirSync(join(machine.folder, "skills", "big"), { recursive: true });
    writeFileSync(join(machine.folder, "skills", "big", "SKILL.md"), "---\nname: big\ndescription: Big\n---\n");
    // Sparse, so the test writes nothing close to 130 MiB.
    writeFileSync(join(machine.folder, "skills", "big", "data.bin"), "");
    truncateSync(join(machine.folder, "skills", "big", "data.bin"), 130 * 1024 * 1024);
    await machine.configure({ maximumBytes: 1024 });
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ message: expect.stringContaining("1024 bytes") });
    await machine.configure({ maximumBytes: 1024, exclude: ["folder/skills/big/**"] });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { files: 2 } });
  }, 60_000);

  it("keeps a Canonical Folder file that looks like a credential only in an encrypted backup with credential consent", async () => {
    const machine = fixture();
    const hook = join(machine.folder, "hooks", "deploy.sh");
    mkdirSync(join(machine.folder, "hooks"));
    writeFileSync(hook, "#!/bin/sh\nexport API_TOKEN=folder-fixture-value\n");
    await machine.configure();
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ message: expect.stringContaining("literal credential") });
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("orbit lantern quarry violet") });
    await machine.configure({ passwordReference: "recovery", includeCredentials: true }, true);
    await machine.run({ action: "run", name: "daily" });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".canonfig", "hooks", "deploy.sh"))).toEqual(readFileSync(hook));
  }, 60_000);

  it("keeps local retention inside the opened owner directories", async () => {
    const machine = fixture();
    const scratch = join(machine.root, "scratch");
    mkdirSync(scratch);
    const storage = await openBackupStorage({ destination: machine.policy.destination, owner: "fixture", policy: "daily", scratch, signal: new AbortController().signal, write: true });
    const base = join(machine.root, "destination", "canonfig-backup", "daily");
    const id = "a".repeat(64);
    try {
      for (const child of ["objects", "snapshots"]) {
        const original = join(base, "fixture", child);
        const other = join(base, "other", child);
        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, child === "objects" ? id : id + ".json"), machine.original);
        renameSync(original, original + "-moved");
        symlinkSync(other, original, "dir");
      }
      if (process.platform === "linux") {
        expect(await storage.list()).toEqual([]);
        await storage.prune([], []);
      } else {
        await expect(storage.list()).rejects.toThrow();
        await expect(storage.prune([], [])).rejects.toThrow();
      }
      expect(readFileSync(join(base, "other", "objects", id), "utf8")).toBe(machine.original);
    } finally { await storage.close(); }
  });

  it("bounds each whole-file credential check independently of the backup size", async () => {
    const machine = fixture();
    const large = join(machine.folder, "AGENTS.md");
    truncateSync(large, 256 * 1024 ** 2 + 1);
    await machine.configure();
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ message: expect.stringContaining("256 MiB") });
    expect((await machine.list()).snapshots).toHaveLength(0);
  });

  it("refuses a named pipe at a deduplicated object path without waiting for a writer", async () => {
    const machine = fixture();
    const scratch = join(machine.root, "scratch");
    mkdirSync(scratch);
    const archive = join(machine.root, "archive");
    writeFileSync(archive, machine.original);
    const id = createHash("sha256").update(machine.original).digest("hex");
    const storage = await openBackupStorage({ destination: machine.policy.destination, owner: "fixture", policy: "daily", scratch, signal: new AbortController().signal, write: true });
    try {
      const object = join(machine.root, "destination", "canonfig-backup", "daily", "fixture", "objects", id);
      expect(spawnSync("mkfifo", [object]).status).toBe(0);
      await expect(storage.save({ version: 1, id, createdAt: new Date().toISOString(), policy: "daily", owner: "fixture",
        compression: "fast", codec: "zstd", encrypted: false, archiveSha256: id, bytes: Buffer.byteLength(machine.original), files: 1 }, archive))
        .rejects.toMatchObject({ code: "BACKUP_VERIFY_FAILED" });
      expect(await storage.list()).toEqual([]);
    } finally { await storage.close(); }
  });

  it("rejects malformed recovery metadata during inspection even when all file digests match", async () => {
    const machine = fixture();
    const password = Redacted.make("isolated password");
    await machine.run({ action: "password", name: "safe", value: password });
    await machine.configure({ passwordReference: "safe" });
    const createdAt = new Date().toISOString();
    const entry = (path: string, text: string) => ({ path, mode: 0o600, content: Buffer.from(text), size: Buffer.byteLength(text) });
    const entries = [entry("folder/AGENTS.md", machine.original), entry("recovery/credentials.json", "{}")];
    const files = entries.map(({ path, size, content }) => ({ path, size, mode: "0600", sha256: createHash("sha256").update(content).digest("hex") }));
    const manifest = { format: "canonfig-export", version: 2, canonfigVersion: "1.0.0", createdAt, role: "standalone", files };
    const archive = join(machine.root, "archive");
    const signal = new AbortController().signal;
    const codec = await encodeBackup({ preset: "fast", password, output: archive, scratch: machine.root, signal,
      maximumBytes: machine.policy.maximumBytes, bytes: encodeTar([entry("manifest.json", JSON.stringify(manifest)), ...entries]) });
    const { bytes, sha256 } = await hashBackupFile(archive);
    const storage = await openBackupStorage({ destination: machine.policy.destination, owner: "fixture", policy: "daily", scratch: machine.root, signal, write: true });
    try {
      await storage.save({ version: 1, id: sha256, createdAt, policy: "daily", owner: "fixture",
        compression: "fast", codec, encrypted: true, archiveSha256: sha256, bytes, files: entries.length }, archive);
    } finally { await storage.close(); }
    for (const action of ["inspect", "verify"] as const) {
      expect(await machine.fail({ action, name: "daily", owner: "fixture", paths: ["folder/AGENTS.md"] })).toMatchObject({ code: "BACKUP_VERIFY_FAILED" });
    }
  }, 60_000);

  it("fails closed for a wrong password and a corrupted stored object", async () => {
    const machine = fixture();
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    await machine.configure({ passwordReference: "recovery" });
    await machine.run({ action: "run", name: "daily" });
    // A machine that has none of the passwords that encrypted the copy cannot open it. (This machine keeps every
    // alias it ever stored, so a later alias on it would still open the copy; see the rotation test.)
    const stranger = fixture();
    await stranger.run({ action: "password", name: "recovery", value: Redacted.make("different backup password") });
    await stranger.configure({ passwordReference: "recovery", destination: machine.policy.destination });
    const owner = (await machine.list()).owner;
    const output = join(machine.root, "wrong-password");
    expect(await stranger.fail({ action: "inspect", name: "daily", owner, paths: ["folder/AGENTS.md"] }))
      .toMatchObject({ code: "BACKUP_VERIFY_FAILED", message: expect.not.stringContaining("AGENTS.md") });
    expect(await stranger.fail({ action: "restore", name: "daily", owner, target: { kind: "home", path: output, recoverCredentials: false } })).toMatchObject({ code: "BACKUP_VERIFY_FAILED" });
    expect(existsSync(output)).toBe(false);
    const listing = await machine.list();
    const snapshot = listing.snapshots[0]!;
    const destination = join(machine.root, "destination", "canonfig-backup", "daily", listing.owner, "objects", snapshot.parts[0]!.sha256);
    writeFileSync(destination, "damaged");
    expect(await machine.fail({ action: "inspect", name: "daily", owner, paths: ["folder/AGENTS.md"] }))
      .toMatchObject({ code: "BACKUP_VERIFY_FAILED", message: expect.not.stringContaining("AGENTS.md") });
    expect(await machine.fail({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } })).toMatchObject({ code: "BACKUP_VERIFY_FAILED" });
    expect(existsSync(output)).toBe(false);
  }, 60_000);

  it("encrypts full harness capture, excludes credentials and links, and requires local consent for credentials", async () => {
    const machine = fixture();
    const harness = join(machine.home, ".codex");
    mkdirSync(harness);
    writeFileSync(join(harness, "config.toml"), 'model = "fixture"\n');
    writeFileSync(join(harness, "auth.json"), '{"token":"private-fixture-token"}');
    symlinkSync(join(machine.folder, "AGENTS.md"), join(harness, "linked.md"));
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    const capture: Partial<BackupPolicy> = { folder: false, harnesses: { mode: "full", targets: ["codex"] }, passwordReference: "recovery" };
    await machine.configure(capture);
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ skippedCredentials: 1, skippedLinks: 1 });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readdirSync(join(output, ".codex"))).toEqual(["config.toml"]);
    expect(readFileSync(join(output, ".codex", "config.toml"))).toEqual(readFileSync(join(harness, "config.toml")));
    await machine.configure({ ...capture, includeCredentials: true });
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ code: "BACKUP_CREDENTIAL_REQUIRED" });
    // A refused run is recorded with Canonfig's own diagnostic, so the GUI can say why.
    expect(await machine.run({ action: "status" })).toMatchObject({ runs: { daily: { run: { ok: false, message: expect.stringContaining("needs local consent") } } } });
    await machine.run({ action: "allow-credentials", name: "daily" });
    await machine.run({ action: "run", name: "daily" });
    const privateOutput = join(machine.root, "restored-private");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: privateOutput, recoverCredentials: false } });
    expect(readFileSync(join(privateOutput, ".codex", "auth.json"))).toEqual(readFileSync(join(harness, "auth.json")));
    await machine.configure({ ...capture, includeCredentials: true }, false);
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ code: "BACKUP_CREDENTIAL_REQUIRED" });
  }, 60_000);

  it("captures harness state outside the config root and skips an excluded pipe", async () => {
    const machine = fixture();
    const config = join(machine.home, ".config", "opencode");
    const data = join(machine.home, ".local", "share", "opencode");
    mkdirSync(config, { recursive: true });
    mkdirSync(data, { recursive: true });
    // opencode.json holds provider API keys, so without consent it stays out, like ~/.claude.json.
    writeFileSync(join(config, "opencode.json"), '{"provider":{"anthropic":{"options":{"apiKey":"fixture-key"}}}}\n');
    writeFileSync(join(config, "AGENTS.md"), "OpenCode instructions\n");
    writeFileSync(join(data, "opencode.db"), "fixture database");
    expect(spawnSync("mkfifo", [join(data, "events.pipe")]).status).toBe(0);
    // Claude keeps its user config, with its OAuth state, beside ~/.claude; without consent it stays out.
    mkdirSync(join(machine.home, ".claude"));
    writeFileSync(join(machine.home, ".claude", "settings.json"), "{}\n");
    writeFileSync(join(machine.home, ".claude.json"), '{"mcpServers":{}}\n');
    // Codex reads skills from the shared ~/.agents/skills as well as its own root.
    mkdirSync(join(machine.home, ".codex"));
    mkdirSync(join(machine.home, ".agents", "skills", "team"), { recursive: true });
    writeFileSync(join(machine.home, ".agents", "skills", "team", "SKILL.md"), "---\nname: team\ndescription: Team\n---\n");
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    // The exact path the special-file error names.
    await machine.configure({ folder: false, harnesses: { mode: "full", targets: ["opencode", "claude-code", "codex"] }, passwordReference: "recovery", exclude: ["harnesses/opencode/.local/share/opencode/events.pipe"] });
    await machine.run({ action: "run", name: "daily" });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".local", "share", "opencode", "opencode.db"), "utf8")).toBe("fixture database");
    expect(existsSync(join(output, ".config", "opencode", "opencode.json"))).toBe(false);
    expect(readFileSync(join(output, ".config", "opencode", "AGENTS.md"), "utf8")).toBe("OpenCode instructions\n");
    expect(existsSync(join(output, ".local", "share", "opencode", "events.pipe"))).toBe(false);
    expect(existsSync(join(output, ".claude.json"))).toBe(false);
    expect(readFileSync(join(output, ".claude", "settings.json"), "utf8")).toBe("{}\n");
    expect(readFileSync(join(output, ".agents", "skills", "team", "SKILL.md"), "utf8")).toContain("name: team");
  }, 60_000);

  it("leaves out harness credential files with generic names unless credentials are included", async () => {
    const machine = fixture();
    mkdirSync(join(machine.home, ".config", "amp"), { recursive: true });
    mkdirSync(join(machine.home, ".local", "share", "amp", "threads"), { recursive: true });
    writeFileSync(join(machine.home, ".local", "share", "amp", "secrets.json"), '{"token":"private-fixture-token"}');
    writeFileSync(join(machine.home, ".local", "share", "amp", "threads", "t1.json"), "{}\n");
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    await machine.configure({ folder: false, harnesses: { mode: "full", targets: ["amp"] }, passwordReference: "recovery" });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ skippedCredentials: 1 });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".local", "share", "amp", "threads", "t1.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(output, ".local", "share", "amp", "secrets.json"))).toBe(false);
  }, 60_000);

  it("leaves out a credential database with its SQLite sidecars and keeps native skill folders outside the root", async () => {
    const machine = fixture();
    const omp = join(machine.home, ".omp", "agent");
    mkdirSync(omp, { recursive: true });
    for (const name of ["agent.db", "agent.db-wal", "agent.db-shm"]) writeFileSync(join(omp, name), "private-fixture-token");
    writeFileSync(join(omp, "settings.json"), "{}\n");
    mkdirSync(join(machine.home, ".config", "kilo"), { recursive: true });
    mkdirSync(join(machine.home, ".kilo", "skills", "notes"), { recursive: true });
    writeFileSync(join(machine.home, ".kilo", "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes\n---\n");
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    await machine.configure({ folder: false, harnesses: { mode: "full", targets: ["oh-my-pi", "kilo"] }, passwordReference: "recovery" });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ skippedCredentials: 3 });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readdirSync(join(output, ".omp", "agent"))).toEqual(["settings.json"]);
    expect(readFileSync(join(output, ".kilo", "skills", "notes", "SKILL.md"), "utf8")).toContain("name: notes");
  }, 60_000);

  it("combines harness categories, deduplicates shared settings and keeps credentials and caches opt-in", async () => {
    const machine = fixture();
    const files = [".codex/config.toml", ".agents/skills/notes/SKILL.md", ".codex/agents/helper.toml", ".codex/hooks.json",
      ".claude/projects/example/memory/MEMORY.md", ".codex/history.jsonl", ".claude/projects/example/thread.jsonl"];
    const extras = [".codex/auth.json", ".claude/cache/blob"];
    for (const path of [...files, ...extras, ".claude/projects/example/other.txt", ".codex/log/debug"]) {
      mkdirSync(join(machine.home, path, ".."), { recursive: true });
      writeFileSync(join(machine.home, path), path);
    }
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("synthetic category password") });
    const harnesses = { mode: "selected", targets: ["codex", "claude-code"], categories: ["configuration", "skills", "agents", "mcp", "plugins", "memory", "history", "sessions"] } as const;
    const policy = { folder: false, passwordReference: "recovery", harnesses };
    await machine.configure(policy);
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { encrypted: true, files: files.length } });
    const output = join(machine.root, "selected");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    for (const path of files) expect(readFileSync(join(output, path), "utf8")).toBe(path);
    for (const path of extras) expect(existsSync(join(output, path))).toBe(false);

    await machine.configure({ ...policy, includeCredentials: true, harnesses: { ...harnesses, categories: ["caches"] } });
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ code: "BACKUP_CREDENTIAL_REQUIRED" });
    await machine.run({ action: "allow-credentials", name: "daily" });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { files: extras.length } });
    const privateOutput = join(machine.root, "extras");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: privateOutput, recoverCredentials: true } });
    for (const path of extras) expect(readFileSync(join(privateOutput, path), "utf8")).toBe(path);
  }, 60_000);

  it("refuses a configuration-only copy when no selected session files exist", async () => {
    const machine = fixture();
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("synthetic session password") });
    await machine.configure({ harnesses: { mode: "selected", categories: ["sessions"], targets: ["codex"] }, passwordReference: "recovery" });
    expect(await machine.fail({ action: "run", name: "daily" })).toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("no session files") });
  });

  it("recovers encrypted Codex and Claude Code conversations without caches or sign-in files", async () => {
    const machine = fixture();
    const harnesses = { mode: "selected", categories: ["sessions"], targets: ["codex", "claude-code"] } as const;
    const policy = { ...machine.policy, folder: false, harnesses };
    expect(await machine.fail({ action: "configure", name: "daily", policy })).toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("encryption") });
    expect(await machine.fail({ action: "configure", name: "daily", policy: { ...policy, harnesses: { mode: "selected", categories: ["sessions"], targets: ["qwen"] } } })).toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("qwen") });
    const transcripts = [".codex/sessions/2026/01/02/rollout.jsonl", ".codex/archived_sessions/older.jsonl", ".codex/session_index.jsonl", ".claude/projects/example/thread.jsonl"];
    const excluded = [".codex/auth.json", ".codex/config.toml", ".claude/cache/blob", ".claude/projects/example/memory/MEMORY.md"];
    for (const path of [...transcripts, ...excluded]) {
      mkdirSync(join(machine.home, path, ".."), { recursive: true });
      writeFileSync(join(machine.home, path), JSON.stringify({ message: path }));
    }
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("synthetic session password") });
    await machine.configure({ ...policy, passwordReference: "recovery" });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { encrypted: true, files: transcripts.length } });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    for (const path of transcripts) expect(readFileSync(join(output, path), "utf8")).toBe(JSON.stringify({ message: path }));
    for (const path of excluded) expect(existsSync(join(output, path))).toBe(false);
  }, 60_000);

  it.each(["full", "selected"] as const)("captures a live SQLite database with its uncheckpointed WAL in %s mode, with no config folder", async (mode) => {
    const machine = fixture();
    const data = join(machine.home, ".local", "share", "opencode");
    // No ~/.config/opencode: an installed harness may have only its data folder, and the backup still runs.
    mkdirSync(data, { recursive: true });
    // The harness keeps its connection open, so these committed rows live only in opencode.db-wal.
    const live = new DatabaseSync(join(data, "opencode.db"));
    try {
      live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE session (id TEXT); INSERT INTO session VALUES ('committed-before-capture');");
      expect(existsSync(join(data, "opencode.db-wal"))).toBe(true);
      await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
      await machine.configure({ folder: false, harnesses: { mode, categories: mode === "selected" ? ["sessions"] : undefined, targets: ["opencode"] }, passwordReference: "recovery" });
      await machine.run({ action: "run", name: "daily" });
    } finally { live.close(); }
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readdirSync(join(output, ".local", "share", "opencode"))).toEqual(["opencode.db"]);
    const restored = new DatabaseSync(join(output, ".local", "share", "opencode", "opencode.db"), { readOnly: true });
    try { expect(restored.prepare("SELECT id FROM session").all()).toEqual([{ id: "committed-before-capture" }]); }
    finally { restored.close(); }
  }, 60_000);

  it("refuses a new Source schedule for redirected OpenCode data without blocking a separate backup", async () => {
    const machine = fixture();
    const data = join(machine.home, ".local", "share");
    mkdirSync(data, { recursive: true });
    symlinkSync(machine.folder, join(data, "opencode"), "dir");
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("isolated password") });
    const redirected = { ...machine.policy, passwordReference: "recovery", schedule: { kind: "daily", localTime: "03:00" },
      harnesses: { mode: "selected", targets: ["opencode"], categories: ["sessions"] } };
    writeFileSync(join(machine.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: [], backupPolicies: { redirected } }));
    expect(await machine.run({ action: "schedule" })).toMatchObject({
      installed: 0, removed: 0, refused: [{ name: "redirected", message: expect.stringMatching(/opencode.*sessions.*junction/u) }],
    });
    expect(await machine.fail({ action: "inspect", name: "redirected", paths: ["folder/AGENTS.md"] })).toMatchObject({ code: "BACKUP_INVALID" });
    expect(existsSync(join(machine.folder, ".backup-owner"))).toBe(false);
    await machine.configure();
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { files: 2 } });
  });

  it("saves a scheduled policy that lacks consent and lists it as refused instead of failing reconciliation", async () => {
    const machine = fixture();
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    const saved = await machine.configure({ includeCredentials: true, passwordReference: "recovery", schedule: { kind: "daily", localTime: "03:00" } });
    expect(saved).toMatchObject({ schedules: { installed: 0, removed: 0, refused: [{ name: "daily", message: expect.stringContaining("needs local consent") }] } });
  }, 60_000);

  it("saves a scheduled policy paused in one write, so no schedule is armed", async () => {
    const machine = fixture();
    const saved = await machine.run({ action: "configure", name: "daily", policy: { ...machine.policy, schedule: { kind: "daily", localTime: "03:00" } }, paused: true });
    expect(saved).toMatchObject({ schedules: { installed: 0, removed: 0, refused: [] } });
    expect(await machine.run({ action: "status" })).toMatchObject({ local: { disabled: ["daily"] } });
  }, 60_000);

  it("rejects colliding policy names before saving and skips paused scheduled drills", async () => {
    const machine = fixture();
    await machine.configure();
    expect(await machine.fail({ action: "configure", name: "DAILY", policy: machine.policy })).toMatchObject({ code: "BACKUP_INVALID" });
    expect((await machine.run({ action: "status" })).policies).not.toHaveProperty("DAILY");
    await machine.run({ action: "disable", name: "daily" });
    await machine.run({ action: "run", name: "daily" });
    expect(await machine.fail({ action: "drill", name: "daily", scheduled: true })).toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("paused") });
    expect(await machine.run({ action: "drill", name: "daily" })).toMatchObject({ verified: true });
  });

  it("records whose copies a restore test checked", async () => {
    const machine = fixture();
    await machine.configure();
    await machine.run({ action: "run", name: "daily" });
    await machine.run({ action: "drill", name: "daily" });
    expect(await machine.run({ action: "status" })).toMatchObject({ runs: { daily: { drill: { ok: true, owner: (await machine.list()).owner } } } });
  }, 60_000);

  it("restores a copy encrypted under an earlier password alias after the policy moved to a new one", async () => {
    const machine = fixture();
    await machine.run({ action: "password", name: "first", value: Redacted.make("frost library maple canvas") });
    await machine.configure({ passwordReference: "first" });
    const old = await machine.run({ action: "run", name: "daily" });
    await machine.run({ action: "password", name: "second", value: Redacted.make("orbit harbor violet engine") });
    await machine.configure({ passwordReference: "second" });
    const oldId = Schema.decodeUnknownSync(Schema.Struct({ snapshot: Schema.Struct({ id: Schema.String }) }))(old).snapshot.id;
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", snapshot: oldId, target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".canonfig", "AGENTS.md"), "utf8")).toBe(machine.original);
  }, 60_000);

  it("treats a password alias named like an Object.prototype member as an ordinary new alias", async () => {
    const machine = fixture();
    // Before any password is saved, `constructor` is missing, not an inherited value.
    expect(await machine.fail({ action: "configure", name: "daily", policy: { ...machine.policy, passwordReference: "constructor" }, allowCredentials: false }))
      .toMatchObject({ code: "BACKUP_CREDENTIAL_REQUIRED", message: expect.stringContaining("canonfig backup password constructor") });
    await machine.run({ action: "password", name: "constructor", value: Redacted.make("frost library maple canvas") });
    await machine.configure({ passwordReference: "constructor" });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { encrypted: true } });
  }, 60_000);

  it("requires consent and restores to new private storage references", async () => {
    const machine = fixture();
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("synthetic recovery credential") });
    const local = Schema.decodeUnknownSync(LocalBackups)(JSON.parse(readFileSync(join(machine.folder, "backups.json"), "utf8")));
    writeFileSync(join(machine.folder, "secrets.json"), JSON.stringify({ schemaVersion: 1, retiredReferences: [],
      secrets: [{ name: "fixture", reference: local.passwords.recovery, origin: "local" }] }));
    await machine.configure({ passwordReference: "recovery", sharedSecrets: true }, true);
    await machine.run({ action: "run", name: "daily" });
    const output = join(machine.root, "recovery");
    const credentialsBefore = readdirSync(join(machine.home, "credentials"));
    for (const path of ["recovery/credentials.json", "folder/../recovery/credentials.json", "/absolute", "folder/*"]) {
      expect(await machine.fail({ action: "inspect", name: "daily", paths: [path] })).toMatchObject({ code: "BACKUP_INVALID" });
    }
    const inspection = await machine.run({ action: "inspect", name: "daily", paths: ["folder/AGENTS.md"] });
    expect(inspection).toMatchObject({ verified: true, matches: [{ path: "folder/AGENTS.md", sha256: createHash("sha256").update(machine.original).digest("hex") }], missing: [] });
    expect(JSON.stringify(inspection)).not.toContain("recovery");
    expect(readdirSync(join(machine.home, "credentials"))).toEqual(credentialsBefore);
    expect(await machine.fail({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } })).toMatchObject({ code: "BACKUP_INVALID" });
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(join(machine.home, "credentials"))).toEqual(credentialsBefore);
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: true } });
    const manifest = readFileSync(join(output, ".canonfig", "secrets.json"), "utf8");
    expect(manifest).not.toContain("synthetic recovery credential");
    expect(JSON.parse(manifest).secrets[0].reference).not.toBe(local.passwords.recovery);
    const after = readdirSync(join(machine.home, "credentials"));
    expect(after).toEqual(expect.arrayContaining(credentialsBefore));
    expect(after).toHaveLength(credentialsBefore.length + 1);
  }, 60_000);

  it("prunes only this owner's snapshots after verified publication", async () => {
    const machine = fixture();
    await machine.configure({ retention: { last: 1, daily: 0, weekly: 0 } });
    await machine.run({ action: "run", name: "daily" });
    const first = (await machine.list()).snapshots[0]!;
    writeFileSync(join(machine.folder, "AGENTS.md"), "Second snapshot\n");
    await machine.run({ action: "run", name: "daily" });
    const listing = await machine.list();
    expect(listing.snapshots.map(snapshot => snapshot.id)).not.toContain(first.id);
    expect(listing.snapshots).toHaveLength(1);
    expect(await machine.fail({ action: "prune", name: "daily", apply: true, expected: [first.id] })).toMatchObject({ code: "BACKUP_CONFLICT" });
    const output = join(machine.root, "retained");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".canonfig", "AGENTS.md"), "utf8")).toBe("Second snapshot\n");
  });
});

it("retains the union of latest, UTC days and Monday-based weeks across a year boundary", () => {
  const snapshot = (createdAt: string): BackupSnapshot => {
    const id = createHash("sha256").update(createdAt).digest("hex");
    return { version: 1, id, createdAt, policy: "daily", owner: "machine", compression: "fast", codec: "zstd", encrypted: false,
      archiveSha256: id, parts: [{ sha256: id, bytes: 1 }], bytes: 1, files: 1 };
  };
  const dates = ["2027-01-04T12:00:00.000Z", "2027-01-04T09:00:00.000Z", "2027-01-03T12:00:00.000Z", "2026-12-28T12:00:00.000Z", "2026-12-27T12:00:00.000Z"];
  expect(Schema.is(BackupSnapshot)(snapshot("2026-02-29T12:00:00.000Z"))).toBe(false);
  expect(Schema.is(BackupSnapshot)(snapshot("2026-99-99T12:00:00.000Z"))).toBe(false);
  const snapshots = dates.map(snapshot);
  const kept = retainedSnapshots(snapshots, { last: 2, daily: 2, weekly: 3 });
  expect(snapshots.filter(item => kept.has(item.id)).map(item => item.createdAt)).toEqual([dates[0], dates[1], dates[2], dates[4]]);
});

// The destination probes run the real git and rclone found on the process PATH, as the CLI and GUI do.
const hasRclone = spawnSync("rclone", ["version"]).status === 0;
const asRoot = process.getuid?.() === 0;
const withEnvironment = async <A>(changes: Record<string, string>, body: () => Promise<A>): Promise<A> => {
  const before = Object.fromEntries(Object.keys(changes).map(name => [name, process.env[name]]));
  Object.assign(process.env, changes);
  try { return await body(); } finally {
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
};
const bareRepository = (path: string) => expect(spawnSync("git", ["init", "--bare", "--quiet", path]).status).toBe(0);

describe("backup preflight on save, enable and check", () => {
  const secret = "private-fixture-token";
  const rcloneConfig = (root: string, body: string) => {
    const path = join(root, "rclone.conf");
    writeFileSync(path, body);
    return { RCLONE_CONFIG: path };
  };
  interface Saving { readonly policy: BackupPolicy; readonly fail: (request: BackupRequest) => Promise<Error> }
  const refused = async (machine: Saving, patch: Partial<BackupPolicy>, environment: Record<string, string> = {}) => {
    const error = await withEnvironment(environment, () => machine.fail({ action: "configure", name: "daily", policy: { ...machine.policy, ...patch }, allowCredentials: false }));
    // Nothing was saved, and no tool output (which can hold credentials) reached the message.
    expect(await machine.fail({ action: "check", name: "daily" })).toMatchObject({ message: "No backup policy has that name" });
    expect(JSON.stringify(error)).not.toContain(secret);
    return error;
  };

  it("refuses a Git destination when Git is missing, the repository is missing or it can't be written", async () => {
    const machine = fixture();
    const empty = join(machine.root, "empty-path");
    mkdirSync(empty);
    const repository = join(machine.root, "backups.git");
    bareRepository(repository);
    // Encrypted, so the destination is what gets checked and gitleaks (needed only for plaintext Git) isn't involved.
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    const git = (remote: string): Partial<BackupPolicy> => ({ destination: { kind: "git", remote }, passwordReference: "recovery" });
    expect(await refused(machine, git(`file://${repository}`), { PATH: empty }))
      .toMatchObject({ code: "BACKUP_TOOL_REQUIRED", message: expect.stringContaining("Git isn't installed") });
    expect(await refused(machine, git(`file://${join(machine.root, "missing.git")}`)))
      .toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("There is no Git repository") });
    if (!asRoot) {
      chmodSync(repository, 0o555);
      try {
        expect(await refused(machine, git(`file://${repository}`)))
          .toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("can't write to the Git repository") });
      } finally { chmodSync(repository, 0o755); }
    }
  }, 60_000);

  it("refuses an unencrypted Git backup on a machine without gitleaks", async () => {
    const machine = fixture(join(tmpdir(), "canonfig-no-such-path"));
    const repository = join(machine.root, "backups.git");
    bareRepository(repository);
    expect(await refused(machine, { destination: { kind: "git", remote: `file://${repository}` } }))
      .toMatchObject({ code: "BACKUP_TOOL_REQUIRED", message: expect.stringContaining("needs gitleaks") });
  }, 60_000);

  it("refuses an unwritable folder and a missing password alias, and saves a folder the first run will create", async () => {
    const machine = fixture();
    expect(await refused(machine, { passwordReference: "nope" }))
      .toMatchObject({ code: "BACKUP_CREDENTIAL_REQUIRED", message: expect.stringContaining("canonfig backup password nope") });
    if (!asRoot) {
      const locked = join(machine.root, "locked");
      mkdirSync(locked, { mode: 0o555 });
      try {
        expect(await refused(machine, { destination: { kind: "local", path: join(locked, "backups") } }))
          .toMatchObject({ code: "BACKUP_INVALID", message: `Canonfig can't write to ${locked}. Choose a folder this account can write to.` });
      } finally { chmodSync(locked, 0o755); }
    }
    const later = join(machine.root, "not-yet", "backups");
    expect(await machine.configure({ destination: { kind: "local", path: later } })).toMatchObject({ warnings: [expect.stringContaining("doesn't exist yet")] });
    expect(existsSync(later)).toBe(false);
  }, 60_000);

  it("discovers and verifies another owner's backups without creating a writer directory", async () => {
    const writer = fixture();
    await writer.configure();
    await writer.run({ action: "run", name: "daily" });
    const reader = fixture();
    expect(await reader.fail({ action: "check", name: "constructor" })).toMatchObject({ message: "No backup policy has that name" });
    await reader.run({ action: "configure", name: "daily", policy: writer.policy, paused: true });
    const { owner } = await writer.list();
    expect(await reader.run({ action: "owners", name: "daily" })).toEqual({ owners: [owner] });
    expect(await reader.run({ action: "verify", name: "daily", owner })).toMatchObject({ verified: true });
    expect(readdirSync(join(writer.root, "destination", "canonfig-backup", "daily"))).toEqual([owner]);
  });

  it("accepts a writable file Git repository, including the push check", async () => {
    const machine = fixture();
    const repository = join(machine.root, "backups.git");
    bareRepository(repository);
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    expect(await machine.configure({ destination: { kind: "git", remote: `file://${repository}` }, passwordReference: "recovery" })).toMatchObject({ warnings: [] });
    // The dry-run push created nothing at the destination.
    expect(spawnSync("git", ["--git-dir", repository, "for-each-ref"], { encoding: "utf8" }).stdout).toBe("");
    await machine.run({ action: "run", name: "daily" });
    const { owner, snapshots } = await machine.list();
    const record = spawnSync("git", ["--git-dir", repository, "ls-tree", "--name-only", `refs/heads/canonfig-backup/daily/${owner}/records/${snapshots[0]!.id}`], { encoding: "utf8" });
    expect(record.stdout.trim()).toBe("snapshot.json");
    expect(await machine.run({ action: "verify", name: "daily" })).toMatchObject({ verified: true });
  }, 60_000);

  it.each(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"])("honors %s during Git preflight and backup while ignoring inline overrides", async selector => {
    const machine = fixture();
    const repository = join(machine.root, "backups.git");
    bareRepository(repository);
    const alias = join(machine.root, "alias");
    mkdirSync(alias);
    const remote = pathToFileURL(alias).href;
    const config = join(machine.root, "transport.gitconfig");
    writeFileSync(config, `[url "${pathToFileURL(repository).href}"]\n\tinsteadOf = ${remote}\n`);
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    await withEnvironment({ HOME: machine.home, XDG_CONFIG_HOME: join(machine.home, ".config"), [selector]: config,
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "never",
      GIT_CONFIG_PARAMETERS: "'protocol.file.allow=never'",
    }, async () => {
      expect(await machine.configure({ destination: { kind: "git", remote }, passwordReference: "recovery" }))
        .toMatchObject({ warnings: [] });
      await machine.run({ action: "run", name: "daily" });
      expect((await machine.list()).snapshots).toHaveLength(1);
    });
  }, 60_000);

  it("keeps the user's Git sign-in settings for transfers and drops repository overrides", async () => {
    const machine = fixture();
    const settings = { GIT_ASKPASS: "/opt/askpass", GIT_SSH: "/opt/ssh", GIT_SSL_CAINFO: "/opt/ca.pem", GIT_PROXY_COMMAND: "/opt/proxy" };
    const transport = await withEnvironment({ ...settings, GIT_DIR: "/elsewhere", GIT_CONFIG_COUNT: "0" }, () => transportEnvironment({
      executable: "git", repository: join(machine.root, "none.git"), cwd: machine.root, signal: AbortSignal.timeout(10_000),
    }));
    expect(transport).toMatchObject(settings);
    for (const name of ["GIT_SSH_COMMAND", "GIT_DIR", "GIT_CONFIG_COUNT"]) expect(transport).not.toHaveProperty(name);
  });

  it("checks a SHA-1 Git destination with an ambient SHA-256 default", async () => {
    const machine = fixture();
    const repository = join(machine.root, "backups.git");
    bareRepository(repository);
    await machine.run({ action: "password", name: "recovery", value: Redacted.make("frost library maple canvas") });
    const saved = await withEnvironment({ GIT_DEFAULT_HASH: "sha256" }, () => machine.configure({
      destination: { kind: "git", remote: pathToFileURL(repository).href }, passwordReference: "recovery",
    }));
    expect(saved).toMatchObject({ warnings: [] });
  }, 60_000);

  it.skipIf(!hasRclone)("refuses a missing rclone, an unknown remote name, and accepts a configured one", async () => {
    const machine = fixture();
    const empty = join(machine.root, "empty-path");
    mkdirSync(empty);
    const config = rcloneConfig(machine.root, "[vault]\ntype = local\n");
    expect(await refused(machine, { destination: { kind: "rclone", remote: "vault:backups" } }, { ...config, PATH: empty }))
      .toMatchObject({ code: "BACKUP_TOOL_REQUIRED", message: expect.stringContaining("rclone isn't installed") });
    expect(await refused(machine, { destination: { kind: "rclone", remote: "drive:backups" } }, config))
      .toMatchObject({ code: "BACKUP_INVALID", message: 'rclone has no remote called "drive". Run rclone config to add it, or use one of: vault.' });
    const target = join(machine.root, "cloud");
    expect(await withEnvironment(config, () => machine.configure({ destination: { kind: "rclone", remote: `vault:${target}` } }))).toMatchObject({ warnings: [] });
    // The write probe removed its marker again.
    expect(readdirSync(join(target, "canonfig-backup", "daily"), { recursive: true }).map(String).filter(name => name.includes(".canonfig-check"))).toEqual([]);
  }, 60_000);

  it.skipIf(!hasRclone)("saves an unreachable cloud destination with a warning that names no credential", async () => {
    const machine = fixture();
    const config = rcloneConfig(machine.root, `[offline]\ntype = webdav\nurl = http://127.0.0.1:9/dav\nbearer_token = ${secret}\n`);
    const saved = await withEnvironment(config, () => machine.configure({ destination: { kind: "rclone", remote: "offline:backups" } }));
    expect(saved).toMatchObject({ warnings: [expect.stringContaining("Couldn't reach offline:")] });
    expect(JSON.stringify(saved)).not.toContain(secret);
    expect(Object.keys((await machine.run({ action: "status" })).policies)).toEqual(["daily"]);
  }, 90_000);

  it.skipIf(asRoot)("checks again before a paused backup is turned back on", async () => {
    const machine = fixture();
    const destination = join(machine.root, "destination");
    mkdirSync(destination);
    await machine.configure({ destination: { kind: "local", path: destination } });
    await machine.run({ action: "disable", name: "daily" });
    chmodSync(destination, 0o555);
    try {
      expect(await machine.fail({ action: "enable", name: "daily" })).toMatchObject({ code: "BACKUP_INVALID", message: expect.stringContaining("can't write to") });
      expect(await machine.fail({ action: "check", name: "daily" })).toMatchObject({ code: "BACKUP_INVALID" });
    } finally { chmodSync(destination, 0o755); }
    expect(await machine.run({ action: "check", name: "daily" })).toMatchObject({ checked: "daily", warnings: [] });
  }, 60_000);

  it("accepts Windows absolute paths only in cross-platform backup policy validation and still rejects them locally on POSIX", async () => {
    const policyFor = (path: string): BackupPolicy => defaultBackupPolicy({ kind: "local", path });
    for (const valid of ["/var/backups/team", "C:\\Team backups", "C:/Team backups", "\\\\server\\share\\backups"]) {
      expect(validateBackupPolicy(policyFor(valid), { crossPlatform: true })).toBeUndefined();
    }
    for (const invalid of ["backups/team", "./backups", "C:relative", "\\backups", "\\\\server"]) {
      expect(validateBackupPolicy(policyFor(invalid), { crossPlatform: true })).toBe("Local backup destination must be an absolute path");
    }
    if (process.platform !== "win32") {
      const windowsPolicy = policyFor("C:\\Team backups");
      expect(validateBackupPolicy(windowsPolicy)).toBe("Local backup destination must be an absolute path");
      const machine = fixture();
      expect(await machine.fail({ action: "configure", name: "windows-team", policy: windowsPolicy, allowCredentials: false }))
        .toMatchObject({ code: "BACKUP_INVALID", message: "Local backup destination must be an absolute path" });
      const permissionError = await Effect.runPromise(Effect.flip(requireCapturePermission("windows-team", windowsPolicy, {
        version: 1, policies: {}, passwords: {}, disabled: [], allowCredentials: [],
      })));
      expect(permissionError).toMatchObject({ code: "BACKUP_INVALID", message: "Local backup destination must be an absolute path" });
    }
  });

  it("does not charge an unselected canonfig.jsonc against a filtered backup maximumBytes budget", async () => {
    const machine = fixture();
    writeFileSync(
      join(machine.folder, "canonfig.jsonc"),
      `// ${"Generated default settings. ".repeat(100)}\n{"version":1,"harnesses":[]}\n`,
    );
    const notes = "Reference line.\n".repeat(96);
    writeFileSync(join(machine.folder, "AGENTS.md"), notes);
    await machine.configure({
      folder: true,
      harnesses: { mode: "none", targets: [] },
      include: ["folder/AGENTS.md"],
      exclude: [],
      maximumBytes: 4096,
      maximumFiles: 4,
    });
    expect(await machine.run({ action: "run", name: "daily" })).toMatchObject({ snapshot: { files: 1 } });
    const output = join(machine.root, "restored");
    await machine.run({ action: "restore", name: "daily", target: { kind: "home", path: output, recoverCredentials: false } });
    expect(readFileSync(join(output, ".canonfig", "AGENTS.md"), "utf8")).toBe(notes);
    expect(existsSync(join(output, ".canonfig", "canonfig.jsonc"))).toBe(false);
  }, 60_000);

  it("refuses backup restores targeting dangling symlinks or symlinks resolving into the live home or folder", async () => {
    const machine = fixture();
    await machine.configure({ folder: true, harnesses: { mode: "none", targets: [] } });
    await machine.run({ action: "run", name: "daily" });

    // 1. Dangling symlink at restore target must be refused without writing to the symlink target.
    const outside = join(machine.root, "outside-escape");
    const danglingTarget = join(machine.root, "dangling-restore-link");
    symlinkSync(outside, danglingTarget);
    expect(await machine.fail({
      action: "restore",
      name: "daily",
      target: { kind: "home", path: danglingTarget, recoverCredentials: false },
    })).toMatchObject({ code: "BACKUP_INVALID" });
    expect(existsSync(outside)).toBe(false);

    // 2. Symlink pointing directly to live HOME must be refused.
    const linkToHome = join(machine.root, "link-to-live-home");
    symlinkSync(machine.home, linkToHome);
    expect(await machine.fail({
      action: "restore",
      name: "daily",
      target: { kind: "home", path: linkToHome, recoverCredentials: false },
    })).toMatchObject({ code: "BACKUP_INVALID" });

    // 3. <symlink>/.. traversal resolving to live HOME or inside live Canonical Folder is refused.
    const linkToFolder = join(machine.root, "link-to-live-folder");
    symlinkSync(machine.folder, linkToFolder);
    expect(await machine.fail({
      action: "restore",
      name: "daily",
      target: { kind: "home", path: `${linkToFolder}/..`, recoverCredentials: false },
    })).toMatchObject({ code: "BACKUP_INVALID" });
    expect(await machine.fail({
      action: "restore",
      name: "daily",
      target: { kind: "home", path: `${linkToFolder}/../.canonfig/escaped`, recoverCredentials: false },
    })).toMatchObject({ code: "BACKUP_INVALID" });
    expect(existsSync(join(machine.folder, "escaped"))).toBe(false);

    // 4. Symlink whose parent points into the live Canonical Folder is refused.
    expect(await machine.fail({
      action: "restore",
      name: "daily",
      target: { kind: "home", path: join(linkToFolder, "nested-restore"), recoverCredentials: false },
    })).toMatchObject({ code: "BACKUP_INVALID" });
    expect(existsSync(join(machine.folder, "nested-restore"))).toBe(false);

    // 5. Normal non-existent destination still restores cleanly with exact file contents.
    const cleanTarget = join(machine.root, "clean-restore");
    await machine.run({
      action: "restore",
      name: "daily",
      target: { kind: "home", path: cleanTarget, recoverCredentials: false },
    });
    expect(readFileSync(join(cleanTarget, ".canonfig", "AGENTS.md"), "utf8")).toBe(machine.original);
  }, 60_000);
});
