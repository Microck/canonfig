import { Schema } from "effect";
import { FleetUpdate } from "../../../../src/domain/fleet-update";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  GuiAgentHarness, GuiAgentHarnessRead, GuiAgentPolicy, GuiDoctorReport, GuiInstallerCheck, GuiInstallerRemoval, GuiInstallerSet, GuiInstallers,
  GuiSourceServiceChange, GuiSourceServiceRemoval, GuiSourceServiceReport,
} from "../../../../src/gui/contract/administration";
import type { GuiSession } from "../../../../src/gui/contract/session";
import { GuiRequestError, type WorkspaceBackend } from "../../gui-client";
import { failingItems, probeResult, type AdministrationSlice, type HarnessDraft, type PolicySave, type SavedPolicy } from "../administration-types";
import { useLiveSelfUpdate, type InstalledUpdate } from "./self-update";
import { LiveResourcesContext } from "./resource";

function requestError(cause: unknown): GuiRequestError {
  return cause instanceof GuiRequestError ? cause : new GuiRequestError({
    category: "internal", exitCode: 1, message: cause instanceof Error ? cause.message : "The operation failed.",
  });
}

/** Each resource owns its request and error so an unavailable harness cannot hide policy. */
function useAdministrationResource<T>(load: ((signal: AbortSignal) => Promise<T>) | null, enabled = false) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const attemptedRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<GuiRequestError | null>(null);
  const controller = useRef<AbortController | null>(null);
  const run = useCallback(async (action: (signal: AbortSignal) => Promise<void>, reading = false) => {
    if (controller.current) return false;
    const request = new AbortController();
    controller.current = request;
    setBusy(true);
    setLoading(reading);
    setError(null);
    try {
      await action(request.signal);
      return !request.signal.aborted;
    } catch (cause) {
      if (!request.signal.aborted) setError(requestError(cause));
      return false;
    } finally {
      if (controller.current === request) controller.current = null;
      if (!request.signal.aborted) { setBusy(false); setLoading(false); }
    }
  }, []);
  const reload = useCallback(() => {
    if (load) void run(async (signal) => {
      attemptedRef.current = true;
      setAttempted(true);
      const value = await load(signal);
      if (!signal.aborted) setData(value);
    }, true);
  }, [load, run]);
  useEffect(() => {
    if (enabled && !attemptedRef.current) reload();
  }, [enabled, reload]);
  useEffect(() => () => {
    controller.current?.abort(); controller.current = null; attemptedRef.current = false;
  }, []);
  return { data, setData, loading: enabled && (!attempted || loading), busy, error, setError, run, reload };
}

type PolicyEvent =
  | { kind: "Save"; draft: SavedPolicy; harnessFirst: boolean }
  | { kind: "PolicyCommitted"; harness: HarnessDraft | null }
  | { kind: "HarnessCommitted" }
  | { kind: "Failed"; error: GuiRequestError };
function policyTransition(state: PolicySave, event: PolicyEvent): PolicySave {
  if (event.kind === "Save" && !state.kind.startsWith("Saving")) return { kind: event.harnessFirst ? "SavingHarnessFirst" : "SavingPolicy", submitted: event.draft };
  if (state.kind === "SavingPolicy") {
    if (event.kind === "PolicyCommitted") return event.harness ? { kind: "SavingHarness", committedPolicy: state.submitted.mode, draftHarness: event.harness } : { kind: "Saved", policy: state.submitted.mode, harness: null };
    if (event.kind === "Failed") return { kind: "PolicyFailed", draft: state.submitted, error: event.error };
  }
  if (state.kind === "SavingHarness") {
    if (event.kind === "HarnessCommitted") return { kind: "Saved", policy: state.committedPolicy, harness: state.draftHarness };
    if (event.kind === "Failed") return { kind: "HarnessFailed", committedPolicy: state.committedPolicy, draftHarness: state.draftHarness, error: event.error };
  }
  if (state.kind === "SavingHarnessFirst") {
    if (event.kind === "HarnessCommitted") return { kind: "SavingPolicyLast", submitted: state.submitted };
    if (event.kind === "Failed") return { kind: "HarnessFirstFailed", draft: state.submitted, error: event.error };
  }
  if (state.kind === "SavingPolicyLast") {
    if (event.kind === "PolicyCommitted") return { kind: "Saved", policy: state.submitted.mode, harness: state.submitted.harness };
    if (event.kind === "Failed") return { kind: "PolicyLastFailed", draft: state.submitted, error: event.error };
  }
  throw new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: `Cannot ${event.kind.toLowerCase()} the agent policy while it is ${state.kind}.` });
}

export function useLiveAdministration(backend: WorkspaceBackend, session: GuiSession, paths: readonly string[], onInstalled: (result: InstalledUpdate) => void): AdministrationSlice {
  const configured = session.role !== "unconfigured";
  const resources = useContext(LiveResourcesContext);
  const sourceLoad = useCallback((signal: AbortSignal) => backend.request("/api/source-service", GuiSourceServiceReport, signal), [backend]);
  const service = useAdministrationResource(session.role === "source" ? sourceLoad : null, paths.includes("/api/source-service"));
  const fleetLoad = useCallback((signal: AbortSignal) => backend.request("/api/fleet-update", Schema.NullOr(FleetUpdate), signal), [backend]);
  const fleet = useAdministrationResource(session.role === "source" ? fleetLoad : null, paths.includes("/api/fleet-update"));
  // Agent policy and harness exist only on an enrolled Follower Machine.
  const follower = session.role === "follower";
  const policyLoad = useCallback((signal: AbortSignal) => backend.request("/api/agent/policy", GuiAgentPolicy, signal), [backend]);
  const harnessLoad = useCallback((signal: AbortSignal) => backend.request("/api/agent/harness", GuiAgentHarnessRead, signal), [backend]);
  const policy = useAdministrationResource(follower ? policyLoad : null, paths.includes("/api/agent/policy"));
  const harness = useAdministrationResource(follower ? harnessLoad : null, paths.includes("/api/agent/harness"));
  const installersLoad = useCallback((signal: AbortSignal) => backend.request("/api/installers", GuiInstallers, signal), [backend]);
  const installers = useAdministrationResource(configured ? installersLoad : null, paths.includes("/api/installers"));
  const doctor = useAdministrationResource<typeof GuiDoctorReport.Type>(null);
  const version = useLiveSelfUpdate(backend, configured && paths.includes("/api/self-update"), onInstalled);
  const [serviceAction, setServiceAction] = useState<"install" | "remove" | null>(null);
  const [checkingInstaller, setCheckingInstaller] = useState<string | null>(null);
  const [checkedInstaller, setCheckedInstaller] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<PolicySave>({ kind: "Idle" });
  const saveStateRef = useRef(saveState);
  const policyEvent = (event: PolicyEvent) => { const next = policyTransition(saveStateRef.current, event); saveStateRef.current = next; setSaveState(next); };
  const savedMessage = saveState.kind === "SavingHarness" || saveState.kind === "HarnessFailed" ? "Policy saved. Harness has not been saved."
    : saveState.kind === "SavingPolicyLast" || saveState.kind === "PolicyLastFailed" ? "Harness saved. Policy has not been saved."
    : saveState.kind === "Saved" ? saveState.harness ? "Policy and harness saved." : "Policy saved." : "";

  const changeService = (action: "install" | "remove", hostname?: "127.0.0.1" | "::1" | "tailnet", port?: number) => {
    if (service.busy) return;
    void service.run(async (signal) => {
      setServiceAction(action);
      try {
        if (action === "install") {
          const changed = await backend.request("/api/source-service", GuiSourceServiceChange, signal, { method: "POST", body: { hostname, port } });
          if (!signal.aborted) service.setData({ report: changed.status, error: null });
        } else {
          await backend.request("/api/source-service", GuiSourceServiceRemoval, signal, { method: "DELETE", body: {} });
        }
        const report = await sourceLoad(signal);
        if (!signal.aborted) service.setData(report);
      } finally { if (!signal.aborted) setServiceAction(null); }
    });
  };

  const savedHarness = harness.data?.configured ? harness.data.value : null;
  const savedPolicy: SavedPolicy | null = policy.data === null ? null : {
    mode: policy.data,
    harness: {
      executable: savedHarness?.executable === savedHarness?.kind ? "" : savedHarness?.executable ?? "",
      paths: [...(savedHarness?.allowedPaths ?? [])], maximumInputBytes: savedHarness?.maximumInputBytes ?? 1024 * 1024,
      origins: savedHarness?.allowedOrigins ?? [],
      executables: [...(savedHarness?.allowedExecutables ?? [])],
      executableAuthorizations: savedHarness?.executableAuthorizations ?? [],
      secretBindings: savedHarness?.secretBindings ?? [],
      capabilities: savedHarness?.allowedCapabilities ?? [],
      environmentNames: savedHarness ? savedHarness.environment?.map(({ name }) => name) ?? null : [],
      argumentsDisclosed: savedHarness?.kind !== "custom" || savedHarness.arguments !== undefined,
      ...(savedHarness?.kind === "custom" ? { kind: "custom", args: [...(savedHarness.arguments ?? [])] } : { kind: savedHarness?.kind ?? "codex", model: savedHarness?.model ?? "" }),
    },
  };
  const savePolicy = async (next: SavedPolicy) => {
    if (policy.busy || harness.busy || saveStateRef.current.kind.startsWith("Saving")) {
      policy.setError(new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "An agent policy save is already running." }));
      return false;
    }
    const draftHarness = next.harness;
    const policyRank = { "deterministic-only": 0, "agent-propose": 1, "agent-apply": 2 };
    // Enabling more execution must never expose the previously saved, possibly broader bounds.
    const harnessFirst = draftHarness !== null && policyRank[next.mode] > policyRank[policy.data ?? "deterministic-only"];
    policyEvent({ kind: "Save", draft: next, harnessFirst });
    const savePolicyStep = () => policy.run(async (signal) => {
      try {
        const saved = await backend.request("/api/agent/policy", GuiAgentPolicy, signal, { method: "PUT", body: next.mode });
        if (!signal.aborted) { policy.setData(saved); policyEvent({ kind: "PolicyCommitted", harness: draftHarness }); }
      } catch (cause) { policyEvent({ kind: "Failed", error: requestError(cause) }); throw cause; }
    });
    // Preserve undisclosed credential-bearing collections unless the person replaces them.
    const { model: _model, arguments: _arguments, ...bounds } = savedHarness ?? {
      model: undefined, arguments: undefined, allowedExecutables: [], allowedOrigins: [], allowedCapabilities: [],
    };
    const saveHarnessStep = () => harness.run(async (signal) => {
      if (!draftHarness) return;
      try {
        const body = {
          ...bounds, kind: draftHarness.kind, executable: draftHarness.executable || draftHarness.kind,
          ...(draftHarness.kind === "custom"
            ? savedHarness?.arguments === undefined && draftHarness.args.length === 0 ? {} : { arguments: draftHarness.args }
            : draftHarness.model ? { model: draftHarness.model } : {}),
          allowedPaths: draftHarness.paths, maximumInputBytes: draftHarness.maximumInputBytes,
          allowedOrigins: draftHarness.origins, allowedExecutables: draftHarness.executables,
          executableAuthorizations: draftHarness.executableAuthorizations,
          secretBindings: draftHarness.secretBindings, allowedCapabilities: draftHarness.capabilities,
        };
        const updatedHarness = await backend.request("/api/agent/harness", GuiAgentHarness, signal, { method: "PUT", body });
        if (!signal.aborted) { harness.setData({ configured: true, value: updatedHarness }); policyEvent({ kind: "HarnessCommitted" }); }
      } catch (cause) { policyEvent({ kind: "Failed", error: requestError(cause) }); throw cause; }
    });
    if (harnessFirst) {
      if (!await saveHarnessStep()) return false;
      return savePolicyStep();
    }
    if (!await savePolicyStep()) return false;
    return draftHarness ? saveHarnessStep() : true;
  };
  const runDoctor = (timeoutMilliseconds = 5_000) => { void doctor.run(async (signal) => {
    const report = await backend.request("/api/doctor", GuiDoctorReport, signal, { method: "POST", body: { timeoutMilliseconds } });
    if (!signal.aborted) doctor.setData(report);
    // A Source records its own report for the Machines page, so that page's cached copy is now old.
    if (!signal.aborted && report.sourceReport?.status === "recorded") resources?.cache.invalidate(["/api/machines"]);
  }); };
  const settings = version.data?.settings;
  const updateSettings = settings !== null && typeof settings === "object" && !Array.isArray(settings)
    ? Object.fromEntries(Object.entries(settings))
    : null;
  const npmCli = typeof updateSettings?.npmCli === "string" ? updateSettings.npmCli : null;


  return {
    fleet: session.role === "source" ? {
      ...fleet,
      // Refresh both the rollout state and the machine inventory that populates the canary selector.
      reload: () => {
        if (fleet.busy) return;
        fleet.reload();
        resources?.cache.invalidate(["/api/machines"]);
      },
      start: (canary) => { void fleet.run(async (signal) => {
        const updated = await backend.request("/api/fleet-update", FleetUpdate, signal, { method: "POST", body: { canary, apply: true } });
        if (!signal.aborted) fleet.setData(updated);
      }); },
      stop: () => { void fleet.run(async (signal) => {
        const updated = await backend.request("/api/fleet-update/stop", Schema.NullOr(FleetUpdate), signal, { method: "POST", body: { apply: true } });
        if (!signal.aborted) fleet.setData(updated);
      }); },
    } : null,
    service: {
      data: service.data?.report ?? null, loading: service.loading, busy: service.busy,
      // A reported service state (drifted, not serving, ...) is not a failed request: ServiceNotice shows it once
      // for the whole workspace. Only a request that could not read or change the service is an error here.
      error: service.error,
      reload: service.reload, action: serviceAction,
      install: (hostname, port) => changeService("install", hostname, port), remove: () => changeService("remove"),
    },
    agent: {
      harnessConfigured: harness.data?.configured ?? false,
      data: savedPolicy, loading: policy.loading, busy: policy.busy || harness.busy || saveState.kind.startsWith("Saving"), error: policy.error,
      harnessLoading: harness.loading, harnessError: harness.error, savedMessage, saveState, save: savePolicy,
      reload: () => { policy.reload(); harness.reload(); }, harnessLabels: { codex: "codex", claude: "claude" },
    },
    installers: {
      data: installers.data?.bindings.map((binding) => ({ name: binding.method, path: binding.executable, status: "bound" as const, arguments: binding.arguments })) ?? null,
      loading: installers.loading, busy: installers.busy, error: installers.error, reload: installers.reload,
      checking: checkingInstaller, checked: checkedInstaller, detected: installers.data?.detected ?? [],
      // Each change re-reads the list, so bindings and detected choices come from the machine, not a local guess.
      add: (choice) => installers.run(async (signal) => {
        await backend.request("/api/installers", GuiInstallerSet, signal, { method: "POST", body: { method: choice.method, executable: choice.executable, arguments: [...choice.arguments] } });
        const next = await installersLoad(signal);
        if (!signal.aborted) { installers.setData(next); setCheckedInstaller(choice.method); }
      }),
      remove: (method) => {
        if (installers.busy) return;
        void installers.run(async (signal) => {
          await backend.request(`/api/installers/${encodeURIComponent(method)}`, GuiInstallerRemoval, signal, { method: "DELETE", body: {} });
          const next = await installersLoad(signal);
          if (!signal.aborted) installers.setData(next);
        });
      },
      check: (method) => {
        if (installers.busy) return;
        void installers.run(async (signal) => {
          setCheckingInstaller(method); setCheckedInstaller(null);
          try {
            const checked = await backend.request(`/api/installers/${encodeURIComponent(method)}/check`, GuiInstallerCheck, signal, { method: "POST", body: {} });
            if (!signal.aborted) setCheckedInstaller(checked.binding.method);
          } finally { if (!signal.aborted) setCheckingInstaller(null); }
        });
      },
    },
    doctor: {
      data: doctor.data?.probes.map((probe) => ({
        check: probe.name, result: probeResult(probe.status),
        detail: probe.message, items: failingItems(probe.details), evidence: { ...probe }, commands: [...probe.message.matchAll(/`([^`]+)`/g)].map((match) => match[1]!),
      })) ?? null,
      // Failed probes are shown in the list itself; only a request that could not run the checks is an error.
      loading: doctor.loading, busy: doctor.busy, error: doctor.error,
      reload: () => runDoctor(), status: doctor.data?.status ?? null, sourceReport: doctor.data?.sourceReport, run: runDoctor,
    },
    version: {
      ...version,
      current: session.version, npmCli, latest: version.checked?.candidate ?? null,
      unfinished: version.data?.pending ?? false,
    },
    setup: null,
  };
}
