import { Context, Effect, Schema } from "effect";

import type {
  AgentTask,
  ExecutableAuthorization,
} from "../domain/synchronization.ts";
import {
  AgentProcessError,
  AgentVerificationError,
  DeniedAgentCapabilityError,
  InvalidAgentResponseError,
  InvalidAgentTaskError,
  type AgentResolutionError,
} from "./agent-resolution.errors.ts";
import type {
  AgentActionProposal,
  AgentResolutionInput,
  AgentResolutionOutcome,
  PipRequirementFileAuthorization,
  ProposedProcessAction,
} from "./agent-resolution.types.ts";
import {
  argumentOrigins,
  argumentPath,
  ensureAllowedOrigin,
  ensureAllowedPath,
  executableAllowed,
  resolvedExecutableIdentity,
  taskBounds,
  type AuthorizationBounds,
  type AuthorizationEnvironment,
  type ProcessEnvironmentEntry,
} from "./authorization-bounds.ts";
import {
  derivedCapabilities,
  interpreterInvocation,
  isNestedCommandLauncher,
  systemctlArgumentsValid,
} from "./capability-policy.ts";
import { redactText } from "./controlled-executor.ts";
import {
  authorizePackageManagerInvocation,
  authorizeRegistryInvocation,
  npmDependencyArgumentIndexes,
} from "./package-manager-policy.ts";
import { validatePipRequirementInputs } from "./pip-requirements.ts";

export { executableAllowed, pathWithin, resolvedExecutableIdentity } from "./authorization-bounds.ts";
export { derivedCapabilities, isNestedCommandLauncher } from "./capability-policy.ts";
export { registryOriginForInvocation, registryScopesForInvocation } from "./package-manager-policy.ts";
export { revalidatePipRequirementFiles } from "./pip-requirements.ts";

export class AgentResolution extends Context.Service<AgentResolution, {
  readonly resolve: (
    input: AgentResolutionInput,
  ) => Effect.Effect<AgentResolutionOutcome, AgentResolutionError>;
}>()("canonfig/agent/AgentResolution") {}

const ProcessActionSchema = Schema.Struct({
  kind: Schema.Literal("process"),
  executable: Schema.NonEmptyString,
  arguments: Schema.Array(Schema.String),
  workingDirectory: Schema.optional(Schema.NonEmptyString),
  paths: Schema.Array(Schema.NonEmptyString),
  origins: Schema.Array(Schema.NonEmptyString),
  capabilities: Schema.Array(Schema.Literals([
    "elevation",
    "login",
    "restart",
    "reboot",
  ])),
});

const AgentActionProposalSchema = Schema.Struct({
  summary: Schema.NonEmptyString,
  actions: Schema.Array(ProcessActionSchema),
});

export const decodeAgentProposal = (
  text: string,
): Effect.Effect<AgentActionProposal, InvalidAgentResponseError> =>
  Effect.try({
    try: () => JSON.parse(text),
    catch: (cause) => new InvalidAgentResponseError({
      message: `harness response is not JSON: ${String(cause)}`,
    }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AgentActionProposalSchema)),
    Effect.mapError((cause) =>
      cause instanceof InvalidAgentResponseError
        ? cause
        : new InvalidAgentResponseError({ message: String(cause) })
    ),
  );

const safePositiveInteger = (value: number): boolean =>
  Number.isSafeInteger(value) && value > 0;

export const validateAgentTask = (
  task: AgentTask,
): Effect.Effect<void, InvalidAgentTaskError> => {
  if (!safePositiveInteger(task.timeLimitSeconds)) {
    return Effect.fail(new InvalidAgentTaskError({
      task: task.id,
      message: "timeLimitSeconds must be a positive safe integer",
    }));
  }
  if (!safePositiveInteger(task.outputLimitBytes)) {
    return Effect.fail(new InvalidAgentTaskError({
      task: task.id,
      message: "outputLimitBytes must be a positive safe integer",
    }));
  }
  if (task.allowedExecutables.length === 0) {
    return Effect.fail(new InvalidAgentTaskError({
      task: task.id,
      message: "at least one executable must be allowlisted",
    }));
  }
  const unclassifiable = task.executableAuthorizations?.find((authorization) =>
    isNestedCommandLauncher(authorization.executable)
  );
  if (unclassifiable !== undefined) {
    return Effect.fail(new InvalidAgentTaskError({
      task: task.id,
      message: `${unclassifiable.executable} launches nested commands that cannot be bounded by an execution model`,
    }));
  }
  if (task.verification.command.length === 0) {
    return Effect.fail(new InvalidAgentTaskError({
      task: task.id,
      message: "verification command must not be empty",
    }));
  }
  return Effect.void;
};

export const redactAgentTask = (
  task: AgentTask,
  secrets: ReadonlyArray<string>,
): AgentTask => ({
  ...task,
  summary: redactText(task.summary, secrets),
  desiredOutcome: redactText(task.desiredOutcome, secrets),
  observedEvidence: task.observedEvidence.map((value) => redactText(value, secrets)),
  allowedPaths: task.allowedPaths.map((value) => redactText(value, secrets)),
  allowedExecutables: task.allowedExecutables.map((value) => redactText(value, secrets)),
  executableAuthorizations: task.executableAuthorizations?.map(
    (authorization) => ({
      ...authorization,
      executable: redactText(authorization.executable, secrets),
    }),
  ),
  allowedOrigins: task.allowedOrigins.map((value) => redactText(value, secrets)),
  verification: {
    command: task.verification.command.map((value) => redactText(value, secrets)),
    expectContains: task.verification.expectContains === undefined
      ? undefined
      : redactText(task.verification.expectContains, secrets),
  },
});

const behaviorAuthorized = (
  executable: string,
  workingDirectory: string,
  environment: ReadonlyArray<ProcessEnvironmentEntry>,
  authorizations: ReadonlyArray<ExecutableAuthorization> | undefined,
  behavior: ExecutableAuthorization["behavior"],
): Effect.Effect<boolean> =>
  executableAllowed(
    executable,
    (authorizations ?? [])
      .filter((authorization) => authorization.behavior === behavior)
      .map((authorization) => authorization.executable),
    environment,
    workingDirectory,
  );

const authorizeExecutableBehavior = (
  executable: string,
  arguments_: ReadonlyArray<string>,
  workingDirectory: string,
  task: AgentTask,
  harness: AuthorizationBounds & AuthorizationEnvironment,
  deniedCapability: string,
  actionOrigins: ReadonlyArray<string> = [],
): Effect.Effect<
  {
    readonly arguments: ReadonlyArray<string>;
    readonly pipRequirementFiles: ReadonlyArray<PipRequirementFileAuthorization>;
  },
  DeniedAgentCapabilityError
> =>
  Effect.gen(function*() {
    const pipRequirementAuthorization = yield* validatePipRequirementInputs(
      executable,
      arguments_,
      workingDirectory,
      task,
      harness,
    );
    const scriptAuthorizedArguments = yield* authorizePackageManagerInvocation(
      executable,
      pipRequirementAuthorization.arguments,
    );
    const authorizedArguments = yield* authorizeRegistryInvocation(
      executable,
      scriptAuthorizedArguments,
      task.allowedOrigins,
      harness.allowedOrigins,
      actionOrigins,
    );
    if (isNestedCommandLauncher(executable)) {
      // The descendant command of a launcher is not derivable from argv, so
      // neither a leaf nor a script-file classification can bound it. Deny
      // before any allowlist comparison regardless of what it is named.
      return yield* new DeniedAgentCapabilityError({
        capability: "nested-command-launcher",
        value: executable,
      });
    }
    const environment = harness.environment ?? [];
    const invocation = interpreterInvocation(executable);
    if (invocation !== undefined) {
      return yield* new DeniedAgentCapabilityError({
        capability: "script-interpreter",
        value: executable,
      });
    }
    const taskAuthorized = yield* behaviorAuthorized(
      executable,
      workingDirectory,
      environment,
      task.executableAuthorizations,
      "leaf",
    );
    const harnessAuthorized = yield* behaviorAuthorized(
      executable,
      workingDirectory,
      environment,
      harness.executableAuthorizations,
      "leaf",
    );
    if (!taskAuthorized || !harnessAuthorized) {
      return yield* new DeniedAgentCapabilityError({
        capability: deniedCapability,
        value: executable,
      });
    }
    return {
      arguments: authorizedArguments,
      pipRequirementFiles: pipRequirementAuthorization.files,
    };
  });

const resolveAuthorizedAction = (
  action: ProposedProcessAction,
  task: AgentTask,
  harness: AuthorizationBounds & AuthorizationEnvironment = taskBounds(task),
): Effect.Effect<ProposedProcessAction, DeniedAgentCapabilityError> =>
  Effect.gen(function*() {
    const workingDirectory = action.workingDirectory
      ?? task.allowedPaths[0]
      ?? process.cwd();
    const environment = harness.environment ?? [];
    const executable = yield* Effect.promise(() =>
      resolvedExecutableIdentity(action.executable, environment, workingDirectory)
    );
    if (
      executable === undefined
      || !(yield* executableAllowed(
        executable,
        task.allowedExecutables,
        environment,
        workingDirectory,
      ))
      || !(yield* executableAllowed(
        executable,
        harness.allowedExecutables,
        environment,
        workingDirectory,
      ))
    ) {
      return yield* new DeniedAgentCapabilityError({
        capability: "executable",
        value: action.executable,
      });
    }
    if (!systemctlArgumentsValid(executable, action.arguments)) {
      return yield* new DeniedAgentCapabilityError({
        capability: "systemctl-grammar",
        value: executable,
      });
    }
    const capabilities = new Set([
      ...action.capabilities,
      ...derivedCapabilities(executable, action.arguments),
    ]);
    for (const capability of capabilities) {
      if (
        task.forbidden.includes(capability)
        || !harness.allowedCapabilities.includes(capability)
      ) {
        return yield* new DeniedAgentCapabilityError({
          capability,
          value: action.executable,
        });
      }
    }
    const authorizedInvocation = yield* authorizeExecutableBehavior(
      executable,
      action.arguments,
      workingDirectory,
      task,
      harness,
      "executable-behavior",
      action.origins,
    );
    const authorizedArguments = authorizedInvocation.arguments;
    const npmArguments = npmDependencyArgumentIndexes(executable, authorizedArguments);
    const authorizedWorkingDirectory = action.workingDirectory
      ?? task.allowedPaths[0];
    if (authorizedWorkingDirectory === undefined) {
      return yield* new DeniedAgentCapabilityError({
        capability: "path",
        value: action.workingDirectory ?? "",
      });
    }
    yield* ensureAllowedPath(
      authorizedWorkingDirectory,
      authorizedWorkingDirectory,
      task.allowedPaths,
      harness.allowedPaths,
    );
    for (const path of action.paths) {
      yield* ensureAllowedPath(
        path,
        authorizedWorkingDirectory,
        task.allowedPaths,
        harness.allowedPaths,
      );
    }
    for (const [index, argument] of authorizedArguments.entries()) {
      const isNpmDependency = npmArguments.has(index);
      const path = argumentPath(argument, isNpmDependency);
      if (path !== undefined) {
        yield* ensureAllowedPath(
          path,
          authorizedWorkingDirectory,
          task.allowedPaths,
          harness.allowedPaths,
        );
      }
      for (const origin of argumentOrigins(argument, isNpmDependency)) {
        yield* ensureAllowedOrigin(
          origin,
          task.allowedOrigins,
          harness.allowedOrigins,
        );
      }
    }
    for (const origin of action.origins) {
      yield* ensureAllowedOrigin(
        origin,
        task.allowedOrigins,
        harness.allowedOrigins,
      );
    }
    const resolvedAction = {
      ...action,
      executable,
      arguments: authorizedArguments,
    };
    return authorizedInvocation.pipRequirementFiles.length === 0
      ? resolvedAction
      : {
        ...resolvedAction,
        pipRequirementFiles: authorizedInvocation.pipRequirementFiles,
      };
  });

export const authorizeAction = (
  action: ProposedProcessAction,
  task: AgentTask,
  harness: AuthorizationBounds & AuthorizationEnvironment = taskBounds(task),
): Effect.Effect<void, DeniedAgentCapabilityError> =>
  resolveAuthorizedAction(action, task, harness).pipe(Effect.asVoid);

const resolveAuthorizedVerification = (
  task: AgentTask,
  harness: AuthorizationBounds & AuthorizationEnvironment,
): Effect.Effect<
  {
    readonly command: ReadonlyArray<string>;
    readonly pipRequirementFiles: ReadonlyArray<PipRequirementFileAuthorization>;
  },
  DeniedAgentCapabilityError
> =>
  Effect.gen(function*() {
    const requestedExecutable = task.verification.command[0] ?? "";
    const workingDirectory = task.allowedPaths[0] ?? process.cwd();
    const environment = harness.environment ?? [];
    const executable = yield* Effect.promise(() =>
      resolvedExecutableIdentity(requestedExecutable, environment, workingDirectory)
    );
    if (
      executable === undefined
      || !(yield* executableAllowed(
        executable,
        task.allowedExecutables,
        environment,
        workingDirectory,
      ))
      || !(yield* executableAllowed(
        executable,
        harness.allowedExecutables,
        environment,
        workingDirectory,
      ))
      || derivedCapabilities(executable, task.verification.command.slice(1)).size > 0
    ) {
      return yield* new DeniedAgentCapabilityError({
        capability: "verification-executable",
        value: requestedExecutable,
      });
    }
    const authorizedInvocation = yield* authorizeExecutableBehavior(
      executable,
      task.verification.command.slice(1),
      workingDirectory,
      task,
      harness,
      "verification-executable-behavior",
    );
    const authorizedArguments = authorizedInvocation.arguments;
    const npmArguments = npmDependencyArgumentIndexes(executable, authorizedArguments);
    yield* Effect.forEach(
      authorizedArguments.entries(),
      ([index, argument]) => {
        const isNpmDependency = npmArguments.has(index);
        const path = argumentPath(argument, isNpmDependency);
        if (path !== undefined) {
          return ensureAllowedPath(
            path,
            workingDirectory,
            task.allowedPaths,
            harness.allowedPaths,
          );
        }
        return Effect.forEach(
          argumentOrigins(argument, isNpmDependency),
          (origin) => ensureAllowedOrigin(
            origin,
            task.allowedOrigins,
            harness.allowedOrigins,
          ),
          { discard: true },
        );
      },
      { discard: true },
    );
    return {
      command: [executable, ...authorizedArguments],
      pipRequirementFiles: authorizedInvocation.pipRequirementFiles,
    };
  });

export const resolveAuthorizedProposal = (
  proposal: AgentActionProposal,
  task: AgentTask,
  harness: AuthorizationBounds & AuthorizationEnvironment = taskBounds(task),
): Effect.Effect<
  {
    readonly proposal: AgentActionProposal;
    readonly verificationCommand: ReadonlyArray<string>;
    readonly verificationPipRequirementFiles: ReadonlyArray<PipRequirementFileAuthorization>;
  },
  DeniedAgentCapabilityError
> =>
  Effect.gen(function*() {
    const actions = yield* Effect.forEach(
      proposal.actions,
      (action) => resolveAuthorizedAction(action, task, harness),
    );
    const verification = yield* resolveAuthorizedVerification(task, harness);
    return {
      proposal: { ...proposal, actions },
      verificationCommand: verification.command,
      verificationPipRequirementFiles: verification.pipRequirementFiles,
    };
  });

export const validateProposal = (
  proposal: AgentActionProposal,
  task: AgentTask,
  harness: AuthorizationBounds & AuthorizationEnvironment = taskBounds(task),
): Effect.Effect<void, DeniedAgentCapabilityError> =>
  resolveAuthorizedProposal(proposal, task, harness).pipe(Effect.asVoid);

export const nonzeroProcessError = (
  executable: string,
  exitCode: number | null,
  stderr: string,
): AgentProcessError => new AgentProcessError({
  executable,
  message: `process exited with ${String(exitCode)}: ${stderr}`,
});

export const failedVerification = (
  task: AgentTask,
  message: string,
): AgentVerificationError => new AgentVerificationError({
  command: task.verification.command,
  message,
});

