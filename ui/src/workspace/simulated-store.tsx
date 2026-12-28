// Demo state only: actions use local React state, timers, and toasts, not a backend.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { effectiveSurfacesFor, isHarnessManaged } from "@/shared/machine-map/harnesses";
import { describeFilesWritten } from "../../../src/synchronization/sync-progress";
import { demoProjection } from "./demo-projection";
import { effectiveRules, effectiveSettingsKeys } from "./local-collisions";
import {
  DEMO,
  APP_VERSION,
  skillSources,
  upstreamSkills,
  DEMO_SKILLS_REPO,
  HARNESS_NAMES,
  demoFollowerHarnesses as seedFollowerHarnesses,
  followers as seedFollowers,
  followerSelf,
  harnesses as seedHarnesses,
  itemPath,
  profile,
  machine,
  resources as seedResources,
  revisions as seedRevisions,
  secrets as seedSecrets,
  snapshots as seedSnapshots,
  type Follower,
  type Harness,
  type HarnessId,
  type ItemCategory,
  type LocalItem,
  type Resource,
  type SurfaceCategory,
} from "@/shared/data";
import type { Setup } from "@/onboarding/onboarding";
import type { Navigate, WorkspaceRoute } from "./routes";
import { ScreenContext, type ScreenGroup } from "./screen-context";
import { PAGE_TIPS } from "./page-tips";
import { SharedStateProvider, WorkspaceContext, seedSharedValue, sharedKey, useSharedState, useWorkspace } from "./store";
import { followerScheduleKey, secretsRefreshKey, serviceInstalledKey, serviceSinceKey, skillSourcesKey } from "./shared-keys";
import type { Workspace, ChangeGroupsRequest, Invitation, ScannedTool, Secret, PlanItem, ProfileEdit, Run } from "./workspace-types";
import { serviceStartedNow, updateLifecycleKeys, useSimulatedAdministration } from "./simulated-administration";
import { useWorkspaceNavigation } from "./navigation-state";
import type { Schedule } from "./schedule";
import { TransitionError, useStateMachine } from "@/lib/state-machine";
import { pendingChanges, simulatedPlan, transitionPublication, transitionSimulatedFollower, type PublicationEvent, type SimulatedPublication, type SimulatedFollowerEvent, type SimulatedFollowerState } from "./simulated-state";
import { useSimulatedHistory } from "./simulated-history";
import { useSimulatedShield } from "./simulated-shield";
import { useSimulatedToolUpdates } from "./simulated-tools";
import { useSimulatedBackups } from "./simulated-backups";

const READY = { loading: false, error: null };
const SYNC_TICK_MS = 140;
const SYNC_TICKS = 25;
const DEMO_PROFILE_SCHEDULE: Schedule = { cadence: "daily", days: [], time: "09:00" };
const groupsKey = sharedKey<ScreenGroup[]>(profile.groups);


/**
 * The demo follower's plan from revision 7 to 8: the four unpublished items on the Source, gh, Amp's first
 * AGENTS.md (installed since the last update) and one drifted skill.
 */
export const FOLLOWER_PLAN: PlanItem[] = [
  { resource: "rules/typescript", category: "rules", target: "~/.claude/rules/typescript.md", action: "write", reason: "Changed in revision 8. Writes the rule file for Claude Code." },
  { resource: "commands/ship", category: "commands", target: "~/.claude/commands/ship.md", action: "write", demoFileCount: 2, reason: "New in revision 8. Writes the command for Claude Code and OpenCode." },
  { resource: "settings/claude-code", category: "settings", target: "~/.claude/settings.json", action: "merge", reason: "Sets 2 keys. Every other key in the file stays as it is." },
  { resource: "resources/ruff", category: "resources", target: "~/.config/ruff/ruff.toml", action: "merge", reason: "New in revision 8. Sets 2 keys in the file; every other key stays. Canonfig backs up their values first." },
  { resource: "tools/gh", category: "tools", target: "gh", action: "install", reason: "Not installed yet. Runs brew install gh, then checks it starts." },
  {
    resource: "instructions",
    category: "instructions",
    target: "~/.config/amp/AGENTS.md",
    action: "append",
    reason: "Amp is installed here now. Canonfig backs up the file, adds its section at the top and keeps the whole file you have as your text.",
    adoption: { retained: "# Amp on this laptop\n\nAsk the oracle before changing more than 200 lines.\n" },
  },
  {
    resource: "skills/code-review",
    category: "skills",
    target: "~/.canonfig/skills/code-review/SKILL.md",
    action: "skip-drift",
    drift: true,
    reason: "You edited this file after Canonfig applied revision 7. It stays as you left it, and the skill in your harnesses holds at revision 7.",
  },
];

/**
 * The first plan on a follower that just joined: revision 7, the one it downloaded, applied to a machine
 * Canonfig hasn't written to yet. Each harness surface it takes over is backed up first, unless backups are off.
 */
export const JOINED_PLAN: PlanItem[] = [
  {
    resource: "instructions",
    category: "instructions",
    target: "~/.codex/AGENTS.md",
    action: "append",
    reason: "Backs up the Codex instructions file before taking it over. Canonfig adds its section at the top and keeps the whole file you have as your text.",
    adoption: { retained: "# My notes\n\nUse pnpm in every repository.\n" },
  },
  { resource: "skills/code-review", category: "skills", target: "~/.agents/skills/code-review", action: "write", demoFileCount: 3, reason: "Not on this machine yet. Writes the skill's 3 files." },
  { resource: "mcp/context7", category: "mcp", target: "~/.claude.json", action: "merge", reason: "Adds the server to Claude Code's MCP settings. Only those keys change; Canonfig backs up their values first." },
  { resource: "settings/codex", category: "settings", target: "~/.codex/config.toml", action: "merge", reason: "Sets 2 keys and leaves the rest of the file as it is." },
  { resource: "resources/gitconfig", category: "resources", target: "~/.gitconfig", action: "write", reason: "Replaces the file with files/gitconfig. Canonfig backs up what's there first." },
  { resource: "tools/gh", category: "tools", target: "gh", action: "install", reason: "Not installed yet. Runs brew install gh, then checks it starts." },
];


// `source scan` reads the folder's instructions, skills, hook scripts and MCP commands and proposes one tools entry per program it finds.
export const SCANNED_TOOLS = [
  { id: "node", executable: "npx", command: "npx -y @upstash/context7-mcp@2.1.0", file: "canonfig.jsonc", where: "mcp.context7" },
  { id: "prettier", executable: "prettier", command: "prettier --write", file: "hooks/format.sh", where: "line 3" },
  { id: "ripgrep", executable: "rg", command: "rg --files", file: "skills/code-review/SKILL.md", where: "line 12" },
] as const;

export function toolFromScan(f: ScannedTool): Resource {
  return {
    id: `tools/${f.id}`,
    category: "tools",
    path: `canonfig.jsonc tools.${f.id}`,
    groups: [],
    summary: `found in ${f.file}`,
    change: "added",
    detail: { Executable: f.executable, Evidence: `${f.file}, ${f.where}: ${f.command}` },
  };
}

/** The categories onboarding's import offers besides instructions (src/projection/import.ts). */
const IMPORTED: ReadonlySet<string> = new Set(["rules", "skills", "agents", "commands", "mcp"]);

/**
 * Onboarding's import picks (`<harness>/instructions` or `<harness>/<category>/<name>`) as new folder items.
 * Duplicates by name were settled in onboarding, so the first pick of an id wins.
 */
function importedItems(ids: readonly string[]): Resource[] {
  const items = new Map<string, Resource>();
  for (const pick of ids) {
    const [harness, category, name] = pick.split("/");
    const from = `imported from ${HARNESS_NAMES[harness as HarnessId] ?? harness}`;
    if (category === "instructions") {
      if (!items.has("instructions")) items.set("instructions", { id: "instructions", category: "instructions", path: "AGENTS.md", groups: [], summary: from, change: "added", detail: { Body: "" } });
    } else if (name && IMPORTED.has(category) && !items.has(`${category}/${name}`)) {
      items.set(`${category}/${name}`, { id: `${category}/${name}`, category: category as ItemCategory, path: itemPath(category as ItemCategory, name), groups: [], summary: from, change: "added", detail: {} });
    }
  }
  return [...items.values()];
}



/** What onboarding's scan proposes by default: the first two tools it found in the folder. */
const ONBOARDING_PROPOSED = SCANNED_TOOLS.slice(0, 2).map(toolFromScan);

const SEED_RUNS: Run[] = [
  { n: 40, what: "Applied revision 7", when: "Yesterday 08:45" },
  { n: 39, what: "No changes", when: "Oct 26" },
];


type SourceProjectionItem = { step: PlanItem; content: string };

/** The Source demo projects sample rules and settings into Claude Code, with local items shadowing published ones. */
function sourceLocalChanges(resources: Resource[], local: LocalItem[], listed: boolean, surfaces: SurfaceCategory[] | undefined, applied: Map<string, SourceProjectionItem>) {
  const rules = listed && (surfaces?.includes("rules") ?? true);
  const settings = listed && (surfaces?.includes("settings") ?? true);
  const desired = new Map<string, SourceProjectionItem>();
  if (rules) {
    for (const rule of effectiveRules(resources, local)) {
      const reason = rule.origin === "local"
        ? "Projects this machine's local rule to Claude Code (shadows any published rule with the same name)."
        : "Projects this machine's rule to Claude Code.";
      const step: PlanItem = { resource: rule.id, category: "rules", target: `~/.claude/${rule.path}`, action: "write", reason };
      desired.set(rule.id, { step, content: JSON.stringify({ origin: rule.origin, detail: rule.detail }) });
    }
  }
  if (settings) {
    const published = resources.find((item) => item.change !== "removed" && item.id === "settings/claude-code");
    const localSettings = local.find((item) => item.id === "settings/claude-code");
    if (published || localSettings) {
      const merged = effectiveSettingsKeys(published?.keys, localSettings?.keys);
      const keys = Object.entries(merged).sort(([a], [b]) => a.localeCompare(b));
      const step: PlanItem = {
        resource: "settings/claude-code",
        category: "settings",
        target: "~/.claude/settings.json",
        action: "merge",
        reason: "Applies Canonical Folder keys that this machine lets Canonfig manage.",
      };
      desired.set("settings/claude-code", { step, content: JSON.stringify(keys) });
    }
  }

  const changes: { step: PlanItem; desired: SourceProjectionItem | null }[] = [];
  for (const [id, item] of desired) {
    if (applied.get(id)?.content !== item.content) changes.push({ step: item.step, desired: item });
  }
  for (const [id, { step }] of applied) {
    if (desired.has(id)) continue;
    const reason = step.category === "rules" ? "Removes the rule Canonfig wrote." : "Removes the settings keys Canonfig set and keeps the other keys.";
    changes.push({ step: { ...step, action: "remove", reason }, desired: null });
  }
  return changes;
}

/** The demo follower's next revision; a follower that just joined starts on the one it downloaded. */
const DEMO_TARGET_REVISION = 8;
const JOINED_REVISION = 7;



/**
 * A demo stand-in for a revision's fingerprint, not a digest of real file contents: a 32-bit
 * FNV-1a hash of the sequence and change list, shown in the seeded `sha256:xxxx…yyyy` shape so
 * each published revision gets its own value.
 */
function demoDigest(sequence: number, summary: string): string {
  let hash = 0x811c9dc5;
  for (const ch of `${sequence}\n${summary}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193);
  const hex = (hash >>> 0).toString(16).padStart(8, "0");
  return `sha256:${hex.slice(0, 4)}…${hex.slice(4)}`;
}

function useWorkspaceState(route: WorkspaceRoute, navigate: Navigate, setup: Setup | null): Omit<Workspace, "admin" | "shield" | "backup" | "history"> {
  const { role } = route;
  // Fresh out of onboarding, the workspace holds only what the person just set up.
  const newSource = role === "source" && setup?.role === "source" ? setup : null;
  const joined = role === "follower" && setup?.role === "follower" ? setup : null;
  const navigation = useWorkspaceNavigation(route, navigate, joined?.schedule);
  const [publishOpen, setPublishOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [changeGroups, setChangeGroups] = useState<ChangeGroupsRequest | null>(null);

  // Source state. A new Source has no revisions, followers or secrets yet; its folder holds only what
  // onboarding imported from its harnesses and the tools the scan proposed.
  const [initialPublication] = useState<SimulatedPublication>(() => ({
    kind: "idle", resources: newSource ? [...importedItems(newSource.imported), ...(newSource.scan ? ONBOARDING_PROPOSED : [])] : seedResources,
    edits: [], revisions: newSource ? [] : seedRevisions, deliveries: {},
  }));
  const publication = useStateMachine<SimulatedPublication, PublicationEvent>(initialPublication, transitionPublication);
  const { send: sendPublication, current: publicationCurrent } = publication;
  const { resources, revisions } = publication.state;
  const setResources = useCallback((update: Resource[] | ((items: Resource[]) => Resource[])) => { sendPublication({ kind: "resources", update }); }, [sendPublication]);
  const [proposed, setProposed] = useState<string[]>(newSource?.scan ? ONBOARDING_PROPOSED.map((r) => r.id) : []);
  const [followers, setFollowers] = useState<Follower[]>(newSource ? [] : seedFollowers);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [secrets, setSecrets] = useState<Secret[]>(() => newSource ? [] : seedSecrets.map((secret) => ({ ...secret, origin: role === "source" ? "local" : "source" })));
  const publishing = publication.state.kind === "publishing";
  const syncing = Object.entries(publication.state.deliveries).flatMap(([id, delivery]) => delivery.kind === "delivering" ? [id] : []);
  const markProfileEdit = useCallback((edit: ProfileEdit) => { sendPublication({ kind: "edit", edit }); }, [sendPublication]);
  const removeProfileEdit = useCallback((edit: ProfileEdit) => { sendPublication({ kind: "withdraw-edit", edit }); }, [sendPublication]);
  const pending = useMemo(() => pendingChanges(publication.state), [publication.state]);
  const latest = revisions[0]?.sequence ?? 0;
  const nextSequence = latest + 1;
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);
  const later = useCallback((fn: () => void, ms: number) => void timers.current.push(window.setTimeout(fn, ms)), []);
  const readResources = useCallback(() => publicationCurrent.current.resources, [publicationCurrent]);
  const readQueue = useCallback(() => ({ pending: pendingChanges(publicationCurrent.current), nextSequence: (publicationCurrent.current.revisions[0]?.sequence ?? 0) + 1 }), [publicationCurrent]);
  const toolUpdates = useSimulatedToolUpdates(readResources, setResources, later);
  const generation = useRef(0);
  const publishAs = useCallback((reviewer: string, onDone: () => void, restored?: string) => {
    const started = sendPublication({ kind: "publish", reviewer, generation: ++generation.current });
    if (started.kind !== "publishing") throw new TransitionError("Demo publication", started.kind, "publish");
    later(() => {
      const seq = started.sequence;
      const mark = { added: "+", modified: "~", removed: "−" } as const;
      const summary = restored ?? started.frozen.map((change) => `${mark[change.change]}${change.area === "group" ? `group ${change.id}` : change.id}`).join(", ");
      const reachable = followers.filter((follower) => follower.state !== "offline").map((follower) => follower.id);
      sendPublication({ kind: "published", generation: started.generation, revision: { id: `demo-revision-${seq}`, sequence: seq, digest: demoDigest(seq, summary), publishedAt: "Just now", reviewer, changes: summary }, followers: reachable });
      setProposed((previous) => previous.filter((id) => !started.frozen.some((change) => change.area === "item" && change.id === id)));
      onDone();
      toast.success(`Published revision ${seq}`, { description: `Reachable machines receive it next and apply it on their next check.${DEMO ? "\nSaved in this demo workspace." : ""}` });
      reachable.forEach((id, index) => later(() => {
        try { sendPublication({ kind: "delivered", follower: id, sequence: seq, requestId: started.generation }); }
        catch (cause) {
          // A later publication owns this delivery now. Its typed refusal leaves the newer ticket intact.
          if (cause instanceof TransitionError) return;
          throw cause;
        }
        setFollowers((previous) => previous.map((follower) => follower.id === id ? { ...follower, revision: seq, lastRun: "Just now" } : follower));
      }, 1400 + index * 1100));
    }, 1600);
  }, [sendPublication, followers, later]);
  const publish = useCallback((reviewer: string, onDone: () => void) => { publishAs(reviewer, onDone); }, [publishAs]);
  const demoRestoreRevision = useCallback((sequence: number, reviewer: string, onDone: () => void) => {
    // The restored folder replaces unpublished edits, so none of them reach the new revision.
    for (const edit of publicationCurrent.current.edits) removeProfileEdit(edit);
    setResources((items) => items.flatMap((item) => item.change === "added" ? [] : [{ ...item, change: undefined }]));
    publishAs(reviewer, onDone, `restored revision ${sequence}`);
  }, [publicationCurrent, removeProfileEdit, setResources, publishAs]);

  // Harness state on this machine. A machine fresh out of onboarding hasn't taken over any harness yet,
  // so it has no pinned roots and no takeover snapshots.
  const fresh = newSource !== null || joined !== null;
  const [listed, setListed] = useState<HarnessId[]>(() => newSource?.harnesses ?? seedHarnesses.filter((h) => h.listed).map((h) => h.id));
  const [surfaces, setSurfaces] = useState<Partial<Record<HarnessId, SurfaceCategory[]>>>({});
  const [excluded, setExcluded] = useState<HarnessId[]>(() => joined?.excluded ?? (newSource ? [] : seedHarnesses.filter((h) => h.excluded).map((h) => h.id)));
  const harnessRows = useMemo<Harness[]>(
    () =>
      seedHarnesses.map((h) => ({
        ...h,
        listed: listed.includes(h.id),
        excluded: excluded.includes(h.id),
        root: fresh ? null : h.root,
        snapshot: fresh ? null : h.snapshot,
      })),
    [listed, excluded, fresh],
  );
  const [followerHarnesses, setFollowerHarnesses] = useState(() => seedFollowerHarnesses);
  const demoFollowerHarnesses = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(followerHarnesses).map(([id, rows]) => [
          id,
          rows.map((h) => ({ ...h, listed: listed.includes(h.id) })),
        ]),
      ),
    [followerHarnesses, listed],
  );
  const resolveDemoHarnessIssue: NonNullable<Workspace["resolveDemoHarnessIssue"]> = useCallback(
    (machineId, harnessId, mode) => {
      setFollowerHarnesses((prev) => {
        const rows = prev[machineId];
        if (!rows) return prev;
        return {
          ...prev,
          [machineId]: rows.map((h) =>
            h.id === harnessId ? { ...h, state: "converged", issueNote: undefined, issue: undefined } : h,
          ),
        };
      });
      setFollowers((prev) =>
        prev.map((f) => {
          if (f.id !== machineId) return f;
          const resources = f.resources ? { ...f.resources } : undefined;
          if (resources) {
            for (const [k, v] of Object.entries(resources)) {
              if (v === "drift" || v === "human-action" || v === "failed") resources[k] = "converged";
            }
          }
          return { ...f, state: "converged", note: undefined, lastRun: "Just now", ...(resources ? { resources } : {}) };
        }),
      );
      const label = HARNESS_NAMES[harnessId];
      if (mode === "keep-local") {
        toast.success(`Kept local edit for ${label}`, {
          description: `Saved as a local override on that machine.${DEMO ? "\nSimulated in this demo." : ""}`,
        });
      } else if (mode === "use-profile") {
        toast.success(`Applied profile revision to ${label}`, {
          description: `Replaced the held local edit with revision ${latest}.${DEMO ? "\nSimulated in this demo." : ""}`,
        });
      } else if (mode === "sign-in") {
        toast.success(`Signed in for ${label}`, {
          description: `Syncing resumed automatically.${DEMO ? "\nSimulated in this demo." : ""}`,
        });
      } else {
        toast.success(`Retried sync for ${label}`);
      }
    },
    [latest],
  );
  const retryDemoFollowerConnection = useCallback(
    (machineId: string) => {
      const target = followers.find((f) => f.id === machineId);
      setFollowerHarnesses((prev) => {
        const rows = prev[machineId];
        if (!rows) return prev;
        return { ...prev, [machineId]: rows.map((h) => ({ ...h, state: "converged" })) };
      });
      setFollowers((prev) =>
        prev.map((f) =>
          f.id === machineId
            ? { ...f, state: "converged", revision: latest, note: undefined, behind: undefined, lastRun: "Just now" }
            : f,
        ),
      );
      toast.success(`Reconnected ${target?.name ?? "machine"}`, {
        description: `Applied revision ${latest}.${DEMO ? "\nSimulated in this demo." : ""}`,
      });
    },
    [followers, latest],
  );
  const [backups, setBackups] = useState(true);
  const [local, setLocal] = useState<LocalItem[]>(() => (joined ? [] : followerSelf.local));
  const localTargets = useMemo(() => {
    const targets: Record<"instructions" | "skills", HarnessId[]> = { instructions: [], skills: [] };
    for (const harness of harnessRows.filter(isHarnessManaged)) {
      for (const category of effectiveSurfacesFor(harness.id, surfaces, demoProjection.supportedSurfaces)) {
        if (category === "instructions" || category === "skills") targets[category].push(harness.id);
      }
    }
    return targets;
  }, [harnessRows, surfaces]);
  const [delivered, setDelivered] = useState(() => {
    const initial = new Map<LocalItem, HarnessId[]>();
    if (role === "follower") for (const edit of local) {
      if (edit.category === "instructions" || edit.category === "skills") initial.set(edit, localTargets[edit.category]);
    }
    return initial;
  });
  const localProjection = useMemo(() => {
    const delivery: Workspace["localDelivery"][number][] = [];
    const steps: PlanItem[] = [];
    const afterApply = new Map<LocalItem, HarnessId[]>();
    for (const edit of local) {
      const { id, category } = edit;
      if (category !== "instructions" && category !== "skills") continue;
      const item = category === "instructions" ? "AGENTS.md" : id;
      const targets = localTargets[category];
      if (!targets.length) {
        delivery.push({ item, state: "pending", reason: "No installed harness is selected for this item." });
        continue;
      }
      const previous = delivered.get(edit) ?? [];
      const missing = targets.filter(harness => !previous.includes(harness));
      delivery.push({ item, state: missing.length ? "pending" : "delivered" });
      if (missing.length) steps.push({
        resource: id, category, target: missing.map(harness => HARNESS_NAMES[harness]).join(", "), action: "write",
        reason: `Applies this machine's local ${category === "instructions" ? "instructions" : "skill"} to the selected harnesses.`,
      });
      afterApply.set(edit, targets);
    }
    return { delivery, steps, afterApply };
  }, [delivered, local, localTargets]);
  const [update] = useSharedState(updateLifecycleKeys[role === "source" ? "source" : "follower"]);
  const packageVersion = update.kind === "installed" ? update.checked.candidate : APP_VERSION;
  const installedBuild = { packageVersion, sourceDigest: "demo", commit: null };
  const [runningBuild, setRunningBuild] = useState(role === "follower" ? installedBuild : undefined);
  const watchEnabled = runningBuild !== undefined;
  const [appliedSourceItems, setAppliedSourceItems] = useState(() => new Map<string, SourceProjectionItem>());
  const claude = harnessRows.find((harness) => harness.id === "claude-code");
  const sourceChanges = useMemo(() => {
    // Local exclusion and temporary non-detection hold ownership. Unlisting retires it.
    if (role !== "source" || !claude || claude.excluded || (claude.listed && !claude.installed)) return [];
    return sourceLocalChanges(resources, local, claude.listed, surfaces["claude-code"], appliedSourceItems);
  }, [role, claude, resources, local, surfaces, appliedSourceItems]);
  const snapshots = fresh ? [] : seedSnapshots;

  // Follower state. One that just joined has downloaded revision 7 and applied nothing: no runs,
  // nothing interrupted, nothing in its local folder, and the revision's first plan.
  const machineName = joined?.name ?? (role === "source" ? machine.hostname : followerSelf.name);
  const targetRevision = joined ? JOINED_REVISION : DEMO_TARGET_REVISION;
  const [initialFollower] = useState<SimulatedFollowerState>(() => ({
    kind: "enrolled",
    run: role === "source"
      ? { kind: "planned", plan: [] }
      : joined
        ? { kind: "planned", plan: JOINED_PLAN }
        : { kind: "planned", plan: FOLLOWER_PLAN.map((item) => item.action === "skip-drift" ? { ...item, appliedRevision: followerSelf.revision } : item) },
    evidence: {
      appliedRevision: joined || role === "source" ? 0 : followerSelf.revision, humanAction: false,
      runs: joined || role === "source" ? [] : SEED_RUNS,
      kept: joined ? [] : followerSelf.kept,
    },
  }));
  const followerFlow = useStateMachine<SimulatedFollowerState, SimulatedFollowerEvent>(initialFollower, transitionSimulatedFollower);
  const { send: sendFollower, current: followerCurrent } = followerFlow;
  const follower = followerFlow.state;
  const evidence = follower.kind === "enrolled" ? follower.evidence : follower.lastEvidence;
  const running = follower.kind === "enrolled" && follower.run.kind === "applying";
  const completed = follower.kind === "enrolled" && follower.run.kind === "applied";
  const pendingEdits = localProjection.steps.length > 0 || sourceChanges.length > 0;
  const phase = running ? "running" : completed && !pendingEdits ? "done" : "plan";
  const plan = useMemo(() => {
    if (phase !== "plan") return simulatedPlan(follower);
    // A retry preserves held evidence without replaying completed writes or first adoptions.
    const steps = role === "source" ? sourceChanges.map(({ step }) => step)
      : simulatedPlan(follower).filter(step => !completed || step.action === "skip-drift");
    // A revision can adopt one file while a local edit still needs to reach other harnesses.
    const revisionItems = new Set(steps.map(step => step.resource));
    for (const step of localProjection.steps) {
      steps.push(revisionItems.has(step.resource) ? { ...step, resource: `local/${step.resource}` } : step);
    }
    return steps;
  }, [completed, follower, localProjection, phase, role, sourceChanges]);
  const progress = follower.kind === "enrolled" && follower.run.kind === "applying" ? follower.run.progress : phase === "done" ? 100 : 0;
  const seconds = progress / 100 * SYNC_TICKS * SYNC_TICK_MS / 1000;
  const filesWritten = plan.reduce((count, item) =>
    item.status === "done" && ["write", "append", "merge"].includes(item.action)
      ? count + (item.demoFileCount ?? 1) : count, 0);
  const { appliedRevision, humanAction, runs, kept } = evidence;
  const [unenrollOpen, setUnenrollOpen] = useState(false);
  const unenrolled = follower.kind === "unenrolled";
  const isStopped = useCallback(() => followerCurrent.current.kind === "unenrolled", [followerCurrent]);
  const setHumanAction: Workspace["setHumanAction"] = (next) => {
    const current = followerCurrent.current;
    const previous = current.kind === "enrolled" ? current.evidence.humanAction : current.lastEvidence.humanAction;
    const value = typeof next === "function" ? next(previous) : next;
    if (value) throw new TransitionError("Demo follower", current.kind, "create human action");
    sendFollower({ kind: "acknowledge" });
  };
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearInterval(timer.current), []);

  const restore = useCallback(
    (id: string) => {
      const snapshot = seedSnapshots.find((s) => s.id === id);
      if (!snapshot) return;
      const current = followerCurrent.current;
      if (role === "source" && current.kind === "enrolled" && current.run.kind === "applying") {
        toast.error("Wait for Local sync to finish before restoring a backup.");
        return;
      }
      const names = snapshot.harnesses.map((h) => HARNESS_NAMES[h]).join(", ");
      // `restore` runs as a journaled Synchronization Run, so it shows with the others.
      sendFollower({ kind: "restore", snapshot: id });
      setExcluded((prev) => [...new Set([...prev, ...snapshot.harnesses])]);
      setDelivered(previous => new Map([...previous].map(([edit, targets]) =>
        [edit, targets.filter(harness => !snapshot.harnesses.includes(harness))])));
      if (role === "source" && snapshot.harnesses.includes("claude-code")) setAppliedSourceItems(new Map());
      toast.success(`Restored ${names}`, {
        description: `Put back ${snapshot.files} files from ${id}.\nExcluded ${names} on this machine in ~/.canonfig/local/local.jsonc.${DEMO ? "\nSimulated in this demo; no files changed." : ""}`,
      });
    },
    [role, followerCurrent, sendFollower],
  );

  // Export changes nothing Canonfig manages, so unlike restore it adds no run.
  // Only the demo simulates it. Outside the demo this page has no way to
  // write the archive, so it points to the CLI instead of claiming a download.
  // On the Source the CLI signs the manifest with the Source signing key; a
  // follower's export is unsigned.
  const exportArchive = useCallback(() => {
    const signing = role === "source" ? " On the Source it signs the manifest with the Source signing key." : "";
    if (!DEMO) {
      toast("Export runs from the CLI", {
        description: `Run canonfig export on this machine. It writes ~/.canonfig/ to a .tar.gz with a manifest.json of every file's size and SHA-256.${signing}`,
      });
      return;
    }
    const name = `canonfig-export-${new Date().toISOString().replaceAll(":", "-").replace(/\.\d+Z$/u, "Z")}.tar.gz`;
    const signed = role === "source" ? "\nSigned with this Source's signing key." : "";
    toast.success("Exported the Canonfig folder", {
      description: `Downloaded ${name}, with a manifest.json of every file's size and SHA-256.${signed}\nState, backups and credentials stay on this machine.\nSimulated in this demo; no file was written.`,
    });
  }, [role]);

  const unenroll = useCallback(() => {
    sendFollower({ kind: "unenroll" });
    window.clearInterval(timer.current);
    toast(`${machineName} stopped syncing`, { description: "In the real app this screen would return to setup." });
  }, [machineName, sendFollower]);
  const applyPlan = useCallback(() => {
    const source = role === "source";
    const current = followerCurrent.current;
    if (source && (!plan.length || (current.kind === "enrolled" && current.run.kind === "applying"))) return;
    const started = sendFollower({ kind: "apply", target: targetRevision, plan });
    if (started.kind !== "enrolled" || started.run.kind !== "applying") throw new TransitionError("Demo follower", started.kind, "apply");
    const id = started.run.id;
    let tick = 0;
    timer.current = window.setInterval(() => {
      const value = Math.min(100, ++tick * 100 / SYNC_TICKS);
      let next: SimulatedFollowerState;
      try { next = sendFollower({ kind: "advance", id, progress: value }); }
      catch (cause) {
        if (!(cause instanceof TransitionError)) throw cause;
        window.clearInterval(timer.current);
        return;
      }
      if (value < 100) return;
      window.clearInterval(timer.current);
      if (next.kind !== "enrolled" || next.run.kind !== "applied") return;
      setDelivered(localProjection.afterApply);
      if (source) {
        // Keep the bytes from the start of the pass. A later edit still needs its own pass.
        setAppliedSourceItems((applied) => {
          const next = new Map(applied);
          for (const { step, desired } of sourceChanges) {
            if (desired) next.set(step.resource, desired);
            else next.delete(step.resource);
          }
          return next;
        });
        toast.success("Local changes applied");
        return;
      }
      const held = next.run.held;
      const heldText = `${held} ${held === 1 ? "item" : "items"} held`;
      if (held) toast(`Revision ${targetRevision} applied, ${heldText}`, { description: `${held === 1 ? "It keeps" : "They keep"} your local edit.\nSee Sync for how to settle ${held === 1 ? "it" : "them"}.${next.evidence.humanAction ? "\nAlso sign in to the GitHub CLI." : ""}` });
      else toast.success(`Revision ${targetRevision} applied`, { description: next.evidence.humanAction ? "One step needs you: sign in to the GitHub CLI." : "This machine is up to date." });
    }, SYNC_TICK_MS);
  }, [role, sourceChanges, targetRevision, followerCurrent, sendFollower, localProjection, plan]);
  useEffect(() => {
    if (role !== "source" || !watchEnabled || phase !== "plan" || !plan.length) return;
    const debounce = window.setTimeout(applyPlan, 500);
    return () => window.clearTimeout(debounce);
  }, [applyPlan, phase, role, plan.length, watchEnabled]);
  const [followerSchedule] = useSharedState(followerScheduleKey);
  const [secretsRefresh] = useSharedState(secretsRefreshKey);
  const [serviceInstalled] = useSharedState(serviceInstalledKey);
  const [trackedSkillSources] = useSharedState(skillSourcesKey);

  return {
    ...navigation,
    demoProjection,
    demoWatch: {
      watch: {
        state: !runningBuild ? "not-installed" : runningBuild.packageVersion === packageVersion ? "running" : "refresh-required",
        platform: role === "source" ? "linux" : "macos", installedBuild, runningBuild,
        manager: { installed: watchEnabled, state: watchEnabled ? "running" : "absent" }, logs: "", detail: "",
      },
      watchError: null,
      setWatch: async (enabled) => { setRunningBuild(enabled ? installedBuild : undefined); return true; },
    },
    folderPath: machine.folder,
    version: APP_VERSION,
    reload: () => window.location.reload(),
    notImplemented: (member) => { throw new Error(`Unexpected unavailable demo operation: ${member}`); },
    overviewState: READY,
    profileState: READY,
    machinesState: READY,
    followerState: READY,
    profileStates: { items: READY, revisions: READY, skills: READY, secrets: READY },
    machineStates: { inventory: READY, enrollment: READY, setup: READY },
    followerStates: { harnesses: READY, local: READY, schedule: READY, backups: READY, tunnel: READY },
    capabilities: { invitationCancel: true, selectiveScanWrite: true, serviceRestart: true, privateReviewDelete: true, simulatedTelemetry: true, profileWrite: true, enrollmentWrite: true, followerWrite: true },
    sourceMachine: machine,
    followerSelf,
    selfFollower: { ...seedFollowers[0], name: machineName, revision: appliedRevision === 0 ? null : appliedRevision, state: humanAction ? "human-action" : plan.some((item) => item.action === "skip-drift") ? "drift" : appliedRevision === 0 ? "never-synced" : "converged" },
    profile,
    profileSchedule: DEMO_PROFILE_SCHEDULE,
    followerSchedule,
    secretsRefresh,
    serviceInstalled,
    skillSources: trackedSkillSources,
    upstreamSkills,
    demoSkillsRepo: DEMO_SKILLS_REPO,
    scannedTools: SCANNED_TOOLS,
    toolFromScan,
    toolUpdates,
    sourceActivity: [
      { follower: "f_8c21", what: "applied revision 7", when: "12 min ago" },
      { follower: "f_3b90", what: "has a local edit to skills/code-review, kept and reported there", when: "2 h ago" },
      { revision: 7, what: "published revision 7", when: "Today 08:41" },
      { follower: "f_d417", what: "is waiting for someone to run `gh auth login`", when: "Yesterday" },
      { follower: "f_71ea", what: "stopped reaching the Source", when: "Sat" },
    ],
    publicationReviewer: "maria",
    machineName,
    profileName: newSource?.profileName ?? profile.name,
    endpoint: newSource ? `https://127.0.0.1:${newSource.port}` : machine.endpoint,
    justJoined: joined !== null,
    tunnelConfigured: role === "follower" && (joined?.tunnel ?? true),
    proposed,
    publishOpen,
    setPublishOpen,
    inviteOpen,
    setInviteOpen,
    resources,
    setResources,
    revisions,
    latest,
    followers,
    setFollowers,
    invitations,
    setInvitations,
    secrets,
    setSecrets,
    pending,
    markProfileEdit,
    removeProfileEdit,
    nextSequence,
    publishing,
    publish,
    demoRestoreRevision,
    syncing,
    changeGroups,
    setChangeGroups,
    demoFollowerHarnesses,
    resolveDemoHarnessIssue,
    retryDemoFollowerConnection,
    plan,
    targetRevision,
    phase,
    progress,
    demoSyncSummary: phase === "plan" ? undefined : `${running ? "Applying changes" : "Verified"} · ${seconds.toFixed(1)} s · ${describeFilesWritten(filesWritten)}`,
    applyPlan,
    driftOpen: plan.some((p) => p.action === "skip-drift"),
    runs,
    humanAction,
    setHumanAction,
    appliedRevision,
    listed,
    setListed,
    surfaces,
    setSurfaces,
    excluded,
    setExcluded,
    harnesses: harnessRows,
    backups,
    setBackups,
    snapshots,
    restore,
    exportArchive,
    local,
    localDelivery: localProjection.delivery,
    setLocal,
    kept,
    unenrollOpen,
    setUnenrollOpen,
    unenrolled,
    unenroll,
    later,
    readResources,
    readQueue,
    isStopped,
  };
}


/** Onboarding choices override demo defaults for this workspace session. */
function sharedSeed(setup: Setup | null) {
  if (setup === null) return [seedSharedValue(skillSourcesKey, skillSources)];
  const source = setup.role === "source";
  const selfUpdate = seedSharedValue(updateLifecycleKeys[setup.role], {
    kind: "ready",
    status: { supported: true, pending: false, version: APP_VERSION, platform: source ? "linux" : "darwin", detail: "User-owned global npm installation is ready for updates." },
    checked: null,
  });
  if (source) return [
    selfUpdate,
    seedSharedValue(serviceInstalledKey, setup.service === "service"),
    seedSharedValue(serviceSinceKey, serviceStartedNow()),
  ];
  return [
    selfUpdate,
    seedSharedValue(skillSourcesKey, skillSources),
    ...(setup.schedule ? [] : [seedSharedValue(followerScheduleKey, null)]),
  ];
}

/** `setup` is what onboarding just created; null opens the seeded demo machine for `role`. */
export function SimulatedWorkspaceProvider({ route, navigate, setup = null, children }: {
  route: WorkspaceRoute;
  navigate: Navigate;
  setup?: Setup | null;
  children: ReactNode;
}) {
  return <SharedStateProvider initial={() => sharedSeed(setup)}>
    <SimulatedWorkspace route={route} navigate={navigate} setup={setup}>{children}</SimulatedWorkspace>
  </SharedStateProvider>;
}

function SimulatedWorkspace({ route, navigate, setup, children }: {
  route: WorkspaceRoute;
  navigate: Navigate;
  setup: Setup | null;
  children: ReactNode;
}) {
  const workspace = useWorkspaceState(route, navigate, setup);
  const admin = useSimulatedAdministration(workspace);
  if (route.role === "unconfigured") throw new Error("The demo requires a Source or Follower workspace.");
  const shield = useSimulatedShield(route.role, workspace);
  const backup = useSimulatedBackups(route.role, `demo-${route.role}`);
  const { history, publish } = useSimulatedHistory(workspace);
  return <WorkspaceContext value={{ ...workspace, publish, admin, shield, backup, history }}><DemoScreenContext>{children}</DemoScreenContext></WorkspaceContext>;
}

function DemoScreenContext({ children }: { children: ReactNode }) {
  const workspace = useWorkspace();
  const groups = useSharedState(groupsKey);
  return <ScreenContext value={{
    pageLoading: workspace.pageLoading,
    navigate: workspace.navigate,
    openHelp: PAGE_TIPS[workspace.role][workspace.view] === undefined ? undefined : () => workspace.openTip(workspace.view),
    publication: workspace.pending.length === 0 || workspace.nextSequence === undefined ? undefined : { sequence: workspace.nextSequence, open: () => workspace.setPublishOpen(true) },
    groups,
  }}>{children}</ScreenContext>;
}

