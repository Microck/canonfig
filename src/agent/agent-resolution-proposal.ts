import { Effect, Schema } from "effect";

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
  ProposedProcessAction,
} from "./agent-resolution.types.ts";
import {
  argumentBounds,
  canonicalPath,
  derivedCapabilities,
  ensureAllowedOrigin,
  ensureAllowedPath,
  executableAllowed,
  implicitPackageManagerOrigin,
  isNestedCommandLauncher,
  isPackageManagerCommandRunner,
  isScriptInterpreter,
  lexicalPath,
  resolvedExecutableIdentity,
  taskBounds,
  type AuthorizationBounds,
  type AuthorizationEnvironment,
  type ProcessEnvironmentEntry,
} from "./authorization-bounds.ts";
import { redactText } from "./controlled-executor.ts";

export {
  derivedCapabilities,
  executableAllowed,
  isNestedCommandLauncher,
  pathWithin,
  resolvedExecutableIdentity,
} from "./authorization-bounds.ts";

export interface AgentResolver {
  readonly resolve: (
    input: AgentResolutionInput,
  ) => Effect.Effect<AgentResolutionOutcome, AgentResolutionError>;
}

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
): Effect.Effect<void, DeniedAgentCapabilityError> =>
  Effect.gen(function*() {
    if (isNestedCommandLauncher(executable) || isPackageManagerCommandRunner(executable, arguments_)) {
      return yield* new DeniedAgentCapabilityError({
        capability: "nested-command-launcher",
        value: executable,
      });
    }
    if (isScriptInterpreter(executable)) {
      return yield* new DeniedAgentCapabilityError({
        capability: "script-interpreter",
        value: executable,
      });
    }
    const environment = harness.environment ?? [];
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
  });

const resolveCanonicalWorkingDirectory = (
  rawWorkingDirectory: string | undefined,
): Effect.Effect<string, DeniedAgentCapabilityError> => {
  if (rawWorkingDirectory === undefined) {
    return Effect.fail(new DeniedAgentCapabilityError({
      capability: "path",
      value: "",
    }));
  }
  return Effect.tryPromise(() => canonicalPath(rawWorkingDirectory, process.cwd())).pipe(
    Effect.mapError(() => new DeniedAgentCapabilityError({
      capability: "path",
      value: lexicalPath(rawWorkingDirectory, process.cwd()),
    })),
  );
};

const resolveAuthorizedAction = (
  action: ProposedProcessAction,
  task: AgentTask,
  harness: AuthorizationBounds & AuthorizationEnvironment = taskBounds(task),
): Effect.Effect<ProposedProcessAction, DeniedAgentCapabilityError> =>
  Effect.gen(function*() {
    const rawWorkingDirectory = action.workingDirectory ?? task.allowedPaths[0];
    const executableBase = rawWorkingDirectory === undefined
      ? process.cwd()
      : yield* Effect.tryPromise(() => canonicalPath(rawWorkingDirectory, process.cwd())).pipe(
        Effect.orElseSucceed(() => lexicalPath(rawWorkingDirectory, process.cwd())),
      );
    const environment = harness.environment ?? [];
    const executable = yield* Effect.promise(() =>
      resolvedExecutableIdentity(action.executable, environment, executableBase)
    );
    if (
      executable === undefined
      || !(yield* executableAllowed(
        executable,
        task.allowedExecutables,
        environment,
        executableBase,
      ))
      || !(yield* executableAllowed(
        executable,
        harness.allowedExecutables,
        environment,
        executableBase,
      ))
    ) {
      return yield* new DeniedAgentCapabilityError({
        capability: "executable",
        value: action.executable,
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
    yield* authorizeExecutableBehavior(
      executable,
      action.arguments,
      executableBase,
      task,
      harness,
      "executable-behavior",
    );
    const authorizedWorkingDirectory = yield* resolveCanonicalWorkingDirectory(rawWorkingDirectory);
    yield* ensureAllowedPath(
      authorizedWorkingDirectory,
      process.cwd(),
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
    for (const [index, argument] of action.arguments.entries()) {
      const { paths, origins } = argumentBounds(argument, executable, action.arguments[index - 1]);
      for (const path of paths) {
        yield* ensureAllowedPath(
          path,
          authorizedWorkingDirectory,
          task.allowedPaths,
          harness.allowedPaths,
        );
      }
      for (const origin of origins) {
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
    const implicitOrigin = implicitPackageManagerOrigin(executable, action.arguments);
    if (implicitOrigin !== undefined) {
      yield* ensureAllowedOrigin(
        implicitOrigin,
        task.allowedOrigins,
        harness.allowedOrigins,
      );
    }
    return {
      ...action,
      executable,
      workingDirectory: authorizedWorkingDirectory,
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
    readonly workingDirectory: string;
  },
  DeniedAgentCapabilityError
> =>
  Effect.gen(function*() {
    const requestedExecutable = task.verification.command[0] ?? "";
    const rawWorkingDirectory = task.allowedPaths[0];
    const executableBase = rawWorkingDirectory === undefined
      ? process.cwd()
      : yield* Effect.tryPromise(() => canonicalPath(rawWorkingDirectory, process.cwd())).pipe(
        Effect.orElseSucceed(() => lexicalPath(rawWorkingDirectory, process.cwd())),
      );
    const environment = harness.environment ?? [];
    const executable = yield* Effect.promise(() =>
      resolvedExecutableIdentity(requestedExecutable, environment, executableBase)
    );
    if (
      executable === undefined
      || !(yield* executableAllowed(
        executable,
        task.allowedExecutables,
        environment,
        executableBase,
      ))
      || !(yield* executableAllowed(
        executable,
        harness.allowedExecutables,
        environment,
        executableBase,
      ))
      || derivedCapabilities(executable, task.verification.command.slice(1)).size > 0
    ) {
      return yield* new DeniedAgentCapabilityError({
        capability: "verification-executable",
        value: requestedExecutable,
      });
    }
    const verificationArguments = task.verification.command.slice(1);
    yield* authorizeExecutableBehavior(
      executable,
      verificationArguments,
      executableBase,
      task,
      harness,
      "verification-executable-behavior",
    );
    const authorizedWorkingDirectory = yield* resolveCanonicalWorkingDirectory(rawWorkingDirectory);
    yield* ensureAllowedPath(
      authorizedWorkingDirectory,
      process.cwd(),
      task.allowedPaths,
      harness.allowedPaths,
    );
    for (const [index, argument] of verificationArguments.entries()) {
      const { paths, origins } = argumentBounds(argument, executable, verificationArguments[index - 1]);
      for (const path of paths) {
        yield* ensureAllowedPath(
          path,
          authorizedWorkingDirectory,
          task.allowedPaths,
          harness.allowedPaths,
        );
      }
      for (const origin of origins) {
        yield* ensureAllowedOrigin(
          origin,
          task.allowedOrigins,
          harness.allowedOrigins,
        );
      }
    }
    const implicitOrigin = implicitPackageManagerOrigin(executable, verificationArguments);
    if (implicitOrigin !== undefined) {
      yield* ensureAllowedOrigin(
        implicitOrigin,
        task.allowedOrigins,
        harness.allowedOrigins,
      );
    }
    return {
      command: [executable, ...verificationArguments],
      workingDirectory: authorizedWorkingDirectory,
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
    readonly verificationWorkingDirectory: string;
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
      verificationWorkingDirectory: verification.workingDirectory,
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
