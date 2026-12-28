import { NATIVE_PLUGIN_HARNESSES } from "../projection/native-plugin.ts";
import { revisionSelector, type HistoryRequest } from "../gui/contract/history.ts";
import { BackupName, SnapshotId, type BackupRequest } from "../backup/backup.types.ts";
import { Option, Schema } from "effect";

import { isNestedCommandLauncher } from "../agent/agent-resolution.ts";
import {
  AgentModelToken,
  AgentSecretBindingSchema,
  agentHarnessOriginProblem,
  parseAgentSecretBinding,
} from "../domain/agent-harness-bounds.ts";
import {
  CertificateFingerprint,
  FollowerId,
  GroupName,
  InvitationCode,
  ProfileRevisionId,
  Timestamp,
} from "../domain/brand.ts";
import { AgentPolicy } from "../domain/identity.ts";
import { ExecutableAuthorizationSchema } from "../domain/synchronization.ts";
import type { EnrollmentInvitationGrant } from "../enrollment/enrollment.types.ts";
import { sourceEndpointUrl } from "../enrollment/tailnet.ts";
import { guiHostProblem, guiOrigin } from "../gui/server.ts";
import { keptLocalSkillName } from "../projection/folder.ts";
import { TARGET_IDS, type TargetId } from "../projection/model.ts";
import {
  defaultScheduleRunTimeoutMilliseconds,
  orderScheduleWeekdays,
  scheduleWeekdays,
  type SyncSchedule,
} from "../schedule/schedule-manager.types.ts";
import {
  AgentHarnessCapability,
  SupportedAgentHarness,
} from "../synchronization/follower-sync-config.ts";
import type { CliCommand, CliOutcome } from "./cli.ts";
import { CliExitCode } from "./exit-codes.ts";
import { uiUsage } from "./help.ts";
import type { CliOutputFormat } from "./render.ts";

interface Options {
  readonly positionals: ReadonlyArray<string>;
  readonly values: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly switches: ReadonlySet<string>;
}

interface AreaContext {
  readonly arguments_: ReadonlyArray<string>;
  readonly action: string | undefined;
  readonly rest: ReadonlyArray<string>;
  readonly format: CliOutputFormat;
  readonly noInput: boolean;
}

export const invalid = (message: string): CliOutcome => ({
  _tag: "InvalidInput",
  message,
  // Overwritten by evaluateCli, which is where the requested format is known.
  format: "human",
  exitCode: CliExitCode.usageOrConfiguration,
});

const command = (
  value: CliCommand,
  format: CliOutputFormat,
): CliOutcome => ({
  _tag: "Command",
  command: value,
  format,
  exitCode: CliExitCode.success,
});

const parseOptions = (
  arguments_: ReadonlyArray<string>,
  valueOptions: ReadonlySet<string>,
  switchOptions: ReadonlySet<string>,
  literalValueOption?: string,
): Options => {
  const positionals: Array<string> = [];
  const values = new Map<string, Array<string>>();
  const switches = new Set<string>();
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (!argument.startsWith("-")) {
      positionals.push(argument);
      continue;
    }
    if (switchOptions.has(argument)) {
      if (switches.has(argument)) {
        throw new Error(`Option may be specified only once: ${argument}`);
      }
      switches.add(argument);
      continue;
    }
    if (!valueOptions.has(argument)) throw new Error(`Unknown option: ${argument}`);
    const value = arguments_[index + 1];
    if (value === undefined || (value.startsWith("-") && argument !== literalValueOption)) {
      throw new Error(`Option requires a value: ${argument}`);
    }
    index += 1;
    const entries = values.get(argument) ?? [];
    entries.push(value);
    values.set(argument, entries);
  }
  return { positionals, values, switches };
};

const one = (
  options: Options,
  name: string,
  required = false,
): string | undefined => {
  const entries = options.values.get(name) ?? [];
  if (entries.length > 1) throw new Error(`Option may be specified only once: ${name}`);
  const value = entries[0];
  if (required && value === undefined) throw new Error(`Missing required option: ${name}`);
  return value;
};

const decodeOption = <Value>(
  decoder: (input: string) => Option.Option<Value>,
  value: string,
  label: string,
): Value => {
  const decoded = decoder(value);
  if (Option.isNone(decoded)) throw new Error(`Invalid ${label}: ${value}`);
  return decoded.value;
};

const parsePositiveInteger = (
  value: string,
  label: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number => {
  if (!/^[1-9]\d*$/u.test(value)) throw new Error(`Invalid ${label}: ${value}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > maximum) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return number;
};

const durationMilliseconds = (value: string): number => {
  const match = /^(?<amount>[1-9]\d*)(?<unit>ms|s|m|h)$/u.exec(value);
  if (match?.groups === undefined) throw new Error(`Invalid duration: ${value}`);
  const amount = parsePositiveInteger(match.groups.amount ?? "", "duration");
  const multiplier = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[
    match.groups.unit ?? ""
  ];
  if (multiplier === undefined || amount * multiplier > 86_400_000) {
    throw new Error("Invitation duration must not exceed 24h");
  }
  return amount * multiplier;
};

const invitationSchema = Schema.Struct({
  code: InvitationCode,
  nonce: Schema.NonEmptyString,
  endpoint: Schema.NonEmptyString,
  sourceFingerprint: CertificateFingerprint,
  tlsFingerprint: CertificateFingerprint,
  groups: Schema.Array(GroupName),
  expiresAt: Timestamp,
});

const decodeInvitation = (encoded: string): EnrollmentInvitationGrant => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid enrollment invitation");
  }
  const decoded = Schema.decodeUnknownOption(invitationSchema)(parsed);
  if (Option.isNone(decoded)) throw new Error("Invalid enrollment invitation");
  return decoded.value;
};

const parseSchedule = (
  calendar: string,
  timezone: string | undefined,
): SyncSchedule => {
  const daily = /^daily@(?<time>(?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(calendar);
  if (daily?.groups?.time !== undefined) {
    const schedule: SyncSchedule = {
      kind: "daily",
      localTime: daily.groups.time,
    };
    return timezone === undefined ? schedule : { ...schedule, timezone };
  }
  const weekly = /^weekly:(?<days>(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:,(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun))*)@(?<time>(?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(
    calendar,
  );
  const days = weekly?.groups?.days?.split(",");
  const localTime = weekly?.groups?.time;
  const decodedWeekdays = days?.map((day) =>
    decodeOption(
      Schema.decodeUnknownOption(Schema.Literals(scheduleWeekdays)),
      day,
      "schedule weekday",
    )
  );
  if (decodedWeekdays !== undefined && localTime !== undefined) {
    const schedule: SyncSchedule = {
      kind: "weekly",
      weekdays: orderScheduleWeekdays(decodedWeekdays),
      localTime,
    };
    return timezone === undefined ? schedule : { ...schedule, timezone };
  }
  throw new Error(`Invalid schedule calendar: ${calendar}`);
};

const parseSourceBindOptions = (
  arguments_: ReadonlyArray<string>,
  positionalError: string,
): { readonly hostname: "127.0.0.1" | "::1" | "tailnet"; readonly port: number } | { readonly error: string } => {
  const options = parseOptions(arguments_, new Set(["--host", "--port"]), new Set(["--tailnet"]));
  if (options.positionals.length > 0) return { error: positionalError };
  if (options.switches.has("--tailnet") && one(options, "--host") !== undefined) {
    return { error: "--tailnet cannot be combined with --host" };
  }
  const hostname = options.switches.has("--tailnet") ? "tailnet" : one(options, "--host") ?? "127.0.0.1";
  if (hostname !== "127.0.0.1" && hostname !== "::1" && hostname !== "tailnet") {
    return { error: `Invalid source host: ${hostname}` };
  }
  return {
    hostname,
    port: parsePositiveInteger(one(options, "--port") ?? "17342", "port", 65_535),
  };
};

const evaluateUiCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(["--port", "--host", "--origin"]), new Set(["--no-open", "--tailnet"]));
  if (options.positionals.length > 0) return invalid(`Usage: canonfig ${uiUsage}`);
  if (format === "json") return invalid("canonfig ui prints a browser sign-in URL and does not support --json");
  const port = one(options, "--port");
  const tailnet = options.switches.has("--tailnet");
  if (tailnet && (one(options, "--host") !== undefined || one(options, "--origin") !== undefined)) {
    return invalid("--tailnet cannot be combined with --host or --origin");
  }
  const host = tailnet ? "tailnet" : one(options, "--host") ?? "127.0.0.1";
  const hostProblem = tailnet ? undefined : guiHostProblem(host);
  if (hostProblem !== undefined) return invalid(hostProblem);
  const originValue = one(options, "--origin");
  const origin = originValue === undefined ? undefined : guiOrigin(originValue);
  if (origin !== undefined && "problem" in origin) return invalid(origin.problem);
  // A proxy forwards to one fixed address, so a random port would leave it nothing to reach.
  if (origin !== undefined && port === undefined) return invalid("--origin needs --port, the port your proxy forwards to");
  return command({
    _tag: "Ui",
    port: port === undefined ? 0 : parsePositiveInteger(port, "browser port", 65_535),
    open: !options.switches.has("--no-open"),
    host,
    origin: origin?.origin,
  }, format);
};

const evaluateSourceUpdate = (rest: ReadonlyArray<string>, format: CliOutputFormat): CliOutcome => {
  const options = parseOptions(rest, new Set(), new Set(["--apply"]));
  const subcommand = options.positionals[0];
  const apply = options.switches.has("--apply");
  if (options.positionals.length > 1) return invalid("source update accepts only status or stop");
  if (subcommand === "status" && !apply) {
    return command({ _tag: "SourceUpdateStatus" }, format);
  }
  if (subcommand === "stop") {
    return command({ _tag: "SourceUpdateStop", apply }, format);
  }
  if (subcommand !== undefined) {
    return invalid("Use source update [--apply], status, or stop [--apply]");
  }
  return command({ _tag: "SourceUpdate", apply }, format);
};

const evaluateSourceService = (rest: ReadonlyArray<string>, format: CliOutputFormat): CliOutcome => {
  const [serviceAction, ...serviceArguments] = rest;
  if (serviceAction === "install") {
    const bound = parseSourceBindOptions(serviceArguments, "source service install accepts only --host, --tailnet and --port");
    if ("error" in bound) return invalid(bound.error);
    return command({ _tag: "SourceServiceInstall", hostname: bound.hostname, port: bound.port }, format);
  }
  if (serviceAction === "status" || serviceAction === "remove") {
    if (serviceArguments.length > 0) return invalid(`source service ${serviceAction} accepts no arguments`);
    return command({ _tag: serviceAction === "status" ? "SourceServiceStatus" : "SourceServiceRemove" }, format);
  }
  return invalid(`Unknown source service command: ${serviceAction ?? ""}`);
};

const evaluateSourceInvite = (rest: ReadonlyArray<string>, format: CliOutputFormat): CliOutcome => {
  const options = parseOptions(
    rest,
    new Set(["--endpoint", "--expires", "--group", "--output", "--timeout-ms"]),
    new Set(),
  );
  if (options.positionals.length > 0) return invalid("source invite accepts only named options");
  let url: URL;
  try {
    url = sourceEndpointUrl(one(options, "--endpoint", true)!);
  } catch {
    return invalid("Source endpoint must be a loopback or tailnet HTTPS origin");
  }
  const groups = (options.values.get("--group") ?? []).map((value) =>
    decodeOption(Schema.decodeUnknownOption(GroupName), value, "group name")
  );
  return command({
    _tag: "SourceInvite",
    endpoint: url.origin,
    expiresInMilliseconds: durationMilliseconds(one(options, "--expires") ?? "15m"),
    outputPath: one(options, "--output", true)!,
    timeoutMilliseconds: parsePositiveInteger(
      one(options, "--timeout-ms") ?? "10000",
      "invitation delivery timeout",
      60_000,
    ),
    groups,
  }, format);
};

const evaluateSourceCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  switch (action) {
    case "init": {
      const options = parseOptions(rest, new Set(), new Set());
      if (options.positionals.length > 0) return invalid("canonfig source init accepts no arguments");
      return command({ _tag: "SourceInit" }, format);
    }
    case "scan": {
      const options = parseOptions(rest, new Set(), new Set(["--write"]));
      if (options.positionals.length > 0) return invalid("source scan reads ~/.canonfig/ and accepts only --write");
      return command({ _tag: "SourceScan", write: options.switches.has("--write") }, format);
    }
    case "import-skill": {
      const options = parseOptions(rest, new Set(["--reviewed-digest"]), new Set(["--apply"]));
      const reviewedDigest = one(options, "--reviewed-digest");
      if (options.positionals.length !== 1 || options.switches.has("--apply") !== (reviewedDigest !== undefined)) {
        return invalid("Usage: canonfig source import-skill <file> [--apply --reviewed-digest <digest>]");
      }
      return command({ _tag: "SourceImportSkill", file: options.positionals[0]!, reviewedDigest }, format);
    }
    case "preview":
      if (rest.length > 0) return invalid("source preview accepts no arguments");
      return command({ _tag: "SourcePreview" }, format);
    case "publish": {
      const options = parseOptions(rest, new Set(["--reviewer", "--reviewed-digest"]), new Set());
      if (options.positionals.length > 0) return invalid("source publish accepts only --reviewer and --reviewed-digest");
      return command({ _tag: "SourcePublish", reviewer: one(options, "--reviewer", true)!, reviewedDigest: one(options, "--reviewed-digest") }, format);
    }
    case "update": return evaluateSourceUpdate(rest, format);
    case "serve": {
      const bound = parseSourceBindOptions(rest, "source serve accepts only named options");
      if ("error" in bound) return invalid(bound.error);
      return command({ _tag: "SourceServe", hostname: bound.hostname, port: bound.port }, format);
    }
    case "service": return evaluateSourceService(rest, format);
    case "invite": return evaluateSourceInvite(rest, format);
    case "revoke": {
      const options = parseOptions(rest, new Set(), new Set());
      if (options.positionals.length !== 1) return invalid("Usage: canonfig source revoke <follower-id>");
      return command({
        _tag: "SourceRevoke",
        follower: decodeOption(Schema.decodeUnknownOption(FollowerId), options.positionals[0]!, "follower id"),
      }, format);
    }
    default: return invalid(`Unknown source command: ${action ?? ""}`);
  }
};

const evaluateFollowerCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  // The positional invitation below serves the private `--stdin`
  // redispatch built in main.ts from in-memory argv. Real process argv
  // carrying a positional invitation is refused there before parsing.
  if (action === "enroll") {
    const options = parseOptions(rest, new Set(["--name", "--timeout-ms"]), new Set(["--replace"]));
    if (options.positionals.length !== 1) {
      return invalid("Usage: canonfig follower enroll <invite> --name <name> [--timeout-ms <milliseconds>]");
    }
    const timeout = one(options, "--timeout-ms");
    return command({
      _tag: "FollowerEnroll",
      invitation: decodeInvitation(options.positionals[0]!),
      followerName: one(options, "--name", true)!,
      replace: options.switches.has("--replace"),
      timeoutMilliseconds: timeout === undefined
        ? undefined
        : parsePositiveInteger(timeout, "enrollment timeout", 300_000),
    }, format);
  }
  if (action === "unenroll") {
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length > 0) return invalid("follower unenroll accepts no arguments");
    return command({ _tag: "FollowerUnenroll" }, format);
  }
  return invalid(`Unknown follower command: ${action}`);
};

const evaluateProfileCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  if (action === "list") {
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length > 0) return invalid("canonfig profile list accepts no arguments");
    return command({ _tag: "ProfileList" }, format);
  }
  if (action === "show") {
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length !== 1) return invalid("Usage: canonfig profile show <revision-id>");
    return command({
      _tag: "ProfileShow",
      revision: decodeOption(Schema.decodeUnknownOption(ProfileRevisionId), options.positionals[0]!, "profile revision id"),
    }, format);
  }
  return invalid(`Unknown profile command: ${action ?? ""}`);
};

const evaluateSyncCommand = ({ arguments_, format, noInput }: AreaContext): CliOutcome => {
  const options = parseOptions(
    arguments_.slice(1),
    new Set(["--expect-plan"]),
    // --scheduled is set by the rendered native job; typing it by hand
    // is harmless but pointless without the scheduler's provenance.
    new Set(["--plan", "--apply", "--scheduled", "--no-backup", "--review-local"]),
  );
  if (options.positionals.length > 0) return invalid("sync accepts no positional arguments");
  if (options.switches.has("--plan") && options.switches.has("--apply")) {
    return invalid("--plan and --apply are mutually exclusive");
  }
  const expectedPlanDigest = one(options, "--expect-plan");
  if (expectedPlanDigest !== undefined && !options.switches.has("--apply")) {
    return invalid("--expect-plan requires --apply");
  }
  // Reviews hold exact local text for a person to read before applying.
  if (options.switches.has("--review-local")
    && (options.switches.has("--apply") || options.switches.has("--scheduled") || noInput)) {
    return invalid("--review-local requires an interactive --plan, not --apply, --scheduled, or --no-input");
  }
  return command({
    _tag: "Synchronize",
    expectedPlanDigest,
    mode: options.switches.has("--apply") ? "apply" : "plan",
    noInput,
    scheduled: options.switches.has("--scheduled"),
    noBackup: options.switches.has("--no-backup"),
    reviewLocal: options.switches.has("--review-local"),
  }, format);
};

const evaluateWatchCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(), new Set());
  const [watchAction, ...extra] = options.positionals;
  if (extra.length > 0) return invalid("Usage: canonfig watch [enable|disable|status]");
  switch (watchAction) {
    case undefined: return command({ _tag: "Watch" }, format);
    case "enable": return command({ _tag: "WatchEnable" }, format);
    case "disable": return command({ _tag: "WatchDisable" }, format);
    case "status": return command({ _tag: "WatchStatus" }, format);
    default: return invalid("Usage: canonfig watch [enable|disable|status]");
  }
};



const evaluateLocalCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  if (arguments_[1] === "skills" && (arguments_[2] === "export" || arguments_[2] === "compare")) {
    const exporting = arguments_[2] === "export";
    const options = parseOptions(arguments_.slice(3), new Set(exporting ? ["--output"] : []), new Set());
    const [name] = options.positionals;
    if (!name || options.positionals.length !== 1 || !keptLocalSkillName.test(name)) return invalid("Specify one local skill name.");
    return command(exporting
      ? { _tag: "LocalSkillExport", name, output: one(options, "--output", true)! }
      : { _tag: "LocalSkillCompare", name }, format);
  }
  const options = parseOptions(arguments_.slice(1), new Set(["--harness"]), new Set());
  const [policy, action, name, ...extra] = options.positionals;
  const selected = options.values.get("--harness");
  const harnesses: TargetId[] = [];
  for (const value of selected ?? []) {
    const id = TARGET_IDS.find((candidate) => candidate === value);
    if (id === undefined) return invalid(`Unknown harness: ${value}; expected one of ${TARGET_IDS.join(", ")}`);
    harnesses.push(id);
  }
  if (policy === "skills" && selected === undefined) {
    if (action === "list" && name === undefined) return command({ _tag: "LocalPreservation" }, format);
    if ((action === "add" || action === "remove") && name !== undefined && extra.length === 0) {
      if (!keptLocalSkillName.test(name)) return invalid("Invalid skill name: use lowercase letters, digits and hyphens, starting with a letter or digit.");
      return command({ _tag: "LocalPreservation", change: { skill: name, action } }, format);
    }
  }
  if (policy === "mcp" && name === undefined) {
    if (action === "status" && selected === undefined) return command({ _tag: "LocalPreservation" }, format);
    if (action === "preserve" || action === "project") {
      return command({
        _tag: "LocalPreservation",
        change: selected === undefined ? { preserveMcp: action === "preserve" } : { preserveMcp: action === "preserve", harnesses },
      }, format);
    }
  }
  if (policy === "changes" && selected === undefined && extra.length === 0) {
    if ((action === undefined || action === "list") && name === undefined) return command({ _tag: "Shield", input: { action: "changes" } }, format);
    if ((action === "drop" || action === "keep" || action === "detach") && name !== undefined) {
      // A held item is named by its path. A shell has usually expanded its ~ by now.
      if (action === "drop" && /^(?:~|\/|[A-Za-z]:[\\/])/u.test(name)) return command({ _tag: "Shield", input: { action: "drop-held", path: name } }, format);
      if (!/^(?:instructions|skills\/[A-Za-z0-9][A-Za-z0-9_-]*)$/u.test(name)) return invalid("Name the item as 'canonfig local changes' lists it: skills/<name>, instructions, or for drop the path of a held item.");
      return command({ _tag: "Shield", input: { action: "decide-change", decision: action, item: name } }, format);
    }
  }
  return invalid("Usage: canonfig local changes [list]|drop <item>|keep <item>|detach <item> | canonfig local skills list|add <name>|remove <name> | canonfig local mcp status|preserve|project [--harness <id>]...");
};

const evaluateRestoreCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(), new Set());
  if (options.positionals.length > 1) return invalid("Usage: canonfig restore [<snapshot>]");
  return command({ _tag: "Restore", snapshot: options.positionals[0] }, format);
};

const evaluateShieldCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  if (action === "install" || action === "run") {
    const [separator, executable, ...args] = rest;
    if (separator !== "--" || executable === undefined || executable.length === 0) return invalid(`Usage: canonfig shield ${action} -- <command> [arguments...]`);
    return command({ _tag: "Shield", input: { action, argv: [executable, ...args] } }, format);
  }
  const options = parseOptions(rest, new Set(action === "review" ? ["--digest", "--reviewer"] : action === "add-plugin" ? ["--harness", "--entry"] : []), new Set(action === "enable" ? ["--hard"] : []));
  if (action === "status" || action === "disable" || action === "ingest" || action === "enable" || action === "duplicates") {
    if (options.positionals.length !== 0) return invalid(`shield ${action} accepts no positional arguments`);
    return command({ _tag: "Shield", input: action === "enable" ? { action, hard: options.switches.has("--hard") } : { action } }, format);
  }
  if (action === "archive") {
    const selected = [];
    for (const pair of options.positionals) {
      const [name, digest, extra] = pair.split("=");
      if (!name || !keptLocalSkillName.test(name) || !digest || !/^[a-f0-9]{64}$/u.test(digest) || extra !== undefined) {
        return invalid("Use the name=digest pairs shown by canonfig shield duplicates.");
      }
      selected.push({ name, digest });
    }
    if (!selected.length) return invalid("Select at least one private Codex skill from canonfig shield duplicates.");
    return command({ _tag: "Shield", input: { action, selected } }, format);
  }
  const [id] = options.positionals;
  if (options.positionals.length !== 1 || id === undefined) return invalid("Use canonfig shield --help for commands and required arguments");
  if (action === "add-plugin") {
    const harness = NATIVE_PLUGIN_HARNESSES.find((candidate) => candidate === one(options, "--harness", true));
    if (harness === undefined) return invalid(`Native plugin harness must be one of ${NATIVE_PLUGIN_HARNESSES.join(", ")}`);
    return command({ _tag: "Shield", input: { action, directory: id, harness, entry: one(options, "--entry") } }, format);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(id)) return invalid("Plugin id must use lowercase letters, digits and hyphens");
  if (action === "include" || action === "exclude") return command({ _tag: "Shield", input: { action, id } }, format);
  if (action === "review") {
    const digest = one(options, "--digest", true)!;
    const reviewer = one(options, "--reviewer", true)!;
    if (!/^[a-f0-9]{64}$/u.test(digest) || reviewer.trim().length === 0) return invalid("Review requires a SHA-256 digest and a nonempty reviewer name");
    return command({ _tag: "Shield", input: { action, id, digest, reviewer } }, format);
  }
  return invalid("Unknown Shield command; use canonfig shield --help");
};

const evaluateHistoryCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  const history = (request: HistoryRequest) => command({ _tag: "History", request }, format);
  if (action === "enable") {
    const options = parseOptions(rest, new Set(["--remote", "--branch"]), new Set());
    if (options.positionals.length !== 0) return invalid("Usage: canonfig history enable [--remote <url>] [--branch <name>]");
    const remote = one(options, "--remote");
    return history({ action, branch: one(options, "--branch"), remote: remote === "" ? null : remote });
  }
  if (action === "diff" || action === "restore") {
    const options = parseOptions(rest, new Set(action === "restore" ? ["--reviewer"] : []), new Set());
    const [from, to] = options.positionals;
    if (from === undefined || !revisionSelector.test(from)
      || (action === "diff" ? options.positionals.length > 2 || (to !== undefined && !revisionSelector.test(to)) : to !== undefined)) {
      return invalid(action === "diff" ? "Usage: canonfig history diff <rev> [<rev>]" : "Usage: canonfig history restore <rev> [--reviewer <name>]");
    }
    if (action === "diff") return history(to === undefined ? { action, from } : { action, from, to });
    const reviewer = one(options, "--reviewer");
    return history(reviewer === undefined ? { action, revision: from } : { action, revision: from, reviewer });
  }
  if (rest.length === 0 && (action === undefined || action === "disable" || action === "push")) {
    return history({ action: action ?? "list" });
  }
  return invalid("Choose a history command. Run 'canonfig history --help' for usage.");
};

const evaluateBackupCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  if (action === "status" || action === "schedule") {
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length !== 0) return invalid(`backup ${action} accepts no arguments`);
    return command({ _tag: "Backup", request: { action } }, format);
  }
  if (action === "preview") {
    const options = parseOptions(rest, new Set(["--policy"]), new Set());
    if (options.positionals.length) return invalid("Usage: canonfig backup preview --policy <policy.json>");
    return command({ _tag: "Backup", request: { action: "preview-file", file: one(options, "--policy", true)! } }, format);
  }
  if (action === "configure") {
    const options = parseOptions(rest, new Set(["--policy"]), new Set(["--allow-credentials", "--paused"]));
    if (options.positionals.length !== 1) return invalid("Usage: canonfig backup configure <name> --policy <policy.json> [--allow-credentials] [--paused]");
    const name = decodeOption(Schema.decodeUnknownOption(BackupName), options.positionals[0]!, "backup policy name");
    return command({ _tag: "Backup", request: { action: "configure-file", name, paused: options.switches.has("--paused"), file: one(options, "--policy", true)!, allowCredentials: options.switches.has("--allow-credentials") } }, format);
  }
  if (action === "password" || action === "disable" || action === "enable" || action === "allow-credentials" || action === "deny-credentials" || action === "owners" || action === "prune" || action === "run" || action === "check") {
    const switches = action === "password" ? ["--stdin"] : action === "prune" ? ["--apply"] : action === "run" ? ["--scheduled"] : [];
    const options = parseOptions(rest, new Set(), new Set(switches));
    if (options.positionals.length !== 1) return invalid(`Usage: canonfig backup ${action} <name>${action === "password" ? " --stdin" : ""}`);
    const name = decodeOption(Schema.decodeUnknownOption(BackupName), options.positionals[0]!, "backup name");
    if (action === "password" && !options.switches.has("--stdin")) return invalid("Backup passwords must be piped through --stdin, never passed as arguments");
    const request: BackupRequest = action === "prune" ? { action, name, apply: options.switches.has("--apply") }
      : action === "run" ? { action, name, scheduled: options.switches.has("--scheduled") } : { action, name };
    return command({ _tag: "Backup", request }, format);
  }
  if (action === "list" || action === "inspect" || action === "verify" || action === "drill" || action === "restore") {
    const values = action === "restore" ? ["--owner", "--expect-key", "--to"] : action === "list" ? ["--owner"] : ["--owner", "--expect-key"];
    if (action === "inspect") values.push("--path");
    const switches = action === "restore" ? ["--apply", "--dry-run", "--replace", "--recover-credentials"] : action === "drill" ? ["--scheduled"] : [];
    const options = parseOptions(rest, new Set(values), new Set(switches));
    if (options.positionals.length < 1 || options.positionals.length > (action === "list" ? 1 : 2)) return invalid(`Usage: canonfig backup ${action} <name>${action === "list" ? "" : " [<snapshot>]"}`);
    const name = decodeOption(Schema.decodeUnknownOption(BackupName), options.positionals[0]!, "backup policy name");
    const ownerValue = one(options, "--owner");
    const owner = ownerValue === undefined ? undefined : decodeOption(Schema.decodeUnknownOption(BackupName), ownerValue, "backup owner");
    if (action === "list") return command({ _tag: "Backup", request: { action, name, owner } }, format);
    const snapshotValue = options.positionals[1];
    const snapshot = snapshotValue === undefined ? undefined : decodeOption(Schema.decodeUnknownOption(SnapshotId), snapshotValue, "backup snapshot id");
    const key = one(options, "--expect-key");
    const expectKey = key === undefined ? undefined : decodeOption(Schema.decodeUnknownOption(SnapshotId), key, "Source key fingerprint");
    if (action === "inspect") {
      const paths = options.values.get("--path");
      if (!paths?.length) return invalid("Specify at least one archive-relative file with --path");
      return command({ _tag: "Backup", request: { action, name, owner, snapshot, expectKey, paths } }, format);
    }
    if (action === "verify" || action === "drill") return command({ _tag: "Backup", request: { action, name, owner, snapshot, expectKey, scheduled: options.switches.has("--scheduled") } }, format);
    const path = one(options, "--to");
    const apply = options.switches.has("--apply");
    if ((path === undefined) === !apply) return invalid("Choose exactly one restore destination: --to <new-home> or --apply");
    if (path !== undefined && (options.switches.has("--replace") || options.switches.has("--dry-run"))) return invalid("--replace and --dry-run require --apply");
    if (apply && options.switches.has("--recover-credentials")) return invalid("--recover-credentials requires offline recovery with --to");
    const target = path === undefined
      ? { kind: "apply" as const, replace: options.switches.has("--replace"), dryRun: options.switches.has("--dry-run") }
      : { kind: "home" as const, path, recoverCredentials: options.switches.has("--recover-credentials") };
    return command({ _tag: "Backup", request: { action, name, owner, snapshot, expectKey, target } }, format);
  }
  return invalid("Choose a backup command; run 'canonfig backup --help' for usage");
};

const evaluateExportCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(["--output"]), new Set(["--include-harnesses", "--force"]));
  if (options.positionals.length > 0) {
    return invalid("Usage: canonfig export [--output <file.tar.gz>] [--include-harnesses] [--force]");
  }
  return command({
    _tag: "Export",
    output: one(options, "--output"),
    includeHarnesses: options.switches.has("--include-harnesses"),
    force: options.switches.has("--force"),
  }, format);
};

const evaluateImportCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(["--expect-key"]), new Set(["--dry-run", "--replace"]));
  const usage = "Usage: canonfig import <file.tar.gz> [--dry-run] [--replace] [--expect-key <fingerprint>]";
  if (options.positionals.length !== 1) return invalid(usage);
  // The fingerprint `canonfig status` shows on the Source: SHA-256 hex.
  const expectKey = one(options, "--expect-key")?.toLowerCase();
  if (expectKey !== undefined && !/^[0-9a-f]{64}$/u.test(expectKey)) {
    return invalid(`--expect-key takes the Source's signing key fingerprint, 64 hex digits as 'canonfig status' shows it on the Source. ${usage}`);
  }
  return command({
    _tag: "Import",
    archive: options.positionals[0]!,
    dryRun: options.switches.has("--dry-run"),
    replace: options.switches.has("--replace"),
    expectKey,
  }, format);
};

const evaluateHarnessesCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(), new Set());
  const [action, harness, ...extra] = options.positionals;
  if (action === undefined) return command({ _tag: "Harnesses" }, format);
  if ((action !== "include" && action !== "exclude") || harness === undefined || extra.length > 0) {
    return invalid("Usage: canonfig harnesses [include|exclude <harness>]");
  }
  const target = TARGET_IDS.find((id) => id === harness);
  if (target === undefined) return invalid(`Unknown harness: ${harness}; expected one of ${TARGET_IDS.join(", ")}`);
  return command({ _tag: "Harnesses", change: { action, harness: target } }, format);
};

const evaluateStatusCommand = ({ arguments_, format }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(["--follower"]), new Set());
  if (options.positionals.length > 0) return invalid("status accepts no positional arguments");
  const follower = one(options, "--follower");
  if (follower === undefined) return command({ _tag: "Status" }, format);
  return command({
    _tag: "Status",
    follower: decodeOption(Schema.decodeUnknownOption(FollowerId), follower, "follower id"),
  }, format);
};

const evaluateDoctorCommand = ({ arguments_, format, noInput }: AreaContext): CliOutcome => {
  const options = parseOptions(arguments_.slice(1), new Set(["--timeout-ms"]), new Set());
  if (options.positionals.length > 0) return invalid("doctor accepts no positional arguments");
  return command({
    _tag: "Doctor",
    noInput,
    timeoutMilliseconds: parsePositiveInteger(
      one(options, "--timeout-ms") ?? "5000",
      "doctor timeout",
      300_000,
    ),
  }, format);
};

const evaluateTunnelCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  if (action === "status") {
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length > 0) return invalid("canonfig tunnel status accepts no arguments");
    return command({ _tag: "TunnelStatus" }, format);
  }
  if (action === "remove") {
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length > 0) return invalid("canonfig tunnel remove accepts no arguments");
    return command({ _tag: "TunnelRemove" }, format);
  }
  if (action !== "configure") return invalid(`Unknown tunnel command: ${action ?? ""}`);
  const options = parseOptions(
    rest,
    new Set([
      "--invitation",
      "--ssh-host",
      "--ssh-port",
      "--ssh-user",
      "--ssh-host-key-file",
      "--ssh-executable",
      "--ssh-argument",
      "--timeout-ms",
    ]),
    new Set(),
    "--ssh-argument",
  );
  if (options.positionals.length > 0) return invalid("tunnel configure accepts only named options");
  return command({
    _tag: "TunnelConfigure",
    invitationPath: one(options, "--invitation", true)!,
    sshHost: one(options, "--ssh-host", true)!,
    sshPort: parsePositiveInteger(one(options, "--ssh-port") ?? "22", "SSH port", 65_535),
    sshUser: one(options, "--ssh-user", true)!,
    sshHostKeyPath: one(options, "--ssh-host-key-file", true)!,
    sshExecutable: one(options, "--ssh-executable"),
    sshArguments: options.values.get("--ssh-argument") ?? [],
    timeoutMilliseconds: parsePositiveInteger(one(options, "--timeout-ms") ?? "30000", "tunnel timeout", 300_000),
  }, format);
};

const evaluateSetupCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  if (action === "apply" || action === "status") {
    const options = parseOptions(rest, new Set(action === "apply" ? ["--expect-plan"] : []), new Set());
    if (options.positionals.length > 0) return invalid(`setup ${action} accepts no positional arguments`);
    return command(action === "apply"
      ? { _tag: "SetupApply", planDigest: one(options, "--expect-plan") }
      : { _tag: "SetupStatus" }, format);
  }
  if (action === "plan") {
    const options = parseOptions(
      rest,
      new Set(["--role", "--scope", "--file", "--intent", "--harness", "--import"]),
      new Set(["--import-all", "--no-import"]),
    );
    if (options.positionals.length > 0) return invalid("setup plan accepts only named options");
    const imports = options.values.get("--import") ?? [];
    const importModes = [imports.length > 0, options.switches.has("--import-all"), options.switches.has("--no-import")];
    if (importModes.filter(Boolean).length > 1) {
      return invalid("--import, --import-all and --no-import are mutually exclusive");
    }
    return command({
      _tag: "SetupPlan",
      role: one(options, "--role", true)!,
      scope: one(options, "--scope") ?? "full",
      files: options.values.get("--file") ?? [],
      intent: one(options, "--intent"),
      harnesses: options.values.get("--harness"),
      imports: options.switches.has("--no-import")
        ? { kind: "none" }
        : options.switches.has("--import-all")
        ? { kind: "all" }
        : imports.length > 0
        ? { kind: "some", requested: imports }
        : { kind: "offer" },
    }, format);
  }
  return invalid(`Unknown setup command: ${action ?? ""}`);
};

const evaluateAgentHarnessCommand = (rest: ReadonlyArray<string>, format: CliOutputFormat): CliOutcome => {
  if (rest.length === 0) return command({ _tag: "AgentHarnessGet" }, format);
  const [kind, ...harnessArguments] = rest;
  // `--argument` takes values that look like flags (`--argument --json`), so it is the literal option.
  const options = parseOptions(
    harnessArguments,
    new Set([
      "--executable",
      "--model",
      "--argument",
      "--allow-path",
      "--allow-leaf-executable",
      "--bind-secret",
      "--allow-origin",
      "--allow-capability",
      "--maximum-input-bytes",
    ]),
    new Set(),
    "--argument",
  );
  if (options.positionals.length > 0) return invalid("agent harness accepts one adapter kind and named options");
  // Built-ins own their flags and only take a model; a custom harness owns its whole command line.
  const model = one(options, "--model");
  const customArguments = options.values.get("--argument");
  if (kind === "custom" && model !== undefined) {
    return invalid("--model applies to codex and claude; pass a custom harness's model with --argument");
  }
  if (kind !== "custom" && customArguments !== undefined) {
    return invalid("--argument applies only to the custom harness; codex and claude get Canonfig's read-only flags");
  }
  const origins = options.values.get("--allow-origin") ?? [];
  for (const origin of origins) {
    const problem = agentHarnessOriginProblem(origin);
    if (problem !== undefined) return invalid(problem);
  }
  const configuration = Schema.decodeUnknownOption(
    Schema.Struct({
      kind: SupportedAgentHarness,
      executable: Schema.NonEmptyString,
      model: Schema.optional(AgentModelToken),
      arguments: Schema.optional(Schema.Array(Schema.String)),
      maximumInputBytes: Schema.Int.check(
        Schema.isGreaterThan(0),
        Schema.isLessThanOrEqualTo(1024 * 1024),
      ),
      allowedPaths: Schema.Array(Schema.NonEmptyString),
      allowedExecutables: Schema.Array(Schema.NonEmptyString),
      executableAuthorizations: Schema.Array(ExecutableAuthorizationSchema),
      secretBindings: Schema.Array(AgentSecretBindingSchema),
      allowedOrigins: Schema.Array(Schema.NonEmptyString),
      allowedCapabilities: Schema.Array(AgentHarnessCapability),
    }),
  )({
    kind,
    executable: one(options, "--executable", true),
    model,
    arguments: customArguments,
    maximumInputBytes: parsePositiveInteger(
      one(options, "--maximum-input-bytes") ?? `${1024 * 1024}`,
      "agent harness maximum input bytes",
      1024 * 1024,
    ),
    allowedPaths: options.values.get("--allow-path") ?? [],
    allowedExecutables: [...new Set(options.values.get("--allow-leaf-executable") ?? [])],
    secretBindings: (options.values.get("--bind-secret") ?? []).map(parseAgentSecretBinding),
    executableAuthorizations: (options.values.get("--allow-leaf-executable") ?? [])
      .map((executable) => ({ executable, behavior: "leaf" as const })),
    allowedOrigins: origins,
    allowedCapabilities: options.values.get("--allow-capability") ?? [],
  });
  if (Option.isNone(configuration)) return invalid("Invalid agent harness configuration");
  const unclassifiable = configuration.value.executableAuthorizations.find(
    (authorization) => isNestedCommandLauncher(authorization.executable),
  );
  if (unclassifiable !== undefined) {
    return invalid(
      `${unclassifiable.executable} launches nested commands that cannot be bounded by an execution model; remove it from the agent harness allowlist`,
    );
  }
  return command({ _tag: "AgentHarnessSet", configuration: configuration.value }, format);
};

const evaluateAgentCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  if (action === "policy") {
    // Reject unknown options before reading the policy, so an option typo is
    // reported as an unknown option rather than as an invalid policy name.
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length === 0) return command({ _tag: "AgentPolicyGet" }, format);
    if (options.positionals.length === 1) {
      return command({
        _tag: "AgentPolicySet",
        policy: decodeOption(Schema.decodeUnknownOption(AgentPolicy), options.positionals[0]!, "agent policy"),
      }, format);
    }
    return invalid("Usage: canonfig agent policy [policy]");
  }
  if (action === "harness") return evaluateAgentHarnessCommand(rest, format);
  return invalid(`Unknown agent command: ${action}`);
};

const evaluateScheduleCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  // Separate options from positionals before judging the argument count, so
  // a stray argument is reported as the stray argument rather than making
  // the action itself look unknown.
  if (action === "run") {
    const options = parseOptions(rest, new Set(["--timeout-ms"]), new Set());
    if (options.positionals.length > 0) return invalid("canonfig schedule run accepts no positional arguments");
    return command({
      _tag: "ScheduleRun",
      timeoutMilliseconds: parsePositiveInteger(
        one(options, "--timeout-ms") ?? String(defaultScheduleRunTimeoutMilliseconds),
        "schedule run timeout",
        Number.MAX_SAFE_INTEGER,
      ),
    }, format);
  }
  if (action === "status" || action === "remove") {
    const options = parseOptions(rest, new Set(), new Set());
    if (options.positionals.length > 0) return invalid(`canonfig schedule ${action} accepts no arguments`);
    return command({ _tag: action === "status" ? "ScheduleStatus" : "ScheduleRemove" }, format);
  }
  if (action === "set") {
    const options = parseOptions(rest, new Set(["--timezone", "--executable", "--tool-dir"]), new Set(["--default"]));
    const toolDirectory = one(options, "--tool-dir");
    if (options.switches.has("--default")) {
      if (options.positionals.length > 0 || options.values.has("--timezone") || options.values.has("--executable")) {
        return invalid(
          "canonfig schedule set --default takes no calendar, --timezone, or --executable: it installs the selected profile's scheduleDefault in this machine's time zone",
        );
      }
      return command({ _tag: "ScheduleSetDefault", toolDirectory }, format);
    }
    if (options.positionals.length !== 1) {
      return invalid("Usage: canonfig schedule set <calendar> | canonfig schedule set --default");
    }
    return command({
      _tag: "ScheduleSet", toolDirectory, executable: one(options, "--executable"),
      schedule: parseSchedule(options.positionals[0]!, one(options, "--timezone")),
    }, format);
  }
  return invalid(`Unknown schedule command: ${action ?? ""}`);
};

const evaluateToolsCommand = ({ action, rest, format }: AreaContext): CliOutcome => {
  if (action !== "check" && action !== "update") return invalid(`Unknown tools command: ${action ?? ""}`);
  const options = parseOptions(rest, new Set(["--name"]), new Set(action === "update" ? ["--apply", "--dry-run"] : []));
  if (options.positionals.length > 0) return invalid(`tools ${action} takes tool names only through --name`);
  const names = [...new Set(options.values.get("--name") ?? [])];
  if (action === "check") return command({ _tag: "ToolsCheck", names }, format);
  const apply = options.switches.has("--apply");
  if (apply && options.switches.has("--dry-run")) return invalid("tools update accepts --apply or --dry-run, not both");
  return command({ _tag: "ToolsUpdate", names, apply }, format);
};

const commandGroups = new Set(["source", "tools", "follower", "profile", "tunnel", "setup", "agent", "schedule"]);

const areaEvaluators = new Map<string, (context: AreaContext) => CliOutcome>([
  ["ui", evaluateUiCommand],
  ["source", evaluateSourceCommand],
  ["tools", evaluateToolsCommand],
  ["follower", evaluateFollowerCommand],
  ["profile", evaluateProfileCommand],
  ["sync", evaluateSyncCommand],
  ["watch", evaluateWatchCommand],
  ["local", evaluateLocalCommand],
  ["restore", evaluateRestoreCommand],
  ["shield", evaluateShieldCommand],
  ["history", evaluateHistoryCommand],
  ["backup", evaluateBackupCommand],
  ["export", evaluateExportCommand],
  ["import", evaluateImportCommand],
  ["harnesses", evaluateHarnessesCommand],
  ["status", evaluateStatusCommand],
  ["tunnel", evaluateTunnelCommand],
  ["setup", evaluateSetupCommand],
  ["doctor", evaluateDoctorCommand],
  ["agent", evaluateAgentCommand],
  ["schedule", evaluateScheduleCommand],
]);

export const evaluateCommand = (
  arguments_: ReadonlyArray<string>,
  format: CliOutputFormat,
  noInput: boolean,
): CliOutcome => {
  const [area, action, ...rest] = arguments_;
  try {
    if (area !== undefined && commandGroups.has(area) && action === undefined) {
      return invalid(`Missing ${area} command`);
    }
    const evaluator = area === undefined ? undefined : areaEvaluators.get(area);
    if (evaluator === undefined) return invalid(`Unknown argument: ${area ?? ""}`);
    return evaluator({ arguments_, action, rest, format, noInput });
  } catch (error) {
    return invalid(error instanceof Error ? error.message : "Invalid command input");
  }
};
