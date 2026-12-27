// The Shield page: this machine's switch, what Shield caught in the last 30 days, the plugins waiting for review,
// and which listed harnesses it protects. Live data comes from /api/shield (src/gui/routes/shield.ts); the demo
// uses simulated-shield.ts with the same shape.
//
// Copy shows only what the page's name doesn't say: a log row names the item, who added, changed or tried to
// change it and where, and only plugin rows carry an outcome. The harness list explains only harnesses that are
// not fully protected.
//
// Motion (an occasional page, so standard UI motion on --ease-snap, 120-200ms, transform and opacity only): rows
// enter with a 4px rise and stagger 30ms when the filter changes, siblings slide instead of jumping, the filter pill
// slides, a resolved review crossfades, and notices fold open and closed. Reduced motion keeps only the fades.
import { useState, type ReactNode } from "react";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { HARNESS_NAMES, type HarnessId } from "@/shared/metadata";
import { CliText, Mono, StatusMark } from "@/shared/shared";
import { usePrefersReducedMotion } from "@/lib/dither";
import { cn, SNAP } from "@/lib/utils";
import type { GuiHeldItem, GuiLocalChange, GuiShield, GuiShieldPlugin, GuiShieldRequest } from "../../../src/gui/contract/shield";
import { ErrorNotice } from "../live/session";
import { Body, PageHeader, useDialogReturnFocus } from "./kit";
import type { ResourceState } from "./workspace-types";
import { focusPageHeading } from "./routes";
import { useWorkspace } from "./store";

const ENTER = { duration: 0.2, ease: SNAP };
const EXIT = { duration: 0.12, ease: [0.23, 1, 0.32, 1] as const };

/** Hit areas of 40px, and 44px for touch, around the small row buttons and the dialog's buttons (ui/DESIGN.md). */
const ROW_HIT = "relative after:absolute after:inset-x-0 after:-inset-y-2 pointer-coarse:after:-inset-y-2.5";
const DIALOG_HIT = "relative after:absolute after:inset-x-0 after:-inset-y-1 pointer-coarse:after:-inset-y-1.5";

const harnessName = (id: string | undefined) => (id !== undefined && id in HARNESS_NAMES ? HARNESS_NAMES[id as HarnessId] : id) ?? "An agent";

/** `skills/pdf-tools` reads as "skill pdf-tools"; the folder path is the item's identity, the label is for people. */
const ITEM_NOUN: Record<string, string> = { skills: "skill", rules: "rule", agents: "agent", commands: "command", plugins: "plugin", mcp: "MCP server" };
function itemLabel(item: string) {
  if (item === "AGENTS.md" || item === "instructions") return "instructions";
  const [category, ...rest] = item.split("/");
  const noun = category === undefined ? undefined : ITEM_NOUN[category];
  return noun === undefined || rest.length === 0 ? item : `${noun} ${rest.join("/")}`;
}

/** A path names the skill when it holds one, otherwise the file. */
function blockedLabel(path: string) {
  const skill = /[/\\]skills[/\\]([^/\\]+)/u.exec(path)?.[1];
  return skill !== undefined ? `skill ${skill}` : path.split(/[/\\]/u).pop() ?? path;
}

const INSTALLER_LABEL = { skills: "skills add", mcp: "mcp add", plugin: "plugin install" } as const;

/** A log row has a time; a "Needs review" row is a plugin's current state, so it has none. */
interface Row { key: string; at?: Date; what: string; who: string; where?: string; pluginId?: string; change?: GuiLocalChange; held?: GuiHeldItem }

const pluginIdOf = (item: string) => item.startsWith("plugins/") ? item.slice("plugins/".length) : undefined;

/** One row per thing a person would recognise: an installer that produced two items shows two rows. */
function logRows(shield: GuiShield): Row[] {
  return shield.log.flatMap((entry, index): Row[] => {
    const at = new Date(entry.at);
    if (entry.kind === "blocked") return [{ key: `${index}`, at, what: entry.path !== undefined ? blockedLabel(entry.path) : entry.installer ?? "install", who: harnessName(entry.harness), where: entry.path }];
    if (entry.kind === "failed") return [{ key: `${index}`, at, what: "Check failed", who: `${harnessName(entry.harness)}, command not stopped`, where: entry.reason }];
    if (entry.kind === "installed") return entry.items.map((item) => ({ key: `${index}-${item}`, at, what: itemLabel(item), who: INSTALLER_LABEL[entry.installer], pluginId: pluginIdOf(item) }));
    return [{ key: `${index}`, at, what: itemLabel(entry.item), who: "found at sync", where: entry.path, pluginId: pluginIdOf(entry.item) }];
  });
}

const sameDay = (left: Date, right: Date) => left.toDateString() === right.toDateString();
function dayLabel(at: Date) {
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (sameDay(at, today)) return "Today";
  if (sameDay(at, yesterday)) return "Yesterday";
  return at.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}
const time = (at: Date) => at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

/** A notice that folds open and closed in place, so what is below slides instead of jumping. */
function Fold({ show, reduced, children }: { show: boolean; reduced: boolean; children: ReactNode }) {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1, transition: reduced ? { duration: 0 } : ENTER }} exit={{ height: 0, opacity: 0, transition: reduced ? { duration: 0 } : EXIT }} className="overflow-hidden">
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** A plugin row's state: kept off (excluded here, so the folder loader no longer lists it), approved, or waiting. */
function Outcome({ pluginId, shield, onReview }: { pluginId: string | undefined; shield: GuiShield; onReview: (plugin: GuiShieldPlugin) => void }) {
  const plugin = pluginId === undefined ? undefined : shield.plugins.find((entry) => entry.id === pluginId);
  const outcome = pluginId !== undefined && shield.status.excludedPlugins.includes(pluginId) ? "Kept off" : plugin === undefined ? null : plugin.reviewed ? "Approved" : "review";
  return (
    <AnimatePresence mode="wait" initial={false}>
      {outcome === "review" ? (
        <motion.span key="review" exit={{ opacity: 0, transition: EXIT }}>
          <Button size="xs" variant="outline" className={ROW_HIT} onClick={() => onReview(plugin!)}>Review</Button>
        </motion.span>
      ) : outcome !== null ? (
        <motion.span key={outcome} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: ENTER }} className="text-sm text-muted-foreground">{outcome}</motion.span>
      ) : null}
    </AnimatePresence>
  );
}

function LogRow({ row, index, reduced, shield, onReview, onChange, onHeld }: { row: Row; index: number; reduced: boolean; shield: GuiShield; onReview: (plugin: GuiShieldPlugin) => void; onChange: (change: GuiLocalChange) => void; onHeld: (item: GuiHeldItem) => void }) {
  return (
    <motion.li layout={reduced ? false : "position"}
      initial={{ opacity: 0, transform: reduced ? "none" : "translateY(4px)" }}
      animate={{ opacity: 1, transform: "translateY(0px)", transition: { ...ENTER, delay: Math.min(index, 8) * 0.03 } }}
      exit={{ opacity: 0, transition: EXIT }}
      className="grid grid-cols-[52px_minmax(0,1fr)_auto] items-baseline gap-3 py-2.5">
      <span className="font-mono text-sm text-faint">{row.at !== undefined && time(row.at)}</span>
      <div className="grid min-w-0 gap-0.5">
        <p className="text-base"><span className="font-medium">{row.what}</span> <span className="text-sm text-muted-foreground">{row.who}</span></p>
        {row.where !== undefined && <Mono className="truncate text-sm text-faint">{row.where}</Mono>}
      </div>
      {row.change !== undefined
        ? <Button size="xs" variant="outline" className={ROW_HIT} onClick={() => onChange(row.change!)}>Review</Button>
        : row.held !== undefined
        ? <Button size="xs" variant="outline" className={ROW_HIT} onClick={() => onHeld(row.held!)}>Review</Button>
        : <Outcome pluginId={row.pluginId} shield={shield} onReview={onReview} />}
    </motion.li>
  );
}

function ReviewDialog({ plugin, busy, error, onClose, onDecide }: { plugin: GuiShieldPlugin; busy: boolean; error: ResourceState["error"]; onClose: () => void; onDecide: (approve: boolean) => void }) {
  // Opened from state, so focus goes back to the Review button, or to the heading once a decision removed it.
  const returnFocus = useDialogReturnFocus(focusPageHeading);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] gap-5 sm:max-w-[520px]" {...returnFocus}>
        <DialogHeader>
          <DialogTitle>Review {plugin.id}</DialogTitle>
          <DialogDescription>A {plugin.harnesses.map(harnessName).join(" and ")} plugin. It runs code on this machine.</DialogDescription>
        </DialogHeader>
        {error && <ErrorNotice error={error} />}
        <Mono className="text-sm [overflow-wrap:anywhere]">plugins/{plugin.id}/</Mono>
          <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
            <dt className="text-faint">SHA-256</dt><dd><Mono className="[overflow-wrap:anywhere]">{plugin.digest}</Mono></dd>
            {plugin.entries.length > 0 && <><dt className="text-faint">Entry</dt><dd className="grid gap-1">{plugin.entries.map((entry) => <Mono key={entry} className="[overflow-wrap:anywhere]">{entry}</Mono>)}</dd></>}
            {plugin.requires.length > 0 && <><dt className="text-faint">Needs</dt><dd className="grid gap-1">{plugin.requires.map((tool) => <Mono key={tool}>{tool}</Mono>)}</dd></>}
          </dl>
        <p className="text-sm text-muted-foreground">If these files change, Shield asks again.</p>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => onDecide(false)}>Keep it off</Button>
          <Button variant="primary" disabled={busy} onClick={() => onDecide(true)}>{busy ? "Saving…" : "Approve"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type ChangeDecision = Extract<GuiShieldRequest, { action: "decide-change" }>["decision"];

function ChangeDialog({ change, busy, error, onClose, onDecide }: { change: GuiLocalChange; busy: boolean; error: ResourceState["error"]; onClose: () => void; onDecide: (decision: ChangeDecision) => void }) {
  const returnFocus = useDialogReturnFocus(focusPageHeading);
  const conflict = change.state === "conflict";
  const shadowed = change.state === "shadowed";
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] gap-5 sm:max-w-[620px]" {...returnFocus}>
        <DialogHeader>
          <DialogTitle>Your change to {itemLabel(change.item)}</DialogTitle>
          <DialogDescription>{shadowed
            ? "Removing the local copy would reactivate this older edit. Review the differences and discard the edit only if you no longer need it."
            : conflict && !change.published
            ? "The Source no longer publishes this. This machine keeps its own version until you choose. Your choice applies at the next sync."
            : conflict
            ? "The Source changed the same text. This machine uses its own version until you choose. Your choice applies at the next sync."
            : "Updates from the Source still arrive and keep this change. If you undo it here, that applies at the next sync."}</DialogDescription>
        </DialogHeader>
        {error && <ErrorNotice error={error} />}
        <pre tabIndex={0} aria-label="Published lines (-) and this machine's lines (+)" className="max-h-80 overflow-auto rounded-lg border p-3 font-mono text-xs">{change.difference || "No difference from the published version."}</pre>
        <DialogFooter>
          {change.item !== "instructions" && !shadowed && <Button variant="ghost" className={DIALOG_HIT} disabled={busy} onClick={() => onDecide("detach")}>Keep mine, stop updates</Button>}
          <Button variant="outline" className={DIALOG_HIT} disabled={busy} onClick={() => onDecide("drop")}>{shadowed ? "Discard unused change" : change.published ? "Use published version" : "Remove it here"}</Button>
          {conflict && change.published && <Button variant="primary" className={DIALOG_HIT} disabled={busy} onClick={() => onDecide("keep")}>{busy ? "Saving…" : "Keep mine"}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HeldDialog({ item, busy, error, onClose, onDrop }: { item: GuiHeldItem; busy: boolean; error: ResourceState["error"]; onClose: () => void; onDrop: () => void }) {
  const returnFocus = useDialogReturnFocus(focusPageHeading);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] gap-5 sm:max-w-[520px]" {...returnFocus}>
        <DialogHeader>
          <DialogTitle>Sync left {blockedLabel(item.path)} alone</DialogTitle>
          <DialogDescription>{item.reason}</DialogDescription>
        </DialogHeader>
        {error && <ErrorNotice error={error} />}
        <Mono className="text-sm [overflow-wrap:anywhere]">{item.path}</Mono>
        <p className="text-sm text-muted-foreground">{item.droppable
          ? "If you use the synced version, your version moves to ~/.canonfig/.backups/held and the next sync writes its own."
          : "Settle it at this path, then sync again."}</p>
        <DialogFooter>
          <Button variant="ghost" className={DIALOG_HIT} disabled={busy} onClick={onClose}>{item.droppable ? "Leave it" : "Close"}</Button>
          {item.droppable && <Button variant="outline" className={DIALOG_HIT} disabled={busy} onClick={onDrop}>{busy ? "Saving…" : "Use synced version"}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PrivateSkills({ copies }: { copies: GuiShield["duplicates"] }) {
  const { shield } = useWorkspace();
  const [selected, setSelected] = useState<string[]>([]);
  const [review, setReview] = useState(false);
  const returnFocus = useDialogReturnFocus(focusPageHeading);
  const busy = shield.action.loading;
  const eligible = copies.flatMap(copy => copy.digest ? [{ ...copy, digest: copy.digest }] : []);
  const chosen = eligible.filter(copy => selected.includes(copy.digest));
  const archive = async () => {
    const [first, ...rest] = chosen.map(({ name, digest }) => ({ name, digest }));
    if (first && await shield.run({ action: "archive", selected: [first, ...rest] })) setReview(false);
  };
  return (
    <section aria-label="Private Codex skills" className="grid gap-2">
      <h2 className="text-sm font-semibold">Private Codex skills</h2>
      <p className="text-sm text-muted-foreground">Sync leaves these private copies alone. Only skills with verified shared replacements can be archived.</p>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <Checkbox checked={chosen.length > 0 && (chosen.length === eligible.length || "indeterminate")} disabled={!eligible.length || busy}
            onCheckedChange={checked => setSelected(checked ? eligible.map(copy => copy.digest) : [])} />
          Select all verified copies
        </label>
        <Button size="sm" variant="outline" disabled={!chosen.length || busy} onClick={() => setReview(true)}>Review archive ({chosen.length})</Button>
      </div>
      <ul className="divide-y divide-border/70">
        {copies.map(({ name, privatePath, sharedPath, digest, replacement, differs }) => (
          <li key={privatePath}>
            <label className="flex min-h-11 items-center gap-3 py-2 text-sm">
              <Checkbox checked={!!digest && selected.includes(digest)} disabled={!digest || busy} aria-label={`Select ${name}`}
                onCheckedChange={checked => digest && setSelected(items => checked ? [...items, digest] : items.filter(item => item !== digest))} />
              <span className="grid gap-0.5 [overflow-wrap:anywhere]">
                <span><strong>{name}</strong> · Shared copy {replacement}{differs === null ? "" : differs ? ", different" : ", identical"}</span>
                <Mono className="text-muted-foreground">{privatePath}</Mono>
                <Mono className="text-muted-foreground">{sharedPath}</Mono>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {review && <Dialog open onOpenChange={open => !open && !busy && setReview(false)}>
        <DialogContent className="grid-cols-[minmax(0,1fr)] gap-5 sm:max-w-[620px]" {...returnFocus}>
          <DialogHeader>
            <DialogTitle>Archive {chosen.length} private {chosen.length === 1 ? "copy" : "copies"}?</DialogTitle>
            <DialogDescription>These folders will move into the backups folder. To undo, move them back to the paths below. The shared copies stay in place.</DialogDescription>
          </DialogHeader>
          <ul className="grid max-h-[45vh] gap-2 overflow-auto text-sm">
            {chosen.map(copy => <li key={copy.privatePath}><Mono className="[overflow-wrap:anywhere]">{copy.privatePath}</Mono></li>)}
          </ul>
          {shield.action.error && <ErrorNotice error={shield.action.error} />}
          <DialogFooter>
            <Button variant="ghost" className={DIALOG_HIT} disabled={busy} onClick={() => setReview(false)}>Cancel</Button>
            <Button variant="outline" className={DIALOG_HIT} disabled={busy} onClick={() => void archive()}>Archive selected</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
    </section>
  );
}

export function ShieldView() {
  const ws = useWorkspace();
  const reduced = usePrefersReducedMotion();
  const [filter, setFilter] = useState<"all" | "review">("all");
  const [reviewing, setReviewing] = useState<GuiShieldPlugin | null>(null);
  const [deciding, setDeciding] = useState<GuiLocalChange | null>(null);
  const [held, setHeld] = useState<GuiHeldItem | null>(null);
  const shield = ws.shield.data;
  const busy = ws.shield.action.loading;
  if (shield === null) return <PageHeader crumbs={["Shield"]} />;
  const { status } = shield;
  const pending = shield.plugins.filter((plugin) => !plugin.reviewed);
  const conflicts = shield.changes.filter((change) => change.state === "conflict");
  const waiting = pending.length + conflicts.length + shield.held.length + shield.duplicates.length;
  const rows: Row[] = filter === "all" ? logRows(shield) : [
    ...shield.held.map((item) => ({ key: `held:${item.path}`, what: blockedLabel(item.path), who: "left alone by sync", where: item.path, held: item })),
    ...conflicts.map((change) => ({ key: `change:${change.item}`, what: itemLabel(change.item), who: "changed here and on the Source", change })),
    ...pending.map((plugin) => ({ key: `plugin:${plugin.id}`, what: `plugin ${plugin.id}`, who: plugin.harnesses.map(harnessName).join(", "), pluginId: plugin.id })),
  ];
  // Group in one pass; a Map keeps days in first-seen order, which is newest first.
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const day = row.at === undefined ? "" : dayLabel(row.at);
    const group = groups.get(day);
    if (group) group.push(row);
    else groups.set(day, [row]);
  }
  const listed = ws.harnesses.filter((harness) => harness.listed && !harness.excluded);
  const hooked = (id: HarnessId) => shield.hookHarnesses.includes(id);
  /** ok: hooked and its applied output carries Shield. warn: hooked, waiting for a sync. off: Shield off, or no hook support. */
  const protection = (id: HarnessId) => !status.enabled || !hooked(id) ? "off" : status.projected.includes(id) ? "ok" : "warn";
  const approved = shield.plugins.filter((plugin) => plugin.reviewed);
  const covered = listed.filter((harness) => protection(harness.id) === "ok").length;
  const syncPending = status.enabled ? listed.some((harness) => protection(harness.id) === "warn") : status.projected.length > 0;
  const decide = async (plugin: GuiShieldPlugin, approve: boolean) => {
    const done = await ws.shield.run(approve ? { action: "review", id: plugin.id, digest: plugin.digest } : { action: "exclude", id: plugin.id });
    if (done) setReviewing(null);
  };
  const decideChange = async (change: GuiLocalChange, decision: ChangeDecision) => {
    if (await ws.shield.run({ action: "decide-change", decision, item: change.item, digest: change.digest })) setDeciding(null);
  };

  const dropHeld = async (item: GuiHeldItem) => {
    if (await ws.shield.run({ action: "drop-held", path: item.path, digest: item.digest })) setHeld(null);
  };

  return (
    <>
      <PageHeader crumbs={["Shield"]} />
      <Body>
        <div className="grid gap-8 px-[18px] py-5 @4xl:grid-cols-[minmax(0,1fr)_280px]">
          <div className="grid min-w-0 content-start gap-5">
            <div className="grid gap-3" data-tour="shield-switch">
              <label className="flex cursor-pointer items-center justify-between gap-4">
                <span className="grid gap-0.5">
                  <span className="text-base font-medium">Shield</span>
                  <span className="text-sm text-muted-foreground">{status.enabled ? <>What agents install or edit is saved in <Mono className="text-foreground">{status.destination}</Mono> at the next sync.</> : "Off. What agents install or edit stays in one harness."}</span>
                </span>
                <Switch checked={status.enabled} disabled={busy} aria-label="Shield" onCheckedChange={(on) => void ws.shield.run(on ? { action: "enable", hard: false } : { action: "disable" })} />
              </label>
              <Fold show={syncPending} reduced={reduced}>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-warn/10 px-3 py-2 text-sm">
                  {ws.role === "follower"
                    ? <><span>Takes effect after the next sync and a harness restart.</span><Button size="xs" variant="outline" onClick={() => ws.setView("sync")}>Open Sync</Button></>
                    : <span><CliText>{"Takes effect after `canonfig sync --apply` and a harness restart."}</CliText></span>}
                </div>
              </Fold>
              <Fold show={ws.shield.action.error !== null} reduced={reduced}>
                <p role="alert" className="flex items-start gap-2 rounded-lg bg-bad/10 px-3 py-2 text-sm"><StatusMark kind="bad" className="mt-0.5" /><CliText>{ws.shield.action.error?.message ?? ""}</CliText></p>
              </Fold>
            </div>

            <LayoutGroup id="shield-filter">
              <div role="radiogroup" aria-label="Show" className="flex w-fit gap-1 rounded-lg bg-raised/50 p-0.5">
                {([["all", "All"], ["review", `Needs review${waiting > 0 ? ` · ${waiting}` : ""}`]] as const).map(([key, label]) => (
                  <button key={key} type="button" role="radio" aria-checked={filter === key} onClick={() => setFilter(key)}
                    className={cn("relative h-7 rounded-md px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", filter === key ? "text-foreground" : "text-muted-foreground hover:text-foreground")}>
                    {filter === key && <motion.span layoutId="shield-filter-pill" transition={reduced ? { duration: 0 } : ENTER} className="absolute inset-0 rounded-md bg-raised" />}
                    <span className="relative">{label}</span>
                  </button>
                ))}
              </div>
            </LayoutGroup>

            {ws.shield.archiveDirectory && <p role="status" className="text-sm [overflow-wrap:anywhere]">Archived private copies in <Mono>{ws.shield.archiveDirectory}</Mono>.</p>}
            {shield.duplicates.length > 0 && <PrivateSkills key={JSON.stringify(shield.duplicates)} copies={shield.duplicates} />}
            {rows.length === 0 && !shield.duplicates.length && <p className="py-8 text-center text-sm text-muted-foreground">{filter === "all" ? "Nothing caught in the last 30 days." : "Nothing to review."}</p>}
            <div className="grid gap-4" data-tour="shield-log">
              <AnimatePresence initial={false} mode="popLayout">
                {[...groups].map(([day, dayRows]) => (
                  <motion.section key={`${filter}-${day}`} layout={reduced ? false : "position"} exit={{ opacity: 0, transition: EXIT }} aria-label={day || "Needs review"}>
                    {filter === "all" && <h3 className="pb-1 text-sm text-faint">{day}</h3>}
                    <ul className="grid divide-y divide-border/70">
                      <AnimatePresence initial={false} mode="popLayout">
                        {dayRows.map((row, index) => (
                          <LogRow key={`${filter}-${row.key}`} row={row} index={index} reduced={reduced} shield={shield} onReview={setReviewing} onChange={setDeciding} onHeld={setHeld} />
                        ))}
                      </AnimatePresence>
                    </ul>
                  </motion.section>
                ))}
              </AnimatePresence>
            </div>
          </div>

          <aside className="grid content-start gap-6">
            {shield.changes.length > 0 && (
              <section aria-labelledby="shield-changes" className="grid gap-5">
                <h2 id="shield-changes" className="text-sm font-semibold">Changed on this machine</h2>
                {shield.changes.map((change) => (
                  <div key={change.item} className="flex items-center justify-between gap-2 text-sm">
                    <span className="flex min-w-0 items-center gap-2">
                      {change.state === "conflict" && <StatusMark kind="warn" />}
                      <span className="[overflow-wrap:anywhere]">{itemLabel(change.item)}{change.state === "conflict" && <span className="block text-muted-foreground">Needs review</span>}</span>
                    </span>
                    <Button size="xs" variant="outline" className={ROW_HIT} aria-label={`View your change to ${itemLabel(change.item)}`} onClick={() => setDeciding(change)}>View</Button>
                  </div>
                ))}
              </section>
            )}
            {(approved.length > 0 || status.excludedPlugins.length > 0) && (
              <section aria-label="Plugin settings" className="grid gap-2">
                <h2 className="text-sm font-semibold">Plugin settings</h2>
                {[...approved.map(({ id }) => id), ...status.excludedPlugins].map((id) => {
                  const excluded = status.excludedPlugins.includes(id);
                  const label = excluded ? "Include" : "Exclude";
                  return <div key={id} className="flex items-center justify-between gap-2 text-sm">
                    <Mono className="[overflow-wrap:anywhere]">{id}</Mono>
                    <Button size="xs" variant="outline" aria-label={`${label} ${id}`} disabled={busy || !status.enabled}
                      onClick={() => void ws.shield.run({ action: excluded ? "include" : "exclude", id })}>{label}</Button>
                  </div>;
                })}
              </section>
            )}
            <section aria-labelledby="shield-harnesses" className="grid gap-2" data-tour="shield-harnesses">
              <div className="flex items-baseline justify-between"><h2 id="shield-harnesses" className="text-sm font-semibold">Harnesses</h2><span className="text-sm text-muted-foreground tabular-nums">{covered} of {listed.length}</span></div>
              <ul className="grid">
                {listed.map((harness) => {
                  const kind = protection(harness.id);
                  const note = kind === "warn" ? "Protected after the next sync." : status.enabled && kind === "off" ? "No hook support. Sync catches new plugins." : null;
                  return (
                    <li key={harness.id} className="grid py-1.5">
                      <span className="flex items-center gap-2 text-base">
                        <AnimatePresence mode="wait" initial={false}>
                          <motion.span key={kind} initial={{ opacity: 0 }} animate={{ opacity: 1, transition: ENTER }} exit={{ opacity: 0, transition: EXIT }} className="flex"><StatusMark kind={kind} /></motion.span>
                        </AnimatePresence>
                        {harness.name}
                      </span>
                      <Fold show={note !== null} reduced={reduced}><p className="pt-0.5 pl-[22px] text-sm text-muted-foreground">{note}</p></Fold>
                    </li>
                  );
                })}
              </ul>
            </section>
            <label className="flex cursor-pointer items-center justify-between gap-4 border-t border-border pt-4">
              <span className="grid gap-0.5">
                <span className="text-base font-medium">Hard mode <span className="text-sm font-normal text-faint">Linux</span></span>
                <span className="text-sm text-muted-foreground">Read-only harness folders for <Mono className="text-foreground">canonfig shield run</Mono>.</span>
              </span>
              <Switch checked={status.hard} disabled={!status.enabled || busy} aria-label="Hard mode" onCheckedChange={(hard) => void ws.shield.run({ action: "enable", hard })} />
            </label>
          </aside>
        </div>
        {deciding && <ChangeDialog change={deciding} busy={busy} error={ws.shield.action.error} onClose={() => setDeciding(null)} onDecide={(decision) => void decideChange(deciding, decision)} />}
        {held && <HeldDialog item={held} busy={busy} error={ws.shield.action.error} onClose={() => setHeld(null)} onDrop={() => void dropHeld(held)} />}
        {reviewing && <ReviewDialog plugin={reviewing} busy={busy} error={ws.shield.action.error} onClose={() => setReviewing(null)} onDecide={(approve) => void decide(reviewing, approve)} />}
      </Body>
    </>
  );
}
