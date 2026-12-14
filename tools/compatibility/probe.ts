import { readFileSync } from "node:fs";
import { controlled } from "./repair.ts";
import { checkSurfaces } from "./surfaces.ts";
import { syncFixture } from "./sync.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { posix } from "node:path";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import { emptyModel } from "../../src/projection/detect.ts";
import { renderConfigDocument } from "../../src/synchronization/config-codec.ts";

const clients = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
};

const discovery = {
  pi: "@earendil-works/pi-coding-agent", opencode: "opencode-ai", qwen: "@qwen-code/qwen-code", kilo: "@kilocode/cli",
};
export const packages = { ...clients, ...discovery };
export type NativeTarget = keyof typeof packages;
export function isNativeTarget(id: string): id is NativeTarget {
  return Object.hasOwn(packages, id);
}
type Files = Record<string, string>;
type Findings = Record<string, boolean>;

const home = "/home/node";
const marker = "canonfig-fixture.mjs";
const name = "canonfig-check";

export function fixture(id: keyof typeof clients) {
  const adapter = adapterFor(id);
  const folder = home + "/.canonfig";
  const model = {
    ...emptyModel(folder), harnesses: [id],
    mcp: [[name, { transport: "stdio", command: "node", args: [marker], env: {} }]] as const,
    mcpPermissionNames: [name],
  };
  const layout = adapter.layout({
    platform: "linux", home, appData: home + "/.config", environment: () => undefined, join: posix.join,
  }, model);
  const projection = adapter.project(model, layout, { platform: "linux", folder, hookRunner: folder + "/runner" });
  const config = projection.contents.find(item => item.kind === "config");
  const surface = layout.surfaces.find(item => item.id === config?.surface);
  if (!config || surface?.kind !== "config") throw new Error("Missing MCP projection for " + id);
  return { path: surface.target, bytes: renderConfigDocument({ format: surface.format, keys: config.keys }) };
}

function buildImage(id: NativeTarget, version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a stable version");
  const pkg = packages[id];
  return execFileSync("docker", ["build", "--quiet", "-"], {
    encoding: "utf8", timeout: 240_000,
    input: `FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN npm install -g --no-audit --no-fund ${pkg}@${version}
WORKDIR /home/node
USER node
`,
  }).trim();
}

function inspectFile(image: string, script: string, args: string[], input: string | Uint8Array) {
  const run = spawnSync("docker", ["run", "--rm", "-i", "--network=none", "--cap-drop=ALL",
    "--memory=1g", "--pids-limit=128", image, "timeout", "45", "sh", "-ec", script, "probe", ...args],
    { input, encoding: "utf8", timeout: 60_000 });
  if (run.error || run.status === null || run.status >= 124) throw new Error("Native inspection unavailable");
  return run;
}

function inspectMcp(id: keyof typeof clients, image: string) {
  const { path, bytes } = fixture(id);
  const cli = id === "codex" ? "codex" : "claude";
  function inspect(native: boolean) {
    const run = inspectFile(image,
      native ? `"$1" mcp add ${id === "claude-code" ? "-s user" : ""} "$2" -- node "$3" >/dev/null; "$1" mcp get "$2"` :
        'mkdir -p "$(dirname "$4")"; cat > "$4"; "$1" mcp get "$2"',
      [cli, name, marker, path], bytes);
    return run.status === 0 && run.stdout.includes(marker);
  }
  if (inspect(false)) return "pass";
  if (!inspect(true)) return "inconclusive";
  return inspect(false) ? "inconclusive" : "rejected";
}

function read(image: string, id: NativeTarget, files: Files, extension = ""): Findings {
  const script = readFileSync(new URL("./reader.ts", import.meta.url), "utf8");
  const run = inspectFile(image, 'node --input-type=module-typescript -e "$1" -- probe "$2" "$3"',
    [script, id, extension], JSON.stringify(files));
  if (run.status !== 0) throw new Error("Native reader failed: " + run.stderr.slice(0, 400));
  return JSON.parse(run.stdout);
}

const openCodeControl = (id: "opencode" | "kilo") => ({
  [`.config/${id}/AGENTS.md`]: "Read.",
  [`.config/${id}/agents/check-agent.md`]: "---\ndescription: Check\nmode: subagent\n---\nRun check-agent.",
  [`.config/${id}/commands/check-command.md`]: "command-triggered",
  [`.config/${id}/skills/check-skill/SKILL.md`]: "---\nname: check-skill\ndescription: Check\n---\nRead.",
  [`.config/${id}/${id}.json`]: JSON.stringify({ mcp: { "check-server": { type: "local", command: ["node", "check-server.mjs"] } } }),
});

const controls = {
  opencode: openCodeControl("opencode"),
  kilo: openCodeControl("kilo"),
  pi: {
    ".pi/agent/AGENTS.md": "check-instructions",
    ".pi/agent/prompts/check-command.md": "command-triggered",
    ".pi/agent/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check\n---\nRead.",
  },
  qwen: {
    ".qwen/settings.json": JSON.stringify({ mcpServers: { "check-server": { command: "node", args: ["check-server.mjs"] } } }),
  },
  codex: {
    ".codex/AGENTS.md": "check-instructions",
    ".codex/agents/check-agent.toml": 'name="check-agent"\ndescription="agent-discovered"\ndeveloper_instructions="Read."',
  },
  "claude-code": {
    ".claude/CLAUDE.md": "check-instructions",
    ".claude/agents/check-agent.md": "---\nname: check-agent\ndescription: agent-discovered\n---\nRead.",
    ".claude/skills/check-skill/SKILL.md": "---\nname: check-skill\ndescription: Check skill discovery\n---\nRead.",
    ".claude/commands/check-command.md": "command-triggered",
    ".claude/rules/check-rule.md": '---\npaths: ["**/*.ts"]\n---\nUse check-rule.',
    ".claude/settings.json": JSON.stringify({ hooks: { PostToolUse: [
      { matcher: "Read", hooks: [{ type: "command", command: "touch /tmp/canonfig-hook-ran" }] },
    ] } }),
  },
};

export type Verdict = "pass" | "rejected" | "inconclusive";

export function probe(id: NativeTarget, version: string, files: Files) {
  const image = buildImage(id, version);
  const statuses: Record<string, Verdict> = {};
  if (id === "codex" || id === "claude-code") statuses.mcp = inspectMcp(id, image);
  const features = controlled[id].filter(feature => !Object.hasOwn(statuses, feature));
  function exercise(input: Files) {
    if (Object.hasOwn(discovery, id)) return read(image, id, input);
    const positive = read(image, id, input, "ts");
    if (id === "claude-code") {
      const negative = read(image, id, input, "py");
      positive.rules = positive.rules && negative.rules;
    }
    return positive;
  }
  try {
    const first = exercise(files);
    const missing = features.filter(feature => first[feature] !== true);
    for (const feature of features) statuses[feature] = first[feature] === true ? "pass" : "inconclusive";
    if (missing.length) {
      const control = exercise(controls[id]);
      const retry = exercise(files);
      for (const feature of missing) {
        if (first[feature] === false && control[feature] === true && retry[feature] === false) statuses[feature] = "rejected";
      }
    }
  } catch (error) {
    console.error(error);
    for (const feature of features) statuses[feature] ??= "inconclusive";
  }
  return statuses;
}

if (import.meta.main) {
  const [id, ...versions] = process.argv.slice(2);
  if (!id || !isNativeTarget(id) || versions.length !== 2) throw new Error("Supply a native target and two versions");
  const adapter = adapterFor(id);
  const { mcpPath } = await checkSurfaces(adapter);
  if (!mcpPath) throw new Error("Missing MCP destination");
  const files = await syncFixture(adapter, mcpPath);
  for (const version of versions) {
    const statuses = probe(id, version, files);
    console.log(id, version, statuses);
    if (Object.values(statuses).some(status => status !== "pass")) process.exitCode = 1;
  }
}
