import { groupHelpRequested, scanGlobalTokens } from "../runtime/command-routing.ts";
import { maximumSecretBytes, SECRET_SHARE_GROUP } from "../secrets/secret-limits.ts";
import { buildIdentity } from "../runtime/build-identity.ts";
import { CliExitCode, cliFailureCategories, exitCodeForFailure } from "./exit-codes.ts";

// This module and its imports load no Effect and no command graph: the
// entrypoint answers help and --version from here before importing anything
// heavy, which is most of what a CLI start used to cost.

export const programName = "canonfig";
export const programDisplayName = "Canonfig";
export const programVersion = "9.5.1";

const helpHeader = `${programDisplayName} ${programVersion}`;

/**
 * One command group as it appears in help. `areas` are the first argv tokens
 * that select the group, so `canonfig restore --help` finds the sync
 * group. Groups dispatched before `evaluateCli` (secrets, skills, update)
 * have their own detailed help. The global listing still names them so no
 * group is discoverable only from the website.
 */
export interface HelpGroup {
  readonly title: string;
  readonly areas: ReadonlyArray<string>;
  readonly usage: ReadonlyArray<string>;
  readonly notes?: ReadonlyArray<string> | undefined;
}

export const uiUsage = "ui [--port <n>] [--tailnet | --host <address>] [--origin <https-url>] [--no-open]";

export const secretsHelpCommands = ["set", "list", "remove", "sync"] as const;

export const secretsHelpText = `Canonfig shared secrets

Usage: canonfig secrets <command> [options]

Commands:
  set <name>      Read a secret from stdin and store it securely
  list            List secret names and origins
  remove <name>   Remove a stored secret
  sync            Pull authorized secrets from the enrolled source

Options:
  --json          Emit machine-readable JSON
  -h, --help      Show help

Secret values are accepted only through stdin and are never printed. Piped
values are stored byte for byte, trailing newlines included. At a terminal,
entry is hidden and the Enter that ends it is not stored. Values hold at most
${maximumSecretBytes} bytes of UTF-8 and no NUL bytes.
Followers must be enrolled with the ${SECRET_SHARE_GROUP} group to receive them.
`;

export const skillsHelp = `Canonfig upstream skill updates

Usage: canonfig skills <track|list|check|update|auto> [options]

  track   Record upstream provenance for an existing, matching skill
  list    List configured sources (no network)
  check   Compare upstream and local state without changing installed files
  update  Preview updates; --apply is required to replace installed skills
  auto    Preview once; --apply runs periodic updates, --once supports schedulers

  --root <path>     Root containing installed skills (default: ~/.canonfig, the
                    Canonical Folder whose skills/ the Source publishes)
  --config <path>   Root-relative source configuration (default: skills-sources.json)
  --name <id>       Skill name; repeat to select updates (default: all tracked)
  --path <path>     Root-relative installed directory, required for track
  --source <repo>   HTTPS Git URL or local repository path, required for track
  --ref <ref>       Explicit upstream branch, tag or commit, required for track
  --subdir <path>   Skill directory inside upstream repository (default: .)
  --apply           Apply an update after conflict checks; no force overwrite
  --interval <sec>  auto cadence after each pass (default 86400; 60..604800)
  --once            auto: one pass instead of a continuous foreground worker
  --dry-run         Explicit update preview (same as update without --apply)
  --json            Emit canonfig.cli/v1 structured output
  --no-input        Never prompt (all commands are noninteractive)

No skill scripts, Git hooks or install commands are executed. HTTPS sources
must be publicly accessible; credential helpers and interactive login are disabled.
`;

export const updateHelp = `Usage: canonfig update <status|check|apply|preflight> [options]

status: print installed version, update eligibility, and any interrupted update.
check: query the official npm registry for the newest stable release in this major.
apply [--apply]: preview or install that release (staging, verifying, and keeping a backup).
preflight: report this executable's exact version and supported state format.

Only a user-private global npm prefix under your home is supported.
Source and Followers pair on the same major.minor; use \`canonfig source update --apply\`
on a Source Machine to roll out its release to enrolled Followers.
--json emits structured results. Installing requires --apply.
`;

export const helpGroups: ReadonlyArray<HelpGroup> = [
  {
    title: "Canonical Folder history",
    areas: ["history"],
    usage: [
      "history",
      "history enable [--remote <url>] [--branch <name>]",
      "history disable",
      "history push",
      "history diff <rev> [<rev>]",
      "history restore <rev> [--reviewer <name>]",
    ],
    notes: [
      "Record authored files on Source publish or standalone sync --apply.",
      "History is plaintext. A remote requires Git and gitleaks.",
      "Omitting --remote keeps the saved remote. Use --remote '' to remove it.",
      "Use a Profile Revision number or a commit prefix of at least seven hex characters.",
      "Restoring on a Source requires --reviewer and publishes the restored content.",
    ],
  },
  {
    title: "Backups",
    areas: ["backup"],
    usage: [
      "backup status",
      "backup configure <name> --policy <policy.json> [--allow-credentials] [--paused]",
      "backup check <name>",
      "backup preview --policy <policy.json>",
      "backup password <alias> --stdin",
      "backup run <name>",
      "backup owners <name>",
      "backup list <name> [--owner <owner>]",
      "backup inspect <name> [<snapshot>] --path <archive-path> [--path <archive-path>...] [--owner <owner>] [--expect-key <fingerprint>]",
      "backup verify|drill <name> [<snapshot>] [--owner <owner>] [--expect-key <fingerprint>]",
      "backup restore <name> [<snapshot>] --to <new-home> [--owner <owner>] [--expect-key <fingerprint>] [--recover-credentials]",
      "backup restore <name> [<snapshot>] --apply [--dry-run] [--replace] [--owner <owner>] [--expect-key <fingerprint>]",
      "backup prune <name> [--apply]",
      "backup disable|enable <name>",
      "backup allow-credentials|deny-credentials <name>",
      "backup schedule",
    ],
    notes: [
      "Policies select local, Git or named rclone destinations; compression is fast, balanced, small or max.",
      "Local policy is in ~/.canonfig/backups.json. Signed backupPolicies in canonfig.jsonc reach Followers.",
      "preview counts files in selected roots before saving. Filters only narrow those roots.",
      "A local extraDirectory needs a name, an absolute directory below HOME and encryption. Restore it under extra/<name>/.",
      "inspect verifies the entire copy without extraction and reports sizes and SHA-256 for requested files. Missing files exit 7.",
      "Passwords are local credential aliases. Pipe a password through stdin, never pass it as an argument.",
      "Losing the password loses the encrypted backups. Keep a separate recovery copy.",
      "Set harnesses.mode to selected and list categories in harnesses.categories. Restore files with --to.",
      "Choose configuration, skills, agents, mcp, plugins, sessions, memory, history or caches. Set includeCredentials separately.",
      "Selected categories, full harness histories, Source identity and shared secrets require encryption. Credential capture also needs local consent.",
      "configure and schedule reconcile native backup and restore-drill jobs, never the synchronization job.",
      "configure, enable and check test the destination, password and tools first. A missing tool, remote, sign-in or write access is refused; an unreachable host is only a warning.",
      "run reads back the stored archive before applying retention. prune previews deletion unless --apply is supplied.",
      "restore --to writes only a new private HOME. --recover-credentials imports identity and secrets into new references in the private local credential store.",
      "restore --apply uses the existing Canonical Folder import and Projection path; harness histories are not applied live.",
      "verify checks every file and signature. drill also restores into disposable private storage. The latest snapshot is the default.",
      "Use owners and --owner to recover another machine without adopting its retention namespace.",
    ],
  },
  {
    title: "Report an issue",
    areas: ["report-issue"],
    usage: ["report-issue --stdin [--submit | --automatic]", "report-issue automatic status|account|disable", "report-issue automatic enable --account <id> --revision <revision>"],
    notes: [
      "Pipe in a UTF-8 JSON object with title and body strings (up to 60 KiB).",
      "Preview locally by default. After review, --submit creates a public issue in Microck/canonfig",
      "using the GitHub CLI signed in to github.com and returns the issue URL.",
      "--automatic requires opt-in on this machine and uses the account that opted in.",
      "Leave out private data. Report vulnerabilities at github.com/Microck/canonfig/security/advisories/new.",
    ],
  },
  {
    title: "MCP launcher and proxy",
    areas: ["mcp"],
    usage: ["mcp run <name>", "mcp proxy [--port <port>]"],
    notes: [
      "Launch an applied MCP server with shared secrets resolved only in memory.",
      "Reads ~/.canonfig/ and its allowed local overlays. Stdout is reserved for MCP frames.",
      "Exit 20: missing secret; 21: credential store unavailable; 22: child could not start.",
      "Use secrets sync or secrets set to supply a missing secret, then restart the server.",
      "Share one loopback process for Streamable HTTP servers marked proxy: true.",
      "Start the proxy before syncing harnesses. Its default port is 17343.",
    ],
  },
  {
    title: "Tool launcher",
    areas: ["tool"],
    usage: ["tool run <id> [-- <args...>]"],
    notes: [
      "Launch a declared tool with secrets from tools.<id>.env in its environment.",
      "Pass all child arguments after --. The command returns the child's exit code.",
      "Exit 20: missing secret; 21: credential store unavailable; 22: child could not start.",
    ],
  },
  {
    title: "Browser interface",
    areas: ["ui"],
    usage: [uiUsage],
    notes: [
      "Set up this machine or manage its configuration in the browser. The workspace follows the machine's role.",
      "Runs in the foreground on 127.0.0.1 with a random port by default.",
      "--tailnet detects Tailscale or Headscale and binds only its local interface, with a MagicDNS sign-in URL.",
      "It requires kernel networking and MagicDNS, refuses --host/--origin, and never changes Serve or Funnel.",
      "--host binds a loopback or Tailscale address (100.64.0.0/10, fd7a:115c:a1e0::/48) to reach it over your tailnet.",
      "--origin also accepts an https proxy origin, such as tailscale serve's, and prints its sign-in URL; it needs --port.",
      "The printed sign-in URL works once. --no-open leaves opening it to you.",
      "Press Ctrl-C to stop the browser server.",
    ],
  },
  {
    title: "Shield",
    areas: ["shield"],
    usage: [
      "shield enable [--hard] | disable | status | ingest",
      "shield install -- <installer> [arguments...]",
      "shield run -- <command> [arguments...]",
      "shield add-plugin <directory> --harness <id> [--entry <module>]",
      "shield duplicates",
      "shield archive <name>=<digest> ...",
      "shield review <id> --digest <sha256> --reviewer <name>",
      "shield exclude|include <id>",
    ],
    notes: [
      "With Shield on, sync saves what agents and installers add or edit in harness folders: in the Canonical Folder, or the Local folder on a Follower.",
      "Deleting a synced skill there does not remove it; delete it from the Canonical Folder on the Source.",
      "Only plugin code and files Canonfig generates from another file are stopped.",
      "Run sync --apply and reload clients after enabling or disabling Shield.",
      "install uses a private staging HOME and never copies live credentials or publishes changes.",
      "duplicates compares private Codex skills with synced replacements. Pass the reviewed name=digest",
      "pairs to archive to move only those originals to ~/.canonfig/.backups/codex-skills/.",
      "Native plugins require an explicit digest review before activation or publication.",
      "run scopes installer interception to its child processes; --hard adds Linux bubblewrap protection.",
      "Hard protection covers dedicated configuration paths, not mixed auth/config files or other processes.",
      "Put Canonfig's --json before --; arguments after -- belong to the child command.",
    ],
  },
  {
    title: "Update",
    areas: ["update"],
    usage: ["update status|check|apply [--apply]"],
    notes: ["Stable updates for user-private global npm installations; see update --help.", "Installs the newest stable release in the current major and reports newer majors."],
  },
  {
    title: "Source Machine",
    areas: ["source"],
    usage: [
      "source init",
      "source scan [--write]",
      "source preview",
      "source publish --reviewer <name> [--reviewed-digest <digest>]",
      "source import-skill <file> [--apply --reviewed-digest <digest>]",
      "source serve [--tailnet | --host <127.0.0.1|::1>] [--port <port>]",
      "source service install [--tailnet | --host <127.0.0.1|::1>] [--port <port>]",
      "source service status",
      "source service remove",
      "source invite --endpoint <https-url> --output <path> [--expires <duration>] [--group <name>...]",
      "  [--timeout-ms <ms>]",
      "source revoke <follower-id>",
      "source update [--apply]",
      "source update status",
      "source update stop [--apply]",
    ],
    notes: [
      "preview lists all changes since the latest signed revision. Pass its reviewDigest",
      "to publish with --reviewed-digest to refuse a changed folder.",
      "import-skill previews one exported local skill. Apply only creates a new, unpublished skill.",
      "publish compiles ~/.canonfig/ (canonfig.jsonc, AGENTS.md, rules/, skills/,",
      "plugins/, agents/, commands/, hooks/, files/) into the next signed revision; nothing else",
      "in the folder is published. Republishing content equal to the latest revision",
      "returns that revision; any other content, including an older revision's, becomes",
      "the next sequence.",
      "scan is tool discovery: it reads the folder's instructions, skills, hook scripts and",
      "MCP commands and proposes tools entries. --write adds the accepted ones to",
      "~/.canonfig/canonfig.jsonc, keeping its comments.",
      "service installs a native user service that runs source serve (systemd user",
      "unit, launchd agent, or Task Scheduler at-logon task); serve runs in the foreground.",
      "--tailnet uses the detected Tailscale interface and MagicDNS. Loopback remains the default.",
      "doctor and setup plan detect this option. Headscale works through the same native client.",
      "Use the printed HTTPS endpoint in invitations; Followers enroll and sync directly, retaining TLS pins and Source signatures.",
      "CANONFIG_TAILSCALE_EXECUTABLE and CANONFIG_TAILSCALE_SOCKET select a nonstandard client or socket.",
      "invite writes a mode-0600 single-use envelope; move it over a private channel.",
      "update rolls the Source's exact release out to all active enrolled followers on",
      "their next sync. Preview by omitting --apply. No automatic downgrade.",
    ],
  },
  {
    title: "Follower enrollment",
    areas: ["follower"],
    usage: [
      "follower enroll --stdin --name <name> [--replace] [--timeout-ms <milliseconds>]",
      "follower unenroll",
    ],
    notes: [
      "Pipe the invitation envelope: cat ./canonfig-invite | canonfig follower enroll --stdin ...",
      "The invitation is never accepted as an argument. A Source publishes one profile;",
      "the follower follows it.",
      "Tailnet invitations connect directly over MagicDNS; no SSH tunnel or Serve proxy is needed.",
      "Enrolling hands this machine's own projection records to the follower identity, so",
      "later syncs update those harness surfaces from the Source.",
      "--timeout-ms bounds each enrollment network phase (default 10000; maximum 300000).",
      "An active follower name cannot be enrolled again; revoke it on the Source first.",
      "Re-enrolling a revoked name keeps local settings. --replace enrolls a new identity,",
      "revokes the old one, and",
      "lists what it reset (agent policy, harness and secret bindings, schedule).",
      "unenroll revokes this identity on the Source, deletes its local credential and",
      "received shared secrets, and leaves applied files in place.",
    ],
  },
  {
    title: "Synchronization",
    areas: ["sync"],
    usage: [
      "sync [--plan | --apply [--expect-plan <digest>]] [--no-backup]",
      "sync --plan --review-local [--no-backup]",
    ],
    notes: [
      "On an enrolled follower, sync fetches the latest authorized revision, mirrors its",
      "items into ~/.canonfig/ and projects the mirror plus ~/.canonfig/local/ in one run.",
      "A mirror file edited on this machine is drift: it is kept, reported, and its",
      "projections hold.",
      "On the Source or an unenrolled machine, sync projects ~/.canonfig/ into the",
      "harnesses listed in ~/.canonfig/canonfig.jsonc that are installed and not",
      "excluded on this machine. A listed harness that is not installed is reported as",
      "not installed; what Canonfig applied to it earlier stays as it was.",
      "--plan (the default) compares without changing managed targets; a projection plan",
      "lists every harness surface it would take over and whether it keeps a backup.",
      "--apply journals every action and verifies each resource independently. Before",
      "Canonfig first writes a harness surface it copies the prior content to a takeover",
      "snapshot in ~/.canonfig/.backups/. Canonfig keeps the first harness snapshot,",
      "the first folder snapshot taken during import, and the four most recent snapshots.",
      "--no-backup takes over without a snapshot, as does \"backups\": false in",
      "~/.canonfig/local/local.jsonc.",
      "Outputs that canonfig.jsonc local.appendLocal shares with this machine keep its own",
      "text below the Source section, or its own entries beside Canonfig's. --review-local",
      "with an interactive plan writes each first adoption's exact text to private JSON files under",
      "~/.canonfig/.reviews/. They may hold secrets: read them locally, never share them.",
      "--no-input never prompts. Native schedules run: sync --apply --no-input --scheduled",
    ],
  },
  {
    title: "Restore",
    areas: ["restore"],
    usage: [
      "restore [<snapshot>]",
    ],
    notes: [
      "restore writes a takeover snapshot back (the latest by default),",
      "releases those surfaces and excludes their harnesses (and resources) in",
      "~/.canonfig/local/local.jsonc. An append-local surface keeps this machine's content",
      "and loses only Canonfig's part. It refuses a surface that changed since Canonfig",
      "last applied it. A snapshot that import --replace took puts those folder entries",
      "back, after a snapshot of them.",
    ],
  },
  {
    title: "Export and import",
    areas: ["export", "import"],
    usage: [
      "export [--output <file.tar.gz>] [--include-harnesses] [--force]",
      "import <file.tar.gz> [--dry-run] [--replace] [--expect-key <fingerprint>]",
    ],
    notes: [
      "export writes ~/.canonfig/canonfig.jsonc, AGENTS.md, rules/, skills/, agents/,",
      "commands/, hooks/, files/ and local/ to a private .tar.gz with a manifest.json of",
      "every file's size, SHA-256 and mode. On the Source it adds signature.json, the Source",
      "signing key's signature of the manifest. State, backups, the hook runtime, logs and",
      "credentials stay out, and a literal credential in canonfig.jsonc or local.jsonc",
      "refuses the export.",
      "--include-harnesses adds the harness files Canonfig manages here, under harnesses/, only",
      "where they still hold what Canonfig wrote; shared files contribute their owned keys.",
      "The output must be inside your home directory; --force replaces an existing file.",
      "import verifies the signature, if any, and every checksum, then writes the folder",
      "entries as a journaled run, and reports the signer's fingerprint or unsigned.",
      "--expect-key refuses an archive that key did not sign, unsigned ones included.",
      "It refuses an enrolled follower, and a folder that holds entries unless --replace,",
      "which snapshots those entries to ~/.canonfig/.backups/ first; restore puts them back.",
      "Harness files are verified, never written: sync projects the imported folder.",
      "--dry-run verifies and prints the plan without writing.",
    ],
  },
  {
    title: "Harnesses",
    areas: ["harnesses"],
    usage: [
      "harnesses",
      "harnesses include|exclude <harness>",
    ],
    notes: [
      "harnesses lists every harness: installed or not, listed in ~/.canonfig/canonfig.jsonc,",
      "excluded on this machine, the root pinned at takeover, and its latest takeover snapshot.",
      "Installed means an executable resolves through Canonfig's install directories,",
      "~/.local/bin, then PATH, without running it; Cursor's generic agent counts only",
      "with ~/.cursor present.",
      "exclude and include edit only this machine's exclusions in ~/.canonfig/local/local.jsonc.",
    ],
  },
  {
    title: "Machine-local preservation",
    areas: ["local"],
    usage: [
      "local changes [list]",
      "local changes drop|keep|detach <item>",
      "local changes drop <path>",
      "local skills export <name> --output <file>",
      "local skills compare <name>",
      "local skills list",
      "local skills add <name>",
      "local skills remove <name>",
      "local mcp status",
      "local mcp preserve [--harness <id>]...",
      "local mcp project [--harness <id>]...",
    ],
    notes: [
      "With Shield on, a Follower keeps edits made to published skills and to the global instructions.",
      "changes lists them as skills/<name> or instructions, with what differs. drop goes back to the",
      "published version. keep settles a conflict with this machine's version and still takes later",
      "updates. detach makes a skill this machine's own copy, which gets no more updates.",
      "changes shows whether each local skill and local/AGENTS.md reached its harnesses. Retry with sync --apply.",
      "changes also lists items the last sync left alone, by path, with the reason; everything else was synced.",
      "drop <path> moves this machine's version of one to ~/.canonfig/.backups/held/, and the next sync puts its own back.",
      "The other commands edit ~/.canonfig/local/local.jsonc on Sources and Followers; concurrent edits are refused.",
      "Skills under local/skills/ reach this machine only. Export copies one skill for manual",
      "transfer to a Source. Compare checks the last applied shared copy without removing yours.",
      "Kept-local skill names require Source local.appendLocal to include skills.",
      "Names use lowercase letters, digits and hyphens, starting with a letter or digit.",
      "MCP preservation leaves native maps alone, not disabled; it does not verify servers work.",
      "Repeat --harness to preserve or project selected harnesses; omit it to change every harness.",
      "status reports preservedMcpHarnesses; preserveMcp is true only when all harnesses are preserved.",
      "Removing preservation does not adopt conflicting local skills or MCP configuration.",
    ],
  },

  {
    title: "Status",
    areas: ["status"],
    usage: [
      "status [--follower <id>]",
    ],
    notes: [
      "On a follower, status reports enrollment, the applied revision, and the",
      "completion receipt. On the Source, --follower <id> reports that follower's enrollment.",
    ],
  },
  {
    title: "Diagnostics",
    areas: ["doctor"],
    usage: [
      "doctor [--no-input] [--timeout-ms <ms>]",
    ],
  },
  {
    title: "On-demand SSH tunnel",
    areas: ["tunnel"],
    usage: [
      "tunnel configure --invitation <path> --ssh-host <host> --ssh-user <user> --ssh-host-key-file <path>",
      "  [--ssh-port <port>] [--ssh-executable <path>] [--ssh-argument <arg>]... [--timeout-ms <ms>]",
      "tunnel status",
      "tunnel remove",
    ],
    notes: [
      "Saves pinned SSH tunnel settings and proves connectivity with a one-shot ephemeral tunnel.",
      "Each Source-bound command (enroll, sync, status, doctor, secrets sync, unenroll) opens",
      "a fresh SSH tunnel on an ephemeral loopback port and closes it when done.",
    ],
  },
  {
    title: "Profiles",
    areas: ["profile"],
    usage: [
      "profile list",
      "profile show <revision-id>",
    ],
  },
  {
    title: "Agent policy",
    areas: ["agent"],
    usage: [
      "agent policy [deterministic-only|agent-propose|agent-apply]",
      "agent harness [codex|claude|custom] --executable <path> [--model <name>] [--argument <arg>...] [--allow-path <path>...]",
      "  [--allow-leaf-executable <name>...] [--bind-secret <ENV=secret-name>...]",
      "  [--allow-origin <https-origin>...] [--allow-capability <capability>...]",
      "  [--maximum-input-bytes <bytes>]",
    ],
    notes: [
      "Agent policy and harness are set on each Follower Machine, where runs call the agent.",
    ],
  },
  {
    title: "Setup",
    areas: ["setup"],
    usage: [
      "setup plan --role <source|follower> [--scope <full|cli-only>] [--file <path>...]",
      "  [--intent <text>] [--harness <id>...]",
      "  [--import <harness|item-id>... | --import-all | --no-import]",
      "setup apply [--expect-plan <digest>]",
      "setup status",
    ],
    notes: [
      "Setup is two-phase: plan inspects this machine and writes setup.json; apply",
      "executes the planned steps in order. Pass --expect-plan <digest> to ensure",
      "the plan did not change since review.",
      "--file bounds tool discovery only. It does not choose which files are synced;",
      "the published profile does. setup status shows the current phase, role, scope,",
      "discovery paths, plan digest, and per-item results.",
      "A full Source plan lists the installed harnesses (or the ones",
      "~/.canonfig/canonfig.jsonc already lists) and scaffolds ~/.canonfig/",
      "(canonfig.jsonc, AGENTS.md, skills/). --harness replaces that list.",
      "The plan offers each selected harness's instructions, rules, skills, agents,",
      "commands and MCP servers for a one-time import and imports none by default.",
      "--import names a harness or an offered item id; --import-all takes every item;",
      "--no-import does not read the harnesses at all. Items whose names collide are",
      "listed as exclusions until one is named. Credential-looking MCP values become",
      "fromEnv references, and the plan lists each one.",
    ],
  },
  {
    title: "Scheduling",
    areas: ["schedule"],
    usage: [
      "schedule set <daily@HH:mm|weekly:Day[,Day...]@HH:mm> [--timezone <IANA>] [--executable <path>] [--tool-dir <path>]",
      "schedule set --default [--tool-dir <path>]",
      "schedule status",
      "schedule run [--timeout-ms <ms>]",
      "schedule remove",
    ],
    notes: [
      "Times are local to --timezone, or to this machine's zone. set prints the zone,",
      "the next run, and a warning when the time does not exist on a daylight-saving",
      "day. --default installs the profile's suggested schedule; sync never installs one.",
      "On Linux, --tool-dir adds one trusted absolute directory to the timer's PATH.",
      "run starts the installed native job in the user's session and waits up to two",
      "hours for its result. Use it over SSH when the credential store is unavailable.",
    ],
  },
  {
    title: "Automatic local sync",
    areas: ["watch"],
    usage: [
      "watch",
      "watch enable",
      "watch status",
      "watch disable",
    ],
    notes: [
      "On the Source or an unenrolled machine, watch runs sync --apply --no-input at",
      "start and again 0.5 s after each change to ~/.canonfig/ (canonfig.jsonc, AGENTS.md,",
      "rules/, skills/, agents/, commands/, hooks/, files/, local/), until stopped.",
      "A failed pass is reported and the watcher waits for the next change.",
      "enable runs the watcher as a native user service (systemd user unit, launchd",
      "agent, or Task Scheduler logon task); disable removes it. Publishing to",
      "Followers stays a separate source publish.",
      "status compares the running and installed builds. After an update, enable",
      "waits for the active sync to finish and refreshes an outdated watcher.",
      "With Shield enabled on a Follower, watch checks native install paths and",
      "runs an unattended sync only when Shield finds new items to import.",
    ],
  },
  {
    title: "Shared secrets (details: canonfig secrets --help)",
    areas: ["secrets"],
    usage: [
      "secrets set <name>   (value on stdin only)",
      "secrets list",
      "secrets remove <name>",
      "secrets sync",
    ],
  },
  {
    title: "Tool versions",
    areas: ["tools"],
    usage: [
      "tools check [--name <id>]...",
      "tools update [--name <id>]... [--apply | --dry-run]",
    ],
    notes: [
      "check compares each version pinned under tools in ~/.canonfig/canonfig.jsonc with the",
      "newest stable version in npm, PyPI, crates.io or Homebrew. apt, winget, binary and",
      "source recipes are listed for you to check by hand.",
      "update previews the new pins; --apply writes them and keeps the file's comments.",
      "Nothing is installed or published. Recipes with versionPolicy exact change only when named.",
      "Both exit 6 when a registry did not answer; the other results still count.",
    ],
  },
  {
    title: "Upstream skills (details: canonfig skills --help)",
    areas: ["skills"],
    usage: [
      "skills track --name <id> --path <path> --source <repo> --ref <ref> [--subdir <path>]",
      "skills list",
      "skills check [--name <id>]...",
      "skills update [--name <id>]... [--apply | --dry-run]",
      "skills auto [--name <id>]... [--apply | --dry-run] [--once] [--interval <seconds>]",
    ],
    notes: ["All skills commands accept --root <path> and --config <path>."],
  },
];

const exitCodeSummary = [
  "Exit codes:",
  "  0 success   1 internal defect   2 usage or configuration   3 Human Action Required",
  "  4 conflict or Follower Drift   5 authentication or revocation   6 transport",
  "  7 verification or apply failure",
];

const globalOptions = [
  { flags: ["-h", "--help"], description: "Show help for the selected command group or every group" },
  { flags: ["-V", "--version"], description: "Show version" },
  { flags: ["--json"], description: "Emit the stable canonfig.cli/v1 JSON envelope" },
  { flags: ["--no-input"], description: "Run without interactive prompts" },
];

const globalOptionLines = [
  "Global options:",
  ...globalOptions.map(({ flags, description }) => `  ${flags.join(", ").padEnd(14)} ${description}`),
];

const usageBlock = (group: HelpGroup, program: string, prefix: string): ReadonlyArray<string> =>
  group.usage.map((line) =>
    line.startsWith("  ") ? `${prefix}    ${line.trimStart()}` : `${prefix}${program} ${line}`
  );

/** The complete listing: every command group, including the ones dispatched outside evaluateCli. */
export const renderGlobalHelp = (header: string, program: string): string => [
  header,
  "",
  `Usage: ${program} <command> [options]`,
  `       ${program} <command> --help`,
  "",
  ...helpGroups.flatMap((group) => [
    `${group.title}:`,
    ...usageBlock(group, program, "  "),
    "",
  ]),
  ...globalOptionLines,
  "",
  ...exitCodeSummary,
  "",
].join("\n");

export const helpGroupFor = (area: string): HelpGroup | undefined =>
  helpGroups.find((group) => group.areas.includes(area));

/** One group's usage and notes, for `canonfig <group> --help`. */
export const renderGroupHelp = (header: string, program: string, group: HelpGroup): string => [
  `${header}: ${group.title}`,
  "",
  "Usage:",
  ...usageBlock(group, program, "  "),
  ...(group.notes === undefined ? [] : ["", ...group.notes]),
  "",
  ...globalOptionLines,
  "",
  `Run '${program} --help' for every command group.`,
  "",
].join("\n");

const helpText = renderGlobalHelp(helpHeader, programName);

/**
 * `--help` anywhere shows help. After a command group it shows that group, so
 * `canonfig schedule --help` and `canonfig source publish --help` both answer
 * the question the user was asking instead of repeating the full listing.
 */
const helpFor = (arguments_: ReadonlyArray<string>): string => {
  const area = arguments_.find((argument) => !argument.startsWith("-"));
  const group = area === undefined ? undefined : helpGroupFor(area);
  if (!arguments_.includes("--json")) {
    return group === undefined ? helpText : renderGroupHelp(helpHeader, programName, group);
  }
  const secrets = area === "secrets";
  return JSON.stringify({
    schema: "canonfig.cli/v1",
    command: secrets ? "secrets.help" : "help",
    status: "success",
    exitCode: CliExitCode.success,
    message: secrets ? "secrets.help completed" : group?.title ?? "Canonfig command help",
    data: {
      commands: secrets ? secretsHelpCommands : undefined,
      helpGroups: group === undefined ? helpGroups : [group],
      exitCodes: [
        { exitCode: CliExitCode.success, category: "success" },
        ...cliFailureCategories.map((category) => ({ exitCode: exitCodeForFailure(category), category })),
      ],
      globalOptions,
    },
  });
};

export type HelpOrVersionOutcome =
  | { readonly _tag: "Help"; readonly text: string; readonly exitCode: CliExitCode }
  | { readonly _tag: "Version"; readonly text: string; readonly exitCode: CliExitCode };

/** The help or version answer for these arguments, when they ask for one. */
export const helpOrVersion = (
  arguments_: ReadonlyArray<string>,
): HelpOrVersionOutcome | undefined => {
  const { ownTokens } = scanGlobalTokens(arguments_);
  if (ownTokens.length === 0 || ownTokens.includes("--help") || ownTokens.includes("-h")
    || (ownTokens.includes("--json") && groupHelpRequested(ownTokens))) {
    return { _tag: "Help", text: helpFor(ownTokens), exitCode: CliExitCode.success };
  }
  if (ownTokens.includes("--version") || ownTokens.includes("-V")) {
    // The plain form stays the user-facing release version; --json adds the
    // immutable build identity so two installs of the same release can be
    // told apart by the sources that produced them.
    const text = ownTokens.includes("--json")
      ? JSON.stringify(buildIdentity)
      : programVersion;
    return { _tag: "Version", text, exitCode: CliExitCode.success };
  }
  return undefined;
};
