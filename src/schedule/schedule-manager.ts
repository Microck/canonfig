import { installedBindingProblem, schedulerSearchPath, type InstalledSchedulerCommand } from "../machine/installed-scheduler-command.ts";
import { userInfo } from "node:os";
import { Clock, Effect, Schedule, Semaphore } from "effect";

import { MachineState } from "../machine/machine-state.service.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import type { ScheduledInvocation } from "../state/state-repository.types.ts";
import type {
  MachinePlatform,
  RenderedSchedulerJob,
  SchedulerCalendar,
  SchedulerInspection,
} from "../machine/machine-state.types.ts";
import { linuxCalendar } from "./linux-schedule.ts";
import { macosCalendar } from "./macos-schedule.ts";
import {
  daylightSavingGapWarning,
  nextScheduledRun,
  previousScheduledRun,
  resolvedScheduleTimezone,
} from "./schedule-calendar.ts";
import {
  InvalidScheduleError,
  ScheduleHumanActionRequiredError,
  type ScheduleManagerError,
  ScheduleRunTimeoutError,
  ScheduleVerificationError,
} from "./schedule-manager.errors.ts";
export type ScheduleManagerService = {
  readonly run: (
    input?: RunScheduleInput,
  ) => Effect.Effect<Exclude<ScheduledInvocation, { readonly _tag: "Running" }>, ScheduleManagerError, StateRepository>;
  readonly install: (
    input?: SetScheduleInput,
  ) => Effect.Effect<ScheduleChange, ScheduleManagerError>;
  readonly inspect: (
    input?: SetScheduleInput,
  ) => Effect.Effect<ScheduleStatus, ScheduleManagerError>;
  readonly update: (
    input?: SetScheduleInput,
  ) => Effect.Effect<ScheduleChange, ScheduleManagerError>;
  /** Post-apply convergence that never undoes an out-of-band disable or delete. */
  readonly reconcile: (
    input?: SetScheduleInput,
  ) => Effect.Effect<ScheduleReconciliation, ScheduleManagerError>;
  readonly status: (
    input?: SetScheduleInput,
  ) => Effect.Effect<ScheduleStatus, ScheduleManagerError>;
  readonly snapshot: (
    input?: SetScheduleInput,
  ) => Effect.Effect<ScheduleSnapshot, ScheduleManagerError>;
  readonly restore: (
    input: SetScheduleInput | undefined,
    snapshot: ScheduleSnapshot,
  ) => Effect.Effect<void, ScheduleManagerError>;
  readonly remove: (
    input?: SetScheduleInput,
  ) => Effect.Effect<RemoveScheduleResult, ScheduleManagerError>;
};

import {
  defaultScheduleRunTimeoutMilliseconds,
  type RunScheduleInput,
  defaultSyncSchedule,
  orderScheduleWeekdays,
  type RemoveScheduleResult,
  type ScheduleChange,
  type ScheduleReconciliation,
  type ScheduleSnapshot,
  type ScheduleState,
  type ScheduleStatus,
  type SetScheduleInput,
  type SyncSchedule,
} from "./schedule-manager.types.ts";
import { windowsCalendar } from "./windows-schedule.ts";
import { scheduleCommand } from "./schedule-command.ts";

const validLocalTime = /^([01]\d|2[0-3]):[0-5]\d$/u;

export const validateSchedule = (
  schedule: SyncSchedule,
): Effect.Effect<SyncSchedule, InvalidScheduleError> => {
  if (schedule.kind === "custom") {
    if (
      schedule.expression.trim() !== schedule.expression
      || schedule.expression.length === 0
      || /[\n\r\0]/u.test(schedule.expression)
    ) {
      return Effect.fail(new InvalidScheduleError({
        field: "expression",
        message: "custom calendar expression must be non-empty and single-line",
      }));
    }
    if (schedule.timezone === undefined) return Effect.succeed(schedule);
    if (
      schedule.timezone.trim() !== schedule.timezone
      || schedule.timezone.length === 0
      || /[\n\r\0]/u.test(schedule.timezone)
    ) {
      return Effect.fail(new InvalidScheduleError({
        field: "timezone",
        message: "timezone must be a non-empty IANA timezone name",
      }));
    }
    try {
      const timezone = new Intl.DateTimeFormat("en-US", { timeZone: schedule.timezone }).resolvedOptions().timeZone;
      if (/^[+-]/u.test(timezone)) throw new RangeError("numeric offsets are not IANA timezone names");
      return Effect.succeed({ ...schedule, timezone });
    } catch {
      return Effect.fail(new InvalidScheduleError({
        field: "timezone",
        message: `unsupported IANA timezone: ${schedule.timezone}`,
      }));
    }
  }
  if (!validLocalTime.test(schedule.localTime)) {
    return Effect.fail(new InvalidScheduleError({
      field: "localTime",
      message: "local time must use 24-hour HH:mm format",
    }));
  }
  if (schedule.kind === "weekly") {
    if (schedule.weekdays.length === 0) {
      return Effect.fail(new InvalidScheduleError({
        field: "weekdays",
        message: "weekly schedule must declare at least one weekday",
      }));
    }
    schedule = { ...schedule, weekdays: orderScheduleWeekdays(schedule.weekdays) };
  }
  if (schedule.timezone === undefined) return Effect.succeed(schedule);
  if (
    schedule.timezone.trim() !== schedule.timezone
    || schedule.timezone.length === 0
    || /[\n\r\0]/u.test(schedule.timezone)
  ) {
    return Effect.fail(new InvalidScheduleError({
      field: "timezone",
      message: "timezone must be a non-empty IANA timezone name",
    }));
  }
  try {
    const timezone = new Intl.DateTimeFormat("en-US", { timeZone: schedule.timezone }).resolvedOptions().timeZone;
      if (/^[+-]/u.test(timezone)) throw new RangeError("numeric offsets are not IANA timezone names");
      return Effect.succeed({ ...schedule, timezone });
  } catch {
    return Effect.fail(new InvalidScheduleError({
      field: "timezone",
      message: `unsupported IANA timezone: ${schedule.timezone}`,
    }));
  }
};

export const calendarFor = (
  platform: MachinePlatform,
  schedule: SyncSchedule,
): Effect.Effect<SchedulerCalendar, ScheduleManagerError> => {
  switch (platform) {
    case "linux":
      return Effect.succeed(linuxCalendar(schedule));
    case "macos":
      return macosCalendar(schedule);
    case "windows":
      return windowsCalendar(schedule);
  }
};

const stateOf = (inspection: SchedulerInspection): ScheduleState => {
  if (!inspection.installed) return "not-installed";
  if (!inspection.enabled) return "disabled";
  if (inspection.timezoneChangedSinceBoot) return "timezone-changed";
  // Undefined means the backend cannot observe runtime state, not "stopped".
  // Checked before drift: a stopped job must never look like one the
  // reconciler may re-render and thereby restart.
  if (inspection.active === false) return "inactive";
  if ((inspection.overrides?.length ?? 0) > 0) return "overridden";
  return inspection.matches ? "current" : "drifted";
};

const disabledOutsideCanonfig = (what: string): string =>
  `automation disabled outside Canonfig: the native job ${what}, so scheduled synchronization will not run. Run \`canonfig schedule set\` to restore it, or \`canonfig schedule remove\` to confirm manual operation.`;

const lingerUser = (): string => {
  try {
    return userInfo().username;
  } catch {
    return "$USER";
  }
};

const macosTimezoneRecovery =
  "the macOS time zone changed after boot; launchd may retain the old zone even if the job is reinstalled. Reboot the Mac, sign in to the graphical session, then check `canonfig schedule status` before relying on scheduled runs";

const windowsLoggedOnOnlyWarning =
  "the Task Scheduler task uses an interactive logon, so it only runs while you are logged on to Windows; a run due while you are logged off or the machine is off is skipped, not caught up";

/**
 * Task Scheduler may start a trigger a little late; a run due within this
 * window is not yet reported as missed.
 */
const missedRunGraceMilliseconds = 5 * 60 * 1000;

/**
 * The most recent due start a logged-on-only Windows task did not make: the
 * calendar selected it after the task was registered and after its last start.
 * Undefined when no run was missed or the scheduler cannot say, such as a task
 * from an earlier release that never ran and records no registration time.
 */
const missedLoggedOnRun = (
  schedule: SyncSchedule,
  inspection: SchedulerInspection,
): string | undefined => {
  if (inspection.runsOnlyWhileLoggedOn !== true) return undefined;
  const due = previousScheduledRun(schedule, Date.now() - missedRunGraceMilliseconds);
  const known = [inspection.lastStartedAt, inspection.registeredAt]
    .flatMap((value) => value === undefined ? [] : [Date.parse(value)])
    .filter((value) => !Number.isNaN(value));
  if (due === undefined || known.length === 0) return undefined;
  return Date.parse(due) > Math.max(...known) ? due : undefined;
};

const bindingRepair = (schedule: SyncSchedule, customExecutable: boolean): string => {
  if (!customExecutable) return "Manually run `canonfig sync --apply` from the current installation to repair it; do not wait for the scheduled job to repair itself";
  if (schedule.kind === "custom") return "Manually choose a supported daily or weekly calendar with `canonfig schedule set <calendar>` and omit --executable to clear the stale custom binding; the CLI cannot recreate a custom calendar";
  const calendar = schedule.kind === "daily" ? `daily@${schedule.localTime}`
    : `weekly:${schedule.weekdays.join(",")}@${schedule.localTime}`;
  const timezone = schedule.timezone === undefined ? "" : ` --timezone ${schedule.timezone}`;
  return `The selected custom executable is also unavailable. Restore it, or manually run \`canonfig schedule set ${calendar}${timezone}\` from the current installation, without --executable. This keeps the selected calendar and clears the stale custom executable; sync --apply alone would reuse it`;
};

/** The effective state of the native job with what it means for the user. */
const statusFrom = (
  schedule: SyncSchedule,
  definition: RenderedSchedulerJob,
  inspection: SchedulerInspection,
  customCommand?: InstalledSchedulerCommand,
): Effect.Effect<ScheduleStatus> => Effect.gen(function*() {
  const bindingChecked = inspection.installed && inspection.bindingInspected === true;
  const bindingProblem = bindingChecked
    ? yield* Effect.promise(() => installedBindingProblem(inspection.installedCommand)) : undefined;
  const customProblem = customCommand === undefined ? undefined
    : yield* Effect.promise(() => installedBindingProblem(customCommand));
  const nativeState = stateOf(inspection);
  const state = bindingProblem?.kind === "missing" && (nativeState === "current" || nativeState === "drifted")
    ? "drifted" : nativeState;
  const drift = state === "drifted"
    ? bindingProblem?.kind === "missing" || inspection.calendarMatches === true ? "binding" as const : "calendar" as const
    : undefined;
  const nextRun = state === "current"
    ? nextScheduledRun(schedule) ?? inspection.nextElapse
    : undefined;
  const detail = (() => {
    switch (state) {
      case "not-installed":
        return disabledOutsideCanonfig("is missing");
      case "disabled":
        return disabledOutsideCanonfig("is disabled");
      case "inactive":
        return disabledOutsideCanonfig("is installed but stopped");
      case "overridden":
        return `a native override changes the Canonfig job (${inspection.overrides!.join(", ")}); `
          + `the effective calendar is ${inspection.effectiveCalendar ?? "unknown"}. Remove the override and run \`systemctl --user daemon-reload\`, or run \`canonfig schedule remove\` and manage the job yourself.`;
      case "timezone-changed":
        return macosTimezoneRecovery;
      case "drifted":
        return drift === "binding"
          ? `${bindingProblem?.message ?? (bindingChecked
            ? "the calendar is unchanged and the installed runtime/entrypoint files are available, but the binding differs from this Canonfig build"
            : "the installed binding differs and its runtime/entrypoint availability is unverified")}. ${bindingRepair(schedule, customProblem?.kind === "missing")}`
          : "the native job was changed outside Canonfig; the next `canonfig sync --apply` or `canonfig schedule set` restores the selected calendar";
      case "current":
        return nextRun === undefined
          ? "the native job is installed and armed"
          : `the native job is installed and armed; next run ${nextRun}`;
    }
  })();
  const gap = daylightSavingGapWarning(schedule, definition.platform);
  const missedRun = state === "current" ? missedLoggedOnRun(schedule, inspection) : undefined;
  const warnings = [
    ...(bindingProblem?.kind === "unverified" ? [bindingProblem.message] : []),
    ...(gap === undefined ? [] : [gap]),
    ...(definition.platform === "linux" && inspection.lingering === false
      ? [`the systemd user manager stops when you log out (Linger=no), so the job only runs while you are logged in; run \`loginctl enable-linger ${lingerUser()}\` to run it while logged out`]
      : []),
    ...(definition.platform === "windows" && inspection.runsOnlyWhileLoggedOn === true
      ? [windowsLoggedOnOnlyWarning]
      : []),
    ...(missedRun === undefined
      ? []
      : [`the scheduled run at ${missedRun} did not start (last start ${inspection.lastStartedAt ?? "never"}): the cause is not established from task history. It may have been skipped because no user was logged on, the machine was off, or native task conditions prevented it; skipped runs are not caught up. Run \`canonfig sync --apply\` now, and stay logged on at the scheduled time`]),
    ...(inspection.timezoneChangedSinceBoot && state !== "timezone-changed"
      ? [macosTimezoneRecovery]
      : []),
  ];
  return {
    state,
    bindingUsable: !bindingChecked || bindingProblem?.kind === "unverified" ? undefined : bindingProblem === undefined,
    generation: inspection.generation,
    installedAt: inspection.installedAt,
    platform: definition.platform,
    schedule,
    definition,
    detail,
    drift,
    timezone: resolvedScheduleTimezone(schedule),
    nextRun,
    overrides: inspection.overrides,
    effectiveCalendar: inspection.effectiveCalendar,
    lastNativeRun: inspection.lastResult,
    lingering: inspection.lingering,
    runsOnlyWhileLoggedOn: inspection.runsOnlyWhileLoggedOn,
    missedRun,
    warnings,
  };
});

export const snapshotsEqual = (
  left: ScheduleSnapshot,
  right: ScheduleSnapshot,
): boolean => {
  const comparable = (snapshot: ScheduleSnapshot): ScheduleSnapshot => {
    if (snapshot.platform !== "windows" || snapshot.state !== "present" || snapshot.native === undefined) return snapshot;
    const xml = Buffer.from(snapshot.native, "base64").toString("utf8");
    // Registration is intentionally renewed on restore. Ignore only its date
    // and our public nonce; execution settings and operator metadata stay exact.
    const native = xml.replace(/<RegistrationInfo(?:\s[^>]*)?>([\s\S]*?)<\/RegistrationInfo>/u, (registration: string, body: string) => {
      const source = /<Source(?:\s[^>]*)?>([\s\S]*?)<\/Source>/u.exec(body)?.[1] ?? "Canonfig";
      const stableSource = source.replace(/\s*\[canonfig-generation:[a-f0-9]+\]/gu, "").trim();
      const stableBody = body.replace(/<(Date|Source)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gu, "")
        .replace(/<(?:Date|Source)\s*\/>/gu, "").replace(/>\s+</gu, "><").trim();
      const opening = registration.slice(0, registration.indexOf(">") + 1);
      if (opening === "<RegistrationInfo>" && stableBody === "" && stableSource === "Canonfig") {
        return "";
      }
      return `${opening}${stableBody}<Source>${stableSource}</Source></RegistrationInfo>`;
    });
    return { ...snapshot, native };
  };
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right));
};

export const makeScheduleManager = (): Effect.Effect<ScheduleManagerService, never, MachineState> =>
  Effect.gen(function*() {
      const machine = yield* MachineState;
      const mutationLock = yield* Semaphore.make(1);
      const verifyCustomExecutable = (
        rawPath: string, toolDirectory?: string,
      ): Effect.Effect<void, ScheduleManagerError> =>
        Effect.gen(function*() {
          // A custom --executable may be an npm wrapper with an env-based
          // shebang. Probe it under the same bounded PATH rendered into the
          // native unit before claiming success. The runtime's own directory
          // is included so user-managed Node installations keep working;
          // shell startup state is still excluded.
          // Windows is skipped: Task Scheduler launches absolute PE paths
          // with the user environment, so no PATH-resolved interpreter
          // stands between the unit and its runtime. Canonfig requires
          // Node >= 24 (engines).
          const probed = yield* machine.normalizePath({ path: rawPath });
          if (probed.platform === "windows") return;
          const nativePath = schedulerSearchPath(probed.absolute, toolDirectory).join(":");
          const probe = yield* machine.runProcess({
            executable: probed,
            arguments: ["--version"],
            environment: [{ name: "PATH", value: nativePath }],
            timeoutMilliseconds: 10_000,
            maximumOutputBytes: 64 * 1024,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (probe === null || probe.exitCode !== 0) {
            const detail = probe === null
              ? "did not start"
              : `exited with code ${probe.exitCode}`;
            return yield* new ScheduleHumanActionRequiredError({
              action: "install a scheduled sync whose executable runs under the native scheduler",
              recovery:
                `The custom executable ${probed.absolute} ${detail} with PATH=${nativePath} (native scheduler environment, Node >= 24 required). Retry without --executable to pin the running interpreter (${process.execPath} ${process.version}), or install Node >= 24 where the scheduler can see it.`,
            });
          }
        });

      const definition = Effect.fn("ScheduleManager.definition")(
        function*(input: SetScheduleInput = {}): Effect.fn.Return<
          {
            readonly schedule: SyncSchedule;
            readonly definition: RenderedSchedulerJob;
            readonly command: InstalledSchedulerCommand;
          },
          ScheduleManagerError
        > {
          const schedule = yield* validateSchedule(input.schedule ?? defaultSyncSchedule);
          const command = scheduleCommand(input.executable);
          const executable = yield* machine.normalizePath({ path: command.executable });
          const calendar = yield* calendarFor(executable.platform, schedule);
          const rendered = yield* machine.renderSchedulerJob({
            name: "canonfig-sync",
            toolDirectory: input.toolDirectory,
            description: "Canonfig follower synchronization",
            executable,
            arguments: command.arguments,
            calendar,
          });
          return { schedule, definition: rendered, command: { ...command, executable: executable.absolute,
            searchPath: schedulerSearchPath(executable.absolute, input.toolDirectory),
          } };
        },
      );

      const inspect = Effect.fn("ScheduleManager.inspect")(
        function*(input: SetScheduleInput = {}): Effect.fn.Return<
          ScheduleStatus,
          ScheduleManagerError
        > {
          const desired = yield* definition(input);
          const inspection = yield* machine.inspectSchedulerJob(desired.definition);
          return yield* statusFrom(desired.schedule, desired.definition, inspection, input.executable === undefined ? undefined : desired.command);
        },
      );

      const run = Effect.fn("ScheduleManager.run")(function*(input: RunScheduleInput = {}) {
        const timeoutMilliseconds = input.timeoutMilliseconds ?? defaultScheduleRunTimeoutMilliseconds;
        if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0) {
          return yield* new InvalidScheduleError({
            field: "timeoutMilliseconds", message: "schedule run timeout must be a positive safe integer",
          });
        }
        const status = yield* inspect(input);
        if (status.state !== "current") {
          return yield* new ScheduleHumanActionRequiredError({
            action: "start the installed Canonfig synchronization job",
            recovery: `The job is ${status.state}. ${status.detail} Run \`canonfig schedule set\` with the chosen calendar to restore it before retrying.`,
          });
        }
        const repository = yield* StateRepository;
        const startedAt = yield* Clock.currentTimeMillis;
        // Records that exist before the start request are never this run, even one
        // stamped in the same millisecond.
        const earlier = new Set((yield* repository.listScheduledInvocations()).map((entry) => entry.id));
        const wait = Effect.gen(function*() {
          yield* machine.startSchedulerJob(status.definition);
          // Keep following the first new invocation, even when another finishes first.
          // A Fleet Update hands the run to a replacement process: follow that one next.
          let invocationId: string | undefined;
          let handedOffAt: number | undefined;
          return yield* repository.listScheduledInvocations().pipe(
            Effect.map((invocations) => {
              // A handoff and its replacement can both be in this list, so keep
              // looking in it after each handoff rather than waiting for the next poll.
              for (;;) {
                const invocation = invocationId === undefined
                  ? invocations.find((entry) =>
                    !earlier.has(entry.id)
                    && Date.parse(entry.startedAt) >= (handedOffAt ?? startedAt)
                    && (handedOffAt !== undefined || status.generation === undefined || entry.generation === status.generation)
                  )
                  : invocations.find((entry) => entry.id === invocationId);
                if (invocation === undefined) return undefined;
                if (invocation._tag === "Completed" && invocation.restarted === true) {
                  earlier.add(invocation.id);
                  handedOffAt = Date.parse(invocation.startedAt);
                  invocationId = undefined;
                  continue;
                }
                invocationId = invocation.id;
                return invocation._tag === "Running" ? undefined : invocation;
              }
            }),
            Effect.repeat({
              schedule: Schedule.spaced(1_000),
              until: (invocation): invocation is Exclude<ScheduledInvocation, { readonly _tag: "Running" }> =>
                invocation !== undefined,
            }),
          );
        });
        return yield* wait.pipe(Effect.timeoutOrElse({
          duration: timeoutMilliseconds,
          orElse: () => Effect.fail(new ScheduleRunTimeoutError({
            message: `Timed out after ${timeoutMilliseconds} ms waiting for the native synchronization job. The job may still be running; check \`canonfig schedule status\` and \`canonfig status\`.`,
          })),
        }));
      });

      const snapshot = Effect.fn("ScheduleManager.snapshot")(
        function*(input: SetScheduleInput = {}): Effect.fn.Return<
          ScheduleSnapshot,
          ScheduleManagerError
        > {
          const desired = yield* definition(input);
          return yield* machine.snapshotSchedulerJob(desired.definition);
        },
      );

      const restore = Effect.fn("ScheduleManager.restore")(
        function*(
          input: SetScheduleInput | undefined,
          prior: ScheduleSnapshot,
        ): Effect.fn.Return<void, ScheduleManagerError> {
          yield* Effect.gen(function*() {
            const desired = yield* definition(input ?? {});
            if (
              prior.platform !== desired.definition.platform
              || prior.mechanism !== desired.definition.mechanism
              || prior.serviceName !== desired.definition.serviceName
            ) {
              return yield* new ScheduleVerificationError({
                operation: "restore",
                state: "invalid-snapshot",
                message: "native scheduler snapshot does not belong to this schedule",
              });
            }
            yield* machine.restoreSchedulerJob(desired.definition, prior);
            const after = yield* machine.snapshotSchedulerJob(desired.definition);
            if (!snapshotsEqual(after, prior)) {
              return yield* new ScheduleVerificationError({
                operation: "restore",
                state: after.state,
                message: "native scheduler did not restore its exact prior state",
              });
            }
          }).pipe(mutationLock.withPermits(1));
        },
      );

      const applySchedulerState = (
        input: SetScheduleInput,
        options: { readonly allowRestoreDisabled: boolean },
      ): Effect.Effect<
        | { readonly outcome: "unchanged" | "installed" | "updated" | "left-as-is"; readonly status: ScheduleStatus },
        ScheduleManagerError
      > =>
        Effect.gen(function*() {
          const desired = yield* definition(input);
          const inspection = yield* machine.inspectSchedulerJob(desired.definition);
          const before = yield* statusFrom(
            desired.schedule,
            desired.definition,
            inspection,
            input.executable === undefined ? undefined : desired.command,
          );
          if (!options.allowRestoreDisabled) {
            if (before.state === "current") return { outcome: "unchanged" as const, status: before };
            if (before.state !== "drifted") return { outcome: "left-as-is" as const, status: before };
          } else {
            if (inspection.timezoneChangedSinceBoot) {
              return yield* new ScheduleHumanActionRequiredError({
                action: "arm the macOS schedule after a timezone change",
                recovery: macosTimezoneRecovery,
              });
            }
            if (before.state === "current") return { outcome: "unchanged" as const, status: before };
            // Rewriting the unit cannot undo a drop-in: the job would stay
            // overridden while the command claimed success.
            if (before.state === "overridden") {
              return yield* new ScheduleHumanActionRequiredError({
                action: "install the Canonfig scheduled synchronization",
                recovery: before.detail,
              });
            }
          }
          yield* machine.installSchedulerJob(desired.definition);
          const after = yield* statusFrom(
            desired.schedule,
            desired.definition,
            yield* machine.inspectSchedulerJob(desired.definition),
            input.executable === undefined ? undefined : desired.command,
          );
          if (after.state !== "current") {
            return yield* new ScheduleVerificationError({
              operation: before.state === "not-installed" ? "install" : "update",
              state: after.state,
              message: `native scheduler did not converge to the requested definition: ${after.detail}`,
            });
          }
          return {
            outcome: before.state === "not-installed" ? "installed" as const : "updated" as const,
            status: after,
          };
        }).pipe(mutationLock.withPermits(1));

      const upsert = Effect.fn("ScheduleManager.upsert")(
        function*(input: SetScheduleInput = {}): Effect.fn.Return<
          ScheduleChange,
          ScheduleManagerError
        > {
          if (input.executable !== undefined) {
            yield* verifyCustomExecutable(input.executable, input.toolDirectory);
          }
          // A stopped, disabled, or deleted job is restored here: an explicit
          // install is the user's decision, unlike the post-apply reconciler.
          const applied = yield* applySchedulerState(input, { allowRestoreDisabled: true });
          return {
            change: applied.outcome === "left-as-is" ? "unchanged" : applied.outcome,
            status: applied.status,
          };
        },
      );

      /**
       * The post-apply reconciler. It re-renders drift in a job that is armed,
       * and leaves anything the user did outside Canonfig as is: a deleted,
       * disabled, stopped, or overridden job is reported, never recreated or
       * re-enabled behind the user's back.
       */
      const reconcile = Effect.fn("ScheduleManager.reconcile")(
        function*(input: SetScheduleInput = {}): Effect.fn.Return<
          ScheduleReconciliation,
          ScheduleManagerError
        > {
          if (input.executable !== undefined) {
            const before = yield* inspect(input);
            if (before.state === "current") return { action: "unchanged", status: before };
            if (before.state !== "drifted") return { action: "left-as-is", status: before };
            yield* verifyCustomExecutable(input.executable, input.toolDirectory);
          }
          // Re-verify inside the serialized critical section right before
          // installing so an out-of-band disable, stop, override, or removal
          // cannot be silently undone by a TOCTOU race.
          const applied = yield* applySchedulerState(input, { allowRestoreDisabled: false });
          return {
            action: applied.outcome === "installed" ? "updated" : applied.outcome,
            status: applied.status,
          };
        },
      );

      const remove = Effect.fn("ScheduleManager.remove")(
        function*(input: SetScheduleInput = {}): Effect.fn.Return<
          { readonly change: "removed" | "unchanged" },
          ScheduleManagerError
        > {
          return yield* Effect.gen(function*() {
            const desired = yield* definition(input);
            const before = yield* machine.inspectSchedulerJob(desired.definition);
            if (!before.installed) return { change: "unchanged" as const };
            yield* machine.removeSchedulerJob(desired.definition);
            const after = yield* machine.inspectSchedulerJob(desired.definition);
            if (after.installed) {
              return yield* new ScheduleVerificationError({
                operation: "remove",
                state: stateOf(after),
                message: "native scheduler still reports the schedule as installed",
              });
            }
            return { change: "removed" as const };
          }).pipe(mutationLock.withPermits(1));
        },
      );

      return {
        run,
        install: upsert,
        inspect,
        snapshot,
        restore,
        update: upsert,
        reconcile,
        status: inspect,
        remove,
      };
    });
