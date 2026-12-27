import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Schema } from "effect";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";

import type { ConfigValue } from "../../src/domain/resource.ts";
import type { TargetId } from "../../src/projection/model.ts";
import { makeLocalModesFixture } from "./local-modes-fixture.ts";

/**
 * What a follower keeps of its own, end to end through the CLI: append-local
 * instructions and skills, `sync --review-local`, Local Overlays, and the
 * authored `resources` of canonfig.jsonc. Each machine runs in its own
 * temporary HOME with real SQLite, a real `canonfig source serve` over
 * loopback HTTPS, and fake harness executables on a PATH that holds nothing
 * else. Nothing is mocked.
 */

const { cleanup, enroll, jsonc, machine, publish, read, roots, skill, startSource, succeed, write } = makeLocalModesFixture();
afterEach(cleanup, 60_000);

describe("what a follower keeps of its own", () => {
  it("preserves native MCP settings across Source changes and after previously managing them", async () => {
    const { source, endpoint } = await startSource({
      harnesses: ["codex", "claude-code"],
      mcp: { docs: { transport: "streamable-http", url: "https://docs.example.invalid/mcp" } },
    }, { "AGENTS.md": "Team rules.\n" });
    const laptop = machine("native-mcp", ["codex", "claude-code"]);
    const codex = join(laptop.home, ".codex", "config.toml");
    const claude = join(laptop.home, ".claude.json");
    const ownCodex = '[mcp_servers.local]\ncommand = "local-server"\nstartup_timeout_sec = 120\n';
    const ownClaude = '{"mcpServers":{"local":{"type":"http","url":"https://local.example.invalid/mcp","oauth":{"clientId":"local-client"}}}}\n';
    write(codex, ownCodex);
    write(claude, ownClaude);
    const localConfig = join(laptop.folder, "local", "local.jsonc");
    write(localConfig, JSON.stringify({ exclusions: { mcp: true } }));
    enroll(source, endpoint, laptop, "native-mcp");
    succeed(laptop.run(["sync", "--apply"]), "preserve native MCP");
    expect(read(codex)).toBe(ownCodex);
    expect(read(claude)).toBe(ownClaude);
    expect(read(join(laptop.home, ".codex", "AGENTS.md"))).toContain("Team rules.");

    const config = jsonc(join(source.folder, "canonfig.jsonc"));
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({ ...config, mcp: {
      other: { transport: "streamable-http", url: "https://other.example.invalid/mcp" },
    } }));
    publish(source);
    succeed(laptop.run(["sync", "--apply"]), "preserve across new Source servers");
    expect(read(codex)).toBe(ownCodex);
    expect(read(claude)).toBe(ownClaude);

    // An enrolled machine can also opt out after Canonfig has managed MCP.
    const desktop = machine("formerly-managed-mcp", ["codex", "claude-code"]);
    enroll(source, endpoint, desktop, "formerly-managed-mcp");
    succeed(desktop.run(["sync", "--apply"]), "initial managed MCP");
    const desktopCodex = join(desktop.home, ".codex", "config.toml");
    const desktopClaude = join(desktop.home, ".claude.json");
    write(desktopCodex, ownCodex);
    write(desktopClaude, ownClaude);
    const nextConfig = jsonc(join(source.folder, "canonfig.jsonc"));
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({ ...nextConfig, settings: { codex: { model: "team-model" } } }));
    publish(source);
    write(join(desktop.folder, "local", "local.jsonc"), JSON.stringify({ exclusions: { mcp: true } }));
    succeed(desktop.run(["sync", "--apply"]), "preserve previously managed MCP");
    expect(parseToml(read(desktopCodex))).toEqual({ model: "team-model", mcp_servers: parseToml(ownCodex).mcp_servers });
    expect(read(desktopClaude)).toBe(ownClaude);
  }, 600_000);

  it("keeps a Source's own native MCP and excluded skills when it syncs its own folder", () => {
    // A Source applies its folder to its own harnesses without enrolling as a follower.
    const source = machine("source-local", ["codex", "claude-code", "hermes", "amp"]);
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1,
      profile: { id: "team", name: "Team" },
      harnesses: ["codex", "claude-code", "hermes", "amp"],
      local: { appendLocal: ["skills"] },
      mcp: { docs: { transport: "streamable-http", url: "https://docs.example.invalid/mcp" } },
    }, undefined, 2));
    write(join(source.folder, "AGENTS.md"), "Team rules.\n");
    write(join(source.folder, "skills", "deploy", "SKILL.md"), skill("deploy", "Source deploy."));
    write(join(source.folder, "skills", "review", "SKILL.md"), skill("review", "Source review."));
    const codex = join(source.home, ".codex", "config.toml");
    const claude = join(source.home, ".claude.json");
    const ownCodex = '[mcp_servers.local]\ncommand = "local-server"\nstartup_timeout_sec = 120\n';
    const ownClaude = '{"mcpServers":{"local":{"type":"http","url":"https://local.example.invalid/mcp","oauth":{"clientId":"local-client"}}}}\n';
    write(codex, ownCodex);
    write(claude, ownClaude);
    // Hermes writes MCP beside hooks in config.yaml; Amp under the dotted `amp.mcpServers` key.
    const hermes = join(source.home, ".hermes", "config.yaml");
    const amp = join(source.home, ".config", "amp", "settings.json");
    const ownHermes = "mcp_servers:\n  local:\n    command: local-server\n    timeout: 120\n";
    const ownAmp = '{"amp.mcpServers":{"local":{"command":"local-server"}}}\n';
    write(hermes, ownHermes);
    write(amp, ownAmp);
    const claudeSkills = join(source.home, ".claude", "skills");
    const hermesSkills = join(source.home, ".hermes", "skills");
    const localDeploy = skill("deploy", "This Source machine's own deploy.");
    write(join(claudeSkills, "deploy", "SKILL.md"), localDeploy);
    write(join(hermesSkills, "deploy", "SKILL.md"), localDeploy);
    write(join(source.folder, "local", "local.jsonc"), JSON.stringify({ exclusions: { mcp: true, skills: ["deploy"] } }));
    succeed(source.run(["source", "init"]), "source init");

    succeed(source.run(["sync", "--apply"]), "Source-local apply");
    expect(read(codex)).toBe(ownCodex);
    expect(read(claude)).toBe(ownClaude);
    expect(read(hermes)).toBe(ownHermes);
    expect(read(amp)).toBe(ownAmp);
    expect(read(join(claudeSkills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(read(join(hermesSkills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(existsSync(join(source.home, ".agents", "skills", "deploy"))).toBe(false);
    expect(read(join(claudeSkills, "review", "SKILL.md"))).toBe(skill("review", "Source review."));
    expect(read(join(hermesSkills, "review", "SKILL.md"))).toBe(skill("review", "Source review."));
    expect(read(join(source.home, ".agents", "skills", "review", "SKILL.md"))).toBe(skill("review", "Source review."));
    expect(read(join(source.home, ".codex", "AGENTS.md"))).toContain("Team rules.");

    const repeated = Schema.decodeUnknownSync(Schema.Struct({
      plan: Schema.Struct({ actions: Schema.Array(Schema.Struct({ kind: Schema.String })) }),
    }))(succeed(source.run(["sync", "--plan"]), "stable Source-local plan").data);
    expect(repeated.plan.actions.every((action) => action.kind === "no-op")).toBe(true);
  }, 600_000);

  it("automatically shadows a published item on one machine across revisions with a diagnostic", async () => {
    const { source, endpoint } = await startSource({
      harnesses: ["codex"],
      mcp: { docs: { transport: "streamable-http", url: "https://docs.example.invalid/mcp" } },
    }, {});
    const laptop = machine("laptop", ["codex"]);
    const config = join(laptop.home, ".codex", "config.toml");
    enroll(source, endpoint, laptop, "laptop");
    succeed(laptop.run(["sync", "--apply"]), "first sync");
    expect(read(config)).toContain("https://docs.example.invalid/mcp");

    // A local server under a published name automatically overrides it with a shadowing notice.
    write(join(laptop.folder, "local", "local.jsonc"), JSON.stringify({
      mcp: { docs: { transport: "streamable-http", url: "http://127.0.0.1:9000/mcp" } },
    }));
    const shadowed = succeed(laptop.run(["sync", "--apply"]), "shadowed sync");
    expect(JSON.stringify(shadowed.data)).toContain("LOCAL_SHADOWS_PUBLISHED");
    expect(read(config)).toContain("http://127.0.0.1:9000/mcp");
    expect(read(config)).not.toContain("docs.example.invalid");

    // A new revision changes the published server; the local override still holds,
    // and nothing of it reaches the Source.
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1,
      profile: { id: "team", name: "Team" },
      harnesses: ["codex"],
      mcp: {
        docs: { transport: "streamable-http", url: "https://docs-v2.example.invalid/mcp" },
        search: { transport: "streamable-http", url: "https://search.example.invalid/mcp" },
      },
    }));
    publish(source);
    succeed(laptop.run(["sync", "--apply"]), "sync after new revision");
    expect(read(config)).toContain("http://127.0.0.1:9000/mcp");
    expect(read(config)).toContain("https://search.example.invalid/mcp");
    expect(read(config)).not.toContain("docs-v2.example.invalid");
    expect(jsonc(join(laptop.folder, "canonfig.jsonc")).mcp.docs.url).toBe("https://docs-v2.example.invalid/mcp");
    expect(existsSync(join(source.folder, "local"))).toBe(false);

    // Removing the local override restores the published server on the next sync.
    write(join(laptop.folder, "local", "local.jsonc"), "{}");
    succeed(laptop.run(["sync", "--apply"]), "unshadowed sync");
    expect(read(config)).toContain("https://docs-v2.example.invalid/mcp");
  }, 600_000);

  it("lets local settings override one key while other keys follow the Source across revisions", async () => {
    const team = {
      harnesses: ["codex"],
      mcp: { docs: { transport: "streamable-http", url: "https://docs.example.invalid/mcp" } },
      settings: { codex: { model: "gpt-5", model_reasoning_effort: "medium" } },
    };
    const { source, endpoint } = await startSource(team, {});
    const laptop = machine("laptop", ["codex"]);
    const config = join(laptop.home, ".codex", "config.toml");
    const local = join(laptop.folder, "local", "local.jsonc");
    const codexSettings = () => parseToml(read(config));
    enroll(source, endpoint, laptop, "laptop");
    succeed(laptop.run(["sync", "--apply"]), "first sync");
    expect(codexSettings()).toMatchObject({ model: "gpt-5", model_reasoning_effort: "medium" });

    write(local, JSON.stringify({ settings: { codex: { model: "laptop-model" } } }));
    const shadowed = succeed(laptop.run(["sync", "--apply"]), "shadowed setting sync");
    expect(JSON.stringify(shadowed.data)).toContain("LOCAL_SHADOWS_PUBLISHED");
    expect(codexSettings()).toMatchObject({ model: "laptop-model", model_reasoning_effort: "medium" });

    // A new revision changes both keys: the local setting stays the laptop's,
    // the other one updates, and the local file never reaches the Source.
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1,
      profile: { id: "team", name: "Team" },
      ...team,
      settings: { codex: { model: "gpt-6", model_reasoning_effort: "high" } },
    }));
    publish(source);
    expect(succeed(laptop.run(["sync", "--apply"]), "sync after new revision").data).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(codexSettings()).toMatchObject({ model: "laptop-model", model_reasoning_effort: "high" });
    expect(existsSync(join(source.folder, "local"))).toBe(false);
    expect(read(join(laptop.folder, "canonfig.jsonc"))).not.toContain("laptop-model");

    // Removing the local setting gives the key back to the Source.
    write(local, "{}");
    expect(succeed(laptop.run(["sync", "--apply"]), "restored published setting").data).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(codexSettings()).toMatchObject({ model: "gpt-6", model_reasoning_effort: "high" });
  }, 600_000);

  it("publishes authored file, directory and config resources, keeps follower drift, and retires them", async () => {
    const { source, endpoint } = await startSource({
      harnesses: [],
      resources: {
        gitconfig: { kind: "file", target: "~/.gitconfig", source: "files/gitconfig" },
        team: { kind: "file", target: "~/notes/TEAM.md", source: "files/TEAM.md", policy: "append-local" },
        scripts: { kind: "directory", target: "~/.local/share/team-scripts", source: "files/scripts" },
        tool: { kind: "config", target: "~/.config/tool/settings.json", format: "json", keys: { editor: "vim", "ui.color": true } },
      },
    }, {
      "files/gitconfig": "[user]\n\tname = Team\n",
      "files/TEAM.md": "Team notes.\n",
      "files/scripts/build.sh": "#!/bin/sh\nexit 0\n",
      "files/scripts/lib/common.sh": "# shared\n",
    });
    const laptop = machine("laptop");
    const settings = join(laptop.home, ".config", "tool", "settings.json");
    const notes = join(laptop.home, "notes", "TEAM.md");
    write(settings, JSON.stringify({ theme: "dark", ui: { font: "mono" } }));
    write(notes, "My own notes.\n");
    enroll(source, endpoint, laptop, "laptop");
    succeed(laptop.run(["sync", "--apply"]), "first sync");

    expect(read(join(laptop.home, ".gitconfig"))).toBe("[user]\n\tname = Team\n");
    expect(read(join(laptop.home, ".local", "share", "team-scripts", "lib", "common.sh"))).toBe("# shared\n");
    expect(JSON.parse(read(settings))).toEqual({ theme: "dark", ui: { font: "mono", color: true }, editor: "vim" });
    expect(read(notes)).toContain("Team notes.");
    expect(read(notes).endsWith("My own notes.\n")).toBe(true);
    // The follower mirrors the definitions and their files like every other item.
    expect(jsonc(join(laptop.folder, "canonfig.jsonc")).resources.gitconfig.target).toBe("~/.gitconfig");
    expect(read(join(laptop.folder, "files", "scripts", "build.sh"))).toBe("#!/bin/sh\nexit 0\n");

    // A follower edit is drift: kept and reported, never overwritten.
    write(join(laptop.home, ".gitconfig"), "[user]\n\tname = Laptop\n");
    write(join(source.folder, "files", "gitconfig"), "[user]\n\tname = Team v2\n");
    publish(source);
    const drifted = laptop.run(["sync", "--apply"]);
    expect(drifted.status, drifted.output).toBe(4);
    expect(drifted.output).toContain("FollowerDrift");
    expect(read(join(laptop.home, ".gitconfig"))).toBe("[user]\n\tname = Laptop\n");

    // Removing the resources from the Source retires what Canonfig wrote and
    // nothing else: the drifted file stays, the machine's keys and text stay.
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, profile: { id: "team", name: "Team" }, harnesses: [] }));
    rmSync(join(source.folder, "files"), { recursive: true });
    publish(source);
    succeed(laptop.run(["sync", "--apply"]), "retiring sync");
    expect(read(join(laptop.home, ".gitconfig"))).toBe("[user]\n\tname = Laptop\n");
    expect(existsSync(join(laptop.home, ".local", "share", "team-scripts"))).toBe(false);
    expect(JSON.parse(read(settings))).toEqual({ theme: "dark", ui: { font: "mono" } });
    expect(read(notes)).toBe("My own notes.\n");
    for (const path of ["gitconfig", "TEAM.md", "scripts/build.sh", "scripts/lib/common.sh"]) {
      expect(existsSync(join(laptop.folder, "files", ...path.split("/"))), path).toBe(false);
    }
  }, 600_000);

  it("refuses a resource that reaches into a harness's own files", async () => {
    const source = machine("source");
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1,
      harnesses: [],
      resources: { auth: { kind: "file", target: "~/.codex/auth.json", source: "files/auth.json" } },
    }));
    write(join(source.folder, "files", "auth.json"), "{}\n");
    const refused = source.run(["sync", "--plan"]);
    expect(refused.status, refused.output).toBe(2);
    expect(refused.output).toContain("which belongs to OpenAI Codex");
  }, 120_000);

  /** An unenrolled machine projecting its own folder: `config` plus `files`. */
  const ownFolder = (name: string, harnesses: ReadonlyArray<TargetId>, config: Readonly<Record<string, ConfigValue>>, files: Readonly<Record<string, string>> = {}) => {
    const own = machine(name, harnesses);
    write(join(own.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses, ...config }));
    for (const [path, content] of Object.entries(files)) write(join(own.folder, path), content);
    return own;
  };

  it.skipIf(process.platform === "win32")("refuses a resource whose parent is a link, before reading or writing through it", () => {
    const own = ownFolder("linked", [], {
      resources: { notes: { kind: "file", target: "~/notes/TEAM.md", source: "files/TEAM.md" } },
    }, { "files/TEAM.md": "Team notes.\n" });
    // ~/notes points outside the home directory.
    const outside = mkdtempSync(join(tmpdir(), "canonfig-local-modes-outside-"));
    roots.push(outside);
    symlinkSync(outside, join(own.home, "notes"));

    const refused = own.run(["sync", "--apply"]);
    expect(refused.status, refused.output).toBe(3);
    expect(refused.output).toContain("resolves outside managed root");
    expect(existsSync(join(outside, "TEAM.md"))).toBe(false);

    // A link that stays inside home but leads into a harness's own files.
    unlinkSync(join(own.home, "notes"));
    mkdirSync(join(own.home, ".codex"));
    symlinkSync(join(own.home, ".codex"), join(own.home, "notes"));
    const intoHarness = own.run(["sync", "--apply"]);
    expect(intoHarness.status, intoHarness.output).toBe(3);
    expect(intoHarness.output).toContain("which is a symlink, not a directory");
    expect(existsSync(join(own.home, ".codex", "TEAM.md"))).toBe(false);
  }, 120_000);

  it("does not adopt a machine's skill that equals a published one, and keeps it through restore", () => {
    const published = skill("deploy", "Deploy carefully.");
    const own = ownFolder("same-skill", ["codex"], {
      local: { appendLocal: ["skills"] },
    }, { "AGENTS.md": "# Rules\n", "skills/deploy/SKILL.md": published });
    const mine = join(own.home, ".agents", "skills", "deploy", "SKILL.md");
    write(mine, published);

    const stopped = own.run(["sync", "--apply"]);
    expect(stopped.status, stopped.output).toBe(4);
    expect(stopped.output).toContain("FollowerDrift");
    expect(read(mine)).toBe(published);
    // Only that skill is held.
    expect(read(join(own.home, ".codex", "AGENTS.md"))).toContain("# Rules");
    // Nothing claims the machine's copy, so a second run holds it the same way, and a restore leaves it.
    expect(own.run(["sync", "--apply"]).status).toBe(4);
    const restored = own.run(["restore"]);
    expect(restored.status, restored.output).toBe(0);
    expect(existsSync(join(own.home, ".codex", "AGENTS.md"))).toBe(false);
    expect(read(mine)).toBe(published);
  }, 120_000);

  it("does not adopt a machine's skill that equals one published after the first sync, and keeps it through retirement", () => {
    const review = skill("review", "Review first.");
    const own = ownFolder("later-skill", ["codex"], {
      local: { appendLocal: ["skills"] },
    }, { "AGENTS.md": "# Rules\n", "skills/deploy/SKILL.md": skill("deploy", "Deploy carefully.") });
    const skills = join(own.home, ".agents", "skills");
    expect(succeed(own.run(["sync", "--apply"]), "first").data).toMatchObject({ outcome: { outcome: "Converged" } });

    // The machine writes its own `review` skill, with the modes Canonfig gives
    // its skills; the folder then adds one with the same name and bytes.
    // Canonfig owns `deploy/` only.
    const mine = join(skills, "review", "SKILL.md");
    write(mine, review);
    chmodSync(dirname(mine), statSync(join(skills, "deploy")).mode & 0o7777);
    chmodSync(mine, statSync(join(skills, "deploy", "SKILL.md")).mode & 0o7777);
    write(join(own.folder, "skills", "review", "SKILL.md"), review);
    const stopped = own.run(["sync", "--apply"]);
    expect(stopped.status, stopped.output).toBe(4);
    expect(stopped.output).toContain("FollowerDrift");
    // Nothing recorded the machine's copy as Canonfig's, so a second run stops the same way.
    expect(own.run(["sync", "--apply"]).status).toBe(4);

    // Dropping every skill retires Canonfig's `deploy/` and leaves the machine's `review/`.
    rmSync(join(own.folder, "skills"), { recursive: true });
    succeed(own.run(["sync", "--apply"]), "retiring");
    expect(existsSync(join(skills, "deploy"))).toBe(false);
    expect(read(mine)).toBe(review);
  }, 120_000);

  it("reports a file the machine adds inside a Canonfig-owned append-local skill as drift, and keeps it", () => {
    const own = ownFolder("added", ["codex"], {
      local: { appendLocal: ["skills"] },
    }, { "AGENTS.md": "# Rules\n", "skills/deploy/SKILL.md": skill("deploy", "Deploy carefully.") });
    const skills = join(own.home, ".agents", "skills");
    write(join(skills, "mine", "SKILL.md"), skill("mine", "Only on this machine."));
    expect(succeed(own.run(["sync", "--apply"]), "first").data).toMatchObject({ outcome: { outcome: "Converged" } });

    // `deploy/` is Canonfig's entry, so a file added inside it is drift.
    // `mine/` stays the machine's and is never compared.
    const added = join(skills, "deploy", "notes.md");
    write(added, "Added on this machine.\n");
    write(join(skills, "mine", "extra.md"), "Also the machine's.\n");
    const drifted = own.run(["sync", "--apply"]);
    expect(drifted.status, drifted.output).toBe(4);
    expect(drifted.output).toContain("FollowerDrift");
    expect(drifted.output).not.toContain("mine");
    expect(read(added)).toBe("Added on this machine.\n");
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(skill("deploy", "Deploy carefully."));
  }, 120_000);

  it("removes on restore an append-local instructions file that did not exist before takeover", () => {
    const own = ownFolder("created", ["codex"], {
      local: { appendLocal: ["instructions"] },
    }, { "AGENTS.md": "# Rules\n" });
    const agents = join(own.home, ".codex", "AGENTS.md");
    expect(existsSync(agents)).toBe(false);
    expect(succeed(own.run(["sync", "--apply"]), "shared").data).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(read(agents)).toContain("<!-- canonfig:source:start -->");

    succeed(own.run(["restore"]), "restore");
    expect(existsSync(agents)).toBe(false);
  }, 120_000);

  it("removes on retirement an append-local file Canonfig created", () => {
    const own = ownFolder("retired", [], {
      resources: { team: { kind: "file", target: "~/notes/TEAM.md", source: "files/TEAM.md", policy: "append-local" } },
    }, { "files/TEAM.md": "Team notes.\n" });
    const notes = join(own.home, "notes", "TEAM.md");
    expect(succeed(own.run(["sync", "--apply"]), "shared").data).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(read(notes)).toContain("<!-- canonfig:source:start -->");

    // Dropping the resource retires it: with no text of the machine's after
    // Canonfig's section, no file is left, not an empty one.
    write(join(own.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: [] }));
    rmSync(join(own.folder, "files"), { recursive: true });
    expect(succeed(own.run(["sync", "--apply"]), "retiring").data).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(existsSync(notes)).toBe(false);
  }, 120_000);

  it("turns append-local off: converges when no text of the machine's follows, and keeps text that does", () => {
    const config = (appendLocal: ReadonlyArray<string>) => ({ local: { appendLocal } });
    const own = ownFolder("off", ["codex"], config(["instructions"]), { "AGENTS.md": "# Rules\n" });
    const agents = join(own.home, ".codex", "AGENTS.md");
    succeed(own.run(["sync", "--apply"]), "shared");
    expect(read(agents)).toContain("<!-- canonfig:source:start -->");

    write(join(own.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["codex"], ...config([]) }));
    expect(succeed(own.run(["sync", "--apply"]), "whole").data).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(read(agents)).toBe("# Rules\n");
    expect(succeed(own.run(["sync", "--apply"]), "again").data).toMatchObject({ outcome: { outcome: "Converged" } });

    const kept = ownFolder("off-kept", ["codex"], config(["instructions"]), { "AGENTS.md": "# Rules\n" });
    const keptAgents = join(kept.home, ".codex", "AGENTS.md");
    succeed(kept.run(["sync", "--apply"]), "shared");
    write(keptAgents, `${read(keptAgents)}My own line.\n`);
    const before = read(keptAgents);
    write(join(kept.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, harnesses: ["codex"], ...config([]) }));
    const refused = kept.run(["sync", "--apply"]);
    expect(refused.status, refused.output).toBe(3);
    expect(refused.output).toContain("holds this machine's own text after the Canonfig section");
    expect(read(keptAgents)).toBe(before);
  }, 120_000);
});
