// The demo's Shield page: made-up log entries and plugins in the shape /api/shield returns, so the same page
// renders live and demo data. Changes stay in memory, like the rest of the demo.
import { useState } from "react";
import type { GuiLocalChange, GuiShield, GuiShieldRequest } from "../../../src/gui/contract/shield";
import type { ShieldSlice, Workspace } from "./workspace-types";

const READY = { loading: false, error: null };
const NOTE = "Hooks apply after sync and client reload. Hard protection applies only to shield run. Mixed config files stay writable for native authentication.";

/** Only a Follower keeps changes to what a Source publishes. */
const CHANGES: ReadonlyArray<GuiLocalChange> = [
  { item: "skills/code-review", state: "conflict", conflicts: ["SKILL.md"], published: true, digest: "1",
    difference: "SKILL.md\n-Read the whole diff before you comment.\n+Read the diff and the files around it before you comment." },
  { item: "instructions", state: "merged", conflicts: [], published: true, digest: "2", difference: "AGENTS.md\n-Ask before a release.\n+Ask before a release, except on this machine." },
];

/** Times count back from when the demo opened, so the entries always read as today, yesterday and this week. */
function seed(role: "source" | "follower", folder: string): GuiShield {
  const now = Date.now();
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  return {
    duplicates: ["review-pr", "release-check", "notes"].map((name, index) => ({
      name, privatePath: `~/.codex/skills/${name}`, sharedPath: `~/.agents/skills/${name}`,
      ...(index === 2 ? { replacement: "missing" as const, differs: null }
        : { replacement: "verified" as const, differs: true, digest: String(index).repeat(64) }),
    })),
    hookHarnesses: ["amp", "claude-code", "codex", "copilot-cli", "opencode"],
    status: { enabled: true, hard: false, scope: role === "source" ? "canonical" : "local", destination: role === "source" ? folder : `${folder}/local`,
      projected: ["amp", "claude-code", "codex", "copilot-cli", "opencode"], excludedPlugins: ["scrape-everything"], note: NOTE },
    changes: role === "follower" ? CHANGES : [],
    held: [{ path: "~/.claude/agents/reviewer.md", reason: "It was changed on this machine in a way sync cannot save.", droppable: true, digest: "3" }],
    log: [
      { at: ago(1.5), kind: "blocked", harness: "claude-code", path: "~/.claude/agents/reviewer.md" },
      { at: ago(2.1), kind: "ingested", path: "~/.claude.json", item: "mcp/linear" },
      { at: ago(5), kind: "ingested", path: "~/.claude/skills/web-design-guidelines", item: "skills/web-design-guidelines" },
      { at: ago(25.9), kind: "blocked", harness: "claude-code", installer: "claude plugin install" },
      { at: ago(26), kind: "installed", installer: "plugin", items: ["plugins/session-notes"] },
      { at: ago(28), kind: "failed", harness: "codex", reason: "EACCES" },
      { at: ago(30), kind: "ingested", path: "~/.codex/config.toml", item: "mcp/postgres" },
      { at: ago(30), kind: "ingested", path: "~/.config/opencode/plugins/opencode-git-guard", item: "plugins/opencode-git-guard" },
      { at: ago(75), kind: "ingested", path: "~/.claude/plugins/commit-helper", item: "plugins/commit-helper" },
      { at: ago(98), kind: "ingested", path: "~/.config/amp/plugins/scrape-everything", item: "plugins/scrape-everything" },
    ],
    plugins: [
      { id: "scrape-everything", harnesses: ["amp"], entries: ["package/index.js"], requires: [], digest: "d".repeat(64), reviewed: false },
      { id: "session-notes", harnesses: ["claude-code"], entries: ["package/.claude-plugin/plugin.json"], requires: [], digest: "a".repeat(64), reviewed: false },
      { id: "opencode-git-guard", harnesses: ["opencode"], entries: ["index.js"], requires: ["tools/gh"], digest: "b".repeat(64), reviewed: false },
      { id: "commit-helper", harnesses: ["claude-code"], entries: [".claude-plugin/commands/commit.md"], requires: [], digest: "c".repeat(64), reviewed: true },
    ],
  };
}

/** The same transitions `canonfig shield` makes: policy changes wait for a sync, reviews and exclusions apply at once. */
function apply(shield: GuiShield, request: GuiShieldRequest): GuiShield {
  const { status } = shield;
  switch (request.action) {
    case "archive": return { ...shield, duplicates: shield.duplicates.filter(copy => !request.selected.some(item => item.digest === copy.digest)) };
    case "enable": return { ...shield, status: { ...status, enabled: true, hard: request.hard } };
    case "disable": return { ...shield, status: { ...status, enabled: false, hard: false } };
    case "review": return { ...shield, plugins: shield.plugins.map((plugin) => plugin.id === request.id ? { ...plugin, reviewed: true } : plugin) };
    case "exclude": return {
      ...shield,
      status: { ...status, excludedPlugins: [...new Set([...status.excludedPlugins, request.id])] },
    };
    case "include": return {
      ...shield, status: { ...status, excludedPlugins: status.excludedPlugins.filter((id) => id !== request.id) },
    };
    case "drop-held": return { ...shield, held: shield.held.filter(({ path }) => path !== request.path) };
    // A settled or merged change stays listed; the other choices end it.
    case "decide-change": return {
      ...shield, changes: request.decision === "keep"
        ? shield.changes.map((change) => change.item === request.item ? { ...change, state: "merged", conflicts: [] } : change)
        : shield.changes.filter((change) => change.item !== request.item),
    };
  }
}

/** The demo provider is keyed by role (simulated-app.tsx), so each role starts from its own seed. */
export function useSimulatedShield(role: "source" | "follower", { folderPath, local, setLocal, demoWatch }: Pick<Workspace, "folderPath" | "local" | "setLocal" | "demoWatch">): ShieldSlice {
  const [archiveDirectory, setArchiveDirectory] = useState<string | null>(null);
  const [shield, setShield] = useState(() => seed(role, folderPath));
  const changes = shield.changes.map((change): GuiLocalChange =>
    local.some((item) => item.category === "skills" && item.id === change.item)
      ? { ...change, state: "shadowed", conflicts: [] } : change);
  return {
    archiveDirectory, data: { ...shield, changes, plugins: shield.plugins.filter(({ id }) => !shield.status.excludedPlugins.includes(id)) }, state: READY, action: READY,
    run: async (request) => {
      if (request.action === "archive") {
        if (!request.selected.every(item => shield.duplicates.some(copy => copy.name === item.name && copy.digest === item.digest))) return false;
        setArchiveDirectory(`${folderPath}/.backups/codex-skills/demo`);
      }
      if (role === "follower" && (request.action === "enable" || request.action === "disable")) {
        await demoWatch?.setWatch(request.action === "enable");
      }
      if (request.action === "decide-change" && request.decision === "detach") {
        const id = request.item;
        const summary = "Kept from a published skill";
        setLocal((items) => [
          ...items.filter((item) => item.id !== id),
          { id, category: "skills", path: `${id}/SKILL.md`, summary, detail: { Description: summary, Body: "Read the diff and the files around it before you comment." } },
        ]);
      }
      setShield((current) => apply(current, request));
      return true;
    },
  };
}
