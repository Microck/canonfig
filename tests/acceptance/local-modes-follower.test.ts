import { once } from "node:events";
import { createInterface } from "node:readline";
import { existsSync, rmSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";

import { Schema } from "effect";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";

import { TARGET_IDS } from "../../src/projection/model.ts";
import { makeLocalModesFixture } from "./local-modes-fixture.ts";

/**
 * What a follower keeps of its own, end to end through the CLI: append-local
 * instructions and skills, `sync --review-local`, Local Overlays, and the
 * authored `resources` of canonfig.jsonc. Each machine runs in its own
 * temporary HOME with real SQLite, a real `canonfig source serve` over
 * loopback HTTPS, and fake harness executables on a PATH that holds nothing
 * else. Nothing is mocked.
 */

const { watch, cleanup, enroll, jsonc, machine, publish, read, skill, startSource, succeed, write } = makeLocalModesFixture();
afterEach(cleanup, 60_000);

describe("what a follower keeps of its own", () => {
  it("adds and removes harness MCP preservation through the CLI and reports stable status data", () => {
    const local = machine("preservation-cli");
    const config = join(local.folder, "local", "local.jsonc");
    expect(succeed(local.run(["local", "mcp", "status"]), "initial status").data).toEqual({
      excludeSkills: [], preserveMcp: false, preservedMcpHarnesses: [],
    });
    succeed(local.run(["local", "mcp", "preserve", "--harness", "codex", "--harness", "pi", "--harness", "codex"]), "preserve selected");
    expect(jsonc(config).exclusions.mcp).toEqual(["codex", "pi"]);
    expect(succeed(local.run(["local", "mcp", "status"]), "selected status").data).toMatchObject({
      preserveMcp: false, preservedMcpHarnesses: ["codex", "pi"],
    });
    succeed(local.run(["local", "mcp", "project", "--harness", "pi"]), "project one");
    expect(jsonc(config).exclusions.mcp).toEqual(["codex"]);
    succeed(local.run(["local", "mcp", "preserve", ...TARGET_IDS.flatMap((id) => ["--harness", id])]), "preserve all by id");
    expect(jsonc(config).exclusions.mcp).toBe(true);
    succeed(local.run(["local", "mcp", "project", "--harness", "codex"]), "project one from all");
    expect(jsonc(config).exclusions.mcp).toEqual(TARGET_IDS.filter((id) => id !== "codex"));
    succeed(local.run(["local", "mcp", "project", ...TARGET_IDS.flatMap((id) => ["--harness", id])]), "project all by id");
    expect(jsonc(config).exclusions.mcp).toBe(false);
    succeed(local.run(["local", "mcp", "preserve"]), "global preserve");
    expect(succeed(local.run(["local", "mcp", "status"]), "global status").data).toMatchObject({
      preserveMcp: true, preservedMcpHarnesses: [...TARGET_IDS].sort(),
    });
    const before = read(config);
    const invalid = local.run(["local", "mcp", "preserve", "--harness", "chatgpt"]);
    expect(invalid.status).toBe(2);
    expect(invalid.output).toContain("Unknown harness: chatgpt; expected one of codex");
    expect(read(config)).toBe(before);
    succeed(local.run(["local", "mcp", "project"]), "global project");
    expect(jsonc(config).exclusions.mcp).toBe(false);
  }, 180_000);

  it("redirects new Codex skills to the follower's local folder on sync", async () => {
    const { source, endpoint } = await startSource({ harnesses: ["codex"], local: { appendLocal: ["skills"] } }, {});
    const follower = machine("local-skills", ["codex"]);
    enroll(source, endpoint, follower, "local-skills");
    succeed(follower.run(["sync", "--apply"]), "apply the profile");
    succeed(follower.run(["shield", "enable"]), "enable Shield");
    const native = join(follower.home, ".codex", "skills", "notes", "SKILL.md");
    const content = skill("notes", "Private notes.");
    const config = join(follower.home, ".codex", "config.toml");
    write(config, "# a new session\n");
    const watcher = watch(follower);
    const output = createInterface({ input: watcher.stdout });
    const lines = output[Symbol.asyncIterator]();
    const errors = createInterface({ input: watcher.stderr });
    const failures = errors[Symbol.asyncIterator]();
    const closed = once(watcher, "close");
    try {
      expect((await lines.next()).value).toContain("no pending Shield imports");
      // A harness rewriting its config without adding a server starts no check, so the next line is the sync's.
      write(config, "# session state\n");
      await delay(2_000);
      const policy = join(follower.folder, "local", "local.jsonc");
      const original = read(policy);
      write(policy, "{");
      expect((await failures.next()).value).toContain("is not valid JSONC");
      write(policy, original);
      write(native, content);
      expect((await lines.next()).value).toContain("completed follower sync");
    } finally {
      watcher.kill();
      await closed;
      output.close();
      errors.close();
    }
    expect(read(join(follower.folder, "local", "skills", "notes", "SKILL.md"))).toBe(content);
    expect(existsSync(native)).toBe(false);
    expect(existsSync(join(follower.folder, "skills", "notes"))).toBe(false);
    expect(existsSync(join(source.folder, "skills", "notes"))).toBe(false);
    const edit = skill("notes", "Private Codex edit.");
    write(native, edit);
    const report = succeed(follower.run(["sync", "--apply"]), "report skipped private skill");
    expect(report.data.diagnostics).toContainEqual(expect.objectContaining({
      code: "SHIELD_WARNING", level: "warning", message: expect.stringContaining("skills/notes has different canonical content"),
    }));
    expect(read(native)).toBe(edit);
    expect(read(join(follower.folder, "local", "skills", "notes", "SKILL.md"))).toBe(content);
  }, 600_000);

  it("keeps Codex's app server on the Follower when Shield syncs shared MCP servers", async () => {
    const { source, endpoint } = await startSource({
      harnesses: ["codex"],
      mcp: { docs: { transport: "streamable-http", url: "https://docs.example.invalid/mcp" } },
    }, {});
    const follower = machine("codex-native", ["codex"]);
    const codex = join(follower.home, ".codex", "config.toml");
    enroll(source, endpoint, follower, "codex-native");
    succeed(follower.run(["sync", "--apply"]), "apply shared servers");
    write(codex, read(codex) + '\n[mcp_servers.node_repl]\ncommand = "codex-app"\nstartup_timeout_sec = 120\n');
    succeed(follower.run(["shield", "enable"]), "enable Shield");
    succeed(follower.run(["sync", "--plan"]), "plan with the app server");
    succeed(follower.run(["sync", "--apply"]), "sync with the app server");
    expect(parseToml(read(codex)).mcp_servers).toEqual({
      docs: { url: "https://docs.example.invalid/mcp" },
      node_repl: { command: "codex-app", startup_timeout_sec: 120 },
    });
    expect(jsonc(join(follower.folder, "local", "local.jsonc")).mcp).toBeUndefined();
  }, 600_000);

  it("keeps follower Codex native across app updates while Claude receives Source MCP", async () => {
    const { source, endpoint } = await startSource({
      harnesses: ["codex", "claude-code"],
      mcp: { docs: { transport: "streamable-http", url: "https://docs.example.invalid/mcp" } },
    }, { "AGENTS.md": "Team rules.\n" });
    const follower = machine("selective-mcp", ["codex", "claude-code"]);
    const codex = join(follower.home, ".codex", "config.toml");
    const claude = join(follower.home, ".claude.json");
    const native = '[mcp_servers.node_repl]\ncommand = "codex-app-v1"\n';
    write(codex, native);
    succeed(follower.run(["local", "mcp", "preserve", "--harness", "codex"]), "preserve Codex");
    enroll(source, endpoint, follower, "selective-mcp");
    succeed(follower.run(["sync", "--apply"]), "selective follower apply");
    expect(read(codex)).toBe(native);
    expect(jsonc(claude).mcpServers.docs.url).toBe("https://docs.example.invalid/mcp");
    const updated = native.replace("v1", "v2");
    write(codex, updated);
    succeed(follower.run(["sync", "--apply"]), "sync after app update");
    expect(read(codex)).toBe(updated);
    succeed(follower.run(["local", "mcp", "project", "--harness", "codex"]), "project Codex");
    succeed(follower.run(["sync", "--apply"]), "return Codex to projection");
    expect(parseToml(read(codex)).mcp_servers).toHaveProperty("docs");
    write(codex, updated);
    succeed(follower.run(["local", "mcp", "preserve", "--harness", "codex"]), "release Codex ownership");
    succeed(follower.run(["sync", "--apply"]), "release drifted map");
    expect(read(codex)).toBe(updated);
  }, 600_000);

  it("keeps the follower's instructions and skills beside the Source's in Codex, across updates and restore", async () => {
    const { source, endpoint } = await startSource({
      harnesses: ["codex"],
      local: { appendLocal: ["instructions", "skills"] },
    }, {
      "AGENTS.md": "# Team rules\n\nPrefer small diffs.\n",
      "skills/deploy/SKILL.md": skill("deploy", "Deploy carefully."),
    });
    const laptop = machine("laptop", ["codex"]);
    const codexAgents = join(laptop.home, ".codex", "AGENTS.md");
    const skills = join(laptop.home, ".agents", "skills");
    // The laptop already has Codex instructions and a skill of its own, plus
    // a snippet and a skill it keeps in ~/.canonfig/local/.
    const ownText = "# Laptop notes\n\nUse fish, not bash.\n";
    write(codexAgents, ownText);
    write(join(skills, "mine", "SKILL.md"), skill("mine", "Only on the laptop."));
    write(join(laptop.folder, "local", "AGENTS.md"), "Laptop snippet: run tests with -x.\n");
    write(join(laptop.folder, "local", "skills", "notes", "SKILL.md"), skill("notes", "Laptop notes."));
    enroll(source, endpoint, laptop, "laptop");

    // Review is for an interactive plan only.
    expect(laptop.run(["sync", "--apply", "--review-local"]).status).toBe(2);

    // The plan says the whole existing file stays local; the review holds the exact texts.
    const planned = succeed(laptop.run(["sync", "--plan", "--review-local"]), "review plan");
    expect(JSON.stringify(planned.data)).toContain("First adoption preserves the entire existing file as local text");
    // SAFETY: `sync --plan --review-local` returns adoptionReviews as this list; the next lines check its shape.
    const reviews = planned.data.adoptionReviews as ReadonlyArray<{ resource: string; target: string; path: string }>;
    expect(reviews.map((review) => review.target)).toEqual([codexAgents]);
    const review = JSON.parse(read(reviews[0]!.path));
    expect(review).toMatchObject({ schema: "canonfig.adoption-review/v1", retainedLocal: ownText });
    expect(review.sourceAddition).toContain("Prefer small diffs.");
    expect(review.sourceAddition).toContain("Laptop snippet: run tests with -x.");
    expect(JSON.stringify(planned.data)).not.toContain("Use fish");
    if (process.platform !== "win32") {
      expect(statSync(reviews[0]!.path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(reviews[0]!.path)).mode & 0o777).toBe(0o700);
    }
    // Planning wrote nothing to Codex.
    expect(read(codexAgents)).toBe(ownText);

    const applied = succeed(laptop.run(["sync", "--apply"]), "first apply").data;
    expect(applied).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(read(codexAgents)).toBe(review.proposedText);
    expect(read(codexAgents).endsWith(`<!-- canonfig:source:end -->\n\n${ownText}`)).toBe(true);
    for (const name of ["deploy", "mine", "notes"]) expect(existsSync(join(skills, name, "SKILL.md")), name).toBe(true);

    // The Source changes its instructions and adds a skill; the laptop keeps
    // its own text (edited since) and its own skill.
    write(join(source.folder, "AGENTS.md"), "# Team rules\n\nPrefer tiny diffs.\n");
    write(join(source.folder, "skills", "review", "SKILL.md"), skill("review", "Review first."));
    publish(source);
    write(codexAgents, `${read(codexAgents)}Added on the laptop later.\n`);
    succeed(laptop.run(["sync", "--apply"]), "second apply");
    const updated = read(codexAgents);
    expect(updated).toContain("Prefer tiny diffs.");
    expect(updated).not.toContain("Prefer small diffs.");
    expect(updated).toContain("Laptop snippet: run tests with -x.");
    expect(updated.endsWith(`<!-- canonfig:source:end -->\n\n${ownText}Added on the laptop later.\n`)).toBe(true);
    for (const name of ["deploy", "review", "mine", "notes"]) expect(existsSync(join(skills, name, "SKILL.md")), name).toBe(true);
    expect(succeed(laptop.run(["sync", "--apply"]), "third apply").data).toMatchObject({ outcome: { outcome: "Converged" } });

    // Restore takes Canonfig's part out and leaves everything the laptop had or added.
    const restored = succeed(laptop.run(["restore"]), "restore").data;
    expect(restored.excludedHarnesses).toEqual(["codex"]);
    expect(read(codexAgents)).toBe(`${ownText}Added on the laptop later.\n`);
    expect(existsSync(join(skills, "mine", "SKILL.md"))).toBe(true);
    expect(existsSync(join(skills, "deploy"))).toBe(false);
  }, 600_000);

  it("keeps excluded follower skills through first adoption, ownership release and Source retirement", async () => {
    const { source, endpoint } = await startSource({
      harnesses: ["codex"],
      local: { appendLocal: ["skills"] },
    }, {
      "skills/deploy/SKILL.md": skill("deploy", "Source deploy."),
      "skills/review/SKILL.md": skill("review", "Source review."),
    });
    const laptop = machine("excluded-skills", ["codex"]);
    const skills = join(laptop.home, ".agents", "skills");
    const localDeploy = skill("deploy", "Keep this machine's deploy.");
    write(join(skills, "deploy", "SKILL.md"), localDeploy);
    write(join(skills, "deploy", "local.md"), "Local supporting file.\n");
    const localConfig = join(laptop.folder, "local", "local.jsonc");
    write(localConfig, JSON.stringify({ exclusions: { skills: ["deploy"] } }));
    enroll(source, endpoint, laptop, "excluded-skills");

    succeed(laptop.run(["sync", "--plan"]), "excluded skill plan");
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(existsSync(join(skills, "review"))).toBe(false);
    succeed(laptop.run(["sync", "--apply"]), "excluded skill apply");
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(read(join(skills, "deploy", "local.md"))).toBe("Local supporting file.\n");
    expect(read(join(skills, "review", "SKILL.md"))).toBe(skill("review", "Source review."));

    // Excluding an already managed skill gives its current contents back,
    // including a local edit; it must not retire or restore Source bytes.
    const localReview = skill("review", "Review customized on the follower.");
    write(join(skills, "review", "SKILL.md"), localReview);
    write(localConfig, JSON.stringify({ exclusions: { skills: ["deploy", "review"] } }));
    succeed(laptop.run(["sync", "--apply"]), "release excluded skill");
    expect(read(join(skills, "review", "SKILL.md"))).toBe(localReview);
    succeed(laptop.run(["sync", "--apply"]), "stable excluded skill run");
    const repeated = Schema.decodeUnknownSync(Schema.Struct({
      plan: Schema.Struct({ actions: Schema.Array(Schema.Struct({ kind: Schema.String })) }),
    }))(succeed(laptop.run(["sync", "--plan"]), "stable excluded skill plan").data);
    expect(repeated.plan.actions.every((action) => action.kind === "no-op")).toBe(true);
    succeed(laptop.run(["restore"]), "restore without excluded skills");
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(read(join(skills, "review", "SKILL.md"))).toBe(localReview);

    write(localConfig, JSON.stringify({ exclusions: { skills: ["../deploy"] } }));
    expect(laptop.run(["sync", "--plan"]).status).toBe(2);
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    write(localConfig, JSON.stringify({ exclusions: { skills: ["deploy", "review"] } }));

    rmSync(join(source.folder, "skills"), { recursive: true });
    publish(source);
    succeed(laptop.run(["sync", "--apply"]), "retire Source skills");
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(read(join(skills, "deploy", "local.md"))).toBe("Local supporting file.\n");
    expect(read(join(skills, "review", "SKILL.md"))).toBe(localReview);

    // Removing an exclusion does not silently adopt the machine's copy.
    write(join(source.folder, "skills", "deploy", "SKILL.md"), skill("deploy", "New Source deploy."));
    publish(source);
    write(localConfig, JSON.stringify({ exclusions: { skills: ["review"] } }));
    expect(laptop.run(["sync", "--apply"]).status).toBe(4);
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);

    const sourceConfig = jsonc(join(source.folder, "canonfig.jsonc"));
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({ ...sourceConfig, local: { appendLocal: [] } }));
    publish(source);
    expect(laptop.run(["sync", "--plan"]).status).toBe(2);
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(read(join(skills, "review", "SKILL.md"))).toBe(localReview);
  }, 600_000);

});
