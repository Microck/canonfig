// Pure harness, surface-routing, and conflict-diff data structures and helpers for the Machine Map.
import {
  SURFACE_CATEGORIES,
  SURFACE_NAMES,
  type FollowerState,
  type HarnessId,
  type SurfaceCategory,
} from "@/shared/metadata";
import type { StatusKind } from "@/shared/shared";

export interface DiffLine {
  kind: "ctx" | "del" | "add" | "hunk";
  oldLine?: number;
  newLine?: number;
  text: string;
  /** Expandable unchanged context lines hidden behind a hunk divider. */
  hiddenLines?: DiffLine[];
}

export interface HarnessDiffFile {
  fileLabel: string;
  fullPath: string;
  /** Text diff lines when text-diffable; omitted for binary files. */
  diff?: DiffLine[];
  /** Present when the file is binary or exceeds text preview safety limits. */
  binary?: {
    profileSize: string;
    localSize: string;
    profileDigest: string;
    localDigest: string;
    reason: string;
  };
}

export interface HarnessIssueDetails {
  category: SurfaceCategory;
  title: string;
  fileLabel: string;
  fullPath: string;
  summary: string;
  editedAgo?: string;
  /** Unified diff comparing Source profile (del) vs local machine file (add) for drift issues. */
  diff?: DiffLine[];
  /** Optional multi-file conflict set (large diffs, multi-hunk files, binary fallbacks). */
  files?: HarnessDiffFile[];
  /** Structured diagnostic facts for sign-in or failed sync issues. */
  facts?: Array<{ label: string; value: string }>;
}

export interface MachineHarness {
  id: HarnessId;
  installed: boolean;
  /** Listed in Source canonfig.jsonc harnesses. */
  listed: boolean;
  /** Excluded locally in this machine's local/local.jsonc. */
  excluded: boolean;
  /** Keep native MCP servers untouched on this machine. */
  preserveMcp: boolean;
  /** Pin root path, or null before first takeover. */
  root: string | null;
  /** Latest takeover backup snapshot id, or null. */
  snapshot: string | null;
  /** Per-harness sync state on followers; undefined when not reported. */
  state?: FollowerState;
  /** Optional specific note when drift, sign-in, or failure applies. */
  issueNote?: string;
  /** Optional structured conflict diff or diagnostic details for direct GUI inspection. */
  issue?: HarnessIssueDetails;
}

export interface MachineHarnessSet {
  /** undefined means this machine has not sent a harness report yet; [] means none were detected. */
  harnesses: readonly MachineHarness[] | undefined;
  /** Whether local exclusions, native MCP, and takeover restores can be triggered directly on this machine. */
  localEditable: boolean;
  /** Skill names preserved in local/local.jsonc exclusions.skills on this machine. */
  keptSkills?: readonly string[];
  /** True while a live configuration write is in flight. */
  busy?: boolean;
}

export type HarnessIssueResolution = "keep-local" | "use-profile" | "sign-in" | "retry";

export interface MachineHarnessActions {
  onToggleListed?: (id: HarnessId, listed: boolean) => void;
  onToggleSurface?: (id: HarnessId, category: SurfaceCategory) => void;
  onSetAllSurfaces?: (id: HarnessId, mode: "all" | "none") => void;
  onToggleExcluded?: (machineId: string, id: HarnessId, excluded: boolean) => void;
  onTogglePreserveMcp?: (machineId: string, id: HarnessId, preserveMcp: boolean) => void;
  onRestoreSnapshot?: (machineId: string, id: HarnessId, snapshotId: string) => void;
  onResolveIssue?: (machineId: string, id: HarnessId, mode: HarnessIssueResolution) => void;
  onRetryConnection?: (machineId: string) => void;
}

export interface SurfaceHubSummary {
  count: number;
  summary: string;
}

export function isHarnessManaged(h: Pick<MachineHarness, "installed" | "listed" | "excluded">): boolean {
  return h.installed && h.listed && !h.excluded;
}

export function supportedSurfacesFor(
  id: HarnessId,
  supportedByHarness?: Readonly<Record<string, readonly string[]>>,
): SurfaceCategory[] {
  const raw = supportedByHarness?.[id];
  if (!raw || raw.length === 0) return [...SURFACE_CATEGORIES];
  return SURFACE_CATEGORIES.filter((cat) => raw.includes(cat));
}

export function effectiveSurfacesFor(
  id: HarnessId,
  surfaces: Partial<Record<HarnessId, SurfaceCategory[]>>,
  supportedByHarness?: Readonly<Record<string, readonly string[]>>,
): SurfaceCategory[] {
  const supported = supportedSurfacesFor(id, supportedByHarness);
  const override = surfaces[id];
  if (override === undefined) return supported;
  return supported.filter((cat) => override.includes(cat));
}

export function surfaceShortLabel(category: SurfaceCategory): string {
  switch (category) {
    case "instructions":
      return "AGENTS.md";
    case "mcp":
      return "MCP";
    default:
      return SURFACE_NAMES[category];
  }
}

/** Middle-truncate long paths so both the root prefix and distinguishing tail remain visible. */
export function middleTruncatePath(value: string, maxChars = 50): string {
  if (value.length <= maxChars) return value;
  const tailLen = Math.max(16, Math.floor(maxChars * 0.48));
  const headLen = Math.max(12, maxChars - tailLen - 1);
  return `${value.slice(0, headLen)}…${value.slice(-tailLen)}`;
}

export function harnessDisplayStatus(
  h: MachineHarness,
  isSelf: boolean,
): { kind: StatusKind; label: string; detail: string } {
  if (h.excluded) {
    return {
      kind: "off",
      label: "Excluded here",
      detail: "Excluded in local/local.jsonc. Canonfig leaves this harness alone on this machine.",
    };
  }
  if (!h.listed && h.installed) {
    return {
      kind: "off",
      label: "Installed, not listed",
      detail: "Detected on this machine, but not listed in canonfig.jsonc yet.",
    };
  }
  if (!h.listed) {
    return {
      kind: "off",
      label: "Not listed",
      detail: "Not listed in canonfig.jsonc and not installed.",
    };
  }
  if (!h.installed) {
    return {
      kind: "warn",
      label: "Listed, not installed",
      detail: "Canonfig will back it up and start syncing once the tool is installed.",
    };
  }
  if (h.state === "drift") {
    return {
      kind: "warn",
      label: isSelf ? "You edited this" : "Edited on that machine",
      detail: h.issueNote ?? "A managed file was changed locally. Canonfig holds that item until settled.",
    };
  }
  if (h.state === "human-action") {
    return {
      kind: "act",
      label: "Needs you",
      detail: h.issueNote ?? "Waiting for a manual step on this machine.",
    };
  }
  if (h.state === "failed") {
    return {
      kind: "bad",
      label: "Update failed",
      detail: h.issueNote ?? "Last update failed and rolled back.",
    };
  }
  if (h.state === "offline") {
    return {
      kind: "offline",
      label: "Can't reach Source",
      detail: "Waiting for this machine to reconnect.",
    };
  }
  if (h.state === "converged") {
    return {
      kind: "ok",
      label: isSelf ? "Managed here" : "Up to date",
      detail: "Listed, installed, and converged.",
    };
  }
  if (h.root === null) {
    return {
      kind: "off",
      label: "Ready for first sync",
      detail: "Listed and installed. Will be backed up and synced on the next update.",
    };
  }
  return {
    kind: "off",
    label: isSelf ? "Managed here" : "Managed there",
    detail: "Listed, installed, and not excluded. Sync state is not reported per harness.",
  };
}

export type DisplayDiffItem =
  | { kind: "hunk"; hunkKey: string; text: string; hiddenCount: number; expanded: boolean }
  | { kind: "line"; line: DiffLine };

export type SplitDisplayRow =
  | { kind: "hunk"; hunkKey: string; text: string; hiddenCount: number; expanded: boolean }
  | { kind: "pair"; left?: DiffLine; right?: DiffLine };

export function normalizeDiffFiles(issue: HarnessIssueDetails): HarnessDiffFile[] {
  if (issue.files && issue.files.length > 0) return issue.files;
  if (issue.diff && issue.diff.length > 0) {
    return [{ fileLabel: issue.fileLabel, fullPath: issue.fullPath, diff: issue.diff }];
  }
  return [];
}

export function countDiffStats(file: HarnessDiffFile): { added: number; removed: number; hunks: number } {
  if (file.binary || !file.diff || file.diff.length === 0) {
    return { added: 0, removed: 0, hunks: 0 };
  }
  let added = 0;
  let removed = 0;
  let hunkDividers = 0;
  for (const line of file.diff) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
    else if (line.kind === "hunk") hunkDividers += 1;
  }
  const startsWithHunk = file.diff[0]?.kind === "hunk";
  return { added, removed, hunks: Math.max(1, hunkDividers + (startsWithHunk ? 0 : 1)) };
}

export function flattenDiffItems(
  lines: readonly DiffLine[],
  fileIdx: number,
  expandedHunks: ReadonlySet<string>,
): DisplayDiffItem[] {
  const out: DisplayDiffItem[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (line.kind === "hunk") {
      const hunkKey = `${fileIdx}:${i}`;
      const hidden = line.hiddenLines ?? [];
      const expanded = expandedHunks.has(hunkKey);
      out.push({ kind: "hunk", hunkKey, text: line.text, hiddenCount: hidden.length, expanded });
      if (expanded) {
        for (const ctxLine of hidden) {
          out.push({ kind: "line", line: ctxLine });
        }
      }
    } else {
      out.push({ kind: "line", line });
    }
  }
  return out;
}

/** Pair consecutive removed/added diff lines into aligned left (profile) and right (local) rows for split view. */
export function buildSplitDisplayRows(items: readonly DisplayDiffItem[]): SplitDisplayRow[] {
  const rows: SplitDisplayRow[] = [];
  let i = 0;
  while (i < items.length) {
    const cur = items[i];
    if (!cur) break;
    if (cur.kind === "hunk") {
      rows.push(cur);
      i += 1;
      continue;
    }
    if (cur.line.kind === "ctx") {
      rows.push({ kind: "pair", left: cur.line, right: cur.line });
      i += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < items.length) {
      const item = items[i];
      if (!item || item.kind !== "line" || item.line.kind !== "del") break;
      dels.push(item.line);
      i += 1;
    }
    while (i < items.length) {
      const item = items[i];
      if (!item || item.kind !== "line" || item.line.kind !== "add") break;
      adds.push(item.line);
      i += 1;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k += 1) {
      rows.push({ kind: "pair", left: dels[k], right: adds[k] });
    }
  }
  return rows;
}
