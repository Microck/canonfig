import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { Effect, Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";

import { evaluateCli } from "../src/cli/cli.ts";
import { cliFailureCategories, exitCodeForFailure } from "../src/cli/exit-codes.ts";
import { renderCommandResult } from "../src/cli/command-output.ts";
import { nextSteps } from "../src/cli/next-steps.ts";
import { renderCliResult } from "../src/cli/render.ts";
import {
  classifiedErrorTags,
  describeRuntimeError,
} from "../src/cli/failure-taxonomy.ts";
import { InvalidProfileScheduleError } from "../src/domain/profile.ts";
import { InvalidScheduleError } from "../src/schedule/schedule-manager.errors.ts";
import { SourceNotInitializedError } from "../src/enrollment/enrollment.errors.ts";
import {
  MachineFilesystemError,
  ProcessTimeoutError,
} from "../src/machine/machine-state.errors.ts";

// fileURLToPath rather than URL.pathname: pathname keeps the leading slash on
// a Windows drive path and leaves percent-encoded characters encoded, either of
// which readdir would reject.
const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));

it("pins the classified error tags exposed in CLI JSON", () => {
  expect([...classifiedErrorTags()].sort()).toMatchInlineSnapshot(`
    [
      "ActionCycleError",
      "ActionExecutionError",
      "ActionKindMismatchError",
      "AgentExecutionCancelledError",
      "AgentExecutionTimeoutError",
      "AgentInputLimitError",
      "AgentOutputLimitError",
      "AgentProcessError",
      "AgentVerificationError",
      "ArchiveConflictError",
      "ArchiveIntegrityError",
      "ArchivePublicationError",
      "ArchiveRequestError",
      "ArchiveSecondaryError",
      "AuthoringConflict",
      "AuthoringInvalid",
      "BackupError",
      "BinaryArtifactError",
      "CanonicalFolderError",
      "ConflictingResourceTargetError",
      "CredentialStorageError",
      "DeniedAgentCapabilityError",
      "DependencyCycleError",
      "DiscoveryFilesystemError",
      "DiscoveryParseError",
      "DuplicateActionError",
      "DuplicateFollowerIdentityError",
      "DuplicateGroupError",
      "DuplicatePlannerInputError",
      "DuplicateResourceError",
      "EarlierStateFormatError",
      "EnrollmentConfigurationError",
      "EnrollmentFingerprintMismatchError",
      "EnrollmentSourceMismatchError",
      "EnrollmentStateConflictError",
      "EnrollmentTransportError",
      "ExecutableNotFoundError",
      "FileSizeLimitError",
      "FollowerNotFoundError",
      "FollowerSynchronizationConfigurationError",
      "HistoryError",
      "HumanActionRequiredError",
      "ImportChangedError",
      "ImportSizeLimitError",
      "InsufficientDiskError",
      "InvalidAgentResponseError",
      "InvalidAgentTaskError",
      "InvalidArtifactError",
      "InvalidBuildPolicyError",
      "InvalidConfigKeyError",
      "InvalidDiscoveryInputError",
      "InvalidExecutionPlanError",
      "InvalidFollowerCredentialError",
      "InvalidMachinePathError",
      "InvalidObservedStateError",
      "InvalidProfileScheduleError",
      "InvalidPublicationInputError",
      "InvalidPublicationSignatureError",
      "InvalidRecipeError",
      "InvalidRunTransitionError",
      "InvalidScheduleError",
      "InvalidSchedulerJobError",
      "InvalidTargetError",
      "InvalidTextTransitionError",
      "InvitationExpiredError",
      "InvitationNotFoundError",
      "InvitationReplayError",
      "MachineFilesystemError",
      "MachineRoleConflictError",
      "MalformedEnrollmentRequestError",
      "MissingActionReferenceError",
      "MissingArtifactError",
      "MissingBlobMetadataError",
      "MissingDependencyError",
      "MissingDesiredResourceError",
      "MissingExecutionResourceError",
      "MissingGroupReferenceError",
      "MissingObservedResourceError",
      "NativeServiceConfigurationError",
      "NativeServiceManagerError",
      "NativeServiceVerificationError",
      "PathTooLongError",
      "PlannerConflictingResourcePathError",
      "PlannerDependencyCycleError",
      "PlannerInvalidRecipeError",
      "PlannerInvalidResourcePathError",
      "PlannerMissingDependencyError",
      "PlannerPolicyKindMismatchError",
      "PlannerResourceKindMismatchError",
      "PlannerTextCompositionError",
      "PlannerVerificationContentMismatchError",
      "PlannerVerificationKindMismatchError",
      "PolicyKindMismatchError",
      "ProcessOutputLimitError",
      "ProcessStartError",
      "ProcessTimeoutError",
      "ProjectionHumanActionError",
      "PublicationSigningError",
      "PublicationSourceError",
      "RepositoryDecodeError",
      "RepositorySqlError",
      "ResourceSpecKindMismatchError",
      "RevisionImmutableError",
      "RevisionNotFoundError",
      "RevokedFollowerCredentialError",
      "RunLockHeldError",
      "RunOutcomeFollowUpError",
      "ScheduleHumanActionRequiredError",
      "ScheduleRunTimeoutError",
      "ScheduleVerificationError",
      "SecretTransferError",
      "SetupError",
      "SnapshotNotFoundError",
      "SourceCredentialMismatchError",
      "SourceNotInitializedError",
      "SourceVersionMismatchError",
      "StateInitializationError",
      "SynchronizationPlanChangedError",
      "TakeoverSnapshotError",
      "TransportIntegrityError",
      "TransportInterruptedError",
      "TransportMalformedResponseError",
      "TransportResourceNotFoundError",
      "TransportSizeLimitError",
      "TransportUnauthorizedError",
      "TunnelConfigurationError",
      "TunnelHostKeyBypassError",
      "TunnelHostKeyError",
      "TunnelProcessError",
      "TunnelReadinessError",
      "UnconfirmedPublicationError",
      "UnmanageableFilesystemModeError",
      "UnsupportedHarnessError",
      "UpdateTransitionError",
      "VerificationDigestMismatchError",
      "VerificationKindMismatchError",
    ]
  `);
});

const typescriptFiles = async (
  directory: string,
): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const found: Array<string> = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await typescriptFiles(path));
    else if (entry.name.endsWith(".ts")) found.push(path);
  }
  return found;
};

/**
 * Every tagged error declared anywhere in the source tree, by tag. The CLI
 * classifies failures from this tag alone, so an error type that is missing
 * from the taxonomy would fall through to exit 1 with a generic message.
 */
const declaredErrorTags = async (): Promise<ReadonlyMap<string, readonly string[]>> => {
  const tags = new Map<string, string[]>();
  for (const path of await typescriptFiles(sourceRoot)) {
    const source = await readFile(path, "utf8");
    for (
      const match of source.matchAll(
        /extends\s+(?:Schema\.|Data\.)?TaggedError<\w+>\(\)\(\s*"(?<tag>\w+)"/gu,
      )
    ) {
      const tag = match.groups?.tag;
      // CliCommandFailure is the terminal failure the taxonomy produces, not a
      // leaf error it classifies.
      if (tag !== undefined && tag !== "CliCommandFailure") {
        const paths = tags.get(tag) ?? [];
        paths.push(path);
        tags.set(tag, paths);
      }
    }
  }
  return tags;
};

describe("CLI failure taxonomy", () => {
  let declared: Awaited<ReturnType<typeof declaredErrorTags>>;
  beforeAll(async () => {
    declared = await declaredErrorTags();
  });

  it("classifies every tagged error declared in the source tree", () => {
    const classified = classifiedErrorTags();
    const missing = [...declared.keys()].filter((tag) => !classified.has(tag)).sort();
    expect(missing).toEqual([]);
  });

  it("assigns a unique tag to each error declaration", () => {
    expect([...declared].filter(([, paths]) => paths.length > 1)).toEqual([]);
  });

  it("classifies no error type that no longer exists", () => {
    const stale = [...classifiedErrorTags()]
      .filter((tag) => !declared.has(tag))
      .sort();
    expect(stale).toEqual([]);
  });

  it("never renders an error as its type name", () => {
    for (const tag of classifiedErrorTags()) {
      // An error carrying none of its declared fields is the worst case the
      // renderer has to survive; it must still not emit the bare tag.
      const described = describeRuntimeError(Object.assign(new Error(""), { _tag: tag }));
      expect(described.message).not.toBe(tag);
      expect(described.message.length).toBeGreaterThan(0);
    }
  });

  it("renders declared fields rather than the type name", () => {
    expect(
      describeRuntimeError(
        Object.assign(new Error(""), { _tag: "RevisionNotFoundError", revision: "rev-7" }),
      ).message,
    ).toBe("no published profile revision rev-7");
    expect(
      describeRuntimeError(
        Object.assign(new Error(""), {
          _tag: "ExecutableNotFoundError",
          executable: "canonfig",
          searched: ["/home/user/.local/bin", "/usr/bin"],
        }),
      ).message,
    ).toBe("canonfig was not found (searched: /home/user/.local/bin, /usr/bin)");
    expect(
      describeRuntimeError(
        Object.assign(new Error(""), {
          _tag: "ProcessTimeoutError",
          executable: "npm",
          timeoutMilliseconds: 600_000,
        }),
      ).message,
    ).toBe("npm did not finish within 600000 ms");
    expect(
      describeRuntimeError(
        Object.assign(new Error(""), {
          _tag: "PlannerVerificationKindMismatchError",
          resource: "link",
          kind: "file",
          method: "digest",
        }),
      ).message,
    ).toBe("resource link (file) cannot be verified by digest");
  });

  it("keeps invalid profile and native schedule diagnostics distinct", () => {
    expect(describeRuntimeError(new InvalidProfileScheduleError({
      id: "$scheduleDefault",
      reason: "invalid weekly time 29:00",
    }))).toMatchObject({
      category: "usage-or-configuration",
      message: "resource $scheduleDefault declares an invalid schedule: invalid weekly time 29:00",
    });
    expect(describeRuntimeError(new InvalidScheduleError({
      field: "localTime",
      message: "local time must use 24-hour HH:mm format",
    }))).toMatchObject({
      category: "usage-or-configuration",
      message: "local time must use 24-hour HH:mm format",
    });
  });

  it("prefers an error's own message over the fallback rendering", () => {
    expect(
      describeRuntimeError(
        Object.assign(new Error(""), {
          _tag: "MachineFilesystemError",
          operation: "open",
          path: "/tmp/x",
          message: "ENOENT: no such file or directory",
        }),
      ).message,
    ).toBe("ENOENT: no such file or directory");
  });

  it("treats an unclassified error as internal", () => {
    const described = describeRuntimeError(
      Object.assign(new Error(""), { _tag: "SomeBrandNewError" }),
    );
    expect(described.category).toBe("internal");
    expect(exitCodeForFailure(described.category)).toBe(1);
  });

  it("describes a duplicate follower identity without blaming the enrolling machine", () => {
    const described = describeRuntimeError(Object.assign(new Error("the follower identity is already enrolled"), {
      _tag: "DuplicateFollowerIdentityError",
    }));
    expect(described.message).toBe("the follower identity is already enrolled");
    expect(described.category).toBe("conflict-or-drift");
  });

  it("reserves exit 1 for defects, so deliberate refusals classify elsewhere", () => {
    // Each of these was previously misfiled as an internal error because the
    // type name matched none of the categorizer's words.
    for (
      const tag of [
        "DuplicateFollowerIdentityError",
        "DiscoveryFilesystemError",
        "ImportChangedError",
        "ImportSizeLimitError",
        "PublicationSigningError",
      ]
    ) {
      const described = describeRuntimeError(Object.assign(new Error(""), { _tag: tag }));
      expect(exitCodeForFailure(described.category)).not.toBe(1);
    }
  });
});

describe("tagged error rendering", () => {
  it("declares every tagged error through the shared factory", async () => {
    // The factory is the one place that gives every error a printable message
    // and Node's native inspection. A class built on `Schema.TaggedError`
    // directly would silently lose both.
    const direct: Array<string> = [];
    for (const path of await typescriptFiles(sourceRoot)) {
      if (path.endsWith(join("domain", "tagged-error.ts"))) continue;
      if (/Schema\.TaggedError</u.test(await readFile(path, "utf8"))) direct.push(path);
    }
    expect(direct).toEqual([]);
  });

  it("renders the declared fields as the message when a class declares none", () => {
    const error = new ProcessTimeoutError({
      executable: "powershell.exe",
      timeoutMilliseconds: 10_000,
    });
    const header = 'ProcessTimeoutError: executable="powershell.exe" timeoutMilliseconds=10000';
    expect(String(error)).toBe(header);
    expect(error.stack?.split("\n")[0]).toBe(header);
    // Node's native error rendering: header, stack frames, then the fields.
    expect(inspect(error)).toContain(header);
    expect(inspect(error)).toContain("\n    at ");
    expect(inspect(error)).toContain("timeoutMilliseconds: 10000");
  });

  it("keeps a declared message verbatim", () => {
    const error = new MachineFilesystemError({
      operation: "mutate managed path",
      path: "/managed/settings.json",
      message: "EACCES: permission denied",
    });
    expect(error.message).toBe("EACCES: permission denied");
    expect(String(error)).toBe("MachineFilesystemError: EACCES: permission denied");
    expect(inspect(error)).toContain("MachineFilesystemError: EACCES: permission denied");
  });

  it("leaves tag matching and the encoded fields unchanged", async () => {
    const error = new ProcessTimeoutError({ executable: "pwsh", timeoutMilliseconds: 1 });
    const encoded = { _tag: "ProcessTimeoutError", executable: "pwsh", timeoutMilliseconds: 1 };
    const caught = await Effect.runPromise(
      Effect.fail(error).pipe(
        Effect.catchTag("ProcessTimeoutError", (timeout) => Effect.succeed(timeout.executable)),
      ),
    );
    expect(caught).toBe("pwsh");
    expect(Schema.encodeSync(ProcessTimeoutError)(error)).toEqual(encoded);
    expect(JSON.parse(JSON.stringify(error))).toEqual(encoded);
    expect(Schema.decodeUnknownSync(ProcessTimeoutError)(encoded).message).toBe(
      'executable="pwsh" timeoutMilliseconds=1',
    );
  });

  it("keeps the taxonomy wording for a class that declares no message", () => {
    // The synthetic message must not displace the operator guidance the
    // taxonomy builds from `operation` for this error.
    const described = describeRuntimeError(
      new SourceNotInitializedError({ operation: "publish" }),
    );
    expect(described.message).toBe(
      "publish needs an initialized Source Machine; run 'canonfig source init' first",
    );
  });
});

describe("next steps after a failure", () => {
  const commands = ["usage", "status", "doctor", "sync.plan", "sync.apply", "setup.apply", "source.publish", "follower.enroll", "backup.run", "tunnel.start", "report-issue"];

  it("gives every classified error a step an agent can follow, whichever command failed", () => {
    // A tag's real category varies with its fields, so each one is tried with all of them.
    for (const code of [...classifiedErrorTags(), undefined]) {
      for (const category of cliFailureCategories) {
        for (const command of commands) {
          const label = `${command} ${category} ${code}`;
          const steps = nextSteps(command, undefined, exitCodeForFailure(category), code, "What went wrong.");
          expect(steps?.length, label).toBeGreaterThan(0);
          for (const step of steps!) {
            expect(step.why, label).not.toBe("");
            if (step.actor === "human") expect(step.instructions, label).not.toBe("");
            // The runtime routes report-issue before this parser sees it.
            else if (step.command !== "canonfig report-issue automatic status") expect(evaluateCli(step.command.split(" ").slice(1))._tag, `${label}: ${step.command}`).not.toBe("InvalidInput");
          }
        }
      }
    }
  });

  it("only offers a command that writes when it says so, and never repeats a failed check", () => {
    const steps = (command: string, category: Parameters<typeof exitCodeForFailure>[0], code?: string) =>
      nextSteps(command, undefined, exitCodeForFailure(category), code, "Message.")!;
    for (const code of classifiedErrorTags()) {
      for (const step of steps("source.publish", "usage-or-configuration", code)) {
        if (step.actor === "agent") expect(step.mutates, `${code}: ${step.command}`).toBe(step.command === "canonfig source init");
      }
    }
    // Each of these reads the same broken file again, so repeating it tells an agent nothing new.
    const checks = { "history.list": "canonfig history", "backup.status": "canonfig backup status", "tunnel.status": "canonfig tunnel status", status: "canonfig status", doctor: "canonfig doctor --no-input" };
    for (const [command, repeated] of Object.entries(checks)) {
      for (const code of [...classifiedErrorTags(), undefined]) {
        for (const category of cliFailureCategories) {
          const offered = steps(command, category, code).map((step) => step.actor === "agent" ? step.command : step.instructions);
          expect(offered, `${command} ${category} ${code}`).not.toContain(repeated);
        }
      }
    }
    for (const category of cliFailureCategories) {
      expect(steps("doctor", category)).not.toContainEqual(expect.objectContaining({ command: expect.stringContaining("doctor") }));
      expect(steps("status", category)).not.toContainEqual(expect.objectContaining({ command: "canonfig status" }));
    }
  });

  it("asks the owner for the machine's role when there is no folder yet", () => {
    const message = "/home/user/.canonfig/canonfig.jsonc: does not exist; scaffold the folder with 'canonfig setup plan --role source', or enroll this machine as a follower";
    expect(nextSteps("sync.apply", undefined, exitCodeForFailure("usage-or-configuration"), "CanonicalFolderError", message))
      .toEqual([{ actor: "human", instructions: message, why: "Only the owner can decide whether this machine is a Source or a Follower." }]);
  });

  it("adds the steps to a command's own failure text, and nothing to its success text", () => {
    const written: Array<string> = [];
    const io = { writeStdout: (text: string) => written.push(text), writeStderr: (text: string) => written.push(text), setExitCode: () => undefined };
    const failure = { command: "skills.update", message: "Upstream is gone.", human: "Upstream is gone.\n", json: false };
    renderCommandResult(io, { ...failure, exitCode: exitCodeForFailure("transport") });
    renderCommandResult(io, { ...failure, human: "2 skills updated\n", exitCode: 0 });
    expect(written).toEqual([expect.stringMatching(/^Upstream is gone\.\n\nNext steps:\n  canonfig doctor --no-input \(.*\)\n$/u), "2 skills updated\n"]);
  });

  it("prints the steps in JSON and for people", () => {
    const result = { command: "source.publish", code: "CanonicalFolderError", exitCode: exitCodeForFailure("usage-or-configuration"), message: "skills/a/SKILL.md: needs a description" };
    expect(JSON.parse(renderCliResult(result, "json")).next).toMatchInlineSnapshot(`
      [
        {
          "actor": "agent",
          "command": "canonfig sync --plan",
          "mutates": false,
          "why": "Correct what the message names in ~/.canonfig, on the Source if this machine is a Follower. This plan shows whether it is fixed.",
        },
      ]
    `);
    expect(renderCliResult(result, "human")).toContain("Next steps:\n  canonfig sync --plan");
  });
});
