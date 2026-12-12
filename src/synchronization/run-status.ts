import type { SynchronizationOutcome } from "../domain/synchronization.ts";

export const appliesPublishedRevision = (applied: string, published: string): boolean =>
  applied === published || applied.startsWith(`${published}:view:`);

export interface LifecycleState {
  readonly reached: boolean;
  readonly detail: string;
  readonly revision?: string;
}

export interface CompletedRunStatus {
  readonly revision: string;
  readonly outcome: SynchronizationOutcome["outcome"];
  readonly completedAt: string;
}

/**
 * Convergence as the whole follower sees it: requires a completed Converged
 * run matching the authorized revision and rejects partial resource commits
 * left behind by an interrupted subsequent sync.
 */
export const followerConvergence = (
  reported: LifecycleState,
  lastRun: CompletedRunStatus | undefined,
  hasIncompleteCommits = false,
): LifecycleState => {
  if (lastRun !== undefined && lastRun.outcome !== "Converged") {
    return {
      ...reported,
      reached: false,
      detail: `the last synchronization run ended ${lastRun.outcome}; ${reported.detail}`,
    };
  }
  if (!reported.reached) return reported;
  if (lastRun === undefined) {
    return {
      ...reported,
      reached: false,
      detail: `no completed synchronization run is recorded; ${reported.detail}`,
    };
  }
  if (
    reported.revision !== undefined
    && !appliesPublishedRevision(lastRun.revision, reported.revision)
  ) {
    return {
      ...reported,
      reached: false,
      detail: `last completed run applied ${lastRun.revision}, not ${reported.revision}`,
    };
  }
  if (hasIncompleteCommits) {
    return {
      ...reported,
      reached: false,
      detail: `a later synchronization updated resources without completing; ${reported.detail}`,
    };
  }
  return reported;
};
