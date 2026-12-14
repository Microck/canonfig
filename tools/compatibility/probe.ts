import { execFileSync, spawnSync } from "node:child_process";
import { posix } from "node:path";
import { adapterFor } from "../../src/projection/adapters/index.ts";
import { emptyModel } from "../../src/projection/detect.ts";
import { renderConfigDocument } from "../../src/synchronization/config-codec.ts";

export const packages = {
  codex: "@openai/codex",
  "claude-code": "@anthropic-ai/claude-code",
};
export type NativeTarget = keyof typeof packages;

const home = "/home/node";
const marker = "canonfig-fixture.mjs";
const name = "canonfig-check";

export function fixture(id: NativeTarget) {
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

function buildImage(id: NativeTarget | "opencode", version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a stable version");
  const pkg = id === "opencode" ? "opencode-ai" : packages[id];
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

export function openCodeReader(version: string) {
  const image = buildImage("opencode", version);
  return (relative: string, content: string | Uint8Array, feature: "skills" | "agents" | "commands", marker: string) => {
    const command = feature === "skills" ? "skill" : "config";
    const run = inspectFile(image, 'mkdir -p "$(dirname "$1")"; cat > "$1"; opencode debug "$2"',
      [relative, command], content);
    if (run.status !== 0) throw new Error("OpenCode inspection failed: " + run.stderr.slice(0, 200));
    const resolved = JSON.parse(run.stdout);
    if (command === "skill") return resolved.some((skill: { name: string }) => skill.name === marker);
    return Object.hasOwn((feature === "agents" ? resolved.agent : resolved.command) ?? {}, marker);
  };
}

export function probe(id: NativeTarget, version: string) {
  const image = buildImage(id, version);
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

if (import.meta.main) {
  const [id, ...versions] = process.argv.slice(2);
  if ((id !== "codex" && id !== "claude-code") || versions.length !== 2) throw new Error("Supply a native target and two versions");
  for (const version of versions) {
    const status = probe(id, version);
    console.log(id, version, status);
    if (status !== "pass") process.exitCode = 1;
  }
}
