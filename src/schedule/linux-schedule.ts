import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix } from "node:path";
import { Effect, Schema } from "effect";
import type { FollowerId } from "../domain/brand.ts";
import { TransportPublishedResourceSchema } from "../enrollment/enrollment.types.ts";
import { schedulerSearchPath } from "../machine/installed-scheduler-command.ts";
import { linuxMachineStateLayer } from "../machine/linux.layer.ts";
import { MachineState } from "../machine/machine-state.service.ts";
import type { SchedulerCalendar } from "../machine/machine-state.types.ts";
import { StateRepository } from "../state/state-repository.service.ts";
import { selectToolRecipe } from "../synchronization/resource-plans.ts";
import { resolveInstallerInvocation, toolInstallMethods } from "../synchronization/tool-installer.ts";
import { scheduleCommand } from "./schedule-command.ts";
import { InvalidScheduleError, ScheduleHumanActionRequiredError } from "./schedule-manager.errors.ts";
import { toolDirectoryError, type SetScheduleInput, type SyncSchedule } from "./schedule-manager.types.ts";

export const linuxCalendar = (schedule: SyncSchedule): SchedulerCalendar => {
  if (schedule.kind === "daily") {
    return {
      kind: "daily",
      localTime: schedule.localTime,
      timezone: schedule.timezone,
    };
  }
  if (schedule.kind === "weekly") {
    return {
      kind: "weekly",
      weekdays: schedule.weekdays,
      localTime: schedule.localTime,
      timezone: schedule.timezone,
    };
  }
  return {
    kind: "systemd-on-calendar",
    expression: schedule.expression,
    timezone: schedule.timezone,
  };
};

// The signed resources retain verification commands, which the local projection omits.
const appliedResources = Schema.fromJsonString(Schema.Struct({
  resources: Schema.Array(TransportPublishedResourceSchema),
}));

export const checkScheduleTools = Effect.fn("Schedule.checkTools")(function*(
  follower: FollowerId, input: SetScheduleInput,
) {
  const interactive = yield* MachineState;
  const { home } = yield* interactive.userDirectories();
  const directory = input.toolDirectory;
  if (directory !== undefined) {
    const message = home.platform !== "linux" ? "A scheduled tool directory is only supported on Linux." : toolDirectoryError(directory);
    if (message) return yield* new InvalidScheduleError({ field: "toolDirectory", message });
    const searchable = yield* Effect.promise(() => access(directory, constants.X_OK)
      .then(() => stat(directory)).then((entry) => entry.isDirectory()).catch(() => false));
    if (!searchable) return yield* new InvalidScheduleError({
      field: "toolDirectory", message: `Choose an existing, searchable tool directory. Cannot use ${directory}.`,
    });
  }
  if (home.platform !== "linux") return;
  const repository = yield* StateRepository;
  const last = yield* repository.latestCompletedRun(follower);
  if (!last) return;
  const revision = yield* repository.getRevision(last.revision);
  const { resources } = yield* Schema.decodeUnknownEffect(appliedResources)(revision.canonicalBytes).pipe(
    Effect.mapError(() => new ScheduleHumanActionRequiredError({
      action: "check scheduled tools", recovery: "Cannot read the last profile revision. Apply the profile again before scheduling.",
    })),
  );
  const executable = yield* interactive.normalizePath({ path: scheduleCommand(input.executable).executable });
  const path = schedulerSearchPath(executable.absolute, directory).join(":");
  // Use the installer destinations of a fresh scheduled process, without
  // inheriting interactive PREFIX, XDG_BIN_HOME or package manager settings.
  const timer = yield* MachineState.pipe(Effect.provide(linuxMachineStateLayer({
    environment: [{ name: "HOME", value: home.absolute }, { name: "PATH", value: path }],
    runtimeExecutable: executable.absolute,
  })));
  for (const { spec, target, verify } of resources) {
    if (spec.kind !== "tool") continue;
    if (!spec.agentInstall && spec.recipes.length > 0 && !spec.recipes.some((recipe) => recipe.platform === "linux")) continue;
    const recipe = selectToolRecipe({ ...spec, loginRequired: spec.login?.required ?? false }, "linux");
    const tool = verify.method === "executable-present" ? verify.executable : target;
    // Sync observes a managed binary at its artifact path. Only an independent verifier needs PATH.
    const names = new Set<string>();
    if (recipe?.method !== "binary" || verify.method === "executable-present") names.add(tool);
    if (verify.method === "command" && verify.command[0]) names.add(verify.command[0]);
    const methods = toolInstallMethods(spec.recipes);
    const installMethods = yield* methods.pipe(Effect.provideService(MachineState, timer));
    for (const name of names) {
      if (name.includes("/") || name.includes("\\") || recipe?.method === "binary" && name === recipe.package) continue;
      const available = yield* timer.findExecutable({ name, installMethods }).pipe(Effect.isSuccess);
      if (available) continue;
      const found = yield* interactive.findExecutable({ name, installMethods: yield* methods }).pipe(Effect.option);
      const action = `The Linux timer cannot find ${name} (tool ${spec.toolId}) with PATH=${path}`;
      if (found._tag === "Some") {
        const location = found.value.path.absolute;
        return yield* new ScheduleHumanActionRequiredError({
          action, recovery: `This session finds ${location}. Review ${posix.dirname(location)} and add it as the scheduled tool directory (--tool-dir) if you trust its contents.`,
        });
      }
      if (name === tool && recipe && recipe.method !== "source" && recipe.method !== "binary") {
        const installer = yield* resolveInstallerInvocation(recipe.method).pipe(
          Effect.provideService(MachineState, timer), Effect.result,
        );
        if (installer._tag === "Success") continue;
        const missing = installer.failure._tag === "ExecutableNotFoundError" ? installer.failure.executable : recipe.method;
        return yield* new ScheduleHumanActionRequiredError({
          action, recovery: `The ${recipe.method} recipe needs ${missing}, which is unavailable. Install ${name} in a trusted directory and add it to the schedule, or choose a recipe supported on this machine.`,
        });
      }
      return yield* new ScheduleHumanActionRequiredError({
        action, recovery: `Install ${name} in a trusted directory and add it to the schedule.`,
      });
    }
  }
});
