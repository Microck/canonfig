import { Schema } from "effect";
import { ContentDigest } from "../domain/brand.ts";
import { CliExitCode } from "./exit-codes.ts";
import type { CliPayload } from "./source-commands.ts";

const isText = Schema.is(Schema.String);
const isNumber = Schema.is(Schema.Number);
const isBoolean = Schema.is(Schema.Boolean);

export type PayloadRecord = { readonly [key: string]: CliPayload | undefined };

export const isList = (value: CliPayload | undefined): value is ReadonlyArray<CliPayload> =>
  Array.isArray(value);

/** The object member of the CliPayload union, or undefined for every other member. */
export const objectOf = (value: CliPayload | undefined): PayloadRecord | undefined => {
  if (
    value === undefined
    || value === null
    || isList(value)
    || isText(value)
    || isNumber(value)
    || isBoolean(value)
  ) return undefined;
  return value;
};

export const recordsOf = (value: CliPayload | undefined): ReadonlyArray<PayloadRecord> =>
  isList(value)
    ? value.flatMap((entry) => {
      const object = objectOf(entry);
      return object === undefined ? [] : [object];
    })
    : [];

export type NextStep =
  | { readonly actor: "agent"; readonly command: string; readonly why: string; readonly mutates: boolean }
  | { readonly actor: "human"; readonly instructions: string; readonly why: string };

const agent = (command: string, why: string, mutates = false): NextStep =>
  ({ actor: "agent", command: `canonfig ${command}`, why, mutates });

const human = (instructions: CliPayload | undefined, why: CliPayload | undefined): ReadonlyArray<NextStep> =>
  isText(instructions) && isText(why)
    ? [{ actor: "human", instructions, why }]
    : [];

const planSync = (why: string) => [agent("sync --plan", why)];

const forOutcome = (outcome: PayloadRecord | undefined): ReadonlyArray<NextStep> => {
  if (outcome?.outcome === "HumanActionRequired") {
    return recordsOf(outcome.actions).flatMap(({ instructions, reason }) => human(instructions, reason));
  }
  if (outcome?.outcome === "FollowerDrift") {
    return planSync("Follower Drift needs review before applying changes.");
  }
  return [];
};

const isDigest = Schema.is(ContentDigest);

const expectPlan = (digest: CliPayload | undefined): string | undefined =>
  isDigest(digest) ? `--expect-plan ${digest}` : undefined;

const forStatus = (data: PayloadRecord | undefined): ReadonlyArray<NextStep> => {
  const recovery = objectOf(data?.activeRecovery);
  if (recovery !== undefined) {
    return recovery.owner === undefined
      ? [agent("recover --no-input", "Finish or roll back the open Synchronization Run.", true)]
      : human(recovery.next, "A process is still applying the Synchronization Run.");
  }
  if (data?.enrollmentRecovery !== undefined) {
    return human(data.enrollmentRecovery, "Enrollment recovery is pending.");
  }
  const lastOutcome = objectOf(objectOf(data?.lastRun)?.outcome);
  const steps = forOutcome(lastOutcome);
  if (steps.length > 0) return steps;
  if (lastOutcome?.outcome === "Failed") return planSync("The last Synchronization Run failed.");
  const lifecycle = objectOf(data?.lifecycle);
  const convergence = objectOf(lifecycle?.converged);
  return convergence?.reached === false && isText(convergence.revision)
    ? planSync("The authorized Profile Revision has yet to reach Convergence.")
    : [];
};

const forSetup = (data: PayloadRecord | undefined, exitCode: CliExitCode) => {
  if (exitCode !== CliExitCode.success) return [agent("setup status", "Check the current setup stage before retrying.")];
  const review = expectPlan(data?.planDigest);
  if (review === undefined) return [];
  if (data?.stage === "apply") return [agent(`setup apply ${review}`, "The setup plan has been approved.", true)];
  if (data?.stage === "approve" || data?.approved === false) {
    return [agent(`setup approve --approver <name> ${review}`, "Review the setup plan before approving it.", true)];
  }
  return [];
};

const forSync = (command: string, data: PayloadRecord | undefined, exitCode: CliExitCode, code: string | undefined) => {
  if (code === "SynchronizationPlanChangedError") return planSync("The plan changed since it was reviewed.");
  if (code === "ActiveRunExistsError" || code === "RunLockHeldError" || exitCode === CliExitCode.verificationOrApplyFailure) {
    return [agent("status", "Check the state of the Synchronization Run before retrying.")];
  }
  if (command === "abandon" && data?.abandoned === true) return planSync("The open Synchronization Run was abandoned.");
  const steps = forOutcome(objectOf(data?.outcome));
  if (steps.length > 0 || command !== "sync.plan" || exitCode !== CliExitCode.success) return steps;
  const actions = recordsOf(objectOf(data?.plan)?.actions);
  const humanSteps = actions.flatMap(({ detail }) => {
    const action = objectOf(detail);
    return action?.kind === "human-action" ? human(action.instructions, action.reason) : [];
  });
  if (humanSteps.length > 0) return humanSteps;
  if (actions.some(({ kind }) => kind === "drift-conflict")) {
    return human("Review the conflicts and decide where to keep each local edit.", "Follower Drift blocks application.");
  }
  if (actions.some(({ kind }) => kind === "agent-task")) return [];
  const review = expectPlan(data?.planDigest);
  return actions.length === 0 || review === undefined
    ? []
    : [agent(`sync --apply ${review}${data?.noBackup === true ? " --no-backup" : ""}`, "Review the planned actions before applying them.", true)];
};

/** Share next-step decisions across the CLI, browser and demo. */
export const nextSteps = (
  command: string,
  data: CliPayload | undefined,
  exitCode: CliExitCode = CliExitCode.success,
  code?: string,
): ReadonlyArray<NextStep> | undefined => {
  if (command === "status") return forStatus(objectOf(data));
  if (command.startsWith("setup.")) return forSetup(objectOf(data), exitCode);
  if (command.startsWith("sync.") || command === "recover" || command === "abandon") {
    return forSync(command, objectOf(data), exitCode, code);
  }
  return undefined;
};
