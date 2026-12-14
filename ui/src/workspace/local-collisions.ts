import type { LocalCategory, LocalItem, Resource } from "@/shared/metadata";
import type { Workspace } from "./workspace-types";

/** Singular names used in shadowing notices (src/projection/folder.ts addLocal). */
export const LOCAL_ONE: Record<LocalCategory, string> = { instructions: "instructions", rules: "rule", skills: "skill", plugins: "plugin", agents: "agent", commands: "command", mcp: "MCP server", settings: "setting" };

/** Whether two settings key paths name the same key or one sits inside the other. */
export const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/**
 * Whether a local item shadows a published item or setting key on this machine, or null.
 * local/AGENTS.md appends after published instructions rather than shadowing.
 */
export function shadowingOf(l: LocalItem, ws: Pick<Workspace, "resources">): string | null {
  if (l.category === "instructions") return null;
  const name = l.id.slice(l.category.length + 1);
  if (l.category === "settings") {
    const published = Object.keys(ws.resources.find((r) => r.id === l.id)?.keys ?? {});
    for (const key of Object.keys(l.keys ?? {})) {
      const clash = published.find((p) => overlaps(key, p));
      if (clash) return `local setting ${name} ${key} overrides published setting ${clash} on this machine`;
    }
    return null;
  }
  return ws.resources.some((r) => r.change !== "added" && r.id === l.id)
    ? `local ${LOCAL_ONE[l.category]} ${name} overrides published ${LOCAL_ONE[l.category]} ${name} on this machine`
    : null;
}

export type EffectiveRule = {
  id: string;
  path: string;
  detail: Record<string, string>;
  origin: "published" | "local";
};

/** Merge published and machine-local rules with local-wins shadowing, matching src/projection/folder.ts. */
export function effectiveRules(published: readonly Resource[], local: readonly LocalItem[]): EffectiveRule[] {
  const localRules = local.filter((item) => item.category === "rules");
  const shadowed = new Set(localRules.map((item) => item.id));
  return [
    ...published
      .filter((item) => item.category === "rules" && item.change !== "removed" && !shadowed.has(item.id))
      .map((item) => ({ id: item.id, path: item.path, detail: item.detail, origin: "published" as const })),
    ...localRules.map((item) => ({ id: item.id, path: item.path, detail: item.detail ?? {}, origin: "local" as const })),
  ];
}

/** Merge local settings keys over published keys, dropping overlapped published keys (src/projection/folder.ts). */
export function effectiveSettingsKeys(
  published: Readonly<Record<string, string>> | undefined,
  local: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const localEntries = Object.entries(local ?? {});
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(published ?? {})) {
    if (!localEntries.some(([localKey]) => overlaps(key, localKey))) merged[key] = value;
  }
  for (const [key, value] of localEntries) merged[key] = value;
  return merged;
}
