import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Schema } from "effect";
import { toast } from "sonner";
import { record, text } from "@/workspace/live/follower";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { Check, Circle, FileArrowUp, Warning } from "@/components/icons";
import { SectionLabel, settingsGroup } from "@/workspace/kit";
import { HARNESS_NAMES, type HarnessId } from "@/shared/metadata";
import { CliText, Mono } from "@/shared/shared";
import { ErrorNotice } from "@/live/session";
import type { GuiRequestError, GuiSession, WorkspaceBackend } from "@/gui-client";
import { LiveResourcesContext, requestError, useLiveActions, useLiveResource } from "@/workspace/live/resource";
import { GuiInvitationInspection, GuiSetupPlan, GuiSetupStatus } from "../../../src/gui/contract/enrollment";
import { GuiHarnessReport } from "../../../src/gui/contract/synchronization";
import { TARGET_IDS } from "../../../src/projection/model";
import { Onboarding, type OnboardingData } from "./onboarding";
import { Facts, HeaderAction } from "./kit";
import type { ResourceState } from "@/workspace/workspace-types";
import { TransitionError, useStateMachine } from "@/lib/state-machine";
import { hasJoined, setupEvidence, transitionFollower, transitionSource, type FollowerEnrollmentState, type FollowerEvent, type PreferenceDraft, type SourceEvent, type SourceSetupState } from "./enrollment-state";
import { ArchiveImportButton } from "@/workspace/archive-transfer";

export interface EnrollmentController {
  state: ResourceState;
  sourceState: SourceSetupState;
  followerState: FollowerEnrollmentState;
  invitationLabel: string | null;
  preferenceDraft: PreferenceDraft | null;
  editPreferences: (draft: PreferenceDraft) => void;
  session: GuiSession;
  plan: GuiSetupPlan | null;
  status: GuiSetupStatus | null;
  data: OnboardingData;
  applied: boolean;
  inspection: GuiInvitationInspection | null;
  envelope: string;
  joined: boolean;
  harnessReport: GuiHarnessReport | null;
  preferencesSaved: boolean;
  planSetup: (harnesses: HarnessId[] | undefined, imports: string[] | undefined, next: () => void) => Promise<void>;
  applySetup: () => Promise<void>;
  reloadStatus: () => void;
  inspectInvitation: (contents: string, next: (inspection: GuiInvitationInspection) => void, label?: string) => Promise<void>;
  clearInvitation: () => void;
  join: (input: { name: string; replace: boolean; tunnel: boolean; sshHost: string; sshUser: string; sshPort: number; hostKey: string; timeoutMilliseconds: number }) => Promise<void>;
  loadHarnesses: () => Promise<void>;
  savePreferences: (excluded: HarnessId[], schedule: boolean) => Promise<void>;
}

const ITEM_LABELS: Record<GuiSetupPlan["items"][number]["kind"], string> = {
  "source-init": "Create the Source identity", "ensure-directory": "Create folder", "tool-verify": "Check tool",
  "recipe-install": "Install tool", "toolchain-verify": "Check required tools", "folder-scaffold": "Create the shared setup folder", "harness-import": "Import selected AI tool settings",
};

const RECORD_LABELS: Record<string, string> = { ...ITEM_LABELS, "canonfig-folder": ITEM_LABELS["folder-scaffold"], "ensure-directories": ITEM_LABELS["ensure-directory"] };
const FIELD_LABELS: Record<string, string> = {
  id: "Identifier", dir: "Folder", fromEnv: "Environment variable", detected: "Installed AI coding tools", target: "Destination", secrets: "Required environment variables",
};

export function useEnrollmentController(backend: WorkspaceBackend, session: GuiSession, statusState?: readonly [
  GuiSetupStatus | null, (status: GuiSetupStatus | null) => void,
]): EnrollmentController {
  const actions = useLiveActions(backend, () => {});
  const resources = useContext(LiveResourcesContext);
  const source = useStateMachine<SourceSetupState, SourceEvent>({ kind: "empty" }, transitionSource);
  const { send: sendSource, current: sourceCurrent } = source;
  const follower = useStateMachine<FollowerEnrollmentState, FollowerEvent>({ kind: "empty" }, transitionFollower);
  useEffect(() => {
    const status = statusState?.[0];
    if (status && sourceCurrent.current.kind === "empty") {
      sendSource({ kind: "observe" });
      sendSource({ kind: "observed", status });
    }
  }, [statusState, sendSource, sourceCurrent]);
  const [importReview, setImportReview] = useState<GuiSetupPlan | null>(null);
  const [selectedHarnesses, setSelectedHarnesses] = useState<HarnessId[]>([]);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const assertIdle = () => {
    if (active.current) throw new TransitionError("Enrollment", "busy", "start another command");
  };
  const run = async (action: (signal: AbortSignal) => Promise<void>, failed: (error: GuiRequestError) => void) => {
    const controller = new AbortController();
    active.current = controller;
    try { await action(controller.signal); }
    catch (cause) { if (!controller.signal.aborted) failed(requestError(cause)); }
    finally { active.current = null; }
  };
  const observe = async (signal: AbortSignal) => {
    const status = await backend.request("/api/setup", GuiSetupStatus, signal);
    sendSource({ kind: "observed", status });
    statusState?.[1](status);
  };
  const evidence = setupEvidence(source.state);
  const plan = evidence.plan;
  const status = evidence.status ?? statusState?.[0] ?? null;
  const fs = follower.state;
  const inspection = "inspection" in fs ? fs.inspection : null;
  const envelope = "envelope" in fs && fs.kind !== "inspecting" ? fs.envelope : "";
  const harnessReport = "report" in fs ? fs.report : null;
  const sourceBusy = ["planning", "applying", "observing"].includes(source.state.kind);
  const followerBusy = ["inspecting", "joining", "joined-loading", "saving-preferences"].includes(fs.kind);
  const error = "error" in fs ? fs.error : "error" in source.state ? source.state.error : null;
  const detected = importReview?.items.find((item) => item.kind === "folder-scaffold")?.detail.detected;
  return {
    state: { loading: sourceBusy || followerBusy, error }, sourceState: source.state, followerState: fs,
    session, plan, status,
    applied: source.state.kind === "complete", inspection, envelope, joined: hasJoined(fs), harnessReport,
    invitationLabel: "label" in fs && fs.kind !== "inspecting" ? fs.label : null,
    preferenceDraft: "draft" in fs ? fs.draft : null,
    editPreferences: (draft) => { follower.send({ kind: "edit-preferences", draft }); },
    preferencesSaved: fs.kind === "joined" && fs.saved,
    data: {
      hostname: session.machineName, endpoint: inspection?.endpoint ?? "", profileName: session.machineName,
      harnesses: TARGET_IDS.map((id) => ({ id, name: HARNESS_NAMES[id], installed: Array.isArray(detected) && detected.includes(id), listed: selectedHarnesses.includes(id), excluded: false })),
      offers: importReview?.imports?.offered ?? [],
      skipped: importReview?.imports?.skipped ?? [],
      collisions: importReview?.imports?.collisions ?? [],
      present: importReview?.imports?.present ?? [],
      followerInstalled: [],
    },
    planSetup(harnesses, imports, next) {
      assertIdle(); sendSource({ kind: "plan" });
      return run(async (signal) => {
        const body = {
          role: "source",
          scope: "full",
          files: [],
          imports: imports === undefined ? { kind: "offer" } : imports.length ? { kind: "some", requested: imports } : { kind: "none" },
          ...(harnesses === undefined ? {} : { harnesses }),
        };
        const planned = await backend.request("/api/setup/plan", GuiSetupPlan, signal, { method: "POST", body });
        if (harnesses === undefined) {
          const choices = planned.items.find((item) => item.kind === "folder-scaffold")?.detail.harnesses;
          setSelectedHarnesses(TARGET_IDS.filter((id) => Array.isArray(choices) && choices.includes(id)));
        }
        if (imports === undefined || importReview === null) setImportReview(planned);
        sendSource({ kind: "planned", plan: planned }); next();
      }, (error) => sendSource({ kind: "failed", error }));
    },
    applySetup() {
      assertIdle(); sendSource({ kind: "apply" });
      let committed = false;
      return run(async (signal) => {
        const digest = plan?.planDigest ?? status?.planDigest;
        if (!digest) throw new Error("Create a setup plan before applying it.");
        try {
          await actions.operation("/api/setup/apply", { planDigest: digest }, signal);
          committed = true; await observe(signal);
        } finally {
          resources?.cache.invalidate(["/api/status", "/api/profile/items", "/api/harnesses", "/api/skills", "/api/local/items"]);
        }
      }, (error) => sendSource({ kind: "failed", error, ...(committed ? { committed: "apply" } : {}) }));
    },
    reloadStatus() {
      assertIdle(); sendSource({ kind: "observe" });
      void run(observe, (error) => sendSource({ kind: "failed", error }));
    },
    inspectInvitation(contents, next, label = "(pasted)") {
      assertIdle(); follower.send({ kind: "inspect", envelope: contents, label });
      return run(async (signal) => {
        const checked = await backend.request("/api/enrollment/inspect", GuiInvitationInspection, signal, { method: "POST", body: { envelope: contents } });
        follower.send({ kind: "inspected", inspection: checked }); next(checked);
      }, (error) => follower.send({ kind: "failed", error }));
    },
    clearInvitation() { assertIdle(); follower.send({ kind: "clear" }); },
    join(input) {
      assertIdle();
      const joining = follower.send({ kind: "join" });
      if (joining.kind !== "joining") throw new TransitionError("Enrollment", joining.kind, "join");
      return run(async (signal) => {
        if (input.tunnel) await actions.operation("/api/enrollment/tunnel", { envelope: joining.envelope, sshHost: input.sshHost, sshUser: input.sshUser, sshPort: input.sshPort, sshHostKeyPath: input.hostKey, timeoutMilliseconds: input.timeoutMilliseconds, trustConfirmed: true }, signal);
        const enrolled = await actions.operation("/api/enrollment", { envelope: joining.envelope, followerName: input.name, replace: input.replace }, signal);
        const previousIdentity = record(record(enrolled.state === "succeeded" ? enrolled.result : null).previousIdentity);
        if (previousIdentity.revoked === false) toast.warning("The old identity is still active on its Source", { description: text(previousIdentity.detail), duration: Infinity });
        follower.send({ kind: "joined" });
        follower.send({ kind: "report", report: await backend.request("/api/harnesses", GuiHarnessReport, signal) });
      }, (error) => follower.send({ kind: "failed", error }));
    },
    loadHarnesses() {
      assertIdle(); follower.send({ kind: "load-preferences" });
      return run(async (signal) => {
        follower.send({ kind: "report", report: await backend.request("/api/harnesses", GuiHarnessReport, signal) });
      }, (error) => follower.send({ kind: "failed", error }));
    },
    savePreferences(excluded, schedule) {
      assertIdle();
      follower.send({ kind: "edit-preferences", draft: { excluded, schedule } });
      const saving = follower.send({ kind: "save-preferences" });
      if (saving.kind !== "saving-preferences") throw new TransitionError("Enrollment preferences", saving.kind, "save");
      return run(async (signal) => {
        const actual = await backend.request("/api/harnesses", GuiHarnessReport, signal);
        for (const harness of TARGET_IDS) {
          if (excluded.includes(harness) === actual.excluded.includes(harness)) continue;
          const report = await backend.request("/api/harnesses", GuiHarnessReport, signal, { method: "PUT", body: { harness, action: excluded.includes(harness) ? "exclude" : "include" } });
          follower.send({ kind: "preference-applied", harness, report });
        }
        if (schedule) await backend.request("/api/schedule", Schema.Json, signal, { method: "PUT", body: { profileDefault: true } });
        follower.send({ kind: "preferences-saved" });
      }, (error) => follower.send({ kind: "failed", error }));
    },
  };
}

/** The same wizard renders both providers. Only this controller knows the browser API. */
export function EnrollmentOnboarding({ backend, session, onCancel, embedded }: { backend: WorkspaceBackend; session: GuiSession; onCancel?: () => void; embedded?: boolean }) {
  const controller = useEnrollmentController(backend, session);
  return <Onboarding data={controller.data} live={controller} onCancel={onCancel} embedded={embedded} archiveImport={session.role === "unconfigured" ? <ArchiveImportButton backend={backend} trigger={(open) => <HeaderAction icon={FileArrowUp} label="Import archive" onClick={open} />} /> : undefined} onDone={(setup) => { window.location.href = `/${setup.role}/overview`; }} />;
}

function setupRecordEvidence(record: GuiSetupStatus["items"][number]): string | undefined {
  switch (record.status) {
    case "pending": return undefined;
    case "completed":
    case "failed":
    case "skipped": return record.evidence;
    default: {
      const unhandled: never = record;
      return unhandled;
    }
  }
}

/** Selected import entries of a plan; offers include unselected items, so only executable import items count. */
function selectedImports(plan: GuiSetupPlan): unknown[] {
  return plan.items.filter((item) => item.kind === "harness-import").flatMap((item) => Array.isArray(item.detail.items) ? item.detail.items : []);
}

function SetupChangeSummary({ plan }: { plan: GuiSetupPlan | null }) {
  if (!plan) return <p className="text-muted-foreground">The saved status does not include the planned changes. Open Settings, Setup to review the recorded steps.</p>;
  const createsIdentity = plan.items.some((item) => item.kind === "source-init");
  const createsFolder = plan.items.some((item) => item.kind === "folder-scaffold" || item.kind === "ensure-directory");
  const installations = plan.items.filter((item) => item.kind === "recipe-install");
  const imports = selectedImports(plan);
  const requiredVariables = new Set<string>();
  for (const item of imports) {
    if (item === null || typeof item !== "object") continue;
    if ("secrets" in item && Array.isArray(item.secrets)) {
      const secrets: readonly unknown[] = item.secrets;
      for (const secret of secrets) {
        if (secret !== null && typeof secret === "object" && "fromEnv" in secret && typeof secret.fromEnv === "string") requiredVariables.add(secret.fromEnv);
      }
    }
  }
  return <div className="space-y-3">
    <ul aria-label="Setup changes" className="list-disc space-y-1 ps-4">
      {createsFolder && <li>Create the Canonfig folder</li>}
      {createsIdentity && !createsFolder && <li>Create this Source's identity keys</li>}
      <li>{imports.length === 0 ? "No items selected for import" : `Import ${imports.length.toLocaleString()} ${imports.length === 1 ? "item" : "items"}`}</li>
      {installations.map((item) => <li key={item.id}>
        Install <Mono>{typeof item.detail.resource === "string" ? item.detail.resource : item.scope.replace(/^resource:tool:/, "")}</Mono>
        {typeof item.detail.version === "string" && <> ({item.detail.version})</>}
        {typeof item.detail.installerMethod === "string" && <> using {item.detail.installerMethod}</>}.
      </li>)}
    </ul>
    {plan.inventory.credentialStorage.kind === "local-file" && createsIdentity && <p className="text-sm">Source keys will be stored in private outside-folder credential files on this machine.</p>}
    {plan.inventory.credentialStorage.recovery && <p className="text-sm">{plan.inventory.credentialStorage.recovery}</p>}
    {requiredVariables.size > 0 && <p className="text-sm">Selected imports need environment variables: <Mono className="break-all">{[...requiredVariables].join(", ")}</Mono>. Set them on each machine that uses these imports.</p>}
  </div>;
}

export function SetupEvidence({ controller: c }: { controller: EnrollmentController }) {
  const records: GuiSetupStatus["items"] = c.status?.items ?? c.plan?.results ?? [];
  return <div className="space-y-4">
    <SetupChangeSummary plan={c.plan} />
    <p className="text-muted-foreground">
      Making {c.session.machineName} the Source applies these changes on this machine now.
    </p>
    {records.filter((record) => record.status === "failed" || record.status === "skipped").map((record) => {
      const evidence = setupRecordEvidence(record);
      return <div key={record.id} className="space-y-1 text-sm">
        <p>{RECORD_LABELS[record.id.split(":")[0]] ?? record.id}: {record.status}.</p>
        {evidence && <p><CliText>{evidence}</CliText></p>}
      </div>;
    })}
    {c.state.loading && <p role="status">Running setup…</p>}
  </div>;
}

/** Plan values stay structured and labelled; no serialized API dump is shown. */
function SetupFields({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span>Not set</span>;
  if (Array.isArray(value)) return <ul className="space-y-1">{value.map((item, index) => <li key={index}><SetupFields value={item} /></li>)}</ul>;
  if (typeof value === "object") return <dl className="space-y-2">{Object.entries(value).filter(([, item]) => !Array.isArray(item) || item.length > 0).map(([key, item]) => <div key={key} className="grid gap-1 text-sm">
    <dt className="text-muted-foreground">{FIELD_LABELS[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase())}</dt>
    <dd className="break-all"><SetupFields value={item} /></dd>
  </div>)}</dl>;
  return <span>{typeof value === "boolean" ? value ? "Yes" : "No" : String(value)}</span>;
}

const STEP_MARK: Record<GuiSetupStatus["items"][number]["status"], ReactNode> = {
  completed: <Check className="size-3.5 text-ok" aria-label="Done" />,
  skipped: <Check className="size-3.5 text-faint" aria-label="Skipped" />,
  failed: <Warning className="size-3.5 text-bad" aria-label="Failed" />,
  pending: <Circle className="size-3 text-faint" aria-label="Pending" />,
};

/**
 * Settings, Setup on a real machine: the planned and applied steps as one list, like the rest of Settings.
 */
export function SetupJournal({ backend, session, frame }: { backend: WorkspaceBackend; session: GuiSession; frame: (actions: ReactNode, content: ReactNode) => ReactNode }) {
  const resources = useContext(LiveResourcesContext);
  if (!resources) throw new Error("Setup settings require a live workspace.");
  const status = useLiveResource(backend, "/api/setup", GuiSetupStatus, true);
  const c = useEnrollmentController(backend, session, [
    status.data, (value) => resources.cache.set("/api/setup", value),
  ]);
  const error = status.error ?? c.state.error;
  const busy = status.loading || c.state.loading;
  const current = c.status;
  const complete = current?.phase === "applied";
  const canApply = current?.planDigest !== undefined && (current.phase === "planned" || current.phase === "failed");
  const records = current?.items ?? [];
  const actions = <>
    <Button size="sm" variant="outline" disabled={busy} onClick={c.reloadStatus}>Reload</Button>
    {canApply && <Button size="sm" variant="primary" disabled={c.state.loading} onClick={() => void c.applySetup()}>Apply setup</Button>}
  </>;
  return frame(actions,
    <div className="space-y-4" aria-busy={busy}>
      {error && <ErrorNotice error={error} />}
      {current?.planDigest ? <>
        <SectionLabel action={<span className="text-xs text-faint">{complete ? "Done" : current.phase === "failed" ? "Needs retry" : "Planned, not applied"}</span>}>Steps</SectionLabel>
        <ol aria-label="Setup steps" className={cn("mt-1", settingsGroup)}>
          {records.map((record) => {
            const [kind, target] = record.id.split(/:(.*)/s);
            const label = (kind === "tool-verify" || kind === "recipe-install") && target ? `${kind === "tool-verify" ? "Check" : "Install"} ${target}` : RECORD_LABELS[kind] ?? record.id;
            const evidence = setupRecordEvidence(record)?.replace(`${record.id} ${record.status}: `, "");
            const problem = record.status === "failed";
            return <li key={record.id} className="grid min-h-10 grid-cols-[16px_minmax(0,1fr)] items-center gap-x-3 px-4 py-2 text-base">
              <span className="flex justify-center">{STEP_MARK[record.status]}</span>
              <span>{label}</span>
              {problem && evidence && <p className="col-start-2 text-sm text-pretty text-muted-foreground"><CliText>{evidence}</CliText></p>}
            </li>;
          })}
        </ol>
        {c.state.loading && <p role="status" className="text-sm text-muted-foreground">Running setup…</p>}
        <details className="text-sm">
          <summary className="min-h-6 cursor-pointer text-muted-foreground">Technical details</summary>
          <div className="mt-3 space-y-3">
            <Facts items={[
              ["Plan identifier", <Mono key="plan-digest" className="break-all">{current.planDigest}</Mono>],
              ["Phase", current.phase],
              ...(current.role ? [["Role", current.role] as [ReactNode, ReactNode]] : []),
              ...(current.scope ? [["Scope", current.scope] as [ReactNode, ReactNode]] : []),
              ...(current.intent ? [["Intent", current.intent] as [ReactNode, ReactNode]] : []),
              ...(current.discoveryPaths.length ? [["Discovery paths", <SetupFields key="discovery-paths" value={current.discoveryPaths} />] as [ReactNode, ReactNode]] : []),
            ]} />
            <SetupFields value={{ discoveryInputs: current.discoveryInputs, items: current.items }} />
            {c.plan && <SetupFields value={{ decisions: c.plan.decisions, exclusions: c.plan.exclusions, evidence: c.plan.evidence, imports: c.plan.imports }} />}
          </div>
        </details>
      </> : !busy && <p className="text-muted-foreground">No setup plan has been saved on this machine.</p>}
    </div>,
  );
}
