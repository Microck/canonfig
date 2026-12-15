import { checkSurfaces, type Evidence } from "./surfaces.ts";
import { Schema } from "effect";
import { sha256Hex } from "../../src/profile/profile-codec.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { BUILTIN_ADAPTERS } from "../../src/projection/adapters/index.ts";
import type { TargetId } from "../../src/projection/model.ts";
import { syncFixture } from "./sync.ts";
import { isLiveTarget, isNativeTarget, packages, probe, probeLive, type NativeTarget, type Verdict } from "./probe.ts";

type ReleaseSources = Partial<Record<TargetId, string>>;
const npmSources = {
  cursor: undefined, devin: undefined, antigravity: undefined, hermes: undefined, kimi: undefined, zcode: undefined,
  ...packages,
} satisfies ReleaseSources;


const sourceFiles = new Map<string, string[]>(Object.entries({
  codex: ["openai/codex", "codex-rs/config/src/loader/local.rs", "codex-rs/core/src/config/schema.rs",
    "codex-rs/core/src/agents_md.rs", "codex-rs/hooks/src/config_rules.rs", "codex-rs/ext/skills/src/loader/discovery.rs"],
  qwen: ["QwenLM/qwen-code", "packages/cli/src/config/settingsSchema.ts", "packages/core/src/config/config.ts"],
  pi: ["earendil-works/pi", "packages/coding-agent/src/core/resource-loader.ts", "packages/coding-agent/src/core/skills.ts",
    "packages/coding-agent/src/core/settings-manager.ts", "packages/coding-agent/src/core/prompt-templates.ts"],
  "oh-my-pi": ["can1357/oh-my-pi", "packages/coding-agent/src/config/settings-defs.ts", "packages/coding-agent/src/config/config-file.ts",
    "packages/coding-agent/src/config/prompt-templates.ts", "packages/coding-agent/src/extensibility/hooks/loader.ts"],
  hermes: ["NousResearch/hermes-agent", "agent/skill_utils.py", "hermes_cli/config.py"],
  opencode: ["anomalyco/opencode", "packages/core/src/config/discovery.ts", "packages/core/src/config/plugin/agent.ts",
    "packages/core/src/config/plugin/command.ts", "packages/core/src/config/plugin/instruction.ts", "packages/core/src/config/plugin/mcp.ts"],
  kilo: ["Kilo-Org/kilocode", "packages/opencode/src/kilocode/config/config.ts", "packages/core/src/v1/config/skills.ts"],
  kimi: ["MoonshotAI/kimi-cli", "src/kimi_cli/config.py", "src/kimi_cli/hooks/config.py"],
  zcode: ["zai-org/ZCode", "apps/zcode-cli/packages/adapters/src/config/schema.ts",
    "apps/zcode-cli/packages/adapters/src/commands/index.ts", "apps/zcode-cli/packages/adapters/src/skills/roots.ts",
    "apps/zcode-cli/packages/adapters/src/context/index.ts", "packages/shared/src/subagent-profile-parser.ts"],
}));

export function stablePair(versions: string[], latest: string) {
  const stable = versions.filter(v => /^\d+\.\d+\.\d+(?:-g[0-9a-f]+)?$/.test(v))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const index = stable.indexOf(latest);
  if (index < 1) throw new Error("Missing stable release pair");
  return [stable[index - 1]!, latest] as const;
}

async function retrieve(url: string) {
  const headers: Record<string, string> = {};
  if (url.startsWith("https://api.github.com/")) {
    headers["User-Agent"] = "canonfig-compatibility-monitor";
    headers.Accept = "application/vnd.github+json";
    const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
    if (token) headers.Authorization = "Bearer " + token;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), headers });
  if (!response.ok) throw new Error(String(response.status));
  return response;
}

export function stableGithubPair(
  releases: ReadonlyArray<{ readonly tag_name: string; readonly prerelease: boolean; readonly draft: boolean }>,
  latestTag: string,
) {
  const stable = releases
    .filter(item => !item.draft && !item.prerelease && /^v\d+\.\d+\.\d+$/.test(item.tag_name))
    .map(item => item.tag_name.slice(1));
  if (!/^v\d+\.\d+\.\d+$/.test(latestTag)) throw new Error("Missing stable release pair");
  return stablePair(stable, latestTag.slice(1));
}

const githubReleaseRepos = new Map<NativeTarget, string>([
  ["hermes", "NousResearch/hermes-agent"],
  ["zcode", "zai-org/ZCode"],
]);

async function versions(id: NativeTarget) {
  const githubRepo = githubReleaseRepos.get(id);
  if (githubRepo) {
    const releaseSchema = Schema.Struct({ tag_name: Schema.String, prerelease: Schema.Boolean, draft: Schema.Boolean });
    const [releases, latest] = await Promise.all([
      retrieve("https://api.github.com/repos/" + githubRepo + "/releases?per_page=30").then(res => res.json()),
      retrieve("https://api.github.com/repos/" + githubRepo + "/releases/latest").then(res => res.json()),
    ]);
    return stableGithubPair(
      Schema.decodeUnknownSync(Schema.Array(releaseSchema))(releases),
      Schema.decodeUnknownSync(releaseSchema)(latest).tag_name,
    );
  }
  const metadata = Schema.decodeUnknownSync(Schema.Struct({
    versions: Schema.Record(Schema.String, Schema.Unknown),
    "dist-tags": Schema.Struct({ latest: Schema.String }),
  }))(await (await retrieve("https://registry.npmjs.org/" + packages[id])).json());
  return stablePair(Object.keys(metadata.versions), metadata["dist-tags"].latest);
}

export function confirmed(before: Verdict, after: Verdict) {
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
    if (id === "zcode") urls.push("https://api.github.com/repos/zai-org/ZCode/releases/latest");
    const [repository, ...paths] = sourceFiles.get(id) ?? [];
    for (const path of paths) urls.push(`https://raw.githubusercontent.com/${repository}/HEAD/${path}`);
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
          url.startsWith("https://raw.githubusercontent.com/") ? sha256Hex(await response.text()) :
          sha256Hex((await response.text())
            .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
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
    const { rows, mcpPath, settingsPath } = await checkSurfaces(adapter, true);
    coverage[id] = rows;
    for (const row of rows) row.level = row.upstream === "unverifiable" ? "local" : "schema";
    const preservation = rows.find(row => row.feature === "preservation")!;
    let files;
    try {
      if (!mcpPath) throw new Error("Missing MCP destination");
      files = await syncFixture(adapter, mcpPath, settingsPath);
      preservation.detail += " · two converged syncs, identical MCP config and preserved local key";
    } catch (error) {
      preservation.local = "failed";
      preservation.detail += " · " + String(error).slice(0, 300);
    }
    if (files && isNativeTarget(id)) {
      try {
        const [previous, latest] = await versions(id);
        if (id !== "hermes" && id !== "zcode") {
          const registry = "https://registry.npmjs.org/" + packages[id] + "/latest";
          state[registry] = latest;
          if (prior[registry] && prior[registry] !== latest) lines.push("- Changed " + registry + " " + latest);
        }
        const before = probe(id, previous, files);
        const after = probe(id, latest, files);
        for (const [feature, verdict] of Object.entries(after)) {
          const row = rows.find(item => item.feature === feature)!;
          const priorVerdict = before[feature]!;
          row.detail += ` · ${previous} ${priorVerdict}, ${latest} ${verdict}`;
          if (row.local === "verified" && confirmed(priorVerdict, verdict)) regressions.push({ id, feature, previous, latest });
          if (priorVerdict !== "pass" || verdict !== "pass") failed = true;
          if (row.upstream === "failed" || verdict === "inconclusive") continue;
          const behavioral = ((id === "codex" || id === "claude-code") && feature !== "mcp") ||
            (id === "qwen" && ["instructions", "rules", "commands", "hooks", "preservation"].includes(feature)) ||
            (id === "copilot-cli" && ["agents", "hooks"].includes(feature)) ||
            (id === "opencode" && ["instructions", "rules"].includes(feature));
          row.level = behavioral ? "behavioral" : "native";
          row.upstream = verdict === "pass" ? "verified" : "failed";
        }
      } catch (error) {
        console.error(id, error);
        lines.push("- Native inspection unavailable");
        failed = true;
      }
    } else if (files && isLiveTarget(id)) {
      try {
        const after = probeLive(id, files);
        for (const [feature, verdict] of Object.entries(after)) {
          const row = rows.find(item => item.feature === feature)!;
          row.detail += ` · latest ${verdict}`;
          if (verdict !== "pass") failed = true;
          if (row.upstream === "failed" || verdict === "inconclusive") continue;
          row.level = "native";
          row.upstream = verdict === "pass" ? "verified" : "failed";
        }
      } catch (error) {
        console.error(id, error);
        lines.push("- Live CLI inspection unavailable");
        failed = true;
      }
    }
    lines.push("", "| Surface | Local | Independent | Level | Evidence |", "|---|---|---|---|---|");
    for (const row of rows) {
      if (row.local === "failed" || row.upstream === "failed") failed = true;
      if (row.upstream === "unverifiable") row.detail += row.feature === "preservation" ? " · local sync only" : " · no independent confirmation";
      const detail = row.detail.replaceAll("|", "&#124;").replaceAll("\n", " ");
      lines.push(`| ${row.feature} | ${row.local} | ${row.upstream} | ${row.level} | ${detail} |`);
    }
    lines.push("");
  }
  const all = Object.values(coverage).flat();
  const verified = all.filter(row => row.upstream === "verified").length;
  const gaps = all.filter(row => row.upstream === "unverifiable").length;
  lines.splice(2, 0, `Independent checks across ${all.length} rows: ${verified} verified, ${gaps} unverifiable, ${all.length - verified - gaps} failed.`, "");
  writeFileSync("coverage.json", JSON.stringify(coverage, null, 2));
  writeFileSync("state.json", JSON.stringify(state));
  writeFileSync("regressions.json", JSON.stringify(regressions));
  writeFileSync("report.md", lines.join("\n") + "\n");
  if (failed) process.exitCode = 1;
}

if (import.meta.main) await monitor();
