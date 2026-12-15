import { basename, dirname, join } from "node:path";
import { xdgCacheHome, xdgDataHome } from "../projection/adapters/shared.ts";
import type { HarnessLayout, RootContext } from "../projection/harness.ts";
import type { TargetId } from "../projection/model.ts";
import { sharedSkillsOwner } from "../projection/plan.ts";
import { sessionStores, type BackupCategory, type BackupPolicy } from "./backup.types.ts";

export type CaptureCategory = BackupCategory | "credentials";
export interface HarnessRoot {
  readonly harness: string;
  readonly root: string;
  readonly categories?: ReadonlySet<CaptureCategory>;
}

// Only pick named stores. A harness root can also contain unrelated projects and private state.
const stores = new Map<TargetId, Partial<Record<CaptureCategory, readonly string[]>>>([
  ["codex", { configuration: ["rules"], plugins: ["plugins"], memory: ["memories"], history: ["history.jsonl"], credentials: ["auth.json"], caches: ["cache"] }],
  ["claude-code", { plugins: ["plugins"], memory: ["projects"], history: ["history.jsonl", "file-history"], credentials: [".credentials.json"], caches: ["cache"] }],
  ["oh-my-pi", { memory: ["memories"], history: ["history.db"] }],
  ["pi", { credentials: ["auth.json"] }],
  ["cursor", { plugins: ["extensions"] }],
  ["copilot-cli", { history: ["command-history-state"], plugins: ["plugin-data"] }],
  ["kimi", { history: ["user-history"], credentials: ["credentials"] }],
  ["hermes", { configuration: ["SOUL.md"], memory: ["memories"], credentials: ["auth.json", ".env"], caches: ["cache"] }],
  ["qwen", { memory: ["memory.md"], history: ["file-history"], credentials: ["oauth_creds.json", ".env"] }],
  ["zcode", { plugins: ["cli/plugins"], credentials: ["credentials"] }],
]);

export function selectedCategories(policy: BackupPolicy) {
  const selected = new Set<CaptureCategory>(policy.harnesses.categories);
  if (policy.harnesses.mode === "selected" && policy.includeCredentials) selected.add("credentials");
  return selected;
}

export function selectedRoots(policy: BackupPolicy, context: RootContext, layouts: readonly { harness: TargetId; layout: HarnessLayout }[]): HarnessRoot[] {
  const selected = selectedCategories(policy);
  const paths = new Map<string, { harness: string; root: string; categories: Set<CaptureCategory> }>();
  for (const { harness, layout } of layouts) {
    const add = (category: CaptureCategory, root: string, owner: string = harness) => {
      if (!selected.has(category)) return;
      const entry = paths.get(root);
      if (entry) entry.categories.add(category);
      else paths.set(root, { harness: owner, root, categories: new Set([category]) });
    };
    for (const category of selected) {
      for (const path of stores.get(harness)?.[category] ?? []) add(category, join(layout.root, path));
    }
    const data = harness === "amp" ? join(context.home, ".local", "share", "amp")
      : harness === "opencode" || harness === "kilo" ? join(xdgDataHome(context), harness) : layout.root;
    for (const path of sessionStores[harness]) add("sessions", join(data, path));
    if (harness === "opencode" || harness === "kilo") add("credentials", join(data, "auth.json"));
    if (harness === "devin") add("credentials", join(context.platform === "windows" ? layout.root : join(xdgDataHome(context), harness), "credentials.toml"));
    if (harness === "opencode" || harness === "kilo" || harness === "amp") add("caches", join(xdgCacheHome(context), harness));
    for (const path of layout.credentials ?? []) add("credentials", path);
    for (const source of layout.skillSources) add("skills", source.path, source.shared ? sharedSkillsOwner : harness);

    for (const surface of layout.surfaces) {
      const { id, target } = surface;
      if (surface.kind === "config") {
        for (const path of [target, ...surface.alternatives ?? []]) {
          // These harnesses mix provider keys into their settings files.
          if ((harness === "kimi" || harness === "grok-build") && id === "config") {
            if (!policy.includeCredentials) continue;
            add("credentials", path);
          }
          if (id !== "mcp") add("configuration", path);
          if (id === "mcp" || surface.keys.some(key => key.startsWith("mcp") || key === "amp\\.mcpServers")) add("mcp", path);
          if (surface.keys.includes("hooks")) add("plugins", path);
        }
      } else if (id === "agents" || id === "droids") add("agents", target);
      else if (id === "skills") add("skills", target);
      else if (id === "plugin" || id === "extension") add("plugins", dirname(target));
      else if (id === "hooks") add("plugins", basename(target) === "canonfig.json" ? dirname(target) : target);
      else if (["instructions", "rules", "commands", "prompts"].includes(id)) add("configuration", target);
    }
  }
  return [...paths.values()];
}
