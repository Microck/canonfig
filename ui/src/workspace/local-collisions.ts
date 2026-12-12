import type { LocalCategory, LocalItem } from "@/shared/metadata";
import type { Workspace } from "./workspace-types";

/** Singular names used in shadowing notices (src/projection/folder.ts addLocal). */
export const LOCAL_ONE: Record<LocalCategory, string> = { instructions: "instructions", rules: "rule", skills: "skill", agents: "agent", commands: "command", mcp: "MCP server", settings: "setting" };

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
