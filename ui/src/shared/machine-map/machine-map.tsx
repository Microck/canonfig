// Connects the Machine Map to the active workspace (live or demo) without importing simulated data.
import { useCallback, useMemo } from "react";
import { useSharedState, useWorkspace } from "@/workspace/store";
import { preservationKey } from "@/workspace/shared-keys";
import { record, strings } from "@/workspace/live/follower";
import { preservedMcpConfig, preservedMcpHarnesses, TARGET_IDS } from "../../../../src/projection/model";
import { SURFACE_CATEGORIES, type HarnessId, type SurfaceCategory } from "@/shared/metadata";
import { MachineMap as MapView, type MachineMapProps } from "./map-view";
import {
  supportedSurfacesFor,
  type MachineHarness,
  type MachineHarnessActions,
  type MachineHarnessSet,
  type SurfaceHubSummary,
} from "./harnesses";
import { SOURCE_ID } from "./model";

function summarizeResources(
  resources: ReturnType<typeof useWorkspace>["resources"],
): Partial<Record<SurfaceCategory, SurfaceHubSummary>> {
  const out: Partial<Record<SurfaceCategory, SurfaceHubSummary>> = {};
  for (const cat of SURFACE_CATEGORIES) {
    const items = resources.filter((r) => r.category === cat);
    if (items.length === 0) {
      out[cat] = { count: 0, summary: "None in profile" };
      continue;
    }
    if (cat === "instructions") {
      out[cat] = { count: items.length, summary: items[0]?.summary ? `AGENTS.md (${items[0].summary})` : "AGENTS.md" };
      continue;
    }
    const names = items.map((r) => r.id.includes("/") ? r.id.slice(r.id.indexOf("/") + 1) : r.id);
    const preview = names.slice(0, 3).join(", ");
    out[cat] = {
      count: items.length,
      summary: names.length > 3 ? `${preview}…` : preview,
    };
  }
  return out;
}

/** Both live and demo modes supply machine records, harnesses, and actions through the workspace provider. */
export function MachineMap(
  props: Omit<MachineMapProps, "source" | "followers"> & { followers?: MachineMapProps["followers"] },
) {
  const ws = useWorkspace();
  const [demoPreservation, setDemoPreservation] = useSharedState(preservationKey);
  const rows = props.followers ?? ws.followers;
  const selfId = props.selfId ?? ws.selfFollower?.id;
  const supportedSurfaces = props.supportedSurfaces ?? ws.profileLive?.snapshot?.supportedSurfaces ?? ws.demoProjection?.supportedSurfaces;
  const busy = Boolean(ws.profileLive?.busy || ws.followerLive?.action.loading);

  const liveExclusions = ws.followerLive ? record(ws.followerLive.local?.config.exclusions) : undefined;
  const preservedMcp = useMemo(() => {
    if (liveExclusions) {
      const selected = strings(liveExclusions.mcp);
      const raw = liveExclusions.mcp === true ? true : TARGET_IDS.filter((id) => selected.includes(id));
      return preservedMcpHarnesses(raw);
    }
    return preservedMcpHarnesses(demoPreservation.preserveMcp);
  }, [demoPreservation.preserveMcp, liveExclusions]);

  const keptSkills = useMemo(
    () => (liveExclusions ? strings(liveExclusions.skills) : demoPreservation.excludeSkills),
    [demoPreservation.excludeSkills, liveExclusions],
  );

  const selfHarnesses = useMemo<MachineHarness[] | undefined>(() => {
    if (ws.followerStates.harnesses.loading && ws.harnesses.length === 0) return undefined;
    return ws.harnesses
      .filter((h) => h.listed || h.installed || h.excluded)
      .map((h) => ({
        id: h.id,
        installed: h.installed,
        listed: h.listed,
        excluded: h.excluded,
        preserveMcp: preservedMcp.has(h.id),
        root: h.root,
        snapshot: h.snapshot,
      }));
  }, [preservedMcp, ws.followerStates.harnesses.loading, ws.harnesses]);

  const harnessesByMachine = useMemo<Record<string, MachineHarnessSet>>(() => {
    if (props.harnessesByMachine) return { ...props.harnessesByMachine };
    const out: Record<string, MachineHarnessSet> = {};
    const selfMachineId = props.role === "source" ? SOURCE_ID : selfId;
    if (selfMachineId) {
      out[selfMachineId] = {
        harnesses: selfHarnesses,
        localEditable: true,
        keptSkills,
        busy,
      };
    }
    if (props.role === "follower") {
      out[SOURCE_ID] = {
        harnesses: ws.demoFollowerHarnesses !== undefined ? selfHarnesses : undefined,
        localEditable: false,
      };
    }
    for (const f of rows) {
      if (f.id === selfMachineId) continue;
      const demoRows = ws.demoFollowerHarnesses?.[f.id];
      const fullFollower = ws.followers.find((x) => x.id === f.id);
      out[f.id] = {
        harnesses: demoRows ?? fullFollower?.harnesses,
        localEditable: false,
        busy: Boolean(ws.profileLive?.busy),
      };
    }
    return out;
  }, [
    busy,
    keptSkills,
    props.harnessesByMachine,
    props.role,
    rows,
    selfHarnesses,
    selfId,
    ws.demoFollowerHarnesses,
    ws.followers,
    ws.profileLive?.busy,
  ]);

  // Live Followers cannot call /api/profile/items; avoid fabricating enabled surfaces or empty item counts.
  const routingAvailable =
    props.routingAvailable ??
    (props.role === "source" ? !ws.profileLive || ws.profileLive.snapshot !== null : !ws.followerLive);

  const surfaceSummaries = useMemo(
    () => props.surfaceSummaries ?? (routingAvailable ? summarizeResources(ws.resources) : {}),
    [props.surfaceSummaries, routingAvailable, ws.resources],
  );

  const onToggleListed = useCallback(
    (id: HarnessId, on: boolean) => {
      if (ws.profileLive) {
        ws.setListed((prev) => (on ? [...new Set([...prev, id])] : prev.filter((h) => h !== id)));
        return;
      }
      ws.setListed((prev) => (on ? [...new Set([...prev, id])] : prev.filter((h) => h !== id)));
      if (!on) {
        ws.setSurfaces(({ [id]: _dropped, ...rest }) => rest);
      }
      ws.markProfileEdit({ area: "harnesses", id: "harnesses", change: "modified" });
    },
    [ws],
  );

  const onToggleSurface = useCallback(
    (id: HarnessId, category: SurfaceCategory) => {
      const supported = supportedSurfacesFor(id, supportedSurfaces);
      ws.setSurfaces((prev) => {
        const current = prev[id] ?? supported;
        const next = current.includes(category) ? current.filter((c) => c !== category) : [...current, category];
        const { [id]: _dropped, ...rest } = prev;
        return next.length === supported.length ? rest : { ...rest, [id]: next };
      });
      if (!ws.profileLive) ws.markProfileEdit({ area: "harnesses", id: "harnesses", change: "modified" });
    },
    [supportedSurfaces, ws],
  );

  const onSetAllSurfaces = useCallback(
    (id: HarnessId, mode: "all" | "none") => {
      ws.setSurfaces((prev) => {
        const { [id]: _dropped, ...rest } = prev;
        return mode === "all" ? rest : { ...rest, [id]: [] };
      });
      if (!ws.profileLive) ws.markProfileEdit({ area: "harnesses", id: "harnesses", change: "modified" });
    },
    [ws],
  );

  const onToggleExcluded = useCallback(
    (_machineId: string, id: HarnessId, nextExcluded: boolean) => {
      ws.setExcluded((prev) => (nextExcluded ? [...new Set([...prev, id])] : prev.filter((h) => h !== id)));
    },
    [ws],
  );

  const onTogglePreserveMcp = useCallback(
    (_machineId: string, id: HarnessId, nextPreserved: boolean) => {
      const next = new Set(preservedMcp);
      if (nextPreserved) next.add(id);
      else next.delete(id);
      const value = preservedMcpConfig(next);
      if (ws.followerLive) {
        const expectedDigest = ws.followerLive.local?.items.find((item) => item.path === "local.jsonc")?.digest ?? null;
        void ws.followerLive.savePreferences({
          expectedDigest,
          edits: [{ path: ["exclusions", "mcp"], value }],
        });
      } else {
        setDemoPreservation({ ...demoPreservation, preserveMcp: value });
      }
    },
    [demoPreservation, preservedMcp, setDemoPreservation, ws.followerLive],
  );

  const onRestoreSnapshot = useCallback(
    (_machineId: string, _id: HarnessId, snapshotId: string) => {
      ws.restore(snapshotId);
    },
    [ws],
  );

  const harnessActions = useMemo<MachineHarnessActions>(
    () =>
      props.harnessActions ?? {
        ...(ws.capabilities.profileWrite ? { onToggleListed, onToggleSurface, onSetAllSurfaces } : {}),
        ...(ws.capabilities.followerWrite ? { onToggleExcluded, onTogglePreserveMcp, onRestoreSnapshot } : {}),
        ...(ws.resolveDemoHarnessIssue ? { onResolveIssue: ws.resolveDemoHarnessIssue } : {}),
        ...(ws.retryDemoFollowerConnection ? { onRetryConnection: ws.retryDemoFollowerConnection } : {}),
      },
    [
      onRestoreSnapshot,
      onSetAllSurfaces,
      onToggleExcluded,
      onToggleListed,
      onTogglePreserveMcp,
      onToggleSurface,
      props.harnessActions,
      ws.capabilities.followerWrite,
      ws.capabilities.profileWrite,
      ws.resolveDemoHarnessIssue,
      ws.retryDemoFollowerConnection,
    ],
  );

  const save = ws.saveSourceLook;
  const onSourceLookSave =
    props.onSourceLookSave ?? (save ? (look: Parameters<typeof save>[0]) => { void save(look); } : undefined);

  return (
    <MapView
      source={ws.sourceMachine}
      {...props}
      followers={rows}
      latestRevision={props.latestRevision ?? ws.latest}
      selfId={selfId}
      onSourceLookSave={onSourceLookSave}
      harnessesByMachine={harnessesByMachine}
      routingAvailable={routingAvailable}
      surfaces={props.surfaces ?? ws.surfaces}
      supportedSurfaces={supportedSurfaces}
      surfaceSummaries={surfaceSummaries}
      harnessActions={harnessActions}
    />
  );
}
