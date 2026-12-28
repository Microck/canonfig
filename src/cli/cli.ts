import type { ShieldInput } from "./shield.ts";
import type { HistoryRequest } from "../gui/contract/history.ts";
import { BackupInspection, type BackupRequest } from "../backup/backup.types.ts";
import { fileURLToPath } from "node:url";

import { Effect, Match, Schema } from "effect";

import type { FollowerId, GroupName, ProfileRevisionId } from "../domain/brand.ts";
import type { AgentPolicy } from "../domain/identity.ts";
import type { ToolUpdateInput } from "../domain/recipe-versions.ts";
import type { EnrollmentInvitationGrant } from "../enrollment/enrollment.types.ts";
import type { GuiQueriesService } from "../gui/queries.ts";
import { runGui } from "../gui/server.ts";
import type { MachineState } from "../machine/machine-state.service.ts";
import type { LocalPreservationChange } from "../projection/authoring.ts";
import type { TargetId } from "../projection/model.ts";
import { noninteractiveArguments, scanGlobalTokens, staticCommandNames } from "../runtime/command-routing.ts";
import {
  finishFleetSync,
  prepareFleetSync,
  restartFleetSync,
  type FleetSyncStart,
} from "../runtime/follower-fleet-update.ts";
import type { ResolvedScheduleInput } from "../schedule/schedule-manager.types.ts";
import type { StateRepository } from "../state/state-repository.service.ts";
import { CurrentSyncProgress, describeSyncProgress, SyncProgress } from "../synchronization/sync-progress.ts";
import type { FollowerAgentHarnessConfiguration } from "../synchronization/follower-sync-config.ts";
import {
  CliExitCode,
  exitCodeForFailure,
  type CliExitCode as CliExitCodeValue,
} from "./exit-codes.ts";
import type {
  FollowerCommandsService,
  SynchronizationExecution,
} from "./follower-commands.ts";
import { helpOrVersion, type HelpOrVersionOutcome } from "./help.ts";
import { evaluateCommand, invalid } from "./parse.ts";
import {
  renderCliResult,
  renderUsageFailure,
  type CliOutputFormat,
} from "./render.ts";
import type { SetupCommandsService, SetupImportRequest } from "./setup-commands.ts";
import {
  CliCommandFailure,
  type CliPayload,
  type SourceCommandsService,
} from "./source-commands.ts";

export interface CliCommandHandlers {
  readonly source: SourceCommandsService;
  readonly follower: FollowerCommandsService;
  readonly setup: SetupCommandsService;
}

export interface RuntimeCliCommands extends CliCommandHandlers {
  readonly queries: GuiQueriesService;
}

export type CliCommand =
  | { readonly _tag: "Shield"; readonly input: ShieldInput }
  | { readonly _tag: "History"; readonly request: HistoryRequest }
  | { readonly _tag: "Backup"; readonly request: BackupRequest }
  | { readonly _tag: "Ui"; readonly port: number; readonly open: boolean; readonly host: string; readonly origin: string | undefined }
  | { readonly _tag: "SourceInit" }
  | {
    readonly _tag: "SourceScan";
    /** Insert the reviewed tool entries into canonfig.jsonc. */
    readonly write: boolean;
  }
  | { readonly _tag: "ToolsCheck"; readonly names: ReadonlyArray<string> }
  | { readonly _tag: "ToolsUpdate"; readonly names: ReadonlyArray<string>; readonly apply: boolean }
  | { readonly _tag: "SourceImportSkill"; readonly file: string; readonly reviewedDigest?: string }
  | { readonly _tag: "LocalSkillExport"; readonly name: string; readonly output: string }
  | { readonly _tag: "LocalSkillCompare"; readonly name: string }
  | { readonly _tag: "SourcePreview" }
  | { readonly _tag: "SourcePublish"; readonly reviewer: string; readonly reviewedDigest?: string }
  | {
    readonly _tag: "SourceServe";
    readonly hostname: "127.0.0.1" | "::1" | "tailnet";
    readonly port: number;
  }
  | {
    readonly _tag: "SourceServiceInstall";
    readonly hostname: "127.0.0.1" | "::1" | "tailnet";
    readonly port: number;
  }
  | { readonly _tag: "SourceServiceStatus" }
  | { readonly _tag: "SourceServiceRemove" }
  | {
    readonly _tag: "SourceInvite";
    readonly endpoint: string;
    readonly expiresInMilliseconds: number;
    readonly groups: ReadonlyArray<typeof GroupName.Type>;
    readonly outputPath: string;
    readonly timeoutMilliseconds: number;
  }
  | { readonly _tag: "SourceRevoke"; readonly follower: typeof FollowerId.Type }
  | { readonly _tag: "SourceUpdate"; readonly apply: boolean }
  | { readonly _tag: "SourceUpdateStatus" }
  | { readonly _tag: "SourceUpdateStop"; readonly apply: boolean }
  | {
    readonly _tag: "FollowerEnroll";
    readonly invitation: EnrollmentInvitationGrant;
    readonly followerName: string;
    readonly timeoutMilliseconds?: number | undefined;
    /** Replace a completed enrollment instead of refusing. */
    readonly replace: boolean;
  }
  | { readonly _tag: "FollowerUnenroll" }
  | {
    readonly _tag: "Synchronize";
    readonly mode: "plan" | "apply";
    readonly expectedPlanDigest?: string | undefined;
    readonly noInput: boolean;
    /** Only the rendered native job passes this; it keys the fire evidence. */
    readonly scheduled: boolean;
    /** Take over harness surfaces without a takeover snapshot. */
    readonly noBackup: boolean;
    /** With `--plan`: write private append-local adoption reviews. */
    readonly reviewLocal: boolean;
  }
  /** Apply the Canonical Folder after each change, until interrupted. */
  | { readonly _tag: "Watch" }
  | { readonly _tag: "WatchEnable" }
  | { readonly _tag: "WatchDisable" }
  | { readonly _tag: "WatchStatus" }
  | { readonly _tag: "Restore"; readonly snapshot?: string | undefined }
  | {
    readonly _tag: "Export";
    readonly output?: string | undefined;
    readonly includeHarnesses: boolean;
    readonly force: boolean;
  }
  | {
    readonly _tag: "Import";
    readonly archive: string;
    readonly dryRun: boolean;
    readonly replace: boolean;
    readonly expectKey: string | undefined;
  }
  | {
    readonly _tag: "Harnesses";
    readonly change?: { readonly action: "include" | "exclude"; readonly harness: TargetId } | undefined;
  }
  | { readonly _tag: "LocalPreservation"; readonly change?: LocalPreservationChange }
  | { readonly _tag: "Status"; readonly follower?: typeof FollowerId.Type | undefined }
  | {
    readonly _tag: "Doctor";
    readonly noInput: boolean;
    readonly timeoutMilliseconds: number;
  }
  | {
    readonly _tag: "TunnelConfigure";
    readonly invitationPath: string;
    readonly sshHost: string;
    readonly sshPort: number;
    readonly sshUser: string;
    readonly sshHostKeyPath: string;
    readonly sshExecutable?: string | undefined;
    readonly sshArguments: ReadonlyArray<string>;
    readonly timeoutMilliseconds: number;
  }
  | { readonly _tag: "TunnelStatus" }
  | { readonly _tag: "TunnelRemove" }
  | {
    readonly _tag: "SetupPlan";
    readonly role: string;
    readonly scope?: string | undefined;
    readonly files: ReadonlyArray<string>;
    readonly intent?: string | undefined;
    /** `--harness` values; undefined keeps the detected or already listed harnesses. */
    readonly harnesses?: ReadonlyArray<string> | undefined;
    readonly imports: SetupImportRequest;
  }
  | { readonly _tag: "SetupApply"; readonly planDigest?: string | undefined }
  | { readonly _tag: "SetupStatus" }
  | { readonly _tag: "ProfileList" }
  | {
    readonly _tag: "ProfileShow";
    readonly revision: typeof ProfileRevisionId.Type;
  }
  | { readonly _tag: "AgentPolicyGet" }
  | { readonly _tag: "AgentPolicySet"; readonly policy: typeof AgentPolicy.Type }
  | { readonly _tag: "AgentHarnessGet" }
  | {
    readonly _tag: "AgentHarnessSet";
    readonly configuration: FollowerAgentHarnessConfiguration;
  }
  | ({ readonly _tag: "ScheduleSet" } & ResolvedScheduleInput)
  | { readonly _tag: "ScheduleSetDefault"; readonly toolDirectory?: string | undefined }
  | { readonly _tag: "ScheduleStatus" }
  | { readonly _tag: "ScheduleRun"; readonly timeoutMilliseconds: number }
  | { readonly _tag: "ScheduleRemove" };

export type CliOutcome =
  | HelpOrVersionOutcome
  | {
    readonly _tag: "Command";
    readonly command: CliCommand;
    readonly format: CliOutputFormat;
    readonly exitCode: CliExitCodeValue;
  }
  | {
    readonly _tag: "InvalidInput";
    readonly message: string;
    readonly format: CliOutputFormat;
    readonly exitCode: CliExitCodeValue;
  };

export interface CliIo {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly setExitCode: (exitCode: number) => void;
}

export const evaluateCli = (arguments_: ReadonlyArray<string>): CliOutcome => {
  const early = helpOrVersion(arguments_);
  if (early !== undefined) return early;
  const { ownIndices } = scanGlobalTokens(arguments_);
  const isOutputFlag = (argument: string, index: number) =>
    argument === "--json" && ownIndices.has(index);
  const format: CliOutputFormat = arguments_.some(isOutputFlag) ? "json" : "human";
  const { args, noInput } = noninteractiveArguments(arguments_.filter((argument, index) => !isOutputFlag(argument, index)));
  const outcome = args.length === 0
    ? invalid("Missing command")
    : evaluateCommand(args, format, noInput);
  return outcome._tag === "InvalidInput" ? { ...outcome, format } : outcome;
};

export const commandName = (value: CliCommand): string => {
  switch (value._tag) {
    case "Synchronize": return `sync.${value.mode}`;
    case "Shield":
      if (value.input.action === "changes") return "local.changes";
      if (value.input.action === "drop-held") return "local.changes.drop";
      if (value.input.action === "decide-change") return `local.changes.${value.input.decision}`;
      return `shield.${value.input.action}`;
    case "History": return `history.${value.request.action}`;
    case "Backup": return value.request.action === "preview-file" ? "backup.preview" : `backup.${value.request.action}`;
    case "Import": return value.dryRun ? "import.dry-run" : "import";
    case "Harnesses": return value.change === undefined ? "harnesses" : `harnesses.${value.change.action}`;
    default: return staticCommandNames[value._tag];
  }
};

/** Answered pins are still reported and applied, but a registry that did not answer never looks like success. */
const updateTools = (source: SourceCommandsService, input: ToolUpdateInput): Effect.Effect<CliPayload, CliCommandFailure> =>
  source.updateTools(input).pipe(Effect.flatMap((report) => {
    const unanswered = report.recipes.filter(({ status }) => status === "unanswered").length;
    return unanswered === 0 ? Effect.succeed(report) : Effect.fail(new CliCommandFailure({
      category: "transport",
      message: `${unanswered} tool ${unanswered === 1 ? "recipe" : "recipes"} could not be checked`,
      details: report,
    }));
  }));

const executeCommand = <Requirements = never>(
  value: Exclude<CliCommand, { readonly _tag: "Ui" }>,
  { source, follower, setup }: CliCommandHandlers,
  executeSynchronization?: SynchronizationExecution<Requirements>,
): Effect.Effect<CliPayload, CliCommandFailure, Requirements> =>
  Match.valueTags(value, {
    SourceInit: () => source.initialize(),
    SourceScan: ({ write }) => source.scan({ write }),
    ToolsCheck: ({ names }) => updateTools(source, { names, apply: false }),
    ToolsUpdate: ({ names, apply }) => updateTools(source, { names, apply }),
    SourceImportSkill: ({ file, reviewedDigest }) => source.importSkill(file, reviewedDigest),
    LocalSkillExport: ({ name, output }) => follower.localSkill(name, output),
    LocalSkillCompare: ({ name }) => follower.localSkill(name),
    SourcePreview: () => source.preview(),
    SourcePublish: ({ reviewer, reviewedDigest }) => source.publish({ reviewer, reviewedDigest }),
    SourceServe: ({ hostname, port }) => source.serve({ hostname, port }),
    SourceServiceInstall: ({ hostname, port }) => source.installService({ hostname, port }),
    SourceServiceStatus: () => source.serviceStatus(),
    SourceServiceRemove: () => source.removeService(),
    SourceInvite: ({ endpoint, expiresInMilliseconds, groups, outputPath, timeoutMilliseconds }) =>
      source.invite({ endpoint, expiresInMilliseconds, groups, outputPath, timeoutMilliseconds }),
    SourceRevoke: ({ follower: followerId }) => source.revoke(followerId),
    SourceUpdate: ({ apply }) => source.startFleetUpdate({ apply }),
    SourceUpdateStatus: () => source.fleetStatus(),
    SourceUpdateStop: ({ apply }) => source.stopFleetUpdate(apply),
    FollowerEnroll: ({ invitation, followerName, timeoutMilliseconds, replace }) =>
      follower.enroll({ invitation, followerName, timeoutMilliseconds, replace }),
    FollowerUnenroll: () => follower.unenroll(),
    Synchronize: ({ mode, expectedPlanDigest, noInput, scheduled, noBackup, reviewLocal }) =>
      follower.synchronize(
        { mode, expectedPlanDigest, noInput, scheduled, noBackup, reviewLocal, waitForLock: mode === "apply" },
        executeSynchronization,
      ),
    Watch: () => follower.watch({ report: () => undefined }),
    WatchEnable: () => follower.enableWatch(),
    WatchDisable: () => follower.disableWatch(),
    WatchStatus: () => follower.watchStatus(),
    LocalPreservation: ({ change }) => follower.localPreservation(change),
    Restore: ({ snapshot }) => follower.restore({ snapshot }),
    Shield: ({ input }) => follower.shield(input),
    History: ({ request }) => follower.history(request),
    Backup: ({ request }) => follower.backup(request).pipe(Effect.flatMap(report => {
      if (request.action === "inspect" && Schema.is(BackupInspection)(report) && report.missing.length) {
        return Effect.fail(new CliCommandFailure({
          category: "verification-or-apply-failure", code: "BACKUP_MEMBER_MISSING",
          message: "The backup verified, but one or more requested files are missing.", details: report,
        }));
      }
      return Effect.succeed(report);
    })),
    Export: ({ output, includeHarnesses, force }) => follower.exportArchive({ output, includeHarnesses, force }),
    Import: ({ archive, dryRun, replace, expectKey }) =>
      follower.importArchive({ archive, dryRun, replace, expectKey }),
    Harnesses: ({ change }) => follower.harnesses({ change }),
    Status: ({ follower: followerId }) => follower.status(followerId),
    Doctor: ({ noInput, timeoutMilliseconds }) => follower.doctor({ noInput, timeoutMilliseconds }),
    TunnelConfigure: (tunnel) => follower.configureTunnel(tunnel),
    TunnelStatus: () => follower.tunnelStatus(),
    TunnelRemove: () => follower.removeTunnel(),
    SetupPlan: ({ role, scope, files, intent, harnesses, imports }) =>
      setup.plan({ role, scope, files, intent, harnesses, imports }),
    SetupApply: ({ planDigest }) => setup.apply(planDigest === undefined ? undefined : { planDigest }),
    SetupStatus: () => setup.status(),
    ProfileList: () => source.listProfiles(),
    ProfileShow: ({ revision }) => source.inspectProfile(revision),
    AgentPolicyGet: () => follower.getAgentPolicy(),
    AgentPolicySet: ({ policy }) => follower.setAgentPolicy(policy),
    AgentHarnessGet: () => follower.getAgentHarness(),
    AgentHarnessSet: ({ configuration }) => follower.setAgentHarness(configuration),
    ScheduleSet: ({ schedule, executable, toolDirectory }) => follower.setSchedule({ schedule, executable, toolDirectory }),
    ScheduleSetDefault: ({ toolDirectory }) => follower.setSchedule({ profileDefault: true, toolDirectory }),
    ScheduleStatus: () => follower.scheduleStatus(),
    ScheduleRun: ({ timeoutMilliseconds }) => follower.runSchedule({ timeoutMilliseconds }),
    ScheduleRemove: () => follower.removeSchedule(),
  });

export interface RunCliOptions {
  readonly fleetUpdate?: boolean | undefined;
}

const watchCommand = (
  follower: FollowerCommandsService,
  name: string,
  format: CliOutputFormat,
  io: CliIo,
) =>
  follower.watch({
    report: (pass) => {
      const rendered = renderCliResult({
        command: name,
        message: `${pass.at} ${pass.message}`,
        data: format === "json" ? { ...pass } : undefined,
        exitCode: pass.outcome === "applied" ? CliExitCode.success : exitCodeForFailure(pass.category),
      }, format);
      if (pass.outcome === "applied") io.writeStdout(rendered);
      else io.writeStderr(rendered);
    },
  });

const finishCliExecution = <Requirements>(
  outcome: Extract<CliOutcome, { readonly _tag: "Command" }>,
  io: CliIo,
  execution: Effect.Effect<CliPayload, CliCommandFailure, Requirements>,
  deferredFleetCheck?: () => string | undefined,
): Effect.Effect<number, never, Requirements> =>
  Effect.gen(function*() {
    const name = commandName(outcome.command);
    const withFleetCheck = (message: string, check?: string) => check === undefined
      ? message
      : `${message}\nFleet Update check deferred: ${check}`;
    const result = yield* execution.pipe(
      Effect.match({
        onFailure: (failure) => ({
          command: name,
          message: withFleetCheck(failure.message, failure.deferredFleetCheck),
          data: failure.details,
          code: failure.code,
          exitCode: exitCodeForFailure(failure.category),
        }),
        onSuccess: (data) => ({
          command: name,
          message: withFleetCheck(`${name} completed`, deferredFleetCheck?.()),
          data,
          exitCode: CliExitCode.success,
        }),
      }),
    );
    yield* Effect.sync(() => {
      const quietScheduledSuccess = result.exitCode === CliExitCode.success
        && deferredFleetCheck?.() === undefined
        && outcome.format === "human"
        && outcome.command._tag === "Synchronize"
        && outcome.command.mode === "apply"
        && outcome.command.noInput;
      if (!quietScheduledSuccess) {
        const rendered = renderCliResult(result, outcome.format);
        if (result.exitCode === CliExitCode.success) io.writeStdout(rendered);
        else io.writeStderr(rendered);
      }
      io.setExitCode(result.exitCode);
    });
    return result.exitCode;
  });

/** Pure CLI dispatch for callers supplying direct command handlers without the full runtime. */
export const runCliWithCommands = Effect.fn("runCliWithCommands")(function*(
  arguments_: ReadonlyArray<string>,
  io: CliIo,
  commands: CliCommandHandlers,
): Effect.fn.Return<number> {
  const outcome = evaluateCli(arguments_);
  if (outcome._tag === "Help" || outcome._tag === "Version") {
    yield* Effect.sync(() => {
      io.writeStdout(`${outcome.text}\n`);
      io.setExitCode(outcome.exitCode);
    });
    return outcome.exitCode;
  }
  if (outcome._tag === "InvalidInput") {
    yield* Effect.sync(() => {
      io.writeStderr(renderUsageFailure(outcome.message, outcome.format));
      io.setExitCode(outcome.exitCode);
    });
    return outcome.exitCode;
  }
  const name = commandName(outcome.command);
  const execution: Effect.Effect<CliPayload, CliCommandFailure> =
    outcome.command._tag === "Ui"
      ? Effect.fail(new CliCommandFailure({
        category: "internal",
        message: "The browser UI requires the full Canonfig runtime.",
      }))
      : outcome.command._tag === "Watch"
        ? watchCommand(commands.follower, name, outcome.format, io)
        : executeCommand(outcome.command, commands);
  return yield* finishCliExecution(outcome, io, execution);
});

export const runCli = Effect.fn("runCli")(function*(
  arguments_: ReadonlyArray<string>,
  io: CliIo,
  commands: RuntimeCliCommands,
  options?: RunCliOptions,
): Effect.fn.Return<
  number,
  never,
  MachineState | StateRepository
> {
  const outcome = evaluateCli(arguments_);
  if (outcome._tag === "Help" || outcome._tag === "Version") {
    yield* Effect.sync(() => {
      io.writeStdout(`${outcome.text}\n`);
      io.setExitCode(outcome.exitCode);
    });
    return outcome.exitCode;
  }
  if (outcome._tag === "InvalidInput") {
    yield* Effect.sync(() => {
      io.writeStderr(renderUsageFailure(outcome.message, outcome.format));
      io.setExitCode(outcome.exitCode);
    });
    return outcome.exitCode;
  }
  const name = commandName(outcome.command);

  let fleetSync: FleetSyncStart | undefined;
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const execution: Effect.Effect<CliPayload, CliCommandFailure, MachineState | StateRepository> = Effect.gen(function*() {
    if (outcome.command._tag === "Ui") return yield* runGui(outcome.command, io, commands);
    if (outcome.command._tag === "Watch") return yield* watchCommand(commands.follower, name, outcome.format, io);
    if (outcome.command._tag !== "Synchronize" || outcome.command.mode !== "apply" || options?.fleetUpdate !== true) {
      return yield* executeCommand(outcome.command, commands);
    }
    // Scheduled invocation bookkeeping must include failed checks, not just the file run.
    return yield* executeCommand(outcome.command, commands, (synchronize, endpointOverride) => Effect.gen(function*() {
      const started = yield* prepareFleetSync(root, { endpointOverride });
      fleetSync = started;
      if (started.restart) return { payload: null };
      return yield* synchronize.pipe(Effect.matchEffect({
        onSuccess: (data) => finishFleetSync(true, started.startedAt, endpointOverride).pipe(
          Effect.as({ payload: data, deferredFleetCheck: started.deferredCheck }),
        ),
        onFailure: (error) => finishFleetSync(false, started.startedAt, endpointOverride).pipe(Effect.andThen(Effect.fail(
          started.deferredCheck === undefined ? error : new CliCommandFailure({
            category: error.category, code: error.code, message: error.message, details: error.details, deferredFleetCheck: started.deferredCheck,
          }),
        ))),
      }));
    }));
  });
  const interactiveApply = outcome.command._tag === "Synchronize" && outcome.command.mode === "apply"
    && !outcome.command.noInput && outcome.format === "human" && process.stderr.isTTY;
  const observed = interactiveApply ? Effect.acquireUseRelease(
    Effect.sync(() => {
      const progress = new SyncProgress();
      const timer = setInterval(() => io.writeStderr(`${describeSyncProgress(progress.snapshot())}\n`), 2_000);
      return { progress, timer };
    }),
    ({ progress }) => execution.pipe(Effect.provideService(CurrentSyncProgress, progress)),
    ({ timer }) => Effect.sync(() => clearInterval(timer)),
  ) : execution;
  const result = yield* observed.pipe(
    Effect.match({
      onFailure: (failure) => ({
        command: name,
        message: failure.deferredFleetCheck === undefined
          ? failure.message
          : `${failure.message}\nFleet Update check deferred: ${failure.deferredFleetCheck}`,
        data: failure.details,
        code: failure.code,
        exitCode: exitCodeForFailure(failure.category),
      }),
      onSuccess: (data) => ({
        command: name,
        message: fleetSync?.deferredCheck === undefined
          ? `${name} completed`
          : `${name} completed\nFleet Update check deferred: ${fleetSync.deferredCheck}`,
        data,
        exitCode: CliExitCode.success,
      }),
    }),
  );
  if (fleetSync?.restart && result.exitCode === CliExitCode.success) {
    const exitCode = yield* restartFleetSync(root, arguments_).pipe(Effect.catch((error) => Effect.sync(() => {
      io.writeStderr(renderCliResult({ command: name, message: error.message, exitCode: CliExitCode.humanActionRequired }, outcome.format));
      return CliExitCode.humanActionRequired;
    })));
    io.setExitCode(exitCode);
    return exitCode;
  }
  yield* Effect.sync(() => {
    const quietScheduledSuccess = result.exitCode === CliExitCode.success
      && fleetSync?.deferredCheck === undefined
      && outcome.format === "human"
      && outcome.command._tag === "Synchronize"
      && outcome.command.mode === "apply"
      && outcome.command.noInput;
    if (!quietScheduledSuccess) {
      const rendered = renderCliResult(result, outcome.format);
      if (result.exitCode === CliExitCode.success) io.writeStdout(rendered);
      else io.writeStderr(rendered);
    }
    io.setExitCode(result.exitCode);
  });
  return result.exitCode;
});
