import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";

import { linuxMachineStateLayer } from "../../src/machine/linux.layer.ts";
import { MachineFilesystemError } from "../../src/machine/machine-state.errors.ts";
import { MachineState } from "../../src/machine/machine-state.service.ts";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import { loadCanonicalFolder } from "../../src/projection/folder.ts";
import { TARGET_IDS, type TargetId } from "../../src/projection/model.ts";
import { fileResource, planBuilt, planFolder, rootContext } from "../../src/projection/plan.ts";
import {
  harnessesLocal,
  restoreLocal,
  synchronizeLocal,
  writeAdoptionReviews,
} from "../../src/projection/sync.ts";
import { discardSnapshotStaging, dropSnapshotEntries, listSnapshots, pruneSnapshots, readSnapshot, writeTakeoverSnapshot, type TakeoverUnit } from "../../src/projection/takeover.ts";
import { ResourceId, RunId } from "../../src/domain/brand.ts";
import { sha256BytesHex } from "../../src/profile/profile-codec.ts";
import { runSynchronization } from "../../src/synchronization/synchronization.ts";
import { dropHeldItem, listHeldItems } from "../../src/projection/held-items.ts";
import { stateRepositoryLayer } from "../../src/state/state-repository.layer.ts";
import { StateRepository } from "../../src/state/state-repository.service.ts";
import type { ConfigValue } from "../../src/domain/resource.ts";
import { localProjectionFollower } from "../../src/domain/synchronization.ts";
import { executeFolderScaffold, executeHarnessImport, planSourceFolder } from "../../src/setup/setup.folder.ts";
import { withRunLock } from "../../src/synchronization/run-lock.ts";

/**
 * Local projection end to end: a real temporary HOME, real SQLite and the
 * real Linux machine layer. Nothing is mocked; the interruption test wraps
 * the machine layer to hold one write open, as the synchronization suites do.
 */

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  readonly home: string;
  readonly folder: string;
  readonly statePath: string;
  readonly environment: Record<string, string>;
}

const write = (path: string, content: string, mode?: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
};

const fixture = (harnesses: ReadonlyArray<TargetId>, extra: Readonly<Record<string, ConfigValue>> = {}): Fixture => {
  const root = mkdtempSync(join(tmpdir(), "canonfig-projection-"));
  roots.push(root);
  const home = join(root, "home");
  const folder = join(home, ".canonfig");
  write(join(folder, "canonfig.jsonc"), `// Canonical Folder fixture\n${JSON.stringify({
    version: 1,
    harnesses,
    mcp: {
      docs: { transport: "streamable-http", url: "https://example.invalid/mcp", headers: { Authorization: { fromEnv: "DOCS_TOKEN" } } },
      git: { transport: "stdio", command: "uvx", args: ["mcp-server-git"] },
    },
    hooks: [{ id: "format", event: "after_tool", run: ["hooks/format.sh"], timeoutMs: 5000 }],
    ...extra,
  }, undefined, 2)}\n`);
  write(join(folder, "AGENTS.md"), "# Global instructions\n\nPrefer small diffs.\n");
  write(join(folder, "rules", "style.md"), "---\ndescription: Style rules\npaths: [\"**/*.ts\"]\n---\nUse two spaces.\n");
  write(join(folder, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy the service\n---\nRun scripts/run.sh.\n");
  write(join(folder, "skills", "deploy", "scripts", "run.sh"), "#!/bin/sh\necho deploy\n", 0o755);
  write(join(folder, "agents", "reviewer.md"), "---\ndescription: Reviews changes\ntools: [read, search]\n---\nReview carefully.\n");
  write(join(folder, "commands", "ship.md"), "---\ndescription: Ship it\n---\nShip the change.\n");
  write(join(folder, "hooks", "format.sh"), "#!/bin/sh\nexit 0\n", 0o755);
  // Every harness is installed: a fake executable in ~/.local/bin, which
  // detection searches before the npm folder beside the Node running the tests,
  // where a real harness (and the Codex that trusts hooks) may live.
  for (const harness of TARGET_IDS) {
    write(join(home, ".local", "bin", adapterFor(harness).descriptor.executables[0]!), "#!/bin/sh\nexit 0\n", 0o755);
  }
  return {
    home,
    folder,
    statePath: join(folder, "state.sqlite"),
    environment: { HOME: home, PATH: join(root, "bin"), XDG_CACHE_HOME: join(home, ".cache") },
  };
};

const machineLayer = (value: Fixture) =>
  linuxMachineStateLayer({
    environment: Object.entries(value.environment).map(([name, entry]) => ({ name, value: entry })),
    credentialDirectory: join(value.home, "credentials"),
  });

const layer = (value: Fixture, machine: Layer.Layer<MachineState> = machineLayer(value)) =>
  Layer.merge(stateRepositoryLayer(value.statePath), machine);

const environmentOf = (value: Fixture) => (name: string) => value.environment[name];

const sync = (value: Fixture, mode: "plan" | "apply", noBackup = false) =>
  Effect.runPromise(synchronizeLocal(value.statePath, mode, { noBackup, environment: environmentOf(value) }).pipe(
    Effect.provide(layer(value)),
  ));

const syncFailure = (value: Fixture) =>
  Effect.runPromise(synchronizeLocal(value.statePath, "apply", { noBackup: false, environment: environmentOf(value) }).pipe(
    Effect.flip,
    Effect.provide(layer(value)),
  ));

const restore = (value: Fixture, snapshot?: string) =>
  Effect.runPromise(restoreLocal(value.statePath, snapshot, localProjectionFollower).pipe(Effect.provide(layer(value))));

const runtimePath = (value: Fixture, prefix: string) =>
  join(value.folder, ".runtime", readdirSync(join(value.folder, ".runtime")).find((name) => name.startsWith(prefix))!);

const snapshots = (value: Fixture): ReadonlyArray<string> => {
  const backups = join(value.folder, ".backups");
  return existsSync(backups) ? readdirSync(backups).sort() : [];
};

const takeoverRows = (value: Fixture) => {
  const database = new DatabaseSync(value.statePath, { readOnly: true });
  try {
    return database.prepare("SELECT harness, surface, root, snapshot, phase FROM harness_takeovers ORDER BY harness, surface").all();
  } finally {
    database.close();
  }
};

const appliedCount = (value: Fixture): number =>
  Effect.runSync(Effect.gen(function*() {
    const repository = yield* StateRepository;
    return (yield* repository.loadAppliedResources(localProjectionFollower)).length;
  }).pipe(Effect.provide(stateRepositoryLayer(value.statePath))));

const appliedRecord = (value: Fixture, resource: string) =>
  Effect.runSync(Effect.gen(function*() {
    const repository = yield* StateRepository;
    return (yield* repository.loadAppliedResources(localProjectionFollower)).find((record) => record.resource === resource);
  }).pipe(Effect.provide(stateRepositoryLayer(value.statePath))));

/** Change top-level keys of the fixture's `canonfig.jsonc`, keeping the rest. */
const editFolderConfig = (value: Fixture, changes: Readonly<Record<string, ConfigValue>>) => {
  const path = join(value.folder, "canonfig.jsonc");
  const current = JSON.parse(readFileSync(path, "utf8").replace(/^\/\/.*\n/u, ""));
  write(path, JSON.stringify({ ...current, ...changes }));
};

/** Every file beneath a directory, relative, with its bytes. */
const tree = (root: string) => {
  const files = new Map<string, string>();
  const visit = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path, `${prefix}${entry.name}/`);
      else files.set(`${prefix}${entry.name}`, readFileSync(path, "utf8"));
    }
  };
  if (existsSync(root)) visit(root, "");
  return files;
};

/** Seed every never-touch path of the selected harnesses with recognizable bytes. */
const seedNeverTouch = async (value: Fixture): Promise<ReadonlyArray<string>> => {
  const loaded = await loadCanonicalFolder(value.folder);
  const context = Effect.runSync(rootContext(environmentOf(value)).pipe(Effect.provide(machineLayer(value))));
  const paths = loaded.model.harnesses.flatMap((harness) => adapterFor(harness).layout(context, loaded.model).neverTouch);
  const seeded = [...new Set(paths)].filter((path) => !paths.some((other) => other !== path && path.startsWith(`${other}/`)));
  for (const path of seeded) write(path, `never touch ${path}\n`);
  return seeded;
};

const claudeJson = {
  oauthAccount: { accountUuid: "11111111-2222", emailAddress: "user@example.invalid" },
  projects: { "/work/app": { allowedTools: ["Bash"] } },
  mcpServers: { legacy: { command: "legacy-mcp" } },
};

describe("local projection", () => {
  it("projects MCP server allowlists and removes a server from a harness when its scope narrows", async () => {
    const git = { transport: "stdio", command: "uvx", args: ["mcp-server-git"] };
    const docs = { transport: "streamable-http", url: "https://example.invalid/mcp", harnesses: ["codex"] };
    const value = fixture(["codex", "claude-code"], { mcp: { docs, git } });
    const codex = join(value.home, ".codex", "config.toml");
    const claude = join(value.home, ".claude.json");
    write(claude, JSON.stringify({ oauthAccount: claudeJson.oauthAccount }));

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(Object.keys(parseToml(readFileSync(codex, "utf8")).mcp_servers ?? {})).toEqual(["docs", "git"]);
    expect(JSON.parse(readFileSync(claude, "utf8"))).toEqual({
      oauthAccount: claudeJson.oauthAccount,
      mcpServers: { git: { type: "stdio", command: "uvx", args: ["mcp-server-git"] } },
    });

    editFolderConfig(value, { mcp: { docs, git: { ...git, harnesses: ["codex"] } } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(JSON.parse(readFileSync(claude, "utf8"))).toEqual({ oauthAccount: claudeJson.oauthAccount });

    write(join(value.folder, "local", "local.jsonc"), JSON.stringify({
      mcp: { git: { ...git, harnesses: ["claude-code"] } },
    }));
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(Object.keys(parseToml(readFileSync(codex, "utf8")).mcp_servers ?? {})).toEqual(["docs"]);
    expect(Object.keys(JSON.parse(readFileSync(claude, "utf8")).mcpServers)).toEqual(["git"]);
  });

  it("restores the original Codex takeover without replacing a later native node_repl", async () => {
    const value = fixture(["codex"]);
    const path = join(value.home, ".codex", "config.toml");
    write(path, '[mcp_servers.before]\ncommand = "original"\n');
    await sync(value, "apply");
    const [original] = snapshots(value);
    write(path, readFileSync(path, "utf8") + '\n[mcp_servers.node_repl]\ncommand = "app"\nstartup_timeout_sec = 120\n');
    expect((await sync(value, "apply")).outcome.outcome).toBe("Converged");
    expect((await restore(value, original)).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(path, "utf8")).mcp_servers).toEqual({
      before: { command: "original" }, node_repl: { command: "app", startup_timeout_sec: 120 },
    });
    expect(snapshots(value)).toEqual([original]);
  });

  it("keeps the latest Codex timeout when restoring a snapshot taken with node_repl present", async () => {
    const value = fixture(["codex"]);
    const path = join(value.home, ".codex", "config.toml");
    write(path, '[mcp_servers.node_repl]\ncommand = "app"\nstartup_timeout_sec = 60\n');
    await sync(value, "apply");
    write(path, readFileSync(path, "utf8").replace("60", "120"));
    expect((await restore(value, snapshots(value)[0]!)).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(path, "utf8")).mcp_servers).toEqual({
      node_repl: { command: "app", startup_timeout_sec: 120 },
    });
  });

  it("restores the original app server after a profile takes over node_repl later", async () => {
    const docs = { transport: "stdio", command: "docs" };
    const value = fixture(["codex"], { hooks: [], mcp: { docs } });
    const path = join(value.home, ".codex", "config.toml");
    write(path, '[mcp_servers.node_repl]\ncommand = "app"\nstartup_timeout_sec = 120\n');
    await sync(value, "apply");
    const [original] = snapshots(value);
    write(join(value.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1, harnesses: ["codex"], mcp: { docs, node_repl: { transport: "stdio", command: "managed" } },
    }));
    expect((await sync(value, "apply")).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(path, "utf8")).mcp_servers).toMatchObject({ node_repl: { command: "managed" } });
    expect((await restore(value, original)).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(path, "utf8")).mcp_servers).toEqual({
      node_repl: { command: "app", startup_timeout_sec: 120 },
    });
  });

  it("projects valid server names that are reserved as config path segments beside node_repl", async () => {
    const value = fixture(["codex"], { mcp: { prototype: { transport: "stdio", command: "tool" } } });
    const path = join(value.home, ".codex", "config.toml");
    write(path, '[mcp_servers.node_repl]\ncommand = "app"\n');
    expect((await sync(value, "apply")).outcome.outcome).toBe("Converged");
    expect(parseToml(readFileSync(path, "utf8")).mcp_servers).toEqual({
      prototype: { command: "tool" }, node_repl: { command: "app" },
    });
  });

  it("preserves only selected native MCP maps and releases ownership before checking app updates", async () => {
    const value = fixture(["codex", "claude-code", "pi", "oh-my-pi", "factory-droid", "antigravity"]);
    const codex = join(value.home, ".codex", "config.toml");
    const claude = join(value.home, ".claude.json");
    const local = join(value.folder, "local", "local.jsonc");
    const native = '[mcp_servers.node_repl]\ncommand = "codex-app-v1"\nstartup_timeout_sec = 120\n';
    write(codex, native);
    write(local, '{"exclusions":{"mcp":["codex"]}}');
    await sync(value, "apply");
    expect(readFileSync(codex, "utf8")).toBe(native);
    expect(JSON.parse(readFileSync(claude, "utf8")).mcpServers.docs.url).toBe("https://example.invalid/mcp");
    expect(takeoverRows(value).some((row) => row.harness === "codex" && row.surface === "config")).toBe(false);

    // Return Codex to projection, then let its app replace the owned map.
    write(local, '{"exclusions":{"mcp":false}}');
    await sync(value, "apply");
    expect(parseToml(readFileSync(codex, "utf8")).mcp_servers).toHaveProperty("docs");
    const updated = native.replace("v1", "v2");
    write(codex, updated);
    write(local, '{"exclusions":{"mcp":["codex"]}}');
    await sync(value, "apply");
    expect(readFileSync(codex, "utf8")).toBe(updated);
    expect(appliedRecord(value, "harness:codex:config")?.ownedKeys).toEqual([]);

    // Retirement must release a preserved map even if no surface is projected for it.
    editFolderConfig(value, { mcp: {}, harnesses: ["claude-code"] });
    await sync(value, "apply");
    expect(readFileSync(codex, "utf8")).toBe(updated);
    expect(JSON.parse(readFileSync(claude, "utf8")).mcpServers).toBeUndefined();
  });

  it.each([
    {},
    { exclusions: { mcp: ["opencode"] } },
  ])("retains subagent permissions for MCP servers in an unmanaged native map (%j)", async (local) => {
    const value = fixture(["codex", "opencode"], {
      mcp: { docs: { transport: "stdio", command: "docs-server", harnesses: ["codex"] } },
    });
    const opencode = join(value.home, ".config", "opencode");
    const config = join(opencode, "opencode.json");
    const native = '{"mcp":{"docs":{"type":"local","command":["docs-server"],"enabled":true}}}\n';
    write(config, native);
    write(join(value.folder, "local", "local.jsonc"), JSON.stringify(local));

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(config, "utf8")).toBe(native);
    expect(readFileSync(join(opencode, "agents", "reviewer.md"), "utf8")).toContain("docs_*: deny");
  });

  it("retains subagent permissions when drift blocks removal of a scoped-out MCP server", async () => {
    const docs = { transport: "stdio", command: "docs-server" };
    const git = { transport: "stdio", command: "git-server" };
    const value = fixture(["codex", "opencode"], { mcp: { docs, git } });
    const opencode = join(value.home, ".config", "opencode");
    const config = join(opencode, "opencode.json");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });

    const edited = readFileSync(config, "utf8").replace('"docs-server"', '"edited-docs-server"');
    write(config, edited);
    editFolderConfig(value, { mcp: { docs: { ...docs, harnesses: ["codex"] }, git } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(config, "utf8")).toBe(edited);
    expect(readFileSync(join(opencode, "agents", "reviewer.md"), "utf8")).toContain("docs_*: deny");
  });

  it("keeps the old registry usable while a renamed hook's consumer is drifted", async () => {
    const value = fixture(["amp"]);
    write(join(value.folder, "hooks", "format.sh"), '#!/bin/sh\nprintf executed > "$CANONFIG_ROOT/hook-ran"\n', 0o755);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const plugin = join(value.home, ".config", "amp", "plugins", "canonfig.ts");
    const original = readFileSync(plugin, "utf8");
    const registry = runtimePath(value, "hooks.");
    const runner = runtimePath(value, "hook-runner.");
    const before = readFileSync(registry, "utf8");
    write(plugin, `${original}\n// Local change\n`);
    editFolderConfig(value, { hooks: [{ id: "new-format", event: "after_tool", run: ["hooks/format.sh"], timeoutMs: 5000 }] });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(registry, "utf8")).toBe(before);
    expect(existsSync(runner)).toBe(true);
    execFileSync(process.execPath, [runner, "--hook", "format", "--target", "amp", "--event", "after_tool"], {
      input: "{}", cwd: value.folder,
    });
    expect(readFileSync(join(value.folder, "hook-ran"), "utf8")).toBe("executed");
    write(plugin, original);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(plugin, "utf8")).toContain('runCanonfig("new-format"');
    expect(existsSync(registry)).toBe(false);
    expect(existsSync(runner)).toBe(false);
  });

  it("refuses a repeated restore of released config keys without overwriting user edits", async () => {
    const value = fixture(["codex"]);
    const config = join(value.home, ".codex", "config.toml");
    write(config, 'model = "original"\napproval_policy = "never"\n');
    await sync(value, "apply");
    editFolderConfig(value, { settings: { codex: { model: "managed" } } });
    await sync(value, "apply");
    const snapshot = snapshots(value).at(-1)!;
    editFolderConfig(value, { settings: { codex: { model: "managed", approval_policy: "on-request" } } });
    await sync(value, "apply");
    expect((await restore(value, snapshot)).outcome).toMatchObject({ outcome: "Converged" });
    const edited = readFileSync(config, "utf8").replace('"original"', '"user-choice"');
    write(config, edited);
    const failure = await Effect.runPromise(restoreLocal(value.statePath, snapshot, localProjectionFollower).pipe(
      Effect.flip, Effect.provide(layer(value)),
    ));
    expect(failure._tag).toBe("ProjectionHumanActionError");
    expect(failure.message).toContain("no longer owns");
    expect(readFileSync(config, "utf8")).toBe(edited);
    expect(appliedRecord(value, "harness:codex:config")?.ownedKeys).toEqual(["approval_policy", "mcp_servers"]);
  });

  it("projects only the selected surfaces and retires ones a harness stops getting", async () => {
    const value = fixture(["claude-code", "codex"], { surfaces: { "claude-code": ["mcp"] } });
    const claude = join(value.home, ".claude");
    const instructions = join(claude, "CLAUDE.md");
    const userConfig = join(value.home, ".claude.json");
    // Hand-written files in surfaces Claude Code does not get must survive.
    write(instructions, "my own notes\n");
    write(join(claude, "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: Mine\n---\nMine.\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(Object.keys(JSON.parse(readFileSync(userConfig, "utf8")).mcpServers)).toEqual(["docs", "git"]);
    expect(readFileSync(instructions, "utf8")).toBe("my own notes\n");
    expect(readdirSync(join(claude, "skills"))).toEqual(["mine"]);
    expect(appliedRecord(value, "harness:claude-code:instructions")).toBeUndefined();
    // Codex has no selection, so it still gets every category.
    expect(readFileSync(join(value.home, ".codex", "AGENTS.md"), "utf8")).toContain("Prefer small diffs.");

    editFolderConfig(value, { surfaces: { "claude-code": ["instructions"] } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(instructions, "utf8")).toContain("Prefer small diffs.");
    expect(JSON.parse(readFileSync(userConfig, "utf8")).mcpServers).toBeUndefined();
    expect(appliedRecord(value, "harness:claude-code:mcp")).toBeUndefined();
  });

  it("writes no shared skills when no harness that reads them gets skills", async () => {
    const value = fixture(["codex"], { surfaces: { codex: ["instructions", "mcp"] } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(value.home, ".codex", "AGENTS.md"), "utf8")).toContain("Prefer small diffs.");
    expect(existsSync(join(value.home, ".agents", "skills", "deploy"))).toBe(false);
    expect(appliedRecord(value, "harness:agents:skills")).toBeUndefined();
  });

  it("projects command-only selections through shared and private skills and retires them normally", async () => {
    const value = fixture(["codex", "amp", "devin", "kimi", "copilot-cli", "antigravity", "hermes"], {
      surfaces: { codex: ["commands"], amp: ["commands"], devin: ["commands"], kimi: ["commands"], "copilot-cli": ["commands", "skills"], hermes: ["commands", "skills"] },
    });
    write(join(value.folder, "commands", "ship.md"), '---\ndescription: "Release: check it"\nargumentHint: "<branch>"\n---\nShip the change.\n');
    const sameNameSkill = "---\nname: ship\ndescription: Authored shipping skill\n---\nRead the shipping guide.\n";
    write(join(value.folder, "skills", "ship", "SKILL.md"), sameNameSkill);
    const shared = join(value.home, ".agents", "skills");
    const previousSkill = join(shared, "previous", "SKILL.md");
    write(previousSkill, "previous local skill\n");
    const skillRoots = [shared, join(value.home, ".copilot", "skills"), join(value.home, ".gemini", "config", "skills"), join(value.home, ".hermes", "skills")];
    expect((await sync(value, "plan")).diagnostics ?? []).not.toContainEqual(expect.objectContaining({ code: "FEATURE_UNSUPPORTED" }));
    expect(readFileSync(previousSkill, "utf8")).toBe("previous local skill\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    for (const root of skillRoots) {
      expect(readFileSync(join(root, "command-ship", "SKILL.md"), "utf8")).toBe(
        "---\nname: command-ship\ndescription: \"Release: check it\"\n---\nShip the change.\n\nArgument hint: <branch>\n",
      );
    }
    expect(readdirSync(shared)).toEqual(["command-ship"]);
    expect(existsSync(previousSkill)).toBe(false);
    expect(existsSync(join(value.home, ".config", "amp", "plugins", "canonfig.ts"))).toBe(false);
    expect(existsSync(join(value.home, ".copilot", "skills", "deploy", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(value.home, ".copilot", "skills", "ship", "SKILL.md"), "utf8")).toBe(sameNameSkill);
    expect(takeoverRows(value).filter((row) => row.harness === "agents").map((row) => row.surface)).toEqual(["skills"]);
    expect(takeoverRows(value)).toContainEqual(expect.objectContaining({ harness: "hermes", surface: "skill.command-ship" }));

    editFolderConfig(value, { surfaces: { codex: [], amp: [], devin: ["skills"], kimi: ["skills"], "copilot-cli": ["skills"], antigravity: ["skills"], hermes: ["skills"] } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    for (const root of skillRoots) {
      expect(existsSync(join(root, "command-ship"))).toBe(false);
      expect(existsSync(join(root, "deploy", "SKILL.md"))).toBe(true);
    }
  });

  it("refuses a generated name that collides across shared skill consumers", async () => {
    const value = fixture(["codex", "kilo"], { surfaces: { codex: ["commands"], kilo: ["skills"] } });
    write(join(value.folder, "skills", "command-ship", "SKILL.md"), "---\nname: command-ship\ndescription: Authored skill\n---\nKeep this.\n");
    await expect(sync(value, "apply")).rejects.toThrow(/commands\/ship\.md and skills\/command-ship both project to skill 'command-ship'/u);
    expect(existsSync(join(value.home, ".agents", "skills"))).toBe(false);
  });

  it.each([
    { harness: "codex", root: ".agents" },
    { harness: "hermes", root: ".hermes" },
  ] as const)("ignores command skill collisions on skills excluded from $harness projection", async ({ harness, root }) => {
    const value = fixture([harness], {
      surfaces: { [harness]: ["skills", "commands"] },
      local: { appendLocal: ["skills"] },
    });
    write(join(value.folder, "local", "local.jsonc"), JSON.stringify({ exclusions: { skills: ["command-ship"] } }));
    write(join(value.folder, "local", "skills", "command-ship", "SKILL.md"), "---\nname: command-ship\ndescription: Local skill\n---\nUse the local guide.\n");
    const skills = join(value.home, root, "skills");
    const machineSkill = join(skills, "command-ship", "SKILL.md");
    write(machineSkill, "Existing machine-owned skill.\n");

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(machineSkill, "utf8")).toBe("Existing machine-owned skill.\n");
    expect(existsSync(join(skills, "deploy", "SKILL.md"))).toBe(true);
  });

  it.each([
    { commandIn: "folder", skillIn: "harness", folderItem: "commands/release.md" },
    { commandIn: "harness", skillIn: "folder", folderItem: "skills/command-release" },
    { commandIn: "harness", skillIn: "harness", folderItem: undefined },
    { commandIn: "local", skillIn: "harness", folderItem: "local/commands/release.md" },
    { commandIn: "harness", skillIn: "local", folderItem: "local/skills/command-release" },
  ] as const)("reports a $commandIn command and $skillIn skill sharing a projected name during Source setup", async ({
    commandIn, skillIn, folderItem,
  }) => {
    const value = fixture(["claude-code", "codex"]);
    const roots = { folder: value.folder, local: join(value.folder, "local") };
    const commandPath = join(commandIn === "harness" ? join(value.home, ".claude") : roots[commandIn], "commands", "release.md");
    const skillPath = join(skillIn === "harness" ? join(value.home, ".codex") : roots[skillIn], "skills", "command-release", "SKILL.md");
    write(commandPath, "---\ndescription: Prepare the release\n---\nCheck the changelog.\n");
    write(skillPath, "---\nname: command-release\ndescription: Release guide\n---\nRead the release guide.\n");
    const candidates = [
      ...(commandIn === "harness" ? [{ id: "claude-code/commands/release", source: "claude-code", path: "~/.claude/commands/release.md" }] : []),
      ...(skillIn === "harness" ? [{ id: "codex/skills/command-release", source: "codex", path: "~/.codex/skills/command-release" }] : []),
    ];
    const input = { folder: value.folder, environment: environmentOf(value), harnesses: ["claude-code", "codex"] };

    await Effect.runPromise(Effect.gen(function*() {
      for (const imports of [
        { kind: "offer" },
        { kind: "all" },
        { kind: "some", requested: candidates.map(({ id }) => id) },
      ] as const) {
        const plan = yield* planSourceFolder({ ...input, imports });
        expect(plan.imports.collisions).toEqual([{
          kind: "projected-skill",
          target: "skills/command-release",
          candidates,
          folderItems: folderItem === undefined ? undefined : [folderItem],
        }]);
        expect(plan.items.map(({ kind }) => kind)).toEqual(["folder-scaffold"]);
      }
    }).pipe(Effect.provide(layer(value))));
  });

  it("imports one of two competing items and refuses a stale plan for the other", async () => {
    const value = fixture(["claude-code", "codex"]);
    const command = "claude-code/commands/release";
    const skill = "codex/skills/command-release";
    const nativeSkill = "---\nname: command-release\ndescription: Release guide\n---\nRead the release guide.\n";
    write(join(value.home, ".claude", "commands", "release.md"), "Prepare the release.\n");
    write(join(value.home, ".codex", "skills", "command-release", "SKILL.md"), nativeSkill);
    const environment = environmentOf(value);
    const input = { folder: value.folder, environment, harnesses: ["claude-code", "codex"] };

    await Effect.runPromise(Effect.gen(function*() {
      const commandOnly = yield* planSourceFolder({ ...input, imports: { kind: "some", requested: [command] } });
      expect(commandOnly.imports.collisions).toEqual([]);
      const commandImport = commandOnly.items.find((item) => item.kind === "harness-import");
      expect(commandImport?.detail.items).toEqual([expect.objectContaining({ id: command })]);

      const skillOnly = yield* planSourceFolder({ ...input, imports: { kind: "some", requested: [skill] } });
      expect(skillOnly.imports.collisions).toEqual([]);
      for (const item of skillOnly.items) {
        if (item.kind === "folder-scaffold") yield* executeFolderScaffold(item);
        if (item.kind === "harness-import") yield* executeHarnessImport(item, environment);
      }
      const stale = yield* Effect.flip(executeHarnessImport(commandImport!, environment));
      expect(stale.message).toContain(`${command} and skills/command-release project to skills/command-release`);
    }).pipe(Effect.provide(layer(value))));

    expect(readFileSync(join(value.folder, "skills", "command-release", "SKILL.md"), "utf8")).toBe(nativeSkill);
    expect(existsSync(join(value.folder, "commands", "release.md"))).toBe(false);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
  });

  it.each([
    { harness: "claude-code", root: ".claude" },
    { harness: "oh-my-pi", root: ".omp/agent" },
  ] as const)("imports both a command and matching command-<id> skill when only $harness is selected", async ({ harness, root }) => {
    const value = fixture([harness]);
    write(join(value.home, root, "commands", "review.md"), "---\ndescription: Review changes\n---\nReview the change.\n");
    write(join(value.home, root, "skills", "command-review", "SKILL.md"), "---\nname: command-review\ndescription: Review style\n---\nFollow the checklist.\n");
    const environment = environmentOf(value);

    await Effect.runPromise(Effect.gen(function*() {
      const plan = yield* planSourceFolder({
        folder: value.folder, environment, harnesses: [harness], imports: { kind: "all" },
      });
      expect(plan.imports.collisions).toEqual([]);
      for (const item of plan.items) {
        if (item.kind === "folder-scaffold") yield* executeFolderScaffold(item);
        if (item.kind === "harness-import") yield* executeHarnessImport(item, environment);
      }
    }).pipe(Effect.provide(layer(value))));

    expect(existsSync(join(value.folder, "commands", "review.md"))).toBe(true);
    expect(existsSync(join(value.folder, "skills", "command-review", "SKILL.md"))).toBe(true);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
  });

  it("reports a local command override conflict and skips its previously projected skill", async () => {
    const value = fixture(["codex"], {
      surfaces: { codex: ["instructions", "commands"] },
    });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(takeoverRows(value)).toContainEqual(expect.objectContaining({ harness: "codex" }));
    const sharedSkills = join(value.home, ".agents", "skills");
    const generated = join(sharedSkills, "command-ship", "SKILL.md");
    const publishedSkill = readFileSync(generated, "utf8");
    expect(publishedSkill).toContain("Ship the change.");
    const nativeSkill = "---\nname: command-review\ndescription: Review changes\n---\nRead the diff.\n";
    write(join(value.home, ".kimi-code", "skills", "command-review", "SKILL.md"), nativeSkill);
    write(join(value.home, ".kimi-code", "skills", "command-ship", "SKILL.md"),
      "---\nname: command-ship\ndescription: Native shipping skill\n---\nRead the native shipping guide.\n");
    const environment = environmentOf(value);
    write(join(value.folder, "local", "commands", "ship.md"), "---\ndescription: Local procedure\n---\nFollow the machine-local procedure.\n");
    expect(readFileSync(generated, "utf8")).toBe(publishedSkill);

    await Effect.runPromise(Effect.gen(function*() {
      const input = { folder: value.folder, environment, harnesses: ["codex", "kimi"] };
      const review = yield* planSourceFolder({ ...input, imports: { kind: "all" } });
      expect(review.imports.offered.map((candidate) => candidate.target)).toEqual(["skills/command-review", "skills/command-ship"]);
      expect(review.imports.collisions).toEqual([{
        kind: "projected-skill", target: "skills/command-ship", folderItems: ["local/commands/ship.md"],
        candidates: [{ id: "kimi/skills/command-ship", source: "kimi", path: "~/.kimi-code/skills/command-ship" }],
      }]);
      expect(review.imports.skipped).toContainEqual({
        source: "agents", path: "~/.agents/skills/command-ship", reason: "Canonfig already projected this skill.",
      });
      const plan = yield* planSourceFolder({
        ...input, imports: { kind: "some", requested: ["kimi/skills/command-review"] },
      });
      expect(plan.imports.collisions).toEqual([]);
      for (const item of plan.items) {
        if (item.kind === "folder-scaffold") yield* executeFolderScaffold(item);
        if (item.kind === "harness-import") yield* executeHarnessImport(item, environment);
      }
    }).pipe(Effect.provide(layer(value))));

    expect(readFileSync(join(value.folder, "skills", "command-review", "SKILL.md"), "utf8")).toBe(nativeSkill);
    expect(existsSync(join(value.folder, "skills", "command-ship"))).toBe(false);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(generated, "utf8")).toContain("Follow the machine-local procedure.");
  });

  it.each([
    { kind: "a local command", id: "inspect", change: "none" },
    { kind: "a local command shadowing a published command", id: "ship", change: "none" },
    { kind: "a local command edited since sync", id: "inspect", change: "edit" },
    { kind: "a local command deleted since sync", id: "inspect", change: "delete" },
  ])("skips skills projected from $kind during Source setup", async ({ id, change }) => {
    const value = fixture(["codex"], {
      surfaces: { codex: ["instructions", "commands", "skills"] },
    });
    const command = join(value.folder, "local", "commands", `${id}.md`);
    const localSkill = "private-guide";
    write(join(value.folder, "local", "skills", localSkill, "SKILL.md"),
      "---\nname: private-guide\ndescription: Machine-local guide\n---\nRead the private guide.\n");
    write(command, "---\ndescription: Local procedure\n---\nFollow the machine-local procedure.\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const skill = `command-${id}`;
    const generated = join(value.home, ".agents", "skills", skill, "SKILL.md");
    expect(readFileSync(generated, "utf8")).toContain("Follow the machine-local procedure.");
    if (change === "edit") write(command, "---\ndescription: Revised procedure\n---\nFollow the revised procedure.\n");
    if (change === "delete") rmSync(command);

    const environment = environmentOf(value);
    await Effect.runPromise(Effect.gen(function*() {
      const plan = yield* planSourceFolder({
        folder: value.folder, environment, harnesses: ["codex", "kimi"], imports: { kind: "all" },
      });
      expect(plan.imports.offered).toEqual([]);
      for (const projected of [skill, localSkill]) {
        expect(plan.imports.skipped).toContainEqual({
          source: "agents", path: `~/.agents/skills/${projected}`, reason: "Canonfig already projected this skill.",
        });
      }
      for (const item of plan.items) {
        if (item.kind === "folder-scaffold") yield* executeFolderScaffold(item);
        if (item.kind === "harness-import") yield* executeHarnessImport(item, environment);
      }
    }).pipe(Effect.provide(layer(value))));

    expect(existsSync(join(value.folder, "skills", skill))).toBe(false);
    expect(existsSync(join(value.folder, "skills", localSkill))).toBe(false);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    if (change === "edit") expect(readFileSync(generated, "utf8")).toContain("Follow the revised procedure.");
    if (change === "delete") expect(existsSync(generated)).toBe(false);
  });

  it("projects Cursor and Grok commands only to their native directories", async () => {
    const value = fixture(["cursor", "grok-build"], { surfaces: { cursor: ["commands"], "grok-build": ["commands"] } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(value.home, ".cursor", "commands", "ship.md"), "utf8")).toBe("Ship the change.\n");
    expect(readFileSync(join(value.home, ".grok", "commands", "ship.md"), "utf8")).toBe("---\ndescription: Ship it\n---\nShip the change.\n");
    expect(existsSync(join(value.home, ".agents", "skills"))).toBe(false);
  });

  it("refuses commands whose IDs normalize to the same private skill name", async () => {
    const value = fixture(["hermes"], { surfaces: { hermes: ["commands"] } });
    for (const id of ["review-pr", "review_PR"]) {
      write(join(value.folder, "commands", `${id}.md`), "---\ndescription: Review the PR\n---\nCheck the changes.\n");
    }
    await expect(sync(value, "plan")).rejects.toThrow(/both project to skill 'command-review-pr' in hermes/u);
  });

  it("refuses a surface selection for a harness that is not listed", async () => {
    const value = fixture(["codex"], { surfaces: { "claude-code": ["mcp"] } });
    await expect(sync(value, "plan")).rejects.toThrow(/surfaces names claude-code/u);
  });

  it("refuses a category the harness cannot take", async () => {
    const value = fixture(["codex", "hermes"], { surfaces: { hermes: ["mcp", "rules"] } });
    await expect(sync(value, "plan")).rejects.toThrow("surfaces.hermes: Hermes Agent does not support rules; it supports skills, commands, hooks, mcp");
  });

  it("protects drift when a revision replaces every owned config key", async () => {
    const value = fixture(["codex"], { mcp: {}, settings: { codex: { model: "managed" } } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const config = join(value.home, ".codex", "config.toml");
    const original = readFileSync(config, "utf8");
    const edited = original.replace('"managed"', '"local-choice"');
    write(config, edited);
    editFolderConfig(value, { settings: { codex: { approval_policy: "on-request" } } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(config, "utf8")).toBe(edited);
    expect(appliedRecord(value, "harness:codex:config")?.ownedKeys).toEqual(["model"]);
    write(config, original);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(config, "utf8")).toContain('approval_policy = "on-request"');
    expect(readFileSync(config, "utf8")).not.toContain("model =");
    expect(appliedRecord(value, "harness:codex:config")?.ownedKeys).toEqual(["approval_policy"]);
  });

  it("keeps hook runtime until a drifted active plugin can be rewritten", async () => {
    const value = fixture(["amp"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const plugin = join(value.home, ".config", "amp", "plugins", "canonfig.ts");
    const original = readFileSync(plugin, "utf8");
    const edited = `${original}\n// Local edit\n`;
    write(plugin, edited);
    editFolderConfig(value, { hooks: [] });
    const runtime = join(value.folder, ".runtime");
    const before = tree(runtime);
    const held = (await sync(value, "apply")).outcome;
    expect(held).toMatchObject({ outcome: "FollowerDrift", conflicts: [expect.objectContaining({ target: plugin })] });
    // The runtime waits for the plugin, which is the only thing to settle.
    expect("actions" in held ? held.actions : undefined).toBeUndefined();
    expect(readFileSync(plugin, "utf8")).toBe(edited);
    expect(tree(runtime)).toEqual(before);
    write(plugin, original);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(plugin, "utf8")).not.toContain('runCanonfig("format"');
    expect(tree(runtime)).toEqual(new Map());
  });

  it("reports only the held file while an old hook runtime waits for it", async () => {
    const value = fixture(["codex"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const runtime = join(value.folder, ".runtime");
    const old = [...tree(runtime).keys()];
    const config = join(value.home, ".codex", "config.toml");
    const synced = readFileSync(config, "utf8");
    write(config, synced.replace(/command = "[^"]*"/u, 'command = "local-edit"'));
    editFolderConfig(value, { hooks: [{ id: "new-format", event: "after_tool", run: ["hooks/format.sh"], timeoutMs: 5000 }] });
    const { outcome } = await sync(value, "apply");
    expect(outcome).toMatchObject({ outcome: "FollowerDrift", conflicts: [expect.objectContaining({ target: config })] });
    expect("actions" in outcome ? outcome.actions : undefined).toBeUndefined();
    expect([...tree(runtime).keys()]).toEqual(expect.arrayContaining(old));
    write(config, synced);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect([...tree(runtime).keys()].filter((path) => old.includes(path))).toEqual([]);
  });

  it("keeps restored shared skills across the next sync", async () => {
    const value = fixture(["codex"]);
    rmSync(join(value.folder, "skills"), { recursive: true });
    const original = join(value.home, ".agents", "skills", "personal", "SKILL.md");
    write(original, "Personal skill before takeover\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    write(join(value.folder, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy\n---\nDeploy safely.\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const snapshot = snapshots(value).at(-1)!;
    const restored = await restore(value, snapshot);
    expect(restored.outcome).toMatchObject({ outcome: "Converged" });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(original, "utf8")).toBe("Personal skill before takeover\n");
    expect(existsSync(join(value.home, ".agents", "skills", "deploy"))).toBe(false);
    expect(appliedRecord(value, "harness:agents:skills")).toBeUndefined();
  });

  it("retains runtime files referenced by an excluded harness after hooks are removed", async () => {
    const value = fixture(["amp"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const plugin = join(value.home, ".config", "amp", "plugins", "canonfig.ts");
    const runner = runtimePath(value, "hook-runner.");
    const registry = runtimePath(value, "hooks.");
    const before = [plugin, runner, registry].map((path) => readFileSync(path, "utf8"));
    write(join(value.folder, "local", "local.jsonc"), JSON.stringify({ exclusions: { harnesses: ["amp"] } }));
    editFolderConfig(value, { hooks: [] });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect([plugin, runner, registry].map((path) => readFileSync(path, "utf8"))).toEqual(before);
  });

  it("installs hook runtime before a plugin when a later harness needs human action", async () => {
    const value = fixture(["amp", "claude-code"]);
    write(join(value.home, ".claude.json"), "{ invalid JSON\n");
    const result = await sync(value, "apply", true);
    expect(readFileSync(join(value.home, ".claude.json"), "utf8")).toBe("{ invalid JSON\n");
    expect(result.outcome).toMatchObject({ outcome: "HumanActionRequired" });
    expect(existsSync(join(value.home, ".config", "amp", "plugins", "canonfig.ts"))).toBe(true);
    expect(readFileSync(runtimePath(value, "hook-runner."), "utf8")).toContain("spawnSync");
    expect(JSON.parse(readFileSync(runtimePath(value, "hooks."), "utf8")))
      .toMatchObject({ version: 1, hooks: [{ id: "format", event: "after_tool" }] });
  });

  it("refuses to redirect an owned Amp config when another alternative appears", async () => {
    const value = fixture(["amp"]);
    const original = join(value.home, ".config", "amp", "settings.jsonc");
    const alternate = join(value.home, ".config", "amp", "settings.json");
    write(original, "{}\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const managed = readFileSync(original, "utf8");
    write(alternate, "{}\n");
    const failure = await syncFailure(value);
    expect(failure._tag).toBe("ProjectionHumanActionError");
    expect(failure.message).toContain("settings.jsonc");
    expect(readFileSync(original, "utf8")).toBe(managed);
    expect(readFileSync(alternate, "utf8")).toBe("{}\n");
  });

  it("rejects Amp plugin surfaces outside home before taking over any files", async () => {
    const value = fixture(["amp"]);
    const external = join(dirname(value.home), "external-config");
    value.environment.XDG_CONFIG_HOME = external;
    const failure = await syncFailure(value);
    expect(failure._tag).toBe("ProjectionHumanActionError");
    expect(failure.message).toContain("outside the home directory");
    expect(snapshots(value)).toEqual([]);
    expect(existsSync(external)).toBe(false);
    expect(existsSync(join(value.home, ".config", "amp", "AGENTS.md"))).toBe(false);
  });

  it("projects every harness, keeps never-touch state byte-identical, and restores the takeover snapshot", async () => {
    const value = fixture(TARGET_IDS);
    const neverTouch = await seedNeverTouch(value);
    expect(neverTouch.length).toBeGreaterThan(30);
    write(join(value.home, ".claude.json"), `${JSON.stringify(claudeJson, undefined, 2)}\n`);
    write(join(value.home, ".claude", "CLAUDE.md"), "old instructions\n");
    write(join(value.home, ".claude", "skills", "old-skill", "SKILL.md"), "---\nname: old-skill\ndescription: old\n---\nOld.\n");
    write(join(value.home, ".codex", "config.toml"), "# my codex settings\nmodel = \"o3\"\n\n[mcp_servers.old]\ncommand = \"old\"\n");
    const before = Object.fromEntries(neverTouch.map((path) => [path, readFileSync(path, "utf8")]));
    const claudeBefore = tree(join(value.home, ".claude"));
    const codexConfigBefore = readFileSync(join(value.home, ".codex", "config.toml"), "utf8");

    const plan = await sync(value, "plan");
    expect(plan.takeovers.map((entry) => entry.harness).sort()).toEqual([...TARGET_IDS, "agents"].sort());
    expect(plan.takeovers.every((entry) => entry.backup === "takeover snapshot")).toBe(true);
    expect(snapshots(value)).toEqual([]);

    const applied = await sync(value, "apply");
    expect(applied.outcome).toMatchObject({ outcome: "Converged" });
    expect(snapshots(value)).toHaveLength(1);
    expect(readFileSync(join(value.home, ".claude", "CLAUDE.md"), "utf8")).toContain("Prefer small diffs.");
    expect(existsSync(join(value.home, ".claude", "skills", "old-skill"))).toBe(false);
    expect(existsSync(join(value.home, ".agents", "skills", "deploy", "SKILL.md"))).toBe(true);
    expect(statSync(join(value.home, ".agents", "skills", "deploy", "scripts", "run.sh")).mode & 0o100).toBe(0o100);
    const projectedClaude = JSON.parse(readFileSync(join(value.home, ".claude.json"), "utf8"));
    expect(Object.keys(projectedClaude.mcpServers).sort()).toEqual(["docs", "git"]);
    expect(projectedClaude.oauthAccount).toEqual(claudeJson.oauthAccount);
    expect(projectedClaude.projects).toEqual(claudeJson.projects);
    const codexConfig = parseToml(readFileSync(join(value.home, ".codex", "config.toml"), "utf8"));
    expect(codexConfig.model).toBe("o3");
    expect(Object.keys(codexConfig.mcp_servers ?? {}).sort()).toEqual(["docs", "git"]);
    expect(readFileSync(runtimePath(value, "hook-runner."), "utf8")).toContain("spawnSync");
    for (const path of neverTouch) expect(readFileSync(path, "utf8"), path).toBe(before[path]);

    const again = await sync(value, "apply");
    expect(again.outcome).toMatchObject({ outcome: "Converged" });
    expect(again.takeovers).toEqual([]);
    expect(snapshots(value)).toHaveLength(1);

    const restored = await restore(value);
    expect(restored.outcome).toMatchObject({ outcome: "Converged" });
    // Files Canonfig created are removed again; a settings file it created
    // keeps only the keys Canonfig did not own (none here).
    const claudeAfter = tree(join(value.home, ".claude"));
    const settings = claudeAfter.get("settings.json");
    claudeAfter.delete("settings.json");
    expect(claudeAfter).toEqual(claudeBefore);
    expect(settings === undefined || JSON.parse(settings).hooks === undefined).toBe(true);
    expect(readFileSync(join(value.home, ".codex", "config.toml"), "utf8")).toBe(codexConfigBefore);
    expect(JSON.parse(readFileSync(join(value.home, ".claude.json"), "utf8"))).toEqual(claudeJson);
    expect(existsSync(join(value.home, ".agents", "skills", "deploy"))).toBe(false);
    for (const path of neverTouch) expect(readFileSync(path, "utf8"), path).toBe(before[path]);
    expect(takeoverRows(value)).toEqual([]);
    const local = JSON.parse(readFileSync(join(value.folder, "local", "local.jsonc"), "utf8"));
    expect([...local.exclusions.harnesses].sort()).toEqual([...TARGET_IDS].sort());

    const afterRestore = await sync(value, "plan");
    expect(afterRestore.takeovers).toEqual([]);
    // Only the Canonfig-owned hook runner remains planned; no harness is touched.
    expect(afterRestore.plan.actions.every((action) => action.resource.startsWith("runtime:"))).toBe(true);
  }, 120_000);

  it("keeps only the owned keys of ~/.claude.json in the takeover snapshot", async () => {
    const value = fixture(["claude-code"]);
    write(join(value.home, ".claude.json"), `${JSON.stringify(claudeJson, undefined, 2)}\n`);
    await sync(value, "apply");
    const [id] = snapshots(value);
    const snapshot = join(value.folder, ".backups", id!);
    const manifest = JSON.parse(readFileSync(join(snapshot, "manifest.json"), "utf8"));
    expect(takeoverRows(value)).toContainEqual(expect.objectContaining({
      harness: "claude-code",
      surface: "mcp#mcpServers",
      phase: "Owned",
    }));
    const claudeEntries = manifest.entries.filter((entry: { target: string }) => entry.target === join(value.home, ".claude.json"));
    expect(claudeEntries.map((entry: { kind: string; key: string }) => [entry.kind, entry.key])).toEqual([["config", "mcpServers"]]);
    expect(JSON.parse(readFileSync(join(snapshot, "claude-code", "keys.json"), "utf8"))).toEqual({
      [join(value.home, ".claude.json")]: { mcpServers: claudeJson.mcpServers },
    });
    const copied = tree(snapshot);
    expect([...copied.keys()].some((path) => path.endsWith(".claude.json"))).toBe(false);
    expect([...copied.values()].some((content) => content.includes("accountUuid"))).toBe(false);
    expect(statSync(snapshot).mode & 0o777).toBe(0o700);
    expect(statSync(join(snapshot, "manifest.json")).mode & 0o777).toBe(0o600);
  }, 60_000);

  it("keeps the first takeover snapshot and the four most recent", async () => {
    const order: ReadonlyArray<TargetId> = ["claude-code", "codex", "opencode", "qwen", "kilo", "cursor"];
    const value = fixture([]);
    for (let index = 1; index <= order.length; index += 1) {
      write(join(value.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: order.slice(0, index) }));
      const result = await sync(value, "apply");
      expect(result.outcome).toMatchObject({ outcome: "Converged" });
    }
    const kept = snapshots(value);
    expect(kept).toHaveLength(5);
    const harnessesOf = (id: string) => JSON.parse(readFileSync(join(value.folder, ".backups", id, "manifest.json"), "utf8"))
      .entries.map((entry: { harness: string }) => entry.harness);
    expect(harnessesOf(kept[0]!)).toContain("claude-code");
    expect(harnessesOf(kept[1]!)).not.toContain("codex");
    expect(harnessesOf(kept[4]!)).toContain("cursor");
  }, 120_000);

  it("keeps takeover snapshots for applied surfaces and releases unapplied ones when a run fails partway", async () => {
    const value = fixture(["claude-code", "qwen"], { settings: { qwen: { "general.vimMode": true } } });
    const instructions = join(value.home, ".claude", "CLAUDE.md");
    write(instructions, "old instructions\n");
    write(join(value.home, ".qwen", "settings.json"), "{ \"general\": \"not an object\" }\n");
    const result = await sync(value, "apply");
    expect(result.outcome).toMatchObject({ outcome: "Failed" });
    expect(readFileSync(join(value.home, ".qwen", "settings.json"), "utf8")).toBe("{ \"general\": \"not an object\" }\n");
    expect(takeoverRows(value).some((row) => row.harness === "qwen" && row.surface === "settings")).toBe(false);
    expect(snapshots(value)).toHaveLength(1);
    const snapshot = snapshots(value)[0]!;
    expect(readFileSync(join(value.folder, ".backups", snapshot, "claude-code", "files", ".claude", "CLAUDE.md"), "utf8"))
      .toBe("old instructions\n");
    expect((await restore(value, snapshot)).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(instructions, "utf8")).toBe("old instructions\n");
  }, 60_000);

  it.each([false, true])("updates skills with generated Python caches (append-local: %s)", async (appendLocal) => {
    const value = fixture(["claude-code"], appendLocal ? { local: { appendLocal: ["skills"] } } : {});
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const target = join(value.home, ".claude", "skills", "deploy");
    const artifacts = [
      join(target, "scripts", "__pycache__", "helper.cpython-311.pyc"),
      join(target, "scripts", "helper.pyc"),
      join(target, "scripts", "helper.pyo"),
      join(target, ".DS_Store"),
    ];
    for (const path of artifacts) write(path, "generated");
    write(join(value.folder, "skills", "deploy", "scripts", "run.sh"), "#!/bin/sh\necho updated\n", 0o755);

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(target, "scripts", "run.sh"), "utf8")).toContain("echo updated");
    for (const path of artifacts) expect(readFileSync(path, "utf8")).toBe("generated");
    expect((await sync(value, "plan")).plan.actions.every((action) => action.kind === "no-op")).toBe(true);
    const record = appliedRecord(value, "harness:claude-code:skills");
    expect(record?.ownership).toBe("DirectoryEntries");
    if (record?.ownership !== "DirectoryEntries") throw new Error("missing skill ownership");
    expect(record.ownedFiles.map((file) => file.path).sort()).toEqual([
      "deploy",
      "deploy/SKILL.md",
      "deploy/scripts",
      "deploy/scripts/run.sh",
    ]);

    write(join(target, "scripts", "__pycache__", "notes.txt"), "local notes");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
  });

  it.each([
    { harness: "claude-code", root: ".claude" },
    { harness: "hermes", root: ".hermes" },
  ] as const)("preserves a skill-root Python cache on $harness", async ({ harness, root }) => {
    const value = fixture([harness]);
    const module = join("skills", "deploy", "helper.py");
    write(join(value.folder, module), "version = 1\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const cache = join(value.home, root, "skills", "deploy", "__pycache__", "helper.cpython-311.pyc");
    write(cache, "generated bytecode");
    write(join(value.folder, module), "version = 2\n");

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(value.home, root, module), "utf8")).toBe("version = 2\n");
    expect(readFileSync(cache, "utf8")).toBe("generated bytecode");
  });

  it.each(["remove", "replace"] as const)("can %s a skill's cached script directory", async (operation) => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const scripts = join(value.home, ".claude", "skills", "deploy", "scripts");
    const source = join(value.folder, "skills", "deploy", "scripts");
    write(join(scripts, "__pycache__", "helper.pyc"), "generated bytecode");
    write(join(scripts, ".DS_Store"), "generated metadata");

    rmSync(source, { recursive: true });
    if (operation === "replace") write(source, "replacement");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    if (operation === "replace") expect(readFileSync(scripts, "utf8")).toBe("replacement");
    else expect(existsSync(scripts)).toBe(false);
  });

  it.each([false, true])("restores a cached skill (append-local: %s)", async (appendLocal) => {
    const value = fixture(["claude-code"], appendLocal ? { local: { appendLocal: ["skills"] } } : {});
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const skill = join(value.home, ".claude", "skills", "deploy");
    write(join(skill, "scripts", "__pycache__", "helper.pyc"), "generated bytecode");

    expect((await restore(value)).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(skill)).toBe(false);
  });

  it("ignores artifacts in a projected files/ tree and reports unmanaged files", async () => {
    const value = fixture(["claude-code"], {
      resources: { notes: { kind: "directory", target: "~/notes", source: "files/notes" } },
    });
    const source = join(value.folder, "files", "notes", "readme.md");
    write(source, "Source notes");
    write(join(value.folder, "files", "notes", ".DS_Store"), "source metadata");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });

    const target = join(value.home, "notes");
    const finderMetadata = join(target, ".DS_Store");
    expect(existsSync(finderMetadata)).toBe(false);
    write(finderMetadata, "local metadata");
    write(join(target, "__pycache__", "helper.pyc"), "local bytecode");
    write(source, "Updated notes");
    const local = join(target, "local.md");
    write(local, "Local notes");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(local, "utf8")).toBe("Local notes");

    rmSync(local);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(target, "readme.md"), "utf8")).toBe("Updated notes");
    expect(readFileSync(finderMetadata, "utf8")).toBe("local metadata");
  });

  it("protects an explicitly declared bytecode file from local edits", async () => {
    const value = fixture(["claude-code"], {
      resources: { bytecode: { kind: "file", target: "~/helper.pyc", source: "files/helper.pyc" } },
    });
    write(join(value.folder, "files", "helper.pyc"), "managed bytecode");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const target = join(value.home, "helper.pyc");
    expect(readFileSync(target, "utf8")).toBe("managed bytecode");
    write(target, "local edit");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
  });

  it("reports a symlink inside a Python cache as drift without following it", async () => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const outside = join(value.home, "outside.pyc");
    write(outside, "untouched");
    const cache = join(value.home, ".claude", "skills", "deploy", "__pycache__");
    mkdirSync(cache);
    symlinkSync(outside, join(cache, "helper.pyc"));
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("reports a foreign skill added after takeover as drift and keeps it", async () => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const foreign = join(value.home, ".claude", "skills", "foreign", "SKILL.md");
    write(foreign, "---\nname: foreign\ndescription: mine\n---\nMine.\n");
    const result = await sync(value, "apply");
    expect(result.outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(JSON.stringify(result.outcome)).toContain(join(value.home, ".claude", "skills"));
    expect(readFileSync(foreign, "utf8")).toContain("Mine.");
    const refused = await Effect.runPromise(restoreLocal(value.statePath, undefined, localProjectionFollower).pipe(Effect.flip, Effect.provide(layer(value))));
    expect(refused._tag).toBe("ProjectionHumanActionError");
    expect(readFileSync(foreign, "utf8")).toContain("Mine.");
  }, 60_000);

  it("stops with Human Action Required when CODEX_HOME moves after takeover", async () => {
    const value = fixture(["codex"]);
    const first = { ...value, environment: { ...value.environment, CODEX_HOME: join(value.home, ".codex-a") } };
    expect((await sync(first, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(join(value.home, ".codex-a", "AGENTS.md"))).toBe(true);
    const moved = { ...value, environment: { ...value.environment, CODEX_HOME: join(value.home, ".codex-b") } };
    const failure = await syncFailure(moved);
    expect(failure._tag).toBe("ProjectionHumanActionError");
    expect(String(failure.message)).toContain(".codex-a");
    expect(existsSync(join(value.home, ".codex-b"))).toBe(false);
  }, 60_000);

  it("takes over without a snapshot under --no-backup or local backups: false", async () => {
    const value = fixture(["claude-code"]);
    const plan = await sync(value, "plan", true);
    expect(plan.takeovers.map((entry) => entry.backup)).toEqual(["no backup", "no backup"].slice(0, plan.takeovers.length));
    expect((await sync(value, "apply", true)).outcome).toMatchObject({ outcome: "Converged" });
    expect(snapshots(value)).toEqual([]);
    expect(takeoverRows(value).every((row) => row.snapshot === null)).toBe(true);

    const local = fixture(["codex"]);
    write(join(local.folder, "local", "local.jsonc"), "{ \"backups\": false }\n");
    expect((await sync(local, "plan")).takeovers.every((entry) => entry.backup === "no backup")).toBe(true);
    expect((await sync(local, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(snapshots(local)).toEqual([]);
  }, 60_000);

  it("restores only the config keys a snapshot captured and keeps later takeovers owned", async () => {
    const value = fixture(["codex"], { settings: { codex: { model: "gpt-5" } } });
    const configPath = join(value.home, ".codex", "config.toml");
    write(configPath, "model = \"o3\"\napproval_policy = \"never\"\n\n[mcp_servers.old]\ncommand = \"old\"\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const [first] = snapshots(value);
    // A later run takes over one more key of the same file, with its own snapshot.
    editFolderConfig(value, { settings: { codex: { model: "gpt-5", approval_policy: "on-request" } } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const [, second] = snapshots(value);
    expect(second).toBeDefined();

    const restored = await restore(value, first);
    expect(restored.outcome).toMatchObject({ outcome: "Converged" });
    const config = parseToml(readFileSync(configPath, "utf8"));
    expect(config.model).toBe("o3");
    expect(config.mcp_servers).toEqual({ old: { command: "old" } });
    expect(config.approval_policy).toBe("on-request");
    expect(appliedRecord(value, "harness:codex:config")?.ownedKeys).toEqual(["approval_policy"]);
    expect(takeoverRows(value).filter((row) => String(row.surface).startsWith("config")).map((row) => row.surface))
      .toEqual(["config#approval_policy"]);

    const beforeSync = readFileSync(configPath, "utf8");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(configPath, "utf8")).toBe(beforeSync);
    expect(appliedRecord(value, "harness:codex:config")?.ownedKeys).toEqual(["approval_policy"]);

    // The kept record matches the file, so the later snapshot restores too.
    expect((await restore(value, second)).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(configPath, "utf8")).toContain("approval_policy = \"never\"");
    expect(appliedRecord(value, "harness:codex:config")).toBeUndefined();
    expect(takeoverRows(value)).toEqual([]);
  }, 60_000);

  it.each([[], ["skills"]])("holds one edited skill and syncs the others in its folder (append-local: %s)", async (...appendLocal) => {
    const skillFile = (name: string, text: string) => `---\nname: ${name}\ndescription: ${name}\n---\n${text}\n`;
    const value = fixture(["claude-code", "codex"], { local: { appendLocal } });
    const canonical = (name: string) => join(value.folder, "skills", name, "SKILL.md");
    const projected = (name: string) => join(value.home, ".claude", "skills", name, "SKILL.md");
    for (const name of ["edited", "updated", "retired"]) write(canonical(name), skillFile(name, "One."));
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });

    write(projected("edited"), skillFile("edited", "Mine."));
    write(canonical("edited"), skillFile("edited", "Two."));
    write(canonical("updated"), skillFile("updated", "Two."));
    write(canonical("added"), skillFile("added", "Two."));
    rmSync(dirname(canonical("retired")), { recursive: true });
    for (const attempt of [1, 2]) {
      const result = await sync(value, "apply");
      expect(result.outcome, `attempt ${attempt}`).toMatchObject({ outcome: "FollowerDrift", conflicts: [{ resource: "harness:claude-code:skills", target: dirname(projected("edited")) }] });
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: "ITEM_HELD", message: expect.stringContaining(dirname(projected("edited"))) }));
      expect(readFileSync(projected("edited"), "utf8")).toBe(skillFile("edited", "Mine."));
      expect(readFileSync(projected("updated"), "utf8")).toBe(skillFile("updated", "Two."));
      expect(readFileSync(projected("added"), "utf8")).toBe(skillFile("added", "Two."));
      expect(existsSync(projected("retired"))).toBe(false);
      // The other harness has nothing to hold.
      expect(readFileSync(join(value.home, ".agents", "skills", "edited", "SKILL.md"), "utf8")).toBe(skillFile("edited", "Two."));
    }
    // Moving the edit away settles it.
    rmSync(dirname(projected("edited")), { recursive: true });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(projected("edited"), "utf8")).toBe(skillFile("edited", "Two."));
  });

  it("holds only the skill that lost a file, and takes a new version that was copied by hand", async () => {
    const skillFile = (name: string, text: string) => `---\nname: ${name}\ndescription: ${name}\n---\n${text}\n`;
    const value = fixture(["claude-code"]);
    const canonical = (path: string) => join(value.folder, "skills", path);
    const projected = (path: string) => join(value.home, ".claude", "skills", path);
    for (const name of ["copied", "updated"]) write(canonical(`${name}/SKILL.md`), skillFile(name, "One."));
    write(canonical("copied/notes.md"), "One.\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    for (const name of ["copied", "updated"]) write(canonical(`${name}/SKILL.md`), skillFile(name, "Two."));
    writeFileSync(projected("copied/SKILL.md"), skillFile("copied", "Two."));
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(projected("updated/SKILL.md"), "utf8")).toBe(skillFile("updated", "Two."));

    rmSync(projected("copied/notes.md"));
    write(canonical("updated/SKILL.md"), skillFile("updated", "Three."));
    const result = await sync(value, "apply");
    expect(result.outcome).toMatchObject({ outcome: "FollowerDrift", conflicts: [{ target: projected("copied") }] });
    expect(existsSync(projected("copied/notes.md"))).toBe(false);
    expect(readFileSync(projected("updated/SKILL.md"), "utf8")).toBe(skillFile("updated", "Three."));
  });

  it("holds what the machine put in a skills folder, links included, and syncs the rest", async () => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const skills = join(value.home, ".claude", "skills");
    write(join(value.home, "work", "mine", "SKILL.md"), "---\nname: mine\ndescription: mine\n---\nMine.\n");
    symlinkSync(join(value.home, "work", "mine"), join(skills, "mine"), "dir");
    write(join(skills, "notes.txt"), "Note to self.\n");
    const deploy = join(value.folder, "skills", "deploy", "SKILL.md");
    write(deploy, `${readFileSync(deploy, "utf8")}Newer.\n`);
    const result = await sync(value, "apply");
    expect(result.outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(result.outcome.outcome === "FollowerDrift" && result.outcome.conflicts.map(({ target }) => target).sort()).toEqual([join(skills, "mine"), join(skills, "notes.txt")]);
    expect(readFileSync(join(skills, "deploy", "SKILL.md"), "utf8")).toContain("Newer.");
    expect(readlinkSync(join(skills, "mine"))).toBe(join(value.home, "work", "mine"));
    expect(readFileSync(join(skills, "notes.txt"), "utf8")).toBe("Note to self.\n");
  });

  it("lists held items and goes back to the synced version of each kind", async () => {
    const value = fixture(["claude-code", "codex", "hermes"], { settings: { codex: { model: "managed" } } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const run = <A, E>(effect: Effect.Effect<A, E, StateRepository | MachineState>) => Effect.runPromise(effect.pipe(Effect.provide(layer(value))));
    const drop = (path: string) => run(dropHeldItem({ folder: value.folder, statePath: value.statePath, scope: "local" }, path));
    expect(await run(listHeldItems)).toEqual([]);

    const edits = new Map([
      ["~/.claude/CLAUDE.md", ".claude/CLAUDE.md"],
      ["~/.claude/agents/reviewer.md", ".claude/agents/reviewer.md"],
      ["~/.claude/skills/deploy", ".claude/skills/deploy/SKILL.md"],
      ["~/.hermes/skills/deploy", ".hermes/skills/deploy/SKILL.md"],
    ].map(([item, file]) => [item!, join(value.home, file!)] as const));
    const synced = new Map([...edits].map(([item, file]) => [item, readFileSync(file, "utf8")]));
    for (const file of edits.values()) write(file, `${readFileSync(file, "utf8")}Mine.\n`);
    const config = join(value.home, ".codex", "config.toml");
    write(config, `personality = "calm"\n${readFileSync(config, "utf8").replace('"managed"', '"mine"')}`);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    const held = await run(listHeldItems);
    expect(held.map(({ path }) => path).sort()).toEqual([...edits.keys(), "~/.codex/config.toml"].sort());
    expect(held.every(({ droppable }) => droppable)).toBe(true);
    // Putting an item back by hand settles it before any sync.
    for (const [item, file] of edits) {
      const mine = readFileSync(file, "utf8");
      writeFileSync(file, synced.get(item)!);
      expect((await run(listHeldItems)).map(({ path }) => path), item).not.toContain(item);
      await expect(drop(item)).rejects.toThrow("not held");
      writeFileSync(file, mine);
    }
    expect(await run(listHeldItems)).toHaveLength(edits.size + 1);

    for (const [item, file] of edits) {
      const { backup } = await drop(item);
      expect(readFileSync(item.includes("/skills/") ? join(backup, "SKILL.md") : backup, "utf8")).toContain("Mine.");
      expect(existsSync(file)).toBe(false);
    }
    const { backup } = await drop(config);
    expect(readFileSync(backup, "utf8")).toContain('model = "mine"');
    expect(readFileSync(config, "utf8")).toContain('personality = "calm"');
    expect(await run(listHeldItems)).toEqual([]);
    await expect(drop("~/.claude/CLAUDE.md")).rejects.toThrow("not held");

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    for (const [item, file] of edits) expect(readFileSync(file, "utf8"), item).toBe(synced.get(item));
    expect(readFileSync(config, "utf8")).toContain('model = "managed"');
    expect(readFileSync(config, "utf8")).toContain('personality = "calm"');
  });

  it("goes back to the synced keys of a config file without touching the machine's part of it", async () => {
    const value = fixture(["codex"], { mcp: { docs: { transport: "stdio", command: "docs-server" } } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const run = <A, E>(effect: Effect.Effect<A, E, StateRepository | MachineState>) => Effect.runPromise(effect.pipe(Effect.provide(layer(value))));
    const target = { folder: value.folder, statePath: value.statePath, scope: "local" } as const;
    const config = join(value.home, ".codex", "config.toml");
    const node = '\n[mcp_servers.node_repl]\ncommand = "node-repl"\n';
    write(config, readFileSync(config, "utf8").replace('"docs-server"', '"mine"') + node);
    const edited = readFileSync(config, "utf8");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });

    // A file that no longer parses still waits, but nothing can be taken out of it.
    write(config, `${edited}\ntoken = "sk-never-shown"\n[broken`);
    const broken = await run(listHeldItems);
    expect(broken).toMatchObject([{ path: "~/.codex/config.toml", droppable: false, reason: expect.stringContaining("cannot be read as TOML") }]);
    // A parser quotes the lines around the fault.
    expect(JSON.stringify(broken)).not.toContain("sk-never-shown");
    write(config, edited);
    const [item] = await run(listHeldItems);
    await expect(run(dropHeldItem(target, item!.path, "another"))).rejects.toThrow("newer sync");
    const { backup } = await run(dropHeldItem(target, item!.path, item!.digest));
    expect(readFileSync(backup, "utf8")).toBe(edited);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(backup)).mode & 0o777).toBe(0o700);
    // The harness's file is left to sync, which holds it again if its values change first.
    expect(readFileSync(config, "utf8")).toBe(edited);
    expect(await run(listHeldItems)).toEqual([]);
    write(config, edited.replace('"mine"', '"mine-again"'));
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(config, "utf8")).toContain("mine-again");
    const [again] = await run(listHeldItems);
    // A linked config is someone's own arrangement.
    const linked = join(value.home, "dotfiles.toml");
    renameSync(config, linked);
    symlinkSync(linked, config);
    expect(await run(listHeldItems)).toMatchObject([{ droppable: false, reason: expect.stringContaining("not a regular file") }]);
    await expect(run(dropHeldItem(target, again!.path))).rejects.toThrow("no synced version");
    rmSync(config);
    renameSync(linked, config);
    await run(dropHeldItem(target, again!.path));
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(config, "utf8")).toContain("docs-server");
    expect(readFileSync(config, "utf8")).toContain("node-repl");
  });

  it("makes a write wait for a held item behind one that needs no change", async () => {
    const value = fixture(["claude-code"]);
    const path = (name: string) => join(value.home, "chain", name);
    const apply = (contents: Readonly<Record<string, string>>) => Effect.runPromise(Effect.gen(function*() {
      const id = (name: string) => Schema.decodeUnknownSync(ResourceId)(`resources:${name}`);
      const names = Object.keys(contents);
      const built = names.map((name, index) => {
        const item = fileResource(id(name), path(name), "replace-if-unmodified", new TextEncoder().encode(contents[name]), false);
        return { ...item, resource: { ...item.resource, dependsOn: index === 0 ? [] : [id(names[index - 1]!)] } };
      });
      const appliedResources = yield* (yield* StateRepository).loadAppliedResources(localProjectionFollower);
      const planned = yield* planBuilt({ follower: localProjectionFollower, origin: "folder", originDigest: "a".repeat(64), built, retired: [], appliedResources, hold: { kept: [] } });
      yield* (yield* StateRepository).recordLocalRevision(planned.revision, new Date().toISOString());
      return yield* runSynchronization({ id: Schema.decodeUnknownSync(RunId)(`run-${contents.first}-${contents.last}`), ...planned });
    }).pipe(Effect.provide(layer(value))));
    expect(await apply({ first: "one", middle: "same", last: "one" })).toMatchObject({ outcome: "Converged" });
    write(path("first"), "mine");
    expect(await apply({ first: "two", middle: "same", last: "two" })).toMatchObject({
      outcome: "FollowerDrift", conflicts: [{ target: path("first") }], actions: [{ resource: "resources:last", target: path("last") }],
    });
    expect(readFileSync(path("last"), "utf8")).toBe("one");
  });

  it("still lists what it held when a later write fails", async () => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const agent = join(value.home, ".claude", "agents", "reviewer.md");
    write(agent, "Mine.\n");
    chmodSync(join(value.home, ".claude"), 0o500);
    write(join(value.folder, "AGENTS.md"), "Newer.\n");
    const failed = await sync(value, "apply").finally(() => chmodSync(join(value.home, ".claude"), 0o700));
    expect(failed.outcome).toMatchObject({ outcome: "Failed" });
    expect(await Effect.runPromise(listHeldItems.pipe(Effect.provide(layer(value))))).toMatchObject([{ path: "~/.claude/agents/reviewer.md" }]);
  });

  it("lists a file it holds because it can no longer share it", async () => {
    const value = fixture(["claude-code"], { local: { appendLocal: ["instructions"] } });
    const file = join(value.home, ".claude", "CLAUDE.md");
    write(file, "Only mine.\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    editFolderConfig(value, { local: {} });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "HumanActionRequired" });
    const held = await Effect.runPromise(listHeldItems.pipe(Effect.provide(layer(value))));
    expect(held).toMatchObject([{ path: "~/.claude/CLAUDE.md", droppable: false, reason: expect.stringContaining("own text") }]);
  });

  it("keeps listing an item whose permissions or kind changed", async () => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const listed = async () => (await Effect.runPromise(listHeldItems.pipe(Effect.provide(layer(value))))).map(({ path }) => path);
    const instructions = join(value.home, ".claude", "CLAUDE.md");
    const agent = join(value.home, ".claude", "agents", "reviewer.md");
    const skill = join(value.home, ".claude", "skills", "deploy");
    const text = readFileSync(instructions, "utf8");
    chmodSync(agent, 0o644);
    chmodSync(skill, 0o755);
    rmSync(instructions);
    // Nothing writes to the pipe, so reading it would never end.
    execFileSync("mkfifo", [instructions]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect((await listed()).sort()).toEqual(["~/.claude/CLAUDE.md", "~/.claude/agents/reviewer.md", "~/.claude/skills/deploy"]);
    chmodSync(agent, 0o600);
    chmodSync(skill, 0o700);
    rmSync(instructions);
    writeFileSync(instructions, text, { mode: 0o600 });
    expect(await listed()).toEqual([]);
  });

  it("does not offer to drop a shared instructions file, which also holds the machine's own text", async () => {
    const value = fixture(["claude-code"], { local: { appendLocal: ["instructions"] } });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const file = join(value.home, ".claude", "CLAUDE.md");
    write(file, `${readFileSync(file, "utf8").replace("Prefer small diffs.", "Prefer big diffs.")}\nOnly mine.\n`);
    const edited = readFileSync(file, "utf8");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    const run = <A, E>(effect: Effect.Effect<A, E, StateRepository | MachineState>) => Effect.runPromise(effect.pipe(Effect.provide(layer(value))));
    expect(await run(listHeldItems)).toMatchObject([{ path: "~/.claude/CLAUDE.md", droppable: false }]);
    await expect(run(dropHeldItem({ folder: value.folder, statePath: value.statePath, scope: "local" }, file))).rejects.toThrow("no synced version to go back to");
    write(file, edited.replace("Prefer big diffs.", "Prefer small diffs."));
    expect(await run(listHeldItems)).toEqual([]);
    write(file, edited);
    expect(readFileSync(file, "utf8")).toBe(edited);
  });

  it("applies every takeover except the drifted file's", async () => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const instructions = join(value.home, ".claude", "CLAUDE.md");
    const projected = readFileSync(instructions, "utf8");
    write(instructions, "my local edit\n");
    // Only the drifted CLAUDE.md is held. The new harnesses before and after it are applied.
    write(join(value.home, ".config", "amp", "AGENTS.md"), "old amp\n");
    write(join(value.home, ".qwen", "QWEN.md"), "old qwen\n");
    editFolderConfig(value, { harnesses: ["amp", "claude-code", "qwen"] });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(instructions, "utf8")).toBe("my local edit\n");
    expect(takeoverRows(value).map((row) => String(row.harness))).toEqual(expect.arrayContaining(["amp", "qwen"]));
    const snapshot = join(value.folder, ".backups", snapshots(value).at(-1)!);
    expect(readFileSync(join(snapshot, "amp", "files", ".config", "amp", "AGENTS.md"), "utf8")).toBe("old amp\n");
    expect(readFileSync(join(snapshot, "qwen", "files", ".qwen", "QWEN.md"), "utf8")).toBe("old qwen\n");
    expect(readFileSync(join(value.home, ".qwen", "QWEN.md"), "utf8")).toContain("Prefer small diffs.");

    write(instructions, projected);
    const retried = await sync(value, "apply");
    expect(retried.outcome).toMatchObject({ outcome: "Converged" });
    expect(retried.takeovers).toEqual([]);
  }, 120_000);

  it("deletes the snapshot of a failed run that applied none of its takeovers", async () => {
    const value = fixture(["claude-code"]);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    // The hook runtime is written before the plugin files that call it, so failing there leaves their takeover undone.
    const runtime = join(value.folder, ".runtime");
    chmodSync(runtime, 0o500);
    editFolderConfig(value, { harnesses: ["claude-code", "opencode"], surfaces: { opencode: ["hooks"] }, hooks: [{ id: "new-format", event: "after_tool", run: ["hooks/format.sh"], timeoutMs: 5000 }] });
    const stopped = await sync(value, "apply").finally(() => chmodSync(runtime, 0o700));
    expect(stopped.outcome).toMatchObject({ outcome: "Failed" });
    expect(stopped.snapshot).toBeUndefined();
    expect(snapshots(value)).toHaveLength(1);
    expect(takeoverRows(value).map((row) => row.harness)).not.toContain("opencode");
  }, 60_000);

  it("refuses harness exclusion edits while the run lock is held", async () => {
    const value = fixture(["codex"]);
    const localPath = join(value.folder, "local", "local.jsonc");
    write(localPath, "// this machine's own\n{ \"backups\": true }\n");
    const before = readFileSync(localPath, "utf8");
    // A restore (or another edit) holds the lock for as long as `release` is open.
    const acquired = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    const holder = Effect.runFork(withRunLock(value.statePath, "restore", Deferred.succeed(acquired, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    )));
    await Effect.runPromise(Deferred.await(acquired));

    const exclusion = await Effect.runPromise(harnessesLocal(value.statePath, environmentOf(value), { action: "exclude", harness: "codex" }).pipe(
      Effect.flip,
      Effect.provide(layer(value)),
    ));
    expect(exclusion._tag).toBe("RunLockHeldError");
    expect(readFileSync(localPath, "utf8")).toBe(before);

    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(Fiber.join(holder));
    const edited = await Effect.runPromise(harnessesLocal(value.statePath, environmentOf(value), { action: "exclude", harness: "codex" }).pipe(
      Effect.provide(layer(value)),
    ));
    expect(edited).toMatchObject({ excluded: ["codex"] });
    expect(readFileSync(localPath, "utf8")).toContain("// this machine's own");
  });

  it("leaves no review directory when a later first adoption changed after planning", async () => {
    const value = fixture(["claude-code", "qwen"], { local: { appendLocal: ["instructions"] } });
    write(join(value.home, ".claude", "CLAUDE.md"), "Claude notes.\n");
    write(join(value.home, ".qwen", "QWEN.md"), "Qwen notes.\n");
    const loaded = await loadCanonicalFolder(value.folder);
    const planned = await Effect.runPromise(Effect.gen(function*() {
      return yield* planFolder(loaded, yield* rootContext(environmentOf(value)), [], []);
    }).pipe(Effect.provide(layer(value))));
    const targets = planned.plan.actions.flatMap((action) =>
      action.detail.kind === "write-file" && action.detail.textTransition.kind === "adopt-local" ? [action.detail.target] : []
    );
    expect(targets).toHaveLength(2);
    // The first adoption still matches; the second changes before the review reads it.
    write(targets[1]!, "Edited after planning.\n");

    const failure = await Effect.runPromise(writeAdoptionReviews(value.statePath, planned.plan, planned.artifacts).pipe(
      Effect.flip,
      Effect.provide(layer(value)),
    ));
    expect(failure.message).toContain("changed after planning");
    const reviews = join(value.folder, ".reviews");
    expect(existsSync(reviews) ? readdirSync(reviews) : []).toEqual([]);
  });
});

describe("takeover snapshots", () => {
  const runId = (name: string) => Schema.decodeUnknownSync(RunId)(`run-${name}`);
  const instructionsUnit = (value: Fixture): TakeoverUnit => ({
    harness: "claude-code", surface: "instructions", root: join(value.home, ".claude"), kind: "file", target: join(value.home, ".claude", "CLAUDE.md"),
  });

  it("keeps directory entries in traversal order and copies only regular files into a private snapshot", async () => {
    const value = fixture(["claude-code"]);
    const backups = join(value.folder, ".backups");
    const root = join(value.home, ".claude");
    const target = join(root, "skills");
    write(join(target, "a", "guide"), "first".repeat(32_000), 0o755);
    write(join(target, "a", "notes"), "second");
    symlinkSync("a/guide", join(target, "link"));
    write(join(target, "z"), "last");
    const id = await Effect.runPromise(writeTakeoverSnapshot(backups, value.home, runId("skills"), [
      { harness: "claude-code", surface: "skills", root, kind: "directory", target },
    ]).pipe(Effect.provide(machineLayer(value))));
    const snapshot = await Effect.runPromise(readSnapshot(backups, id));
    expect(snapshot.manifest.entries).toMatchObject([{ entries: [
      { path: "a", object: "directory" },
      { path: "a/guide", object: "regular", mode: 0o755 },
      { path: "a/notes", object: "regular" },
      { path: "link", object: "symlink", symlinkTo: "a/guide" },
      { path: "z", object: "regular" },
    ] }]);
    const copies = join(snapshot.directory, "claude-code", "files", ".claude", "skills");
    expect(readdirSync(copies).sort()).toEqual(["a", "z"]);
    for (const name of ["a/guide", "a/notes", "z"]) {
      expect(readFileSync(join(copies, name), "utf8")).toBe(readFileSync(join(target, name), "utf8"));
      expect(statSync(join(copies, name)).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects an external takeover target without copying it", async () => {
    const value = fixture(["claude-code"]);
    const target = join(dirname(value.home), "external.md");
    write(target, "keep this outside home\n");
    const failure = await Effect.runPromise(writeTakeoverSnapshot(
      join(value.folder, ".backups"), value.home, runId("external"),
      [{ ...instructionsUnit(value), target }],
    ).pipe(Effect.flip, Effect.provide(machineLayer(value))));
    expect(failure._tag).toBe("TakeoverSnapshotError");
    expect(failure.message).toContain("inside the home directory");
    expect(snapshots(value)).toEqual([]);
    expect(readFileSync(target, "utf8")).toBe("keep this outside home\n");
  });

  it("retains an incomplete capture until its run reconciles it", async () => {
    const value = fixture(["claude-code"]);
    const backups = join(value.folder, ".backups");
    write(join(value.home, ".claude", "CLAUDE.md"), "old instructions\n");
    // A config target that is a directory fails after CLAUDE.md is copied.
    mkdirSync(join(value.home, ".claude.json"), { recursive: true });
    const failure = await Effect.runPromise(writeTakeoverSnapshot(backups, value.home, runId("failed"), [
      instructionsUnit(value),
      { harness: "claude-code", surface: "mcp#mcpServers", root: value.home, kind: "config", target: join(value.home, ".claude.json"), format: "json", key: "mcpServers" },
    ]).pipe(Effect.flip, Effect.provide(machineLayer(value))));
    expect(failure._tag).toBe("TakeoverSnapshotError");
    expect(readdirSync(backups)).toHaveLength(1);
    await Effect.runPromise(discardSnapshotStaging(backups, runId("failed")));
    expect(readdirSync(backups)).toEqual([]);
  }, 60_000);

  it("counts only snapshots with a valid manifest when listing, restoring and pruning", async () => {
    const value = fixture(["claude-code"]);
    write(join(value.home, ".claude", "CLAUDE.md"), "original\n");
    const backups = join(value.folder, ".backups");
    // Leftovers a failed or killed capture could leave: timestamped
    // directories without a manifest, sorting before and after every real
    // snapshot, and an unfinished temporary one.
    for (const name of ["2000-01-01T00-00-00-000Z", "2999-01-01T00-00-00-000Z"]) mkdirSync(join(backups, name, "claude-code"), { recursive: true });
    const ids: Array<string> = [];
    for (let index = 0; index < 6; index += 1) {
      ids.push(await Effect.runPromise(writeTakeoverSnapshot(backups, value.home, runId(`snapshot-${index}`), [instructionsUnit(value)]).pipe(
        Effect.provide(machineLayer(value)),
      )));
    }
    mkdirSync(join(backups, `.tmp-${ids[0]}`));

    expect(await Effect.runPromise(listSnapshots(backups))).toEqual(ids);
    expect((await Effect.runPromise(readSnapshot(backups, undefined))).id).toBe(ids.at(-1));
    const invalid = await Effect.runPromise(readSnapshot(backups, "2999-01-01T00-00-00-000Z").pipe(Effect.flip));
    expect(invalid._tag).toBe("SnapshotNotFoundError");

    expect(await Effect.runPromise(pruneSnapshots(backups))).toEqual([ids[1]]);
    expect(await Effect.runPromise(listSnapshots(backups))).toEqual([ids[0], ...ids.slice(2)]);
    expect(readFileSync(join(backups, ids[0]!, "claude-code", "files", ".claude", "CLAUDE.md"), "utf8")).toBe("original\n");
    expect(existsSync(join(backups, `.tmp-${ids[0]}`))).toBe(true);
  }, 60_000);

  it("captures and restores a config key whose prior value is null", async () => {
    const value = fixture(["claude-code"]);
    const claudeJsonPath = join(value.home, ".claude.json");
    write(claudeJsonPath, `${JSON.stringify({ mcpServers: null, theme: "dark" }, undefined, 2)}\n`);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const [id] = snapshots(value);
    expect(JSON.parse(readFileSync(join(value.folder, ".backups", id!, "claude-code", "keys.json"), "utf8"))).toEqual({
      [claudeJsonPath]: { mcpServers: null },
    });
    expect(Object.keys(JSON.parse(readFileSync(claudeJsonPath, "utf8")).mcpServers).sort()).toEqual(["docs", "git"]);

    expect((await restore(value)).outcome).toMatchObject({ outcome: "Converged" });
    expect(JSON.parse(readFileSync(claudeJsonPath, "utf8"))).toEqual({ mcpServers: null, theme: "dark" });
  }, 60_000);

  it("skips unchanged directories and commits consecutive removals with the next pending entry", async () => {
    const value = fixture(["codex"], { surfaces: { codex: ["skills"] } });
    const guide = join(value.folder, "skills", "deploy", "scripts", "run.sh");
    write(join(value.folder, "skills", "other", "SKILL.md"), "---\nname: other\ndescription: Other skill\n---\nOther.\n");
    const skill = join(value.folder, "skills", "deploy");
    write(join(skill, "a.md"), "a");
    write(join(skill, "b.md"), "b");
    expect((await sync(value, "apply")).outcome.outcome).toBe("Converged");

    // The final record alone cannot tell which entries were marked pending during the run.
    const db = new DatabaseSync(value.statePath);
    try {
      db.exec(`
        CREATE TABLE pending_paths (path TEXT, previous TEXT);
        CREATE TRIGGER capture_pending AFTER UPDATE ON applied_resources
        WHEN json_extract(NEW.record_json, '$.pendingEntry.kind') = 'entry'
        BEGIN
          INSERT INTO pending_paths VALUES (
            json_extract(NEW.record_json, '$.pendingEntry.path'),
            json_extract(OLD.record_json, '$.pendingEntry.path')
          );
        END;
      `);
      write(guide, "#!/bin/sh\necho updated\n", 0o755);
      expect((await sync(value, "apply")).outcome.outcome).toBe("Converged");
      const pending = db.prepare("SELECT path, previous FROM pending_paths ORDER BY rowid");
      expect(pending.all()).toEqual([{ path: "deploy/scripts/run.sh", previous: null }]);
      expect(readFileSync(join(value.home, ".agents", "skills", "deploy", "scripts", "run.sh"), "utf8")).toContain("updated");

      rmSync(join(skill, "a.md"));
      rmSync(join(skill, "b.md"));
      db.exec("DELETE FROM pending_paths");
      expect((await sync(value, "apply")).outcome.outcome).toBe("Converged");
      expect(pending.all()).toEqual([
        { path: "deploy/a.md", previous: null },
        { path: "deploy/b.md", previous: "deploy/a.md" },
      ]);
    } finally {
      db.close();
    }
  });

  it("preserves original takeover snapshot when a multi-file first takeover fails partway and reuses it on retry", async () => {
    const value = fixture(["claude-code"], {
      surfaces: { "claude-code": ["skills"] },
      mcp: {},
      hooks: [],
    });
    write(join(value.folder, "skills", "deploy", "zeta.md"), "canonical notes\n");
    const targetDir = join(value.home, ".claude", "skills", "deploy");
    write(join(targetDir, "SKILL.md"), "original pre-canonfig skill\n");
    write(join(targetDir, "zeta.md"), "original pre-canonfig notes\n");
    let failSecond = true;
    const partialFailMachine = Layer.effect(MachineState, Effect.map(MachineState, (service) => ({
      ...service,
      mutateWithinRoot: (input: Parameters<typeof service.mutateWithinRoot>[0]) => {
        if (failSecond && input.path.absolute.endsWith("zeta.md") && input.mutation.kind === "write") {
          return Effect.fail(new MachineFilesystemError({
            operation: "write skill file",
            path: input.path.absolute,
            message: "fixture file locked",
          }));
        }
        return service.mutateWithinRoot(input);
      },
    }))).pipe(Layer.provide(machineLayer(value)));

    const first = await Effect.runPromise(synchronizeLocal(value.statePath, "apply", {
      noBackup: false,
      environment: environmentOf(value),
    }).pipe(Effect.provide(layer(value, partialFailMachine))));
    expect(first.outcome).toMatchObject({ outcome: "Failed" });
    expect(readFileSync(join(targetDir, "SKILL.md"), "utf8")).toContain("Deploy");
    expect(readFileSync(join(targetDir, "zeta.md"), "utf8")).toBe("original pre-canonfig notes\n");
    expect(snapshots(value)).toHaveLength(1);
    const [originalSnapshot] = snapshots(value);
    expect(readFileSync(join(value.folder, ".backups", originalSnapshot!, "claude-code", "files", ".claude", "skills", "deploy", "SKILL.md"), "utf8"))
      .toBe("original pre-canonfig skill\n");
    expect(takeoverRows(value)).toEqual([
      expect.objectContaining({ harness: "claude-code", surface: "skills", snapshot: originalSnapshot, phase: "Reserved" }),
    ]);

    // Retrying finishes the takeover without capturing a second corrupted snapshot.
    failSecond = false;
    const retried = await sync(value, "apply");
    expect(retried.outcome).toMatchObject({ outcome: "Converged" });
    expect(snapshots(value)).toEqual([originalSnapshot]);
    expect(takeoverRows(value)).toEqual([
      expect.objectContaining({ harness: "claude-code", surface: "skills", snapshot: originalSnapshot, phase: "Owned" }),
    ]);
    expect((await restore(value, originalSnapshot)).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(targetDir, "SKILL.md"), "utf8")).toBe("original pre-canonfig skill\n");
    expect(readFileSync(join(targetDir, "zeta.md"), "utf8")).toBe("original pre-canonfig notes\n");
  }, 60_000);

  const interruptTrackedSkill = async (boundary: "acknowledgment" | "next file") => {
    const value = fixture(["claude-code"], { surfaces: { "claude-code": ["skills"] }, mcp: {}, hooks: [] });
    const source = join(value.folder, "skills", "deploy");
    const target = join(value.home, ".claude", "skills", "deploy");
    write(join(target, "SKILL.md"), "before takeover\n");
    write(join(source, "zeta.md"), "notes v1\n");
    const first = await sync(value, "apply");
    if (!first.outcome || !first.snapshot) throw new Error("Missing takeover snapshot");
    expect(first.outcome.outcome).toBe("Converged");
    const previous = readFileSync(join(target, "SKILL.md"), "utf8");
    write(join(source, "SKILL.md"), "---\nname: deploy\ndescription: Deploy v2\n---\nDeploy v2.\n");
    write(join(source, "zeta.md"), "notes v2\n");

    // Fail the real SQLite transaction after SKILL.md lands, either as it is
    // acknowledged or as the executor tries to mark zeta.md pending.
    const database = new DatabaseSync(value.statePath);
    try {
      const condition = boundary === "acknowledgment"
        ? "json_extract(OLD.record_json, '$.pendingEntry.path') = 'deploy/SKILL.md'"
        : "json_extract(NEW.record_json, '$.pendingEntry.path') = 'deploy/zeta.md'";
      database.exec(`CREATE TRIGGER stop_checkpoint BEFORE UPDATE ON applied_resources
        WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'blocked checkpoint'); END`);
      expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Failed" });
      database.exec("DROP TRIGGER stop_checkpoint");
    } finally {
      database.close();
    }
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toContain("Deploy v2.");
    expect(readFileSync(join(target, "zeta.md"), "utf8")).toBe("notes v1\n");
    return { value, target, previous, snapshot: first.snapshot };
  };

  it("holds an exact local reversion when the next file's pending checkpoint fails", async () => {
    const { value, target, previous } = await interruptTrackedSkill("next file");
    write(join(target, "SKILL.md"), previous);
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe(previous);
    expect(readFileSync(join(target, "zeta.md"), "utf8")).toBe("notes v1\n");
  });

  it.each(["acknowledgment", "next file"] as const)("restores a tracked skill directly after interruption at %s", async (boundary) => {
    const { value, target, snapshot } = await interruptTrackedSkill(boundary);
    expect((await restore(value, snapshot)).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("before takeover\n");
    expect(existsSync(join(target, "zeta.md"))).toBe(false);
  });

  it("refuses to restore over a local edit to a pending file", async () => {
    const { value, target, snapshot } = await interruptTrackedSkill("acknowledgment");
    write(join(target, "SKILL.md"), "local edit\n");
    await expect(restore(value, snapshot)).rejects.toThrow("changed since Canonfig last applied it");
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe("local edit\n");
    expect(readFileSync(join(target, "zeta.md"), "utf8")).toBe("notes v1\n");
  });

  it("reports safe apply timings and both durable checkpoints for each tracked file", async () => {
    const value = fixture(["claude-code"], { surfaces: { "claude-code": ["skills"] }, mcp: {}, hooks: [] });
    const files = ["private-name.md", "notes.md", "zeta.md"].map((name) => join(value.folder, "skills", "deploy", name));
    for (const file of files) write(file, "initial\n");
    expect((await sync(value, "apply")).outcome?.outcome).toBe("Converged");
    const apply = async (count: number) => {
      for (const file of files.slice(0, count)) write(file, `private-content-${count}\n`);
      const run = await sync(value, "apply");
      if (!run.outcome || !run.syncStats) throw new Error("Missing apply statistics");
      expect(run.outcome.outcome).toBe("Converged");
      const stats = run.syncStats;
      expect(stats.filesWritten).toBe(count);
      expect(stats.actionsProcessed).toBe(stats.totalActions);
      expect(stats.beforeExecutionMs).toBeGreaterThan(0);
      expect(stats.elapsedMs).toBeGreaterThanOrEqual(stats.beforeExecutionMs);
      expect(JSON.stringify(stats)).not.toMatch(/private-|canonfig-projection/u);
      const evidence = await Effect.runPromise(Effect.gen(function*() {
        return yield* (yield* StateRepository).loadRunEvidence(run.outcome!.run);
      }).pipe(Effect.provide(stateRepositoryLayer(value.statePath))));
      expect(evidence?.syncStats).toMatchObject({
        beforeExecutionMs: stats.beforeExecutionMs, filesWritten: count, directoryCheckpoints: stats.directoryCheckpoints,
      });
      return stats.directoryCheckpoints;
    };
    expect(await apply(0)).toBe(0);
    const single = await apply(1);
    expect(single).toBeGreaterThanOrEqual(2);
    expect(await apply(3)).toBe(single + 4);
  });

  it("resumes an interrupted directory update from partial per-entry progress without disabling drift detection", async () => {
    const value = fixture(["claude-code"], {
      surfaces: { "claude-code": ["skills"] },
      mcp: {},
      hooks: [],
    });
    write(join(value.folder, "skills", "deploy", "zeta.md"), "notes v1\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });

    // Update two files in the already-owned skill directory, failing on the second.
    write(join(value.folder, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy v2\n---\nDeploy v2.\n");
    write(join(value.folder, "skills", "deploy", "zeta.md"), "notes v2\n");
    let failSecond = true;
    const partialUpdateMachine = Layer.effect(MachineState, Effect.map(MachineState, (service) => ({
      ...service,
      mutateWithinRoot: (input: Parameters<typeof service.mutateWithinRoot>[0]) => {
        if (failSecond && input.path.absolute.endsWith("zeta.md") && input.mutation.kind === "write") {
          return Effect.fail(new MachineFilesystemError({
            operation: "write skill file",
            path: input.path.absolute,
            message: "fixture partial failure",
          }));
        }
        return service.mutateWithinRoot(input);
      },
    }))).pipe(Layer.provide(machineLayer(value)));

    const failed = await Effect.runPromise(synchronizeLocal(value.statePath, "apply", {
      noBackup: false,
      environment: environmentOf(value),
    }).pipe(Effect.provide(layer(value, partialUpdateMachine))));
    expect(failed.outcome).toMatchObject({ outcome: "Failed" });
    const targetDir = join(value.home, ".claude", "skills", "deploy");
    expect(readFileSync(join(targetDir, "SKILL.md"), "utf8")).toContain("Deploy v2.");
    expect(readFileSync(join(targetDir, "zeta.md"), "utf8")).toBe("notes v1\n");

    expect(appliedRecord(value, "harness:claude-code:skills")).toMatchObject({
      ownedFiles: expect.arrayContaining([expect.objectContaining({
        path: "deploy/SKILL.md", digest: sha256BytesHex(readFileSync(join(targetDir, "SKILL.md"))),
      })]),
      pendingEntry: { kind: "entry", path: "deploy/zeta.md" },
    });

    // Retrying converges cleanly from the partial state instead of reporting drift.
    failSecond = false;
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(targetDir, "zeta.md"), "utf8")).toBe("notes v2\n");

    // Genuine user edits are still caught as FollowerDrift.
    write(join(targetDir, "zeta.md"), "user local edit\n");
    write(join(value.folder, "skills", "deploy", "zeta.md"), "notes v3\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
  }, 60_000);

  it("resumes cleanly when killed after a directory file replacement lands but before its progress commit", async () => {
    const value = fixture(["claude-code"], {
      surfaces: { "claude-code": ["skills"] },
      mcp: {},
      hooks: [],
    });
    write(join(value.folder, "skills", "deploy", "zeta.md"), "notes v1\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });

    // Publish v2 touching both SKILL.md and zeta.md. Allow SKILL.md to land on
    // disk AFTER pendingEntry is persisted, then abort BEFORE the post-write
    // progress commit runs.
    write(join(value.folder, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy v2\n---\nDeploy v2.\n");
    write(join(value.folder, "skills", "deploy", "zeta.md"), "notes v2\n");
    const targetDir = join(value.home, ".claude", "skills", "deploy");
    const abortAfterDiskWrite = Layer.effect(MachineState, Effect.map(MachineState, (service) => ({
      ...service,
      mutateWithinRoot: (input: Parameters<typeof service.mutateWithinRoot>[0]) =>
        input.path.absolute.endsWith("SKILL.md") && input.mutation.kind === "write"
          ? service.mutateWithinRoot(input).pipe(
            Effect.andThen(Effect.fail(new MachineFilesystemError({
              operation: "simulated kill after disk write before commit",
              path: input.path.absolute,
              message: "killed before progress commit",
            }))),
          )
          : service.mutateWithinRoot(input),
    }))).pipe(Layer.provide(machineLayer(value)));

    const killed = await Effect.runPromise(synchronizeLocal(value.statePath, "apply", {
      noBackup: false,
      environment: environmentOf(value),
    }).pipe(Effect.provide(layer(value, abortAfterDiskWrite))));
    expect(killed.outcome).toMatchObject({ outcome: "Failed" });
    // SKILL.md already landed as v2 on disk while applied_resources still holds v1 + pendingEntry(SKILL.md -> v2).
    expect(readFileSync(join(targetDir, "SKILL.md"), "utf8")).toContain("Deploy v2.");
    expect(readFileSync(join(targetDir, "zeta.md"), "utf8")).toBe("notes v1\n");

    // Even if Source advances to v3 before retry, pendingEntry lets retry converge cleanly.
    write(join(value.folder, "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy v3\n---\nDeploy v3.\n");
    write(join(value.folder, "skills", "deploy", "zeta.md"), "notes v3\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(targetDir, "SKILL.md"), "utf8")).toContain("Deploy v3.");
    expect(readFileSync(join(targetDir, "zeta.md"), "utf8")).toBe("notes v3\n");
  }, 60_000);

  it("resumes cleanly when killed after creating intermediate parent directories for a pending nested file", async () => {
    const value = fixture(["claude-code"], {
      surfaces: { "claude-code": ["skills"] },
      mcp: {},
      hooks: [],
    });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });

    // Add a nested file docs/readme.md; simulate being killed after mkdir(docs)
    // and before docs/readme.md lands on disk.
    write(join(value.folder, "skills", "deploy", "docs", "readme.md"), "nested docs\n");
    const targetDir = join(value.home, ".claude", "skills", "deploy");
    const abortAfterParentMkdir = Layer.effect(MachineState, Effect.map(MachineState, (service) => ({
      ...service,
      mutateWithinRoot: (input: Parameters<typeof service.mutateWithinRoot>[0]) =>
        input.path.absolute.endsWith("readme.md") && input.mutation.kind === "write"
          ? Effect.sync(() => {
            mkdirSync(dirname(input.path.absolute), { recursive: true });
          }).pipe(
            Effect.andThen(Effect.fail(new MachineFilesystemError({
              operation: "simulated kill after parent directory creation",
              path: input.path.absolute,
              message: "killed before nested leaf landed",
            }))),
          )
          : service.mutateWithinRoot(input),
    }))).pipe(Layer.provide(machineLayer(value)));

    const killed = await Effect.runPromise(synchronizeLocal(value.statePath, "apply", {
      noBackup: false,
      environment: environmentOf(value),
    }).pipe(Effect.provide(layer(value, abortAfterParentMkdir))));
    expect(killed.outcome).toMatchObject({ outcome: "Failed" });
    expect(existsSync(join(targetDir, "docs"))).toBe(true);
    expect(existsSync(join(targetDir, "docs", "readme.md"))).toBe(false);

    // An extra user file inside docs/ still triggers FollowerDrift.
    write(join(targetDir, "docs", "local.md"), "user file\n");
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "FollowerDrift" });
    rmSync(join(targetDir, "docs", "local.md"));

    // Even if Source adds a shallower file (notes.md) before retry and that
    // retry fails after writing notes.md and before reaching docs/readme.md,
    // reconciled ownership of docs/ is retained so the next retry converges.
    write(join(value.folder, "skills", "deploy", "notes.md"), "top-level notes\n");
    const failBeforeNested = Layer.effect(MachineState, Effect.map(MachineState, (service) => ({
      ...service,
      mutateWithinRoot: (input: Parameters<typeof service.mutateWithinRoot>[0]) =>
        input.path.absolute.endsWith("readme.md") && input.mutation.kind === "write"
          ? Effect.fail(new MachineFilesystemError({
            operation: "simulated kill before nested write after shallower write",
            path: input.path.absolute,
            message: "killed after notes.md landed",
          }))
          : service.mutateWithinRoot(input),
    }))).pipe(Layer.provide(machineLayer(value)));
    const secondInterrupted = await Effect.runPromise(synchronizeLocal(value.statePath, "apply", {
      noBackup: false,
      environment: environmentOf(value),
    }).pipe(Effect.provide(layer(value, failBeforeNested))));
    expect(secondInterrupted.outcome).toMatchObject({ outcome: "Failed" });
    expect(readFileSync(join(targetDir, "notes.md"), "utf8")).toBe("top-level notes\n");
    expect(existsSync(join(targetDir, "docs", "readme.md"))).toBe(false);

    // Without foreign files, the final retry finishes creating docs/readme.md cleanly.
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(join(targetDir, "notes.md"), "utf8")).toBe("top-level notes\n");
    expect(readFileSync(join(targetDir, "docs", "readme.md"), "utf8")).toBe("nested docs\n");
  }, 60_000);

  it("cleans abandoned staging files inside managed directories on retry instead of reporting drift", async () => {
    const value = fixture(["claude-code"], {
      surfaces: { "claude-code": ["skills"] },
      mcp: {},
      hooks: [],
    });
    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const strayStaging = join(value.home, ".claude", "skills", "deploy", ".cf-0123456789ab.tmp");
    write(strayStaging, "abandoned staged write\n");

    const planned = await sync(value, "plan");
    expect(planned.plan?.actions.some((action) => action.kind === "drift-conflict")).toBe(false);
    expect(existsSync(strayStaging)).toBe(true);

    const applied = await sync(value, "apply");
    expect(applied.outcome).toMatchObject({ outcome: "Converged" });
    expect(existsSync(strayStaging)).toBe(false);
  }, 60_000);

  it("keeps copied files separate from keys.json and verifies snapshot digests before restoring", async () => {
    const value = fixture([], {
      resources: {
        bindings: { kind: "file", target: "~/keys.json", source: "files/shortcuts.json" },
        app: { kind: "config", target: "~/settings.json", format: "json", keys: { model: "second" } },
      },
    });
    write(join(value.folder, "files", "shortcuts.json"), '{"bindings":{"ctrl+k":"explain"}}\n');
    write(join(value.home, "keys.json"), '{"bindings":{"ctrl+k":"close"}}\n');
    write(join(value.home, "settings.json"), '{"model":"first","theme":"dark"}\n');

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    const [id] = snapshots(value);
    const snapshot = join(value.folder, ".backups", id!);
    expect(readFileSync(join(snapshot, "resources", "files", "keys.json"), "utf8")).toBe('{"bindings":{"ctrl+k":"close"}}\n');
    expect(JSON.parse(readFileSync(join(snapshot, "resources", "keys.json"), "utf8"))).toEqual({
      [join(value.home, "settings.json")]: { model: "first" },
    });

    // Tampering with the snapshot copy is refused by digest verification before writing.
    const copiedKeys = join(snapshot, "resources", "files", "keys.json");
    write(copiedKeys, '{"corrupted":true}\n');
    const tampered = await Effect.runPromise(
      restoreLocal(value.statePath, id, localProjectionFollower).pipe(Effect.flip, Effect.provide(layer(value))),
    );
    expect(tampered.message).toContain("expected");
    expect(readFileSync(join(value.home, "keys.json"), "utf8")).toBe('{"bindings":{"ctrl+k":"explain"}}\n');

    // Restoring intact snapshot bytes puts both ~/keys.json and ~/settings.json back.
    write(copiedKeys, '{"bindings":{"ctrl+k":"close"}}\n');
    expect((await restore(value, id)).outcome).toMatchObject({ outcome: "Converged" });
    expect(JSON.parse(readFileSync(join(value.home, "keys.json"), "utf8"))).toEqual({ bindings: { "ctrl+k": "close" } });
    expect(JSON.parse(readFileSync(join(value.home, "settings.json"), "utf8"))).toEqual({ model: "first", theme: "dark" });
  }, 60_000);

  it("restores native TOML dates and 64-bit TOML and YAML integers without type or precision loss", async () => {
    const value = fixture([], {
      resources: {
        tomlTool: {
          kind: "config",
          format: "toml",
          target: "~/tool.toml",
          keys: { cutoff: "latest", account: 42, limit: 10, floor: 0, missing: 1, "nested.stamp": "now" },
        },
        yamlTool: {
          kind: "config",
          format: "yaml",
          target: "~/tool.yaml",
          keys: { account: 42 },
        },
      },
    });
    const tomlTarget = join(value.home, "tool.toml");
    const yamlTarget = join(value.home, "tool.yaml");
    write(
      tomlTarget,
      [
        "cutoff = 2025-12-01",
        "account = 9007199254740993",
        "limit = inf",
        "floor = -inf",
        "missing = nan",
        "font = \"mono\"",
        "nested = { stamp = 2025-12-01T10:20:30+02:00, ratio = 1.0 }",
        "",
      ].join("\n"),
    );
    write(yamlTarget, "account: 9007199254740993\nfont: mono\n");

    expect((await sync(value, "apply")).outcome).toMatchObject({ outcome: "Converged" });
    expect(readFileSync(tomlTarget, "utf8")).toContain('cutoff = "latest"');
    expect(readFileSync(tomlTarget, "utf8")).toContain("limit = 10");
    expect(readFileSync(tomlTarget, "utf8")).toContain("ratio = 1.0");
    expect(readFileSync(yamlTarget, "utf8")).toContain("account: 42");

    expect((await restore(value)).outcome).toMatchObject({ outcome: "Converged" });
    const restoredToml = readFileSync(tomlTarget, "utf8");
    expect(restoredToml).toContain("cutoff = 2025-12-01");
    expect(restoredToml).not.toContain('cutoff = "2025-12-01"');
    expect(restoredToml).toContain("account = 9007199254740993");
    expect(restoredToml).toContain("limit = inf");
    expect(restoredToml).toContain("floor = -inf");
    expect(restoredToml).toContain("missing = nan");
    expect(restoredToml).toContain("font = \"mono\"");
    expect(restoredToml).toContain("stamp = 2025-12-01T10:20:30");
    expect(restoredToml).not.toContain('stamp = "2025-12-01');
    expect(restoredToml).toContain("ratio = 1.0");

    const restoredYaml = readFileSync(yamlTarget, "utf8");
    expect(restoredYaml).toContain("account: 9007199254740993");
    expect(restoredYaml).toContain("font: mono");
  }, 60_000);

  it("does not mistake a legacy copied ~/native-keys.json file for native-key metadata", async () => {
    const value = fixture([]);
    const backups = join(value.folder, ".backups");
    const id = "2026-12-17T00-00-00-000Z";
    const snapshotDir = join(backups, id);
    const copiedContent = '{"user":"legacy file"}\n';
    const copiedTarget = join(value.home, "native-keys.json");
    const configTarget = join(value.home, "settings.json");
    write(join(snapshotDir, "resources", "native-keys.json"), copiedContent);
    write(join(snapshotDir, "resources", "keys.json"), JSON.stringify({ [configTarget]: { model: "first" } }));
    write(join(snapshotDir, "manifest.json"), JSON.stringify({
      version: 1,
      snapshot: id,
      run: "legacy-run",
      createdAt: "2026-12-17T00:00:00.000Z",
      entries: [
        {
          harness: "resources",
          surface: "notes",
          root: value.home,
          target: copiedTarget,
          kind: "file",
          state: "present",
          object: "regular",
          mode: 0o644,
          sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          copy: "resources/native-keys.json",
        },
        {
          harness: "resources",
          surface: "app#model",
          root: value.home,
          target: configTarget,
          kind: "config",
          state: "present",
          format: "json",
          key: "model",
        },
      ],
    }));

    const loaded = await Effect.runPromise(readSnapshot(backups, id));
    expect(loaded.nativeKeys.size).toBe(0);
    expect(loaded.keys.get("resources")?.get(configTarget)?.get("model")).toBe("first");

    // Dropping the config entry leaves the legacy copied file untouched.
    const deleted = await Effect.runPromise(
      dropSnapshotEntries(backups, id, [{ harness: "resources", surface: "app#model" }]).pipe(Effect.provide(layer(value))),
    );
    expect(deleted).toBe(false);
    expect(readFileSync(join(snapshotDir, "resources", "native-keys.json"), "utf8")).toBe(copiedContent);
  }, 60_000);
});
