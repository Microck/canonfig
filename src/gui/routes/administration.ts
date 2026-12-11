import { FleetStart } from "../../domain/fleet-update.ts";
import { fileURLToPath } from "node:url";
import { Effect, Schema } from "effect";
import { isNestedCommandLauncher } from "../../agent/agent-resolution.service.ts";
import { agentHarnessOriginProblem } from "../../domain/agent-harness-bounds.ts";
import { FollowerCommands } from "../../cli/follower-commands.ts";
import { CliCommandFailure, SourceCommands, type CliPayload } from "../../cli/source-commands.ts";
import { sanitizeCliData } from "../../cli/render.ts";
import { asJson as toJson } from "../../profile/profile-codec.ts";
import { buildIdentity } from "../../runtime/build-identity.ts";
import { update, updateStatus, type UpdateProgress } from "../../runtime/update/core.ts";
import { StateRepository } from "../../state/state-repository.service.ts";
import type { FollowerSynchronizationConfiguration } from "../../synchronization/follower-sync-config.ts";
import {
  GuiAgentHarness, GuiAgentPolicy, type GuiAgentHarnessRead,
  GuiDoctorInput, GuiSourceServiceInput,
} from "../contract/administration.ts";
import { GuiQueries } from "../queries.ts";
import { EmptyBody, commandFailure, failureBody, mutationRoute, queryRoute, type GuiRoute } from "../routing.ts";
import { GuiOperations } from "../operations.ts";

const report = (operation: Effect.Effect<CliPayload, CliCommandFailure>) => operation.pipe(
  Effect.map((value) => ({ report: toJson(value), error: null })),
  Effect.catch((error) => error.details === undefined
    ? Effect.fail(error)
    : Effect.succeed({ report: toJson(error.details), error: failureBody(error.category, error.message, error.code) })),
);

/** Keep credential-bearing collections write-only, rather than editable redaction markers. */
const harnessResponse = (value: CliPayload) => {
  const safe = Schema.decodeUnknownSync(GuiAgentHarness)(sanitizeCliData(value, [], true));
  return {
    ...safe,
    arguments: safe.arguments?.some((argument) => argument.includes("[REDACTED]")) ? undefined : safe.arguments,
    environment: safe.environment?.some(({ name, value }) => `${name}${value}`.includes("[REDACTED]")) ? undefined : safe.environment,
  };
};

export const administrationRoutes = (
  onActivated: () => void,
  onDelivered: () => void,
  onSettled: () => void,
) => Effect.gen(function*() {
  const source = yield* SourceCommands;
  const follower = yield* FollowerCommands;
  const queries = yield* GuiQueries;
  const repository = yield* StateRepository;
  const operations = yield* GuiOperations;
  const sourceOnly = <A>(operation: Effect.Effect<A, CliCommandFailure>) => Effect.gen(function*() {
    if ((yield* queries.session()).role !== "source") return yield* new CliCommandFailure({
      category: "usage-or-configuration", message: "Source service settings require a Source Machine.",
    });
    return yield* operation;
  });
  // Agent policy and harness exist only on an enrolled Follower Machine, where runs call the agent. The configuration
  // read here is the role check and the route's own read, so no agent route reads it twice.
  const withFollower = <A>(operation: (configuration: FollowerSynchronizationConfiguration) => Effect.Effect<A, CliCommandFailure>) =>
    repository.getFollowerSynchronizationConfiguration().pipe(
      Effect.mapError(commandFailure),
      Effect.flatMap((configuration) => configuration === undefined
        ? Effect.fail(new CliCommandFailure({
          category: "usage-or-configuration", message: "Agent settings require an enrolled Follower Machine.",
        }))
        : operation(configuration)),
    );
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const updateFailure = (cause: unknown) => new CliCommandFailure({
    category: "human-action-required", message: cause instanceof Error ? cause.message : String(cause),
  });
  const status = () => toJson({
    platform: process.platform,
    ...updateStatus(root, buildIdentity.packageVersion),
  });
  const routes: GuiRoute[] = [
    queryRoute("/api/fleet-update", () => sourceOnly(source.fleetStatus()).pipe(Effect.map(toJson))),
    mutationRoute("POST", "/api/fleet-update", FleetStart, (input) => sourceOnly(source.startFleetUpdate(input)).pipe(Effect.map(toJson))),
    mutationRoute("POST", "/api/fleet-update/stop", Schema.Struct({ apply: Schema.Boolean }), (input) => sourceOnly(source.stopFleetUpdate(input.apply)).pipe(Effect.map(toJson))),
    queryRoute("/api/source-service", () => sourceOnly(report(source.serviceStatus()))),
    mutationRoute("POST", "/api/source-service", GuiSourceServiceInput,
      (input) => sourceOnly(source.installService(input)).pipe(Effect.map(toJson))),
    mutationRoute("DELETE", "/api/source-service", EmptyBody,
      () => sourceOnly(source.removeService()).pipe(Effect.map(toJson))),
    queryRoute("/api/agent/policy", () => withFollower((configuration) => Effect.succeed(toJson(configuration.agentPolicy)))),
    mutationRoute("PUT", "/api/agent/policy", GuiAgentPolicy, (input) => withFollower(() => follower.setAgentPolicy(input)).pipe(Effect.map(toJson))),
    queryRoute("/api/agent/harness", () => withFollower((configuration) => Effect.succeed(toJson(
      (configuration.agentHarness === undefined
        ? { configured: false } : { configured: true, value: harnessResponse(configuration.agentHarness) }) satisfies GuiAgentHarnessRead,
    )))),
    mutationRoute("PUT", "/api/agent/harness", GuiAgentHarness, (input) => withFollower((stored) => Effect.gen(function*() {
      if (JSON.stringify(input).includes("[REDACTED]")) return yield* new CliCommandFailure({
        category: "usage-or-configuration", message: "Redaction markers are not harness values. Reload settings and supply replacements only for fields you want to change.",
      });
      let message: string | undefined;
      if (input.kind === "custom" && input.model !== undefined) {
        message = "--model applies to codex and claude; pass a custom harness's model with --argument";
      } else if (input.kind !== "custom" && input.arguments !== undefined) {
        message = "--argument applies only to the custom harness; codex and claude get Canonfig's read-only flags";
      }
      for (const origin of input.allowedOrigins) {
        const problem = agentHarnessOriginProblem(origin);
        if (problem !== undefined) {
          message = problem;
          break;
        }
      }
      const unclassifiable = input.executableAuthorizations?.find((authorization) => isNestedCommandLauncher(authorization.executable));
      if (unclassifiable !== undefined) {
        message = `${unclassifiable.executable} launches nested commands that cannot be bounded by an execution model; remove it from the agent harness allowlist`;
      }
      if (message !== undefined) return yield* new CliCommandFailure({ category: "usage-or-configuration", message });
      const previous = stored.agentHarness;
      const configuration = {
        ...input,
        // An omitted write-only collection keeps its stored value. An explicit array replaces it.
        arguments: input.arguments ?? (input.kind === "custom" && previous?.kind === "custom" ? previous.arguments : undefined),
        environment: input.environment ?? previous?.environment,
      };
      return toJson(harnessResponse(yield* follower.setAgentHarness(configuration)));
    }))),
    // A failed probe is part of the report, not a failed request: the report's status and probes say what is wrong.
    mutationRoute("POST", "/api/doctor", GuiDoctorInput, (input) => follower.doctor({ noInput: true, timeoutMilliseconds: input.timeoutMilliseconds ?? 5_000 }).pipe(
      Effect.map(toJson),
      Effect.catch((error) => error.details === undefined ? Effect.fail(error) : Effect.succeed(toJson(error.details))),
    )),
    queryRoute("/api/update", () => Effect.try({ try: status, catch: updateFailure })),
    mutationRoute("POST", "/api/update/check", EmptyBody,
      () => Effect.tryPromise({
        try: (signal) => update(root, false, "manual", { signal }),
        catch: updateFailure,
      }).pipe(Effect.map(toJson))),
    mutationRoute("POST", "/api/update/apply", EmptyBody, () => {
      let journal: UpdateProgress | null = null;
      let installed = false;
      return operations.start(Effect.tryPromise({
        try: (signal) =>
          update(root, true, "manual", { signal, onProgress: (progress) => { journal = progress; } })
            .then((result) => {
              if (result.status === "updated") {
                installed = true;
                onActivated();
              }
              return result;
            })
            .finally(onSettled),
        catch: updateFailure,
      }).pipe(Effect.map(toJson)),
      () => Effect.succeed(toJson(journal)),
      () => { if (installed) onDelivered(); });
    }, 202),
  ];
  return routes;
});
