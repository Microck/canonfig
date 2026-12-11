// What holds back a self-update change: `self-update disable` refuses while another Canonfig command holds its update
// lease. Pure, with no React, so VersionView and its node tests share one rule.

/** The Canonfig command whose update lease (commandLease in coordination.ts) a self-update change waits for. */
export type UpdateBusy = "service" | "setup" | "publish" | "sync" | "skill";

export interface UpdateGateInput {
  role: "source" | "follower";
  /** The source service is installed and running. */
  serviceInstalled: boolean;
  /** The Service page is installing or removing the service ("service-busy"). */
  serviceBusy: boolean;
  /** Setup is applying its steps. */
  setupApplying: boolean;
  publishing: boolean;
  /** A follower sync is running. */
  syncRunning: boolean;
  /** A skill check, update or tracking is running ("skill-busy"). */
  skillBusy: boolean;
}

/** `busyWith` names the running command an update waits for. Skills run on either role. */
export function updateGate(s: UpdateGateInput): { busyWith: UpdateBusy | null } {
  const roleBusy: UpdateBusy | null =
    s.role === "source"
      ? s.serviceInstalled || s.serviceBusy
        ? "service"
        : s.setupApplying
          ? "setup"
          : s.publishing
            ? "publish"
            : null
      : s.syncRunning
        ? "sync"
        : null;
  return { busyWith: roleBusy ?? (s.skillBusy ? "skill" : null) };
}
