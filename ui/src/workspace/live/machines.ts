import { useContext, useEffect, useRef, useState } from "react";
import { Schema } from "effect";
import { GuiEnrollment, GuiInvitationDownload, GuiMachines, GuiSetupStatus, GuiSourceLook } from "../../../../src/gui/contract/enrollment";
import type { GuiSession, WorkspaceBackend } from "../../gui-client";
import type { ChangeGroupsRequest, MachinesSlice } from "../workspace-types";
import { LiveResourcesContext, resourceState, useLiveResource } from "./resource";
import { HARNESS_NAMES, type HarnessId, type MachineHealthView } from "@/shared/metadata";
import type { MachineHarness } from "@/shared/machine-map/harnesses";
import { failingItems } from "../administration-types";

type HealthReport = GuiMachines["health"][string]["report"];

const HARNESS_IDS = Object.keys(HARNESS_NAMES) as HarnessId[];

function csvSet(value: unknown): Set<string> {
  if (typeof value !== "string" || value.trim() === "") return new Set();
  return new Set(value.split(",").map((entry) => entry.trim()).filter(Boolean));
}

function preservedMcpFromReport(report: HealthReport): { all: boolean; ids: Set<string> } {
  const probe = report.probes.find((entry) => entry.name === "mcp-config");
  const raw = probe?.details?.MCP_PRESERVE_ACTIVE;
  if (typeof raw !== "string") return { all: false, ids: new Set() };
  const match = /exclusions\.mcp is active for ([^;]+?) in local\/local\.jsonc/u.exec(raw);
  if (!match?.[1]) return { all: false, ids: new Set() };
  const scope = match[1].trim();
  if (scope === "all harnesses" || scope.startsWith("all harnesses (")) {
    return { all: true, ids: new Set() };
  }
  return { all: false, ids: csvSet(scope) };
}

/**
 * Derives a machine's reported harness inventory from its latest `canonfig doctor` health probes.
 * Returns `undefined` when no harnesses probe was reported or the probe was skipped so callers show a waiting state.
 */
export function harnessesFromHealth(report: HealthReport): MachineHarness[] | undefined {
  const probe = report.probes.find((entry) => entry.name === "harnesses");
  if (!probe || probe.status === "skipped" || !probe.details) return undefined;
  const details = probe.details;
  const listed = csvSet(details.listed);
  const excluded = csvSet(details.excluded);
  const detected = csvSet(details.detected);
  const latestSnapshot = typeof details.latestSnapshot === "string" && details.latestSnapshot.length > 0
    ? details.latestSnapshot
    : null;
  const preservedMcp = preservedMcpFromReport(report);

  const out: MachineHarness[] = [];
  for (const id of HARNESS_IDS) {
    const isListed = listed.has(id);
    const isInstalled = detected.has(id);
    const isExcluded = excluded.has(id);
    if (!isListed && !isInstalled && !isExcluded) continue;
    const rawRoot = details[`root.${id}`];
    const root = typeof rawRoot === "string" && rawRoot.length > 0 ? rawRoot : null;
    out.push({
      id,
      installed: isInstalled,
      listed: isListed,
      excluded: isExcluded,
      preserveMcp: preservedMcp.all || preservedMcp.ids.has(id),
      root,
      snapshot: root !== null ? latestSnapshot : null,
    });
  }
  return out;
}

/** Keeps the checks that warned or failed, and the failing items a check lists in its details. */
export function healthView(report: HealthReport): MachineHealthView {
  return {
    status: report.status, recordedAt: report.recordedAt, version: report.version,
    problems: report.probes.flatMap((probe) => probe.status === "warning" || probe.status === "fail" ? [{
      check: probe.name, status: probe.status, message: probe.message,
      items: failingItems(probe.details),
    }] : []),
  };
}

export function useLiveMachines(backend: WorkspaceBackend, session: GuiSession, reload: () => void): Omit<MachinesSlice, "machinesMode"> {
  const source = session.role === "source";
  const inventory = useLiveResource(backend, "/api/machines", GuiMachines, source);
  const enrollment = useLiveResource(backend, "/api/enrollment", GuiEnrollment, session.role === "follower");
  const setup = useLiveResource(backend, "/api/setup", GuiSetupStatus, session.role !== "unconfigured");
  const sourceLook = useLiveResource(backend, "/api/source-look", GuiSourceLook, session.role !== "unconfigured");
  const controller = useRef(new AbortController());
  useEffect(() => {
    controller.current = new AbortController();
    return () => controller.current.abort();
  }, []);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [changeGroups, setChangeGroups] = useState<ChangeGroupsRequest | null>(null);
  const endpoint = enrollment.data?.source.endpoint ?? "";
  const health = inventory.data?.health ?? {};
  const followers = (inventory.data?.followers ?? []).map((entry) => {
    const reported = health[entry.id];
    const harnesses = reported === undefined ? undefined : harnessesFromHealth(reported.report);
    return {
      id: entry.id, name: entry.name, groups: [...entry.groups],
      note: entry.revoked ? "Revoked" : entry.pending ? "Enrollment pending" : "Enrolled",
      ...(reported === undefined ? {} : { health: healthView(reported.report) }),
      ...(harnesses === undefined ? {} : { harnesses }),
    };
  });
  const sourceHealth = health.source;
  const selfFollower = enrollment.data ? {
    id: enrollment.data.follower.id, name: enrollment.data.follower.name,
    groups: [...enrollment.data.follower.groups],
    note: enrollment.data.follower.revoked ? "Revoked" : enrollment.data.pending ? "Enrollment pending" : "Enrolled",
  } : undefined;
  const invitations = inventory.data?.invitations;
  const resources = useContext(LiveResourcesContext);
  useEffect(() => {
    const nextExpiry = invitations?.reduce((earliest, invitation) => !invitation.consumed
      && invitation.remainingMilliseconds > 0 ? Math.min(earliest, invitation.remainingMilliseconds) : earliest, Infinity);
    if (nextExpiry === undefined || !Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(() => resources?.cache.invalidate(["/api/machines"]), Math.min(nextExpiry, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [invitations, resources?.cache]);
  return {
    enrollmentBackend: backend,
    ...(enrollment.data ? { enrollment: enrollment.data } : {}),
    enrollmentFollowers: inventory.data?.followers,
    machinesState: resourceState([inventory, enrollment]),
    machineStates: { inventory, enrollment, setup },
    sourceMachine: {
      hostname: source ? session.machineName : "Source", folder: source ? session.folderPath : "", endpoint,
      look: sourceLook.data?.look ?? undefined, health: sourceHealth === undefined ? undefined : healthView(sourceHealth.report),
    },
    followerSelf: { name: session.machineName, home: "", source: endpoint, local: [], kept: [] },
    selfFollower, endpoint, justJoined: enrollment.data?.pending ?? false,
    inviteOpen, setInviteOpen, followers,
    async revokeFollower(id) {
      await backend.request("/api/machines/revoke", Schema.Json, controller.current.signal, { method: "POST", body: { follower: id } });
      reload();
    },
    ...(source ? {
      async saveSourceLook(look) {
        await backend.request("/api/source-look", GuiSourceLook, controller.current.signal, { method: "PUT", body: { look: look ?? null } });
        reload();
      },
    } : {}),
    async createInvitation(input) {
      const invitation = await backend.request("/api/invitations", GuiInvitationDownload, controller.current.signal, { method: "POST", body: input });
      reload();
      return invitation;
    },
    invitations: (invitations ?? [])
      .filter((invitation) => !invitation.consumed && invitation.remainingMilliseconds > 0)
      .map((invitation, index) => ({
        id: `${invitation.endpoint}:${invitation.expiresAt}:${index}`,
        file: invitation.endpoint, name: "Single-use invitation", groups: [...invitation.groups], expires: invitation.expiresAt,
      })),
    syncing: [], changeGroups, setChangeGroups,
  };
}
