import { Context, Effect, Schema, Struct } from "effect";

const phases = {
  locking: "Acquiring the run lock",
  preparing: "Preparing sync",
  fetching: "Fetching the revision",
  planning: "Planning changes",
  snapshotting: "Preparing backups",
  preflight: "Checking targets",
  applying: "Applying changes",
  checkpointing: "Saving recovery evidence",
  verifying: "Verifying changes",
  finishing: "Finishing sync",
};

type Phase = keyof typeof phases;
const phase = Schema.Literals(Struct.keys(phases));

/** Only fixed labels, elapsed times and counts may cross the progress boundary. */
export const SyncStats = Schema.Struct({
  phase,
  elapsedMs: Schema.Int,
  beforeExecutionMs: Schema.Int,
  phasesMs: Schema.Record(phase, Schema.Int),
  actionsProcessed: Schema.Int,
  totalActions: Schema.Int,
  filesWritten: Schema.Int,
  mirrorEntriesRemoved: Schema.Int,
  directoryCheckpoints: Schema.Int,
});
export type SyncStats = typeof SyncStats.Type;

/** Each apply runs sequentially. Charge every interval to exactly one phase, including repeated visits. */
export class SyncProgress {
  private readonly start = performance.now();
  private since = this.start;
  private phase: Phase = "locking";
  private executionStart?: number;
  private readonly times = {
    locking: 0, preparing: 0, fetching: 0, planning: 0, snapshotting: 0,
    preflight: 0, applying: 0, checkpointing: 0, verifying: 0, finishing: 0,
  };
  actionsProcessed = 0;
  totalActions = 0;
  filesWritten = 0;
  mirrorEntriesRemoved = 0;
  directoryCheckpoints = 0;

  enter(phase: Phase) {
    const now = performance.now();
    this.times[this.phase] += now - this.since;
    this.since = now;
    this.phase = phase;
    if (phase === "preflight") this.executionStart = now;
  }

  snapshot(): SyncStats {
    const now = performance.now();
    const phasesMs = { ...this.times };
    phasesMs[this.phase] += now - this.since;
    for (const key of Struct.keys(phasesMs)) phasesMs[key] = Math.round(phasesMs[key]);
    return {
      phase: this.phase, phasesMs,
      elapsedMs: Math.round(now - this.start),
      beforeExecutionMs: Math.round((this.executionStart ?? now) - this.start),
      actionsProcessed: this.actionsProcessed, totalActions: this.totalActions, filesWritten: this.filesWritten,
      mirrorEntriesRemoved: this.mirrorEntriesRemoved, directoryCheckpoints: this.directoryCheckpoints,
    };
  }
}

/** Scoped to the calling command, so concurrent GUI tickets never share counters. */
export const CurrentSyncProgress = Context.Reference<SyncProgress | undefined>("canonfig/CurrentSyncProgress", {
  defaultValue: () => undefined,
});

export const trackSync = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentSyncProgress, (supplied) => supplied === undefined
    ? Effect.provideService(operation, CurrentSyncProgress, new SyncProgress())
    : operation);

export const describeFilesWritten = (count: number) => `${count} ${count === 1 ? "file" : "files"} written`;
const fileCounts = ({ filesWritten, mirrorEntriesRemoved }: SyncStats) =>
  `${describeFilesWritten(filesWritten)}, ${mirrorEntriesRemoved} mirror ${mirrorEntriesRemoved === 1 ? "entry" : "entries"} removed`;

export const describeSyncProgress = (stats: SyncStats): string => {
  const actions = stats.totalActions > 0 ? `, ${stats.actionsProcessed}/${stats.totalActions} actions processed` : "";
  return `${phases[stats.phase]} (${Math.floor(stats.elapsedMs / 1000)}s${actions}, ${fileCounts(stats)})`;
};

export const describeSyncStats = (stats: SyncStats): string => {
  const t = stats.phasesMs;
  return `${stats.elapsedMs} ms through projection, ${stats.beforeExecutionMs} ms before execution (lock ${t.locking}, setup ${t.preparing}, fetch ${t.fetching}, plan ${t.planning}, backups ${t.snapshotting}). `
    + `Checks ${t.preflight} ms, apply ${t.applying} ms, recovery ${t.checkpointing} ms (${stats.directoryCheckpoints} checkpoints), verification ${t.verifying} ms, finishing ${t.finishing} ms. `
    + `${fileCounts(stats)}.`;
};
