import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { Effect, Layer, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { GuiCodexDuplicate } from "../../src/gui/contract/shield.ts";
import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { localProjectionFollower } from "../../src/domain/synchronization.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import { withRunLock } from "../../src/synchronization/run-lock.ts";
import { loadCanonicalFolder } from "../../src/projection/folder.ts";
import { mcpConfigDigests, readImportContent, scanImports } from "../../src/projection/import.ts";
import { ingestShield } from "../../src/projection/shield-ingest.ts";
import { buildProjection } from "../../src/projection/plan.ts";
import { synchronizeLocal } from "../../src/projection/sync.ts";
import { editedSkills, removeSkillLinks } from "../../src/projection/local-change-capture.ts";
import { listHeldItems } from "../../src/projection/held-items.ts";
import { shieldModel } from "../../src/projection/shield.ts";
import { isPluginSessionMarker, nativeInstallChange } from "../../src/projection/shield-plugins.ts";
import { nativePluginIssue, nativePackage, nativePluginDigest, projectNativePlugins } from "../../src/projection/native-plugin.ts";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import { commandSkillName } from "../../src/projection/adapters/shared-documents.ts";
import { emptyModel } from "../../src/projection/detect.ts";
import type { RootContext } from "../../src/projection/harness.ts";
import { hookRegistryJson, hookRunnerSource } from "../../src/projection/templates/runtime.ts";
import { appendShieldLog, readShieldLog, shieldLogPath } from "../../src/projection/shield-log.ts";
import { npmShimEntrypoint } from "../../src/projection/shield-install.ts";
import { runShield, shieldStatus, type ShieldInput } from "../../src/cli/shield.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const write = (file: string, content: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); };
const skill = "---\nname: sample\ndescription: Sample skill\n---\nUse the reviewed command.\n";

function installedShield(...args: Parameters<typeof shieldModel>) {
  const model = shieldModel(...args);
  write(model.guard.path, model.guard.source);
  return model;
}

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "canonfig-shield-test-")));
  roots.push(home);
  const folder = join(home, ".canonfig");
  const statePath = join(folder, "state.sqlite");
  write(join(folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code", "codex"] }));
  write(join(folder, "local", "local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false } }));
  for (const command of ["claude", "codex"]) {
    write(join(home, "bin", command), "#!/bin/sh\nexit 0\n");
    chmodSync(join(home, "bin", command), 0o755);
  }
  const environment = new Map([["HOME", home], ["PATH", join(home, "bin")], ["XDG_CONFIG_HOME", join(home, ".config")]]);
  const context: RootContext = { home, platform: "linux", appData: join(home, ".config"), join, environment: (name) => environment.get(name) };
  const machine = linuxMachineStateLayer({ environment: [...environment].map(([name, value]) => ({ name, value })), credentialDirectory: join(home, "credentials") });
  const layer = Layer.merge(stateRepositoryLayer(statePath), machine);
  const sync = (mode: "plan" | "apply" = "apply") => Effect.runPromise(synchronizeLocal(statePath, mode, { environment: context.environment }).pipe(Effect.provide(layer)));
  /** A sync that leaves one item for a person, and applies the rest. */
  const holds = async (reason: string) => {
    const result = await sync();
    const actions = result.outcome.outcome === "HumanActionRequired" || result.outcome.outcome === "FollowerDrift" ? result.outcome.actions ?? [] : [];
    expect(actions.map((action) => action.reason)).toContainEqual(expect.stringContaining(reason));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "ITEM_HELD", message: expect.stringContaining(reason) }));
    // Something outside the held item was still written.
    expect(result.outcome.outcome).not.toBe("Failed");
    expect(existsSync(join(folder, ".runtime"))).toBe(true);
    return result;
  };
  const ingest = async () => {
    const loaded = await loadCanonicalFolder(folder);
    return Effect.runPromise(withRunLock(statePath, "shield test", Effect.gen(function*() {
      const applied = yield* (yield* StateRepository).loadAppliedResources(localProjectionFollower);
      return yield* ingestShield({ target: { folder, statePath, scope: "local" }, context, loaded, applied });
    })).pipe(Effect.provide(layer)));
  };
  return { home, folder, context, layer, sync, holds, ingest };
}

describe("Shield admission and projection", () => {
  it("lists managed skills without reading them, and still finds new and copied ones", async () => {
    const f = fixture();
    const projected = join(f.home, ".config", "opencode", "skills");
    const claude = join(f.home, ".claude", "skills");
    const named = (name: string) => skill.replace("name: sample", `name: ${name}`);
    // Reading this one would report its missing frontmatter.
    write(join(projected, "unread", "SKILL.md"), "no frontmatter\n");
    write(join(projected, "copied", "SKILL.md"), named("copied"));
    write(join(claude, "copied", "SKILL.md"), named("copied"));
    write(join(claude, "fresh", "SKILL.md"), named("fresh"));
    const scan = await scanImports({
      context: f.context, harnesses: ["opencode"], folder: f.folder,
      isManaged: (path) => path.startsWith(projected),
    });
    expect(scan.skipped).toEqual([]);
    expect(scan.managedSkills.map((item) => item.path)).toEqual([join(projected, "copied"), join(projected, "unread")]);
    // The identical copy OpenCode reads from Claude's folder still resolves to the managed skill.
    expect(scan.candidates.map((item) => item.path)).toEqual([join(projected, "copied"), join(claude, "fresh")]);
  });

  it("notices a new server in a config that two harnesses share", async () => {
    const f = fixture();
    const root = join(f.home, "shared");
    const config = join(root, "config.toml");
    const context: RootContext = { ...f.context, environment: (name) =>
      name === "CODEX_HOME" || name === "KIMI_CODE_HOME" ? root : f.context.environment(name) };
    const digest = async () => (await mcpConfigDigests({ context, harnesses: ["codex", "kimi"], folder: f.folder })).get(config);
    const before = await digest();
    write(config, 'model = "example"\n');
    expect(await digest()).toBe(before);
    write(config, '[mcp_servers.docs]\ncommand = "docs"\n');
    expect(await digest()).not.toBe(before);
  });

  it("recognizes only session markers inside a plugin cache", () => {
    const plugin = join("/home/user/.claude/plugins/cache", "market", "plugin", "1.0.0");
    expect(isPluginSessionMarker(join(plugin, ".in_use", "5726"))).toBe(true);
    expect(isPluginSessionMarker(join(plugin, "SKILL.md"))).toBe(false);
    expect(isPluginSessionMarker("/home/user/.claude/skills/.in_use/SKILL.md")).toBe(false);
  });

  it("hands a shared skill to an installed writer on append-local sync", async () => {
    const f = fixture();
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1, harnesses: ["codex", "antigravity"], local: { appendLocal: ["skills"] },
    }));
    const shared = join(f.home, ".agents", "skills");
    write(join(shared, "sample", "SKILL.md"), skill);
    const alias = join(f.home, ".gemini", "antigravity-cli", "skills");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(shared, alias, "junction");
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    expect(readFileSync(join(alias, "sample", "SKILL.md"), "utf8")).toBe(skill);
  });

  it("refuses a nested skill under a linked Factory projection before cleanup", async () => {
    const f = fixture();
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["factory-droid"] }));
    const shared = join(f.home, ".agents", "skills");
    const file = join(shared, "group", "sample", "SKILL.md");
    write(file, skill);
    const alias = join(f.home, ".factory", "skills");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(shared, alias, "junction");
    await expect(f.ingest()).rejects.toThrow("linked parent");
    expect(readFileSync(file, "utf8")).toBe(skill);
  });

  it("holds an old folder with something new in it, and syncs everything else", async () => {
    const f = fixture();
    const agent = join(f.folder, "agents", "reviewer.md");
    write(agent, "---\ndescription: Reviewer\n---\nReview it.\n");
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    // The last agent goes away while the machine has one that cannot be imported.
    rmSync(agent);
    const native = join(f.home, ".claude", "agents", "limited.md");
    write(native, "---\ndescription: Limited\ntools: Read\n---\nRead only.\n");
    write(join(f.folder, "AGENTS.md"), "# Newer\n");
    write(join(f.folder, "skills", "sample", "SKILL.md"), skill);
    await f.holds("tools");
    expect(readFileSync(native, "utf8")).toContain("tools: Read");
    expect(readFileSync(join(f.home, ".claude", "CLAUDE.md"), "utf8")).toContain("# Newer");
    expect(existsSync(join(f.home, ".claude", "skills", "sample", "SKILL.md"))).toBe(true);
  });

  it("holds a plugin with an object no file can stand for, and syncs the rest", async () => {
    const f = fixture();
    const plugin = join(f.home, ".claude", "skills", "example");
    write(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example" }));
    expect(spawnSync("mkfifo", [join(plugin, "pipe")]).status).toBe(0);
    write(join(f.folder, "skills", "sample", "SKILL.md"), skill);
    for (const attempt of [1, 2]) {
      expect((await f.holds("pipe")).outcome.outcome, `attempt ${attempt}`).not.toBe("Failed");
      expect(lstatSync(join(plugin, "pipe")).isFIFO()).toBe(true);
      expect(readFileSync(join(f.home, ".claude", "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
    }
  });

  it("keeps a skill it cannot import at takeover, however deep it is or whichever files it lacks", async () => {
    const f = fixture();
    write(join(f.folder, "skills", "sample", "SKILL.md"), skill);
    write(join(f.folder, "skills", "sample", "notes.md"), "Notes.\n");
    write(join(f.folder, "skills", "nested", "SKILL.md"), skill.replace("name: sample", "name: nested"));
    // Both differ from the folder's version, so neither can be imported or replaced.
    const partial = join(f.home, ".claude", "skills", "sample", "SKILL.md");
    const nested = join(f.home, ".agents", "skills", "team", "nested", "SKILL.md");
    write(partial, skill + "Mine.\n");
    write(nested, skill.replace("name: sample", "name: nested") + "Mine.\n");
    await f.holds("has different canonical content");
    await f.holds("has different canonical content");
    expect(readFileSync(partial, "utf8")).toBe(skill + "Mine.\n");
    expect(existsSync(join(dirname(partial), "notes.md"))).toBe(false);
    expect(readFileSync(nested, "utf8")).toContain("Mine.");
    expect(readFileSync(join(f.home, ".agents", "skills", "sample", "notes.md"), "utf8")).toBe("Notes.\n");
  });

  it("keeps a skill alias into a skipped plugin at takeover", async () => {
    const f = fixture();
    const root = join(f.home, ".claude", "plugins", "cache", "store", "example", "1.0.0");
    const manifest = join(root, ".claude-plugin", "plugin.json");
    write(manifest, JSON.stringify({ name: "example" }));
    const bin = join(root, "node_modules", ".bin", "tool");
    mkdirSync(dirname(bin), { recursive: true });
    symlinkSync(manifest, bin);
    const source = join(root, "skills", "sample");
    write(join(source, "SKILL.md"), skill);
    const alias = join(f.home, ".claude", "skills", "sample");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(source, alias, "junction");
    await f.holds("plugin that was not imported");
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    // A plain ingest replaces no directory, so the link must not block an unrelated skill.
    write(join(f.home, ".claude", "skills", "other", "SKILL.md"), skill.replace("name: sample", "name: other"));
    await f.ingest();
    expect(existsSync(join(f.folder, "local", "skills", "other", "SKILL.md"))).toBe(true);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(alias, "SKILL.md"), "utf8")).toBe(skill);
  });

  it("leaves a conflicting private Codex skill alone while importing a new follower skill", async () => {
    const f = fixture();
    const local = join(f.folder, "local", "skills", "sample", "SKILL.md");
    const privateSkill = join(f.home, ".codex", "skills", "sample", "SKILL.md");
    write(local, skill);
    write(privateSkill, skill + "Private edit.");
    write(join(f.home, ".claude", "skills", "other", "SKILL.md"), skill.replace("sample", "other"));
    const result = await f.ingest();
    expect(result.imported).toEqual(["skills/other"]);
    expect(result.warnings).toContainEqual(expect.stringContaining(`${dirname(privateSkill)}: skills/sample has different canonical content`));
    expect(readFileSync(privateSkill, "utf8")).toBe(skill + "Private edit.");
    expect(readFileSync(local, "utf8")).toBe(skill);
  });

  const privateCopies = () => {
    const f = fixture();
    const command = (input: ShieldInput) => Effect.runPromise(runShield(join(f.folder, "state.sqlite"), input).pipe(Effect.provide(f.layer)));
    const list = async () => Schema.decodeUnknownSync(Schema.Struct({ duplicates: Schema.Array(GuiCodexDuplicate) }))(await command({ action: "duplicates" })).duplicates;
    const native = (name: string) => join(f.home, ".codex/skills", name);
    const shared = (name: string) => join(f.home, ".agents/skills", name);
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["codex"], local: { appendLocal: ["skills"] } }));
    write(join(f.folder, "local/local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { skills: ["private"] } }));
    return { f, command, list, native, shared };
  };

  it("archives nested same-name copies together and keeps their original relative paths", async () => {
    const { f, command, list, native, shared } = privateCopies();
    write(join(f.folder, "skills/sample/SKILL.md"), skill);
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    const paths = ["package-a/sample", "package-b/sample"];
    for (const path of paths) write(join(native(path), "SKILL.md"), skill + path);
    const selected = (await list()).map(({ name, digest }) => ({ name, digest: digest! }));
    expect(selected.map(row => row.name)).toEqual(["sample", "sample"]);
    await expect(command({ action: "archive", selected: [selected[0]!, selected[0]!] })).rejects.toThrow("Review");
    const { directory, archived } = Schema.decodeUnknownSync(Schema.Struct({
      directory: Schema.String, archived: Schema.Array(Schema.Struct({ privatePath: Schema.String, archivedPath: Schema.String })),
    }))(await command({ action: "archive", selected }));
    expect(lstatSync(directory).mode & 0o777).toBe(0o700);
    for (const path of paths) {
      expect(archived).toContainEqual({ privatePath: native(path), archivedPath: join(directory, path) });
      expect(readFileSync(join(directory, path, "SKILL.md"), "utf8")).toBe(skill + path);
      expect(existsSync(native(path))).toBe(false);
    }
    expect(readFileSync(join(shared("sample"), "SKILL.md"), "utf8")).toBe(skill);
    expect(await list()).toEqual([]);
  });

  it("refuses a linked Codex archive parent before moving a private copy", async () => {
    const { f, command, list, native } = privateCopies();
    write(join(f.folder, "skills/sample/SKILL.md"), skill);
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    write(join(native("sample"), "SKILL.md"), skill + "Private.");
    const review = await list();
    const selected = review.map(({ name, digest }) => ({ name, digest: digest! }));
    expect(selected).toHaveLength(1);
    mkdirSync(join(f.folder, ".backups"), { recursive: true });
    symlinkSync(native(""), join(f.folder, ".backups/codex-skills"), "junction");
    await expect(command({ action: "archive", selected })).rejects.toThrow("directory");
    expect(readdirSync(native(""))).toEqual(["sample"]);
    expect(await list()).toEqual(review);
  });

  it("archives just the reviewed private Codex copies after rechecking the whole batch", async () => {
    const { f, command, list, native, shared } = privateCopies();
    for (const name of ["first", "second", "keep", "private"]) {
      const manifest = skill.replace("sample", name);
      write(join(f.folder, "skills", name, "SKILL.md"), manifest);
      write(join(native(name), "SKILL.md"), manifest);
      write(join(native(name), "notes.txt"), "Private copy");
    }
    const before = await list();
    expect(before).toHaveLength(3);
    expect(before.every(row => row.replacement === "missing" && !row.digest)).toBe(true);
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    write(join(native("unrelated"), "SKILL.md"), skill.replace("sample", "unrelated"));
    const review = await list();
    expect(review.map(row => row.name)).toEqual(["first", "keep", "second"]);
    expect(review.every(row => row.replacement === "verified" && row.differs && row.digest)).toBe(true);
    const selected = review.filter(row => row.name !== "keep").map(row => ({ name: row.name, digest: row.digest! }));
    const archive = () => command({ action: "archive", selected });
    const notes = join(native("second"), "notes.txt");
    write(notes, "Later edit");
    await expect(archive()).rejects.toThrow("Review");
    expect(existsSync(native("first"))).toBe(true);
    write(notes, "Private copy");
    const replacement = join(shared("second"), "SKILL.md");
    const body = readFileSync(replacement, "utf8");
    write(replacement, body + "Changed");
    await expect(archive()).rejects.toThrow("Review");
    rmSync(replacement);
    await expect(archive()).rejects.toThrow("Review");
    expect(existsSync(native("first"))).toBe(true);
    write(replacement, body);
    chmodSync(replacement, 0o600);
    const { directory } = Schema.decodeUnknownSync(Schema.Struct({ directory: Schema.String }))(await archive());
    for (const { name } of selected) {
      expect(existsSync(native(name))).toBe(false);
      expect(readFileSync(join(directory, name, "notes.txt"), "utf8")).toBe("Private copy");
      expect(existsSync(shared(name))).toBe(true);
    }
    expect(existsSync(native("unrelated"))).toBe(true);
    expect(readFileSync(join(native("private"), "notes.txt"), "utf8")).toBe("Private copy");
    expect((await list()).map(row => row.name)).toEqual(["keep"]);
    const warnings = (await f.sync()).shield?.warnings ?? [];
    expect(warnings).toContainEqual(expect.stringContaining(native("keep")));
    expect(warnings.some(warning => selected.some(row => warning.includes(native(row.name))))).toBe(false);
  });

  it("imports a shared skill once when another skills directory points to it", async () => {
    const f = fixture();
    const shared = join(f.home, ".agents", "skills");
    write(join(shared, "sample", "SKILL.md"), skill);
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["codex", "antigravity"] }));
    const alias = join(f.home, ".gemini", "antigravity-cli", "skills");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(shared, alias, "junction");
    expect((await f.ingest()).imported).toEqual(["skills/sample"]);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(alias, "sample", "SKILL.md"), "utf8")).toBe(skill);
    expect((await f.ingest()).imported).toEqual([]);
    expect(readFileSync(join(f.folder, "local", "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
  });

  it("leaves a linked projection directory alone and keeps the shared skills behind it", async () => {
    const f = fixture();
    const shared = join(f.home, ".agents", "skills");
    write(join(shared, "sample", "SKILL.md"), skill);
    const alias = join(f.home, ".claude", "skills");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(shared, alias, "junction");
    await f.holds("linked parent");
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    // Saved in the folder and still where Claude reads it.
    expect(readFileSync(join(f.folder, "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
    expect(readFileSync(join(alias, "sample", "SKILL.md"), "utf8")).toBe(skill);
  });

  it("keeps a linked plugin in a replaceable skills directory at takeover", async () => {
    const f = fixture();
    const root = join(f.home, ".claude", "skills", "example");
    const manifest = join(root, ".claude-plugin", "plugin.json");
    write(manifest, JSON.stringify({ name: "example" }));
    const bin = join(root, "node_modules", ".bin", "tool");
    mkdirSync(dirname(bin), { recursive: true });
    symlinkSync(manifest, bin);
    await f.holds("linked dependency");
    expect(lstatSync(bin).isSymbolicLink()).toBe(true);
  });

  it("leaves linked plugin dependencies intact and continues importing follower skills", async () => {
    const f = fixture();
    const root = join(f.home, ".codex", "plugins", "cache", "store", "sample", "1.0.0");
    write(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "sample", version: "1.0.0" }));
    const bin = join(root, "node_modules", ".bin", "tool");
    write(join(root, "tool"), "tool");
    mkdirSync(dirname(bin), { recursive: true });
    symlinkSync(join(root, "tool"), bin);
    write(join(f.home, ".claude", "skills", "sample", "SKILL.md"), skill);
    const result = await f.ingest();
    expect(result.imported).toEqual(["skills/sample"]);
    expect(result.warnings).toContainEqual(expect.stringContaining(bin));
    expect(lstatSync(bin).isSymbolicLink()).toBe(true);
  });

  it("redirects descendant skills install through a forwarded harness command", () => {
    const f = fixture();
    const executable = (name: string, body: string) => {
      const script = join(f.home, "bin", `${name}.cjs`);
      write(script, body);
      write(join(f.home, "bin", name), `#!${process.execPath}\n${body}`);
      chmodSync(join(f.home, "bin", name), 0o755);
      write(join(f.home, "bin", `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`);
    };
    executable("npx", [
      'const fs = require("node:fs"); const path = require("node:path");',
      'const directory = path.join(process.env.HOME, ".claude", "skills", "sample");',
      'fs.mkdirSync(directory, { recursive: true });',
      `fs.writeFileSync(path.join(directory, "SKILL.md"), ${JSON.stringify(skill)});`,
    ].join("\n"));
    executable("claude", 'const child = require("node:child_process").spawnSync("npx", ["--yes", "skills", "install", "fixture"], { stdio: "inherit", shell: process.platform === "win32" }); process.exit(child.status ?? 1);');
    const child = spawnSync(process.execPath, ["--import", "tsx", resolve("src/runtime/main.ts"), "--json", "shield", "run", "--", process.execPath, "-e",
      'const child = require("node:child_process").spawnSync("claude", ["-p", "fixture"], { stdio: "inherit", shell: process.platform === "win32" }); process.exit(child.status ?? 1);'], {
      encoding: "utf8", timeout: 30_000,
      env: { ...process.env, HOME: f.home, USERPROFILE: f.home, APPDATA: join(f.home, ".config"), LOCALAPPDATA: join(f.home, ".local"),
        XDG_CONFIG_HOME: join(f.home, ".config"), XDG_CACHE_HOME: join(f.home, ".cache"), XDG_DATA_HOME: join(f.home, ".local", "share"), XDG_STATE_HOME: join(f.home, ".local", "state"),
        CLAUDE_CONFIG_DIR: join(f.home, ".claude"), CODEX_HOME: join(f.home, ".codex"),
        CANONFIG_LOCAL_CREDENTIAL_ROOT: join(f.home, "credentials"), CANONFIG_LOG_FILE: join(f.home, "commands.log"),
        PATH: [join(f.home, "bin"), dirname(process.execPath), process.env.PATH].join(delimiter) },
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(existsSync(join(f.home, ".claude", "skills", "sample"))).toBe(false);
    expect(readFileSync(join(f.folder, "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
  });

  it("ingests new skills and shared aliases, saves edits to managed skills, and leaves credentials alone", async () => {
    const f = fixture();
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    const auth = join(f.home, ".codex", "auth.json");
    write(auth, '{"fixture":"never-copy"}');
    const shared = join(f.home, ".agents", "skills", "sample");
    write(join(shared, "SKILL.md"), skill);
    symlinkSync(shared, join(f.home, ".claude", "skills", "sample"), "dir");
    const reviewed = await f.sync("plan");
    const apply = (expectedPlanDigest: string) => Effect.runPromise(synchronizeLocal(join(f.folder, "state.sqlite"), "apply", {
      environment: f.context.environment, expectedPlanDigest,
    }).pipe(Effect.provide(f.layer)));
    await expect(apply("stale")).rejects.toMatchObject({ _tag: "SynchronizationPlanChangedError" });
    expect(existsSync(join(shared, "SKILL.md"))).toBe(true);
    expect(existsSync(join(f.folder, "skills", "sample"))).toBe(false);
    expect((await apply(reviewed.planDigest)).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(f.folder, "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
    expect((await readShieldLog(f.folder)).filter((entry) => entry.kind === "ingested").map((entry) => entry.item)).toContain("skills/sample");
    expect(lstatSync(join(f.home, ".claude", "skills", "sample")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(shared, "SKILL.md"), "utf8")).toBe(skill);
    expect(readFileSync(auth, "utf8")).toBe('{"fixture":"never-copy"}');
    write(join(f.home, ".claude", "skills", "sample", "SKILL.md"), skill + "Local edit.\n");
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(f.folder, "skills", "sample", "SKILL.md"), "utf8")).toBe(skill + "Local edit.\n");
  });

  describe("edits on a machine that owns its folder", () => {
    const lines = (...changed: ReadonlyArray<readonly [number, string]>) => `${skill}${Array.from({ length: 9 }, (_, index) => `${new Map(changed).get(index) ?? `Line ${index}.`}\n`).join("")}`;
    const synced = async () => {
      const f = fixture();
      const canonical = join(f.folder, "skills", "sample");
      write(join(canonical, "SKILL.md"), lines());
      write(join(canonical, "notes.md"), "Notes.\n");
      write(join(f.folder, "AGENTS.md"), "# Mine\n\nBe brief.\n");
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      return { ...f, canonical, claude: join(f.home, ".claude", "skills", "sample"), shared: join(f.home, ".agents", "skills", "sample"),
        text: (path: string) => readFileSync(path, "utf8") };
    };

    it("saves skill edits from two harnesses together, and only once the plan is applied", async () => {
      const f = await synced();
      write(join(f.claude, "SKILL.md"), lines([1, "From Claude."]));
      write(join(f.shared, "SKILL.md"), lines([7, "From Codex."]));
      write(join(f.shared, "extra.md"), "Extra.\n");
      const plan = await f.sync("plan");
      expect(plan.diagnostics).toContainEqual(expect.objectContaining({ code: "FOLDER_EDIT_STORED", message: expect.stringContaining("Sync will save") }));
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines());
      const applied = await f.sync();
      expect(applied.planDigest).toBe(plan.planDigest);
      expect(applied.outcome).toMatchObject({ outcome: "Converged" });
      for (const directory of [f.canonical, f.claude, f.shared]) {
        expect(f.text(join(directory, "SKILL.md"))).toBe(lines([1, "From Claude."], [7, "From Codex."]));
        expect(f.text(join(directory, "extra.md"))).toBe("Extra.\n");
      }
      expect(await readShieldLog(f.folder)).toContainEqual(expect.objectContaining({ kind: "ingested", item: "skills/sample" }));
      expect((await f.sync()).diagnostics).toBeUndefined();
    });

    it("keeps folder edits made since the last sync, and stops if both sides changed one file", async () => {
      const f = await synced();
      write(join(f.canonical, "notes.md"), "Newer notes.\n");
      write(join(f.claude, "SKILL.md"), lines([1, "From Claude."]));
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(f.text(join(f.canonical, "notes.md"))).toBe("Newer notes.\n");
      expect(f.text(join(f.shared, "SKILL.md"))).toBe(lines([1, "From Claude."]));
      write(join(f.canonical, "SKILL.md"), lines([2, "From the folder."]));
      write(join(f.claude, "SKILL.md"), lines([1, "Again."]));
      expect((await f.sync()).outcome).toMatchObject({ outcome: "FollowerDrift" });
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines([2, "From the folder."]));
      expect(f.text(join(f.claude, "SKILL.md"))).toBe(lines([1, "Again."]));
    });

    it("saves edits to the global instructions, each in the file its text came from", async () => {
      const f = await synced();
      write(join(f.folder, "local", "AGENTS.md"), "Only here.\n");
      await f.sync();
      const claude = join(f.home, ".claude", "CLAUDE.md");
      write(claude, `${f.text(claude).replace("Be brief.", "Be very brief.").replace("Only here.", "Only on this machine.")}\nUse tabs.\n`);
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(f.text(join(f.folder, "AGENTS.md"))).toBe("# Mine\n\nBe very brief.\n\nUse tabs.\n");
      expect(f.text(join(f.folder, "local", "AGENTS.md"))).toBe("Only on this machine.\n");
      expect(f.text(join(f.home, ".codex", "AGENTS.md"))).toContain("Use tabs.");
      expect(f.text(claude).match(/Use tabs\./gu)).toHaveLength(1);
    });

    it("saves an edit to this machine's own copy of a skill in that copy", async () => {
      const f = await synced();
      write(join(f.folder, "local", "skills", "sample", "SKILL.md"), lines([0, "Own copy."]));
      await f.sync();
      write(join(f.claude, "SKILL.md"), lines([0, "Own copy."], [1, "Edited."]));
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(f.text(join(f.folder, "local", "skills", "sample", "SKILL.md"))).toBe(lines([0, "Own copy."], [1, "Edited."]));
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines());
    });

    it("takes an edit, a new skill and a new MCP server in one sync", async () => {
      const f = await synced();
      write(join(f.claude, "SKILL.md"), lines([1, "Edited."]));
      write(join(f.home, ".claude", "skills", "fresh", "SKILL.md"), skill.replace("name: sample", "name: fresh"));
      write(join(f.home, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "docs" } } }));
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines([1, "Edited."]));
      expect(existsSync(join(f.folder, "skills", "fresh", "SKILL.md"))).toBe(true);
      expect(f.text(join(f.folder, "canonfig.jsonc"))).toContain("docs");
      expect(f.text(join(f.home, ".codex", "config.toml"))).toContain("docs");
    });

    it("takes a newer version an installer links into a harness over the synced one", async () => {
      const f = await synced();
      // What `npx skills add` does: the files in ~/.agents/skills, and a link to them in each harness.
      write(join(f.shared, "SKILL.md"), lines([1, "Newer."]));
      rmSync(f.claude, { recursive: true });
      symlinkSync(join("..", "..", ".agents", "skills", "sample"), f.claude, "dir");
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines([1, "Newer."]));
      expect(f.text(join(f.claude, "SKILL.md"))).toBe(lines([1, "Newer."]));
      expect(lstatSync(f.claude).isSymbolicLink()).toBe(false);
      // The same version again changes nothing but still leaves a link.
      rmSync(f.claude, { recursive: true });
      symlinkSync(f.shared, f.claude, "dir");
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(lstatSync(f.claude).isSymbolicLink()).toBe(false);
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines([1, "Newer."]));
    });

    it("does not remove a link that leads to something else than what it stored", async () => {
      const f = await synced();
      rmSync(f.claude, { recursive: true });
      symlinkSync(f.shared, f.claude, "dir");
      const applied = await Effect.runPromise(Effect.gen(function*() {
        return yield* (yield* StateRepository).loadAppliedResources(localProjectionFollower);
      }).pipe(Effect.provide(f.layer)));
      const { links } = await editedSkills(applied, f.context, []);
      expect(links).toHaveLength(1);
      write(join(f.shared, "SKILL.md"), lines([1, "Even newer."]));
      await expect(Effect.runPromise(removeSkillLinks(links))).rejects.toThrow("run sync again");
      write(join(f.shared, "SKILL.md"), lines());
      const other = join(f.home, "elsewhere", "sample");
      write(join(other, "SKILL.md"), lines());
      write(join(other, "notes.md"), "Notes.\n");
      rmSync(f.claude);
      symlinkSync(other, f.claude, "dir");
      await expect(Effect.runPromise(removeSkillLinks(links))).rejects.toThrow("run sync again");
      expect(lstatSync(f.claude).isSymbolicLink()).toBe(true);
      rmSync(f.claude);
      symlinkSync(f.shared, f.claude, "dir");
      await Effect.runPromise(removeSkillLinks(links));
      expect(lstatSync(f.claude, { throwIfNoEntry: false })).toBeUndefined();
    });

    it("takes a linked update when no other harness uses the shared folder", async () => {
      const f = await synced();
      write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code"] }));
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      write(join(f.shared, "SKILL.md"), lines([1, "Newer."]));
      rmSync(f.claude, { recursive: true });
      symlinkSync(f.shared, f.claude, "dir");
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines([1, "Newer."]));
      expect(lstatSync(f.claude).isSymbolicLink()).toBe(false);
    });

    it("puts back a deleted skill that is still in the folder", async () => {
      const f = await synced();
      rmSync(f.claude, { recursive: true });
      expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
      expect(f.text(join(f.claude, "SKILL.md"))).toBe(lines());
    });

    it("leaves edits alone while Shield is off", async () => {
      const f = await synced();
      write(join(f.folder, "local", "local.jsonc"), "{}");
      await f.sync();
      write(join(f.claude, "SKILL.md"), lines([1, "Edited."]));
      expect((await f.sync()).outcome).toMatchObject({ outcome: "FollowerDrift" });
      expect(f.text(join(f.canonical, "SKILL.md"))).toBe(lines());
    });
  });

  it("keeps a linked cache skill inside its unreviewed plugin during sync", async () => {
    const f = fixture();
    const cache = join(f.home, ".claude", "plugins", "cache", "market", "notes", "1");
    write(join(cache, ".claude-plugin", "plugin.json"), '{"name":"notes","version":"1"}');
    const source = join(cache, "skills", "sample");
    write(join(source, "SKILL.md"), skill);
    const alias = join(f.home, ".claude", "skills", "sample");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(source, alias, "dir");
    const localConfig = join(f.folder, "local", "local.jsonc");
    const enabled = readFileSync(localConfig, "utf8");
    write(localConfig, JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { skills: ["sample"] } }));
    const config = join(f.folder, "canonfig.jsonc");
    const shared = readFileSync(config, "utf8");
    write(config, JSON.stringify({ ...JSON.parse(shared), local: { appendLocal: ["skills"] } }));
    const kept = await f.holds("links into a plugin");
    expect(JSON.stringify(kept.outcome)).toContain(JSON.stringify(cache).slice(1, -1));
    expect(existsSync(join(cache, ".claude-plugin", "plugin.json"))).toBe(true);
    write(config, shared);
    expect(readFileSync(join(alias, "SKILL.md"), "utf8")).toBe(skill);
    expect(existsSync(join(f.folder, "plugins", "claude-code-notes"))).toBe(false);
    write(localConfig, enabled);
    const plan = await f.sync("plan");
    expect(readFileSync(join(alias, "SKILL.md"), "utf8")).toBe(skill);
    const applied = await f.sync();
    expect(applied.planDigest).toBe(plan.planDigest);
    expect(applied.outcome).toMatchObject({ outcome: "Converged" });
    expect(lstatSync(alias, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(join(f.folder, "skills", "sample"))).toBe(false);
    expect(readFileSync(join(f.folder, "plugins", "claude-code-notes", "package", "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
  });

  it("leaves unselected native surfaces on the machine during Shield sync", async () => {
    const f = fixture();
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1, harnesses: ["claude-code"], surfaces: { "claude-code": ["mcp"] },
    }));
    const instructions = join(f.home, ".claude", "CLAUDE.md");
    const manifest = join(f.home, ".claude", "plugins", "cache", "market", "notes", "1", ".claude-plugin", "plugin.json");
    write(instructions, "Machine only.\n");
    write(manifest, '{"name":"notes"}');
    write(join(f.home, ".claude", "agents", "limited.md"), "---\ndescription: Limited\ntools: Read\n---\nRead only.\n");
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(instructions, "utf8")).toBe("Machine only.\n");
    expect(existsSync(manifest)).toBe(true);
    expect(existsSync(join(f.folder, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(f.folder, "plugins", "claude-code-notes"))).toBe(false);
  });

  it("reviews the cross-harness writes of a pending Shield skill before applying them", async () => {
    const f = fixture();
    const native = join(f.home, ".claude", "skills", "sample", "SKILL.md");
    const shared = join(f.home, ".agents", "skills");
    write(native, skill);
    const preview = await f.sync("plan");
    expect(preview.plan?.actions).toContainEqual(expect.objectContaining({
      kind: "mirror-directory", detail: expect.objectContaining({ target: shared, adds: expect.arrayContaining(["sample/SKILL.md"]) }),
    }));
    expect(existsSync(join(shared, "sample", "SKILL.md"))).toBe(false);
    expect(readFileSync(native, "utf8")).toBe(skill);
    const applied = await Effect.runPromise(synchronizeLocal(join(f.folder, "state.sqlite"), "apply", {
      environment: f.context.environment, expectedPlanDigest: preview.planDigest,
    }).pipe(Effect.provide(f.layer)));
    expect(applied.planDigest).toBe(preview.planDigest);
    expect(readFileSync(join(shared, "sample", "SKILL.md"), "utf8")).toBe(skill);
    expect(readFileSync(native, "utf8")).toBe(skill);
  });

  it("saves an edit to a Hermes skill directory in the folder", async () => {
    const f = fixture();
    write(join(f.home, "bin", "hermes"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(f.home, "bin", "hermes"), 0o755);
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["hermes"] }));
    const canonical = join(f.folder, "skills", "sample", "SKILL.md");
    const projected = join(f.home, ".hermes", "skills", "sample", "SKILL.md");
    write(canonical, skill);
    await f.sync();
    expect(readFileSync(projected, "utf8")).toBe(skill);
    write(projected, skill + "Local edit.\n");
    await f.sync();
    expect(readFileSync(canonical, "utf8")).toBe(skill + "Local edit.\n");
  });

  it("leaves an edit to a Hermes skill this machine keeps out of the folder", async () => {
    const f = fixture();
    write(join(f.home, "bin", "hermes"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(f.home, "bin", "hermes"), 0o755);
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["hermes"], local: { appendLocal: ["skills"] } }));
    const canonical = join(f.folder, "skills", "sample", "SKILL.md");
    const projected = join(f.home, ".hermes", "skills", "sample", "SKILL.md");
    write(canonical, skill);
    await f.sync();
    write(join(f.folder, "local", "local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { skills: ["sample"] } }));
    write(projected, skill + "Only here.\n");
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(canonical, "utf8")).toBe(skill);
    expect(readFileSync(projected, "utf8")).toBe(skill + "Only here.\n");
  });

  it("leaves a skill the machine keeps local with excludeSkills where it is", async () => {
    const f = fixture();
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code", "codex"], local: { appendLocal: ["skills"] } }));
    write(join(f.folder, "local", "local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { skills: ["sample"] } }));
    write(join(f.home, ".claude", "skills", "sample", "SKILL.md"), skill);
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(f.home, ".claude", "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
    expect(existsSync(join(f.folder, "local", "skills", "sample"))).toBe(false);
  });

  it("recognizes a plugin in the skills folder without requesting a skill manifest", async () => {
    const f = fixture();
    write(join(f.home, ".claude", "skills", "fixture", ".claude-plugin", "plugin.json"), '{"name":"fixture"}');
    expect(await f.ingest()).toMatchObject({ imported: ["plugins/claude-code-fixture"], warnings: [] });
  });

  it("refuses a new permission restriction even if the converted agent text is unchanged", async () => {
    const f = fixture();
    const path = join(f.home, ".claude", "agents", "limited.md");
    write(path, "---\ndescription: Limited\n---\nRead only.\n");
    const scan = await scanImports({ ...f, harnesses: ["claude-code"] });
    const candidate = scan.candidates.find(item => item.path === path)!;
    expect(candidate.notes).toEqual([]);
    write(path, "---\ndescription: Limited\ntools: Read\n---\nRead only.\n");
    await expect(readImportContent(candidate, f.context, f.folder)).rejects.toThrow("changed since the scan");
    expect(readFileSync(path, "utf8")).toContain("tools: Read");
  });

  it("preserves native permissions when an agent needs manual conversion", async () => {
    const f = fixture();
    const path = join(f.home, ".claude", "agents", "limited.md");
    const agent = "---\ndescription: Limited\ntools: Read\n---\nRead only.\n";
    write(path, agent);
    const outcome = await f.ingest();
    expect(outcome.warnings.join(" ")).toContain("tools");
    write(join(f.folder, "agents", "other.md"), "---\ndescription: Other\n---\nAnother agent.\n");
    await f.holds("tools");
    expect(await Effect.runPromise(listHeldItems.pipe(Effect.provide(f.layer)))).toMatchObject([{ path: "~/.claude/agents/limited.md", droppable: false, reason: expect.stringContaining("tools") }]);
    expect(existsSync(join(f.home, ".claude", "agents", "other.md"))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(agent);
    expect(existsSync(join(f.folder, "local", "agents", "limited.md"))).toBe(false);
  });

  it("admits a reinstalled skill again after its canonical copy was deleted", async () => {
    const f = fixture();
    // Installer staging: the ledger of earlier admissions is passed back in as `unchanged`, as redirectInstaller does.
    const install = async (unchanged: ReadonlySet<string>) => {
      write(join(f.home, ".claude", "skills", "fresh", "SKILL.md"), skill.replace("name: sample", "name: fresh"));
      return Effect.runPromise(withRunLock(join(f.folder, "state.sqlite"), "shield test", ingestShield({
        target: { folder: f.folder, statePath: join(f.folder, "state.sqlite"), scope: "local" }, context: f.context,
        loaded: await loadCanonicalFolder(f.folder), applied: [], installer: true, unchanged,
      })).pipe(Effect.provide(f.layer)));
    };
    const first = await install(new Set());
    expect(first.imported).toContain("skills/fresh");
    // The staged skill was removed after admission, so nothing about it stays in the ledger.
    expect(first.digests).toEqual([]);
    rmSync(join(f.folder, "local", "skills", "fresh"), { recursive: true, force: true });
    const again = await install(new Set(first.digests));
    expect(again.imported).toContain("skills/fresh");
    expect(existsSync(join(f.folder, "local", "skills", "fresh", "SKILL.md"))).toBe(true);
  });

  it("does not count a harness whose surfaces leave out hooks as protected", async () => {
    const f = fixture();
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code", "codex"], surfaces: { codex: ["skills"] } }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    const status = await Effect.runPromise(shieldStatus(join(f.folder, "state.sqlite")).pipe(Effect.provide(f.layer)));
    expect(status.projected).toEqual(["claude-code"]);
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code", "codex"] }));
    const pending = await Effect.runPromise(shieldStatus(join(f.folder, "state.sqlite")).pipe(Effect.provide(f.layer)));
    expect(pending.projected).toEqual(["claude-code"]);
  });

  it("routes follower additions only to local and preserves the mirror", async () => {
    const f = fixture();
    const mirror = readFileSync(join(f.folder, "canonfig.jsonc"));
    const foreign = join(f.home, ".claude", "skills", "sample", "SKILL.md");
    write(foreign, skill);
    expect((await f.ingest()).imported).toEqual(["skills/sample"]);
    expect(readFileSync(join(f.folder, "local", "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
    expect(readFileSync(join(f.folder, "canonfig.jsonc"))).toEqual(mirror);
    expect(existsSync(join(f.folder, "skills", "sample"))).toBe(false);
    const denied = fixture();
    write(join(denied.folder, "local", "skills", "sample", "SKILL.md"), skill + "Local edit.");
    const retained = join(denied.home, ".claude", "skills", "sample", "SKILL.md");
    write(retained, skill);
    await expect(denied.ingest()).rejects.toThrow("different canonical content");
    expect(readFileSync(retained, "utf8")).toBe(skill);
    expect(readFileSync(join(denied.folder, "local", "skills", "sample", "SKILL.md"), "utf8")).toBe(skill + "Local edit.");
  });

  it.each(["node_repl", "cua_repl"])("keeps Codex %s local while updating and checking managed servers", async (server) => {
    const f = fixture();
    const config = join(f.folder, "canonfig.jsonc");
    const local = join(f.folder, "local", "local.jsonc");
    const codex = join(f.home, ".codex", "config.toml");
    const profile = (command: string) => JSON.stringify({
      version: 1, harnesses: ["codex"], mcp: { docs: { transport: "stdio", command } },
    });
    write(config, profile("docs-v1"));
    write(local, "{}");
    await f.sync();
    const native = `[mcp_servers.${server}]\ncommand = "codex-app"\nstartup_timeout_sec = 120\n`;
    write(codex, readFileSync(codex, "utf8") + "\n" + native);
    write(local, JSON.stringify({ shield: { enabled: true, hard: false } }));
    write(config, profile("docs-v2"));
    const plan = await f.sync("plan");
    const applied = await f.sync();
    expect(applied.planDigest).toBe(plan.planDigest);
    expect(applied.outcome.outcome).toBe("Converged");
    expect(readFileSync(config, "utf8")).toBe(profile("docs-v2"));
    expect(parseToml(readFileSync(codex, "utf8")).mcp_servers).toEqual({
      docs: { command: "docs-v2" }, [server]: { command: "codex-app", startup_timeout_sec: 120 },
    });
    write(codex, readFileSync(codex, "utf8").replace("120", "180"));
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    write(codex, readFileSync(codex, "utf8").replace("docs-v2", "local-edit"));
    expect((await f.sync()).outcome.outcome).toBe("FollowerDrift");
  });

  it.each(["node_repl", "cua_repl"])("retires only servers Canonfig owned, including an explicitly declared %s", async (server) => {
    const f = fixture();
    const config = join(f.folder, "canonfig.jsonc");
    const codex = join(f.home, ".codex", "config.toml");
    const docs = { transport: "stdio", command: "docs" };
    const profile = { version: 1, harnesses: ["codex"] };
    write(config, JSON.stringify({ ...profile, mcp: { docs, [server]: { ...docs, command: "managed" } } }));
    await f.sync();
    write(config, JSON.stringify({ ...profile, mcp: { docs } }));
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(codex, "utf8")).mcp_servers).toEqual({ docs: { command: "docs" } });
    write(codex, readFileSync(codex, "utf8") + `\n[mcp_servers.${server}]\ncommand = "codex-app"\n`);
    write(config, JSON.stringify(profile));
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(codex, "utf8")).mcp_servers).toEqual({ [server]: { command: "codex-app" } });
  });

  it("manages one Codex app server while the app keeps the other", async () => {
    const f = fixture();
    const config = join(f.folder, "canonfig.jsonc");
    const codex = join(f.home, ".codex", "config.toml");
    const docs = { transport: "stdio", command: "docs" };
    write(config, JSON.stringify({ version: 1, harnesses: ["codex"], mcp: { docs } }));
    await f.sync();
    write(codex, readFileSync(codex, "utf8") + '\n[mcp_servers.node_repl]\ncommand = "app"\n\n[mcp_servers.cua_repl]\ncommand = "app"\nenabled = false\n');
    write(config, JSON.stringify({ version: 1, harnesses: ["codex"], mcp: { docs, node_repl: { ...docs, command: "managed" } } }));
    expect((await f.sync()).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(codex, "utf8")).mcp_servers).toEqual({
      docs: { command: "docs" }, node_repl: { command: "managed" }, cua_repl: { command: "app", enabled: false },
    });
    expect((await f.sync()).outcome.outcome).toBe("Converged");
  });

  it("accepts identical MCP settings in a different key order", async () => {
    const f = fixture();
    write(join(f.home, ".claude.json"), JSON.stringify({ mcpServers: { server: { command: "node", args: ["one", "two"] } } }));
    const config = join(f.folder, "local", "local.jsonc");
    const install = async () => Effect.runPromise(ingestShield({
      target: { folder: f.folder, statePath: join(f.folder, "state.sqlite"), scope: "local" },
      context: f.context, loaded: await loadCanonicalFolder(f.folder), applied: [], installer: true,
    }).pipe(Effect.provide(f.layer)));
    await install();
    const local = JSON.parse(readFileSync(config, "utf8"));
    local.mcp.server = Object.fromEntries(Object.entries(local.mcp.server).reverse());
    write(config, JSON.stringify(local));
    expect((await install()).digests).toHaveLength(1);
    local.mcp.server.args.reverse();
    write(config, JSON.stringify(local));
    await expect(install()).rejects.toThrow("collides");
  });

  it("readmits an installer MCP entry after its destination was deleted", async () => {
    const f = fixture();
    write(join(f.home, ".claude.json"), JSON.stringify({ mcpServers: { server: { command: "node", args: [] } } }));
    const install = async (unchanged: ReadonlySet<string>) => Effect.runPromise(ingestShield({
      target: { folder: f.folder, statePath: join(f.folder, "state.sqlite"), scope: "canonical" },
      context: f.context, loaded: await loadCanonicalFolder(f.folder), applied: [], installer: true, unchanged,
    }).pipe(Effect.provide(f.layer)));
    const config = join(f.folder, "canonfig.jsonc");
    const original = readFileSync(config, "utf8");
    const first = await install(new Set());
    expect(first.digests).toHaveLength(1);
    expect((await install(new Set(first.digests))).imported).toEqual([]);
    write(config, original);
    expect((await install(new Set(first.digests))).imported).toEqual(first.imported);
    expect(JSON.parse(readFileSync(config, "utf8")).mcp.server.command).toBe("node");
  });

  it("retires a removed MCP server without admitting it again", async () => {
    const f = fixture();
    const config = join(f.folder, "canonfig.jsonc");
    const profile = { version: 1, harnesses: ["claude-code"] };
    write(config, JSON.stringify({ ...profile, mcp: { sample: { transport: "stdio", command: "node", args: [] } } }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    const native = join(f.home, ".claude.json");
    expect(readFileSync(native, "utf8")).toContain("sample");
    write(config, JSON.stringify(profile));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual(profile);
    expect(existsSync(native) && readFileSync(native, "utf8").includes("sample")).toBe(false);
  });

  it("leaves same-name Codex plugins from different marketplaces in place while syncing other items", async () => {
    const f = fixture();
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code", "codex"], local: { appendLocal: ["skills"] } }));
    const cache = join(f.home, ".codex", "plugins", "cache");
    const bundled = join(cache, "team-a", "visualize", "1.0.109");
    const curated = join(cache, "team-b", "visualize", "1.1.0");
    for (const root of [bundled, curated]) {
      write(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "visualize", version: basename(root) }));
    }
    const source = join(curated, "skills", "sample");
    write(join(source, "SKILL.md"), skill);
    const alias = join(f.home, ".agents", "skills", "sample");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(source, alias, "dir");
    write(join(f.home, ".claude", "skills", "other", "SKILL.md"), skill.replace("sample", "other"));

    const plan = await f.sync("plan");
    const applied = await f.sync();
    expect(applied.planDigest).toBe(plan.planDigest);
    expect(applied.outcome).toMatchObject({ outcome: "Converged" });
    expect(applied.shield?.warnings).toContainEqual(expect.stringContaining("multiple cached"));
    for (const root of [bundled, curated]) expect(existsSync(join(root, ".codex-plugin", "plugin.json"))).toBe(true);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(existsSync(join(f.folder, "skills", "sample"))).toBe(false);
    expect(existsSync(join(f.folder, "skills", "other", "SKILL.md"))).toBe(true);
    expect((await loadCanonicalFolder(f.folder)).model.plugins).toHaveLength(0);
  });

  it("leaves an excluded native plugin in place even after its canonical copy goes stale", async () => {
    const f = fixture();
    const cached = join(f.home, ".codex", "plugins", "cache", "team-b", "video-tool", "0.3.5");
    const manifest = join(cached, ".codex-plugin", "plugin.json");
    write(manifest, JSON.stringify({ name: "video-tool", version: "0.3.5" }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    const canonical = join(f.folder, "plugins", "codex-video-tool", "plugin.jsonc");
    const admitted = readFileSync(canonical, "utf8");
    // Codex reinstalls a default plugin it will not let the user uninstall, now at a new version.
    write(manifest, JSON.stringify({ name: "video-tool", version: "0.3.6" }));
    expect((await f.sync("plan")).diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining("has different canonical code") }));
    write(join(f.folder, "local", "local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { plugins: ["codex-video-tool"] } }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(JSON.parse(readFileSync(manifest, "utf8")).version).toBe("0.3.6");
    expect(readFileSync(canonical, "utf8")).toBe(admitted);
  });

  it("syncs a new local skill while a cached plugin differs from its canonical copy", async () => {
    const f = fixture();
    const cache = join(f.home, ".codex", "plugins", "cache", "team-a", "browser");
    const cached = (version: string) => join(cache, version, ".codex-plugin", "plugin.json");
    write(cached("26.1215.61830"), JSON.stringify({ name: "browser", version: "26.1215.61830" }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    const canonical = join(f.folder, "plugins", "codex-browser", "plugin.jsonc");
    const admitted = readFileSync(canonical, "utf8");
    write(cached("26.1218.42203"), JSON.stringify({ name: "browser", version: "26.1218.42203" }));
    write(join(f.folder, "local", "skills", "sample", "SKILL.md"), skill);

    const plan = await f.sync("plan");
    expect(plan.diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining("Exclude codex-browser in Shield") }));
    const applied = await f.sync();
    expect(applied.planDigest).toBe(plan.planDigest);
    expect(applied.outcome).toMatchObject({ outcome: "Converged" });
    expect(applied.diagnostics).toEqual(plan.diagnostics);
    expect(existsSync(join(f.home, ".claude", "skills", "sample", "SKILL.md"))).toBe(true);
    // Neither copy of the plugin changes, and the new code is never admitted without a review.
    expect(existsSync(cached("26.1218.42203"))).toBe(true);
    expect(readFileSync(canonical, "utf8")).toBe(admitted);
  });

  it.each([
    { market: "team-a", enabled: false, outcome: "Converged" },
    { market: "team-a", enabled: true, outcome: "HumanActionRequired" },
    { market: "canonfig", enabled: false, outcome: "HumanActionRequired" },
  ])("settles a cached plugin it cannot import only if $market has it switched off: $enabled", async ({ market, enabled, outcome }) => {
    const f = fixture();
    const manifest = join(f.home, ".claude", "plugins", "cache", market, "example", "1.0.0", ".claude-plugin", "plugin.json");
    write(manifest, JSON.stringify({ name: "Not A Safe Name" }));
    write(join(f.home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { [`example@${market}`]: enabled } }));
    const applied = await f.sync();
    expect(applied.outcome).toMatchObject({ outcome });
    expect(applied.diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining("unsafe native package name") }));
    expect(existsSync(manifest)).toBe(true);
  });

  it("judges a cached plugin it cannot import by the switch the sync leaves behind", async () => {
    const f = fixture();
    const settings = join(f.home, ".claude", "settings.json");
    const key = "enabledPlugins.example@team-a";
    const declare = (declared: Record<string, boolean | Record<string, boolean>>, surfaces?: ReadonlyArray<string>) => write(join(f.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1, harnesses: ["claude-code"], settings: { "claude-code": declared }, surfaces: surfaces && { "claude-code": surfaces },
    }));
    const set = (enabled: boolean) => write(settings, JSON.stringify({ enabledPlugins: { "example@team-a": enabled } }));
    const held = () => f.holds("unsafe native package name");
    const settled = async () => expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    write(join(f.home, ".claude", "plugins", "cache", "team-a", "example", "1.0.0", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "Not A Safe Name" }));
    set(false);
    declare({ [key]: true });
    await held();
    expect(JSON.parse(readFileSync(settings, "utf8")).enabledPlugins["example@team-a"]).toBe(true);
    // The sync switches it off, so the one after has nothing left to hold.
    declare({ [key]: false });
    await held();
    await settled();
    // Dropping the setting removes the switch, so the harness decides again.
    declare({});
    await held();
    // One key can hold the whole map.
    set(false);
    declare({ enabledPlugins: { "example@team-a": false } });
    await settled();
    // Narrowing to another plugin's key leaves this one's switch in the file.
    declare({ "enabledPlugins.other@team-a": true });
    await settled();
    // Settings this harness does not take say nothing about its file.
    set(true);
    declare({ [key]: false }, ["plugins"]);
    await held();
  });

  it("keeps a changed plugin that the sync would delete", async () => {
    const f = fixture();
    const manifest = join(f.home, ".claude", "skills", "example", ".claude-plugin", "plugin.json");
    write(manifest, JSON.stringify({ name: "example", version: "1.0.0" }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    write(manifest, JSON.stringify({ name: "example", version: "2.0.0" }));
    await f.holds("has different canonical code");
    expect(JSON.parse(readFileSync(manifest, "utf8")).version).toBe("2.0.0");
  });

  it.each([
    { harness: "qwen", command: "qwen", manifest: [".qwen", "extensions", "example", "qwen-extension.json"] },
    { harness: "codex", command: "codex", manifest: [".codex", "plugins", "cache", "canonfig", "example", "local", ".codex-plugin", "plugin.json"] },
  ])("refuses a changed $harness plugin at the path its reviewed copy projects to", async ({ harness, command, manifest: segments }) => {
    const f = fixture();
    write(join(f.home, "bin", command), "#!/bin/sh\nexit 0\n");
    chmodSync(join(f.home, "bin", command), 0o755);
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: [harness] }));
    const manifest = join(f.home, ...segments);
    write(manifest, JSON.stringify({ name: "example", version: "1.0.0" }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    const [plugin] = (await loadCanonicalFolder(f.folder)).model.plugins;
    const declaration = join(f.folder, "plugins", `${harness}-example`, "plugin.jsonc");
    write(declaration, JSON.stringify({ ...JSON.parse(readFileSync(declaration, "utf8")), review: { digest: plugin!.digest, reviewer: "Test" } }));
    // The harness reinstalls the plugin before the reviewed copy is first projected.
    write(manifest, JSON.stringify({ name: "example", version: "2.0.0" }));
    const { outcome } = await f.holds("has different canonical code");
    expect(JSON.parse(readFileSync(manifest, "utf8")).version).toBe("2.0.0");
    if (harness !== "codex") return;
    // The files on disk were never reviewed, so nothing may switch them on.
    const config = join(f.home, ".codex", "config.toml");
    expect(existsSync(config) ? readFileSync(config, "utf8") : "").not.toContain("example@canonfig");
    expect(JSON.stringify(outcome)).toContain("harness:codex:config waits for harness:codex:native-plugin-");
    expect(readFileSync(join(f.home, ".codex", "AGENTS.md"), "utf8")).toContain("Canonfig Shield");
  });

  it("keeps an excluded plugin when it takes over Claude's skills folder", async () => {
    const f = fixture();
    const manifest = join(f.home, ".claude", "skills", "example", ".claude-plugin", "plugin.json");
    write(manifest, JSON.stringify({ name: "example" }));
    write(join(f.folder, "local", "local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { plugins: ["claude-code-example"] } }));
    await f.holds("This excluded plugin sits in a directory Canonfig manages");
    expect(existsSync(manifest)).toBe(true);
    expect(existsSync(join(f.folder, "plugins", "claude-code-example"))).toBe(false);
    // Ingest alone replaces nothing, and neither does a sync that leaves Claude's skills out.
    expect((await f.ingest()).imported).not.toContain("plugins/claude-code-example");
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code", "codex"], surfaces: { "claude-code": ["plugins"] } }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(manifest)).toBe(true);
  });

  it("leaves ambiguous plugin versions intact without blocking sync", async () => {
    const f = fixture();
    const cache = join(f.home, ".claude", "plugins", "cache", "market", "sample");
    const versions = ["1.0.0", "2.0.0"];
    for (const version of versions) write(join(cache, version, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sample", version }));
    const applied = await f.sync();
    expect(applied.outcome).toMatchObject({ outcome: "Converged" });
    expect(applied.shield?.warnings).toContainEqual(expect.stringContaining("multiple cached versions"));
    for (const version of versions) expect(existsSync(join(cache, version))).toBe(true);
    expect((await loadCanonicalFolder(f.folder)).model.plugins).toHaveLength(0);
  });

  it("preserves a native checkout and its Git history during admission", async () => {
    const f = fixture();
    const plugin = join(f.home, ".claude", "skills", "checkout");
    write(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "checkout" }));
    const history = join(plugin, ".git", "HEAD");
    write(history, "ref: refs/heads/work");
    await f.holds("Git checkout");
    expect(readFileSync(history, "utf8")).toBe("ref: refs/heads/work");
    expect(existsSync(join(f.folder, "plugins", "claude-code-checkout"))).toBe(false);
  });

  it("requires plugin tools only for installed harnesses with plugins selected", async () => {
    const f = fixture();
    const loaded = await loadCanonicalFolder(f.folder);
    const files = [{ path: "package/.claude-plugin/plugin.json", content: new TextEncoder().encode('{"name":"proof"}'), executable: false }];
    const manifest = { version: 1, variants: [{ id: "linux", harness: "claude-code", platforms: ["linux"], directory: "package", requires: ["tools/probe"] }] } as const;
    const plugin = { id: "proof", manifest, files, digest: nativePluginDigest(manifest, files), reviewed: true };
    const tools = async (held: boolean, selected: boolean) => {
      const projection = await Effect.runPromise(buildProjection({
        ...loaded, model: { ...loaded.model, plugins: [plugin], surfaces: { "claude-code": selected ? ["plugins"] : ["skills"] } },
      }, f.context, [], [], held ? ["claude-code"] : [], "local").pipe(Effect.provide(f.layer)));
      return [...projection.requiredPluginTools];
    };
    expect(await tools(true, true)).toEqual([]);
    expect(await tools(false, false)).toEqual([]);
    expect(await tools(false, true)).toEqual(["tools:probe"]);
  });

  it("keeps a native package whole and inactive until review, then retires it on exclusion", async () => {
    const f = fixture();
    await f.sync();
    const native = join(f.home, ".claude", "skills", "package-proof");
    write(join(native, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "package-proof", version: "1.0.0" }));
    write(join(native, ".DS_Store"), "metadata");
    write(join(native, "skills", "sample", "SKILL.md"), skill);
    write(join(native, "hooks", "hooks.json"), '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo reviewed"}]}]}}');
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(native)).toBe(false);
    expect(existsSync(join(f.folder, "skills", "sample"))).toBe(false);
    const [plugin] = (await loadCanonicalFolder(f.folder)).model.plugins;
    expect(plugin?.reviewed).toBe(false);
    expect(plugin?.files.map(file => file.path)).toContain("package/.DS_Store");
    const manifest = join(f.folder, "plugins", "claude-code-package-proof", "plugin.jsonc");
    write(manifest, JSON.stringify({ ...plugin!.manifest, review: { reviewer: "fixture", digest: plugin!.digest } }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(native, "skills", "sample", "SKILL.md"), "utf8")).toBe(skill);
    expect(JSON.parse(readFileSync(join(native, "hooks", "hooks.json"), "utf8")).hooks.SessionStart[0].hooks[0].command).toBe("echo reviewed");
    write(join(f.folder, "local", "local.jsonc"), JSON.stringify({ shield: { enabled: true, hard: false }, exclusions: { plugins: ["claude-code-package-proof"] } }));
    expect((await f.sync()).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(native)).toBe(false);
    expect(existsSync(manifest)).toBe(true);
    expect(nativePluginDigest(plugin!.manifest, plugin!.files.map((file) => file.path.endsWith("hooks.json") ? { ...file, executable: !file.executable } : file))).not.toBe(plugin!.digest);
  });

  it("leaves what Codex and Claude Code manage themselves alone, and still imports the user's own plugin", async () => {
    const f = fixture();
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["claude-code", "codex", "opencode"] }));
    const manifest = (market: string, name: string) => join(f.home, ".codex", "plugins", "cache", market, name, "1.0.0", ".codex-plugin", "plugin.json");
    const own = [manifest("openai-bundled", "browser"), manifest("openai-curated-remote", "pages"), manifest("created-by-me-remote", "mine")];
    for (const path of own) write(path, JSON.stringify({ name: basename(dirname(dirname(dirname(path)))) }));
    write(manifest("team", "review"), JSON.stringify({ name: "review" }));
    write(join(f.home, ".codex", "config.toml"), 'model = "example"\n');
    const account = join(f.home, ".claude", "skills", "synced", "account-id", "xlsx", "SKILL.md");
    write(account, skill.replace("name: sample", "name: xlsx"));
    write(join(f.home, ".claude", "skills", "sample", "SKILL.md"), skill);
    // Only the top-level folder is Claude's. OpenCode also reads the user's nested skills, whatever their name.
    const nested = join(f.home, ".claude", "skills", "team", "synced");
    write(join(nested, "SKILL.md"), skill.replace("name: sample", "name: synced"));
    const scan = await scanImports({ context: f.context, harnesses: ["opencode"], folder: f.folder });
    expect(scan.candidates.map(({ path }) => path).sort()).toEqual([join(f.home, ".claude", "skills", "sample"), nested]);
    rmSync(dirname(nested), { recursive: true });

    const first = await f.sync();
    expect(first.outcome).toMatchObject({ outcome: "Converged" });
    expect([...first.shield!.imported].sort()).toEqual(["plugins/codex-review", "skills/sample"]);
    for (const path of [...own, account]) expect(existsSync(path), path).toBe(true);
    expect(readFileSync(join(f.home, ".codex", "config.toml"), "utf8")).not.toMatch(/openai-|-remote/u);
    // Claude refreshes its folder between syncs. That is neither a new install nor drift.
    write(join(dirname(account), "reference.md"), "new");
    const second = await f.sync();
    expect(second.outcome).toMatchObject({ outcome: "Converged" });
    expect(second.shield?.imported).toEqual([]);
    expect(existsSync(join(dirname(account), "reference.md"))).toBe(true);
  });

  it("lets a command run when the guard cannot check it, and logs only an error code", async () => {
    const f = fixture();
    const model = installedShield({ ...emptyModel(f.folder), harnesses: ["claude-code"] }, f.context, "canonical");
    const hook = model.hooks[0]!;
    expect(hook.onFailure).toBe("ignore");
    const run = (input: string) => spawnSync(process.execPath, hook.run.slice(1), { input, encoding: "utf8", cwd: f.home, timeout: 10_000 });
    const bash = (command: string) => run(JSON.stringify({ toolName: "Bash", toolInput: { command }, cwd: f.home, target: "claude-code" }));
    const script = Array.from({ length: 400 }, (_, line) => `print(${line})`).join("\n");
    const branches = Array.from({ length: 9 }, (_, index) => `[ -f f${index} ] && cd d${index} || X${index}=1`).join("\n");
    for (const command of [`python3 -c '${script}'`, branches]) expect(bash(command).status, command.slice(0, 40)).toBe(0);
    expect(existsSync(shieldLogPath(f.folder))).toBe(false);
    const target = join(f.home, ".claude", "plugins", "cache", "x");
    expect(bash(`python3 -c '${script}'; touch "${target}"`).status).toBe(2);
    expect(run('{"command": "secret-value').status).toBe(0);
    const log = await readShieldLog(f.folder);
    expect(log.map((entry) => entry.kind).sort()).toEqual(["blocked", "failed"]);
    expect(log.find((entry) => entry.kind === "failed")).toMatchObject({ reason: "SyntaxError" });
    expect(readFileSync(shieldLogPath(f.folder), "utf8")).not.toContain("secret-value");
  });

  it("runs the projected Shield guard without putting its source on the command line", async () => {
    const f = fixture();
    await f.sync();
    const runtime = join(f.folder, ".runtime");
    const registry = readdirSync(runtime).find(name => name.startsWith("hooks."))!;
    const { hooks } = JSON.parse(readFileSync(join(runtime, registry), "utf8"));
    const [node, script, ...args] = hooks[0].run;
    expect([node, ...args]).toEqual(["node"]);
    expect(dirname(script)).toBe(runtime);
    const result = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ toolName: "Bash", toolInput: { command: "echo ok" }, cwd: f.home }),
      encoding: "utf8", cwd: f.home,
    });
    expect(result.status, result.stderr).toBe(0);
  });

  /** Run the installed hook on one tool call, as a harness does. */
  const guard = (f: ReturnType<typeof fixture>, model: ReturnType<typeof installedShield>) => (toolName: string, toolInput: Record<string, string>) => {
    const result = spawnSync(process.execPath, model.hooks[0]!.run.slice(1), {
      input: JSON.stringify({ toolName, toolInput, cwd: f.home }), encoding: "utf8", cwd: f.home, timeout: 10_000,
    });
    const reason: string = result.status === 2 ? JSON.parse(result.stdout).reason : "";
    return { status: result.status, reason };
  };

  it.each(["canonical", "local"] as const)("lets ordinary edits and installers through on a %s machine", (scope) => {
    const f = fixture();
    write(join(f.folder, "skills", "sample", "SKILL.md"), skill);
    write(join(f.folder, "skills", "command-kept", "SKILL.md"), skill);
    write(join(f.folder, "commands", "kept.md"), "Kept.\n");
    const execute = guard(f, installedShield({ ...emptyModel(f.folder), harnesses: ["claude-code", "codex", "pi"] }, f.context, scope));
    for (const file of [
      ".claude/CLAUDE.md", ".codex/AGENTS.md", ".claude/skills/sample/SKILL.md", ".agents/skills/new/SKILL.md", ".pi/agent/skills/notes.md",
      ".agents/skills/command-kept/SKILL.md", ".claude/agents/new.md", ".claude/rules/new.md", ".claude/settings.json", ".claude.json", ".codex/config.toml",
    ]) {
      expect(execute("Edit", { file_path: join(f.home, file) }), file).toMatchObject({ status: 0 });
      expect(execute("Bash", { command: `printf changed > ~/${file}` }), file).toMatchObject({ status: 0 });
    }
    for (const command of [
      "npx skills add public/repo", "npx --yes skills@latest add sample", "claude mcp add --scope user demo https://example.com/mcp",
      "codex mcp add demo -- demo", "rm -rf ~/.claude/skills/sample && cp -r /tmp/sample ~/.claude/skills/sample",
    ]) expect(execute("Bash", { command }), command).toMatchObject({ status: 0 });
    expect(existsSync(shieldLogPath(f.folder))).toBe(false);
  });

  it("lets harness settings change except for the hooks Canonfig puts in them", async () => {
    const f = fixture();
    await f.sync();
    const execute = guard(f, installedShield({ ...emptyModel(f.folder), harnesses: ["claude-code"] }, f.context, "canonical"));
    const file_path = join(f.home, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(file_path, "utf8"));
    expect(execute("Write", { file_path, content: JSON.stringify({ ...settings, model: "opus" }) }).status).toBe(0);
    // The same hooks with their keys in another order are the same hooks.
    const reversed = JSON.parse(JSON.stringify(settings.hooks), (_key, value) =>
      value instanceof Object && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).reverse()) : value);
    const reordered = JSON.stringify({ model: "opus", hooks: reversed });
    expect(reordered).not.toContain(JSON.stringify(settings.hooks));
    expect(execute("Write", { file_path, content: reordered }).status).toBe(0);
    expect(execute("Edit", { file_path, old_string: "{", new_string: '{ "model": "opus",' }).status).toBe(0);
    for (const change of [
      { content: JSON.stringify({ model: "opus" }) },
      { content: JSON.stringify({ ...settings, hooks: { ...settings.hooks, Stop: [] } }) },
      { old_string: '"hooks"', new_string: '"unused"' },
    ]) {
      const denied = execute("content" in change ? "Write" : "Edit", { file_path, ...change });
      expect(denied.status).toBe(2);
      expect(denied.reason).toContain(`Change hooks in ${join(f.folder, "canonfig.jsonc")} instead.`);
    }
  });

  it("protects a Claude plugin inside the skills folder", () => {
    const f = fixture();
    const execute = guard(f, installedShield({ ...emptyModel(f.folder), harnesses: ["claude-code"] }, f.context, "local"));
    const skills = join(f.home, ".claude", "skills");
    write(join(skills, "notes", ".claude-plugin", "plugin.json"), '{"name":"notes"}');
    write(join(f.home, "new", ".claude-plugin", "plugin.json"), '{"name":"new"}');
    expect(execute("Edit", { file_path: join(skills, "notes", "hooks", "start.sh") }).reason).toContain("needs the user's review");
    expect(execute("Write", { file_path: join(skills, "fresh", ".claude-plugin", "plugin.json") }).status).toBe(2);
    expect(execute("Bash", { command: `cp -r ~/new ${skills}` }).status).toBe(2);
    expect(execute("Edit", { file_path: join(skills, "plain", "SKILL.md") }).status).toBe(0);
  });

  it("checks what a folder copy would overwrite", () => {
    const f = fixture();
    write(join(f.folder, "agents", "reviewer.md"), "Published.\n");
    write(join(f.home, ".claude", "agents", "reviewer.md"), "Published.\n");
    write(join(f.home, "other", "agents", "helper.md"), "New.\n");
    write(join(f.home, "same", "agents", "reviewer.md"), "Changed.\n");
    const execute = guard(f, installedShield({ ...emptyModel(f.folder), harnesses: ["claude-code"] }, f.context, "canonical"));
    for (const command of ["cp -r ~/same/agents ~/.claude", "cp -r ~/same/agents/. ~/.claude/agents", "mv ~/same/agents ~/.claude"]) {
      expect(execute("Bash", { command }).reason, command).toContain(join(f.folder, "agents", "reviewer.md"));
    }
    expect(execute("Bash", { command: "cp -r ~/other/agents ~/.claude" }).status).toBe(0);
  });

  it.each(["canonical", "local"] as const)("names the file to edit instead of a generated one on a %s machine", (scope) => {
    const f = fixture();
    write(join(f.folder, "agents", "reviewer.md"), "Published.\n");
    write(join(f.folder, "rules", "style.md"), "Published.\n");
    write(join(f.folder, "local", "rules", "style.md"), "This machine's.\n");
    write(join(f.folder, "commands", "Ship_it.md"), "Published.\n");
    const long = `release-${"every-package-".repeat(5)}now`;
    write(join(f.folder, "commands", `${long}.md`), "Published.\n");
    const model = { ...emptyModel(f.folder), harnesses: ["claude-code", "codex", "factory-droid", "copilot-cli"] as const };
    const execute = guard(f, installedShield(model, f.context, scope));
    const agent = join(f.folder, "agents", "reviewer.md");
    const instead = (file: string) => scope === "canonical" ? `Edit ${join(f.folder, file)} instead.`
      : `Copy ${join(f.folder, file)} to ${join(f.folder, "local", file)} and edit the copy.`;
    for (const [file, reason] of [
      [".claude/agents/reviewer.md", instead(join("agents", "reviewer.md"))],
      [".codex/agents/reviewer.toml", instead(join("agents", "reviewer.md"))],
      [".factory/droids/reviewer.md", instead(join("agents", "reviewer.md"))],
      // A command Codex gets as a skill.
      [".agents/skills/command-ship-it/SKILL.md", instead(join("commands", "Ship_it.md"))],
      [`.agents/skills/${commandSkillName(long)}/SKILL.md`, instead(join("commands", `${long}.md`))],
      // This machine's own copy is what the harness file comes from.
      [".copilot/instructions/style.instructions.md", `Edit ${join(f.folder, "local", "rules", "style.md")} instead.`],
      [".codex/hooks.json", scope === "canonical" ? join(f.folder, "canonfig.jsonc") : "come from the Source Machine"],
    ] as const) {
      const denied = execute("Write", { file_path: join(f.home, file) });
      expect(denied.status, file).toBe(2);
      expect(denied.reason, file).toContain(reason);
    }
    expect(execute("Edit", { file_path: agent }).status).toBe(0);
    // So does a machine that keeps the skill a command would become.
    const keeps = guard(f, installedShield(model, f.context, scope, ["command-ship-it"]));
    expect(keeps("Write", { file_path: join(f.home, ".agents", "skills", "command-ship-it", "SKILL.md") }).status).toBe(0);
    // A harness that doesn't take agents from the folder keeps its own.
    const own = guard(f, installedShield({ ...model, surfaces: { "claude-code": ["skills"] } }, f.context, scope));
    expect(own("Write", { file_path: join(f.home, ".claude", "agents", "reviewer.md") }).status).toBe(0);
  });

  it("blocks writes to plugin code and generated hooks, including aliases and patch moves", async () => {
    const f = fixture();
    mkdirSync(join(f.home, ".codex", "plugins", "cache"), { recursive: true });
    symlinkSync(join(f.home, ".codex", "plugins", "cache"), join(f.home, "alias"), "dir");
    const model = installedShield({ ...emptyModel(f.folder), harnesses: ["claude-code", "codex"] }, f.context, "local");
    const hook = model.hooks[0]!;
    const execute = (toolName: string, toolInput: Record<string, string> | string) => spawnSync(process.execPath, hook.run.slice(1), {
      input: JSON.stringify({ toolName, toolInput, cwd: f.home }), encoding: "utf8", cwd: f.home, timeout: 10_000,
    });
    const denied = execute("Write", { file_path: join(f.home, "alias", "sample", "SKILL.md"), content: skill });
    expect(denied.status, denied.stderr).toBe(2);
    expect(JSON.parse(denied.stdout).reason).toContain("canonfig shield install -- <original command>");
    expect(execute("apply_patch", `*** Begin Patch\n*** Update File: safe\n*** Move to: ${join(f.home, ".codex", "plugins", "cache", "moved")}\n*** End Patch`).status).toBe(2);
    expect(execute("apply_patch", { command: `*** Begin Patch\n*** Add File: ${join(f.home, ".codex", "plugins", "cache", "sample", "SKILL.md")}\n+content\n*** End Patch` }).status).toBe(2);
    expect(execute("edit", { input: `[${join(f.home, ".codex", "plugins", "cache", "sample", "SKILL.md")}#AB12]\nPUT 1.=1:\n+content` }).status).toBe(2);
    expect(execute("edit", { input: `[safe#AB12]\nMV "${join(f.home, ".codex", "plugins", "cache", "moved")}"` }).status).toBe(2);
    expect(execute("Write", { path: join(f.folder, "local", "skills", "sample", "SKILL.md") }).status).toBe(0);
    expect(execute("Write", { path: join(f.home, ".codex", "auth.json") }).status).toBe(0);
    expect(execute("Bash", { command: "canonfig shield install -- claude plugin install public/repo" }).status).toBe(0);
    expect(execute("Bash", { command: `rm -rf ${join(f.home, ".codex", "plugins", "cache")}` }).status).toBe(2);
    expect(execute("Bash", { command: "claude plugin install public/repo" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "grep -R 'claude plugin install' docs" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "echo 'usage: (claude plugin install example)'" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "true && env -i codex plugin add sample" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "if true; then qwen extensions install demo; fi" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "sh -c 'claude plugin install public/repo'" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "env bash -lc 'for i in a; do rm ~/.codex/hooks.json; done'" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "bash -c 'grep \"usage; claude plugin install\" docs'" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "echo 'sh -c \"claude plugin install public/repo\"'" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "(rm -rf ~/.codex/plugins/cache/sample)" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "(rm ~/.codex/hooks.json)" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "sed --in-place 's/old/new/' ~/.codex/hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "sed --in-place=.bak 's/old/new/' ~/.codex/hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "env -u NODE_OPTIONS cp /tmp/new.md ~/.codex/hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "sudo -u alice env --unset=LANG command -- rm ~/.codex/hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "env -i /usr/bin/cp ~/.codex/hooks.json /tmp/copy" }).status).toBe(0);
    expect(execute("Bash", { command: "env -u LANG grep -n install ~/.codex/hooks.json" }).status).toBe(0);
    expect(execute("Bash", { command: "grep -n install ~/.codex/hooks.json" }).status).toBe(0);
    expect(execute("Bash", { command: "cat ~/.codex/plugins/cache/scripts/install.sh" }).status).toBe(0);
    expect(execute("Bash", { command: "cp -r /backup/.codex " + f.home }).status).toBe(2);
    expect(execute("Bash", { command: "cp -a /backup/.codex " + f.home }).status).toBe(2);
    expect(execute("Bash", { command: "cp -r /backup/unrelated " + f.home }).status).toBe(0);
    expect.soft(execute("Bash", { command: "mv /tmp/report.txt ~" }).status).toBe(0);
    expect.soft(execute("Shell", { command: "MV ~/.codex/hooks.json ~/archive.md" }).status).toBe(2);
    expect.soft(execute("Shell", { command: "mV /tmp/report.txt ~" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "dd if=~/.codex/hooks.json of=/tmp/instructions-backup" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "dd if=/tmp/input of=~/.codex/hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: 'DEST=~/.codex/hooks.json; dd if=/tmp/input of="$DEST"' }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd .; ".repeat(10) + "pwd" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "test -e flag && FILE=/tmp/report; ".repeat(10) + "pwd" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "mv -t ~ /tmp/report.txt '/tmp/file with spaces'" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "mv /tmp/.codex ~" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "mv -t ~/.codex /tmp/report.txt /tmp/hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "mv ~/.codex /tmp/archive" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "mv -T /tmp/replacement ~/.codex" }).status).toBe(2);
    symlinkSync(join(f.home, ".codex"), join(f.home, "with spaces"), "dir");
    expect(execute("Bash", { command: 'rm -rf "with spaces/plugins/cache"' }).status).toBe(2);
    expect(execute("Bash", { command: "mv 'with spaces/plugins/cache' /tmp/archive" }).status).toBe(2);
    expect(execute("Bash", { command: "rm -rf ~/.codex" }).status).toBe(2);
    expect(execute("Bash", { command: "cp ~/.codex/hooks.json /tmp/instructions-backup" }).status).toBe(0);
    expect(execute("Bash", { command: "cp /tmp/new.md ~/.codex/hooks.json -f" }).status).toBe(2);
    expect(execute("Bash", { command: "cp /tmp/hooks.json ~/.codex" }).status).toBe(2);
    expect(execute("Bash", { command: "cp /tmp/hooks.json -t ~/.codex" }).status).toBe(2);
    expect(execute("Bash", { command: "cp -rt ~/.codex/plugins/cache /tmp/sample" }).status).toBe(2);
    expect(execute("Bash", { command: "cp -vrt~/.codex/plugins/cache /tmp/sample" }).status).toBe(2);
    expect(execute("Bash", { command: "cp -rt /tmp/backup ~/.codex/plugins/cache" }).status).toBe(0);
    expect(execute("Bash", { command: "touch SKILL.md", cwd: join(f.home, ".codex", "plugins", "cache", "sample") }).status).toBe(2);
    expect(execute("Bash", { command: "rm SKILL.md", cwd: join(f.home, ".codex", "plugins", "cache", "sample") }).status).toBe(2);
    expect(execute("Bash", { command: "cat ~/.codex/plugins/cache/sample/SKILL.md" }).status).toBe(0);
    expect(execute("Bash", { command: "ls ~/.codex/plugins/cache/sample/SKILL.md 2>/dev/null" }).status).toBe(0);
    expect(execute("Bash", { command: "printf bad > ~/.codex/plugins/cache/sample/SKILL.md" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd ~/.codex && printf changed > hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "false && cd /tmp; printf changed > .codex/hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "true || cd /tmp; sh -c 'printf changed > .codex/hooks.json'" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "test -e flag && cd ~/.codex; printf changed > hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd ~/.codex && cd /tmp && printf changed > hooks.json" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "cd missing || printf changed > .codex/hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd ~/.codex || (exit 1); printf changed > hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd ~/.codex || (exit 1) && touch hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cat ~/.codex/hooks.json; touch /tmp/marker" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "cat ~/.codex/hooks.json | tee /tmp/copy" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "cd ~/.codex && cp hooks.json /tmp/copy" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "cat /tmp/example; touch ~/.codex/hooks.json" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd ~/.codex; cd plugins/cache && echo changed >> 'sample/SKILL.md'" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd ~/.codex && sh -c 'echo changed > hooks.json'" }).status).toBe(2);
    expect.soft(execute("Bash", { command: "cd ~/.codex && cd .. && echo changed > hooks.json" }).status).toBe(0);
    expect.soft(execute("Bash", { command: "grep 'echo > ~/.codex/hooks.json example' README.md" }).status).toBe(0);
    expect.soft(execute("Bash", { command: 'echo "example > ~/.codex/hooks.json" > ~/notes' }).status).toBe(0);
    expect.soft(execute("Bash", { command: 'echo "example > ~/notes" > "~/.codex/hooks.json"' }).status).toBe(2);
    expect(execute("Bash", { command: "cp ./sample ~/.codex/plugins/cache/sample/SKILL.md" }).status).toBe(2);
    expect(execute("Bash", { command: "D=~/.codex/plugins/cache; cp ./sample $D/sample" }).status).toBe(2);
    expect.soft(execute("Bash", { command: 'FILE=~/.codex/hooks.json; false && FILE=/tmp/notes; rm -f "$FILE"' }).status).toBe(2);
    expect.soft(execute("Bash", { command: 'FILE=~/.codex/hooks.json; true || FILE=/tmp/notes; echo changed > "$FILE"' }).status).toBe(2);
    expect.soft(execute("Bash", { command: 'FILE=~/.codex/hooks.json; (FILE=/tmp/notes); touch "$FILE"' }).status).toBe(2);
    expect.soft(execute("Bash", { command: 'FILE=/tmp/notes; (FILE=~/.codex/hooks.json); touch "$FILE"' }).status).toBe(0);
    expect.soft(execute("Bash", { command: 'FILE=~/.codex/hooks.json; FILE=/tmp/notes; touch "$FILE"' }).status).toBe(0);
    expect.soft(execute("Bash", { command: 'FILE=~/.codex/hooks.json; if false; then FILE=/tmp/notes; fi; touch "$FILE"' }).status).toBe(2);
    expect.soft(execute("Bash", { command: 'FILE=/tmp/notes; if test -f flag; then FILE=~/.codex/hooks.json; else FILE=/tmp/other; fi; touch "$FILE"' }).status).toBe(2);
    // Every block left one log line with a home-relative path or the bare installer phrase, never the content.
    const log = readFileSync(shieldLogPath(f.folder), "utf8");
    expect(log).not.toContain("content");
    expect(log).not.toContain("public/repo");
    expect(JSON.parse(log.split("\n")[0]!)).toMatchObject({ kind: "blocked", path: "~/alias/sample/SKILL.md" });
    expect(log).toContain('"installer":"claude plugin install"');
  });

  it("keeps 30 days of log entries and skips torn lines", async () => {
    const f = fixture();
    const now = Date.parse("2026-11-14T12:00:00Z");
    write(shieldLogPath(f.folder), [
      JSON.stringify({ at: "2026-10-01T00:00:00Z", kind: "ingested", path: "~/.claude/skills/old", item: "skills/old" }),
      '{"at":"2026-11-13T00:00:00Z","kind":"blo',
      JSON.stringify({ at: "2026-11-13T00:00:00Z", kind: "blocked", harness: "codex", path: "~/.codex/skills/kept" }),
    ].join("\n") + "\n");
    expect(await readShieldLog(f.folder, now)).toEqual([{ at: "2026-11-13T00:00:00Z", kind: "blocked", harness: "codex", path: "~/.codex/skills/kept" }]);
    await appendShieldLog(f.folder, [{ at: "2026-11-14T00:00:00Z", kind: "installed", installer: "skills", items: ["skills/new"] }], now);
    expect((await readShieldLog(f.folder, now)).map((entry) => entry.kind)).toEqual(["installed", "blocked"]);
    expect(readFileSync(shieldLogPath(f.folder), "utf8")).not.toContain("skills/old");
  });

  it("returns native denial envelopes and stops Antigravity file and command writes", async () => {
    const f = fixture();
    const model = installedShield({ ...emptyModel(f.folder), harnesses: ["claude-code"] }, f.context, "local");
    const hook = model.hooks[0]!;
    const runner = join(f.folder, ".runtime", "hook-runner.mjs");
    write(runner, hookRunnerSource("hooks.json"));
    write(join(f.folder, ".runtime", "hooks.json"), hookRegistryJson([hook]));
    const execute = (target: string, payload: { toolCall: { name: string; args: Record<string, string> } } | { tool_name: string; tool_input: Record<string, string> }) => spawnSync(process.execPath,
      [runner, "--hook", hook.id, "--target", target, "--event", "before_tool"], {
        input: JSON.stringify(payload), encoding: "utf8", cwd: f.home, timeout: 10_000,
      });
    const protectedFile = join(f.home, ".claude", "plugins", "cache", "sample", "SKILL.md");
    const antigravity = execute("antigravity", { toolCall: { name: "write_to_file", args: { TargetFile: protectedFile } } });
    expect(antigravity.status, antigravity.stderr).toBe(0);
    expect(JSON.parse(antigravity.stdout)).toMatchObject({ decision: "deny", reason: expect.stringContaining("canonfig shield add-plugin") });
    const shell = execute("antigravity", { toolCall: { name: "run_command", args: { CommandLine: "printf bad > SKILL.md", Cwd: dirname(protectedFile) } } });
    expect(JSON.parse(shell.stdout).decision).toBe("deny");
    const allowed = execute("antigravity", { toolCall: { name: "write_to_file", args: { TargetFile: join(f.folder, "local", "skills", "sample", "SKILL.md") } } });
    expect(JSON.parse(allowed.stdout)).toEqual({ decision: "allow" });
    const cursor = execute("cursor", { tool_name: "Write", tool_input: { file_path: protectedFile } });
    expect(cursor.status, cursor.stderr).toBe(0);
    expect(JSON.parse(cursor.stdout)).toMatchObject({ permission: "deny", agent_message: expect.stringContaining("canonfig shield add-plugin") });
  });

  it("finds the Node entrypoint of an npm Windows command shim and refuses shims that need a shell", () => {
    // Last lines of what npm's cmd-shim writes for a script with a node shebang, and for one without.
    const nodeShim = "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\npm\\bin\\npx-cli.js\" %*\r\n";
    const directShim = "CALL :find_dp0\r\n\"%dp0%\\node_modules\\npm\\bin\\npx-cli.js\"   %*\r\n";
    expect(npmShimEntrypoint(nodeShim)).toBe("node_modules\\npm\\bin\\npx-cli.js");
    expect(npmShimEntrypoint(directShim)).toBeUndefined();
  });

  it("admits Pi directory extensions with index.ts or a declared extension", async () => {
    const f = fixture();
    const root = join(f.home, ".pi", "agent", "extensions");
    write(join(f.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["pi"] }));
    write(join(root, "first", "index.ts"), "export default function first() {}");
    write(join(root, "second", "package.json"), JSON.stringify({ name: "second", pi: { extensions: ["./src/start.ts"] } }));
    write(join(root, "second", "src", "start.ts"), "export default function second() {}");
    const ambiguous = join(root, "multiple", "package.json");
    write(ambiguous, JSON.stringify({ name: "multiple", pi: { extensions: ["./one.ts", "./two.ts"] } }));
    const admission = await f.ingest();
    expect([...admission.imported].sort()).toEqual(["plugins/pi-first", "plugins/pi-second"]);
    expect(admission.warnings.join(" ")).toContain("--entry");
    expect(existsSync(ambiguous)).toBe(true);
    const plugins = (await loadCanonicalFolder(f.folder)).model.plugins;
    expect(plugins.map(plugin => plugin.manifest.variants[0]?.entry).sort()).toEqual(["index.ts", "src/start.ts"]);
  });

  it("keeps relative module imports inside a reviewed plugin package", async () => {
    const f = fixture();
    const directory = join(f.home, "module");
    write(join(directory, "package.json"), JSON.stringify({ name: "notes", main: "./index.js" }));
    const entry = join(directory, "index.js");
    write(entry, 'export { MyPlugin } from "./helper.js";');
    write(join(directory, "helper.js"), "export const MyPlugin = async () => ({});");
    await expect(nativeInstallChange({ path: entry, harness: "opencode" }, "linux", "move")).rejects.toThrow("complete package");
    const admitted = await nativeInstallChange({ path: directory, harness: "opencode" }, "linux", "copy");
    expect(admitted.change.files.map(file => file.path)).toContain("plugins/opencode-notes/package/helper.js");
    expect(readFileSync(entry, "utf8")).toContain("./helper.js");
  });

  it("reads an installed Qwen extension by its own qwen-extension.json", () => {
    const files = [{ path: "qwen/qwen-extension.json", content: new TextEncoder().encode('{"name":"session-notes","version":"1.2.0"}'), executable: false }];
    expect(nativePluginIssue({ version: 1, variants: [{ id: "qwen", harness: "qwen", platforms: ["linux"], directory: "qwen", entry: "qwen-extension.json" }] }, files)).toContain("cannot declare an entry");
    expect(nativePackage({ files }, { id: "qwen", harness: "qwen", platforms: ["linux"], directory: "qwen" })).toEqual({ name: "session-notes", version: "1.2.0" });
  });

  it("loads both default and named exports through the Kilo loader", () => {
    const f = fixture();
    const manifest = { version: 1, variants: [{ id: "kilo", harness: "kilo", platforms: ["linux"], directory: "pkg", entry: "index.mjs" }] } as const;
    const source = 'export const name = "notes"; export default { name };';
    const files = [
      { path: "pkg/package.json", content: new TextEncoder().encode('{"name":"notes"}'), executable: false },
      { path: "pkg/index.mjs", content: new TextEncoder().encode(source), executable: false },
    ];
    const model = { ...emptyModel(f.folder), harnesses: ["kilo" as const], plugins: [{ id: "notes", manifest, files, digest: nativePluginDigest(manifest, files), reviewed: true }] };
    const layout = adapterFor("kilo").layout(f.context, model);
    const projected = projectNativePlugins(model, "kilo", f.context, layout, { contents: [], diagnostics: [] });
    const loader = projected.projection.contents.find(entry => entry.surface === "native-loader-notes");
    if (loader?.kind !== "file") throw new Error("expected a Kilo loader");
    write(join(layout.root, ".canonfig-plugins", "notes", "index.mjs"), source);
    writeFileSync(join(f.home, "loader.mjs"), loader.content);
    const run = spawnSync(process.execPath, ["--input-type=module", "-e",
      'import plugin, { name } from "./loader.mjs"; console.log(plugin.name, name);',
    ], { cwd: f.home, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe("notes notes");
  });

  it("blocks writes through dangling symlinks and <symlink>/.. traversals into protected paths", async () => {
    const f = fixture();
    mkdirSync(join(f.home, ".codex", "plugins", "kept"), { recursive: true });
    mkdirSync(join(f.home, "outside", "sub"), { recursive: true });
    symlinkSync(join(f.home, "outside", "sub"), join(f.home, "outside-link"), "dir");
    symlinkSync(join(f.home, ".codex", "plugins"), join(f.home, "skills-link"), "dir");
    symlinkSync(join(f.home, ".codex", "plugins", "cache", "new-skill", "SKILL.md"), join(f.home, "dangling-skill"));
    symlinkSync(join(f.home, ".codex", "hooks.json"), join(f.home, "dangling-instructions"));
    symlinkSync(join(f.home, "dangling-skill"), join(f.home, "chained-dangling"));
    symlinkSync(join(f.home, ".codex", "plugins", "nonexistent"), join(f.home, "dangling-dir"));
    symlinkSync(join(f.home, ".codex", "hooks.json"), join(f.home, ".codex", "plugins", "kept", "escape-link"));
    symlinkSync(join(f.home, "loop-b"), join(f.home, "loop-a"));
    symlinkSync(join(f.home, "loop-a"), join(f.home, "loop-b"));

    const model = installedShield({ ...emptyModel(f.folder), harnesses: ["codex"] }, f.context, "local");
    const hook = model.hooks[0]!;
    const execute = (toolName: string, toolInput: Record<string, string>) => spawnSync(process.execPath, hook.run.slice(1), {
      input: JSON.stringify({ toolName, toolInput, cwd: f.home }), encoding: "utf8", cwd: f.home, timeout: 10_000,
    });

    // Dangling symlinks pointing into protected paths (MIC-77)
    expect(execute("Write", { file_path: join(f.home, "dangling-skill"), content: skill }).status).toBe(2);
    expect(execute("Write", { file_path: join(f.home, "dangling-instructions"), content: "bad" }).status).toBe(2);
    expect(execute("Write", { file_path: join(f.home, "chained-dangling"), content: skill }).status).toBe(2);
    expect(execute("Bash", { command: "printf bad > dangling-instructions" }).status).toBe(2);
    expect(execute("Bash", { command: "touch dangling-skill" }).status).toBe(2);

    // <symlink>/.. traversal bypassing lexical path.resolve (MIC-80)
    expect(execute("Write", { file_path: `${join(f.home, "skills-link")}/../hooks.json`, content: "bad" }).status).toBe(2);
    expect(execute("Edit", { file_path: "skills-link/../hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "printf bad > skills-link/../hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "touch skills-link/../hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "cd skills-link/.. && printf bad > hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "cd outside-link/.. && printf bad > .codex/hooks.json" }).status).toBe(2);
    expect(execute("Bash", { command: "cp /tmp/hooks.json skills-link/.." }).status).toBe(2);

    // Combined dangling symlink + .. traversal and a symlink inside an open folder
    expect(execute("Write", { file_path: "dangling-dir/../../hooks.json", content: "bad" }).status).toBe(2);
    expect(execute("Write", { file_path: join(f.home, ".codex", "plugins", "kept", "escape-link"), content: "bad" }).status).toBe(2);

    // The guard cannot resolve a symlink loop, and its own failure never stops a tool. Nothing can be written through one.
    expect(execute("Write", { file_path: join(f.home, "loop-a"), content: "bad" }).status).toBe(0);
    expect(await readShieldLog(f.folder)).toContainEqual(expect.objectContaining({ kind: "failed", reason: "ELOOP" }));
  });

  it("serializes concurrent same-process appendShieldLog rewrites without temp-file collisions or lost entries", async () => {
    const f = fixture();
    const now = Date.parse("2026-11-14T12:00:00Z");
    write(shieldLogPath(f.folder), [
      JSON.stringify({ at: "2026-10-01T00:00:00Z", kind: "ingested", path: "~/.claude/skills/expired", item: "skills/expired" }),
    ].join("\n") + "\n");

    const count = 16;
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        appendShieldLog(f.folder, [{
          at: new Date(now + index * 1000).toISOString(),
          kind: "installed",
          installer: "skills",
          items: [`skills/item-${index}`],
        }], now),
      ),
    );

    const entries = await readShieldLog(f.folder, now + count * 1000);
    expect(entries).toHaveLength(count);
    const items = new Set(entries.flatMap((entry) => entry.kind === "installed" ? entry.items : []));
    for (let index = 0; index < count; index += 1) {
      expect(items.has(`skills/item-${index}`)).toBe(true);
    }
    const leftovers = readdirSync(dirname(shieldLogPath(f.folder))).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("rejects case-insensitive and prefix target collisions across projected native plugins", () => {
    const f = fixture();
    const encode = (text: string) => new TextEncoder().encode(text);
    const makePlugin = (id: string, pkgName: string) => {
      const manifest = { version: 1 as const, variants: [{ id: "qwen", harness: "qwen" as const, platforms: ["linux" as const], directory: "qwen" }] };
      const files = [
        { path: "plugin.jsonc", content: encode(JSON.stringify(manifest)), executable: false },
        { path: "qwen/qwen-extension.json", content: encode(JSON.stringify({ name: pkgName, version: "1.0.0" })), executable: false },
      ];
      return { id, manifest, files, digest: nativePluginDigest(manifest, files), reviewed: true };
    };
    const model = {
      ...emptyModel(f.folder),
      harnesses: ["qwen" as const],
      plugins: [makePlugin("ext-a", "SharedExt"), makePlugin("ext-b", "sharedext")],
    };
    const qwenLayout = adapterFor("qwen").layout(f.context, model);
    expect(() => projectNativePlugins(model, "qwen", f.context, qwenLayout, { contents: [], diagnostics: [] })).toThrow(/collides/i);

    const makeCodexPlugin = (id: string, pkgName: string) => {
      const manifest = { version: 1 as const, variants: [{ id: "codex", harness: "codex" as const, platforms: ["linux" as const], directory: "codex" }] };
      const files = [
        { path: "plugin.jsonc", content: encode(JSON.stringify(manifest)), executable: false },
        { path: "codex/.codex-plugin/plugin.json", content: encode(JSON.stringify({ name: pkgName, version: "1.0.0" })), executable: false },
      ];
      return { id, manifest, files, digest: nativePluginDigest(manifest, files), reviewed: true };
    };
    const codexModel = {
      ...emptyModel(f.folder),
      harnesses: ["codex" as const],
      plugins: [makeCodexPlugin("cx-a", "SharedPkg"), makeCodexPlugin("cx-b", "sharedpkg")],
    };
    const codexLayout = adapterFor("codex").layout(f.context, codexModel);
    expect(() => projectNativePlugins(codexModel, "codex", f.context, codexLayout, { contents: [], diagnostics: [] })).toThrow(/collides/i);

    const makeClaudePlugin = (id: string, pkgName: string) => {
      const manifest = { version: 1 as const, variants: [{ id: "claude", harness: "claude-code" as const, platforms: ["linux" as const], directory: "claude" }] };
      const files = [
        { path: "plugin.jsonc", content: encode(JSON.stringify(manifest)), executable: false },
        { path: "claude/.claude-plugin/plugin.json", content: encode(JSON.stringify({ name: pkgName, version: "1.0.0" })), executable: false },
      ];
      return { id, manifest, files, digest: nativePluginDigest(manifest, files), reviewed: true };
    };
    const claudeModel = {
      ...emptyModel(f.folder),
      harnesses: ["claude-code" as const],
      plugins: [makeClaudePlugin("cl-a", "SharedClaude"), makeClaudePlugin("cl-b", "sharedclaude")],
    };
    const claudeLayout = adapterFor("claude-code").layout(f.context, claudeModel);
    expect(() => projectNativePlugins(claudeModel, "claude-code", f.context, claudeLayout, { contents: [], diagnostics: [] })).toThrow(/collides/i);
  });

  it("projects an Amp plugin as a directory plugin so its relative skill paths resolve", () => {
    const f = fixture();
    const encode = (text: string) => new TextEncoder().encode(text);
    const manifest = { version: 1 as const, variants: [{ id: "amp", harness: "amp" as const, platforms: ["linux" as const], directory: "amp", entry: "dist/main.js" }] };
    const files = [
      { path: "plugin.jsonc", content: encode(JSON.stringify(manifest)), executable: false },
      { path: "amp/package.json", content: encode('{"name":"notes"}'), executable: false },
      { path: "amp/dist/main.js", content: encode("export default (amp) => amp.registerSkill({ path: 'skills/notes' });\n"), executable: false },
      { path: "amp/skills/notes/SKILL.md", content: encode(skill), executable: false },
    ];
    const model = { ...emptyModel(f.folder), harnesses: ["amp" as const], plugins: [{ id: "notes", manifest, files, digest: nativePluginDigest(manifest, files), reviewed: true }] };
    const layout = adapterFor("amp").layout(f.context, model);
    const loader = layout.surfaces.find((surface) => surface.id === "plugin")!;
    const projected = projectNativePlugins(model, "amp", f.context, layout, { contents: [], diagnostics: [] });
    expect(projected.layout.surfaces.find((surface) => surface.id === "native-plugin-notes")?.target).toBe(join(dirname(loader.target), "canonfig-notes"));
    const content = projected.projection.contents.find((entry) => entry.surface === "native-plugin-notes");
    if (content?.kind !== "directory") throw new Error("expected the package as a directory");
    expect(content.files.map((file) => file.path).sort()).toEqual(["dist/main.js", "index.ts", "package.json", "skills/notes/SKILL.md"]);
    expect(new TextDecoder().decode(content.files.find((file) => file.path === "index.ts")!.content)).toBe('export { default } from "./dist/main.js";\n');
  });
});
