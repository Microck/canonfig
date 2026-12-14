import { checkSurfaces, type Evidence } from "./surfaces.ts";
import { Schema } from "effect";
import { sha256Hex } from "../../src/profile/profile-codec.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { BUILTIN_ADAPTERS } from "../../src/projection/adapters/index.ts";
import type { TargetId } from "../../src/projection/model.ts";
import { packages, probe, type NativeTarget } from "./probe.ts";

type ReleaseSources = Partial<Record<TargetId, string>>;
const npmSources = {
  cursor: undefined, devin: undefined, antigravity: undefined, hermes: undefined, kimi: undefined,
  ...packages, amp: "@sourcegraph/amp", pi: "@earendil-works/pi-coding-agent",
  "oh-my-pi": "@oh-my-pi/pi-coding-agent", "factory-droid": "@factory/cli",
  "copilot-cli": "@github/copilot", "grok-build": "@xai-official/grok",
  opencode: "opencode-ai", kilo: "@kilocode/cli", qwen: "@qwen-code/qwen-code",
} satisfies ReleaseSources;

export function stablePair(versions: string[], latest: string) {
  const stable = versions.filter(v => /^\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const index = stable.indexOf(latest);
  if (index < 1) throw new Error("Missing stable release pair");
  return [stable[index - 1]!, latest] as const;
}

async function retrieve(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(String(response.status));
  return response;
}

async function versions(id: NativeTarget) {
  const metadata = Schema.decodeUnknownSync(Schema.Struct({
    versions: Schema.Record(Schema.String, Schema.Unknown),
    "dist-tags": Schema.Struct({ latest: Schema.String }),
  }))(await (await retrieve("https://registry.npmjs.org/" + packages[id])).json());
  return stablePair(Object.keys(metadata.versions), metadata["dist-tags"].latest);
}

export function confirmed(before: ReturnType<typeof probe>, after: ReturnType<typeof probe>) {
  return before === "pass" && after === "rejected";
}

async function monitor() {
  const prior: Record<string, string> = existsSync("previous/state.json")
    ? JSON.parse(readFileSync("previous/state.json", "utf8")) : {};
  const state: Record<string, string> = {};
  const lines = ["# Harness compatibility", "", "Changes since the last observation. Missing sources retain their last fingerprint.", ""];
  const regressions = [];
  let failed = false;
  const coverage: Partial<Record<TargetId, Evidence[]>> = {};
  for (const adapter of BUILTIN_ADAPTERS) {
    const { id, docs } = adapter.descriptor;
    lines.push("## " + id);
    const pkg = npmSources[id];
    const urls = docs.map(url => url.split("#")[0]!.replace(/^https:\/\/github.com\/([^/]+\/[^/]+)\/blob\//, "https://raw.githubusercontent.com/$1/"));
    if (pkg && !Object.hasOwn(packages, id)) urls.push("https://registry.npmjs.org/" + pkg + "/latest");
    if (id === "kimi") urls.push("https://pypi.org/pypi/kimi-cli/json");
    if (id === "hermes") urls.push("https://api.github.com/repos/NousResearch/hermes-agent/releases/latest");
    let openCodeVersion: string | undefined;
    const observations = await Promise.all([...new Set(urls)].map(async url => {
      try {
        const response = await retrieve(url);
        const release = url.endsWith("/latest") || url.endsWith("/json");
        const metadata = release ? Schema.decodeUnknownSync(Schema.Struct({
          version: Schema.optional(Schema.String),
          info: Schema.optional(Schema.Struct({ version: Schema.String })),
          tag_name: Schema.optional(Schema.String),
        }))(await response.json()) : undefined;
        const value = metadata ? Schema.decodeUnknownSync(Schema.NonEmptyString)(metadata.version ?? metadata.info?.version ?? metadata.tag_name) :
          sha256Hex((await response.text())
            .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
        if (id === "opencode" && release) openCodeVersion = value;
        state[url] = value;
        const changed = prior[url] && prior[url] !== value;
        if (changed || release) return "- " + (changed ? "Changed " : "") + url + (release ? " " + value : "");
      } catch {
        if (prior[url]) state[url] = prior[url];
        return "- Unavailable " + url;
      }
    }));
    lines.push(...observations.filter((line): line is string => !!line));
    if (observations.every(line => line?.startsWith("- Unavailable"))) failed = true;
    const rows = await checkSurfaces(adapter, true, openCodeVersion);
    coverage[id] = rows;
    if (id === "codex" || id === "claude-code") {
      const mcp = rows.find(row => row.feature === "mcp")!;
      try {
        const [previous, latest] = await versions(id);
        const registry = "https://registry.npmjs.org/" + packages[id] + "/latest";
        state[registry] = latest;
        if (prior[registry] && prior[registry] !== latest) lines.push("- Changed " + registry + " " + latest);
        const before = probe(id, previous);
        const after = probe(id, latest);
        mcp.detail += ` · native MCP: ${previous} ${before}, ${latest} ${after}`;
        if (confirmed(before, after)) regressions.push({ id, previous, latest });
        if (before !== "pass" || after !== "pass") failed = true;
        if (mcp.upstream !== "failed") {
          mcp.upstream = after === "pass" ? "verified" : after === "rejected" ? "failed" : "unverifiable";
        }
      } catch (error) {
        console.error(error);
        mcp.detail += " · native check unavailable";
        failed = true;
      }
    }
    lines.push("", "| Surface | Local | Independent | Evidence |", "|---|---|---|---|");
    for (const row of rows) {
      if (row.local === "failed" || row.upstream === "failed") failed = true;
      const detail = row.detail.replaceAll("|", "&#124;").replaceAll("\n", " ");
      lines.push(`| ${row.feature} | ${row.local} | ${row.upstream} | ${detail} |`);
    }
    lines.push("");
  }
  writeFileSync("coverage.json", JSON.stringify(coverage, null, 2));
  writeFileSync("state.json", JSON.stringify(state));
  writeFileSync("regressions.json", JSON.stringify(regressions));
  writeFileSync("report.md", lines.join("\n") + "\n");
  if (failed) process.exitCode = 1;
}

if (import.meta.main) await monitor();
