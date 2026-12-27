import { Schema } from "effect";
import { ContentDigest } from "../domain/brand.ts";
import { CliExitCode, failureCategoryForExitCode, type CliFailureCategory } from "./exit-codes.ts";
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
    return [
      agent("local changes", "Some items were changed here in a way sync cannot save, so it left them alone. See each one, move what you want to keep into the file it comes from, then run 'canonfig local changes drop <path>' for an item marked droppable, or settle the others as their reason says, and sync again."),
      ...recordsOf(outcome.actions).flatMap(({ instructions, reason }) => human(instructions, reason)),
    ];
  }
  return [];
};

const isDigest = Schema.is(ContentDigest);

const expectPlan = (digest: CliPayload | undefined): string | undefined =>
  isDigest(digest) ? `--expect-plan ${digest}` : undefined;

const forStatus = (data: PayloadRecord | undefined): ReadonlyArray<NextStep> => {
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
  if (exitCode !== CliExitCode.success) return [agent("setup status", "Check the current setup status before retrying.")];
  const review = expectPlan(data?.planDigest);
  if (review === undefined) return [];
  if (data?.phase === "planned" || data?.phase === "failed") {
    return [agent(`setup apply ${review}`, "Review the setup plan before applying it.", true)];
  }
  return [];
};

const forSync = (command: string, data: PayloadRecord | undefined, exitCode: CliExitCode, code: string | undefined) => {
  if (code === "SynchronizationPlanChangedError") return planSync("The plan changed since it was reviewed.");
  if (code === "RunLockHeldError" || exitCode === CliExitCode.verificationOrApplyFailure) {
    return [agent("status", "Check the state of the Synchronization Run before retrying.")];
  }
  const steps = forOutcome(objectOf(data?.outcome));
  if (steps.length > 0 || command !== "sync.plan" || exitCode !== CliExitCode.success) return steps;
  const actions = recordsOf(objectOf(data?.plan)?.actions);
  const humanSteps = actions.flatMap(({ detail }) => {
    const action = objectOf(detail);
    return action?.kind === "human-action" ? human(action.instructions, action.reason) : [];
  });
  if (humanSteps.length > 0) return humanSteps;
  if (actions.some(({ kind }) => kind === "agent-task")) return [];
  const review = expectPlan(data?.planDigest);
  return actions.length === 0 || review === undefined
    ? []
    : [agent(`sync --apply ${review}${data?.noBackup === true ? " --no-backup" : ""}`, "Review the planned actions before applying them.", true)];
};

/** A conflict never stops a sync, so this follows whatever the run itself needs. */
const forLocalChanges = (data: PayloadRecord | undefined): ReadonlyArray<NextStep> =>
  recordsOf(data?.diagnostics).some(({ code }) => code === "LOCAL_CHANGE_CONFLICT")
    ? [agent("local changes", "A published update and this machine's own change touch the same text. See both, then run 'canonfig local changes keep <item>' or 'canonfig local changes drop <item>'.")]
    : [];

const checkMachine = (why: string) => agent("doctor --no-input", why);
const newInvitation = (why: string): NextStep => ({
  actor: "human",
  instructions: "On the Source, create a new invitation with 'canonfig source invite'. Then join again on this machine with 'canonfig follower enroll'. Never bypass an identity check.",
  why,
});

const correctFile = "Correct what the message names in ~/.canonfig, on the Source if this machine is a Follower. This plan shows whether it is fixed.";

/**
 * What to do about an error whose fix is known, by its `code`. A step must be safe to run as printed: a command that
 * reads, or one that writes only what the failed command needed and says so with `mutates`. Everything else falls
 * back to the first useful check for its category below.
 */
const recoveries: ReadonlyMap<string, (message: string) => ReadonlyArray<NextStep>> = new Map<string, (message: string) => ReadonlyArray<NextStep>>([
  ...["PublicationSigningError", "SourceNotInitializedError"].map((code) =>
    [code, () => [agent("source init", "Create this machine's Source identity, if it is meant to be the Source.", true)]] as const),
  ["HistoryError", () => [agent("history", "See the saved versions, the remote and the last push error.")]],
  ["BackupError", () => [agent("backup status", "See each backup's settings and last result.")]],
  // Without a folder the message offers both ways to start; otherwise it names the file to correct.
  ["CanonicalFolderError", (message) => message.includes("canonfig.jsonc: does not exist")
    ? human(message, "Only the owner can decide whether this machine is a Source or a Follower.")
    : message.includes("canonfig local changes")
    ? [agent("local changes", "See which published items this machine changed.")]
    : planSync(correctFile)],
  // The person's files are wrong, and the message names which one.
  ...[
    "AuthoringInvalid", "ConflictingResourceTargetError", "DependencyCycleError", "DuplicateGroupError",
    "DuplicateResourceError", "InvalidBuildPolicyError", "InvalidConfigKeyError", "InvalidProfileScheduleError",
    "InvalidPublicationInputError", "InvalidRecipeError", "InvalidTargetError", "MissingDependencyError",
    "MissingGroupReferenceError", "PlannerConflictingResourcePathError", "PlannerDependencyCycleError",
    "PlannerInvalidRecipeError", "PlannerInvalidResourcePathError", "PlannerMissingDependencyError",
    "PlannerPolicyKindMismatchError", "PlannerResourceKindMismatchError", "PlannerTextCompositionError",
    "PlannerVerificationContentMismatchError", "PlannerVerificationKindMismatchError", "PolicyKindMismatchError",
    "PublicationSourceError", "ResourceSpecKindMismatchError", "UnmanageableFilesystemModeError",
    "VerificationDigestMismatchError", "VerificationKindMismatchError",
  ].map((code) =>
    [code, () => planSync(correctFile)] as const),
  ["ExecutableNotFoundError", () => [checkMachine("Install the missing program or add it to PATH. This shows whether Canonfig finds it.")]],
  ["FollowerSynchronizationConfigurationError", () => [agent("status", "See whether this machine is enrolled, and with which Source.")]],
  ["SourceVersionMismatchError", () => [agent("--version", "Compare this release with the Source's, then update the older machine.")]],
  ["MachineRoleConflictError", () => [agent("status", "See this machine's role. The command belongs on the other kind of machine.")]],
  ["FollowerNotFoundError", () => [agent("status", "Use the name or ID of an enrolled Follower.")]],
  ["RunLockHeldError", () => [agent("status", "Wait for the other Canonfig process to finish, then run the command again.")]],
  ...["DuplicateFollowerIdentityError", "EnrollmentStateConflictError", "SourceCredentialMismatchError"].map((code) =>
    [code, () => [agent("status", "See this machine's enrollment before changing it.")]] as const),
  ...["TunnelConfigurationError", "TunnelHostKeyBypassError", "TunnelProcessError", "TunnelReadinessError"].map((code) =>
    [code, () => [agent("tunnel status", "See the tunnel's settings and last error.")]] as const),
  ["TunnelHostKeyError", (message) => human(message, "The SSH host key changed. Only a person can confirm that the new one is genuine.")],
  ["InsufficientDiskError", (message) => human(message, "Free disk space, then run the command again.")],
]);

const categoryRecovery = (category: CliFailureCategory, area: string, message: string): ReadonlyArray<NextStep> => {
  switch (category) {
    case "internal": return [
      checkMachine("Rule out a problem on this machine. This error is probably a Canonfig bug."),
      agent("report-issue automatic status", "See whether you may report the bug. Run the failed command again with CANONFIG_DEBUG=1 first, for a diagnostic to include."),
    ];
    case "usage-or-configuration": return [area === "usage"
      ? agent("--help", "Find the right command and options.")
      : checkMachine("Correct what the message names. This checks the rest of the setup.")];
    case "human-action-required": return [
      ...human(message, "A person has to do this."),
      checkMachine("Check the result before running the command again."),
    ];
    case "conflict-or-drift": return [agent("sync --plan", "See what differs. Keep local edits until their owner decides where they belong."), agent("status", "See the last sync and this machine's role.")];
    case "authentication-or-revocation": return [newInvitation("The Source and this machine no longer accept each other's identity.")];
    case "transport": return [checkMachine("See whether the Source, the tunnel or the login fails. If the Source was only busy, wait a few minutes and run the command again.")];
    case "verification-or-apply-failure": return [
      agent("status", "See the last sync and what it applied. A failed sync is safe to plan and apply again."),
      checkMachine("Find what stopped it on this machine."),
    ];
  }
};

/** The name a step's command gets in results: `canonfig sync --plan` is `sync.plan`, and `canonfig history` is `history.list`. */
const repeats = (step: NextStep, command: string): boolean => {
  if (step.actor === "human") return false;
  const name = step.command.split(" ").slice(1).filter((word) => word !== "--no-input").map((word) => word.replace(/^--/u, "")).join(".");
  return name === command || `${name}.list` === command || (command === "report-issue" && name.startsWith("report-issue."));
};

/** Every failure gets at least one step, so an agent never has to guess from the message alone. */
const forFailure = (command: string, message: string, exitCode: Exclude<CliExitCode, 0>, code: string | undefined): ReadonlyArray<NextStep> => {
  const area = command.split(".", 1)[0]!;
  const category = failureCategoryForExitCode(exitCode);
  // Tool updates ask package registries, not the Source.
  if (area === "tools" && category === "transport") return [agent("tools check", "A package registry did not answer. Wait a few minutes, then check again.")];
  // The command that just failed cannot explain itself. It helps again only once the step has said what to correct.
  const useful = (steps: ReadonlyArray<NextStep>) => steps.filter((step) => step.why === correctFile || !repeats(step, command));
  const known = useful(recoveries.get(code ?? "")?.(message) ?? []);
  if (known.length > 0) return known;
  const steps = useful(categoryRecovery(category, area, message));
  if (steps.length > 0) return steps;
  return [area === "doctor" ? agent("status", "See the last sync. The probes in this result name what failed.") : checkMachine("Find what is wrong on this machine.")];
};

/** Share next-step decisions across the CLI, browser and demo. */
export const nextSteps = (
  command: string,
  data: CliPayload | undefined,
  exitCode: CliExitCode = CliExitCode.success,
  code?: string,
  message = "",
): ReadonlyArray<NextStep> | undefined => {
  const steps = forCommand(command, data, exitCode, code);
  return exitCode === CliExitCode.success || (steps !== undefined && steps.length > 0) ? steps : forFailure(command, message, exitCode, code);
};

const forCommand = (command: string, data: CliPayload | undefined, exitCode: CliExitCode, code: string | undefined) => {
  if (command === "status") return forStatus(objectOf(data));
  if ((command === "local.skills.compare" || command === "local.skills.export") && objectOf(data)?.comparison === "shadowed") {
    return [agent("local changes", "The files match, but removing the local copy would reactivate an older edit. Review it first.")];
  }
  if (command.startsWith("setup.")) return forSetup(objectOf(data), exitCode);
  if (command.startsWith("sync.")) {
    return [...forSync(command, objectOf(data), exitCode, code), ...forLocalChanges(objectOf(data))];
  }
  return undefined;
};
