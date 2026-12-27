import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { linuxMachineStateLayer } from "../src/machine/linux.layer.ts";
import { windowsMachineStateLayer } from "../src/machine/windows.layer.ts";
import { MachineFilesystemError } from "../src/machine/machine-state.errors.ts";
import { MachineState } from "../src/machine/machine-state.service.ts";
import { authoringItemsOf, itemFrom, maximumAuthoringBytes, readAuthoringItem, readAuthoringItems, readSkillCopies, writeAuthoringItems, editAuthoringConfig, localPreservation, type AuthoringTarget } from "../src/projection/authoring.ts";
import { decodeFolderConfig, loadAuthoredFolder, loadCanonicalFiles } from "../src/projection/folder.ts";
import { harnessesLocal } from "../src/projection/sync.ts";
import { stateRepositoryLayer } from "../src/state/state-repository.layer.ts";
import { commandFailure, failureBody } from "../src/gui/routing.ts";
import { GuiProfileSnapshot, type GuiProfileConfigWrite } from "../src/gui/contract/profile.ts";
import { asJson } from "../src/profile/profile-codec.ts";
import { authoredItems, itemWrite } from "../ui/src/workspace/profile-authoring.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const fixture = (config = '{\n  // Keep this explanation.\n  "version": 1,\n  "harnesses": ["codex"]\n}\n') => {
  const home = mkdtempSync(join(tmpdir(), "canonfig-authoring-"));
  homes.push(home);
  const folder = join(home, ".canonfig");
  mkdirSync(folder);
  writeFileSync(join(folder, "canonfig.jsonc"), config);
  const target: AuthoringTarget = { folder, scope: "canonical", statePath: join(folder, "state.sqlite") };
  const layer = linuxMachineStateLayer({ environment: [{ name: "HOME", value: home }] });
  return { home, target, layer };
};
const file = (path: string, text: string) => ({ path, content: new TextEncoder().encode(text), executable: false });

describe("shared folder authoring", () => {
  it("reads Windows executable intent for both the local skill and its mirror", async () => {
    const { home, target, layer } = fixture();
    for (const root of [target.folder, join(target.folder, "local")]) {
      const skill = join(root, "skills/review");
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "run.sh"), "#!/bin/sh\n", { mode: 0o600 });
      writeFileSync(join(skill, "run.sh:canonfig.mode"), "700");
    }
    // Keep host path separators for the fixture while the Windows adapter reads the mode stream.
    const windows = await Effect.runPromise(MachineState.pipe(Effect.provide(windowsMachineStateLayer({ environment: [{ name: "USERPROFILE", value: home }] }))));
    const copies = await Effect.runPromise(readSkillCopies({ ...target, scope: "local" }, "skills/review").pipe(
      Effect.updateService(MachineState, (machine) => ({
        ...machine, permissions: ({ absolute }) => windows.permissions({ platform: "windows", absolute }),
      })),
      Effect.provide(layer),
    ));
    for (const copy of [copies.local, copies.mirror]) {
      expect(copy.files.find(({ path }) => path === "skills/review/run.sh")?.executable).toBe(true);
    }
  });

  it("groups a snapshot into the same ordered files and digests as individual item reads", () => {
    const { target } = fixture();
    const shared = new Map([
      ["skills/run-long/SKILL.md", file("skills/run-long/SKILL.md", "other")],
      ["skills/run/scripts/go", { ...file("skills/run/scripts/go", "go"), executable: true }],
      ["plugins/pack/manifest.json", file("plugins/pack/manifest.json", "{}")],
      ["skills/run/SKILL.md", file("skills/run/SKILL.md", "shared")],
      ["hooks/check", file("hooks/check", "check")],
    ]);
    const local = new Map([
      ["skills/run/SKILL.md", file("skills/run/SKILL.md", "local")],
      ["changes/skills/run/mine/guide", file("changes/skills/run/mine/guide", "local guide")],
      ["changes/skills/run/base/guide", file("changes/skills/run/base/guide", "shared guide")],
    ]);
    const files = new Map(shared);
    for (const [path, entry] of local) files.set(`local/${path}`, entry);
    expect(authoringItemsOf(target, files)).toEqual(
      ["hooks/check", "plugins/pack", "skills/run", "skills/run-long"].map((path) => itemFrom(path, shared)),
    );
    expect(authoringItemsOf({ ...target, scope: "local" }, files)).toEqual(
      ["changes/skills/run", "skills/run"].map((path) => itemFrom(path, local)),
    );
  });

  it("validates candidate-local items in memory without consulting the disk", async () => {
    const { target } = fixture();
    const candidate = new Map([
      ["canonfig.jsonc", file("canonfig.jsonc", '{"version":1,"harnesses":[]}')],
      ["local/skills/valid/SKILL.md", file("local/skills/valid/SKILL.md", "---\nname: valid\ndescription: Valid\n---\nBody.\n")],
    ]);
    const loaded = await loadCanonicalFiles(target.folder, candidate);
    expect(loaded.model.skills.map((skill) => skill.name)).toEqual(["valid"]);
  });

  it("saves local preservation preferences before the first mirror", async () => {
    const { target, layer } = fixture();
    rmSync(join(target.folder, "canonfig.jsonc"));
    const local: AuthoringTarget = { ...target, scope: "local" };
    await Effect.runPromise(Effect.gen(function*() {
      yield* editAuthoringConfig(local, null, [
        { path: ["exclusions", "mcp"], value: true },
        { path: ["backups"], value: true },
      ]);
      const saved = yield* readAuthoringItem(local, "local.jsonc");
      const refused = yield* editAuthoringConfig(local, saved.digest, [{
        path: ["unknownKey"], value: true,
      }]).pipe(Effect.flip);
      expect(refused._tag).toBe("AuthoringInvalid");
    }).pipe(Effect.provide(layer)));
    expect(JSON.parse(readFileSync(join(target.folder, "local/local.jsonc"), "utf8"))).toEqual({
      exclusions: { mcp: true }, backups: true,
    });
    expect(readdirSync(target.folder)).toEqual(["local"]);
  });

  it("lists, adds and removes kept skills and toggles native MCP preservation", async () => {
    const { target, layer } = fixture('{"version":1,"harnesses":[],"local":{"appendLocal":["skills"]}}');
    const local: AuthoringTarget = { ...target, scope: "local" };
    await Effect.runPromise(Effect.gen(function*() {
      expect(yield* localPreservation(local)).toEqual({ excludeSkills: [], preserveMcp: false, preservedMcpHarnesses: [] });
      expect((yield* localPreservation(local, { skill: "deploy", action: "add" })).excludeSkills).toEqual(["deploy"]);
      expect((yield* localPreservation(local, { skill: "deploy", action: "add" })).excludeSkills).toEqual(["deploy"]);
      expect((yield* localPreservation(local, { preserveMcp: true })).preserveMcp).toBe(true);
      expect((yield* localPreservation(local, { preserveMcp: false })).preserveMcp).toBe(false);
      expect((yield* localPreservation(local, { skill: "deploy", action: "remove" })).excludeSkills).toEqual([]);
      const bad = yield* localPreservation(local, { skill: "../bad", action: "add" }).pipe(Effect.flip);
      expect(bad._tag).toBe("AuthoringInvalid");
      const original = yield* readAuthoringItem(local, "local.jsonc");
      const path = join(target.folder, "local/local.jsonc");
      writeFileSync(path, '{"exclusions":{"mcp":true}}');
      const stale = yield* editAuthoringConfig(local, original.digest, [{ path: ["exclusions", "skills"], value: ["deploy"] }]).pipe(Effect.flip);
      expect(stale._tag).toBe("AuthoringConflict");
      expect(readFileSync(path, "utf8")).toBe('{"exclusions":{"mcp":true}}');
    }).pipe(Effect.provide(layer)));
  });

  it("refuses kept-skill changes without Source append-local permission through both authoring entry points", async () => {
    const { target, layer } = fixture();
    const local: AuthoringTarget = { ...target, scope: "local" };
    await Effect.runPromise(Effect.gen(function*() {
      const denied = yield* localPreservation(local, { skill: "deploy", action: "add" }).pipe(Effect.flip);
      expect(denied.message).toContain("local.appendLocal");
      const direct = yield* editAuthoringConfig(local, null, [{ path: ["exclusions", "skills"], value: ["deploy"] }]).pipe(Effect.flip);
      expect(direct.message).toContain("local.appendLocal");
      const bad = yield* editAuthoringConfig(local, null, [{ path: ["exclusions", "skills"], value: ["../bad"] }]).pipe(Effect.flip);
      expect(bad._tag).toBe("AuthoringInvalid");
      expect(readdirSync(target.folder)).toEqual(["canonfig.jsonc"]);
    }).pipe(Effect.provide(layer)));
  });

  it("preserves JSONC comments and atomically replaces the file", async () => {
    const { target, layer } = fixture();
    const path = join(target.folder, "canonfig.jsonc");
    const before = readFileSync(path, "utf8");
    const descriptor = openSync(path, "r");
    const inode = statSync(path).ino;
    try {
      await Effect.runPromise(Effect.gen(function*() {
        const item = yield* readAuthoringItem(target, "canonfig.jsonc");
        yield* editAuthoringConfig(target, item.digest, [{ path: ["profile"], value: { id: "work", name: "Work" } }]);
      }).pipe(Effect.provide(layer)));
      expect(readFileSync(path, "utf8")).toContain("// Keep this explanation.");
      expect(readFileSync(path, "utf8")).toContain('"name": "Work"');
      expect(statSync(path).ino).not.toBe(inode);
      expect(readFileSync(descriptor, "utf8")).toBe(before);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(target.folder).sort()).toEqual(["canonfig.jsonc"]);
    } finally { closeSync(descriptor); }
  });

  it("refuses stale edits and create collisions without changing the hand edit", async () => {
    const { target, layer } = fixture();
    await Effect.runPromise(Effect.gen(function*() {
      const original = yield* readAuthoringItem(target, "canonfig.jsonc");
      writeFileSync(join(target.folder, "canonfig.jsonc"), '// Hand edit\n{"version":1,"harnesses":[]}\n');
      const error = yield* editAuthoringConfig(target, original.digest, [{ path: ["harnesses"], value: ["codex"] }]).pipe(Effect.flip);
      expect(error._tag).toBe("AuthoringConflict");
      expect(readFileSync(join(target.folder, "canonfig.jsonc"), "utf8")).toContain("Hand edit");
      writeFileSync(join(target.folder, "AGENTS.md"), "Mine\n");
      const create = yield* writeAuthoringItems(target, [{ path: "AGENTS.md", expectedDigest: null, files: [file("AGENTS.md", "Yours\n")] }]).pipe(Effect.flip);
      expect(create._tag).toBe("AuthoringConflict");
      expect(readFileSync(join(target.folder, "AGENTS.md"), "utf8")).toBe("Mine\n");
    }).pipe(Effect.provide(layer)));
  });

  it("rejects an invalid complete candidate before writing any item", async () => {
    const { target, layer } = fixture();
    const before = readFileSync(join(target.folder, "canonfig.jsonc"), "utf8");
    await Effect.runPromise(Effect.gen(function*() {
      const item = yield* readAuthoringItem(target, "canonfig.jsonc");
      const error = yield* editAuthoringConfig(target, item.digest, [{ path: ["surfaces"], value: { claude: ["rules"] } }], [
        { path: "AGENTS.md", expectedDigest: null, files: [file("AGENTS.md", "Never written")] },
      ]).pipe(Effect.flip);
      expect(error._tag).toBe("AuthoringInvalid");
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(join(target.folder, "canonfig.jsonc"), "utf8")).toBe(before);
    expect(readdirSync(target.folder)).toEqual(["canonfig.jsonc"]);
  });

  it("admits a readable candidate just below the aggregate byte budget and refuses one byte over before writing", async () => {
    const { target, layer } = fixture();
    mkdirSync(join(target.folder, "local"));
    writeFileSync(join(target.folder, "local/AGENTS.md"), "Local instructions\n");
    const skill = file("skills/large/SKILL.md", "---\nname: large\ndescription: Large binary skill\n---\nInstructions\n");
    const existingBytes = statSync(join(target.folder, "canonfig.jsonc")).size + statSync(join(target.folder, "local/AGENTS.md")).size;
    const available = maximumAuthoringBytes - existingBytes - skill.content.byteLength - 1;
    // Reuse one backing buffer for the candidate; only real filesystem reads allocate the full tree.
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    const assets = Array.from({ length: Math.ceil(available / chunk.byteLength) }, (_, index) => ({
      path: `skills/large/asset-${index}.bin`, executable: false,
      content: chunk.subarray(0, Math.min(chunk.byteLength, available - index * chunk.byteLength)),
    }));
    await Effect.runPromise(Effect.gen(function*() {
      const refused = yield* writeAuthoringItems(target, [{
        path: "skills/large", expectedDigest: null,
        files: [skill, ...assets, file("skills/large/extra.bin", "xx")],
      }]).pipe(Effect.mapError(commandFailure), Effect.flip);
      expect(failureBody(refused.category, refused.message)).toMatchObject({
        category: "usage-or-configuration", exitCode: 2,
        message: expect.stringContaining(`Authoring files exceed the ${maximumAuthoringBytes} byte total limit.`),
      });
      expect(readdirSync(target.folder).sort()).toEqual(["canonfig.jsonc", "local"]);
      yield* writeAuthoringItems(target, [{ path: "skills/large", expectedDigest: null, files: [skill, ...assets] }]);
      const saved = yield* readAuthoringItems(target);
      const savedBytes = saved.flatMap((item) => item.files).reduce((total, file) => total + file.content.byteLength, 0);
      expect(savedBytes + statSync(join(target.folder, "local/AGENTS.md")).size).toBe(maximumAuthoringBytes - 1);
      expect(statSync(join(target.folder, assets[0]!.path)).size).toBe(chunk.byteLength);
    }).pipe(Effect.provide(layer)));
  }, 60_000);

  it("creates, updates and deletes whole skills with digest preconditions", async () => {
    const { target, layer } = fixture();
    await Effect.runPromise(Effect.gen(function*() {
      const skill = file("skills/deploy/SKILL.md", "---\nname: deploy\ndescription: Deploy the app\n---\nRun checks.\n");
      yield* writeAuthoringItems(target, [{ path: "skills/deploy", expectedDigest: null, files: [skill, file("skills/deploy/scripts/run.sh", "exit 0\n")] }]);
      const items = yield* readAuthoringItems(target);
      expect(items.map((item) => item.path)).toEqual(["canonfig.jsonc", "skills/deploy"]);
      const read = yield* readAuthoringItem(target, "skills/deploy");
      expect(read.files).toHaveLength(2);
      expect(read.files.every((file) => /^[a-f0-9]{64}$/u.test(file.digest))).toBe(true);
      yield* writeAuthoringItems(target, [{ path: "skills/deploy", expectedDigest: read.digest, files: [skill] }]);
      expect(readdirSync(join(target.folder, "skills/deploy"))).toEqual(["SKILL.md"]);
      const updated = yield* readAuthoringItem(target, "skills/deploy");
      yield* writeAuthoringItems(target, [{ path: "skills/deploy", expectedDigest: updated.digest, files: [] }]);
      expect((yield* readAuthoringItem(target, "skills/deploy")).digest).toBeNull();
    }).pipe(Effect.provide(layer)));
    expect(readdirSync(target.folder)).toEqual(["canonfig.jsonc"]);
  });
  it.each(["file-to-directory", "directory-to-file"])("changes skill topology %s after digest checks", async (direction) => {
    const { target, layer } = fixture();
    const skill = file("skills/deploy/SKILL.md", "---\nname: deploy\ndescription: Deploy\n---\nRun checks.\n");
    const before = file(direction === "file-to-directory" ? "skills/deploy/assets" : "skills/deploy/assets/nested/old.txt", "Old");
    const after = file(direction === "file-to-directory" ? "skills/deploy/assets/nested/new.txt" : "skills/deploy/assets", "New");
    await Effect.runPromise(Effect.gen(function*() {
      yield* writeAuthoringItems(target, [{ path: "skills/deploy", expectedDigest: null, files: [skill, before] }]);
      const original = yield* readAuthoringItem(target, "skills/deploy");
      writeFileSync(join(target.folder, before.path), "Hand edit");
      const stale = yield* writeAuthoringItems(target, [{ path: original.path, expectedDigest: original.digest, files: [skill, after] }]).pipe(Effect.flip);
      expect(stale._tag).toBe("AuthoringConflict");
      expect(readFileSync(join(target.folder, before.path), "utf8")).toBe("Hand edit");
      const current = yield* readAuthoringItem(target, "skills/deploy");
      yield* writeAuthoringItems(target, [{ path: current.path, expectedDigest: current.digest, files: [skill, after] }]);
      expect(readFileSync(join(target.folder, after.path), "utf8")).toBe("New");
      expect((yield* readAuthoringItem(target, current.path)).files.map(({ path }) => path).sort()).toEqual([skill.path, after.path].sort());
    }).pipe(Effect.provide(layer)));
  });


  it("validates resource declarations together with their file content", async () => {
    const { target, layer } = fixture();
    await Effect.runPromise(Effect.gen(function*() {
      const config = yield* readAuthoringItem(target, "canonfig.jsonc");
      yield* editAuthoringConfig(target, config.digest, [{ path: ["resources", "notes"], value: { kind: "file", target: "~/.notes", source: "files/notes.txt" } }], [
        { path: "files/notes.txt", expectedDigest: null, files: [file("files/notes.txt", "Notes\n")] },
      ]);
      const notes = yield* readAuthoringItem(target, "files/notes.txt");
      const refused = yield* writeAuthoringItems(target, [{ path: notes.path, expectedDigest: notes.digest, files: [] }]).pipe(Effect.flip);
      expect(refused._tag).toBe("AuthoringInvalid");
      expect(readFileSync(join(target.folder, "files/notes.txt"), "utf8")).toBe("Notes\n");
    }).pipe(Effect.provide(layer)));
  });

  it("refuses authored targets inside a harness before writing any candidate files", async () => {
    const { target, layer } = fixture();
    const before = readFileSync(join(target.folder, "canonfig.jsonc"), "utf8");
    await Effect.runPromise(Effect.gen(function*() {
      const config = yield* readAuthoringItem(target, "canonfig.jsonc");
      const error = yield* editAuthoringConfig(target, config.digest, [
        { path: ["resources", "private"], value: { kind: "file", target: "~/.codex/auth.json", source: "files/private.json" } },
      ], [
        { path: "files/private.json", expectedDigest: null, files: [file("files/private.json", "{}\n")] },
        { path: "AGENTS.md", expectedDigest: null, files: [file("AGENTS.md", "Must not be written\n")] },
      ]).pipe(Effect.flip);
      expect(error._tag).toBe("CanonicalFolderError");
      expect(error.message).toContain("which belongs to OpenAI Codex");
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(join(target.folder, "canonfig.jsonc"), "utf8")).toBe(before);
    expect(readdirSync(target.folder)).toEqual(["canonfig.jsonc"]);
  });
  it("validates every authored resource even when locally excluded", async () => {
    const { target, layer } = fixture();
    mkdirSync(join(target.folder, "local"));
    writeFileSync(join(target.folder, "local/local.jsonc"), '{"exclusions":{"resources":["private"]}}');
    const before = readFileSync(join(target.folder, "canonfig.jsonc"), "utf8");
    await Effect.runPromise(Effect.gen(function*() {
      const config = yield* readAuthoringItem(target, "canonfig.jsonc");
      const result = yield* editAuthoringConfig(target, config.digest, [
        { path: ["resources", "private"], value: { kind: "file", target: "~/.codex/auth.json", source: "files/private.json" } },
      ], [{ path: "files/private.json", expectedDigest: null, files: [file("files/private.json", "{}")] }]).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(join(target.folder, "canonfig.jsonc"), "utf8")).toBe(before);
    expect(readdirSync(target.folder).sort()).toEqual(["canonfig.jsonc", "local"]);
  });


  it("uses the same writer for any local item category without requiring local.allow", async () => {
    const fixtureValue = fixture();
    const target = { ...fixtureValue.target, scope: "local" as const };
    await Effect.runPromise(Effect.gen(function*() {
      yield* writeAuthoringItems(target, [{ path: "AGENTS.md", expectedDigest: null, files: [file("AGENTS.md", "My instructions\n")] }]);
      yield* writeAuthoringItems(target, [{ path: "rules/private.md", expectedDigest: null, files: [file("rules/private.md", "My rule\n")] }]);
      yield* editAuthoringConfig(target, null, [{ path: ["mcp", "docs"], value: { transport: "stdio", command: "docs" } }]);
      const localConfig = yield* readAuthoringItem(target, "local.jsonc");
      yield* editAuthoringConfig(target, localConfig.digest, [{ path: ["settings"], value: { codex: { model: "mine" } } }]);
      expect(readFileSync(join(target.folder, "local/AGENTS.md"), "utf8")).toBe("My instructions\n");
      expect(readFileSync(join(target.folder, "local/rules/private.md"), "utf8")).toBe("My rule\n");
    }).pipe(Effect.provide(fixtureValue.layer)));
  });


  it("filters runtime staging files and OS metadata artifacts across canonical and local scans", async () => {
    const { target, layer } = fixture();
    mkdirSync(join(target.folder, "local"), { recursive: true });
    mkdirSync(join(target.folder, "rules"), { recursive: true });
    mkdirSync(join(target.folder, "skills", "deploy"), { recursive: true });
    writeFileSync(join(target.folder, "local", ".cf-0123456789ab.tmp"), "transient");
    writeFileSync(join(target.folder, "local", "local.jsonc"), "{}\n");
    writeFileSync(join(target.folder, "rules", ".DS_Store"), "finder metadata");
    writeFileSync(join(target.folder, "rules", "Thumbs.db"), "windows metadata");
    writeFileSync(join(target.folder, "rules", "keep.md"), "Keep rule.\n");
    writeFileSync(join(target.folder, "skills", "deploy", ".DS_Store"), "finder metadata");
    writeFileSync(join(target.folder, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy\n---\nBody.\n");

    const local: AuthoringTarget = { ...target, scope: "local" };
    await Effect.runPromise(Effect.gen(function*() {
      const localItems = yield* readAuthoringItems(local);
      expect(localItems.map((item) => item.path)).toEqual(["local.jsonc"]);
      const canonicalItems = yield* readAuthoringItems(target);
      expect(canonicalItems.map((item) => item.path)).toEqual(["canonfig.jsonc", "rules/keep.md", "skills/deploy"]);
      // Canonical writes succeed even while .DS_Store and Thumbs.db sit in rules/.
      yield* writeAuthoringItems(target, [{ path: "rules/added.md", expectedDigest: null, files: [file("rules/added.md", "Added rule.\n")] }]);
      const keep = yield* readAuthoringItem(target, "rules/keep.md");
      yield* writeAuthoringItems(target, [{ path: "rules/keep.md", expectedDigest: keep.digest, files: [] }]);
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(join(target.folder, "rules", "added.md"), "utf8")).toBe("Added rule.\n");
    expect(existsSync(join(target.folder, "rules", "keep.md"))).toBe(false);
  });

  it("preflights cross-file prefix collisions before mutating disk and rolls back atomically on mid-batch write errors", async () => {
    const { target, layer } = fixture();
    const skill = file("skills/deploy/SKILL.md", "---\nname: deploy\ndescription: Deploy\n---\nOriginal.\n");
    await Effect.runPromise(Effect.gen(function*() {
      yield* writeAuthoringItems(target, [
        { path: "rules/keep.md", expectedDigest: null, files: [file("rules/keep.md", "Keep me.\n")] },
        { path: "skills/deploy", expectedDigest: null, files: [skill] },
      ]);
      const keep = yield* readAuthoringItem(target, "rules/keep.md");
      const deploy = yield* readAuthoringItem(target, "skills/deploy");
      const updatedSkill = file("skills/deploy/SKILL.md", "---\nname: deploy\ndescription: Deploy\n---\nOverwritten.\n");

      // Exact and case-variant file/directory prefix collisions fail preflight without touching disk.
      for (const colliding of [
        [file("skills/deploy/sub", "a"), file("skills/deploy/sub/nested.txt", "b")],
        [file("skills/deploy/Sub", "a"), file("skills/deploy/sub/nested.txt", "b")],
      ]) {
        const err = yield* writeAuthoringItems(target, [
          { path: "rules/keep.md", expectedDigest: keep.digest, files: [] },
          { path: "skills/deploy", expectedDigest: deploy.digest, files: [updatedSkill, ...colliding] },
        ]).pipe(Effect.flip);
        expect(err._tag).toBe("AuthoringInvalid");
        expect(readFileSync(join(target.folder, "rules/keep.md"), "utf8")).toBe("Keep me.\n");
        expect(readFileSync(join(target.folder, "skills/deploy/SKILL.md"), "utf8")).toContain("Original.");
      }

      // Mid-batch write failure after deletes and earlier writes rolls back the entire batch.
      let writeCount = 0;
      const failingLayer = Layer.effect(MachineState, Effect.gen(function*() {
        const real = yield* MachineState;
        return MachineState.of({
          ...real,
          atomicWrite: (input) => {
            writeCount += 1;
            if (writeCount === 2) {
              return Effect.fail(new MachineFilesystemError({
                operation: "atomicWrite",
                path: input.path.absolute,
                message: "simulated disk write failure",
              }));
            }
            return real.atomicWrite(input);
          },
        });
      })).pipe(Layer.provide(layer));
      const writeFailure = yield* writeAuthoringItems(target, [
        { path: "rules/keep.md", expectedDigest: keep.digest, files: [] },
        { path: "skills/deploy", expectedDigest: deploy.digest, files: [updatedSkill, file("skills/deploy/extra.txt", "extra")] },
      ]).pipe(Effect.flip, Effect.provide(failingLayer));
      expect(writeFailure._tag).toBe("MachineFilesystemError");
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(join(target.folder, "rules/keep.md"), "utf8")).toBe("Keep me.\n");
    expect(readFileSync(join(target.folder, "skills/deploy/SKILL.md"), "utf8")).toContain("Original.");
    expect(existsSync(join(target.folder, "skills/deploy/extra.txt"))).toBe(false);

    // Post-publication failure (write commits to disk then throws on directory flush) still rolls back the written file.
    await Effect.runPromise(Effect.gen(function*() {
      const deployAgain = yield* readAuthoringItem(target, "skills/deploy");
      let commits = 0;
      const postCommitFailLayer = Layer.effect(MachineState, Effect.gen(function*() {
        const real = yield* MachineState;
        return MachineState.of({
          ...real,
          atomicWrite: (input) => Effect.gen(function*() {
            commits += 1;
            yield* real.atomicWrite(input);
            if (commits === 2) {
              return yield* Effect.fail(new MachineFilesystemError({
                operation: "atomicWrite",
                path: input.path.absolute,
                message: "simulated post-publish flush error",
              }));
            }
          }),
        });
      })).pipe(Layer.provide(layer));
      const flushFailure = yield* writeAuthoringItems(target, [
        { path: "skills/deploy", expectedDigest: deployAgain.digest, files: [
          file("skills/deploy/SKILL.md", "---\nname: deploy\ndescription: Updated\n---\nPublished.\n"),
          file("skills/deploy/post-publish.txt", "leaked"),
        ] },
      ]).pipe(Effect.flip, Effect.provide(postCommitFailLayer));
      expect(flushFailure._tag).toBe("MachineFilesystemError");
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(join(target.folder, "skills/deploy/SKILL.md"), "utf8")).toContain("Original.");
    expect(existsSync(join(target.folder, "skills/deploy/post-publish.txt"))).toBe(false);

    // Deleting a skill containing ignored OS/runtime metadata removes the directory cleanly so reload succeeds.
    writeFileSync(join(target.folder, "skills/deploy/.DS_Store"), "finder-meta");
    mkdirSync(join(target.folder, "skills/deploy/__pycache__"), { recursive: true });
    writeFileSync(join(target.folder, "skills/deploy/__pycache__/helper.pyc"), "bytecode");
    await Effect.runPromise(Effect.gen(function*() {
      const deployBeforeDelete = yield* readAuthoringItem(target, "skills/deploy");
      yield* writeAuthoringItems(target, [{ path: "skills/deploy", expectedDigest: deployBeforeDelete.digest, files: [] }]);
    }).pipe(Effect.provide(layer)));
    expect(existsSync(join(target.folder, "skills/deploy"))).toBe(false);
    const loadedAfterDelete = await loadAuthoredFolder(target.folder);
    expect(loadedAfterDelete.skills).toEqual([]);

    // Plugin authoring keeps packaged payload bytes (including metadata ignored in skill trees) matching loadPlugins.
    mkdirSync(join(target.folder, "plugins/packaged/pkg"), { recursive: true });
    writeFileSync(join(target.folder, "plugins/packaged/plugin.jsonc"), JSON.stringify({
      version: 1,
      variants: [{ id: "opencode-linux", harness: "opencode", platforms: ["linux"], directory: "pkg", entry: "index.mjs" }],
    }, null, 2));
    writeFileSync(join(target.folder, "plugins/packaged/pkg/package.json"), JSON.stringify({ name: "packaged-plugin", version: "1.0.0" }));
    writeFileSync(join(target.folder, "plugins/packaged/pkg/index.mjs"), "export default {};\n");
    writeFileSync(join(target.folder, "plugins/packaged/pkg/.DS_Store"), "packaged-meta");
    writeFileSync(join(target.folder, "plugins/packaged/pkg/.cf-a.tmp"), "packaged-tmp");
    const pluginItem = await Effect.runPromise(readAuthoringItem(target, "plugins/packaged").pipe(Effect.provide(layer)));
    expect(pluginItem.files.map((entry) => entry.path)).toContain("plugins/packaged/pkg/.DS_Store");
    expect(pluginItem.files.map((entry) => entry.path)).toContain("plugins/packaged/pkg/.cf-a.tmp");

    // Competing file created concurrently before noReplace atomicWrite fails with EEXIST and survives rollback intact.
    await Effect.runPromise(Effect.gen(function*() {
      const eexistLayer = Layer.effect(MachineState, Effect.gen(function*() {
        const real = yield* MachineState;
        return MachineState.of({
          ...real,
          atomicWrite: (input) => Effect.gen(function*() {
            if (input.path.absolute.endsWith("competing.md")) {
              writeFileSync(input.path.absolute, "Competing editor content.\n");
            }
            return yield* real.atomicWrite(input);
          }),
        });
      })).pipe(Layer.provide(layer));
      const raceErr = yield* writeAuthoringItems(target, [
        { path: "rules/competing.md", expectedDigest: null, files: [file("rules/competing.md", "Authoring content.\n")] },
      ]).pipe(Effect.flip, Effect.provide(eexistLayer));
      expect(raceErr._tag).toBe("MachineFilesystemError");
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(join(target.folder, "rules/competing.md"), "utf8")).toBe("Competing editor content.\n");
  });

  it("avoids ENOENT races when harnessesLocal and localPreservation run concurrently", async () => {
    const { home, target, layer } = fixture();
    const local: AuthoringTarget = { ...target, scope: "local" };
    const fullLayer = Layer.merge(stateRepositoryLayer(target.statePath), layer);
    const environment = (name: string) => name === "HOME" ? home : process.env[name];

    for (let round = 0; round < 10; round++) {
      const action = round % 2 === 0 ? "exclude" : "include";
      const results = await Promise.allSettled([
        Effect.runPromise(harnessesLocal(target.statePath, environment, { action, harness: "codex" }).pipe(Effect.provide(fullLayer))),
        Effect.runPromise(localPreservation(local, { preserveMcp: round % 2 === 0 }).pipe(Effect.provide(layer))),
        Effect.runPromise(localPreservation(local).pipe(Effect.provide(layer))),
        Effect.runPromise(readAuthoringItems(local).pipe(Effect.provide(layer))),
      ]);
      for (const result of results) {
        if (result.status === "rejected") {
          const message = String(result.reason);
          expect(message).not.toContain("ENOENT");
          expect(message).not.toContain(".cf-");
        }
      }
      // Read-only scans must never fail with ENOENT or expose .cf-*.tmp entries.
      expect(results[2]!.status).toBe("fulfilled");
      expect(results[3]!.status).toBe("fulfilled");
      if (results[3]!.status === "fulfilled") {
        expect(results[3]!.value.some((item) => item.path.includes(".cf-"))).toBe(false);
      }
    }
  });

  it("reports the first link in directory order even when nested below a sibling", async () => {
    const { target, layer } = fixture();
    const first = join(target.folder, "skills", "alpha", "docs");
    mkdirSync(first, { recursive: true });
    symlinkSync(target.folder, join(first, "link"));
    symlinkSync(target.folder, join(target.folder, "skills", "beta"));
    const error = await Effect.runPromise(readAuthoringItems(target).pipe(Effect.flip, Effect.provide(layer)));
    expect(error).toMatchObject({ _tag: "AuthoringInvalid", path: join(first, "link") });
  });

  it("refuses traversal and symlinks without reading or changing the target", async () => {
    const { target, layer, home } = fixture();
    const outside = join(home, "private");
    writeFileSync(outside, "untouched");
    symlinkSync(outside, join(target.folder, "AGENTS.md"));
    await Effect.runPromise(Effect.gen(function*() {
      expect((yield* readAuthoringItem(target, "../private").pipe(Effect.flip))._tag).toBe("AuthoringInvalid");
      expect((yield* readAuthoringItem(target, "AGENTS.md").pipe(Effect.flip))._tag).toBe("AuthoringInvalid");
    }).pipe(Effect.provide(layer)));
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("applies GUI profile-authoring payloads end-to-end against real folder authoring for all five regressions", async () => {
    const configText = [
      "{",
      "  // Keep this comment across edits.",
      '  "version": 1,',
      '  "harnesses": ["codex"],',
      '  "mcp": {',
      '    "docs": { "transport": "stdio", "command": "npx", "args": ["-y", "docs"], "harnesses": ["codex"] }',
      "  },",
      '  "hooks": [',
      '    { "id": "check", "event": "after_tool", "run": ["hooks/check.sh"], "timeoutMs": 5000 }',
      "  ],",
      '  "groups": {',
      '    "work": ["hooks/check", "plugins/review", "skills/review"]',
      "  },",
      '  "resources": {',
      '    "guide": { "kind": "directory", "target": "~/guide", "source": "files/guide" }',
      "  }",
      "}",
      "",
    ].join("\n");
    const { target, layer } = fixture(configText);
    mkdirSync(join(target.folder, "files/guide"), { recursive: true });
    writeFileSync(join(target.folder, "files/guide/README"), "Plain readme\n");
    writeFileSync(join(target.folder, "files/guide/README.md"), "# Markdown readme\n");
    mkdirSync(join(target.folder, "hooks"), { recursive: true });
    writeFileSync(join(target.folder, "hooks/check.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    mkdirSync(join(target.folder, "plugins/review/package"), { recursive: true });
    writeFileSync(join(target.folder, "plugins/review/plugin.jsonc"), JSON.stringify({
      version: 1,
      variants: [{ id: "opencode-linux", harness: "opencode", platforms: ["linux"], directory: "package", entry: "index.mjs" }],
    }, null, 2));
    writeFileSync(join(target.folder, "plugins/review/package/package.json"), JSON.stringify({ name: "review-plugin", version: "1.0.0" }));
    writeFileSync(join(target.folder, "plugins/review/package/index.mjs"), "export default {};\n");
    mkdirSync(join(target.folder, "skills/review"), { recursive: true });
    writeFileSync(join(target.folder, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review code\n---\nCheck diff.\n");

    const readSnapshot = Effect.gen(function*() {
      const items = yield* readAuthoringItems(target);
      const configItem = items.find((item) => item.path === "canonfig.jsonc");
      const config = configItem?.files[0] === undefined ? {} : decodeFolderConfig("canonfig.jsonc", new TextDecoder("utf-8", { fatal: true }).decode(configItem.files[0].content));
      return Schema.decodeUnknownSync(GuiProfileSnapshot)(asJson({
        config,
        supportedSurfaces: {},
        reservedPaths: [],
        caseSensitive: true,
        items: items.map((item) => ({
          path: item.path,
          digest: item.digest,
          files: item.files.map((entry) => ({ path: entry.path, base64: Buffer.from(entry.content).toString("base64"), executable: entry.executable })),
        })),
      }));
    });
    const applyWrite = (payload: typeof GuiProfileConfigWrite.Type) =>
      editAuthoringConfig(
        target,
        payload.expectedDigest,
        payload.edits.map((edit) => ({ path: edit.path, value: edit.value })),
        payload.changes.map((change) => ({
          path: change.path,
          expectedDigest: change.expectedDigest,
          files: change.files.map((entry) => ({ path: entry.path, content: Buffer.from(entry.base64, "base64"), executable: entry.executable })),
        })),
      );

    await Effect.runPromise(Effect.gen(function*() {
      // 1. #606: edit and remove files/guide/README.md without touching files/guide/README.
      let snapshot = yield* readSnapshot;
      const readmeMd = authoredItems(snapshot).find(({ resource }) => resource.id === "files/guide/README.md")!;
      expect(readmeMd).toBeDefined();
      yield* applyWrite(itemWrite(snapshot, readmeMd.resource, readmeMd.resource, {
        files: [{ path: "files/guide/README.md", content: "# Updated markdown\n", encoding: "text", executable: false }],
      }));
      expect(readFileSync(join(target.folder, "files/guide/README"), "utf8")).toBe("Plain readme\n");
      expect(readFileSync(join(target.folder, "files/guide/README.md"), "utf8")).toBe("# Updated markdown\n");

      snapshot = yield* readSnapshot;
      const readmeMdAfterEdit = authoredItems(snapshot).find(({ resource }) => resource.id === "files/guide/README.md")!;
      yield* applyWrite(itemWrite(snapshot, readmeMdAfterEdit.resource, readmeMdAfterEdit.resource, readmeMdAfterEdit.exact, true));
      expect(existsSync(join(target.folder, "files/guide/README"))).toBe(true);
      expect(existsSync(join(target.folder, "files/guide/README.md"))).toBe(false);

      // 2. #609: switch MCP server from stdio to sse and back without retaining invalid fields.
      snapshot = yield* readSnapshot;
      const mcpStdio = authoredItems(snapshot).find(({ resource }) => resource.id === "mcp/docs")!;
      yield* applyWrite(itemWrite(snapshot, mcpStdio.resource, {
        ...mcpStdio.resource,
        detail: { ...mcpStdio.resource.detail, Transport: "sse", URL: "https://docs.example.com/sse" },
      }));
      const sseConfig = decodeFolderConfig("canonfig.jsonc", readFileSync(join(target.folder, "canonfig.jsonc"), "utf8"));
      expect(sseConfig.mcp?.["docs"]).toEqual({ transport: "sse", url: "https://docs.example.com/sse", harnesses: ["codex"] });
      expect(readFileSync(join(target.folder, "canonfig.jsonc"), "utf8")).not.toContain('"command"');

      snapshot = yield* readSnapshot;
      const mcpSse = authoredItems(snapshot).find(({ resource }) => resource.id === "mcp/docs")!;
      yield* applyWrite(itemWrite(snapshot, mcpSse.resource, {
        ...mcpSse.resource,
        detail: { ...mcpSse.resource.detail, Transport: "stdio", Command: "node", Args: "docs.js" },
      }));
      const stdioConfig = decodeFolderConfig("canonfig.jsonc", readFileSync(join(target.folder, "canonfig.jsonc"), "utf8"));
      expect(stdioConfig.mcp?.["docs"]).toEqual({ transport: "stdio", command: "node", args: ["docs.js"], harnesses: ["codex"] });
      expect(readFileSync(join(target.folder, "canonfig.jsonc"), "utf8")).not.toContain('"url"');

      // 3. #610: edit and remove a Native Plugin as one aggregate tree item.
      snapshot = yield* readSnapshot;
      const plugin = authoredItems(snapshot).find(({ resource }) => resource.id === "plugins/review")!;
      expect(plugin.exact).toBeDefined();
      yield* applyWrite(itemWrite(snapshot, plugin.resource, plugin.resource, {
        files: plugin.exact!.files.map((entry) => entry.path === "plugins/review/package/index.mjs" ? { ...entry, content: "export default { ready: true };\n" } : entry),
      }));
      expect(readFileSync(join(target.folder, "plugins/review/package/index.mjs"), "utf8")).toBe("export default { ready: true };\n");

      snapshot = yield* readSnapshot;
      const pluginAfterEdit = authoredItems(snapshot).find(({ resource }) => resource.id === "plugins/review")!;
      yield* applyWrite(itemWrite(snapshot, pluginAfterEdit.resource, pluginAfterEdit.resource, pluginAfterEdit.exact, true));
      expect(existsSync(join(target.folder, "plugins/review"))).toBe(false);

      // 4. #611: rename an exact-JSON hook via Name and preserve all remaining fields and groups.
      snapshot = yield* readSnapshot;
      const hook = authoredItems(snapshot).find(({ resource }) => resource.id === "hooks/check")!;
      expect(hook.exact?.json).toBeDefined();
      yield* applyWrite(itemWrite(snapshot, hook.resource, { ...hook.resource, id: "hooks/lint" }, hook.exact));
      const hookConfig = decodeFolderConfig("canonfig.jsonc", readFileSync(join(target.folder, "canonfig.jsonc"), "utf8"));
      expect(hookConfig.hooks).toEqual([{ id: "lint", event: "after_tool", run: ["hooks/check.sh"], timeoutMs: 5000 }]);
      expect(hookConfig.groups?.["work"]).toEqual(["hooks/lint", "skills/review"]);

      // 5. #612: rename a single-file skill to a prefix-sharing name without duplicating the suffix.
      snapshot = yield* readSnapshot;
      const skill = authoredItems(snapshot).find(({ resource }) => resource.id === "skills/review")!;
      expect(skill.exact).toBeUndefined();
      yield* applyWrite(itemWrite(snapshot, skill.resource, { ...skill.resource, id: "skills/review-pr", path: "skills/review-pr/" }));
      expect(existsSync(join(target.folder, "skills/review"))).toBe(false);
      expect(existsSync(join(target.folder, "skills/review-pr/SKILL.md"))).toBe(true);
      expect(existsSync(join(target.folder, "skills/review-pr-pr"))).toBe(false);
      expect(readFileSync(join(target.folder, "skills/review-pr/SKILL.md"), "utf8")).toContain("name: review-pr");
      const finalConfig = decodeFolderConfig("canonfig.jsonc", readFileSync(join(target.folder, "canonfig.jsonc"), "utf8"));
      expect(finalConfig.groups?.["work"]).toEqual(["hooks/lint", "skills/review-pr"]);
      expect(readFileSync(join(target.folder, "canonfig.jsonc"), "utf8")).toContain("// Keep this comment across edits.");
    }).pipe(Effect.provide(layer)));
  });
});
