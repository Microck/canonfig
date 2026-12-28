import type { FollowerLive, FolderWatch } from "./follower-types";
import { ArchiveExportButton } from "./archive-transfer";
import { effectiveRules, overlaps, shadowingOf } from "./local-collisions";
// Shared Follower screens read machine data and operations from the workspace provider.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";
import { ArrowRight, CaretRight, Check, DotsThree, HourglassMedium, Plus, X } from "@/components/icons";
import { cn, removeKeepingFocus } from "@/lib/utils";
import { LocalSkillTransfer } from "./skill-transfer";
import { Button } from "@/components/ui/button";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { AnimatedNumber, CliText, DitherProgress, Hint, Mono, StateBand, StateLabel, StatusMark, Term, type StatusKind } from "@/shared/shared";
import {
  APPEND_LOCAL_LABEL,
  CATEGORY_LABEL,
  DEMO,
  HARNESS_NAMES,
  LOCAL_CATEGORIES,
  PLAIN,
  SECRETS_GROUP,
  SOURCE_TEXT_END,
  SOURCE_TEXT_START,
  type HarnessId,
  type KeptSurface,
  type LocalCategory,
  type LocalItem,
  type Resource,
} from "@/shared/metadata";
import { sharedKey, useSharedState, useWorkspace, type PlanAction, type PlanItem } from "./store";
import { GetStarted } from "./guide";
import { SecretsView, WorkspaceEvidence } from "./source";
import { HarnessTable } from "./harnesses";
import {
  AnimatedRow,
  Body,
  CATEGORY_ICON,
  CommandBox,
  DetailPanel,
  Field,
  EmptyState,
  GroupRow,
  ListHead,
  ListRow,
  PageHeader,
  RowPresence,
  SectionLabel,
  SettingRow,
  StateHeader,
  StatusRow,
  settingsGroup,
  useLeaveGuard,
  copy,
} from "./kit";
import { Column, ConfirmDialog } from "./settings";
import { EnrollmentOnboarding } from "@/onboarding/enrollment-controller";
import { followerScheduleKey, preservationKey, secretsRefreshKey } from "./shared-keys";
import { ScheduleFields, nextCheck, scheduleError, type Schedule } from "./schedule";
import { FollowerOperationEvidence, TunnelEvidence } from "./follower-evidence";
import { LocalAuthoringEditor } from "./follower-authoring";
import { record, text } from "./live/follower";
import { LocalPreservationControls } from "./local-preservation";
export { FollowerOperationEvidence } from "./follower-evidence";
import { TunnelConfigure, useTunnelConfigureDraft } from "./tunnel-configure";

const ACTION: Record<PlanAction, { label: string; cls: string; hint: string }> = {
  write: { label: "Write", cls: "bg-ok/12 text-ok", hint: "Replace the harness file or folder with the Canonfig-managed copy." },
  append: { label: "Add section", cls: "bg-ok/12 text-ok", hint: "Write Canonfig's marked section at the top of the file.\nEverything below it stays as this machine's text." },
  merge: { label: "Set keys", cls: "bg-ok/12 text-ok", hint: "Set only the keys Canonfig owns; every other key in the file stays as it is." },
  remove: { label: "Remove", cls: "bg-warn/12 text-warn", hint: "Remove the files or keys Canonfig manages." },
  install: { label: "Install", cls: "bg-[oklch(0.72_0.12_240)]/14 text-[oklch(0.78_0.1_240)]", hint: "Run the tool's install recipe for this system, then check it runs." },
  "skip-drift": { label: "Held", cls: "bg-warn/12 text-warn", hint: "You edited this item's file here.\nCanonfig keeps your edit and skips this item. Open the row to review your options." },
};

const DEFAULT_TIME = "09:00";


/**
 * Operations in flight and their results. Shared rather than page-local so leaving and returning
 * to a page within the role keeps a running operation busy and its finished result; the timers
 * that settle them are `ws.later`, which the workspace cancels when the role changes.
 */
const checkingKey = sharedKey(false);

/**
 * Why this machine can't sync right now, or null. `stopped`: Stop syncing ended it, which blocks
 * every sync action (apply, checking, recovery, schedule, secrets).
 */
function useSyncBlocks() {
  const ws = useWorkspace();
  const stopped = ws.unenrolled ? `Syncing is stopped on this machine. Joining again needs a new invitation from ${ws.sourceMachine.hostname}.` : null;
  const unreachable = () => ws.isStopped();
  return { stopped, blocked: stopped, unreachable };
}

/** A drifted item: its mirror file keeps your edit, and every run leaves that file as it is. */
const isHeld = (p: PlanItem) => p.action === "skip-drift";

export function ActionTag({ action }: { action: PlanAction }) {
  const a = ACTION[action];
  return (
    <span title={a.hint} className={cn("inline-flex h-5 items-center rounded px-1.5 text-xs font-medium whitespace-nowrap", a.cls)}>
      {a.label}
    </span>
  );
}

export function Attention({ tone, title, children, actions }: { tone: "warn" | "act" | "bad"; title: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    // px-1: the same 4px row inset as the Source overview's lists; Sync offsets its wrapper to keep the text at 18px.
    <div className="grid grid-cols-[14px_minmax(0,1fr)] items-start gap-x-3 gap-y-2 border-b border-border/70 px-1 py-3 @min-[640px]:grid-cols-[14px_minmax(0,1fr)_auto]">
      {/* h-lh centres the marker on the title's first line, whatever the marker's height. */}
      <span className="flex h-lh items-center text-base">
        <StatusMark kind={tone} />
      </span>
      <div className="min-w-0">
        <h2 className="text-base font-medium">{title}</h2>
        <div className="mt-0.5 max-w-[68ch] text-base text-pretty text-muted-foreground">{children}</div>
      </div>
      {actions && <div className="col-start-2 flex flex-wrap items-center gap-1.5 @min-[640px]:col-start-3">{actions}</div>}
    </div>
  );
}

function HumanActionItem() {
  const ws = useWorkspace();
  if (ws.followerLive) return null;
  return (
    <RowPresence>
      {ws.humanAction && (
        <AnimatedRow key="human">
          <Attention
            tone="act"
            title={
              <>
                <Term term="Human Action Required">Needs you</Term>: sign in to the GitHub CLI
              </>
            }
            actions={
              <Button variant="outline" size="xs" onClick={() => (ws.setHumanAction(false), toast.success("gh-cli checked", { description: "Signed in as maria." }))}>
                Check again
              </Button>
            }
          >
            <ol className="mt-1 grid list-decimal gap-1.5 pl-4">
              <li>Open a terminal on this machine.</li>
              <li>
                Run this and pick GitHub.com, HTTPS, then Login with a web browser.
                <div className="mt-1.5 max-w-sm">
                  <CommandBox>gh auth login</CommandBox>
                </div>
              </li>
              <li>Come back here and check again.</li>
            </ol>
          </Attention>
        </AnimatedRow>
      )}
    </RowPresence>
  );
}

/** A live Follower's Overview head: green once every lifecycle step `canonfig status` reports is reached, amber while one is not. */
function LiveFollowerHeader() {
  const ws = useWorkspace();
  const steps = Object.values(ws.status?.lifecycle ?? {});
  const upToDate = steps.length > 0 && steps.every((step) => step.reached);
  return (
    <StateHeader
      tone={steps.length === 0 ? "muted" : upToDate ? "ok" : "warn"}
      title={ws.session?.machineName ?? ws.machineName}
      body={upToDate ? "Up to date with the Source." : "Open Sync to check for updates."}
    />
  );
}

export function FollowerOverview() {
  const ws = useWorkspace();
  const rev = ws.targetRevision;
  const { followerSchedule: schedule } = ws;
  const drifted = ws.plan.find(isHeld);
  const held = ws.plan.filter(isHeld).length;
  const changes = ws.plan.length - held;
  const ready = ws.phase !== "done";
  const running = ws.phase === "running";
  // After a run: each held item and a pending sign-in is one step for a person.
  const needs = held + (ws.humanAction ? 1 : 0);
  const tone = ws.unenrolled ? "muted" : running ? "ok" : ready ? "warn" : needs > 0 ? "act" : "ok";
  const managed = ws.harnesses.filter((h) => h.listed && h.installed && !h.excluded).length;
  const heldText = held > 0 ? ` and skips ${held === 1 ? "one item" : `${held} items`} you edited here` : "";
  return (
    <>
      <PageHeader
        crumbs={["Overview"]}
        actions={
          !ws.capabilities.simulatedTelemetry ? <Button size="sm" variant="outline" onClick={ws.reload}>Reload</Button> : ready && !ws.unenrolled && (
            <Button size="sm" variant="primary" onClick={() => ws.setView("sync")}>
              Review what will change
            </Button>
          )
        }
      />
      <Body>
        {!ws.capabilities.simulatedTelemetry ? <LiveFollowerHeader /> : <StateHeader
          tone={tone}
          running={running}
          title={
            ws.unenrolled
              ? "Syncing stopped"
              : running
                ? `Applying revision ${rev}…`
                : ready
                  ? `Revision ${rev} is ready to review`
                  : needs === 0
                    ? `Up to date on revision ${rev}`
                    : needs === 1
                      ? "One step needs you"
                      : `${needs} steps need you`
          }
          body={
            ws.unenrolled ? (
              <>This machine no longer gets revisions. Files Canonfig placed stay as they are. Joining again needs a new invitation from {ws.sourceMachine.hostname}.</>
            ) : ready ? (
              <>
                {ws.appliedRevision === 0 ? (
                  "Nothing is applied on this machine yet."
                ) : (
                  <>
                    {ws.appliedRevision !== undefined && <>This machine is on revision <AnimatedNumber value={ws.appliedRevision} />.</>}
                  </>
                )}{" "}
                Revision {rev} changes {changes} {changes === 1 ? "item" : "items"}
                {heldText}.
              </>
            ) : needs === 0 ? (
              <>Everything this machine should have matches revision {rev} and passed its check.</>
            ) : held === 0 ? (
              <>
                Revision {rev} is applied. Sign in to the GitHub CLI and this machine is <Term term="Convergence">up to date</Term>.
              </>
            ) : (
              <>
                Revision {rev} is applied, except {held === 1 ? "one item" : `${held} items`} you edited here. Your edits stay in the Canonfig folder.
              </>
            )
          }
        />}
        {/* Same columns as the Source overview: the side column joins at @3xl, 320px wide. */}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-8 px-4 pt-6 pb-20 @3xl:grid-cols-[minmax(0,1fr)_320px] @3xl:gap-12 @3xl:px-8">
          <div className="min-w-0 space-y-8">
            <WorkspaceEvidence />
            {ws.capabilities.simulatedTelemetry && <GetStarted rowInset={4} />}
            {ws.capabilities.simulatedTelemetry && <section data-tour="follower-needs">
              <SectionLabel>Needs you</SectionLabel>
              <div className="border-t border-border">
                <RowPresence>
                  {drifted && (
                    <AnimatedRow key="drift">
                      <Attention
                        tone="warn"
                        title={
                          <>
                            <Term term="Follower Drift">You edited</Term> {drifted.resource}
                          </>
                        }
                        actions={
                          <Button variant="outline" size="xs" onClick={() => ws.go("sync", drifted.resource)}>
                            How to settle it <ArrowRight />
                          </Button>
                        }
                      >
                        You changed <Mono>{drifted.target}</Mono>. Canonfig keeps your edit and skips this item. Move the change to your local folder,
                        or ask {ws.sourceMachine.hostname} to publish it.
                      </Attention>
                    </AnimatedRow>
                  )}
                </RowPresence>
                <HumanActionItem />
                {!drifted && !ws.humanAction && (
                  <div className="flex h-9 items-center gap-2 px-1 text-base text-muted-foreground">
                    <Check className="size-3.5 text-ok" /> Nothing needs you.
                  </div>
                )}
              </div>
            </section>}
          </div>
          {ws.capabilities.simulatedTelemetry && <aside className="min-w-0 space-y-8">
            <section data-tour="follower-this-machine">
              <SectionLabel
                action={
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon-xs" aria-label="This machine: more actions">
                        <DotsThree />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-60">
                      <DropdownMenuItem onSelect={() => ws.setView("sync")}>Open Sync</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => ws.setView("schedule")}>Change when it checks…</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => ws.go("local", "new")}>Add a local item…</DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" disabled={ws.unenrolled} onSelect={() => ws.setUnenrollOpen(true)}>
                        {PLAIN.unenroll}…
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                }
              >
                This machine
              </SectionLabel>
              <div className="border-t border-border">
                <StatusRow
                  label="Revision"
                  title="Canonfig calls this the profile revision."
                  value={ws.appliedRevision === undefined ? "Not reported" : ws.appliedRevision === 0 ? "None applied yet" : <AnimatedNumber value={ws.appliedRevision} />}
                  onClick={() => ws.setView("sync")}
                />
                <StatusRow label="Next check" value={schedule ? nextCheck(schedule, DEFAULT_TIME) : "Not scheduled"} onClick={() => ws.setView("schedule")} />
                <StatusRow
                  label="Harnesses"
                  title="Listed by the Source, installed here and not excluded."
                  value={
                    <>
                      <AnimatedNumber value={managed} /> managed
                    </>
                  }
                  onClick={() => ws.setView("local")}
                />
                <StatusRow
                  label="Local items"
                  value={
                    <>
                      <AnimatedNumber value={ws.local.length} /> in the local folder
                    </>
                  }
                  onClick={() => ws.setView("local")}
                />
                <StatusRow
                  status={ws.backups ? undefined : "warn"}
                  label="Backups"
                  value={ws.backups ? `${ws.snapshots.length} ${ws.snapshots.length === 1 ? "snapshot" : "snapshots"}` : "Off"}
                  onClick={() => ws.setView("backups")}
                />
                <StatusRow
                  status={!ws.tunnelConfigured ? "off" : "ok"}
                  label="Tunnel"
                  value={!ws.tunnelConfigured ? "Not used" : "On-demand"}
                  onClick={() => ws.setView("tunnel")}
                />
                {ws.unenrolled && <StatusRow status="off" label="Syncing" value="Stopped" onClick={() => ws.setView("machine")} />}
              </div>
            </section>
            <section data-tour="follower-runs">
              <SectionLabel>Recent updates</SectionLabel>
              {/* A newly enrolled follower has no runs yet; say so rather than leave a bare rule under the label. */}
              {ws.runs.length === 0 ? (
                <p className="border-t border-border px-1 py-2 text-sm text-muted-foreground">No updates yet. Each update this machine applies shows here.</p>
              ) : (
                <ol className="border-t border-border text-base">
                  <RowPresence>
                    {ws.runs.map((r) => (
                      <AnimatedRow key={r.n} as="li">
                        <div className="flex h-8 items-center gap-2 border-b border-border/70 px-1">
                          <span className="w-8 font-mono text-xs text-faint tabular-nums">#{r.n}</span>
                          <span className={cn("truncate", r.tone === "bad" && "text-bad", r.tone === "muted" && "text-muted-foreground")}>{r.what}</span>
                          <span className="ml-auto shrink-0 pl-2 text-sm text-faint tabular-nums">{r.when}</span>
                        </div>
                      </AnimatedRow>
                    ))}
                  </RowPresence>
                </ol>
              )}
            </section>
          </aside>}
        </div>
      </Body>
    </>
  );
}

const DIFF = [
  { t: " ", s: "## Review checklist" },
  { t: "-", s: "- Check tests cover the change." },
  { t: "+", s: "- Check tests cover the change, including failure paths." },
  { t: "+", s: "- Flag any TODO left in the diff." },
  { t: " ", s: "- Keep comments short." },
];

/** A plan step's progress in the app's status-marker language: ring, half while it runs, check when done. */
function StepIcon({ step }: { step: PlanItem }) {
  // A held step never runs, so it never shows as done; it waits for a person like other "needs you" states.
  const [kind, label]: [StatusKind, string] = isHeld(step) ? ["warn", "Held"] : step.status === "done" ? ["ok", "Done"] : step.status === "running" ? ["warn", "Running"] : ["off", "Not started"];
  return (
    <span className="flex items-center">
      <StatusMark kind={kind} />
      <span className="sr-only">{label}</span>
    </span>
  );
}

// Match DetailPanel's md breakpoint: only the side-by-side layout gets a default selection.
const SYNC_DETAIL_QUERY = "(min-width: 48rem)";
function subscribeSyncDetailLayout(onChange: () => void) {
  const query = window.matchMedia(SYNC_DETAIL_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}


export function SyncView() {
  return <SyncForm />;
}


/** How often an open Local sync page reads the watcher's status again. */
const WATCH_REFRESH_MILLISECONDS = 15_000;

/** 24-hour local time, with the date when it isn't today. */
function passTime(at: string) {
  const when = new Date(at);
  const time = when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return when.toDateString() === new Date().toDateString() ? `today at ${time}` : `${when.toLocaleDateString("en-GB")} at ${time}`;
}

function WatchSetting({ control, installs = false }: { control: FolderWatch; installs?: boolean }) {
  const label = installs ? "Watch native installs" : "Apply changes automatically";
  const watchingLabel = installs ? "Watching native installs" : "Watching the Canonfig folder";
  const [saving, setSaving] = useState(false);
  const { refreshWatch, watch, watchError, setWatch } = control;
  // The watcher runs in the background, so a later run's result (or a stopped
  // service) reaches this page only by reading its status again.
  useEffect(() => {
    if (!refreshWatch) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") refreshWatch(); }, WATCH_REFRESH_MILLISECONDS);
    return () => window.clearInterval(timer);
  }, [refreshWatch]);
  if (!watch) {
    // A failed status read keeps the section and says why, instead of the switch silently vanishing.
    return watchError && <div className="space-y-2 border-b border-border px-[18px] py-4">
      <SectionLabel>{label}</SectionLabel>
      <p role="alert" className="text-sm text-bad">Canonfig couldn't check the watcher: {watchError.failure.message}</p>
    </div>;
  }
  const on = watch.manager.installed;
  const healthy = watch.state === "running";
  const refresh = watch.state === "refresh-required";
  const refused = watch.platform === "windows" && watch.state === "drifted";
  const buildLabel = (build: typeof watch.installedBuild) => `${build.packageVersion} (${build.sourceDigest.slice(0, 12)})`;
  const last = watch.lastPass;
  const change = async (enabled: boolean) => {
    setSaving(true);
    try { await setWatch(enabled); } finally { setSaving(false); }
  };
  return (
    <div className="space-y-2 border-b border-border px-[18px] py-4">
      <SectionLabel>
        {label}{" "}
        <Hint label={label}>
          {installs
            ? "Shield syncs new installs into the local folder. This can apply a new Source revision before the next scheduled sync."
            : "Canonfig applies this machine's Canonfig folder to its harnesses about a second after each change, including skills you add. Other machines still get changes only when you publish."}
        </Hint>
      </SectionLabel>
      <div className="flex min-h-10 flex-wrap items-center gap-3 pointer-coarse:min-h-11">
        <Switch aria-label={label} checked={on} disabled={saving} onCheckedChange={(enabled) => { void change(enabled); }} />
        {on && <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <StatusMark kind={healthy ? "ok" : "bad"} />
          {healthy ? watchingLabel : refresh ? "Refresh required" : watch.state === "drifted" ? "Service definition changed" : "Not running"}
        </span>}
        {on && !healthy && !refused && <Button variant="outline" size="sm" disabled={saving} onClick={() => { void change(true); }}>
          {refresh ? saving ? "Refreshing…" : "Refresh watcher" : saving ? "Starting…" : "Start watching"}
        </Button>}
      </div>
      {refresh && <p className="text-sm text-muted-foreground">
        {watch.runningBuild ? `Running ${buildLabel(watch.runningBuild)}.` : "The watcher hasn't reported its build."} Installed {buildLabel(watch.installedBuild)}. Refresh waits for the current sync to finish.
      </p>}
      {refused && <p role="alert" className="text-sm text-bad">{watch.detail}</p>}
      {on && !healthy && !refresh && <p className="text-sm text-muted-foreground">{watch.manager.state}. Logs: <Mono>{watch.logs}</Mono></p>}
      {last && <p className="text-sm text-muted-foreground">
        {last.outcome === "applied" ? `Last applied ${passTime(last.at)}.` : `A change ${passTime(last.at)} wasn't applied: ${last.message}`}
      </p>}
    </div>
  );
}

function LeftoverWatcher({ live }: { live: FollowerLive }) {
  const [removing, setRemoving] = useState(false);
  if (!live.watch?.manager.installed) return null;
  return (
    <div className="space-y-2 border-t border-border px-[18px] py-5">
      <SectionLabel>Folder watcher</SectionLabel>
      <p className="text-sm text-muted-foreground">Shield is off. The login watcher is {live.watch.manager.state}. Enable Shield to watch native installs or remove the unused watcher.</p>
      <Button variant="outline" size="sm" disabled={removing} onClick={() => {
        setRemoving(true);
        void live.setWatch(false).finally(() => { setRemoving(false); });
      }}>{removing ? "Removing…" : "Remove watcher"}</Button>
    </div>
  );
}

function SyncForm() {
  const ws = useWorkspace();
  const live = ws.followerLive;
  const localProjection = ws.role !== "follower";
  const folderWatch = live ?? ws.demoWatch;
  const shieldEnabled = live ? ws.status?.shield?.enabled : ws.shield.data?.status.enabled;
  const simulatedFollower = !live && !localProjection;
  const notSent = simulatedFollower
    ? ws.resources.filter((resource) => resource.groups.length > 0 && !resource.groups.some((group) => ws.selfFollower?.groups.includes(group))).length
    : 0;
  const rev = ws.targetRevision;
  const steps = ws.plan;
  const held = steps.filter(isHeld).length;
  // First adoptions only exist before the run that writes them; afterwards the file holds Canonfig's section.
  const adoption = ws.phase === "plan" ? steps.find((p) => p.adoption) : undefined;
  const sideBySide = useSyncExternalStore(
    subscribeSyncDetailLayout,
    () => window.matchMedia(SYNC_DETAIL_QUERY).matches,
    () => false,
  );
  // Explicit URL selections (including Overview's "How to settle it") work at every width.
  // An empty focus means the user closed the panel, so it must not select the default.
  const selected = ws.focus ?? (sideBySide ? (steps.find(isHeld)?.resource ?? adoption?.resource ?? null) : null);
  const setSelected = (id: string | null) => ws.go("sync", id ?? "");
  const [checking, setChecking] = useSharedState(checkingKey);
  const blocks = useSyncBlocks();
  const cols = "18px 92px minmax(150px,240px) minmax(200px,360px) minmax(220px,1fr)";
  // Column minimums + 4 gaps + row inset padding; narrower screens scroll the list sideways instead of clipping it.
  const colsMin = 18 + 92 + 150 + 200 + 220 + 4 * 12 + 20;
  const current = steps.find((p) => p.resource === selected);
  const unchanged = Math.max(0, ws.resources.length - notSent - steps.length);
  const running = ws.phase === "running";
  const command = live?.command;
  const activeCommand = running && command && "command" in command ? command.command : undefined;
  const planning = checking || activeCommand === "plan";
  const applying = live ? activeCommand === "apply" : running;
  const planLabel = localProjection ? "Plan local changes" : "Check for updates";
  const planningLabel = localProjection ? "Planning…" : "Checking…";
  const step = ws.progress === undefined ? undefined : Math.min(steps.length, Math.floor((ws.progress / 100) * steps.length) + 1);

  return (
    <>
      <PageHeader
        // Title is the page name like every other top-level page; the revision detail is the band heading below.
        crumbs={[localProjection ? "Local sync" : "Sync"]}
        actions={
          <>
            <Button
              data-tour="sync-check"
              variant="outline"
              size="sm"
              disabled={running || checking || blocks.blocked !== null}
              onClick={() => {
                if (live) { live.check(); return; }
                setChecking(true);
                ws.later(() => {
                  setChecking(false);
                  // Syncing or the tunnel stopped during the check: the Source can't have answered.
                  if (blocks.unreachable()) return;
                  if (localProjection) {
                    toast(ws.phase === "done" || steps.length === 0 ? "No local changes" : "Local changes planned");
                    return;
                  }
                  toast(ws.phase === "done" ? "No newer revision" : `Revision ${rev} is still the latest`);
                }, 900);
              }}
            >
              {planning && <HourglassMedium />} {planning ? planningLabel : planLabel}
            </Button>
            {ws.phase !== "done" && (live || !localProjection || steps.length > 0) && (
              <Button
                size="sm"
                variant="primary"
                disabled={running || blocks.blocked !== null || (live !== undefined && !live.canApply)}
                onClick={ws.applyPlan}
                data-tour="sync-apply"
              >
                {applying ? "Applying…" : "Apply changes"}
              </Button>
            )}
          </>
        }
      />
      <Body
        // Checking asks the Source for its latest revision, which rebuilds the plan below.
        reloading={checking}
        detail={
          current?.drift ? (
            <DriftPanel item={current} onClose={() => setSelected(null)} />
          ) : current?.adoption ? (
            <AdoptionPanel item={current} onClose={() => setSelected(null)} />
          ) : undefined
        }
      >
        {localProjection && <p className="border-b border-border px-[18px] py-3 text-sm text-muted-foreground">Applies this machine's Canonical Folder to its installed, selected harnesses.</p>}
        {/* First on the page: with it on, planning and applying by hand become the fallback. */}
        {(localProjection || shieldEnabled) && folderWatch && <WatchSetting control={folderWatch} installs={!localProjection} />}
        {live ? <>
          {!live.operation && <EmptyState title="No plan yet" body={localProjection ? "Plan local changes to see the affected files." : "Check for updates to see the affected files."} />}
          <FollowerOperationEvidence />
          <div className="space-y-3 border-t border-border px-[18px] py-5">
            {/* The buttons say what to do; why sits behind the (?) so the page stays short. */}
            {!localProjection && <><SectionLabel>Your own changes <Hint label="your own changes">Items you add on this machine, and edits Canonfig is holding back, are in Local settings.</Hint></SectionLabel>
            <Button variant="outline" size="sm" onClick={() => ws.go("local")}>Open Local settings</Button></>}
            {/* The CLI's `sync --plan --review-local`: one private file per existing instructions file Canonfig will start managing. */}
            <SectionLabel className="pt-4">
              Preview instructions files{" "}
              <Hint label="instructions file previews">
                Writes private JSON files on the machine running Canonfig that may contain secrets from existing instructions.
              </Hint>
            </SectionLabel>
            <Button variant="outline" size="sm" disabled={running || blocks.blocked !== null} onClick={live.createReview}>Write preview</Button>
          </div>
          {!localProjection && ws.status && !shieldEnabled && <LeftoverWatcher live={live} />}
        </> : <>
        <section data-tour="sync-summary" className="relative isolate overflow-hidden border-b border-border" aria-live="polite">
          <StateBand tone={ws.phase === "plan" || held > 0 ? "warn" : "ok"} mode={running ? "running" : "idle"} className="-z-10 opacity-70" />
          <div className="px-[18px] py-4">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2 text-base">
              <h2 className="font-medium">
                {running ? (
                  <>
                    {step !== undefined ? <>Applying step <AnimatedNumber value={step} /> of {steps.length}</> : "Applying changes"}
                  </>
                ) : localProjection ? (
                  ws.phase === "done" ? "Local changes applied" : "Local changes"
                ) : ws.phase === "done" ? (
                  held > 0 ? (
                    `Update #${ws.runs[0].n} finished: revision ${rev} applied, ${held} ${held === 1 ? "item" : "items"} held`
                  ) : (
                    `Update #${ws.runs[0].n} finished`
                  )
                ) : ws.appliedRevision === 0 || ws.appliedRevision === rev ? (
                  `Revision ${rev}`
                ) : (
                  `From revision ${ws.appliedRevision} to ${rev}`
                )}
              </h2>
              <span className="text-muted-foreground">
                {!running && blocks.blocked
                  ? blocks.blocked
                  : ws.phase === "plan"
                    ? "Nothing changes until you apply."
                    : ws.phase === "done" && held > 0
                      ? "What you edited here stays as you left it."
                      : null}
              </span>
              <span className="ml-auto shrink-0 rounded bg-background px-2 py-1 font-mono text-xs text-foreground tabular-nums">
                {running ? ws.progress === undefined ? "Applying" : `${ws.progress}%` : `${steps.length} ${steps.length === 1 ? "change" : "changes"}`}
              </span>
            </div>
            {ws.demoSyncSummary && <p className="mt-2 text-sm text-muted-foreground tabular-nums">{ws.demoSyncSummary}</p>}
            {ws.progress !== undefined && <DitherProgress value={ws.progress} running={running} label={localProjection ? "Applying local changes" : `Applying revision ${rev}`} className={cn("mt-3", !running && "invisible")} />}
          </div>
        </section>
        {(ws.humanAction || adoption) && (
          // 14px plus Attention's own 4px row inset puts the notice text on the list's 18px line.
          <div className="px-[14px]">
            <HumanActionItem />
            {adoption && (
              <Attention
                tone="warn"
                title={`Check what ${adoption.target} keeps before you apply`}
                actions={
                  <Button variant="outline" size="xs" onClick={() => setSelected(adoption.resource)}>
                    Review the text
                  </Button>
                }
              >
                Canonfig hasn't written this file before, so it keeps the entire file as your text, even where it matches what {ws.sourceMachine.hostname} publishes: matching text doesn't
                show who wrote it. Look at the exact text Canonfig adds and the text it keeps.
              </Attention>
            )}
          </div>
        )}
        {localProjection && steps.length === 0 && <EmptyState title="No local changes" body="There are no pending harness changes in this demo plan." />}
        {(!localProjection || steps.length > 0) && <ListHead cols={cols} minWidth={colsMin} data-tour="sync-plan">
          <span />
          <span>Change</span>
          <span>Item</span>
          <span>Where</span>
          <span>Why</span>
        </ListHead>}
        {steps.map((p) => {
          const Icon = CATEGORY_ICON[p.category];
          return (
            <ListRow key={p.resource} cols={cols} minWidth={colsMin} selected={selected === p.resource} onClick={() => setSelected(p.resource)} data-tour={isHeld(p) ? "sync-held" : "sync-plan"}>
              <StepIcon step={p} />
              <span className="flex items-center gap-1">
                <ActionTag action={p.action} />
              </span>
              <span className="flex min-w-0 items-center gap-2">
                <Icon className="size-3.5 shrink-0 text-faint" />
                <span className="truncate font-medium">{p.resource}</span>
              </span>
              <Mono className="truncate">{p.target}</Mono>
              <span className="truncate text-sm text-muted-foreground" title={p.reason}>
                {p.reason}
              </span>
            </ListRow>
          );
        })}
        {simulatedFollower && (unchanged > 0 || notSent > 0) && (
          <div className="mx-[8px] flex h-[36px] items-center gap-2 px-[10px] text-sm text-faint">
            <Check className="size-3.5" />
            {[
              unchanged > 0 && `${unchanged} other ${unchanged === 1 ? "item already matches" : "items already match"}.`,
              notSent > 0 && `${notSent} ${notSent === 1 ? "isn't" : "aren't"} sent to this machine.`,
            ]
              .filter(Boolean)
              .join(" ")}
          </div>
        )}
        <div className="pb-16" />
        </>}
      </Body>
    </>
  );
}

/**
 * Follower Drift on a mirror file. Canonfig offers no choice here: it never overwrites the edit. The person
 * settles it outside this panel, by moving the change into the local folder, asking the Source to publish
 * it, or putting the file back.
 */
function DriftPanel({ item, onClose }: { item: PlanItem; onClose: () => void }) {
  const ws = useWorkspace();
  const applied = item.appliedRevision ?? ws.appliedRevision;
  return (
    <DetailPanel
      title={item.resource}
      subtitle={<StateLabel state="drift" self />}
      onClose={onClose}
      footer={
        <Button variant="secondary" size="sm" className="ml-auto" onClick={() => ws.setView("local")}>
          Open {PLAIN.localNav}
        </Button>
      }
    >
      <p className="px-4 py-3 text-base text-pretty text-muted-foreground">
        You changed <Mono className="text-foreground">{item.target}</Mono>. Canonfig keeps your edit in the Canonfig folder, and your harnesses still get the published {item.resource}.
      </p>
      <div className="px-4">
        <div className="flex items-center gap-4 pb-1.5 font-mono text-xs text-faint">
          <span>
            <span className="text-bad">−</span> Revision {applied}
          </span>
          <span>
            <span className="text-ok">+</span> Your edit
          </span>
        </div>
        <pre tabIndex={0} aria-label={`Difference between revision ${applied} and your edit`} className="overflow-x-auto rounded-md border border-border bg-canvas/70 py-2 font-mono text-xs leading-relaxed">
          {DIFF.map((l, i) => (
            <div key={i} className={cn("px-3", l.t === "-" && "bg-bad/8 text-bad", l.t === "+" && "bg-ok/8 text-ok", l.t === " " && "text-muted-foreground")}>
              <span className="mr-2 text-faint select-none">{l.t === "-" ? "−" : l.t}</span>
              {l.s}
            </div>
          ))}
        </pre>
      </div>
      <div className="grid gap-2 px-4 py-4">
        <SectionLabel>To settle it</SectionLabel>
        <ul className="grid list-disc gap-2 pl-4 text-sm text-pretty text-muted-foreground">
          <li>
            <span className="text-foreground">Keep it on this machine.</span> Add your version to <Mono>~/.canonfig/local/{item.category}</Mono>, then put this file back as
            revision {applied} had it. Under its own name it sits next to the published one; under the same name it overrides the published one on this machine.
          </li>
          <li>
            <span className="text-foreground">Share it with every machine.</span> Ask {ws.sourceMachine.hostname} to publish the change. Once a revision holds the same content, the file
            matches again.
          </li>
          <li>
            <span className="text-foreground">Drop it.</span> Put the file back as revision {applied} had it, and the next update carries on.
          </li>
        </ul>
      </div>
    </DetailPanel>
  );
}

/** Shared-state key for the private adoption review: what `sync --plan --review-local` writes, as it was written. */
const adoptionReviewKey = sharedKey<AdoptionReview>(null);
type AdoptionReview = { id: string; files: { target: string; sourceAddition: string; retainedLocal: string }[] } | null;
/** The demo's review directory id; Canonfig names each one with a fresh UUID, which the real backend will report. */
const DEMO_REVIEW_ID = "6b1d0e52-94c3-4f7a-8e21-0c5f3a9d7b14";

/** The whole file `sync --apply` writes: Canonfig's marked section, a blank line, then the kept text (composeTextFile). */
const proposedText = (sourceAddition: string, retainedLocal: string) => `${SOURCE_TEXT_START}\n${sourceAddition}\n${SOURCE_TEXT_END}\n\n${retainedLocal}`;

/**
 * The text Canonfig owns in an instructions file: the published AGENTS.md, then this machine's local/AGENTS.md
 * (withLocalInstructions in src/projection/folder.ts), then links to the rules for harnesses
 * that read rules from their instructions file, as Amp and Codex do (instructionsText in shared-documents.ts).
 */
function sourceSection(published: Resource[], local: LocalItem[], home: string): string {
  const shared = published.find((r) => r.id === "instructions" && r.change !== "removed")?.detail.Body;
  const mine = local.find((l) => l.id === "instructions")?.detail?.Body;
  const text = shared !== undefined && mine !== undefined ? `${shared}${shared.endsWith("\n") ? "\n" : "\n\n"}${mine}` : (shared ?? mine);
  const sections = text?.trim() ? [text.trim()] : [];
  const rules = effectiveRules(published, local).map((rule) => ({
    path: rule.origin === "local" ? `${home}/.canonfig/local/${rule.path}` : `${home}/.canonfig/${rule.path}`,
    detail: rule.detail,
  }));
  if (rules.length > 0) {
    const scope = (d: Record<string, string>) => {
      const paths = (d.Paths ?? "").split(",").map((p) => p.trim()).filter(Boolean);
      switch (d.Activation || (paths.length > 0 ? "path" : "always")) {
        case "path":
          return `applies to ${paths.map((p) => `\`${p}\``).join(", ")}`;
        case "manual":
          return "applies only when the user asks for it";
        case "model":
          return "applies when its description matches the task";
        default:
          return "always applies";
      }
    };
    sections.push(
      ["## Canonfig rules", "", "Read a rule file before doing work it covers:", "", ...rules.map((r) => `- \`${r.path}\` (${scope(r.detail)})${r.detail.Description ? `: ${r.detail.Description}` : ""}`)].join("\n"),
    );
  }
  return sections.length > 0 ? `${sections.join("\n\n")}\n` : "";
}

/**
 * An append-local first adoption (`sync --plan --review-local`). The text only appears after the person asks for it,
 * because writing the review copies instructions that may hold secrets into ~/.canonfig/.reviews/. What shows is the
 * review as written, so editing local/AGENTS.md afterwards needs a new review, as with the CLI.
 */
function AdoptionPanel({ item, onClose }: { item: PlanItem; onClose: () => void }) {
  const ws = useWorkspace();
  const [review, setReview] = useSharedState(adoptionReviewKey);
  const file = review?.files.find((f) => f.target === item.target);
  const reviewDirOf = (id: string) => `~/.canonfig/.reviews/adoption-review-${id}/`;
  const reviewDir = review && reviewDirOf(review.id);
  const planned = ws.phase === "plan";
  const write = () => {
    const sourceAddition = sourceSection(ws.resources, ws.local, ws.followerSelf.home);
    const files = ws.plan.flatMap((p) => (p.adoption ? [{ target: p.target, sourceAddition, retainedLocal: p.adoption.retained }] : []));
    setReview({ id: DEMO_REVIEW_ID, files });
    toast(`Wrote ${files.length} private ${files.length === 1 ? "review" : "reviews"}`, {
      description: `In ${reviewDirOf(DEMO_REVIEW_ID)}, readable only by you.\nDelete it when you're done.${DEMO ? "\nSimulated in this demo; no file is written." : ""}`,
    });
  };
  return (
    <DetailPanel
      title={item.resource}
      subtitle={<Mono>{item.target}</Mono>}
      onClose={onClose}
      footer={
        !ws.capabilities.privateReviewDelete ? null : review ? (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            onClick={() => {
              setReview(null);
              toast(`Deleted ${reviewDir}`);
            }}
          >
            Delete the review
          </Button>
        ) : (
          <Button variant="secondary" size="sm" className="ml-auto" disabled={!planned} onClick={write}>
            Show the exact text
          </Button>
        )
      }
    >
      <p className="px-4 py-3 text-base text-pretty text-muted-foreground">
        {planned ? (
          <>
            Canonfig hasn't written this file before. It backs it up, adds its own section at the top between two markers, and keeps the entire file you have below it as
            your text, even where it matches what {ws.sourceMachine.hostname} publishes: matching text doesn't show who wrote it. Later updates replace only Canonfig's section.
          </>
        ) : (
          <>Applied. Canonfig's section sits at the top of the file and your text below it. Later updates replace only Canonfig's section.</>
        )}
      </p>
      {file ? (
        <div className="grid gap-4 px-4 pb-4">
          <div className="grid gap-1.5">
            <SectionLabel>What Canonfig adds</SectionLabel>
            <ReviewText label="Text Canonfig adds and owns">{file.sourceAddition}</ReviewText>
          </div>
          <div className="grid gap-1.5">
            <SectionLabel>What stays yours</SectionLabel>
            <ReviewText label="Text this machine keeps">{file.retainedLocal}</ReviewText>
          </div>
          <Collapsible>
            <CollapsibleTrigger className="group flex h-7 w-full items-center gap-1 rounded text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">
              <CaretRight className="size-3.5 transition-transform duration-150 ease-snap group-data-[state=open]:rotate-90" />
              The whole file after this update
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-2">
              <ReviewText label={`${item.target} after this update`}>{proposedText(file.sourceAddition, file.retainedLocal)}</ReviewText>
            </CollapsibleContent>
          </Collapsible>
          <p className="text-sm text-pretty text-faint">
            Written to <Mono>{reviewDir}</Mono>, readable only by you. It can hold secrets from your instructions, so don't paste it anywhere, and delete it when you're done.
          </p>
        </div>
      ) : (
        <p className="px-4 pb-4 text-sm text-pretty text-faint">
          {planned
            ? "Showing the text writes a private review to ~/.canonfig/.reviews/ on this machine. Canonfig never puts this text in the plan, the journal or anything it sends."
            : "Plan the next update to review a file again."}
        </p>
      )}
    </DetailPanel>
  );
}

/** Exact file text, scrollable and focusable so a long review can be read with the keyboard. */
function ReviewText({ label, children }: { label: string; children: string }) {
  return (
    // Ligatures off: the review shows exact bytes, and `<!--` must not render as an arrow.
    <pre
      tabIndex={0}
      aria-label={label}
      className="max-h-72 overflow-auto rounded-md border border-border bg-canvas/70 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground [font-variant-ligatures:none]"
    >
      {children}
    </pre>
  );
}

export function ScheduleView() {
  const ws = useWorkspace();
  return <ScheduleForm key={ws.followerLive ? JSON.stringify(ws.followerSchedule) : "demo"} />;
}

function ScheduleForm() {
  const ws = useWorkspace();
  const [, setSaved] = useSharedState(followerScheduleKey);
  const saved = ws.followerSchedule;
  // This is an unsaved form draft, not evidence of an installed schedule.
  const initial: Schedule = saved ?? { cadence: "default", days: [], time: ws.profileSchedule?.time ?? "" };
  const [draft, setDraft] = useState<Schedule>(initial);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [pending, setPending] = useState<"save" | "remove" | null>(null);
  const busy = pending !== null || !!ws.followerLive?.action.loading;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  // With nothing saved, the untouched form is only the Source's default on offer, not an edit to lose.
  const { dialog: leaveDialog } = useLeaveGuard(JSON.stringify(draft) !== JSON.stringify(initial), "the schedule");
  const error = scheduleError(draft);
  const defaultLabel = ws.followerLive ? "published default" : "every day at 09:00";
  const { stopped } = useSyncBlocks();
  const save = async () => {
    if (error || stopped || busy) return;
    if (ws.followerLive) {
      setPending("save");
      try {
        if (await ws.followerLive.saveSchedule(draft)) toast.success("Schedule saved");
      } finally { setPending(null); }
      return;
    }
    setSaved(draft);
    ws.reach("schedule");
    toast.success("Schedule saved");
  };
  return (
    <>
      <PageHeader
        crumbs={["Schedule"]}
        actions={
          <Button
            data-tour="schedule-save"
            size="sm"
            variant="primary"
            form="schedule-form"
            type="submit"
            disabled={(!dirty && !ws.followerLive) || error !== null || stopped !== null || busy}
          >
            {pending === "save" ? "Saving…" : "Save schedule"}
          </Button>
        }
      />
      <Body>
        <Column>
          {(stopped || saved === null) && <p role="status" className="mb-6 text-sm text-muted-foreground">{stopped ? `${stopped} Its schedule was removed.` : "No schedule is set, so this machine only updates when you apply from Sync."}</p>}
          <form id="schedule-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <fieldset disabled={busy} className="min-w-0">
              <ScheduleFields idPrefix="sch" value={draft} onChange={setDraft} defaultLabel={defaultLabel} allowCustom={!!ws.followerLive} linux={!ws.followerLive || ws.followerLive.schedule?.platform === "linux"} machineTimezone={ws.followerLive?.schedule?.machineTimezone} />
            </fieldset>
          </form>
          {ws.followerLive ? <div className={cn("mt-8", settingsGroup)}>
            {/* "Not selected" tells you to run a CLI command; Save schedule above does that. */}
            <SettingRow title="Native schedule" description={text(ws.followerLive.schedule?.state) === "not-selected" || !text(ws.followerLive.schedule?.detail) ? undefined : <CliText>{text(ws.followerLive.schedule?.detail)!}</CliText>}>{text(ws.followerLive.schedule?.state)?.replaceAll("-", " ") ?? "Not reported"}</SettingRow>
            <SettingRow title="Machine time zone">{ws.followerLive.schedule?.machineTimezone ?? "Not reported"}</SettingRow>
            {text(ws.followerLive.schedule?.nextRun) && <SettingRow title="Next check">{text(ws.followerLive.schedule?.nextRun)}</SettingRow>}
            {text(ws.followerLive.schedule?.platform) && <SettingRow title="Platform">{text(ws.followerLive.schedule?.platform)}</SettingRow>}
            {text(ws.followerLive.schedule?.unattendedRuns) && <SettingRow title="Recorded runs">{text(ws.followerLive.schedule?.unattendedRuns)}</SettingRow>}
          </div> : <div data-tour="schedule-next" className={cn("mt-8", settingsGroup)}>
            {/* Only a saved schedule has a real next check; an edited or never-saved one is a preview. */}
            <SettingRow title={!stopped && dirty ? "If you save this" : "Next check"}>{stopped ? "None" : nextCheck(draft, DEFAULT_TIME)}</SettingRow>
            <SettingRow title="Runs through" description="systemd user timer">
              <Mono className="text-foreground">canonfig-sync.timer</Mono>
            </SettingRow>
            <SettingRow title="If asleep">Runs when it wakes up</SettingRow>
          </div>}
          {(ws.followerLive?.schedule || saved) && <Button size="sm" variant="ghost" className="mt-6 h-10 border-0 px-0 text-destructive not-disabled:hover:text-destructive" disabled={busy || stopped !== null} onClick={() => setRemoveOpen(true)}>
            {pending === "remove" ? "Removing…" : "Remove schedule"}
          </Button>}
        </Column>
      </Body>
      <ConfirmDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title="Remove schedule?"
        body="Scheduled sync stays off across future applies, even if the Source suggests a schedule."
        confirm="Remove schedule"
        onConfirm={async () => {
          if (busy) return;
          if (ws.followerLive) {
            setPending("remove");
            try {
              if (await ws.followerLive.removeSchedule()) {
                setDraft({ cadence: "default", days: [], time: ws.profileSchedule?.time ?? "" });
                toast.success("Schedule removed");
              }
            } finally { setPending(null); }
            return;
          }
          setSaved(null);
          setDraft({ cadence: "default", days: [], time: ws.profileSchedule?.time ?? "" });
          toast.success("Schedule removed");
        }}
      />
      {leaveDialog}
    </>
  );
}

/** Where a local item lives, relative to ~/.canonfig/local/. */
function localPath(category: LocalCategory, name: string) {
  if (category === "instructions") return "AGENTS.md";
  if (category === "mcp" || category === "settings") return `local.jsonc ${category}.${name}`;
  return category === "skills" || category === "plugins" ? `${category}/${name}/` : `${category}/${name}.md`;
}


export function LocalView() {
  return <LocalForm />;
}

function LocalForm() {
  const ws = useWorkspace();
  const selected = ws.focus;
  const adding = selected === "new";
  const current = ws.local.find((l) => l.id === selected);
  const cols = "minmax(160px,240px) minmax(180px,360px) minmax(200px,1fr)";
  const colsMin = 160 + 180 + 200 + 2 * 12 + 20;
  const startAdding = () => ws.go("local", "new");
  const toggleHarness = (id: HarnessId, on: boolean) => {
    ws.setExcluded((prev) => (on ? prev.filter((h) => h !== id) : [...prev, id]));
    if (ws.followerLive) return;
    toast(on ? `Managing ${HARNESS_NAMES[id]} here again` : `Excluded ${HARNESS_NAMES[id]} on this machine`, {
      description: `Saved to ~/.canonfig/local/local.jsonc.\n${on ? "The next update writes the folder into it again." : "The next update leaves it alone."}${DEMO ? "\nSaved in this demo workspace." : ""}`,
    });
  };
  const [disableBackups, setDisableBackups] = useState(false);
  const [preservation, setPreservation] = useSharedState(preservationKey);
  const statusOf = (l: LocalItem): [StatusKind, string, string | undefined] => {
    const delivery = ws.localDelivery.find(entry => entry.item === (l.category === "instructions" ? "AGENTS.md" : l.id));
    if (delivery?.state === "pending") return ["warn", "Pending", delivery.reason];
    if (delivery?.state === "delivered") return ["ok", "Delivered", "Every selected, installed harness has this version."];
    if (ws.followerLive) return ["ok", "Local item; checked on the next sync", undefined];
    const shadow = shadowingOf(l, ws);
    if (shadow) {
      return ["ok", l.category === "settings" ? `Overrides overlapping ${ws.sourceMachine.hostname} keys here` : `Overrides ${ws.sourceMachine.hostname}'s ${l.id} here`, shadow];
    }
    return ["ok", l.category === "instructions" ? "Added after the published instructions" : "Added to your harnesses", undefined];
  };
  // Harness files whose own content append-local keeps: what earlier updates kept, plus first adoptions the plan holds.
  const lineCount = (value: string) => value.replace(/\n$/, "").split("\n").length;
  const kept: (KeptSurface & { adopting?: string })[] = [
    ...ws.kept.filter((k) => ws.profile.appendLocal.includes(k.category)),
    ...ws.plan.flatMap((p) => (p.adoption ? [{ category: "instructions" as const, target: p.target, text: p.adoption.retained, adopting: ws.phase !== "done" ? p.resource : undefined }] : [])),
  ];

  return (
    <>
      <PageHeader
        crumbs={[PLAIN.localNav]}
        actions={
          <>
            {ws.followerLive && <Button size="sm" variant="outline" disabled={ws.followerLive.action.loading} onClick={() => { if ((!adding && !current) || window.confirm("Reload local settings and discard unsaved edits?")) ws.reload(); }}>Reload</Button>}
            {/* `canonfig export` takes this machine's mirror together with its local folder. */}
            <ArchiveExportButton disabled={ws.followerLive?.action.loading} onExport={ws.followerLive?.exportArchive ?? ws.exportArchive} />
            {/* One gold action per view: while the editor is open its Save is the commit, so this steps down, like Profile's Add item. */}
            <Button size="sm" variant={adding || current ? "outline" : "primary"} onClick={startAdding} data-tour="local-add">
              <Plus /> Add a local item
            </Button>
          </>
        }
      />
      <Body detail={(adding || current) && (ws.followerLive
        ? <LocalAuthoringEditor live={ws.followerLive} key={`${adding ? "new" : selected}:${ws.followerLive.local?.items.find((entry) => entry.path === (adding || current?.category === "mcp" || current?.category === "settings" ? "local.jsonc" : current?.path))?.digest ?? ""}`} item={adding ? null : current!} onClose={() => ws.go("local")} />
        : <LocalEditor key={adding ? "new" : selected} item={adding ? null : current!} onClose={() => ws.go("local")} />)}>
        <p className="border-b border-border px-[18px] py-3 text-sm text-pretty text-muted-foreground">
          Items in <Mono className="text-foreground">~/.canonfig/local</Mono> stay on this machine and automatically override published items of the same name.
        </p>
        <div>
        {ws.localDelivery.some(entry => entry.state === "pending") && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-2 text-sm">
            <span>Pending edits are saved here. Sync again to deliver them.</span>
            <Button variant="outline" size="sm" onClick={() => ws.setView("sync")}>{ws.role === "source" ? "Open Local sync" : "Open Sync"}</Button>
          </div>
        )}
        <ListHead cols={cols} minWidth={colsMin} data-tour="local-list">
          <span>Name</span>
          <span>In ~/.canonfig/local</span>
          <span>Status</span>
        </ListHead>
        {LOCAL_CATEGORIES.map((c) => {
          const items = ws.local.filter((l) => l.category === c);
          return (
            <div key={c} data-tour="local-list">
              <GroupRow
                icon={CATEGORY_ICON[c]}
                label={CATEGORY_LABEL[c].label}
                count={items.length}
                hint={`Local ${CATEGORY_LABEL[c].label.toLowerCase()} in ~/.canonfig/local override published items of the same name on this machine.`}
                minWidth={colsMin}
              />
              {items.length === 0 && <p className="mx-[8px] flex h-9 items-center px-[10px] text-sm text-faint">None yet.</p>}
              <RowPresence>
                {items.map((l) => {
                  const [kind, label, title] = statusOf(l);
                  return (
                    <AnimatedRow key={l.id}>
                      <ListRow cols={cols} minWidth={colsMin} selected={selected === l.id} onClick={() => ws.go("local", l.id)}>
                        <span className="truncate font-medium">{c === "instructions" ? "AGENTS.md" : l.id.slice(c.length + 1)}</span>
                        <Mono className="truncate">{l.path}</Mono>
                        <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground" title={title}>
                          <StatusMark kind={kind} />
                          <span className="truncate">{label}</span>
                        </span>
                      </ListRow>
                    </AnimatedRow>
                  );
                })}
              </RowPresence>
            </div>
          );
        })}
        </div>

        <div className="px-4 pt-8 sm:px-[18px]">
          <SectionLabel>Kept on this machine</SectionLabel>
          <div data-tour="local-exclusions" className={settingsGroup}>
            <LocalPreservationControls live={ws.followerLive} sharedSkills={ws.profile.appendLocal.includes("skills")} preferences={preservation} saveDemo={setPreservation} />
          </div>
        </div>

        <div className="px-[18px] pt-8">
          <SectionLabel>Harnesses on this machine</SectionLabel>
        </div>
        <div data-tour="local-harnesses">
          <HarnessTable edit="managed" onToggle={toggleHarness} />
        </div>
        {ws.followerLive?.archive && <div className="px-[18px] pt-8"><SectionLabel>Verified export</SectionLabel><div className={settingsGroup}>
          <SettingRow title="Archive checksum"><Mono className="break-all">{ws.followerLive.archive.sha256}</Mono></SettingRow>
          <SettingRow title="Manifest checksum"><Mono className="break-all">{ws.followerLive.archive.manifestSha256}</Mono></SettingRow>
          <SettingRow title="Signer"><Mono className="break-all">{ws.followerLive.archive.signer}</Mono></SettingRow>
        </div></div>}

        {!ws.followerLive && <>
        <div className="px-4 pt-8 sm:px-[18px]">
          <SectionLabel>
            <Term label term="Append-local">Your own content in shared files</Term>
          </SectionLabel>
          <p className="pb-2 text-sm text-pretty text-muted-foreground">
            {ws.profile.appendLocal.length > 0
              ? `${ws.sourceMachine.hostname} shares ${ws.profile.appendLocal.map((c) => APPEND_LOCAL_LABEL[c].toLowerCase()).join(" and ")} with this machine. Canonfig owns only its marked section of each instructions file and the skills it writes; what you put there stays, byte for byte, and never counts as an edit.`
              : `${ws.sourceMachine.hostname} doesn't share instructions files or skills folders, so Canonfig owns them whole. Keep your own text and skills in ~/.canonfig/local.`}
          </p>
          {kept.length > 0 && (
            <div data-tour="local-kept" className={cn("mt-1 max-w-[880px]", settingsGroup)}>
              {kept.map((k) => (
                <SettingRow
                  key={k.target}
                  title={<span className="font-mono text-sm">{k.target}</span>}
                  description={
                    k.adopting
                      ? "Canonfig hasn't written it yet. The next update keeps the whole file as your text, below Canonfig's section."
                      : k.category === "instructions"
                        ? `Your ${lineCount(k.text)} ${lineCount(k.text) === 1 ? "line" : "lines"} below Canonfig's section stay as they are.`
                        : `${k.entries.length} skills of yours sit beside Canonfig's: ${k.entries.join(", ")}.`
                  }
                >
                  {k.adopting && ws.phase === "plan" && (
                    <Button variant="outline" size="xs" onClick={() => ws.go("sync", k.adopting)}>
                      Review in Sync
                    </Button>
                  )}
                </SettingRow>
              ))}
            </div>
          )}
        </div>
        </>}

        <div className="px-4 pt-8 pb-20 sm:px-[18px]">
          <SectionLabel>Backups</SectionLabel>
          <div data-tour="local-backups" className={cn("mt-1", settingsGroup)}>
            <SettingRow
              title="Back up a harness before taking it over"
              htmlFor="local-backups"
              description={`Only this machine decides; ${ws.sourceMachine.hostname} can't turn it off.`}
            >
              <Switch
                id="local-backups"
                checked={ws.backups}
                onCheckedChange={(on) => {
                  if (ws.followerLive) { if (on) ws.setBackups(true); else setDisableBackups(true); return; }
                  ws.setBackups(on);
                  toast(on ? "Backups on" : "Backups off on this machine", {
                    description: `${on ? "Canonfig backs up each harness before it first writes there." : `Saved as "backups": false in ~/.canonfig/local/local.jsonc.\nCanonfig takes over new harnesses without a snapshot; existing snapshots stay.`}${DEMO ? "\nSaved in this demo workspace." : ""}`,
                  });
                }}
              />
            </SettingRow>
          </div>
        </div>
      </Body>
      <ConfirmDialog open={disableBackups} onOpenChange={setDisableBackups} title="Turn off takeover backups?" body="When Canonfig first syncs into a harness, it will no longer back up what was there. Existing snapshots remain." confirm="Turn off backups" onConfirm={() => ws.setBackups(false)} />
    </>
  );
}

interface KeyRow {
  id: number;
  key: string;
  value: string;
}

/**
 * Add or edit one item in ~/.canonfig/local/. AGENTS.md, rules, skills, agents and commands are files; MCP servers and
 * settings are keys of local.jsonc. A local item or setting key that shares a name with a published one automatically
 * overrides it on this machine with a shadowing notice during sync.
 */
function LocalEditor({ item, onClose }: { item: LocalItem | null; onClose: () => void }) {
  const ws = useWorkspace();
  const isNew = item === null;
  // local/AGENTS.md is one file, so a folder that has it offers no second one.
  const kinds = LOCAL_CATEGORIES.filter((c) => c !== "instructions" || !ws.local.some((l) => l.id === "instructions" && l !== item));
  const initial: LocalItem = item ?? { id: "", category: kinds[0], path: "", summary: "", detail: {} };
  const [category, setCategory] = useState<LocalCategory>(initial.category);
  const [name, setName] = useState(item && item.category !== "instructions" ? item.id.slice(item.category.length + 1) : "");
  const [detail, setDetail] = useState<Record<string, string>>(initial.detail ?? {});
  const [rows, setRows] = useState<KeyRow[]>(() => Object.entries(initial.keys ?? {}).map(([key, value], id) => ({ id, key, value })));
  const [tried, setTried] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const set = (k: string, v: string) => setDetail((d) => ({ ...d, [k]: v }));
  const trimmed = name.trim();
  const isInstructions = category === "instructions";
  const id = isInstructions ? "instructions" : `${category}/${trimmed}`;
  const isFile = !isInstructions && category !== "mcp" && category !== "settings";
  const transport = detail.Transport ?? "stdio";
  const published = ws.resources.find((r) => r.change !== "added" && r.id === id);
  const publishedKeys = category === "settings" ? Object.keys(ws.resources.find((r) => r.id === id)?.keys ?? {}) : [];
  const keyClash = (key: string) => publishedKeys.find((p) => overlaps(key, p));
  const shadows =
    !isInstructions && (category === "settings" ? rows.some((r) => r.key.trim() && keyClash(r.key.trim())) : published !== undefined);

  const nameError = isInstructions
    ? null
    : !trimmed
      ? category === "settings"
        ? "Choose a harness."
        : "Enter a name."
      : !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(trimmed)
        ? "Use letters, digits, - and _, starting with a letter or digit."
        : ws.local.some((l) => l.id === id && l !== item)
          ? `${id} is already in your local folder.`
          : null;
  const requiredError = isFile
    ? category !== "rules" && !detail.Description?.trim()
      ? "Enter a description."
      : null
    : category === "mcp" && !(transport === "stdio" ? detail.Command : detail.URL)?.trim()
      ? transport === "stdio"
        ? "Enter a command."
        : "Enter the URL."
      : null;
  // With instructions shared append-local, Canonfig's section sits between reserved markers, and local/AGENTS.md is
  // part of that section, so marker text in it stops projection for each harness (sourceTextIssue).
  const markerHarness = ws.harnesses.find((h) => h.listed && h.installed && !h.excluded)?.id ?? "codex";
  const markerError =
    isInstructions && ws.profile.appendLocal.includes("instructions") && [SOURCE_TEXT_START, SOURCE_TEXT_END].some((m) => (detail.Body ?? "").includes(m))
      ? `Remove the Canonfig marker text. Every update would stop: “${markerHarness} instructions cannot keep this machine's text: append-local Source text contains a reserved Canonfig marker”.`
      : null;
  const rowError = (r: KeyRow) => {
    const key = r.key.trim();
    return !key ? "Name this key, or remove the row." : null;
  };
  const badRow = category === "settings" ? rows.find((r) => rowError(r) !== null) : undefined;

  const keys = Object.fromEntries(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]));
  const lines = (detail.Body ?? "").split("\n").length;
  const next: LocalItem = {
    id,
    category,
    path: localPath(category, trimmed),
    summary: isInstructions
      ? `${lines} ${lines === 1 ? "line" : "lines"}`
      : category === "settings"
        ? `${rows.length} ${rows.length === 1 ? "key" : "keys"}`
        : category === "mcp"
          ? transport === "stdio"
            ? `stdio, ${detail.Command ?? ""}`
            : transport
          : CATEGORY_LABEL[category].label,
    detail,
    ...(category === "settings" ? { keys } : {}),
  };
  const savedDetail = JSON.stringify(initial.detail ?? {});
  const dirty =
    trimmed !== (item && item.category !== "instructions" ? item.id.slice(item.category.length + 1) : "") ||
    JSON.stringify(detail) !== savedDetail ||
    JSON.stringify(rows.map((r) => [r.key, r.value])) !== JSON.stringify(Object.entries(initial.keys ?? {}));
  const { dialog: leaveDialog, leaveWithoutAsking } = useLeaveGuard(dirty, isNew ? "the new local item" : item.id);

  const save = () => {
    setTried(true);
    if (nameError || requiredError || markerError || badRow) {
      document.getElementById(nameError ? "local-name" : requiredError ? "local-required" : markerError ? "local-body" : `local-key-${badRow!.id}`)?.focus();
      return;
    }
    ws.setLocal((prev) => (isNew ? [...prev, next] : prev.map((l) => (l === item ? next : l))));
    toast.success(`Saved ${id}`, {
      description: `Written to ~/.canonfig/local/${next.path}.\n${
        isInstructions
          ? "The next update adds it after the published instructions in every harness."
          : shadows
            ? `Overrides ${ws.sourceMachine.hostname}'s ${id} on this machine.`
            : "The next update adds it to your harnesses."
      }${DEMO ? "\nSaved in this demo workspace." : ""}`,
    });
    leaveWithoutAsking(() => ws.go("local", id, { replace: isNew }));
  };

  return (
    <DetailPanel
      title={isNew ? "Add a local item" : item.id}
      onClose={onClose}
      footer={
        <>
          {!isNew && (
            <Button variant="destructive" size="sm" onClick={() => setConfirmRemove(true)}>
              Remove…
            </Button>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              disabled={!isNew && !dirty}
              onClick={
                isNew
                  ? () => leaveWithoutAsking(onClose)
                  : () => (
                      setDetail(initial.detail ?? {}),
                      setRows(Object.entries(initial.keys ?? {}).map(([key, value], id) => ({ id, key, value }))),
                      setTried(false)
                    )
              }
            >
              {isNew ? "Cancel" : "Discard"}
            </Button>
            <Button variant="primary" size="sm" disabled={!isNew && !dirty} onClick={save}>
              {isNew ? "Add to the local folder" : "Save"}
            </Button>
          </div>
        </>
      }
    >
      <div className="grid gap-4 px-4 py-4">
        {item?.category === "skills" && <LocalSkillTransfer key={savedDetail} item={item} dirty={dirty} />}
        <Field label="Kind" htmlFor="local-category">
          <Select
            value={category}
            disabled={!isNew}
            onValueChange={(c: LocalCategory) => {
              setCategory(c);
              setName("");
              setDetail({});
              setRows([]);
            }}
          >
            <SelectTrigger id="local-category" className="w-full">
              <SelectValue>{CATEGORY_LABEL[category].label}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {kinds.map((c) => (
                <SelectItem key={c} value={c}>
                  {CATEGORY_LABEL[c].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {isInstructions ? null : category === "settings" ? (
          <Field label="Harness" htmlFor="local-name" error={tried ? nameError : null}>
            <Select value={trimmed} onValueChange={setName} disabled={!isNew}>
              <SelectTrigger id="local-name" className="w-full" aria-invalid={tried && !!nameError}>
                <SelectValue placeholder="Choose a harness">{trimmed && HARNESS_NAMES[trimmed as HarnessId]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(HARNESS_NAMES) as HarnessId[]).map((h) => (
                  <SelectItem key={h} value={h}>
                    {HARNESS_NAMES[h]}
                    <span className="font-mono text-xs text-faint">{h}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : (
          <Field label="Name" htmlFor="local-name" error={tried ? nameError : null}>
            <Input
              id="local-name"
              value={name}
              disabled={!isNew}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={tried && !!nameError}
              aria-describedby={tried && nameError ? "local-name-note" : undefined}
              placeholder={category === "mcp" ? "notes" : "pdf-tools"}
              autoComplete="off"
              spellCheck={false}
              autoFocus={isNew}
              className="font-mono text-sm"
            />
          </Field>
        )}
        {isFile && (
          <>
            <Field label="Description" htmlFor="local-required" error={tried ? requiredError : null}>
              <Input id="local-required" value={detail.Description ?? ""} onChange={(e) => set("Description", e.target.value)} aria-invalid={tried && !!requiredError} autoComplete="off" />
            </Field>
            <Field label="Body" htmlFor="local-body">
              <Textarea id="local-body" value={detail.Body ?? ""} onChange={(e) => set("Body", e.target.value)} spellCheck={false} className="max-h-80 font-mono text-sm" />
            </Field>
          </>
        )}
        {isInstructions && (
          <Field
            label="Body"
            htmlFor="local-body"
            error={tried ? markerError : null}
            description="Saved as ~/.canonfig/local/AGENTS.md. Canonfig adds it after the published instructions, inside its own section, in every harness on this machine."
          >
            <Textarea
              id="local-body"
              value={detail.Body ?? ""}
              placeholder="## On this machine"
              onChange={(e) => set("Body", e.target.value)}
              aria-invalid={tried && !!markerError}
              aria-describedby="local-body-note"
              spellCheck={false}
              autoFocus={isNew}
              className="max-h-80 font-mono text-sm"
            />
          </Field>
        )}
        {category === "mcp" && (
          <>
            <Field label="Transport" htmlFor="local-transport">
              <Select value={transport} onValueChange={(v) => set("Transport", v)}>
                <SelectTrigger id="local-transport" className="w-full" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {["stdio", "streamable-http", "sse"].map((t) => (
                    <SelectItem key={t} value={t}>
                      <span className="font-mono text-sm">{t}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field label={transport === "stdio" ? "Command" : "URL"} htmlFor="local-required" error={tried ? requiredError : null}>
              <Input
                id="local-required"
                value={(transport === "stdio" ? detail.Command : detail.URL) ?? ""}
                onChange={(e) => set(transport === "stdio" ? "Command" : "URL", e.target.value)}
                aria-invalid={tried && !!requiredError}
                placeholder={transport === "stdio" ? "uvx mcp-notes" : "https://notes.example.com/mcp"}
                autoComplete="off"
                spellCheck={false}
                className="h-7 font-mono text-sm"
              />
            </Field>
          </>
        )}
        {category === "settings" && (
          <div className="grid gap-2">
            <SectionLabel
              action={
                <Button
                  type="button"
                  id="local-add-key"
                  variant="ghost"
                  size="xs"
                  onClick={() => setRows((prev) => [...prev, { id: Math.max(-1, ...prev.map((r) => r.id)) + 1, key: "", value: '""' }])}
                >
                  <Plus /> Add key
                </Button>
              }
            >
              Keys this machine sets
            </SectionLabel>
            {rows.length === 0 && <p className="text-sm text-faint">No keys yet.</p>}
            {rows.map((r, i) => {
              const err = tried ? rowError(r) : null;
              return (
                <div key={r.id} className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)_24px] items-start gap-x-1.5">
                  <div className="grid gap-1">
                    <Input
                      id={`local-key-${r.id}`}
                      value={r.key}
                      aria-label={`Key ${i + 1} path`}
                      placeholder="model"
                      aria-invalid={!!err}
                      aria-describedby={err ? `local-key-${r.id}-note` : undefined}
                      onChange={(e) => setRows((prev) => prev.map((x) => (x.id === r.id ? { ...x, key: e.target.value } : x)))}
                      autoComplete="off"
                      spellCheck={false}
                      className="h-7 font-mono text-sm"
                    />
                    {err && (
                      <span id={`local-key-${r.id}-note`} role="alert" className="text-xs text-pretty text-bad">
                        {err}
                      </span>
                    )}
                  </div>
                  <Input
                    value={r.value}
                    aria-label={`Key ${i + 1} value`}
                    onChange={(e) => setRows((prev) => prev.map((x) => (x.id === r.id ? { ...x, value: e.target.value } : x)))}
                    autoComplete="off"
                    spellCheck={false}
                    className="h-7 font-mono text-sm"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="mt-0.5 text-faint"
                    aria-label={`Remove key ${r.key || i + 1}`}
                    onClick={(e) => removeKeepingFocus(e.currentTarget, () => setRows((prev) => prev.filter((x) => x.id !== r.id)), "local-add-key")}
                  >
                    <X />
                  </Button>
                </div>
              );
            })}
            {publishedKeys.length > 0 && (
              <p className="text-xs text-pretty text-faint">
                {ws.sourceMachine.hostname} also sets {publishedKeys.join(", ")} for this harness. Overlapping local keys override published keys on this machine.
              </p>
            )}
          </div>
        )}
        {shadows && (
          <p className="text-sm text-pretty text-muted-foreground">
            {category === "settings" ? `Your overlapping keys override ${ws.sourceMachine.hostname}'s keys in ${id} on this machine.` : `Your ${id} automatically overrides ${ws.sourceMachine.hostname}'s on this machine.`}
          </p>
        )}
      </div>
      {!isNew && (
        <ConfirmDialog
          open={confirmRemove}
          onOpenChange={setConfirmRemove}
          title={`Remove ${item.id}?`}
          body="Canonfig deletes it from ~/.canonfig/local, and the next update removes what it wrote from it."
          confirm="Remove"
          onConfirm={() =>
            leaveWithoutAsking(() => {
              ws.setLocal((prev) => prev.filter((l) => l !== item));
              ws.go("local");
              toast(`Removed ${item.id}`);
            })
          }
        />
      )}
      {leaveDialog}
    </DetailPanel>
  );
}

export function FollowerSecretsView() {
  const ws = useWorkspace();
  const [, setRefresh] = useSharedState(secretsRefreshKey);
  const refresh = ws.secretsRefresh;
  const { blocked, unreachable } = useSyncBlocks();
  return (
    <SecretsView
      actions={
          <Button
            data-tour="secrets-update"
            size="sm"
            variant="outline"
            disabled={ws.followerLive ? ws.followerLive.action.loading || blocked !== null : !ws.capabilities.followerWrite || refresh.busy || blocked !== null}
            onClick={() => {
              if (ws.followerLive) { ws.followerLive.refreshSecrets(); return; }
              setRefresh((prev) => ({ ...prev, busy: true }));
              ws.later(() => {
                if (unreachable()) {
                  // Syncing or the tunnel stopped during the refresh: nothing was refreshed, so keep the earlier time.
                  setRefresh((prev) => ({ ...prev, busy: false }));
                  return;
                }
                // A clock time, unlike "just now", stays true when the page is opened again later.
                setRefresh({ busy: false, updated: `today at ${new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` });
                toast.success("Secrets updated", { description: `${DEMO ? "Checked in this demo workspace: " : ""}2 secrets, no changes.` });
              }, 900);
            }}
          >
            {(ws.followerLive ? ws.secretsRefresh.busy : refresh.busy) ? "Updating…" : "Update secrets"}
          </Button>
      }
      notice={(ws.capabilities.simulatedTelemetry || (ws.followerLive && ws.secretsRefresh.updated)) && <p className="border-b border-border px-[18px] py-3 text-sm text-pretty text-muted-foreground">
        {ws.capabilities.simulatedTelemetry ? <>This machine <Term term="Follower Group"><span className="lowercase">{PLAIN.secretsGroup}</span></Term> (group <Mono className="text-foreground">{SECRETS_GROUP}</Mono>), so it gets shared secrets from {ws.sourceMachine.hostname} into private outside-folder credential storage. Last updated {refresh.updated}.{blocked && ` ${blocked}`}</> : null}
        {ws.followerLive && ws.secretsRefresh.updated && <span role="status"> {ws.secretsRefresh.updated}</span>}
      </p>}
    />
  );
}

export function TunnelView() {
  return <TunnelForm />;
}

function TunnelForm() {
  const ws = useWorkspace();
  const busy = ws.followerLive ? ws.followerLive.action.loading : false;
  const [configure, setConfigure] = useState(false);
  const configurationDraft = useTunnelConfigureDraft();
  const [forget, setForget] = useState(false);
  if (!ws.followerLive && !ws.tunnelConfigured) return <>
    <PageHeader crumbs={["Settings", "SSH tunnel"]} />
    <Body><EmptyState title="No SSH tunnel" body="This machine connects to the Source directly." /></Body>
  </>;
  return (
    <>
      <PageHeader
        crumbs={["Settings", "SSH tunnel"]}
        actions={
          <>
            {ws.followerLive && <Button size="sm" variant="outline" disabled={busy} onClick={ws.reload}>Reload</Button>}
            {ws.followerLive && !configure && <Button size="sm" variant={ws.tunnelConfigured ? "outline" : "primary"} disabled={busy} onClick={() => setConfigure(true)}>{ws.tunnelConfigured ? "Change tunnel" : "Configure tunnel"}</Button>}
          </>
        }
      />
      <Body>
        {ws.followerLive && "command" in ws.followerLive.command && ws.followerLive.command.command.startsWith("tunnel-") && <FollowerOperationEvidence />}
        <Column>
          <SectionLabel action={ws.followerLive && ws.tunnelConfigured && <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="SSH tunnel: more actions" disabled={busy}><DotsThree className="size-4" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem variant="destructive" onSelect={() => setForget(true)}>Remove tunnel…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}>Status</SectionLabel>
          {ws.followerLive ? <TunnelEvidence report={ws.followerLive.tunnel ?? {}} /> : <div data-tour="tunnel-status" className={cn("mt-1", settingsGroup)}>
            <SettingRow title="State" description="Opens automatically when Canonfig contacts the Source and closes when finished.">
              <span className="inline-flex items-center gap-1.5 text-base">
                <StatusMark kind="ok" />
                On-demand
              </span>
            </SettingRow>
            <SettingRow title="Host">maria@atlas.local</SettingRow>
            <SettingRow title="Remote endpoint">
              <Mono className="text-foreground">127.0.0.1:17342</Mono>
            </SettingRow>
            <SettingRow title="Host key" description="Pinned when this machine joined. Connections fail if atlas presents a different key.">
              <Mono className="text-foreground">SHA256:mG3k…Q9a</Mono>
            </SettingRow>
          </div>}
          {ws.followerLive && configure && <TunnelConfigure live={ws.followerLive} configured={ws.tunnelConfigured} form={configurationDraft} onCancel={() => { setConfigure(false); configurationDraft.reset(); }} />}
        </Column>
      </Body>
      <ConfirmDialog open={forget} onOpenChange={setForget} title="Remove this tunnel?" body="Future syncs will connect directly unless you configure a tunnel again with an invitation and verified SSH host key." confirm="Remove tunnel" onConfirm={() => { if (!busy) void ws.followerLive?.removeTunnel(); }} />
    </>
  );
}

/** "Stop syncing this machine", reachable from the Overview's machine menu, the sidebar menu and Enrollment; always confirmed. */
export function UnenrollDialog() {
  const ws = useWorkspace();
  const [, setSchedule] = useSharedState(followerScheduleKey);
  return (
    <ConfirmDialog
      open={ws.unenrollOpen}
      onOpenChange={ws.setUnenrollOpen}
      title={`Stop syncing ${ws.machineName}?`}
      body={ws.capabilities.simulatedTelemetry ? `This machine stops getting revisions, an update in progress stops, its schedule is removed, and its identity is deleted. Files Canonfig placed stay as they are but aren't managed any more. Joining again needs a new invitation from ${ws.sourceMachine.hostname}.` : "Canonfig removes this machine's enrollment. Applied files, the native schedule and tunnel configuration remain. Joining again needs a new invitation."}
      confirm={PLAIN.unenroll}
      onConfirm={() => {
        ws.unenroll();
        if (ws.capabilities.simulatedTelemetry) setSchedule(null);
      }}
    />
  );
}

export function MachineView() {
  const ws = useWorkspace();
  const [replacing, setReplacing] = useState(false);
  if (replacing && ws.enrollmentBackend && ws.session) return <>
    <PageHeader crumbs={["Settings", "Enrollment"]} />
    <Body><Column><EnrollmentOnboarding backend={ws.enrollmentBackend} session={ws.session} embedded onCancel={() => setReplacing(false)} /></Column></Body>
  </>;
  return (
    <>
      <PageHeader crumbs={["Settings", "Enrollment"]} actions={ws.followerLive && <Button size="sm" variant="outline" onClick={ws.reload}>Reload</Button>} />
      <Body>
        <Column>
          <SectionLabel>How it joined</SectionLabel>
          <div className={cn("mt-1", settingsGroup)}>
            <SettingRow title="Name">{ws.machineName}</SettingRow>
            <SettingRow title="Source">
              {ws.sourceMachine.hostname}
              {ws.tunnelConfigured ? " (via SSH tunnel)" : ""}
            </SettingRow>
            <SettingRow title="Identity">{ws.unenrolled ? "Deleted" : <Mono className="text-foreground">{ws.selfFollower?.id ?? "Not reported"}</Mono>}</SettingRow>
            <SettingRow title={<Term label term="Machine Profile">Profile</Term>} >
              {ws.followerLive ? text(record(ws.followerLive.local?.canonicalConfig.profile).name) ?? "Not reported" : ws.profile.name || "Not reported"}
            </SettingRow>
            <SettingRow title={PLAIN.groups} description="Set by the invitation.">
              <span className="grid justify-items-end">
                {ws.selfFollower ? ws.selfFollower.groups.map((group) => <Mono key={group}>{group}</Mono>) : "Not reported"}
              </span>
            </SettingRow>
            {ws.followerLive?.enrollment && <>
              <SettingRow title="Enrolled">{ws.followerLive.enrollment.follower.enrolledAt}</SettingRow>
              <SettingRow title="Enrollment state">{ws.followerLive.enrollment.pending ? "Pending" : ws.followerLive.enrollment.follower.revoked ? "Revoked" : "Enrolled"}</SettingRow>
              {/* One line each: a wrapped hash reads as two values. The full value is in the tooltip and Copy. */}
              {([["Source signing fingerprint", ws.followerLive.enrollment.source.signingFingerprint], ["TLS fingerprint", ws.followerLive.enrollment.source.tlsFingerprint]] as const).map(([label, value]) => <SettingRow key={label} title={label}><span className="flex min-w-0 items-center gap-2"><span className="min-w-0 truncate" title={value}><Mono>{value}</Mono></span><Button variant="outline" size="xs" onClick={() => { void copy(value, "Fingerprint copied"); }}>Copy</Button></span></SettingRow>)}
            </>}
          </div>
          {ws.enrollmentBackend && !ws.unenrolled && <Button variant="outline" size="sm" className="mt-8" onClick={() => setReplacing(true)}>Replace enrollment with a new invitation</Button>}

          <SectionLabel className="mt-10">{PLAIN.unenroll}</SectionLabel>
          <div data-tour="enrollment-stop" className="flex flex-col items-start gap-3 rounded-md border border-bad/30 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
            <p className="min-w-0 text-sm text-pretty text-muted-foreground">
              Stops updates and deletes this machine's identity. Files stay where they are. Canonfig calls this <Mono>unenroll</Mono>.
            </p>
            <Button variant="destructive" size="sm" className="shrink-0 sm:ml-auto" disabled={ws.unenrolled} onClick={() => ws.setUnenrollOpen(true)}>
              {ws.unenrolled ? "Stopped" : `${PLAIN.unenroll}…`}
            </Button>
          </div>
        </Column>
      </Body>
    </>
  );
}
