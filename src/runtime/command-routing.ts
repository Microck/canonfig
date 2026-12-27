import type { CliCommand } from "../cli/cli.ts";

/**
 * Which dispatcher owns a command line, decided from the argv tokens alone.
 *
 * These groups run their own dispatchers before `evaluateCli`. The entrypoint
 * imports each group's command graph only after it has chosen that group, so
 * this module must stay free of Effect and of every command module.
 */

const literalOperandOptions = new Set(["--argument", "--ssh-argument"]);

/**
 * Collects Canonfig-owned argv tokens before an unescaped `--` separator,
 * skipping literal operand tokens immediately following `--argument` or `--ssh-argument`.
 */
export const scanGlobalTokens = (args: ReadonlyArray<string>) => {
  const ownTokens: Array<string> = [];
  const ownIndices = new Set<number>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--") {
      return { ownTokens, ownIndices, separatorIndex: index };
    }
    ownTokens.push(argument);
    ownIndices.add(index);
    if (literalOperandOptions.has(argument) && index + 1 < args.length) {
      index += 1;
    }
  }
  return { ownTokens, ownIndices, separatorIndex: -1 };
};

export const noninteractiveArguments = (args: ReadonlyArray<string>) => {
  const remaining: string[] = [];
  let noInput = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--") {
      remaining.push(...args.slice(index));
      break;
    }
    if (argument === "--no-input") {
      noInput = true;
      continue;
    }
    remaining.push(argument);
    if (literalOperandOptions.has(argument) && index + 1 < args.length) {
      remaining.push(args[++index]!);
    }
  }
  return { args: remaining, noInput };
};

export const isSecretsCommand = (arguments_: ReadonlyArray<string>): boolean =>
  arguments_.filter((value) => value !== "--json")[0] === "secrets";

/** Drop only the selected dispatcher head, retaining global JSON flags. */
export const secretsArguments = (arguments_: ReadonlyArray<string>): ReadonlyArray<string> => {
  const head = arguments_.indexOf("secrets");
  return arguments_.filter((_, index) => index !== head);
};

/** Help switches and supported positional group-help forms precede version. */
export const groupHelpRequested = (arguments_: ReadonlyArray<string>): boolean => {
  const { ownTokens } = scanGlobalTokens(arguments_);
  const positional = ownTokens.filter((argument) => argument !== "--json");
  return ownTokens.includes("--help") || ownTokens.includes("-h")
    || ((positional[0] === "secrets" || positional[0] === "skills" || positional[0] === "update") && positional[1] === "help");
};

export const isSkillsCommand = (arguments_: ReadonlyArray<string>): boolean =>
  arguments_.filter((value) => value !== "--json")[0] === "skills";

export const skillsArguments = (arguments_: ReadonlyArray<string>): ReadonlyArray<string> => {
  const head = arguments_.indexOf("skills");
  return arguments_.filter((_, index) => index !== head);
};

/** MCP stdout is a protocol stream, so no JSON output option is accepted. */
export const validMcpRunArguments = (args: ReadonlyArray<string>): boolean =>
  args.length === 2 && args[0] === "run" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(args[1]!);

export const parseMcpProxyArguments = (args: ReadonlyArray<string>): { readonly port?: number } | undefined => {
  if (args.length === 1 && args[0] === "proxy") return {};
  const [command, flag, value] = args;
  if (args.length !== 3 || command !== "proxy" || flag !== "--port" || !value || !/^\d+$/u.test(value)) return undefined;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? { port } : undefined;
};

export const isReportIssueCommand = (args: ReadonlyArray<string>): boolean =>
  args.find((argument) => argument !== "--json") === "report-issue";

export type IssueReportingPreferenceCommand =
  | { readonly kind: "status" | "account" | "disable" }
  | { readonly kind: "enable"; readonly accountId: string; readonly revision: string };

type ReportIssueCommand = IssueReportingPreferenceCommand | { readonly kind: "preview" | "submit" | "automatic" };

export function parseReportIssueArguments(args: ReadonlyArray<string>): ReportIssueCommand | undefined {
  const [command, ...options] = args.filter((argument) => argument !== "--json");
  if (command !== "report-issue") return undefined;
  if (options[0] === "automatic") {
    const setting = options[1];
    if (options.length === 2 && (setting === "status" || setting === "account" || setting === "disable")) {
      return { kind: setting };
    }
    if (setting === "enable" && options.length === 6) {
      let accountId: string | undefined;
      let revision: string | undefined;
      for (let index = 2; index < options.length; index += 2) {
        const flag = options[index];
        const value = options[index + 1];
        if (flag === "--account" && accountId === undefined && value !== undefined) accountId = value;
        else if (flag === "--revision" && revision === undefined && value !== undefined) revision = value;
        else return undefined;
      }
      if (
        accountId !== undefined && /^[1-9]\d*$/u.test(accountId)
        && revision !== undefined && /^(?:absent|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.test(revision)
      ) {
        return { kind: "enable", accountId, revision };
      }
    }
    return undefined;
  }
  if (!options.includes("--stdin")) return undefined;
  if (options.length === 1) return { kind: "preview" };
  if (options.length === 2 && options.includes("--submit")) return { kind: "submit" };
  if (options.length === 2 && options.includes("--automatic")) return { kind: "automatic" };
  return undefined;
}

export const parseToolRunArguments = (args: ReadonlyArray<string>) => {
  const [action, id, separator, ...forwarded] = args;
  if (action !== "run" || id === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(id)
    || (separator !== undefined && separator !== "--")) return undefined;
  return { id, forwarded };
};

type DynamicNameTag = "Shield" | "History" | "Backup" | "Synchronize" | "Overlays" | "Import" | "Harnesses";

export const staticCommandNames = {
  Ui: "ui",
  SourceInit: "source.init",
  SourceScan: "source.scan",
  ToolsCheck: "tools.check",
  ToolsUpdate: "tools.update",
  SourceImportSkill: "source.import-skill",
  LocalSkillExport: "local.skills.export",
  LocalSkillCompare: "local.skills.compare",
  SourcePreview: "source.preview",
  SourcePublish: "source.publish",
  SourceServe: "source.serve",
  SourceServiceInstall: "source.service.install",
  SourceServiceStatus: "source.service.status",
  SourceServiceRemove: "source.service.remove",
  SourceInvite: "source.invite",
  SourceRevoke: "source.revoke",
  SourceUpdate: "source.update",
  SourceUpdateStatus: "source.update.status",
  SourceUpdateStop: "source.update.stop",
  FollowerEnroll: "follower.enroll",
  FollowerUnenroll: "follower.unenroll",
  Watch: "watch",
  WatchEnable: "watch.enable",
  WatchDisable: "watch.disable",
  WatchStatus: "watch.status",
  LocalPreservation: "local.preservation",
  Restore: "restore",
  Export: "export",
  Status: "status",
  Doctor: "doctor",
  ProfileList: "profile.list",
  ProfileShow: "profile.show",
  AgentPolicyGet: "agent.policy.get",
  AgentPolicySet: "agent.policy.set",
  TunnelConfigure: "tunnel.configure",
  TunnelStatus: "tunnel.status",
  TunnelRemove: "tunnel.remove",
  SetupPlan: "setup.plan",
  SetupApply: "setup.apply",
  SetupStatus: "setup.status",
  AgentHarnessGet: "agent.harness.get",
  AgentHarnessSet: "agent.harness.set",
  ScheduleSet: "schedule.set",
  ScheduleSetDefault: "schedule.set",
  ScheduleStatus: "schedule.status",
  ScheduleRun: "schedule.run",
  ScheduleRemove: "schedule.remove",
} as const satisfies Record<Exclude<CliCommand["_tag"], DynamicNameTag>, string>;

export const updateActions = ["status", "check", "apply", "preflight"];

// Keep early startup independent of the command graph. Fixed commands use
// their CLI names. A dynamic or separately dispatched route must opt in here.
const operations = new Set<string>([
  ...Object.values(staticCommandNames),
  ...updateActions.map((action) => `update.${action}`),
  "sync", "import", "report-issue", "tool.run", "mcp.run", "mcp.proxy",
  "secrets.set", "secrets.list", "secrets.remove", "secrets.sync",
  "skills.track", "skills.list", "skills.check", "skills.update", "skills.auto",
  "shield.status", "shield.enable", "shield.disable", "shield.ingest", "shield.install", "shield.run",
  "shield.add-plugin", "shield.review", "shield.include", "shield.exclude", "shield.duplicates", "shield.archive",
  "history", "history.enable", "history.disable", "history.push", "history.diff", "history.restore",
  "backup.status", "backup.configure", "backup.check", "backup.password", "backup.run", "backup.owners",
  "backup.preview", "backup.inspect",
  "backup.list", "backup.verify", "backup.drill", "backup.restore", "backup.prune", "backup.disable",
  "backup.enable", "backup.allow-credentials", "backup.deny-credentials", "backup.schedule",
  "harnesses", "harnesses.include", "harnesses.exclude", "agent.harness", "agent.policy",
  "local.changes", "local.changes.drop", "local.changes.keep", "local.changes.detach",
  "local.skills.list", "local.skills.add", "local.skills.remove", "local.mcp.status", "local.mcp.preserve", "local.mcp.project",
]);

/** Match whole argv tokens only. A path, ID or forwarded argument can never supply an operation name. */
export const commandOperation = (tokens: readonly string[]): string => {
  const [area, action, subcommand] = tokens;
  if (!area || area.includes(".")) return "unknown";
  if (area === "local") {
    const words = tokens.filter((word, i) => word !== "--harness" && tokens[i - 1] !== "--harness");
    if (words[1] === "changes" && (words[2] === undefined || words[2] === "list")) return "local.changes";
    const route = words.slice(0, 3);
    return route.length === 3 && !route.some((word) => word.includes(".")) && operations.has(route.join("."))
      ? route.join(".") : "unknown";
  }
  if (area === "source" && (action === "service" || action === "update") && subcommand && !subcommand.startsWith("-")) {
    const route = `source.${action}.${subcommand}`;
    return operations.has(route) ? route : "unknown";
  }
  if (action && !action.includes(".") && operations.has(`${area}.${action}`)) return `${area}.${action}`;
  if (action && (area === "watch" || area === "history" || area === "harnesses")) return "unknown";
  return operations.has(area) ? area : "unknown";
};
