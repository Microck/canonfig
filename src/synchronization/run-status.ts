import type { SynchronizationOutcome } from "../domain/synchronization.ts";

export interface LifecycleState {
  readonly reached: boolean;
  readonly detail: string;
  readonly revision?: string;
}

/**
 * Convergence as the whole follower sees it, folding the latest completed run
 * outcome into the Source-side revision check.
 */
export const followerConvergence = (
  reported: LifecycleState,
  lastOutcome: SynchronizationOutcome["outcome"] | undefined,
): LifecycleState => {
  if (lastOutcome !== undefined && lastOutcome !== "Converged") {
    return {
      ...reported,
      reached: false,
      detail: `the last synchronization run ended ${lastOutcome}; ${reported.detail}`,
    };
  }
  return reported;
};
