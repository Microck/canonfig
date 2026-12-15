import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { syncFixture } from "../../tools/compatibility/sync.ts";
import { Ajv } from "ajv";
import { schemaEvidence } from "../../tools/compatibility/references.ts";
import { adapterFor, BUILTIN_ADAPTERS } from "../../src/projection/adapters/index.ts";
import { checkSurfaces } from "../../tools/compatibility/surfaces.ts";
import { patchVersion } from "../../tools/compatibility/patch.ts";
import { expect, it } from "vitest";
import { confirmed, stableGithubPair, stablePair } from "../../tools/compatibility/monitor.ts";
import { inspectSyncedMcp } from "../../tools/compatibility/probe.ts";
import { repairRequest } from "../../tools/compatibility/repair.ts";

it("compares the stable predecessor with the release tagged latest", () => {
  expect(stablePair(["1.10.0", "1.9.9", "1.10.0-beta", "1.12.0", "1.8.0"], "1.10.0"))
    .toEqual(["1.9.9", "1.10.0"]);
  expect(stablePair(["0.0.1797242262-g03eae9", "0.0.1797249645-g0a715d", "0.0.1797264054-g4f961c"], "0.0.1797264054-g4f961c"))
    .toEqual(["0.0.1797249645-g0a715d", "0.0.1797264054-g4f961c"]);
  expect(stableGithubPair([
    { tag_name: "v1.1.0", prerelease: true, draft: false },
    { tag_name: "v1.0.5", prerelease: false, draft: true },
    { tag_name: "v1.0.4", prerelease: false, draft: false },
    { tag_name: "v1.0.3", prerelease: false, draft: false },
  ], "v1.0.4")).toEqual(["1.0.3", "1.0.4"]);
  expect(() => stablePair(["1.0.0"], "1.0.0")).toThrow("Missing stable release pair");
});

it("only submits a reproducible new rejection for repair", () => {
  expect(confirmed("pass", "rejected")).toBe(true);
  expect(confirmed("inconclusive", "rejected")).toBe(false);
  expect(confirmed("rejected", "rejected")).toBe(false);
  expect(confirmed("pass", "inconclusive")).toBe(false);
  expect(confirmed("pass", "pass")).toBe(false);
  expect(() => repairRequest("unknown", "1.0.0", "1.0.1", "mcp")).toThrow("Invalid regression evidence");
});

it.each([
  ["codex", ".codex/config.toml"],
  ["claude-code", ".claude.json"],
] as const)("checks the %s CLI against its actual synced MCP bytes", async (id, path) => {
  const adapter = adapterFor(id);
  const { settingsPath } = await checkSurfaces(adapter);
  const files = await syncFixture(adapter, path, settingsPath);
  const bytes = files[path]!;
  const wrong = bytes.replace("check-server.mjs", "different.mjs");
  expect(wrong).not.toBe(bytes);
  expect(wrong).toContain("check-server");
  const calls: string[] = [];
  const inspect: NonNullable<Parameters<typeof inspectSyncedMcp>[3]> = (_, script, args, input) => {
    expect(args).toEqual([id === "codex" ? "codex" : "claude", "check-server", "check-server.mjs", "/home/node/" + path]);
    const native = script.includes("mcp add ");
    if (native) expect(input).toBe("");
    else expect(script).toContain('cat > "$4"');
    calls.push(native ? "native" : String(input));
    // Model the CLI echoing only the argument it discovers on this path.
    return { status: 0, stdout: native || String(input).includes("check-server.mjs") ? "args: check-server.mjs" : "args: different.mjs",
      pid: 0, output: [], stderr: "", signal: null };
  };
  expect(inspectSyncedMcp(id, "image", files, inspect)).toBe("pass");
  expect(calls.splice(0)).toEqual([bytes]);
  expect(inspectSyncedMcp(id, "image", { ...files, [path]: wrong }, inspect)).toBe("rejected");
  expect(calls.splice(0)).toEqual([wrong, "native", wrong]);
  expect(inspectSyncedMcp(id, "image", { ...files, [path]: "" }, inspect)).toBe("inconclusive");
  expect(calls).toEqual([]);
  const unavailable: typeof inspect = (...args) => {
    const result = inspect(...args);
    return { ...result, status: 1 };
  };
  expect(inspectSyncedMcp(id, "image", files, unavailable)).toBe("inconclusive");
  expect(calls).toEqual([bytes, "native"]);
});

it.each(["codex", "claude-code", "zcode"] as const)("runs the standalone %s probe before checking version count", id => {
  const script = fileURLToPath(new URL("../../tools/compatibility/probe.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", "tsx", script, id], {
    encoding: "utf8", timeout: 15_000,
  });
  // Missing versions stops before the container is built, but only after
  // adapter selection, surface discovery and two real fixture syncs.
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Error: Supply two versions for a native target/);
});

it("requires release notes before incrementing the patch version", () => {
  expect(patchVersion("8.1.9", "\n## Unreleased\n\n- Fix.\n\n## v8.1.9 - 2026-12-01")).toBe("8.1.10");
  expect(() => patchVersion("8.1.9", "\n## v8.1.9 - 2026-12-01")).toThrow("Expected an unreleased fix");
});

it.each(BUILTIN_ADAPTERS.map(adapter => [adapter.descriptor.id] as const))("checks every declared %s surface", async id => {
  const { rows, mcpPath } = await checkSurfaces(adapterFor(id));
  expect(mcpPath).toBeTruthy();
  const features = Object.entries(adapterFor(id).descriptor.capabilities)
    .filter(([, level]) => level !== "unsupported").map(([name]) => name);
  expect(rows.map(row => row.feature)).toEqual(expect.arrayContaining([...features, "paths", "preservation"]));
  expect(rows.filter(row => row.local === "failed")).toEqual([]);
  expect(rows.every(row => row.upstream === "unverifiable")).toBe(true);
});

it("distinguishes invalid settings from keys a schema does not describe", () => {
  const keys = new Set(["model"]);
  const validate = new Ajv().compile({ type: "object", properties: { model: { type: "string" } } });
  expect(schemaEvidence(validate, keys, { model: "example" }, "vendor")).toBe("verified");
  expect(schemaEvidence(validate, keys, { model: false }, "vendor")).toBe("failed");
  expect(schemaEvidence(validate, keys, { hooks: [] }, "community")).toBe("unverifiable");
  expect(schemaEvidence(validate, keys, { hooks: [] }, "vendor")).toBe("failed");
});

it("limits repair requests to features with controlled probes", () => {
  expect(repairRequest("claude-code", "1.0.0", "1.0.1", "rules").title).toContain("rules");
  expect(repairRequest("grok-build", "1.0.0", "1.0.1", "hooks").title).toContain("hooks");
  expect(repairRequest("oh-my-pi", "1.0.0", "1.0.1", "rules").title).toContain("rules");
  expect(repairRequest("hermes", "1.0.3", "1.0.4", "hooks").title).toContain("hooks");
  expect(repairRequest("amp", "0.0.1797249645-g0a715d", "0.0.1797264054-g4f961c", "mcp").title).toContain("MCP");
  expect(repairRequest("zcode", "3.18.2", "4.0.0", "hooks").title).toContain("hooks");
  expect(() => repairRequest("opencode", "1.0.0", "1.0.1", "hooks")).toThrow("Invalid regression evidence");
  expect(() => repairRequest("devin", "1.0.0", "1.0.1", "mcp")).toThrow("Invalid regression evidence");
});

it("keeps the seeded config inside the disposable home", async () => {
  await expect(syncFixture(adapterFor("codex"), "../config.toml")).rejects.toThrow("outside fixture home");
  await expect(syncFixture(adapterFor("claude-code"), ".claude.json", "../settings.json")).rejects.toThrow("outside fixture home");
});

it("reads back the projected Claude files after two real syncs", async () => {
  const files = await syncFixture(adapterFor("claude-code"), ".claude.json", ".claude/settings.json");
  expect(JSON.parse(files[".claude.json"]!)).toMatchObject({
    local_key: "keep", mcpServers: { "check-server": { args: ["check-server.mjs"] } },
  });
  expect(JSON.parse(files[".claude/settings.json"]!)).toMatchObject({
    env: { CANONFIG_PRESERVED: "keep" },
  });
  expect(files[".claude/settings.json"]).toContain("/home/node/.canonfig/.runtime/hook-runner");
  expect(Object.keys(files).some(path => path.includes("state.sqlite"))).toBe(false);
});

it("reads back projected ZCode config and preserved sibling ui keys after two real syncs", async () => {
  const files = await syncFixture(adapterFor("zcode"), ".zcode/cli/config.json", ".zcode/cli/config.json");
  expect(JSON.parse(files[".zcode/cli/config.json"]!)).toMatchObject({
    ui: { theme: "dark", locale: "en-US" },
    mcp: { servers: { "check-server": { type: "stdio", command: "node", args: ["check-server.mjs"] } } },
    hooks: { enabled: true },
  });
  expect(files[".zcode/cli/config.json"]).toContain("/home/node/.canonfig/.runtime/hook-runner");
  expect(files[".zcode/AGENTS.md"]).toContain("check-instructions");
  expect(files[".zcode/agents/check-agent.md"]).toContain("name: check-agent");
  expect(files[".zcode/commands/check-command.md"]).toContain("command-triggered");
  expect(files[".agents/skills/check-skill/SKILL.md"]).toContain("name: check-skill");
});

it("handles separate settings paths on harnesses without a native seed", async () => {
  const adapter = adapterFor("cursor");
  const { mcpPath, settingsPath } = await checkSurfaces(adapter);
  expect(mcpPath).toBeTruthy();
  expect(settingsPath).toBeTruthy();
  const files = await syncFixture(adapter, mcpPath!, settingsPath);
  expect(files[mcpPath!]).toContain("check-server");
});
