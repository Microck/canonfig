import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { Schema } from "effect";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";

import type { ConfigValue } from "../../src/domain/resource.ts";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import type { TargetId } from "../../src/projection/model.ts";
import { TARGET_IDS } from "../../src/projection/model.ts";

/**
 * What a follower keeps of its own, end to end through the CLI: append-local
 * instructions and skills, `sync --review-local`, Local Overlays, and the
 * authored `resources` of canonfig.jsonc. Each machine runs in its own
 * temporary HOME with real SQLite, a real `canonfig source serve` over
 * loopback HTTPS, and fake harness executables on a PATH that holds nothing
 * else. Nothing is mocked.
 */

const project = resolve(import.meta.dirname, "../..");
// Cross-platform acceptance already built the exact CLI in the packed E2E step.
// Developers and the regular source suite can still run without building first.
const cliEntry = process.env.CANONFIG_ACCEPTANCE_PREBUILT_LOCAL_MODES === "1"
  ? ["dist/runtime/main.js"]
  : ["--import", "tsx", "src/runtime/main.ts"];
if (cliEntry.length === 1 && !existsSync(join(project, "dist/runtime/main.js"))) {
  throw new Error("Local-modes acceptance requires the prebuilt CLI from the packed E2E step");
}
const roots: Array<string> = [];
const servers: Array<ChildProcess> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, "close");
      server.kill("SIGKILL");
      await closed;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 60_000);

const write = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const read = (path: string) => readFileSync(path, "utf8");
const jsonc = (path: string) => JSON.parse(read(path).replace(/^\/\/.*$/gmu, ""));

interface CliResult {
  readonly status: number | null;
  readonly output: string;
  readonly data: Readonly<Record<string, ConfigValue>>;
}

interface Machine {
  readonly home: string;
  readonly folder: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly run: (arguments_: ReadonlyArray<string>, input?: string) => CliResult;
}

/** One machine with its own HOME and a PATH holding only `harnesses`' fake executables. */
const machine = (name: string, harnesses: ReadonlyArray<TargetId> = []): Machine => {
  const root = mkdtempSync(join(tmpdir(), `canonfig-local-modes-${name}-`));
  roots.push(root);
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  for (const harness of harnesses) {
    const executable = adapterFor(harness).descriptor.executables[0]!;
    const path = join(bin, process.platform === "win32" ? `${executable}.exe` : executable);
    write(path, "");
    chmodSync(path, 0o755);
  }
  mkdirSync(bin, { recursive: true });
  const environment: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    PATH: bin,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    CANONFIG_LOCAL_CREDENTIAL_ROOT: join(root, "credentials"),
    CANONFIG_LOG: "off",
    NODE_NO_WARNINGS: "1",
  };
  const run = (arguments_: ReadonlyArray<string>, input?: string): CliResult => {
    const result = spawnSync(process.execPath, [...cliEntry, ...arguments_, "--json"], {
      cwd: project,
      env: environment,
      encoding: "utf8",
      input,
      // A full follower apply under tsx can exceed a minute on hosted Windows
      // runners; past the budget spawnSync kills it and reports status null.
      timeout: 180_000,
    });
    const text = result.stdout.trim().length > 0 ? result.stdout : result.stderr;
    let data: CliResult["data"] = {};
    try {
      const envelope = JSON.parse(text);
      data = envelope.data ?? envelope;
    } catch {
      // The assertion on `status` reports the output.
    }
    // Name a kill or spawn failure (e.g. ETIMEDOUT), so a null status explains itself.
    const failure = result.error === undefined ? "" : `\n${result.error.message}`;
    return { status: result.status, output: `${result.stdout}${result.stderr}${failure}`, data };
  };
  return { home, folder: join(home, ".canonfig"), environment, run };
};

const succeed = (result: CliResult, label: string): CliResult => {
  expect(result.status, `${label}: ${result.output}`).toBe(0);
  return result;
};

const unusedPort = (): Promise<number> =>
  new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const decoded = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(server.address());
      const port = decoded._tag === "Some" ? decoded.value.port : 0;
      server.close(() => resolvePort(port));
    });
  });

/** `canonfig source serve` in the background; resolves with its endpoint once it listens. */
const serve = async (source: Machine): Promise<string> => {
  const port = await unusedPort();
  const child = spawn(process.execPath, [
    ...cliEntry, "source", "serve", "--host", "127.0.0.1", "--port", `${port}`, "--json",
  ], { cwd: project, env: source.environment, stdio: ["ignore", "pipe", "pipe"] });
  servers.push(child);
  return new Promise((resolveEndpoint, rejectEndpoint) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => rejectEndpoint(new Error(`source serve did not start: ${stderr}`)), 60_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      resolveEndpoint(JSON.parse(stdout.slice(0, newline)).data.endpoint);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
  });
};

const publish = (source: Machine) => succeed(source.run(["source", "publish", "--reviewer", "reviewer@example.test"]), "publish");

/** A Source whose folder is `config` plus the files `files` names, published and served. */
const startSource = async (config: Readonly<Record<string, ConfigValue>>, files: Readonly<Record<string, string>>) => {
  const source = machine("source");
  write(join(source.folder, "canonfig.jsonc"), JSON.stringify({ version: 1, profile: { id: "team", name: "Team" }, ...config }, undefined, 2));
  for (const [path, content] of Object.entries(files)) write(join(source.folder, path), content);
  succeed(source.run(["source", "init"]), "source init");
  publish(source);
  return { source, endpoint: await serve(source) };
};

const enroll = (source: Machine, endpoint: string, follower: Machine, name: string) => {
  const output = join(source.home, `${name}.invite`);
  succeed(source.run(["source", "invite", "--endpoint", endpoint, "--output", output]), "invite");
  const envelope = read(output);
  rmSync(output);
  succeed(follower.run(["follower", "enroll", "--stdin", "--name", name], envelope), `enroll ${name}`);
};

const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`;

describe("what a follower keeps of its own", () => {
  it("adds and removes harness MCP preservation through the CLI and reports stable status data", () => {
    const local = machine("preservation-cli");
    const config = join(local.folder, "local", "local.jsonc");
    expect(succeed(local.run(["local", "mcp", "status"]), "initial status").data).toEqual({
      excludeSkills: [], preserveMcp: false, preservedMcpHarnesses: [],
    });
    succeed(local.run(["local", "mcp", "preserve", "--harness", "codex", "--harness", "pi", "--harness", "codex"]), "preserve selected");
    expect(jsonc(config).preserveMcp).toEqual(["codex", "pi"]);
    expect(succeed(local.run(["local", "mcp", "status"]), "selected status").data).toMatchObject({
      preserveMcp: false, preservedMcpHarnesses: ["codex", "pi"],
    });
    succeed(local.run(["local", "mcp", "project", "--harness", "pi"]), "project one");
    expect(jsonc(config).preserveMcp).toEqual(["codex"]);
    succeed(local.run(["local", "mcp", "preserve", ...TARGET_IDS.flatMap((id) => ["--harness", id])]), "preserve all by id");
    expect(jsonc(config).preserveMcp).toBe(true);
    succeed(local.run(["local", "mcp", "project", "--harness", "codex"]), "project one from all");
    expect(jsonc(config).preserveMcp).toEqual(TARGET_IDS.filter((id) => id !== "codex"));
    succeed(local.run(["local", "mcp", "project", ...TARGET_IDS.flatMap((id) => ["--harness", id])]), "project all by id");
    expect(jsonc(config).preserveMcp).toBe(false);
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
    expect(jsonc(config).preserveMcp).toBe(false);
  }, 180_000);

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
      local: { allow: ["instructions", "skills"], appendLocal: ["instructions", "skills"] },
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
    write(localConfig, JSON.stringify({ excludeSkills: ["deploy"] }));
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
    write(localConfig, JSON.stringify({ excludeSkills: ["deploy", "review"] }));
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

    write(localConfig, JSON.stringify({ excludeSkills: ["../deploy"] }));
    expect(laptop.run(["sync", "--plan"]).status).toBe(2);
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    write(localConfig, JSON.stringify({ excludeSkills: ["deploy", "review"] }));

    rmSync(join(source.folder, "skills"), { recursive: true });
    publish(source);
    succeed(laptop.run(["sync", "--apply"]), "retire Source skills");
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(read(join(skills, "deploy", "local.md"))).toBe("Local supporting file.\n");
    expect(read(join(skills, "review", "SKILL.md"))).toBe(localReview);

    // Removing an exclusion does not silently adopt the machine's copy.
    write(join(source.folder, "skills", "deploy", "SKILL.md"), skill("deploy", "New Source deploy."));
    publish(source);
    write(localConfig, JSON.stringify({ excludeSkills: ["review"] }));
    expect(laptop.run(["sync", "--apply"]).status).toBe(4);
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);

    const sourceConfig = jsonc(join(source.folder, "canonfig.jsonc"));
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({ ...sourceConfig, local: { appendLocal: [] } }));
    publish(source);
    expect(laptop.run(["sync", "--plan"]).status).toBe(2);
    expect(read(join(skills, "deploy", "SKILL.md"))).toBe(localDeploy);
    expect(read(join(skills, "review", "SKILL.md"))).toBe(localReview);
  }, 600_000);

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
    write(localConfig, JSON.stringify({ preserveMcp: true }));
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
    write(join(desktop.folder, "local", "local.jsonc"), JSON.stringify({ preserveMcp: true }));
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
    write(join(source.folder, "local", "local.jsonc"), JSON.stringify({ preserveMcp: true, excludeSkills: ["deploy"] }));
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

  it("lets a Local Overlay replace a published item on one machine, across revisions", async () => {
    const { source, endpoint } = await startSource({
      harnesses: ["codex"],
      mcp: { docs: { transport: "streamable-http", url: "https://docs.example.invalid/mcp" } },
      local: { allow: ["mcp"] },
    }, {});
    const laptop = machine("laptop", ["codex"]);
    const config = join(laptop.home, ".codex", "config.toml");
    enroll(source, endpoint, laptop, "laptop");
    succeed(laptop.run(["sync", "--apply"]), "first sync");
    expect(read(config)).toContain("https://docs.example.invalid/mcp");

    // A local server under a published name stops the run until someone decides.
    write(join(laptop.folder, "local", "local.jsonc"), JSON.stringify({
      mcp: { docs: { transport: "streamable-http", url: "http://127.0.0.1:9000/mcp" } },
    }));
    const collided = laptop.run(["sync", "--apply"]);
    expect(collided.status, collided.output).toBe(3);
    expect(collided.output).toContain("canonfig overlay set mcp/docs");

    expect(laptop.run(["overlay", "set", "mcp/nope/extra"]).status).toBe(2);
    expect(succeed(laptop.run(["overlay", "set", "mcp/docs"]), "overlay set").data).toMatchObject({ overlays: ["mcp/docs"] });
    expect(succeed(laptop.run(["overlay", "list"]), "overlay list").data).toEqual({
      overlays: [{ kind: "item", item: "mcp/docs", local: true, published: true }],
    });
    succeed(laptop.run(["sync", "--apply"]), "overlaid sync");
    expect(read(config)).toContain("http://127.0.0.1:9000/mcp");
    expect(read(config)).not.toContain("docs.example.invalid");

    // A new revision changes the published server; the overlay still holds,
    // and nothing of it reaches the Source.
    write(join(source.folder, "canonfig.jsonc"), JSON.stringify({
      version: 1,
      profile: { id: "team", name: "Team" },
      harnesses: ["codex"],
      mcp: {
        docs: { transport: "streamable-http", url: "https://docs-v2.example.invalid/mcp" },
        search: { transport: "streamable-http", url: "https://search.example.invalid/mcp" },
      },
      local: { allow: ["mcp"] },
    }));
    publish(source);
    succeed(laptop.run(["sync", "--apply"]), "sync after new revision");
    expect(read(config)).toContain("http://127.0.0.1:9000/mcp");
    expect(read(config)).toContain("https://search.example.invalid/mcp");
    expect(read(config)).not.toContain("docs-v2.example.invalid");
    expect(jsonc(join(laptop.folder, "canonfig.jsonc")).mcp.docs.url).toBe("https://docs-v2.example.invalid/mcp");
    expect(existsSync(join(source.folder, "local"))).toBe(false);

    expect(succeed(laptop.run(["overlay", "remove", "mcp/docs"]), "overlay remove").data).toMatchObject({ overlays: [] });
    expect(laptop.run(["sync", "--apply"]).status).toBe(3);
  }, 600_000);

  it("lets a key claim keep one settings key on one machine while the other keys follow the Source", async () => {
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

    // Claims Canonfig could never honor are refused, and nothing is written.
    for (const claim of ["settings/hermes#model", "settings/nope#model", "settings/codex#a..b", "settings/codex#"]) {
      const refused = laptop.run(["overlay", "set", claim]);
      expect(refused.status, `${claim}: ${refused.output}`).toBe(2);
    }
    expect(existsSync(local)).toBe(false);
    // A claim inside a key Canonfig writes as one value is refused by the
    // sync that would need it, before anything changes.
    succeed(laptop.run(["overlay", "set", "settings/codex#mcp_servers.docs"]), "claim inside a value");
    const before = read(config);
    const split = laptop.run(["sync", "--apply"]);
    expect(split.status, split.output).toBe(2);
    expect(split.output).toContain("claim mcp_servers instead");
    expect(read(config)).toBe(before);
    succeed(laptop.run(["overlay", "remove", "settings/codex#mcp_servers.docs"]), "remove claim inside a value");

    // The laptop edits `model` in Codex's own file. Unclaimed, that is drift.
    write(config, read(config).replace('model = "gpt-5"', 'model = "laptop-model"'));
    expect(laptop.run(["sync", "--apply"]).status).toBe(4);
    expect(succeed(laptop.run(["overlay", "set", "settings/codex#model"]), "claim").data).toMatchObject({ overlays: ["settings/codex#model"] });
    expect(succeed(laptop.run(["overlay", "list"]), "overlay list").data).toEqual({
      overlays: [{ kind: "claim", item: "settings/codex#model", harness: "codex", key: "model" }],
    });
    expect(succeed(laptop.run(["sync", "--apply"]), "claimed sync").data).toMatchObject({ outcome: { outcome: "Converged" } });
    expect(codexSettings()).toMatchObject({ model: "laptop-model", model_reasoning_effort: "medium" });

    // A new revision changes both keys: the claimed one stays the laptop's,
    // the other one updates, and the claim never reaches the Source.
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

    // An edit of a key the laptop did not claim is still Follower Drift.
    write(config, read(config).replace('model_reasoning_effort = "high"', 'model_reasoning_effort = "low"'));
    expect(laptop.run(["sync", "--apply"]).status).toBe(4);
    expect(codexSettings()).toMatchObject({ model: "laptop-model", model_reasoning_effort: "low" });
    write(config, read(config).replace('model_reasoning_effort = "low"', 'model_reasoning_effort = "high"'));

    // Removing the claim gives the key back to the Source: the next sync
    // writes the published value.
    expect(succeed(laptop.run(["overlay", "remove", "settings/codex#model"]), "unclaim").data).toMatchObject({ overlays: [] });
    expect(succeed(laptop.run(["sync", "--apply"]), "unclaimed sync").data).toMatchObject({ outcome: { outcome: "Converged" } });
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
    // Nothing claims the machine's copy, so a second run stops the same way.
    expect(own.run(["sync", "--apply"]).status).toBe(4);
    // Every run stopped before takeover, so there is no snapshot to restore.
    const restored = own.run(["restore"]);
    expect(restored.status, restored.output).toBe(2);
    expect(restored.output).toContain("there are no takeover snapshots");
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
