import { toast } from "sonner";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Schema } from "effect";
import { HARNESS_NAMES, APPEND_LOCAL_CATEGORIES, SURFACE_CATEGORIES, type HarnessId, type SurfaceCategory } from "@/shared/metadata";
import { GuiProfileSnapshot, GuiProfileSaved, GuiProfileValidation, GuiRevisions, GuiRevisionInspection, GuiScanReview, GuiSkills, GuiTrackedSkill, GuiSkillChecks, profileEndpoints, type GuiProfileConfigWrite, type GuiSkillCheck } from "../../../../src/gui/contract/profile";
import { GuiArchiveDownload, GuiSecrets, GuiSecretSummary, GuiSecretRemoval } from "../../../../src/gui/contract/synchronization";
import { GuiOperationTicket } from "../../../../src/gui/contract/operations";
import { ToolUpdateReport } from "../../../../src/domain/recipe-versions";
import { GuiRequestError, type GuiSession, type WorkspaceBackend } from "../../gui-client";
import type { DiscoveryState, PublicationState, ProfileSlice, ProfileEdit } from "../workspace-types";
import { authoredItems, itemWrite, object, strings } from "../profile-authoring";
import { WEEK, type Schedule } from "../schedule";
import { requestError, resourceState, useLiveActions, useLiveResource } from "./resource";

function scheduleOf(value: Schema.Json | undefined): Schedule | null {
  if (typeof value !== "string") return null;
  const [cadence, time] = value.split("@");
  if (!time) return null;
  return cadence === "daily" ? { cadence: "daily", days: [], time } : { cadence: "days", days: WEEK.filter((day) => cadence?.slice(7).split(",").includes(day)), time };
}

type PublicationEvent =
  | { kind: "Invalidate" }
  | { kind: "Validate"; snapshot: string }
  | { kind: "Validated"; snapshot: string; validation: GuiProfileValidation }
  | { kind: "Publish"; snapshot: string }
  | { kind: "Published" }
  | { kind: "Failed"; stage: "validation" | "publication"; error: GuiRequestError };
function publicationTransition(state: PublicationState, event: PublicationEvent): PublicationState {
  if (event.kind === "Invalidate") return { kind: "Unvalidated" };
  if (event.kind === "Validate" && state.kind !== "Publishing") return { kind: "Validating", snapshot: event.snapshot };
  if (event.kind === "Validated" && state.kind === "Validating" && state.snapshot === event.snapshot) return { kind: event.validation.valid ? "Validated" : "Invalid", snapshot: event.snapshot, validation: event.validation };
  if (event.kind === "Publish" && state.kind === "Validated" && state.snapshot === event.snapshot) return { kind: "Publishing", snapshot: event.snapshot };
  if (event.kind === "Published" && state.kind === "Publishing") return { kind: "Published" };
  if (event.kind === "Failed") return { kind: "Failed", stage: event.stage, error: event.error };
  throw new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: `Cannot ${event.kind.toLowerCase()} this folder review while it is ${state.kind}. Validate the current folder before publishing.` });
}
type DiscoveryEvent = { kind: "Scan"; id: number } | Extract<DiscoveryState, { kind: "Results" }> | { kind: "Failed"; id: number; error: GuiRequestError };
function discoveryTransition(state: DiscoveryState, event: DiscoveryEvent): DiscoveryState {
  if (event.kind === "Scan" && state.kind !== "Scanning") return { kind: "Scanning", id: event.id };
  if (state.kind === "Scanning" && event.id === state.id) {
    if (event.kind === "Results") return event;
    if (event.kind === "Failed") return event;
  }
  throw new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: `Cannot ${event.kind.toLowerCase()} tool discovery while it is ${state.kind}.` });
}

export function useLiveProfile(backend: WorkspaceBackend, session: GuiSession, reload: () => void, refresh: () => void): Omit<ProfileSlice, "profileTab"> {
  const source = session.role === "source";
  const items = useLiveResource(backend, profileEndpoints.items, GuiProfileSnapshot, source);
  const revisions = useLiveResource(backend, profileEndpoints.revisions, GuiRevisions, source);
  const skills = useLiveResource(backend, profileEndpoints.skills, GuiSkills, source);
  const secrets = useLiveResource(backend, "/api/secrets", GuiSecrets, source);
  const operations = useLiveActions(backend, reload);
  const active = useRef<AbortController | null>(null);
  const [actionState, setActionState] = useState({ loading: false, error: null as GuiRequestError | null });
  type SkillTicket = { id: string; kind: "check" | "update" };
  const [activeSkillTicket, setActiveSkillTicket] = useState<SkillTicket | null>(null);
  const skillTicket = useRef<SkillTicket | null>(null);
  const updateSkillTicket = (next: SkillTicket | null) => { skillTicket.current = next; setActiveSkillTicket(next); };
  const [skillResult, setSkillResult] = useState<NonNullable<ProfileSlice["profileLive"]>["skillResult"]>(null);
  const [toolReport, setToolReport] = useState<ToolUpdateReport | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  async function run(action: (signal: AbortSignal) => Promise<unknown>, refresh = true, resumeSkill = false) {
    if (active.current || skillTicket.current && !resumeSkill) {
      setActionState((state) => ({ ...state, error: new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "Another profile action is running. Wait for it to finish, then retry." }) }));
      return false;
    }
    const controller = new AbortController(); active.current = controller;
    setActionState({ loading: true, error: null });
    if (refresh) publishEvent({ kind: "Invalidate" });
    try {
      await action(controller.signal);
      if (controller.signal.aborted) return false;
      setActionState({ loading: false, error: null });
      if (refresh) reload();
      return true;
    } catch (cause) {
      if (!controller.signal.aborted) setActionState({ loading: false, error: requestError(cause) });
      return false;
    } finally { active.current = null; }
  }
  const [publishOpen, setPublishOpen] = useState(false);
  const [publication, setPublication] = useState<PublicationState>({ kind: "Unvalidated" });
  const publicationRef = useRef(publication);
  const publishEvent = (event: PublicationEvent) => { const next = publicationTransition(publicationRef.current, event); publicationRef.current = next; setPublication(next); };
  const publishing = publication.kind === "Publishing";
  const observation = JSON.stringify({ items: items.data?.items.map(({ path, digest }) => [path, digest]), config: items.data?.config });
  const [observed, setObserved] = useState(observation);
  if (observed !== observation) {
    setObserved(observation);
    setPublication((prev) => publicationTransition(prev, { kind: "Invalidate" }));
  }
  useLayoutEffect(() => { publicationRef.current = publication; }, [publication]);
  const validation = "validation" in publication ? publication.validation : null;
  const [archive, setArchive] = useState<GuiArchiveDownload | null>(null);
  const [skillChecks, setSkillChecks] = useState<Record<string, GuiSkillCheck>>({});
  const [skillBusy, setSkillBusy] = useState<string | null>(null);
  const [discovery, setDiscovery] = useState<DiscoveryState>({ kind: "Idle" });
  const discoveryRef = useRef(discovery);
  const discoveryId = useRef(0);
  const discoverEvent = (event: DiscoveryEvent) => { const next = discoveryTransition(discoveryRef.current, event); discoveryRef.current = next; setDiscovery(next); };
  const scannedTools = discovery.kind === "Results" ? discovery.tools : [];
  const [revisionDetail, setRevisionDetail] = useState<NonNullable<ProfileSlice["profileLive"]>["revisionDetail"]>(null);
  const revisionRequest = useRef<AbortController | null>(null);
  useEffect(() => () => revisionRequest.current?.abort(), []);
  function inspectRevision(id: string) {
    revisionRequest.current?.abort();
    const controller = new AbortController();
    revisionRequest.current = controller;
    setRevisionDetail({ id, data: null, loading: true, error: null });
    void backend.request(profileEndpoints.revision, GuiRevisionInspection, controller.signal, {
      method: "POST", body: { revision: id },
    }).then(
      (data) => { if (!controller.signal.aborted) setRevisionDetail({ id, data, loading: false, error: null }); },
      (cause: unknown) => { if (!controller.signal.aborted) setRevisionDetail({ id, data: null, loading: false, error: requestError(cause) }); },
    );
    return () => controller.abort();
  }
  const [pending, setPending] = useState<ProfileEdit[]>([]);
  const config = items.data?.config ?? {};
  const profileConfig = object(config.profile), localConfig = object(config.local);
  const resources = useMemo(() => items.data ? authoredItems(items.data).map((entry) => entry.resource) : [], [items.data]);
  const profile = { id: typeof profileConfig.id === "string" ? profileConfig.id : "", name: typeof profileConfig.name === "string" ? profileConfig.name : "", groups: Object.keys(object(config.groups)).map((name) => ({ name, description: "" })), appendLocal: APPEND_LOCAL_CATEGORIES.filter((category) => strings(localConfig.appendLocal).includes(category)) };
  // Keep every stored history visible. Publication time orders histories; sequence only orders a profile's own revisions.
  const published = (revisions.data?.revisions ?? []).toSorted((left, right) => right.publishedAt.localeCompare(left.publishedAt) || right.sequence - left.sequence);
  const listed = (Object.keys(HARNESS_NAMES) as HarnessId[]).filter((id) => strings(config.harnesses).includes(id));
  const surfaces: Partial<Record<HarnessId, SurfaceCategory[]>> = {};
  for (const id of listed) {
    const configured = object(config.surfaces)[id];
    if (configured !== undefined) surfaces[id] = SURFACE_CATEGORIES.filter((category) => strings(configured).includes(category));
  }
  const saveConfig = (snapshot: GuiProfileSnapshot, edits: typeof GuiProfileConfigWrite.Type.edits) => run((signal) => backend.request(profileEndpoints.config, GuiProfileSaved, signal, { method: "PUT", body: { expectedDigest: snapshot.items.find((item) => item.path === "canonfig.jsonc")?.digest ?? null, edits, changes: [] } }));
  const saveItem: NonNullable<ProfileSlice["profileLive"]>["saveItem"] = (snapshot, before, next, exact, remove) => run(async (signal) => {
    await backend.request(profileEndpoints.config, GuiProfileSaved, signal, { method: "PUT", body: itemWrite(snapshot, before, next, exact, remove) });
    if (next.category === "skills") {
      setSkillChecks((checks) => Object.fromEntries(Object.entries(checks).filter(([id]) => id !== before?.id && id !== next.id)));
      setSkillResult(null);
    }
  });
  async function observeSkills(ticket: SkillTicket, signal: AbortSignal) {
    let completed = await backend.operation(ticket.id, signal);
    while (completed.state === "running") {
      const { promise, resolve } = Promise.withResolvers<void>();
      window.setTimeout(resolve, 500);
      await promise;
      signal.throwIfAborted();
      completed = await backend.operation(ticket.id, signal);
    }
    // Keep the ticket on a lost poll. Only a terminal response permits another write.
    updateSkillTicket(null);
    setSkillBusy(null);
    if (completed.state === "failed") throw new GuiRequestError(completed.failure);
    const checks = Schema.decodeUnknownSync(GuiSkillChecks)(completed.result);
    setSkillResult({ kind: ticket.kind, names: checks.map(({ name }) => name), checks });
    setSkillChecks((previous) => ({ ...previous, ...Object.fromEntries(checks.map((check) => [`skills/${check.name}`, ticket.kind === "update" ? { ...check, status: "unchanged" as const, added: [], changed: [], removed: [] } : check])) }));
  }
  function skillAction(request: { kind: "check"; names: readonly string[] } | { kind: "update"; expected: readonly GuiSkillCheck[] }) {
    const { kind } = request;
    const names = request.kind === "check" ? request.names : request.expected.map(({ name }) => name);
    const body = request.kind === "check" ? { names } : { expected: request.expected.map(({ name, path, previousCommit, nextCommit, previousDigest, nextDigest }) => ({ name, path, previousCommit, nextCommit, previousDigest, nextDigest })) };
    void run(async (signal) => {
      setSkillResult(null);
      setSkillBusy(names.length === 1 ? `${kind}:skills/${names[0]}` : `${kind}:batch`);
      try {
        const ticket = await backend.request(profileEndpoints[kind], GuiOperationTicket, signal, { method: "POST", body });
        const nextTicket: SkillTicket = { id: ticket.id, kind };
        updateSkillTicket(nextTicket);
        await observeSkills(nextTicket, signal);
      } finally { if (!skillTicket.current) setSkillBusy(null); }
    }, kind === "update");
  }
  const profileLive: NonNullable<ProfileSlice["profileLive"]> = {
    snapshot: items.data, busy: actionState.loading || activeSkillTicket !== null, error: actionState.error, validation, publication, archive, skillChecks, skillBusy, skillResult,
    skillObservationLost: activeSkillTicket !== null && !actionState.loading,
    resumeSkillObservation: () => { const ticket = skillTicket.current; if (ticket) void run((signal) => observeSkills(ticket, signal), ticket.kind === "update", true); },
    discovery, revisionDetail,
    reload: () => { publishEvent({ kind: "Invalidate" }); refresh(); }, saveItem, saveConfig,
    setSecret: (name, value) => run((signal) => backend.request("/api/secrets", GuiSecretSummary, signal, { method: "PUT", body: { name, value } })),
    removeSecret: (name) => run((signal) => backend.request("/api/secrets", GuiSecretRemoval, signal, { method: "DELETE", body: { name } })),
    validate: async () => {
      publishEvent({ kind: "Validate", snapshot: observation });
      const accepted = await run(async (signal) => {
        const displayed = items.data ?? await backend.request(profileEndpoints.items, GuiProfileSnapshot, signal);
        try {
          const validation = await backend.request(profileEndpoints.validate, GuiProfileValidation, signal, {
            method: "POST", body: { items: displayed.items.map(({ path, digest }) => ({ path, digest })) },
          });
          publishEvent({ kind: "Validated", snapshot: observation, validation });
        } catch (cause) {
          if (cause instanceof GuiRequestError && cause.failure.category === "conflict-or-drift") refresh();
          throw cause;
        }
      }, false);
      if (!accepted) publishEvent({ kind: "Failed", stage: "validation", error: new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "Folder validation did not finish. Retry validation before publishing." }) });
      return accepted;
    },
    scan: async () => {
      const id = ++discoveryId.current;
      discoverEvent({ kind: "Scan", id });
      const accepted = await run(async (signal) => {
        try {
          const scan = await backend.request(profileEndpoints.scan, GuiScanReview, signal, { method: "POST", body: {} });
          const tools = scan.tools.map((value) => {
            const tool = object(value), evidence = object(Array.isArray(tool.evidence) ? tool.evidence[0] : undefined);
            return { id: String(tool.id), executable: String(tool.executable), command: strings(evidence.invocation).join(" "), file: String(evidence.sourcePath ?? ""), where: String(tool.reviewStatus ?? "") };
          });
          discoverEvent({ kind: "Results", id, tools, reviewDigest: scan.reviewDigest, declared: scan.declared });
        } catch (cause) { discoverEvent({ kind: "Failed", id, error: requestError(cause) }); throw cause; }
      }, false);
      if (!accepted && discoveryRef.current.kind === "Scanning") discoverEvent({ kind: "Failed", id, error: new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "Another profile action is running. Retry discovery when it finishes." }) });
      return accepted;
    },
    acceptScan: () => {
      const reviewed = discoveryRef.current;
      if (reviewed.kind !== "Results") return Promise.resolve(false);
      return run((signal) => backend.request(profileEndpoints.acceptScan, Schema.Json, signal, {
        method: "POST", body: { reviewDigest: reviewed.reviewDigest, confirmAll: true },
      }));
    },
    inspectRevision,
    trackSkill: (name, source, ref, subdir) => run(async (signal) => {
      setSkillBusy(`track:skills/${name}`);
      try {
        const completed = await operations.operation(profileEndpoints.track, { name, source, ref, subdir }, signal);
        Schema.decodeUnknownSync(GuiTrackedSkill)(completed.result);
      }
      finally { setSkillBusy(null); }
    }),
    checkSkills: (names) => skillAction({ kind: "check", names }), updateSkills: (expected) => skillAction({ kind: "update", expected }),
  };
  const toolUpdates: ProfileSlice["toolUpdates"] = {
    busy: profileLive.busy, error: profileLive.error, report: toolReport,
    check: () => { void run(async (signal) => {
      setToolReport(null);
      setToolReport(await backend.request(profileEndpoints.toolUpdates, ToolUpdateReport, signal, { method: "POST", body: {} }));
    }, false); },
    raise: (digest, recipes) => run(async (signal) => {
      await backend.request(profileEndpoints.config, GuiProfileSaved, signal, { method: "PUT", body: {
        expectedDigest: digest, changes: [],
        edits: recipes.map(({ tool, index, latest }) => ({ path: ["tools", tool, "recipes", index, "version"], value: latest })),
      } });
      setToolReport(null);
    }),
  };
  return {
    profileLive, toolUpdates, profileState: resourceState([items, revisions, skills, secrets]), profileStates: { items, revisions, skills, secrets },
    profile, profileName: profile.name, profileSchedule: scheduleOf(config.scheduleDefault), proposed: [], publishOpen, setPublishOpen, resources,
    setResources: (update) => { if (!items.data) return; const next = typeof update === "function" ? update(resources) : update; const changed = next.find((entry) => resources.find((before) => before.id === entry.id) !== entry); const removed = resources.find((entry) => !next.some((after) => after.id === entry.id)); if (changed) void saveItem(items.data, resources.find((entry) => entry.id === changed.id), changed, undefined, changed.change === "removed"); else if (removed) void saveItem(items.data, removed, removed, undefined, true); },
    readResources: () => resources, readQueue: () => ({ pending: [], nextSequence: undefined }),
    revisions: published.map((entry) => ({
      id: entry.id, profileId: entry.profileId, sequence: entry.sequence, digest: entry.digest, publishedAt: entry.publishedAt,
      reviewer: entry.approval?.reviewer ?? "Not recorded",
      resourceChanges: entry.resourceChanges,
      changes: `${entry.resourceChanges.added.length} added, ${entry.resourceChanges.changed.length} changed, ${entry.resourceChanges.removed.length} removed`,
    })),
    latest: published[0]?.sequence, publicationReviewer: "", secrets: [...(secrets.data?.secrets ?? [])],
    setSecrets: (update) => { const current = [...(secrets.data?.secrets ?? [])]; const next = typeof update === "function" ? update(current) : update; const removed = current.find((entry) => !next.some((after) => after.name === entry.name)); if (removed) void profileLive.removeSecret(removed.name); },
    pending, markProfileEdit: (edit) => setPending((previous) => [...previous.filter((entry) => entry.id !== edit.id), edit]), removeProfileEdit: (edit) => setPending((previous) => previous.filter((entry) => entry.id !== edit.id)), nextSequence: undefined, publishing,
    publish: (reviewer, onDone) => { void run(async (signal) => {
      // Name the reviewed digest so the Source refuses content that changed after validation.
      const reviewDigest = publicationRef.current.kind === "Validated" ? publicationRef.current.validation.reviewDigest : null;
      publishEvent({ kind: "Publish", snapshot: observation });
      try {
        if (reviewDigest === null) throw new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "Validate the current folder before publishing." });
        const completed = await operations.operation(profileEndpoints.publications, { reviewer, reviewDigest }, signal);
        const result = object(completed.result);
        if (typeof result.retainedReviewer === "string") toast.info(`This revision already exists. Its approval by ${result.retainedReviewer} was kept.`);
        publishEvent({ kind: "Published" }); setPending([]); onDone(); reload();
      } catch (cause) { publishEvent({ kind: "Failed", stage: "publication", error: requestError(cause) }); throw cause; }
    }, false); },
    listed, setListed: (update) => { if (!items.data) return; const next = typeof update === "function" ? update(listed) : update; void saveConfig(items.data, [{ path: ["harnesses"], value: next }, { path: ["surfaces"], value: Object.fromEntries(Object.entries(surfaces).filter(([id]) => next.includes(id as HarnessId))) }]); },
    surfaces, setSurfaces: (update) => { if (items.data) void saveConfig(items.data, [{ path: ["surfaces"], value: typeof update === "function" ? update(surfaces) : update }]); },
    skillSources: (skills.data?.skills ?? []).map((skill) => ({ id: `skills/${skill.name}`, source: skill.source, ref: skill.ref, subdir: skill.subdir, commit: skill.commit, baseline: {} })), upstreamSkills: [], demoSkillsRepo: "", scannedTools,
    toolFromScan: (tool) => ({ id: `tools/${tool.id}`, category: "tools", path: "canonfig.jsonc", groups: [], summary: tool.command, detail: { Executable: tool.executable } }),
    exportArchive: (includeHarnesses = false) => { void run(async (signal) => {
      const downloaded = await backend.request("/api/exports", GuiArchiveDownload, signal, { method: "POST", body: { includeHarnesses } });
      const bytes = Uint8Array.from(atob(downloaded.base64), (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: downloaded.mediaType }));
      const link = document.createElement("a"); link.href = url; link.download = downloaded.filename; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000); setArchive(downloaded);
    }, false); },
  };
}
