# Changelog

Every Canonfig release, newest first. Each section is the GitHub release notes for that version.

## v9.6.0 - 2026-12-28

### Tools

- Sync now tells you when a verification command times out, exits with an error, or succeeds without the expected text, and points you to `verify.expectContains` if a newer tool conflicts with the pin it names.
- `canonfig tools check`, `canonfig tools update`, and **Tool updates** now warn when raising a recipe would leave `verify.expectContains` checking for the old version.

### Hooks

- Generated plugins now honor the hook's `onFailure` setting if the runner fails or times out, while explicit denials still block the event.

### Diagnostics

- Sync now explains which part of an `append-local` instructions file needs repair, including a missing blank line after the Source end marker.
- The command log now identifies operations such as `mcp run`, `watch` and `local changes` without recording their arguments.

### Publishing

- `canonfig source preview` and the Publish dialog show every change since the last signed revision, and `canonfig source publish --reviewed-digest <digest>` refuses content that changed after review.
- You can export one local skill, review and import it as an unpublished Source change, then compare the shared copy on the Follower after sync.
- Skill transfers preserve executable flags on Windows, and `canonfig local skills compare` and the browser warn when removing a matching copy would reactivate an older edit.

### Local delivery and private Codex skills

- `canonfig local changes` and the local settings page show whether each local skill and instruction file reached the harnesses selected to receive it.
- If sync stops while updating one skill, the other skills in the same folder still show their own delivery status.
- The demo keeps local edits in the sync plan when the same item changes in a revision and schedules them again when you re-enable a restored harness.
- A Follower reports delivery for each local skill and instruction file when you retry `canonfig sync --apply`.
- Use `canonfig shield duplicates` and `canonfig shield archive` or the Shield page to review conflicting private Codex skills and move selected originals into `~/.canonfig/.backups/codex-skills/` after verifying their synced replacements.
- You can archive private Codex skills with the same name together and restore each copy from its original folder path inside the archive.

### Backups

- Backup setup and `canonfig backup check` now identify redirected harness roots separately from access denials before a scheduled run.
- You can preview file filters with `canonfig backup preview` or **Preview files** and add a named local directory to encrypted backups for offline recovery.
- `canonfig backup inspect` and **Check files** now report verified file sizes, SHA-256 digests and missing paths without extracting files or importing credentials.
- The backup demo now accepts Follower display names with spaces and uses a separate identifier for the backup owner.
- Backups now exclude SQLite credential sidecars and Kimi and Grok provider settings from extra folders and require consent to copy them from harness folders.
- Canonfig refuses extra folders that overlap the real Canonical Folder and stops a backup before publication if files would collide during offline recovery.
- Backup checks now catch redirected managed files and unreadable selections, and draft previews work without access to the destination.
- `canonfig backup inspect` now rejects snapshots with invalid recovery metadata.
- The backup demo now matches root-level files with `**/` filters and rejects invalid inspection paths.

### Automatic sync

- `canonfig watch status` and the Sync page flag outdated watchers, and `canonfig watch enable` or **Refresh watcher** waits for an active sync to finish before restarting one.
- On Windows, Canonfig can start a matching login task without replacing it and tells you which operation Task Scheduler refused if Shield saved its policy but could not change the watcher.

### Scheduled sync

- On Linux, `canonfig schedule set` now names tools the timer cannot find and lets you add one trusted directory with `--tool-dir` or **Scheduled tool directory** in the browser.

### Sync

- When a Follower lacks a tool an MCP server requires, only the config files that register that server wait for it, so instructions, skills and unrelated files still sync.
- `canonfig sync --apply` and the browser show progress, file counts and time spent in each phase, including preparation before execution.
- `canonfig restore` can restore a snapshot after an interrupted folder update without requiring another sync when the files still match what Canonfig wrote.

## v9.5.1 - 2026-12-27

### Sync

- The `cua_repl` server that the ChatGPT app adds to `~/.codex/config.toml` no longer holds that file; Canonfig leaves it alone, as it does with `node_repl`, unless your profile declares it.
- `canonfig local changes` and **Needs review** no longer list Canonfig's own old hook files; sync removes them once the item they wait for is settled.
- A plugin that Shield cannot import no longer waits for you when it is switched off in Claude Code or Codex and sits in a marketplace cache that sync never writes to; sync warns about it instead.

## v9.5.0 - 2026-12-27

### Sync

- One item that cannot sync no longer stops the others: `canonfig sync --apply` leaves that item as it is, applies everything that does not depend on it, and still exits 4 (or 3) so scripts notice.
- In a folder of skills, agents, rules or commands, only the changed entry is held; the other entries in it are updated.
- An item Shield cannot import, such as an agent with settings that would be lost or an MCP server with a credential in it, is left where it is with the reason, where it used to abort the sync.
- `canonfig local changes` and **Needs review** on the Shield page list every held item with its path and the reason.
- `canonfig local changes drop <path>`, or **Use synced version** in the browser, goes back to the synced version and keeps this machine's version in `~/.canonfig/.backups/held/`.
- An edited file in a Follower's mirror no longer keeps the harnesses from getting the published version.

### Shield

- With Shield on, agents can edit synced skills and the global instructions where the harness reads them, and `npx skills add` and `claude mcp add` run normally; the next `canonfig sync --apply` saves what changed.
- On a Source or standalone machine, `canonfig sync --apply` saves such an edit in `~/.canonfig` as an unpublished change and gives it to every harness; if the folder and the harness both changed the same file, sync changes neither and holds that item.
- Shield still stops plugin code until you review it, and edits to files Canonfig generates from another file, such as a synced agent, rule, command or `hooks.json`; the message now names the exact file to edit instead.
- Updating a synced skill with `npx skills add`, which replaces the harness folder with a link, no longer stops sync.

### Local changes

- With Shield on, a Follower now keeps an edit made to a published skill or to the global instructions instead of stopping with Follower Drift, and gives the edited version to every harness on that machine.
- Canonfig stores only the change, in `~/.canonfig/local/changes/`, so updates from the Source still arrive and are merged with it.
- When an update and the change touch the same text, the machine keeps its own version, the item waits under **Needs review** on the Shield page, and everything else syncs.
- Text an agent adds after the published instructions moves to `~/.canonfig/local/AGENTS.md`.
- `canonfig local changes` lists every change with what differs; `drop` goes back to the published version, `keep` settles a conflict with this machine's version, and `detach` makes a skill the machine's own copy that gets no more updates.
- The Shield page lists the same changes under **Changed on this machine**, with the same choices.

## v9.4.0 - 2026-12-24

### Tool versions

- `canonfig tools check` compares each version pinned under `tools` in `canonfig.jsonc` with the newest stable version in npm, PyPI, crates.io or Homebrew, and marks the updates that may break things.
- `canonfig tools update --apply` raises the pins that are behind and keeps the file's comments and layout; without `--apply` it only previews them, and `--name <id>` limits it to the tools you name.
- Recipes with `"versionPolicy": "exact"` change only when you name the tool, and `apt`, `winget`, `binary` and `source` recipes are listed for you to check by hand.
- A registry that does not answer is reported as unknown, never as up to date, and the command then exits 6.
- In the browser on the Source, **Profile > Tools > Tool updates** shows the same check and raises the pins you tick.

### Shield

- A Codex or Claude Code marketplace plugin that differs from its copy in the Canonical Folder no longer stops `canonfig sync`; Canonfig leaves both copies as they are, warns you with the two ways to settle it, and syncs everything else.
- `canonfig sync --plan` and the browser now show Shield's warnings on a Source or standalone machine, which only the output of `--apply` showed before.
- Shield no longer stops an agent's command when its own check crashes, takes too long or can't follow a long script; the command runs, a crash is listed on the Shield page with only its error code, and `sync` imports whatever the check missed.
- The check now gives up after 2 seconds instead of 5, so a busy machine holds up an agent for less time.
- Shield no longer moves plugins that Codex ships with or syncs from your account, nor the skills Claude Code syncs from your account into `~/.claude/skills/synced/`, which came back after every sync and were imported again.
- A sync that owns `~/.claude/skills/` no longer reports or removes `synced/`.

### Slow Sources

- A Follower now gives a Source that accepted its connection at least 60 seconds to answer during a sync, instead of failing after 10, so a busy Source no longer stops every sync; a Source that is switched off still fails as fast as before.
- When the Source still does not answer in time, the error says that it may be busy and how long the Follower waited, instead of "was interrupted".

### Errors that say what to do next

- Every failed command now lists at least one next step, in the `next` array with `--json` and under **Next steps** otherwise, so an agent can work out and fix most problems by itself; before, only `status`, `sync` and `setup` did. A mistyped command still ends with the usual pointer to `canonfig --help`, and `tool run` and `mcp run` still print only a message.
- A step is either a command, marked when it changes something, or an instruction that only a person can carry out, such as making a new invitation or confirming a changed SSH host key.

### Version history

- `canonfig history enable` keeps a local Git commit of the Canonical Folder for each revision a Source publishes and each converged `sync --apply` that changed the folder on an unenrolled machine; it is off until you turn it on.
- `canonfig history` lists the saved versions, `canonfig history diff <rev> [<rev>]` compares them, and `canonfig history restore <rev>` puts one back after saving a Takeover Snapshot, then publishes or applies it.
- `canonfig history enable --remote <url>` also pushes the history to a Git repository after scanning all of it with gitleaks, and an unreachable remote never fails a publish or a sync: the commit waits for the next one or for `canonfig history push`.
- In the browser on the Source, **Settings > History** has the same settings, versions, diffs and restore.

### Sync while the watcher runs

- `canonfig sync --apply` now waits up to 15 minutes for another Canonfig sync, such as one `canonfig watch` started, instead of failing with exit 4 right away; in a terminal it says which process it is waiting for.
- Two Canonfig processes can no longer hold the same lock at once when both clean up after a process that was killed.
- Planning a sync needs less CPU time in folders with thousands of files, because the check for overlapping paths no longer compares every file with every other.

## v9.3.2 - 2026-12-22

### Shield on Followers

- `canonfig watch` on a Follower no longer checks for installs when a harness only rewrites its own state, such as session history in `~/.claude.json` or Claude Code's plugin session markers, and it still checks as soon as a skill, plugin or MCP server is added.
- Shield no longer reads the files of skills Canonfig already manages when it looks for new installs, so `sync` and `watch` use much less CPU on machines with many skills and stop warning about the contents of those skills.
- `canonfig shield ingest` no longer refuses every item because one skill in a managed directory links into a skipped plugin; it leaves that link in place, and a sync that would remove it still refuses.

## v9.3.1 - 2026-12-22

### Config codecs and parsers

- Config key path editing and removal now check own plain-object properties so absent inherited `Object.prototype` names like `toString.a.c` do not mutate documents or break in-place config edits.
- Preserving Codex's native `mcp_servers.node_repl` entry during in-place edits now keeps desired `mcp_servers` updates instead of wiping them in TOML or failing ownership verification in YAML when removes and sets both target `mcp_servers`.
- UTF-8 BOM-prefixed JSONC files now parse and edit cleanly in `canonfig.jsonc` and target config files, and inserting root keys into UTF-8 BOM-prefixed section-only TOML files now places new keys after the leading BOM.
- Marker-only empty YAML documents such as `---` now parse and edit as empty mappings while explicit `null` root scalars remain rejected.
- JSONC authoring parsing now rejects syntactically invalid lone commas such as `[,]` and `{,}`.
- Config value equality and in-place edits now treat `-0`, `0`, and `0n` consistently so numeric equivalence is transitive and `-0` round-trips cleanly across JSON, TOML, and YAML.
- `winget` installed-version detection now parses rows after the `---` table separator and matches the `Id` column instead of display names or preamble prose lines.

### Discovery and specs

- RFC 3339 `Timestamp` validation now enforces real Gregorian calendar dates, clock bounds, and timezone offsets instead of accepting impossible or rolled-over dates such as `2026-99-99T99:99:99Z` or `2026-02-31T12:00:00Z`.
- npm package specification parsing now classifies aliased local paths such as `alias@./local`, `alias@../private`, and `alias@~/secret` as local paths rather than remote GitHub shorthands, and preserves `http:` on cleartext `http://` and `git+http://` GitHub, GitLab, and Bitbucket URLs instead of upgrading them to `https://`.
- Recipe source validation now rejects mutable or local schemes and HTTP(S) URLs prefixed or suffixed with whitespace or control characters.
- `package-lock.json` scanning now handles root and workspace package entries without a `node_modules/` path segment instead of slicing package paths at index 12.
- `winget` YAML manifest discovery now parses manifests with the YAML parser so quoted fields and trailing `#` comments no longer leak into discovered package IDs, versions, or URLs.

### State, locks, and planning

- Private credential loading now inspects entries with `lstat`, opens them without following symlinks on POSIX, and verifies the resolved path stays inside the private credential directory instead of following symlinks to external files.
- Run-lock acquisition now inspects lock paths with `lstat`, rejects symlinks and non-regular files with a clear filesystem error, and bounds retry loops instead of spinning indefinitely when a dangling symlink exists at the lock file.
- Synchronization planning now topologically orders active and retired resources in one dependency graph with implicit retirement-before-successor edges on overlapping target paths, preserving declared `dependsOn` ordering and preventing a retired resource from deleting a newly written successor file.
- Config resource observation under `policy: "replace"` now detects extra unmanaged keys on disk so `canonfig sync --apply` replaces files containing extra keys and retirement refuses to silently delete locally added keys.
- Harness takeover persistence now keeps `Owned` takeovers from being downgraded back to `Reserved` on conflict upserts and leaves `Pending` reservations awaiting snapshot capture unpromoted instead of failing with a SQLite `CHECK` constraint error.
- Latest deployment receipt lookup now breaks same-timestamp ties with `rowid DESC` to agree with `latestCompletedRun` when multiple synchronization runs finish within the same millisecond.
- Removing an unused enrollment invitation now cleans up and schedules credential retirement for any unfinalized pending enrollment tied to it, and enrolling with a fresh invitation prunes expired or orphaned pending rows so a follower name is never permanently locked out.

### Scheduling

- Post-apply schedule reconciliation now serializes scheduler mutations and re-verifies that the native job is still drifted before installing so an out-of-band disable, stop, override, or `canonfig schedule remove` is never silently undone.
- Linux systemd user unit rendering now escapes backslashes, double quotes, `%` specifiers, and ASCII control characters in `Environment="PATH=..."` so special characters in the runtime path cannot inject unit directives or expand systemd specifiers.
- Linux systemd unit command inspection now parses escaped quotes, backslashes, `%` specifiers, and control-character escapes inside `Environment="PATH=..."` values emitted by systemd services and timers.
- Windows Task Scheduler registration renewal now passes a replacer callback when updating `<RegistrationInfo>` XML so literal `$&`, `$'`, and `$$` sequences in task metadata no longer corrupt nested XML.
- Windows Task Scheduler snapshot comparison now treats a Canonfig-only `<RegistrationInfo>` block injected during renewal as equivalent to an original Task Scheduler XML snapshot that omitted `<RegistrationInfo>`.

### Enrollment and transport

- SSH tunnel configuration now rejects space-separated `-o` options (such as `StrictHostKeyChecking no` or `UserKnownHostsFile /dev/null`), attached forwarding or config flags (`-L`, `-R`, `-D`, `-W`, `-F`, `-f`), and SSH command-execution directives.
- Follower revision fetches now verify that the signed bundle's `metadata.id` matches the requested revision ID, preventing silent revision substitution or rollback.
- Invitation envelopes now accept Windows CRLF line endings while rejecting corrupted base64url payloads containing whitespace or non-base64url characters.
- Source endpoints now reject malformed DNS hostnames (such as `..` or leading hyphens), accept all `127.0.0.0/8` loopback addresses consistently with `canonfig source serve`, normalize `localhost` in tunnel matching, and ignore Tailscale's zero `KeyExpiry` sentinel (`0001-01-01T00:00:00Z`).
- The Source HTTPS server now returns HTTP 400 for malformed request URLs and invalid follower names, enforces anchored semver release-line checks on `x-canonfig-version`, and retries or returns HTTP 503 instead of HTTP 500 when concurrent CLI and HTTP fleet-update requests contend on the fleet state lock.

### Fleet updates and diagnostics

- Follower fleet sync preparation now triggers a restart whenever the running binary is older than the target release, even when the target release is already installed on disk.
- `canonfig update` now skips non-canonical registry version strings with leading zeros instead of throwing during release selection.
- `canonfig doctor` and readiness checks now order unattended schedule fires chronologically across subsecond and timezone-offset timestamps, and classify clean mid-response EOF truncations immediately as transport failures instead of waiting for timeout.

### Hooks and runtime

- The generated hook runner now falls through to spawn errors, timeout messages, and the default failure message when stderr is empty instead of reporting a blank reason.
- The generated Pi plugin now preserves queued prompt advice across `custom` `before_agent_start` events, and the generated OpenCode v1 and Kilo plugins no longer prepend `undefined\n\n` when a tool returns empty or undefined output.
- `canonfig watch` now keeps a pending quiet debounce timer intact when a fresh file edit arrives during a `conflict-or-drift` pass instead of replacing it with the 10-second retry delay.

### CLI and browser interface

- Global CLI flags (`--help`, `-h`, `--version`, `-V`, `--json`, `--no-input`, and `--`) no longer intercept literal operand values passed after `--argument` or `--ssh-argument`.
- `canonfig report-issue automatic enable` now accepts `--revision` and `--account` in either order.
- The browser server now returns HTTP 400 or 404 instead of HTTP 500 for malformed request URLs, NUL-byte asset paths, and non-directory asset lookups, and re-reads operation journals after completion so terminal operation polls never pair with stale logs.
- Profile authoring in `canonfig ui` now recognizes empty Markdown frontmatter without swallowing body text up to a later horizontal rule, omits whitespace-only `Args` and `Run` inputs instead of emitting `[""]`, and deduplicates group memberships when renaming onto an existing member ID.

### Archives and import

- `canonfig export` and `canonfig import` now match credential file names such as `.env`, `.env.*`, `auth.json`, and `credentials.json` case-insensitively and reject standalone known secret token formats under non-secret variable names unless literal credentials are explicitly allowed.
- Archive verification and export now reject manifests and folders with colliding file and directory path prefixes on case-insensitive filesystems, and reject non-POSIX signed or non-decimal PAX extended header lengths in tar archives.
- Binary archive extraction now parses tar octal header fields from raw ASCII bytes and reports invalid non-UTF-8 tar headers as structured archive errors instead of uncaught `TypeError` exceptions.
- MCP server discovery during import now detects known secret token formats and `Bearer`/`Basic`/`Token` authorization literals even under non-secret environment variable or header names and replaces them with `fromEnv` references.

### Projection and authoring

- Markdown frontmatter parsing and serialization now strip a leading UTF-8 BOM, preserve trailing newlines in YAML block scalars and lone trailing carriage returns in bodies, scan closing `---` delimiters strictly on line feeds, and wrap body-only rules starting with `---` in empty frontmatter so always-on rules round-trip without corruption.
- ZCode agent and command frontmatter serialization now validates single-line scalars against YAML parsing so typed literals such as `0x10`, `.Inf`, and `.NaN` and control or line-separator characters round-trip as strings.
- Native plugin projection now detects and rejects colliding target directories, case-insensitive directory entries, and duplicate config keys across projected plugins on Codex, Qwen, Claude Code, and other harnesses.
- Authoring reads and writes now skip transient `.cf-*.tmp` staging files and OS metadata artifacts such as `.DS_Store` and `Thumbs.db`, preflight cross-file path prefix collisions before mutating disk, roll back partial multi-file edits on write failure, and serialize concurrent local harness exclusion and preservation edits under the run lock.

### Skills

- Skill path and source validation now reject case-variant `.git` path segments, DEL (`0x7f`) and C0 control characters, Windows drive-relative prefixes such as `C:relative/SKILL.md`, and empty or malformed HTTPS Git source URLs with structured `CanonfigError` diagnostics.
- `canonfig skills update --apply` now tracks committed config and per-swap disk states independently of journal write failures so failed journal writes never clobber untouched installed skills or skip backup restoration, and temporarily restores owner write bits before removing read-only `0o500` skill directories during rollback and cleanup.

### Security

- Agent path authorization now resolves symlinks segment by segment before collapsing `..` segments, expands `~` against the user home directory while rejecting `~user` paths, checks attached short-option path arguments (such as `-o/etc/passwd` and `-C..`), and requires Windows UNC paths to match an explicitly allowed `\\host\share` root.
- Agent execution now resolves each proposed `workingDirectory` once against the current directory, validates the verification `workingDirectory` against both task and harness `allowedPaths`, rejects leading-whitespace `npm` operands or flags that bypass package-manager bounds, and redacts resolved harness `secretBindings` values from all resolution errors.
- CLI and browser redaction now scrubs `Authorization: Token` credentials, detects Unicode-escaped JSON credential keys after stray quotes, continues scanning URL query parameters when URL userinfo has malformed percent-encoding, redacts flag-bound CLI secret values across sibling arguments and output fields, and performs structural JSON redaction without corrupting JSON syntax.

### Shield

- Generated Shield hook guards now resolve symlink segments incrementally before applying `..`, blocking writes through dangling symlinks, symlink-parent traversals, and symlinks placed inside exempt skill directories.
- Concurrent same-process writes to `.shield/log.jsonl` now serialize per log file and rewrite through unique temporary files so log entries are never dropped or lost to temp-file collisions.

### Secrets

- Storing or transferring secrets now validates the 128-secret capacity limit before creating `secrets-transaction.json` or writing credentials, and cleanly rolls back unpublished manifest write failures so a failed first secret write no longer leaves the secret store wedged.
- Resolving symbolic `secretBindings` now retries up to three times when a concurrent secret rotation swaps the native credential reference, matching `loadNamedSecret` without retrying locked or unchanged credentials.

### Backups

- Offline backup restore now rejects dangling symlinks, symlinked destinations, and symlink-traversal targets resolving onto the live home directory or Canonical Folder before staging, and copies restored files into anchored directories with `O_NOFOLLOW`.

### Publication

- Publishing with `canonfig source publish` now requires every `secretBindings[*].secret` entry to be a valid shared-secret name containing no literal credentials, and rejects non-array `secretBindings` shapes that attempt to bypass credential scanning.

## v9.3.0 - 2026-12-17

### Backups

- Takeover snapshots now store copied files under `<owner>/files/` instead of `<owner>/` and verify copied file digests before writing during `canonfig restore`, so managing `~/keys.json` alongside config keys no longer collides with `keys.json` metadata.
- Takeover snapshots and `canonfig restore` now preserve native TOML date/time values and 64-bit TOML and YAML integers instead of converting dates to strings or rounding large integers.
- Filtered backups now validate an unselected `canonfig.jsonc` without deducting its bytes from the backup's `maximumBytes` budget.

### Hooks

- A hook's `additionalContext` now reaches the model on every event where the harness supports it, including `after_tool` in Claude Code, Codex, Grok Build, Factory Droid, Devin, Qwen, ZCode, Cursor, GitHub Copilot CLI, Pi, Oh My Pi, OpenCode and Kilo, and is dropped with a warning on other events instead of being shown as output.
- A `stop` or `subagent_stop` hook that blocks now keeps GitHub Copilot CLI, Devin, ZCode, Antigravity and Cursor working with the hook's `reason`, as it already did in Claude Code, Codex, Qwen, Grok Build, Factory Droid, Kimi, Amp and Oh My Pi; Pi, OpenCode, Kilo and Hermes still cannot resume a stopped agent.

### Synchronization

- In-place YAML config edits now preserve exact unowned 64-bit integer values instead of rounding them to JavaScript safe-integer precision.
- In-place TOML inline-table edits now splice only owned keys so unowned float, datetime, and 64-bit integer siblings keep their original spelling and types.
- JSONC comment stripping now preserves UTF-16 character offsets so comments containing emoji or other surrogate pairs before trailing commas parse cleanly.
- `apt` tool recipes with `versionPolicy` set to `at-least` now compare versions using Debian `deb-version(7)` precedence so installed versions below the Debian minimum (such as `1.2` against `1.2.0`) are upgraded instead of kept.
- `apt` tool detection now recognizes held and other cleanly installed `dpkg-query` statuses (such as `hi `) while ignoring packages flagged as needing reinstallation (`R`).
- `winget` installed-version detection now handles CRLF-terminated rows in `winget list` output instead of discarding the version after a trailing carriage return.
- Markdown document bodies in commands, rules, agents, and `AGENTS.md` now keep indentation on their first non-blank line instead of stripping leading spaces or tabs during `canonfig sync`.
- Claude Code and GitHub Copilot CLI now honor explicit `activation: always` rules without adding path filters, and skip `manual`, `model`, or empty-path `path` rules with a `RULE_ACTIVATION_UNSUPPORTED` warning instead of projecting them globally.

### Skills

- `canonfig skills update --apply` now succeeds when an upstream skill replaces a regular file with a directory (or a directory with a regular file) instead of failing with `ENOTDIR` during staging.

### Browser interface

- Selecting, editing, or removing a Markdown file under `files/` or `hooks/` in the Source Profile editor now keeps its `.md` extension instead of colliding with an extensionless sibling file.
- Switching an MCP server's transport or a resource's type in the Source Profile editor now drops hidden fields from the previous mode, such as `command` and `args` after switching from `stdio` to `sse`.
- Editing or removing a native plugin under `plugins/` in the Source Profile editor now writes the whole plugin directory as one item so saves and removals succeed.
- Renaming a hook in exact JSON mode in the Source Profile editor now updates `id` in `canonfig.jsonc` and keeps the Name field and JSON editor synchronized.
- Renaming a skill to a name that starts with its previous name, such as `review` to `review-pr`, now writes `SKILL.md` under the new directory instead of duplicating the suffix.

### Publication

- Publishing with `canonfig source publish` no longer treats case-distinct JSON item names in `canonfig.jsonc`, such as `mcp.Docs` and `mcp.docs`, as overlapping filesystem paths.
- Publishing with `canonfig source publish` now accepts Windows absolute local paths (drive-qualified and UNC) in `backupPolicies`, so a Linux or macOS Source can publish backup policies grouped for Windows Followers while local backup runs still require a path valid for the current operating system.
- Publishing and loading `canonfig.jsonc` hooks now recognize both POSIX and Windows absolute executable paths, so a Linux or macOS Source can publish Windows hooks without failing script validation under `hooks/`.

### Setup

- Source setup now reports projected skill name collisions between commands and skills only when at least one selected harness translates commands into a shared or private skill directory for that category.
- Source setup now maps Devin and Antigravity rule `trigger` values (`always_on`, `glob`, `manual`, and `model_decision`) to canonical `activation` values during import so the next `canonfig sync` keeps the original trigger.

## v9.2.0 - 2026-12-16

### Backups

- A backup with credential consent, which is always encrypted, now keeps Canonical Folder files that only look like they hold a credential, such as source code with `token: string`, instead of failing until each file is excluded.
- Export and every backup no longer treat a credential name at the end of a line, such as "without printing a token:" before a code block, as a literal credential.

### Synchronization

- After each sync, Canonfig asks Codex to trust the hooks it projects into `~/.codex/hooks.json`, so they keep running without a visit to `/hooks`; if Codex cannot do that, the sync warns you to trust them in `/hooks` yourself.

### Shield

- Shield now leaves a native plugin you excluded with `canonfig shield exclude <id>` where it is, instead of copying it into the folder and failing the sync when the harness updates it. This covers plugins a harness will not let you uninstall, such as Codex's installed-by-default plugins.

## v9.1.2 - 2026-12-16

### Windows

- Shield now runs its guard from a file so large configurations no longer block tool calls with `ENAMETOOLONG`.

## v9.1.1 - 2026-12-16

### Windows

- The background watcher and Source service now run without opening a console window (for existing tasks, rerun `canonfig watch enable` or `canonfig source service install` with your current settings after upgrading).

## v9.1.0 - 2026-12-16

### Shield

- On a Follower, enabling Shield starts a watcher that syncs new native installs into `~/.canonfig/local/` after writes settle.
- If Shield was already enabled before upgrading or enrolling, turn on **Watch native installs** in **Sync** or run `canonfig watch enable` once.

## v9.0.2 - 2026-12-16

### Shield

- Shield leaves conflicting private Codex skills and cached plugins with symlinks inside `node_modules/` in place, warns you, and continues importing other items.
- Shield imports skills through the shared `~/.agents/skills/` directory when a read-only skill location links to it. New follower skills stay in `~/.canonfig/local/skills/`.

## v9.0.1 - 2026-12-16

### Shield

- Codex can update its own `node_repl` server and startup timeout without blocking sync or copying the server into other harnesses.
- When Codex or Claude Code caches the same plugin from multiple marketplaces, Shield warns you and leaves the copies in place so other items can sync.

## v9.0.0 - 2026-12-15

### Upgrading from v8.x

- Canonfig now exports and imports only version 2 archives. If you still have the original machine, update Canonfig there and make a fresh export. If you only have a version 1 archive, keep the original and [recover from a copy](https://canonfig.micr.dev/docs/how-to/export-and-import/#recover-from-a-version-1-export) with Canonfig 8.1.0 in an empty account before updating and exporting again.

### Target Harnesses

- Added `zcode` as a Target Harness projecting `~/.zcode/AGENTS.md` (with linked rules), `~/.zcode/agents/`, `~/.zcode/commands/`, `mcp.servers` and `hooks` in `~/.zcode/cli/config.json`, and shared skills in `~/.agents/skills/`.

### Shield

- Shield respects each harness’s selected categories and keeps linked plugin skills inactive until the package is reviewed.
- Shield keeps native agents in place if permissions change during import, and lets you search documentation for installer commands.
- Shield checks possible write targets after conditional directory changes, variable assignments and subshells. Reading a protected file stays allowed when another command writes elsewhere.
- Shield checks installer commands in shell conditionals and scripts passed to `sh -c`.
- Shield lets you move unrelated files into your home directory and checks both ends of a move, including uppercase PowerShell aliases.
- Shield allows `dd` to read protected files and checks its output destination. Repeated changes to the same directory no longer count as separate possible locations.
- Kilo plugins can use default or named exports.
- A sync plan shows the harness writes from pending Shield imports and leaves native installs in place if the plan changes before approval.
- Shield can redirect supported harness installs into the Canonical Folder on a Source or the local folder on a Follower and hold native plugins for review.
- Shield stops sync before it can replace a native item that needs manual conversion.

### Backup

- You can choose which harness files to back up, including sessions, settings, skills, agents, MCP servers, plugins, memory, history, caches and sign-in files.
- Backups stage Canonical Folder files one at a time and check each file up to 256 MiB for credentials.
- You can schedule portable backups to a local folder, Git or rclone, verify each copy and rehearse a restore. Save a paused policy with `backup configure --paused` to recover from a read-only destination.

### Shared secrets

- Reading and removing existing credentials on Linux and macOS now still accepts the default credential directory (`~/.local/share/canonfig/credentials` or `~/Library/Application Support/canonfig/credentials`) when a harness or wrapper overrides `XDG_DATA_HOME`, and failed reads now report the underlying credential-store reason instead of only suggesting a permissions check.

### Machine map

- Exiting or entering a machine room on the Machines map no longer leaves surface routing cables briefly visible over the machine card.

## v8.1.0 - 2026-12-14

### Machine map

- Clicking a machine on the Machines map now zooms into its harness patchboard on the same canvas to show reported harnesses, surface routing from `~/.canonfig`, local exclusions, native MCP preservation, and takeover backup restores.
- Added a docked conflict and issue inspector with unified and split diff views, clickable hunk expansion, binary file metadata, and a wide dialog for reviewing held local edits directly in the GUI.
- Machines without a reported harness check now display a waiting card and static rack placeholders instead of an empty room.

### Browser interface

- The quick tour now offers only available chapters and finishes on Overview without starting a task, even when Get started is hidden.
- Tour steps now describe the controls you can use after the tour and show what is available on each machine.
- Follower guidance now explains how to review updates and why editing a shared file can block an update.
- The Follower demo labels the shortcut to Sync separately from the button that checks for updates.
- The publish dialog now explains that you can enter your own name when you review changes yourself.
- The setup demo now simulates keeping the Source running after logout without asking you to run a terminal command.

### Antigravity CLI

- Canonfig now detects the Antigravity CLI bundled with T3 Code, so selected skills sync even when `agy` is missing from `PATH`.

### Synchronization

- Removing the last inline or dotted TOML key now also removes empty enclosing tables.
- Removing a JSONC key now removes duplicate entries so an older value cannot reappear.
- YAML edits now preserve the types of boolean and numeric mapping keys.
- When the clocks move forward and skip a weekly run, Canonfig now shows the previous and next valid runs.

### Fleet Update and transport

- Fleet Update rejects invalid health timestamps and keeps a failed attempt closed until the Source issues a new attempt.
- The Source queues simultaneous fleet polls, reports and shared secret reads and keeps internal error details private.
- The Source and browser interface return HTTP 400 for malformed URL path encoding.

### Configuration safety

- Canonfig redacts multiline secret arguments and blocks publication of literal credentials in those arguments or under escaped JSON keys.
- Configuration Agents now check the destinations of package aliases and Python direct references.
- Skill and agent path checks follow dangling links and allow names such as `..tool` inside an allowed directory.
- Installation Recipes reject scoped npm names that start either segment with a dot or underscore.

## v8.0.0 - 2026-12-12

### Upgrading from v7.x

- Canonfig now uses local SQLite state format 10 alongside v2 fleet sidecars (`state.sqlite.fleet-update.v2.json`, `state.sqlite.fleet-follower.v2.json`) and v3 on-demand tunnel configuration, refusing earlier state databases at startup until users finish or recover any unfinished runs on v7.11.0, move `~/.canonfig/state.sqlite` aside, and run `canonfig setup plan` (or enroll the Follower again with a new invitation).

### Two-Phase Setup and Simplified Local Overrides

- Collapsed the seven-stage `setup` journal and separate approval gate into a two-phase `canonfig setup plan` -> `canonfig setup apply` workflow backed by `canonfig.setup/v4`, removing `canonfig setup approve`, `--mode`, `--approver`, and `POST /api/setup/approve`.
- Simplified machine-local configuration to three rules: items in `~/.canonfig/local/` always apply and automatically override published items of the same name with a `LOCAL_SHADOWS_PUBLISHED` diagnostic, local exclusions live under `local/local.jsonc` `exclusions` (`harnesses`, `resources`, `skills`, `mcp`), and `local.appendLocal` continues to preserve native instructions and skills alongside shared ones.
- Removed `canonfig.jsonc` `local.allow`, `local/local.jsonc` `overlays` and key claims, `canonfig overlay`, and `/api/local/overlays`.

### On-Demand SSH Tunnel and Unified Updates

- Replaced the persistent supervised SSH tunnel daemon (`canonfig tunnel start|stop`) with an ephemeral on-demand SSH tunnel (`canonfig tunnel configure|status|remove`) that allocates a free loopback port per command and tears down cleanly when finished.
- Unified standalone updates under `canonfig update` (`status|check|apply|preflight`) with automatic npm discovery and a single updater lock, removing `canonfig self-update`, `enable|disable|auto`, `--npm-cli`, `--confirm-idle`, reader leases, and Sigstore verification.
- Simplified `canonfig source update` so all active enrolled followers update on their next `sync --apply` without a canary queue or 1-hour admission deadline.

### Credentials and Platform Runtime

- Credentials now live in autonomous owner-only files outside `~/.canonfig/` (`0700`/`0600` on Linux and macOS, owner-only inheriting NTFS ACLs via `icacls.exe` on Windows), removing OS keychain daemon dependencies, `CANONFIG_LOCAL_CREDENTIAL_ROOT`, and `canonfig secrets bootstrap`.
- Removed native `koffi` FFI and adversarial filesystem lease/anchor machinery in favor of standard atomic writes and path containment checks.

### Synchronization and Revision Transport

- Synchronization now relies on atomic writes, per-action Applied Resource Record commits, and Takeover Snapshots instead of a crash-recoverable rollback journal, removing `canonfig recover`, `canonfig abandon`, `/api/recovery`, and rollback staging caches.
- Follower revision fetches now download signed revision bundles directly from `GET /v1/transport/revisions/:id` bounded by `maximumBundleBytes`, removing the chunked binary `/blobs/:id` HTTP range protocol, blob transfer checkpoints, and transfer progress reporting.

### Tool Installation, Agent Policy, and MCP Check

- Tool installation now delegates directly to `npm`, `pnpm`, `bun`, `uv`, `cargo`, `brew`, `winget`, and `apt` on `PATH` and resolves Windows `npm.cmd`/`pnpm.cmd` shims to `node.exe` automatically, removing `canonfig installer`, the browser Installers view, custom npm tarball downloading, `uv` staging venvs, and `mcp-qualification` receipts.
- Configuration Agent execution now enforces coarse executable, path, origin, and capability bounds alongside non-interactive, script-safe package-manager environment flags and independent verification, replacing per-CLI flag-grammar parsers and `requirements.txt` parsers.
- `canonfig mcp check` now inherits the current session environment for stdio MCP servers instead of filtering against a hardcoded Codex environment variable list.

### Hooks

- OpenCode (v1 and v2 plugins) and Kilo now project all 12 canonical hook events, including session, compaction, stop, agent, and subagent lifecycle hooks, and inject `session_start` `additionalContext` into the system prompt.
- Codex now maps `before_agent` and `after_agent` to `PreModelRequest` and `PostModelRequest`, Qwen maps `after_compact` to `PostCompact`, Kimi maps `before_agent` to `TurnStarted`, Cursor maps `after_agent` to `afterAgentResponse`, Hermes maps `stop` to `post_llm_call`, Amp maps `stop` to `agent.end`, Pi maps `after_agent` and `after_compact` to `agent_end` and `session_compact`, and Oh My Pi maps `after_agent`, `after_compact`, `stop`, and `subagent_start` to `agent_end`, `session_compact`, `session_stop`, and `before_subagent_spawn`.
- `session_start` hooks can now return `additionalContext` natively across Codex, Claude Code, Factory Droid, Devin, Kimi, Qwen, Antigravity, Copilot CLI, OpenCode, and Kilo.

## v7.11.0 - 2026-12-03

### Hooks

- Prompt hooks can add model guidance by returning `additionalContext` in Codex, Claude Code, Factory Droid, Devin, Kimi, Qwen, Hermes, Antigravity, OpenCode v2, Kilo, Amp, Pi, Oh My Pi, and Copilot CLI.
- A blocking prompt or `before_agent` hook now stops the turn in Antigravity and Hermes, which ignore exit code 2 on those events.
- Plugin-based harnesses now show the warning from a failed hook whose `onFailure` is `warn`.

### CLI

- JSON failures include a category and give the error code when available. Skills report recoverable path and filesystem failures with the appropriate exit codes.
- Use `--help --json` to read command groups, global options, and exit categories from your installed version.
- Every command accepts `--no-input`.
- When reporting an issue with `--stdin`, close the pipe within 10 seconds.
- New JSON fields use terms such as Profile Revision and Synchronization Run. Existing field names continue to work in `canonfig.cli/v1`.
- Review a sync or setup plan and pass its digest with `--expect-plan` to refuse changed plans before applying or approving them.

### Synchronization

- Status reports the last completed run and any open recovery on every machine. It also shows the authorized revision on a Follower Machine and watcher state on a Source Machine or before setup.
- Status, sync, recovery, abandonment and setup report the next steps they can identify. An apply command in this output includes the plan digest it applies.
- A resource can use different target paths on Linux, macOS, and Windows. Leaving a platform out skips the resource and keeps any output already applied there.
- Config resources can set nested keys under a null value in YAML or JSON while keeping unrelated settings.

### Shared secrets

- Run a tool with `canonfig tool run` to pass shared secrets to that tool as environment variables.

### Security

- Updated the `ws` dependency to 8.23.1, which fixes a memory exhaustion advisory (GHSA-37g9-w4hg-h9qr).

## v7.10.2 - 2026-12-01

### MCP servers

- MCP launchers skip unrelated skills at startup and read Windows credentials through a cached helper.
- On Windows, MCP servers configured with `npx` or a globally installed npm CLI such as `semrush` start through Node in projected harness configurations, `canonfig mcp run`, and MCP checks.

### Agent skills

- `setup-canonfig` now lists the logins of installed command-line tools, and
  `setup-canonfig` and `operate-canonfig` sync each one through a `config`
  resource holding a `fromSecret` reference. A Follower Machine that holds the
  secret, through `canonfig:secrets` enrollment or a local
  `canonfig secrets set`, gets those tools signed in instead of only installed.

## v7.10.1 - 2026-11-28

### Tool recipes

- Raised the verified binary artifact download, archive expansion, and
  installed-binary verification limit from 128 MiB to 512 MiB so larger static
  CLI archives (such as `codebase-memory-mcp`) can be installed through
  `binary` recipes.

### Linux

- `canonfig schedule`, `canonfig watch`, `canonfig source service`, and the
  managed enrollment tunnel now find `systemctl`, `loginctl`, and `systemd-run`
  outside `/usr/bin`, such as in `/run/current-system/sw/bin` on NixOS or
  elsewhere on `PATH`, so scheduled sync and supervised services can be
  installed there.

## v7.10.0 - 2026-11-28

### Windows

- A sync and its rollback now read and restore file permissions through one
  PowerShell process per run instead of starting a new one for every file, so
  runs that mirror many skills finish much sooner.

### Tool recipes

- Binary tool recipes can install a named executable from a verified `.tar.gz`,
  `.tgz`, or `.zip` archive.

### Agent skills

- Added the `debug-canonfig` skill (`skills/debug-canonfig/SKILL.md`) with a
  Source-and-Follower inspection checklist and a Category A (operator/config) vs
  Category B (Canonfig product bug) triage workflow covering `preserveMcp`
  locks, stale overlays, credential references, non-portable tool recipes,
  forced tool downgrades, skill directory drift, unauthenticated CLIs,
  duplicate tunnels, and Windows Task Scheduler runs.
- Updated `setup-canonfig` and `operate-canonfig` with upfront guardrails to
  prevent those profile, overlay, tool-recipe, skill-drift, and Windows
  scheduler mistakes.

### Tools

- A tool recipe's `version` is now a minimum: a Follower Machine that already
  has a newer version keeps it instead of downgrading, and `canonfig sync
  --plan` and the Sync page say which version was kept. Add
  `"versionPolicy": "exact"` to a recipe to install exactly the pinned version
  as before.

### Synchronization

- Python caches, bytecode, and Finder metadata no longer block skill updates
  or removals. Canonfig skips these artifacts when publishing and checking
  managed skill, agent, and authored file trees for drift.

### Diagnostics

- `canonfig sync --plan` and `canonfig doctor` now emit non-blocking warnings
  for active `preserveMcp` locks, local overlays in `local/local.jsonc` that
  disable published cross-platform MCP servers or reference another OS's paths,
  overlays that drop `fromSecret` bindings or embed plaintext tokens (without
  printing token values), and enabled stdio MCP commands missing on disk or on
  `PATH` without a matching `tools` recipe.

### Automatic local sync

- The Linux and macOS watcher now finds Codex and other harnesses in the
  directories on your shell's `PATH`. After upgrading, run `canonfig watch enable`
  again from the shell that finds those harnesses to refresh an existing watcher.

### Secrets

- Scheduled Follower syncs retry shared-secret transfer once if Canonfig
  recovers a dropped managed tunnel. If secret sync still fails, Canonfig
  keeps the file synchronization receipt and reports the transport failure.
- `canonfig sync --apply` on a Follower now fetches the Source's shared secrets
  before it writes files, so a rotated secret reaches config files in the same
  sync.

### Files outside the harnesses

- A `config` resource's key values can hold `{ "fromSecret": "<name>" }`. Each
  machine writes the value from its own secret store into the target file,
  which stays readable by its owner alone (`0600`, or a user-only ACL on
  Windows). The published revision, plans, logs and state keep only the name.
- A sync stops before it changes any file when a referenced secret is missing,
  and names the secret and the command that supplies it.

## v7.9.1 - 2026-11-26

### Synchronization

- Generated Python bytecode caches inside projected skills no longer block skill updates or automatic local sync.

## v7.9.0 - 2026-11-24

### Automatic local sync

- `canonfig watch` applies the Canonfig folder to this machine's harnesses
  about a second after each change to `canonfig.jsonc`, `AGENTS.md`,
  `rules/`, `skills/`, `agents/`, `commands/`, `hooks/`, `files/` or
  `local/`. It runs on a Source or unenrolled machine; a Follower refuses it.
- `canonfig watch enable` runs the watcher as a user service (systemd user
  unit, LaunchAgent or Task Scheduler logon task), `watch status` reports it
  and its latest run, and `watch disable` removes it.
- The Local sync page has an Apply changes automatically switch, and the
  Source Overview shows whether automatic apply is on. A Follower that kept a
  watcher from before it enrolled can remove it from its Sync page.

### MCP servers

- `mcp.<name>.harnesses` limits a server to the listed harnesses, and sync
  removes it from harnesses dropped from the list. The Source editor has a
  Target harnesses picker.
- With `proxy: true`, Streamable HTTP servers that take a `fromSecret`
  header share one local listener, `canonfig mcp proxy`, instead of starting
  a launcher for each harness session. Upstream credentials stay out of
  harness configuration.

### Diagnostics

- `doctor` verifies legacy HTTP+SSE MCP servers through initialization and
  tool listing, and does not follow redirects on that connection, so their
  configured headers stay on the configured origin.
- `doctor` reports MCP servers that reject or never acknowledge ping replies,
  and reports a failed session cleanup separately from the handshake result.
- `doctor` checks Codex MCP servers on Windows with the environment Codex
  gives them.
- Setup and installer checks find Rustup-managed Cargo without starting the
  Rustup proxy, and give recovery steps for a missing or ambiguous toolchain.

### Fleet Update

- A rollout halts when an admitted canary misses its one-hour health deadline,
  even if that follower stays offline.
- A scheduled sync repairs a managed tunnel before checking for a Fleet
  Update. If the check still fails, the sync continues and reports the check
  as deferred.
- The browser refreshes the canary list, and the Source checks it again
  before a rollout starts.

### Synchronization, archives and recovery

- An interrupted profile download resumes from its verified part instead of
  starting over.
- File operations for authored resources stay anchored under your home folder.
- Archive import and restore keep the original error when cleanup also fails,
  and recovery cleans up only the failed run's files.
- `recover` says so when no local run needs recovery.
- Linux checks that stored credentials survive a credential provider restart,
  and Windows keeps credential generations consistent during rotation.

### Browser interface

- Publishing sends exactly the profile content you reviewed.
- Unsaved drafts survive browser back and forward navigation.
- A lost archive preview can be retried.
- Expired invitations leave the waiting list.
- Dithered status bands, machine tiles and progress bars match the approved
  designs again, empty states no longer draw cut-off art, and the tour route
  meets each step at its centre.

### Agent skills

- The `setup-canonfig` and `operate-canonfig` skills now start from local
  setup and load detail only when a branch needs it.

## v7.8.2 - 2026-11-20

### Self-update

- An idle Source service, `canonfig ui` or `skills auto --apply` no longer
  holds off updates. Each holds its lease only while it handles a request,
  operation or pass. When its next request finds that an update replaced
  Canonfig, it exits with status 75 before running new code, and its service
  manager starts it again on the new release. A foreground `canonfig ui`
  prints why it stopped; run it again.
- Canonfig commands, MCP servers included, keep starting while an update
  downloads and stages its release. Only the final package swap makes a
  starting command wait, and a command still working at that point defers
  the update instead of failing it.

### Source

- Every Source state directory must use its own credential namespace. Legacy
  state is refused with recovery steps instead of being migrated, and setup
  and `source service status` no longer probe the keyring for it.

### Synchronization and recovery

- Observation records the final kind of every filesystem path, so an unknown
  path is never treated as a file, directory or symlink.
- `recover` and `abandon` name the build that created an unfinished run from
  another release before reading its journal, and clean up only the staging
  names the current build creates.
- Incomplete authored resource IDs fail before preparation or rollback.

### Browser interface

- Health checks start through one flow, keep their timeout across pages and
  cannot be started twice.
- Custom map icons are rejected when the browser cannot check transparency,
  with browser-specific guidance; the saved icon is kept.
- Focused machine cards and their toolbars are scrolled into view on the map.
- Tours preview and navigate to the page each step names.
- The setup approval control cannot be submitted while it fades out.
- Installer and agent model settings use the same validation as the CLI.

### CLI

- Node's SQLite warning is no longer filtered, and `self-update` help works
  on unsupported Node versions.

## v7.8.1 - 2026-11-19

### Synchronization

- A follower no longer stops on a tool that has no install recipe for its
  platform. When every recipe for a missing tool names other platforms (for
  example a Linux and macOS only tool on Windows), the follower plans nothing
  for it instead of asking for an action no one can take. Tools without
  recipes, or with `agentInstall` bounds, still ask, and installed tools are
  still verified everywhere.

### MCP launcher

- `canonfig mcp run` releases its self-update lease once the server starts, so
  long-running MCP servers no longer hold off Canonfig updates.

## v7.8.0 - 2026-11-18

### MCP health check

- `canonfig doctor` and the browser Health check now start every MCP server each
  installed harness declares, the way that harness starts it, and require it to
  answer `initialize` and list its tools. Entries Canonfig did not write, and
  harnesses whose MCP is preserved, are checked too. Each failing server is
  listed with its reason, such as a missing command, a timeout, or an HTTP
  error, with credentials redacted.
- Codex servers get only the environment Codex passes them, and each harness's
  servers start together, so failures that only happen at session start show
  up in the check.

### Machine health on the Source

- After `canonfig doctor` or the Health check, an enrolled Follower sends its
  report to the Source, and the Source records its own. Machines shows each
  machine's latest report under **Health**, with the checks and MCP servers
  that need attention. The report notes when sharing it failed.

### Fixes

- MCP servers started through `canonfig mcp run` no longer fail at random with
  "Self-update coordination is busy" when a harness starts many of them at
  once. Starting commands now wait briefly for the coordination gate; a running
  self-update still blocks them.

### Upgrading

Use Node.js 24.15+ or 26+. Source and Followers must all use the 7.8 release line
before resuming synchronization; 7.7.x and 7.8.x do not synchronize with each other.
A 7.8.0 Source can roll followers on 7.7.x forward with a Fleet Update.

## v7.7.0 - 2026-11-17

### Machine-local MCP

- Keep native MCP maps for chosen harnesses only, with `"preserveMcp": ["codex"]`
  in `local/local.jsonc` or `canonfig local mcp preserve --harness codex`, while
  the other harnesses keep receiving Source MCP. `true` and `false` work as
  before. Sources and Followers can choose the same policy in Local settings,
  and `canonfig local mcp status` lists the preserved harnesses.

### Security

The audit findings and the approved exception are unchanged from 7.6.0: five
moderate findings under `sigstore`, and the website-only `picomatch` advisory
GHSA-fc5q-39xc-vjpf, which still has no fixed release.

### Upgrading

Use Node.js 24.15+ or 26+. Source and Followers must all use the 7.7 release line
before resuming synchronization; 7.6.x and 7.7.x do not synchronize with each other.
A 7.7.0 Source can roll followers on 7.6.x forward with a Fleet Update.

## v7.6.0 - 2026-11-17

### Browser interface

- Manage a Source's own harness exclusions, item overlays and settings key claims
  from Local settings, the same screen Followers use. Nothing is published or
  applied until you run those steps.
- Choose **Skip reading existing tool configuration** on the first Source setup
  step, before Canonfig reads anything.
- Setup's technical details stay after a reload, with stage completion times,
  approval history and copyable digests.
- Replace a Follower's enrollment from Settings, with an explicit reset
  confirmation for the new identity.

### Shared MCP credentials

- MCP environment variables and headers accept `{ "fromSecret": "name" }`, naming
  a shared secret from `canonfig secrets`. Canonfig projects an installed stdio
  launcher for these servers and resolves the secret only when the server starts,
  so no value lands in harness configs, publications, exports or plans.
- `canonfig mcp run <name>` starts a server that way, passes stdio through
  untouched and exits with the server's code. Remote servers are bridged through
  a pinned `mcp-remote`, with headers passed in environment variables.
- Launchers keep the server's `fromEnv` names and the Linux credential-store
  session variables when a harness filters MCP environments, find npm across
  Node layouts including Homebrew, and replace environment names
  case-insensitively on Windows. Windows `.cmd` and `.bat` servers fail with
  instructions to configure the native executable, instead of running server
  arguments through a shell.

### Fixes

- Run the Windows scheduled sync without a console window. It used to show an
  empty window for the whole run, titled after the current command, such as
  `npm ls suno-api-cli`. The task keeps the sync's exit code. This needs Windows
  Script Host, which is on by default.

### Security

The five moderate findings from 7.5.0 remain in the TUF/minimatch chain under
`sigstore`. A new high-severity advisory in `picomatch` (GHSA-fc5q-39xc-vjpf,
ReDoS) reaches `fdir`, `tinyglobby` and `fumadocs-core`, `fumadocs-mdx` and
`fumadocs-ui`. These are used only by the documentation website and development
tools, not by the published package, and no fixed `picomatch` is released yet.
This release uses an approved exception to the clean-audit gate for both. The
website's `next` moves to 16.4.6, which fixes its moderate advisory.

### Upgrading

Use Node.js 24.15+ or 26+. Source and Followers must all use the 7.6 release line
before resuming synchronization; 7.5.x and 7.6.x do not synchronize with each other.
A 7.6.0 Source can roll followers on 7.5.x forward with a Fleet Update. Publish
`fromSecret` references only after every follower runs 7.6.0. On Windows, the
first sync that converges after updating re-registers the scheduled task with
the new launcher. If the follower's runs end in Human Action Required, run
`canonfig schedule set <calendar>` once instead.

## v7.5.0 - 2026-11-17

### Browser interface

- Plan and apply a Source's own files, or an unenrolled folder's, from Local sync,
  and recover or restore from Backups, without enrolling. Publishing stays a
  separate step.

### Fixes

- Find a tool on Windows right after its installer added it to the saved PATH.
  A tool such as ImageMagick, installed by winget earlier in the same run,
  failed its verification because the run kept the PATH it started with.
- Keep a self-updated package directory free of group and other write access.
  Under a 0002 umask the update left it group-writable, and the next update then
  refused to run.

### Security

The same five moderate audit findings as 7.4.0 remain in the upstream
TUF/minimatch dependency chain under `sigstore`. This release uses an explicitly
approved exception to the clean-audit gate; these denial-of-service advisories
are not fixed.

### Upgrading

Use Node.js 24.15+ or 26+. Source and Followers must all use the 7.5 release line
before resuming synchronization; 7.4.x and 7.5.x do not synchronize with each other.
A 7.5.0 Source can roll followers on 7.4.x forward with a Fleet Update.

On Linux or macOS under a 0002 umask, the 7.4.x updater that installs 7.5.0 still
leaves the package directory group-writable. Once 7.5.0 is installed, run
`chmod g-w,o-w <prefix>/lib/node_modules/@microck/canonfig` once; later
updates keep it closed.

## v7.4.0 - 2026-11-17

### Browser interface

- Browse all stored Source profile histories in Revisions, with recorded reviewers
  and resource-change counts. Look up an exact revision ID and inspect its complete
  stored record, approval metadata and canonical bytes.
- Edit agent harness bounds, HTTPS origins, leaf executables and secret bindings
  on a follower under any agent policy. Saving them never runs an agent.
- See stored receipt and recovery evidence on the overview after a fresh browser
  session, enrollment details for a selected follower, and a per-probe health
  check timeout.
- Change a schedule's time zone from a picker, and stop automation with a
  confirmed removal, as `canonfig schedule remove` does.
- Check and apply upstream skill updates for all tracked skills, or a selected
  set, in one reviewed batch. Publishing stays a separate step.
- Set, replace and remove follower-local secrets in the browser. Source secrets
  show where they came from.
- Accept the tools a Source scan discovers after reviewing them, as
  `canonfig source scan --write` does, without publishing.

### Remote shells

- Add `canonfig schedule run` to start this machine's installed synchronization
  job now and wait for its result. Use it over SSH, where Windows Credential
  Manager and the macOS login Keychain are unavailable and `canonfig sync`
  cannot read the follower credential: the job runs in your signed-in session.
  It reports the run's outcome and id, supports `--timeout-ms` and `--json`,
  and refuses a missing, disabled or changed job. A timeout leaves a job that
  is still running alone.

### Synchronization

- Keep applying a run past a resource that needs a person, such as a tool with
  no installation recipe for this platform. Resources that depend on it wait,
  the run still ends Human Action Required, and it lists every resource that
  needs attention. Before, one such tool stopped everything after it.
- Record the resources a Human Action Required run applied and verified, so the
  next run does not report Canonfig's own writes as Follower Drift.

### Fixes

- Accept Fleet Update directives on a follower whose clock is up to five minutes
  behind the Source. Any follower even slightly behind refused every directive
  as expired, so rollouts never reached it.
- Put back skills or other items that are missing entirely from a directory
  Canonfig manages, such as a harness skills folder, when nothing else there
  changed. Before, this was reported as Follower Drift and stopped every later
  run. A file missing from inside a skill is still Follower Drift.

### Security

The same five moderate audit findings as 7.3.0 remain in the upstream
TUF/minimatch dependency chain under `sigstore`, whose latest release still
depends on the affected range. This release uses an explicitly approved
exception to the clean-audit gate; these denial-of-service advisories are not
fixed.

### Upgrading

Use Node.js 24.15+ or 26+. Source and Followers must all use the 7.4 release line
before resuming synchronization; 7.3.x and 7.4.x do not synchronize with each other.
Finish or recover any unfinished run with the CLI build that created it before
installing 7.4.0.

A Fleet Update from a 7.4.0 Source reaches 7.3.x followers, but a 7.3.x follower
whose clock is behind the Source's still refuses its directive as expired; the
fix applies once the follower runs 7.4.0. Correct that machine's clock, or stop
its browser interface and run `npm install --global @microck/canonfig@7.4.0`
there. On a Source, stop the service and browser interface, update, then start
them again with their original address and port.

## v7.3.0 - 2026-11-16

### Machine-local controls

- Manage kept-local skill names and native MCP preservation from `canonfig local`
  and the machine-local settings page. Both preserve concurrent edits and keep
  these choices on this machine.

### Fixes

- Verify Windows npm packages whose command shims launch native executables
  directly, without invoking a shell or changing their arguments.
- Restore captured Windows permissions without reassigning an unchanged owner,
  while preserving inheritance flags and leaving child permissions unchanged.

- Reset the Publish dialog's reviewer to the workspace default after Cancel or
  Escape, without losing the draft when validation fails.
- Load Source revision details by their unique ID so profile histories with the
  same revision number cannot show each other's published resources.

### Security

Five moderate audit findings remain in the upstream TUF/minimatch dependency
chain. This release uses an explicitly approved exception to the clean-audit
gate; these denial-of-service advisories are not fixed.

### Upgrading

Use Node.js 24.15+ or 26+. Source and Followers must all use the 7.3 release line
before resuming synchronization; 7.2.x and 7.3.x do not synchronize with each other.
Before installing 7.3.0, finish or recover any unfinished run with the CLI build
that created it. If recovery fails, retain its journals and rollback snapshots,
follow the reported recovery instructions, and do not switch packages.

Stop the browser interface before installing
`npm install --global @microck/canonfig@7.3.0`. On a Source, record and remove
the service first, prepare credential access and required native overrides,
then reinstall the service with its original address and port.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing source folders
during import.

## v7.2.0 - 2026-11-16

### Security

- Update Sigstore and its bundle library to 5.0.1, including the fix for
  verification silently dropping `certificateOIDs` constraints and patched
  filesystem traversal dependencies.
- Five moderate audit findings remain in TUF's `minimatch` dependency chain.
  Publication uses an explicitly approved exception to the clean-audit gate;
  these denial-of-service advisories are not fixed.

### Fleet updates

- Roll out the Source's exact stable release to enrolled Followers with
  `canonfig source update --canary <follower-id> --apply` or Settings > Version.
- Followers check on their next CLI `sync --apply`, including scheduled runs.
  The canary must converge before the rollout continues; a failed health check
  halts it, and offline Followers stay queued.
- Verify the Source signature, official npm publisher provenance, and package
  integrity before activation. Active commands and unfinished runs defer updates.
  Downgrades and state-format changes require manual recovery.

### Tailnet

- Detect Tailscale during health checks, setup planning and Source service setup.
- Serve the Source and browser interface directly on your tailnet with `--tailnet`.
  MagicDNS invitations enroll and sync without an SSH tunnel. Headscale custom
  domains work through the native Tailscale client.
- Keep TLS certificate pins and signed revisions. Tailnet startup refuses
  unavailable, expired or userspace-only clients and never changes Serve settings.

### Installers

- Keep Homebrew formula names intact, check the available version before installing, and verify the installed keg against the pin.
- Add digest-verified single-executable binary recipes for explicit platforms and architectures. The destination directory must exist; archives, build steps, and automatic replacement of different existing bytes are not supported.

### Documentation

- Document machine-local skill and MCP preservation, first-adoption review, and upgrade/UI handoff in the bundled Canonfig skills.
- Clarify upgrade instructions: `canonfig self-update apply` previews an update; `canonfig self-update apply --apply` installs it. Source service installation starts immediately, so prepare credential access and required native overrides first.

### Upgrading

The updated dependencies require Node.js 24.15+ or 26+. Update Node.js before
installing this release; Node.js 25 is not supported by these dependencies.

Source and Followers must run the same major.minor version. Upgrade every
machine to 7.2.0 before resuming synchronization; 7.1.x cannot sync with 7.2.x.
Finish or recover unfinished runs with the CLI build that created them first.

Stop the browser interface before installing
`npm install --global @microck/canonfig@7.2.0`. On a Source, remove its service
before installation and reinstall it afterwards. Prepare unattended credential
access and required native service overrides before reinstalling: installation
starts the service immediately. Follow the documented upgrade procedure for
your platform. This release does not update existing machines by itself.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing source folders
during import.

## v7.1.12 - 2026-11-15

This release lets a machine keep selected skills and its own MCP servers while
the rest of the Source's setup syncs. It works on Followers and on the Source
when it syncs its own folder.

### Keep selected skills local

Add skill names to `excludeSkills` in the machine's
`~/.canonfig/local/local.jsonc`:

```json
{
  "excludeSkills": ["deploy", "review"]
}
```

Those skills stay as they are in every harness skill folder on that machine,
including `~/.agents/skills` and Hermes's skill folders. Canonfig does not
write, check or delete them, and other Source skills still sync. If Canonfig
managed one before, the next successful sync gives it back to the machine with
its current files. This needs `skills` in the Source's `local.appendLocal`.

### Keep native MCP servers

Set `"preserveMcp": true` in the same file to leave each harness's MCP server
list exactly as it is, including options the canonical format cannot express.
New Source servers are not written either. Instructions, skills, commands and
other settings still sync, and agent files still name the Source's servers.

Removing either setting does not quietly take over local copies. The next
sync stops and says what to resolve.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Before upgrading, finish or recover any unfinished run with the CLI build that
created it.

Install with `npm install --global @microck/canonfig@7.1.12` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

A `secrets.json` written before `retiredReferences` existed is refused. Back it
up, add `"retiredReferences": []` to it, and run the command again.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.11 - 2026-11-15

This release makes the Source Overview tell the truth about what is published,
and tidies how terms and explanations show up.

### Source Overview

- The Overview now shows the newest published revision, for example "Revision
  3 is published". Before, a Source with published revisions still showed a
  gray "Publish the profile to send it to your other machines".
- With nothing published it says "Nothing published yet", and if the
  revisions cannot be read it says so and shows the error.
- It never claims machines are up to date. Followers don't report which
  revision they applied, so the Overview says it can't tell which machines
  have it yet, and that edits saved since then need a new revision.
- "Other machines can't reach this Source" still comes first when the Source
  service is not serving.
- The Revisions list and the revision details show the newest revision first.

### Everywhere

- A term inside a sentence, such as "as a follower", is underlined again and
  explains itself on hover or focus. Titles and labels keep the small (?)
  button.
- On a Follower's Sync page, the explanations under "Your own changes" and
  "Preview instructions files" moved into (?) tooltips next to their titles.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Before upgrading, finish or recover any unfinished run with the CLI build that
created it.

Install with `npm install --global @microck/canonfig@7.1.11` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

A `secrets.json` written before `retiredReferences` existed is refused. Back it
up, add `"retiredReferences": []` to it, and run the command again.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.10 - 2026-11-14

This release cuts clutter from the Follower pages and shows the Source the way
you customized it on every machine's map.

### Follower pages

- Overview shows each sync step (Source address set, Joined, Profile chosen,
  Source reachable, Up to date) with a status mark instead of the word
  "Reached", and its header turns green once the machine is up to date.
- Sync lists only the changes it makes. Items that already match, or that were
  verified, collapse into one line you can open. Revision and run IDs move
  under "Technical details".
- Commands in Sync and Schedule messages show as code. The notice about a
  harness that cannot take an item now reads, for example, "Codex has no global
  slash-command directory. Profile commands were not added there."
- Enrollment keeps each fingerprint on one line, and Local settings lines up
  the Backups switch with the table above it.
- "Held items" and "Private adoption review" on Sync now say what they do.

### Everywhere

- Terms that used to be underlined show a small (?) button instead, and their
  explanations are easier to read.
- The Source card's name, icon and colour, customized on the Source, now show
  on every Follower's map. Close the Customize panel to share a change. An
  uploaded icon stays in the browser where you added it, and anything you
  customize on a Follower still applies only there.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Before upgrading, finish or recover any unfinished run with the CLI build that
created it.

Install with `npm install --global @microck/canonfig@7.1.10` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

A `secrets.json` written before `retiredReferences` existed is refused. Back it
up, add `"retiredReferences": []` to it, and run the command again.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.9 - 2026-11-13

This release clears a health check warning that never went away on Linux and
Windows, and fixes two small things on the Machines page.

### Fixes

- Health check now tests the keyring on Linux (Secret Service) and Windows
  (Credential Manager) by saving, reading back and deleting a throwaway value,
  as macOS already did. A working keyring now passes instead of showing
  "write and unattended access are not verified" forever. If the test fails,
  the check says to start and unlock the keyring, with the provider's error in
  its details.
- Add machine fills in the Source's address in "Address it connects to"
  instead of opening with an empty box. An address you typed is kept the next
  time you open it.
- A renamed machine's card shows only the name you chose. The hostname moves
  to the name's tooltip.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Before upgrading, finish or recover any unfinished run with the CLI build that
created it.

Install with `npm install --global @microck/canonfig@7.1.9` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

A `secrets.json` written before `retiredReferences` existed is refused. Back it
up, add `"retiredReferences": []` to it, and run the command again.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.8 - 2026-11-13

This release finds agent CLIs installed with npm, removes the Source agent
policy page that broke the health check, and makes tool discovery and the
harness list faster and quieter.

### Breaking change: agent policy is set on Followers only

Agents run only on Follower Machines, so agent policy now lives there alone.

- `canonfig agent policy` on a Source or an unenrolled machine exits 2 with
  "agent policy is set on each Follower Machine; this machine is not an
  enrolled Follower Machine". The browser's agent routes refuse the same way.
- Source settings no longer have an agent policy page.
- `~/.canonfig/policy.json` is ignored. You can delete it.

### Fixes

- Harness detection finds CLIs installed with npm under nvm, such as codex,
  pi, droid and opencode, when Canonfig runs from a service without your
  shell PATH.
- Health check no longer fails with "configured agent policy requires an
  adapter" on a Source. A failed check shows in the list instead of an
  "Operation failed" box above it, and a missing secret-tool warning is one
  line with the install command.
- Discover tools lists programs, not words. Inline code in prose and commands
  after a pipe count only when they name an installed program, and shell is
  read the way the shell reads it, so keywords, flags, heredocs, here-strings
  and function names no longer appear as tools. On an 80-item profile the list
  went from 3,262 entries to 98. The results list scrolls inside the dialog.
- Changing what a harness gets saves once when the Gets menu closes, instead
  of on every tick. The Root column says "Not synced here yet" instead of
  "Not taken over yet".

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Before upgrading, finish or recover any unfinished run with the CLI build that
created it.

Install with `npm install --global @microck/canonfig@7.1.8` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

A `secrets.json` written before `retiredReferences` existed is refused. Back it
up, add `"retiredReferences": []` to it, and run the command again.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.7 - 2026-11-11

The browser UI has shorter copy and more direct ways to fix setup problems.

### Health checks and recovery

- Health check hides skipped checks and shows passing checks by name. Problems
  explain what to do, with buttons to edit the tool list, open installers, or
  open agent policy where the browser can help.
- A missing Linux Secret Service client now includes a distribution-specific
  install command. Image-based Fedora and RHEL systems get an rpm-ostree
  command that accepts packages already installed, plus reboot guidance.

### Less clutter

- Source and Follower pages remove repeated explanations while keeping scope,
  consequences, and recovery instructions. Groups and Follower secrets have
  clearer empty states.
- Fingerprints fold into technical details. Source pages no longer show
  Follower lifecycle and tunnel sections.
- Harness bounds remain visible but disabled on a Source, labeled
  "Set on each Follower". They remain editable on Followers when agent policy
  allows it.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Before upgrading, finish or recover any unfinished run with the CLI build that
created it.

Install with `npm install --global @microck/canonfig@7.1.7` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

A `secrets.json` written before `retiredReferences` existed is refused. Back it
up, add `"retiredReferences": []` to it, and run the command again.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.6 - 2026-11-10

Settings pages show less text, and installers can be set up from the browser.

### Installers in the browser

- Settings, Installers lists the package managers it finds on this machine,
  each with an Add button. Add installer opens a form for any other path.
- Canonfig checks an installer runs before it saves it, the same check as
  `canonfig installer set`. Each installer can be removed from its row.

### Cleaner settings

- Explanatory paragraphs are gone from Version, Health check, Source service,
  Agent policy, Setup and the Follower tunnel and schedule pages.
- Health check runs when the page opens.
- Setup shows one list of steps, named after the tool they check, with the
  reason under any step that failed.
- Error boxes keep the message and fold category and exit code into
  Technical details. Source service folds its manager details the same way.
- Commands inside messages are shown as code.

### Fixes

- An invalid `~/.canonfig/secrets.json` now names the file and the fields it
  needs, without showing any of its content.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Install with `npm install --global @microck/canonfig@7.1.6` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

A `secrets.json` written before `retiredReferences` existed is refused. Back it
up, add `"retiredReferences": []` to it, and run the command again.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.5 - 2026-11-10

The browser interface reports Source service problems once, at the top of the
window, instead of as an error on each page.

### Source service bar

- A bar above the workspace names the problem and offers the fix. It is red
  when other machines cannot get new revisions and yellow when the service is
  only out of date and still serving. You can close a yellow bar.
- Reinstall keeps the address and port the service already uses.
- Overview turns red when other machines cannot reach the Source.
- Category and exit-code details no longer appear on every page. Settings,
  Source service still shows the full status.

### Fixes

- Empty Revisions, Secrets, Profile and Machines lists place their dithered
  background on the bottom edge of the page.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Install with `npm install --global @microck/canonfig@7.1.5` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.4 - 2026-11-09

Source setup shows fewer technical details and separates reviewing changes from
creating the Source.

### Review and approve setup

- Review planned changes in a compact list. Full diagnostics remain in Settings,
  Setup.
- "Approve setup" expands into a name field on the same line without changing
  the card's height. Continue records your approval; creating the Source remains
  a separate action.
- Returning from Import clears the previous approval name, so a changed plan
  requires you to enter it again.
- The Create step shows who approved the plan instead of repeating the list.
- Different local import versions have a warning button that shows their source
  paths. Opening it does not change your selection.
- The dithered background shows activity while Canonfig checks the machine.
  Reduced-motion settings keep it still.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Install with `npm install --global @microck/canonfig@7.1.4` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.3 - 2026-11-09

Source setup includes `~/.codex/skills` and other supported tool folders when
scanning for skills.

### Import existing skills

- Import follows supported skill-folder links without changing the originals.
- Expand "Shared skills" to see its folder path and the selected tools that
  read it.
- Tree branches open and close with a short animation. Reduced-motion settings
  disable it.

### Import safeguards

- Skills containing hard-linked files or aliases of protected configuration
  files are skipped.
- The 1 MiB file limit also applies to generated `SKILL.md` files. Batch limits
  count the converted content, not its original text.
- Selected content above 64 MiB stops the import before any writes. Select fewer
  items or reduce file sizes, then scan, review and approve again.

### Known limitation

Import assumes trusted local processes and source folders that stay unchanged.
A concurrent parent-folder swap can bypass path checks and cause private
configuration to be read. Keep other programs from changing the source folders
during import.

### Upgrading

Install with `npm install --global @microck/canonfig@7.1.3` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.2 - 2026-11-08

Source setup's Import step is now a tree of your AI coding tools, and the AI
tools step asks one plain question.

### Import step

- Each tool, plus the shared `~/.agents` folder, is a collapsed row that opens
  into categories and then items. Tool and category rows have a checkbox that
  selects everything under them, and a search opens every branch with a match.
- Checking an item under a tool imports that tool's copy. A copy that is
  identical in another tool is checked there too. When the content differs,
  the other tools show which version is used, and checking it there switches
  to that version.
- Checking a whole tool or category takes only items nobody has decided yet:
  it never replaces a version you picked from another tool, and never selects
  an MCP server that needs a password or token.
- An MCP server that needs a password or token names the environment variable
  on its row ("Needs `$TOKEN`"), and checking it is your consent to replace the
  value with that variable. The separate "Replace saved passwords..." switch is
  gone.
- A choice made under a tool you then remove on the AI tools step is kept and
  comes back when you add the tool again.
- Each tool lists what it can't import under one line, grouped by reason.
- The explanatory paragraphs above and below the list are gone.

### AI tools step

The step asks "Which tools sync with `~/.canonfig/`?" and says that syncing
replaces their instructions, skills and MCP servers, and that unchecked tools
are left alone except for skills in the shared `~/.agents/skills/` folder.

### Upgrading

Install with `npm install --global @microck/canonfig@7.1.2` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 and later
refuse that setup's journal, `~/.canonfig/setup.json`, and tell you to move it
aside. Finish setup on 7.1.0 before upgrading, or check whether setup already
changed anything, move the file aside and start setup again. Do not remove
`state.sqlite`.

## v7.1.1 - 2026-11-08

The Import step in Source setup is usable with a real collection of skills and
MCP servers, and every setup screen explains its terms for someone new to
Canonfig.

### Import step

- The step lists every item your AI coding tools offer, grouped by category,
  with search, a category filter and a count of what you selected. It no
  longer shows a wall of raw "import skipped" and "import collision" lines.
- An item with identical content in several tools is one row that lists each
  tool. Only items whose content differs ask you to choose, and the
  "Needs a choice" filter shows just those. Each one has a version picker
  with a "Skip import" option.
- Items that can't be imported sit in one collapsed section, grouped by
  reason, and the common reasons say how to fix the original file.
- Setup no longer stops offering imports after 256 items. A machine with a
  few thousand skills and servers can import all of them.
- Opening a `canonfig ui` page without signing in shows a short page that
  points to the sign-in link, instead of a raw JSON error.

### Setup wording

Setup now says what a Source, a follower, a profile and an AI coding tool are
before it asks you to choose. Error messages say what failed and what to do
next, and the fingerprint check explains how to compare fingerprints before
you confirm them. Joining or creating a Source still changes none of your AI
coding tools' files.

### Upgrading

Install with `npm install --global @microck/canonfig@7.1.1` on every machine,
or run `canonfig self-update apply`. Stop `canonfig ui` first, and on a Source
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

If you started Source setup on 7.1.0 and did not finish it, 7.1.1 refuses that
setup's journal, `~/.canonfig/setup.json`, and tells you to move it aside.
Check whether setup already changed anything, move the file aside, and start
setup again. Do not remove `state.sqlite`.

## v7.1.0 - 2026-11-08

`canonfig ui` can now be used from other devices on your tailnet, and
`canonfig self-update` can move to new minor and major versions.

### Reach the browser interface over Tailscale

- `canonfig ui --host <address>` listens on this machine's Tailscale address
  instead of `127.0.0.1`. It accepts loopback and Tailscale ranges only
  (`::1`, `100.64.0.0/10`, `fd7a:115c:a1e0::/48`) and refuses any other
  address, because the interface is served over plain HTTP. `100.64.0.0/10`
  is also used for carrier-grade NAT, so pass the address `tailscale ip`
  prints; on any other network the sign-in link and session cookie would
  travel unencrypted.
- `canonfig ui --port <n> --origin <https-url>` works behind an HTTPS proxy
  such as `tailscale serve`. The printed sign-in link uses that address, and
  the browser session cookie is marked `Secure`.

```bash
tailscale serve --bg 5317
canonfig ui --port 5317 --no-open --origin https://atlas.tailnet.ts.net
```

The sign-in link still works only once, and requests from any other host or
origin are still refused. Without these options `canonfig ui` listens on
`127.0.0.1` only, as before.

### Self-update beyond patches

- Automatic updates (`canonfig self-update auto`) install the newest patch in
  your current `major.minor` line, or the newest release of a newer major
  version when one exists. They never move to a new minor on their own.
- Manual updates (`canonfig self-update apply` and the Version page in
  `canonfig ui`) install the newest release in your current major version,
  including new minors. A newer major is reported with the command that
  installs it.
- An update to a new minor or major warns that a Source and its Followers
  only pair on the same `major.minor`, so every machine needs it. A major
  update also warns that it may refuse older state.

### Fixes

- The Machines page no longer shows the List view's loading skeleton on the
  Map, or the Map under the List's skeleton, when switching views.
- The Map's loading skeleton no longer shows a stray dot for an unreachable
  machine's connection.

### Upgrading

Stop running Canonfig commands, including `canonfig ui`, before installing. A
Source's background service keeps running the old code until it restarts, so
run `canonfig source service remove` before installing and
`canonfig source service install` afterwards.

Install with `npm install --global @microck/canonfig@7.1.0` on every machine.
Machines on 7.0.x run the earlier updater, which installs patches only, so
`canonfig self-update` cannot reach 7.1.0 from there; from 7.1.0 on it can
move between minor versions. A 7.1 Source and its Followers must all run
7.1.x, because Canonfig only pairs machines on the same minor version.

## v7.0.0 - 2026-11-07

This release makes Canonfig's long-running operations recover correctly after
a crash, a lost connection, or a late reply. Each one now records exactly which
step it reached, so an interrupted operation resumes or reports what to do
instead of guessing.

### Breaking change: set machines up again

Canonfig 7.0.0 uses a new state format and does not read state written by 6.x.
On a machine that ran 6.x, the first 7.0.0 command that opens Canonfig state
(such as `canonfig status` or `canonfig sync`) refuses the old state and tells
you to move `state.sqlite` aside and set the machine up again. Nothing is
changed before that refusal.

Install with `npm install --global @microck/canonfig@7.0.0` on every machine,
then set up the Source and enroll each Follower again. A 7.0 Source and 6.x
Followers refuse each other, so update them all.

### Synchronization

- A sync is no longer marked complete before its last cleanup step finishes.
  An interrupted sync resumes that step on the next run.
- Rollback keeps the files it needs to restore your harness until the restore
  has finished, and reports a rollback that could not finish.
- A blocked action is reported as blocked, not as skipped.

### Machines and enrollment

- Setting up a Source can no longer leave it half initialized.
- Replacing or removing a Follower's enrollment keeps the old credential until
  the change is confirmed. If the Source cannot be reached to confirm a
  rollback, `canonfig status` and `canonfig doctor` show the pending rollback
  and the command that finishes it.
- If the Source restarts while a Follower is joining for the first time, the
  Follower drops the discarded enrollment and you can enroll again with a new
  invitation.
- Unattended run receipts now live in the state database.
- Shared secrets, tunnels, setup steps, skill updates, and the Source service
  install now each record their progress, so an interruption leaves a clear
  state.
- `canonfig self-update` reports an installed update as installed, with a
  warning, when only its follow-up bookkeeping failed.

### Browser interface

- Late replies can no longer overwrite newer edits in the profile editor,
  local items, secrets, policy, or onboarding.
- A follower command whose status check failed recovers instead of looking
  finished.
- A failed tool scan offers a retry, and a running revocation cannot be
  dismissed.

## v6.1.1 - 2026-11-06

The settings page for Canonfig itself in `canonfig ui` is now called Version in
the sidebar, page header, and machine menu. There are no other changes.

Machines running 6.1.0 can update with `canonfig self-update` or
`npm install --global @microck/canonfig@6.1.1`.

Canonfig 6.1.0 and 6.1.1 work together.

## v6.1.0 - 2026-11-06

### Use Canonfig in your browser

`canonfig ui` opens a browser interface for this machine's actual Canonfig state.
It runs in the foreground on `127.0.0.1` and opens a one-time login link.
Keep that link private and keep the terminal open while using the interface.
Node.js 24 or newer is required.

```sh
canonfig ui
canonfig ui --port 5317 --no-open
```

Without `--port`, the operating system chooses a free port. `--no-open` prints
the login link instead of opening the browser. Stop the server with Ctrl-C.
The public demo still uses made-up machines, not your configuration.

On a Source, you can set up the machine, edit the profile and its harnesses and
groups, validate and publish revisions, manage upstream skills and shared
secrets, export the profile, and invite or revoke followers. On a Follower,
you can join a Source, inspect and apply sync plans, recover or abandon
interrupted runs, edit allowed local items and overlays, manage harness
exclusions and key claims, restore backups, refresh secrets, configure schedules
and tunnels, and unenroll. Both roles expose status, doctor checks, agent policy,
installer checks and the applicable service settings.

Profile and local configuration edits preserve comments. If a file changed
since the browser read it, saving refuses the conflict instead of overwriting
the other edit. Reload to compare the disk version with your draft, then discard
or re-apply your edits. Machine-map names, icons, colours and layout stay in the
browser; they do not rename machines or change enrollment identities.

You can check, enable, disable and install self-updates from the Canonfig version
page. Stop other Canonfig processes before updating. After a successful update,
the GUI server exits and asks you to start `canonfig ui` again.

Archive import, installer binding and removal, and agent-assisted apply remain
CLI-only. Invitation cancellation, selective scan writes, service restart and
private-review deletion are not available in the live GUI; these are not
supported CLI operations either.

### Fixes and behavior changes

- Windows Ctrl-Break and console-close signals now shut Canonfig down cleanly.
- Leases left by dead processes no longer block self-update. Running Canonfig
  processes still block activation.
- Applying sync from the GUI refreshes shared secrets. CLI sync behavior is
  unchanged.
- The npm package is larger, about 1.24 MB packed, because it includes the GUI.

### Upgrade all machines together

Install the release on every Source and Follower:

```sh
npm install --global @microck/canonfig@6.1.0
canonfig --version
```

6.0 and 6.1 are different major.minor lines. Every Source and Follower must move
to 6.1 together; mixed lines fail the source/follower version handshake.
Self-update stays within a major.minor line and will not move 6.0.x to 6.1.
Once on 6.1, it can install stable 6.1.x patch releases.

## v6.0.0 - 2026-11-05

This major release replaces repo-level harness projects and the hand-written
profile with one global folder, `~/.canonfig/`. Node.js 24 or newer is required.

### Breaking: the global `~/.canonfig/` folder

`~/.canonfig/` holds `canonfig.jsonc`, `AGENTS.md`, `rules/`, `skills/`,
`agents/`, `commands/`, `hooks/` and `files/`. `canonfig sync` writes each
harness listed in `canonfig.jsonc` in that harness's own format. Canonfig
supports 16 harnesses, including Claude Code, Codex, Antigravity, Oh My Pi,
Pi, Amp, OpenCode and Cursor; see the harness reference for the full list. It
manages configuration only and never touches logins, tokens, sessions or
history.

On the Source Machine, `canonfig source publish --reviewer <name>` signs the
folder as a Profile Revision. Followers mirror it and write their harnesses in
one journaled run. Items for one machine only go in `~/.canonfig/local/`.

Before Canonfig first writes a harness file, it copies what was there to
`~/.canonfig/.backups/`. It keeps the first snapshot and the 4 most recent.
`canonfig restore` puts a snapshot back. `canonfig sync --no-backup`, or
`"backups": false` in `~/.canonfig/local/local.jsonc`, turns snapshots off on
that machine.

`canonfig setup` detects installed harnesses and selects them, and offers a
reviewed import of existing instructions, skills and MCP servers. Imported
literal secrets become `fromEnv` references.

New commands: `canonfig harnesses`, `canonfig harnesses include|exclude`,
`canonfig restore`, and a `harnesses` probe in `canonfig doctor`.

Removed: repo-level `canonfig harness` projects, the hand-written profile file
with `--profile-file`, `canonfig profile select`, `follower enroll --profile`,
`source digest`, `source reconcile-skills` and `setup --scope project-only`.

### Pick what each harness gets

`surfaces.<harness>` in `canonfig.jsonc` limits a harness to some categories:
`instructions`, `rules`, `skills`, `agents`, `commands`, `hooks`, `mcp` and
`settings`. A harness that `surfaces` does not name gets every category.
Outputs a harness stops getting are removed like those of an unlisted harness.
Canonfig refuses a `surfaces` entry for a harness that `harnesses` does not
list, and a category the harness cannot take. The shared `~/.agents/skills/`
directory is written when any harness that reads it gets `skills`.

### One role per machine

A machine is a Source or a Follower, never both. On an enrolled follower,
`source init`, `scan`, `publish`, `serve`, `service install`, `invite`,
`revoke` and `setup plan --role source` exit 2 before changing anything and
name the Source the machine follows; run `canonfig follower unenroll` first.
On a Source, `follower enroll` and `setup plan --role follower` exit 2 before
the invitation is used.

### Export and import

`canonfig export` writes the folder and `local/` to a private `.tar.gz`
(mode 0600) with a `manifest.json` listing the size, SHA-256 and mode of every
file. `state.sqlite`, backups, logs and credentials are never included, and a
literal credential in the folder stops the export. On a Source, the export is
signed with the Source signing key. `--include-harnesses` adds the harness
files Canonfig manages, but only while they still hold what Canonfig wrote.

`canonfig import <file>` checks every checksum and the signature, and refuses
links, devices, `..` paths and files outside the allowlist before it writes
anything. `--expect-key <fingerprint>` also refuses unsigned archives and
archives signed by another key. Import writes the folder as one journaled run,
so a failure rolls back and `canonfig recover` works. A folder that already
has content needs `--replace`, which first saves the replaced entries to
`~/.canonfig/.backups/`; `canonfig restore <id>` puts them back. Import is
refused on an enrolled follower and never writes harness files; run
`canonfig sync` afterwards.

### Keep a machine's own content

- append-local: with `local.appendLocal` in `canonfig.jsonc`, Canonfig owns
  only a marked section of each instructions file and only the skill
  directories it writes. The machine's own text and skills stay, and the first
  adoption keeps everything already there. `canonfig sync --plan
  --review-local` writes private reviews of the exact texts before you apply.
- `instructions` in `local.allow` lets `local/AGENTS.md` be appended to the
  published `AGENTS.md` in every harness.
- Local overlays: `canonfig overlay list|set|remove` lets an item in
  `local/` replace the published item of the same name. A key claim,
  `settings/<harness>#<key>`, keeps one settings key on this machine while the
  other keys still follow the Source.
- Authored resources: `resources.<id>` in `canonfig.jsonc` with content under
  `files/` manages a `file`, a `directory` or keys in a `config` file outside
  the harnesses. Resources publish, honor follower groups, get takeover
  snapshots, drift checks and restore, and may not target harness folders,
  `~/.agents`, `~/.canonfig` or protected files such as `~/.codex/auth.json`.

### Interface demo

The demo at https://canonfig.micr.dev adds a per-harness "Gets" menu, skill
upstream tracking and update checks, a Canonfig version page for self-update,
an import step in setup that lists what each item loses on import, and export
buttons. The demo runs on simulated data. This release does not ship a
`canonfig ui` command.

### Upgrade boundaries

There is no in-place upgrade from 5.x. Canonfig 6.0.0 refuses state from an
earlier release before writing anything ("Canonfig state at `<path>` was
created by an earlier Canonfig version", exit 3). On each machine, move
`~/.canonfig/state.sqlite` aside and set the machine up again: run
`canonfig setup plan` on the Source, then enroll each follower with a new
invitation. Every Source and Follower must run the same major.minor release;
a mismatch fails with "source/follower version mismatch" (exit 2), so move
every machine to 6.0.0.

### Verification

Publication is gated on repository validation, packed CLI checks and native
Linux/macOS/Windows x64 and Windows ARM64 acceptance. Verify the published npm
artifact, provenance and matching GitHub tag after publication. Release
preparation alone does not assert that publication succeeded.

## v5.0.1 - 2026-11-03

This patch fixes how Follower Machines check Configuration Agent install paths.
Node.js 24 or newer is required. The Source/follower protocol and state schema
are unchanged on the 5.0.x line, so 5.0.0 and 5.0.1 machines sync with each
other and can be updated one at a time.

### Agent install paths

A profile's `agentInstall.paths` entries that start with `~`, such as
`~/.local/bin`, are now expanded on the follower before the harness bounds
check. Before 5.0.1 these entries never matched the shell-expanded
`--allow-path` values, so the follower refused the agent (#242).

`canonfig agent harness` now stores each `--allow-path` value as an absolute
path, so a quoted `~` or a relative path works. The bounds check compares whole
path segments and ignores case on Windows, so `/opt/bin` no longer covers
`/opt/binaries`.

Harness settings saved with a literal `~` before 5.0.1 are not converted. Rerun
`canonfig agent harness codex`, `claude` or `custom` with the same options to
store absolute paths.

### Upgrade boundaries

Update from 5.0.0 machine by machine; finish any interrupted run with
`canonfig recover` first and restart the Source after replacing its package.
From 4.x, follow the 5.0.0 boundaries: pause synchronization, upgrade the Source
and all followers to 5.0.1 together, replace any stored `gemini` harness, and
verify before resuming. In-place migration from 3.2.x remains unsupported.

### Verification

Publication is gated on repository validation, packed CLI checks and native
Linux/macOS/Windows x64 and Windows ARM64 acceptance. Verify the published npm
artifact, provenance and matching GitHub tag after publication. Release
preparation alone does not assert that publication succeeded.

## v5.0.0 - 2026-11-02

This major release changes the Configuration Agent harness options and adds
opt-in patch self-updates. The documentation now lives at
https://canonfig.micr.dev/docs. Node.js 24 or newer is required.

### Breaking: agent harness changes

The `gemini` harness is removed. Gemini CLI has been replaced by Google's
Antigravity CLI, so the adapter targeted a tool that no longer ships.
`canonfig agent harness` now accepts `codex`, `claude` and `custom`.

`codex` and `claude` take an optional `--model <name>`, which Canonfig passes as
the CLI's own `--model` flag; leave it out to use the agent's default. Their
read-only flags stay fixed, so they do not accept free-form arguments.

`custom` runs any agent executable with exactly the arguments given by repeated
`--argument` options, without a shell. Canonfig writes the Agent Task as a
`canonfig.agent-task/v1` JSON document to its standard input and reads a
proposal JSON object (`summary` and `actions`) from its standard output.
Canonfig cannot force a custom agent into a read-only mode; start it in its own
plan or read-only mode through its arguments. Every proposed action is still
checked against the configured allowlists, and output that is not a proposal is
refused. `--model` is rejected for `custom`.

A follower that stored a `gemini` harness is not converted. After the upgrade,
commands that read it, such as `canonfig status`, stop with "the gemini agent
harness was removed in 5.0.0" (exit 2). Run `canonfig agent harness codex`,
`claude` or `custom` with the executable and allowlist options it needs to
replace the stored harness, then continue the upgrade checks.

### Opt-in patch self-updates

`canonfig self-update enable|disable|status|check|apply|auto` installs stable
patch releases in the current major.minor line for user-owned global npm
installations. Commands that change anything preview unless given `--apply`.
Candidates are staged with lifecycle scripts disabled and checked before
activation, and the previous package is kept as a backup. Active Canonfig
commands defer activation; unfinished synchronization runs stop it.
Self-update never crosses a major or minor version, installs no OS service and
does not restart services. Read `docs/self-update.md` before enabling it: stop
existing Canonfig processes and schedules first.

### Documentation site and interface demo

The documentation moved to https://canonfig.micr.dev/docs. Links to the
previous documentation pages redirect to the same page under `/docs`.
https://canonfig.micr.dev now serves an interactive demo of the upcoming
browser interface. It runs on simulated data and is not connected to a
machine; this release does not ship a `canonfig ui` command.

### Upgrade boundaries

State and signed-revision formats are unchanged, so 4.x installations update
in place. The major.minor handshake rejects mixed 4.x/5.0 fleets. Pause
synchronization, upgrade the Source and all followers to 5.0.0, restart the
Source with its prior settings, replace any stored `gemini` harness, and verify
before resuming. Finish unfinished runs with their original build and retain
backups. In-place migration from 3.2.x remains unsupported.

### Verification

Publication is gated on repository validation, packed CLI checks and native
Linux/macOS/Windows x64 and Windows ARM64 acceptance. Verify the published npm
artifact, provenance and matching GitHub tag after publication. Release
preparation alone does not assert that publication succeeded.

## v4.2.0 - 2026-10-28

This feature release adds opt-in automation for tracked skills, authored source
profiles and local harness projection. Node.js 24 or newer is required.

### Automatic tracked skill updates

`canonfig skills auto` previews by default. `--apply` runs a foreground update
loop (24 hours by default); `--once` supports an explicit external scheduler.
Selected sources are frozen and revalidated under the update lock. Local drift
and failures stop the updater. It does not install an OS service, publish a
profile, force an overwrite or apply harness configuration.

### Source skill deletion reconciliation

`canonfig source reconcile-skills --profile-file FILE` previews removal of
previously observed source-backed skills that have disappeared. `--apply`
records observations and makes validated, backed-up JSONC edits; `--watch`
repeats the process. Changed resource identities, inaccessible parents and
unsafe dependencies fail closed. Other profile writers must be stopped.
Profile publication and follower synchronization remain explicit separate steps.

### Live local harness projection

`canonfig harness watch` projects supported canonical configuration into enabled
harnesses while running in the foreground. Two matching plans are required
before each serialized apply. It recreates deleted generated outputs, cleans up
retired ownership and avoids idle writes. Drift, invalid saves and apply errors
stop the watcher rather than overwriting local edits. SIGINT/SIGTERM waits for
in-flight cleanup. Continuous dry-run and strict mode are supported.

The watcher does not coordinate other apply/clean processes or external editors;
stop those writers first. It does not install a background service, refresh a
running harness process, transfer credentials or change machine sync transport.

### Dependency maintenance

Pin transitive Zod to 4.6.7 to resolve GHSA-mrhx-c7xc-m3w5 in documentation
and test tooling. The release candidate is rebuilt and revalidated with this
lockfile.

### Upgrade boundaries

State and signed-revision formats are unchanged. The existing major.minor
handshake rejects mixed 4.0/4.1/4.2 fleets. Pause synchronization, upgrade the
Source and all followers to 4.2.0, restart the Source with its prior settings,
and verify before resuming. Finish unfinished runs with their original build
and retain backups. In-place migration from 3.2.x remains unsupported.

### Verification

Publication is gated on repository validation, packed CLI checks and native
Linux/macOS/Windows x64 and Windows ARM64 acceptance. Verify the published npm
artifact, provenance and matching GitHub tag after publication. Release
preparation alone does not assert that publication succeeded.

## v4.1.0 - 2026-10-22

This feature release adds portable harness archives and configurable upstream
skill tracking. Node.js 24 or newer is required.

### Harness archives

`canonfig harness export` packages canonical configuration alone, one or multiple
selected harnesses, or selected harnesses plus canonical configuration. ZIP and
TAR.GZ archives preserve binary files, executable bits and Unicode names, and
include an inventory with content hashes. Dry runs, strict validation, bounded
input sizes and no-clobber output make export explicit and inspectable.

Exports do not read environment credentials, upload files or mutate source/native
configuration. Authored literal secrets are not automatically scrubbed. External
dependencies remain external; this is not a complete machine backup.

### Tracked skill updates

`canonfig skills track`, `list`, `check` and `update` track an existing installed
skill against an explicit Git source, ref and subdirectory. Roots, configuration
paths and named selections are configurable. Tracking requires a matching tree;
updates preview by default and require `--apply` to write.

Local additions, edits or deletions block the selected update rather than being
overwritten. Staging, revalidation, locking, rollback and an interruption journal
protect updates. Public HTTPS and local Git sources are supported; private/SSH
sources, automatic merges and automatic crash recovery are not claimed. The
commands do not execute skills or change follower/profile publication policy.

### Dependency maintenance

Update the documentation site to Next.js 16.4.2 and test tooling to Vitest 4.1.12
to resolve the advisories found during release preparation. Production and full
dependency audits are clean on the updated lockfile.

### Upgrade boundaries

The state schema and signed-revision format are unchanged. The existing
major.minor handshake still rejects mixed 4.0/4.1 fleets: pause synchronization,
upgrade the Source and every follower to 4.1.0, restart the Source with its prior
settings, and verify before resuming. Finish or recover unfinished runs using
their original build and retain backups. In-place migration from 3.2.x remains
unsupported; follow the separate fresh-install guide.

### Verification

Release is gated on repository checks, native Linux/macOS/Windows x64 and ARM64
acceptance, packed CLI validation, unchanged package-size budgets and review.
Publication must be followed by a fresh public npm install and provenance/tag
verification. Preparing these notes does not assert that publication succeeded.

## v4.0.2 - 2026-10-21

This corrective patch addresses the remaining 22 findings in the #181 backlog.
Node.js 24 or newer is required. The Source/follower protocol and state schema
remain compatible on the 4.0.x line. Finish or recover an unfinished run with its
original build before upgrading, and retain a backup until verification passes.

### Source concurrency and ownership handovers

Pending enrollment survives unrelated Source commands. An exclusive serving
lease prevents competing servers from invalidating enrollment, and bounded
shutdown releases that lease even with stalled clients (#148).

Owned resource retirement precedes successor writes, with explicit dependency
sequencing and recovery-safe handovers. Local edits remain protected (#150).
Installed scheduler commands are inspected independently of desired bindings;
missing runtimes fail readiness, while verifier limitations remain unverified
rather than producing false passes (#155). Verified Homebrew opt paths survive
keg upgrades for both scheduler and installer bindings (#157).

### Native schedules and installation evidence

- Canonicalize named time zones and reject unsupported numeric offsets before persistence (#156).
- Choose the first occurrence of repeated local times during fall-back, including half-hour DST changes (#158).
- Allow Windows synchronization on battery power without stopping an active apply when unplugged; avoid asserting an unproven reason for a missed run (#159).
- Require finalized follower enrollment before selecting a schedule. Keep pending/unenrolled recovery guidance accurate, including leftover native jobs (#160).
- Scope unattended-fire evidence to the installed native job. Old, unbound and pre-install process records remain historical, not proof of the current installation (#162).

### Installer and observation consistency

- Support rustup cargo proxies and Corepack pnpm entrypoints while preserving verified Homebrew opt paths. Validation disables automatic downloads/pinning and will not initialize absent rustup settings (#161).
- Select the same qualified tool recipe during observation, planning and installation (#163).

### Harness configuration safety

- Adopt identical generated files and managed blocks in fresh clones; accept LF/CRLF-only text conversions without weakening exact-byte binary protection (#166, #179).
- Keep adopted and updated TOML blocks in place. Refuse cleanup that would change the scope of following operator keys.
- Emit supported Claude/Droid hook events; reject unsupported mappings under strict mode. Use Droid's documented standalone event layout and project-root script paths (#167).
- Permit read-only Codex proposals from non-Git working directories without changing Canonfig action authorization (#168).
- Preserve existing CLAUDE.md instruction symlinks and refuse silent replacement/deletion of other native-output symlinks (#171).
- Clean retired binary skill files using original bytes, with accurate text/binary removal previews (#172).
- Retire explicitly disabled targets on unfiltered apply while retaining shared output still needed by enabled targets (#175).
- Copy repository-contained linked skill sources and report escapes, dangling links and cycles rather than silently dropping them (#176).
- Preserve unrelated JSONC comments and formatting using targeted edits, including during re-render and cleanup (#177).

### Setup diagnostics

Invalid or unreadable discovery inputs are operator usage errors rather than
internal journal defects. Failed/skipped item evidence is shown in human output
and status JSON under normal redaction rules; stale evidence is not attached to
a changed verdict (#178, #180).

### Verification

Release requires clean integration tests, native Linux/macOS/Windows x64/ARM64
checks, Codex and CodeRabbit reviews, the unchanged package-size budgets, and a
fresh public-registry install after publication. Draft preparation is not a
release or a claim that these final gates have completed.

## v4.0.1 - 2026-10-20

4.0.1 fixes safety, enrollment, CLI output and diagnostic issues reported after
4.0.0. Node.js 24 or newer is required. The state schema and signed-revision
format are unchanged; Sources and followers remain on the 4.0.x compatibility
line. Finish or recover unfinished runs with their original build before
updating, and keep a backup of the installation and state. Migration from 3.2.x
still requires a separate setup, not an in-place upgrade.

### Filesystem safety and native configuration

- Preserve directory permissions and file modes through synchronization,
  rollback and native configuration updates. Failed writes no longer leave
  parent directories or obsolete rollback data behind.
- Treat symlinked managed-directory ancestors and non-regular merge targets as
  actionable conflicts instead of traversing or replacing them. Unrelated
  safe resources can still proceed.
- Limit native harness cleanup to owned files. Deleted Codex/Grok TOML can be
  recreated or cleaned safely; dangling links and locally edited files retain
  their protections.

### Enrollment, publication and shared secrets

- Reject duplicate enrollment identities without consuming the reusable
  invitation or taking over an active follower.
- Reject revision metadata that cannot fit the transport budget before storing
  it. Source servers refuse a configured metadata ceiling below that admission
  budget. File blob bytes remain separate from metadata.
- Refuse local writes over Source-owned secret names. Manifest ownership checks,
  writes and retired-credential cleanup now share a cross-process lock, avoiding
  stale concurrent overwrites. Existing name collisions include recovery steps.
- Use the same credential-policy selection for regular and secret commands.
  Local-file bootstrap is described accurately without permitting shared-secret
  storage through an insecure backend.

### CLI and diagnostics

- Report inaccessible, corrupt or busy state as actionable errors, without
  deleting the existing state. Optional debug diagnostics remain redacted and
  inside a single result envelope.
- Emit one final apply result after automatic secret synchronization, with a
  matching exit status. Secrets commands use the canonical JSON schema.
- Handle JSON, version and help flags consistently across command groups and
  command logs. Usage errors identify missing arguments and unknown options;
  installer errors retain their specific explanation.
- Redact recognized credentials throughout human output, including repeated
  values, symbolic-prefix literals, URL userinfo and escaped JSON. Redacted
  scalar JSON stays parseable. Public harness binding names remain readable
  without masking unrelated executable paths.
- Handle child stdin closing early without crashing or losing exit diagnostics.
- Keep Windows command logging private when Node inherits PowerShell 7 module
  paths before launching Windows PowerShell.
- Make doctor honor actual installer bindings, removals and supported methods,
  including uv; yarn is no longer treated as a supported installer.
- Emit native MCP environment-reference syntax and reject unsupported mappings
  in strict mode, including unsupported Kilo project references.

### Verification

The integration candidate passed 1,147 selected tests, with 22 platform-specific
skips, plus real CLI checks. Linux, macOS, Windows x64 and Windows ARM64 CI passed
on the exact merged integration tree. The release candidate is validated again
by the release workflow before publication. These results do not claim live
model/provider authentication or completion of the remaining issue backlog.

## v4.0.0 - 2026-10-14

Canonfig 4.0.0 requires Node.js 24 or newer. This release is a fresh-install
baseline, not a supported in-place upgrade from 3.2.x. The signed revision
wire format changed. A 4.0.0 Source refuses 3.2.x followers, and a 4.0.0
follower refuses a 3.2.x Source. Preserve the old installation and its state;
back it up separately before establishing a new Source and enrolling new
followers. Existing signed revisions, credentials, schedules, and enrollment
pins are not migrated by this procedure.

### Changes

- On Windows with long paths disabled, `sync --plan` and the apply preflight
  refuse a target whose path, with Canonfig's staging names, exceeds MAX_PATH,
  naming the limit and the `LongPathsEnabled` remedy. Such a target used to
  pass planning and fail partway through the apply. Rollback and `recover` now
  also remove the parent directories a failed write created (deepest first,
  only while empty); previously they persisted after rollback. A Windows
  symlink refused with EPERM names its prerequisite: Developer Mode or
  `SeCreateSymbolicLinkPrivilege`.
- A uv tool whose executable was deleted while uv still listed it is repaired.
  Canonfig planned a reinstall on every apply, but `uv tool install` reported
  the tool as already installed and exited 0, so verification failed each
  time. Canonfig now passes `--reinstall` (not `--force`, which would also
  overwrite an executable uv does not own). npm, pnpm, and Cargo already
  reinstall a missing executable.
- A full Source `setup plan` no longer reports success when the native
  credential provider is merely present. With Secret Service (or Credential
  Manager) installed but not running or unlocked, the plan passed and
  `source-init` failed at apply. The preflight now stores, reads back, and
  deletes a disposable non-secret item and stops with the prerequisite if
  that fails; the inventory records `session-probe` when it succeeds.
- A changed version pin on an already-installed tool is now enforced. Planning
  asks the recipe's installer which version is installed (`uv tool list`,
  `npm`/`pnpm`/`bun` global listings, `winget list`, `dpkg-query`, Cargo's
  install metadata) and plans `install-tool` with `replaces` when it differs
  from the pin; previously a present executable planned `no-op` and the old
  version stayed. winget reinstalls with `--force` and apt with
  `--allow-downgrades`. After a pinned install the installer must report the
  pin, or the action fails.
- `source digest` and `source publish` hash and store file sources in
  streams, so peak memory no longer grows with file size (a 200 MiB file
  peaked at about 1.47 GB during publish; it now stays near 170 MB). State
  migration `0021_resource_blob_chunks` stores new blobs as 1 MiB chunks;
  blobs stored by earlier versions stay readable. Digests and signatures are
  unchanged. An older binary cannot serve blobs stored as chunks.
- Windows `schedule status` and `doctor` warn that the Task Scheduler task
  runs only while the user is logged on, and name a scheduled run that was
  skipped while nobody was logged on.
- The website dependency graph uses source-map-js 1.2.2, addressing the
  indexed-source-map denial-of-service advisory
  [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q).
- Native file sources publish raw bytes as immutable per-file SHA-256 blobs
  rather than embedding a whole resource's file content in signed JSON.
  Signed metadata carries each byte digest and length. File, directory, and
  skill resources share the byte pipeline; authorized followers fetch bounded
  byte ranges for larger files and verify the assembled bytes before use.
- Follower requests and Source responses carry a Canonfig version handshake. The
  Source refuses enrollment and revision transport from a different
  major.minor release before spending an invitation or shaping a revision;
  followers report a version mismatch instead of a misleading digest error.
- A per-user Source service can supervise `source serve` through systemd,
  launchd, or Windows Task Scheduler. Scheduled follower sync can restart a
  managed SSH tunnel once when it is down; native credential-store access is
  still required in that unattended session.
- Setup accepts CLI-only and project-only request scopes; enrollment reads
  invitation data from stdin, not from process arguments.
- Publication reports resource validation failures without printing raw
  parser input. Enrollment classifies Source credential failures as Human
  Action Required, and synchronization identifies removed installer bindings
  with a recovery message.
- CLI output redacts known secret values inside URLs and free text, including
  values under unrelated field names.
- Windows ACL reads use the PowerShell Core access-control API when needed.
  Permission operations have a longer timeout; rollback restores captured
  security descriptors through a native helper rather than recalculating
  inheritance from a temporary parent.
- Publication rejects recognizable literal credentials in configuration before
  signing or persistence. Symbolic environment references and named
  shared-secret bindings remain supported; reviewed bytes are not silently
  redacted into a different configuration.
- Setup binds approval to bounded authoring-file fingerprints. Changed,
  missing, unreadable, or oversized inputs require a new plan and approval
  before executing an installation or identity step.
- Recipe validation identifies the failing index, version, package, source,
  or build field without exposing rejected values. Reviewed uv indices
  reject credential-bearing query parameters.
- macOS credential decoding preserves a leading UTF-8 BOM as secret data.
  SSH public-key files accept normal LF and CRLF line endings without
  relaxing single-key validation or identity pinning.
- CLI startup rejects unsupported Node.js runtimes before loading database
  layers or reading enrollment input, with the required version and exit code 3.
- Setup verifies npm recipes in the reviewed installer's actual global prefix,
  including configured prefixes outside PATH and paths containing spaces.
- Discovery retains distinct package versions when their executable entry files
  have identical bytes, so stale copies remain visible for review.
- Windows Desktop and Core PowerShell use the same chunked native Credential
  Manager backend, so accepted 16 KiB secrets also fit when wrapped in their
  credential payload. The CLI size limit and native storage policy are unchanged.
- Linux Source status distinguishes the user manager's boot and logout lifecycle
  from access to signing and TLS credentials. Linger does not unlock an encrypted
  login keyring, and an installed service is not proof of login-free serving.
- The Linux Source service continues spaced failure retries after delayed native
  credential unlock instead of exhausting a boot-time start quota. Failed starts
  remain visible in status and the native journal; identity and storage policy
  are unchanged.
- Managed tunnels accept literal dash-prefixed OpenSSH arguments through
  repeated `--ssh-argument` options and validate IPv6 SSH destinations.
  IPv6 loopback forwarding is bracketed correctly; SSH, TLS and signing pins
  and host-key bypass rejection are unchanged.
- IPv6 Source HTTPS verifies the actual peer certificate's IP SAN directly,
  avoiding Node's IPv6-to-IDNA hostname conversion failure without weakening
  CA validation or the pinned Source identities.

These changes do not establish an in-place migration path or prove fleet
convergence on a live installation.

[Fresh-install guide](website/content/docs/how-to/upgrade.mdx)

---

## v3.2.1 - 2026-09-13

Canonfig 3.2.1 requires Node.js 24 or newer.

### Bug Fixes

- Pin Canonfig's shared Effect runtime package to the same release candidate as
  the CLI's direct Effect dependencies. Clean npm installs can no longer resolve
  incompatible Effect copies that make `canonfig doctor` fail during runtime
  layer initialization.

Canonfig 3.2.0 is deprecated. Upgrade to 3.2.1 before running synchronization or
diagnostics.

Full changelog: https://github.com/Microck/canonfig/compare/v3.2.0...v3.2.1

## v3.2.0 - 2026-09-13

Canonfig 3.2.0 requires Node.js 24 or newer.

### Features

- Add a stable public profile compiler with recursive configuration values,
  deterministic canonical output, validation diagnostics, and platform views.
- Publish files, directories, skills, archives, native binaries, empty files,
  and symlinks as byte-exact content-addressed resources. Large blobs transfer
  in bounded verified ranges with revision-scoped authorization.
- Make setup resumable and deterministic, with native credential bootstrap,
  explicit installer bindings, operational tunnel lifecycle management, and
  verifiable native scheduler readiness.
- Complete transactional fleet synchronization with durable build identity,
  upgrade gates, deployment receipts, hooks, skills, and convergence reports.
- Add staged MCP qualification for installation, launch, protocol,
  authentication, functional checks, target-client loading, and Canonfig
  ownership. Qualified recipes retain exact provenance and unresolved local
  prerequisites remain explicit.

### Reliability and Security

- Reject truncated transport responses before caching or applying content.
- Redact credential-bearing arguments and messages, preserve UTF-8 secrets on
  Windows, and verify macOS Keychain session access rather than binary presence.
- Keep installer and scheduler execution shell-free, bounded, and tied to the
  tested native runtime.

Full changelog: https://github.com/Microck/canonfig/compare/v3.1.5...v3.2.0

## v3.1.5 - 2026-09-08

Canonfig 3.1.5 requires Node.js 24 or newer.

### Bug Fixes

- Recreate missing skill directories during synchronization, including nested
  files. Previously, restoring a deleted skill could fail with a missing-artifact
  error instead of restoring its directory tree.

Full changelog: https://github.com/Microck/canonfig/compare/v3.1.4...v3.1.5

## v3.1.4 - 2026-09-08

Canonfig 3.1.4 requires Node.js 24 or newer.

### Bug Fixes

- Fix macOS Keychain round trips for text credentials, including Unicode and
  values up to the supported 16 KiB limit. Re-sync shared secrets after upgrading
  if an earlier version stored invalid values.
- Keep parent directories needed by desired files when replacing directory and
  skill trees, preventing directory-not-empty failures during synchronization.

Full changelog: https://github.com/Microck/canonfig/compare/v3.1.3...v3.1.4

## v3.1.3 - 2026-09-08

Canonfig 3.1.3 requires Node.js 24 or newer.

### Bug Fixes

- Fix npm installs failing before startup because user and global configuration
  pointed to the same file. Installs now use distinct empty configuration files
  while keeping inherited npm settings disabled.

Full changelog: https://github.com/Microck/canonfig/compare/v3.1.2...v3.1.3

## v3.1.2 - 2026-09-08

Canonfig 3.1.2 requires Node.js 24 or newer.

### Bug Fixes

- Detect tools by their declared entry file or command, not by the shared
  runtime used to verify them. Missing Node- or Python-based tools no longer
  appear installed just because their runtime is available.
- Restore captured Windows file and directory owners, groups, and access
  rules during rollback, including inheritance flags. Keep restored children
  unchanged when restoring directory permissions.

### Before upgrading

Finish or recover unfinished runs with the CLI that created them. This
release's rollback journal requires native permission snapshots and rejects
older mode-only journals. Windows audit rules are not captured.

Full changelog: https://github.com/Microck/canonfig/compare/v3.1.1...v3.1.2

## v3.1.1 - 2026-09-08

Canonfig 3.1.1 requires Node.js 24 or newer.

### Bug Fixes

- Preserve existing parent and sibling permissions when writing files on
  Windows. Protect new directories, staged content, and local credential
  storage without changing unrelated files' access rules.
- Support large files in rollback snapshots so synchronization can replace
  them and restore their original contents if an apply fails.

Full changelog: https://github.com/Microck/canonfig/compare/v3.1.0...v3.1.1

## v3.1.0 - 2026-09-07

Canonfig 3.1.0 requires Node.js 24 or newer.

### Features

- Add the opt-in `append-local` file policy for shared instructions such as
  `AGENTS.md`. Canonfig updates a marked Source section and preserves the
  follower's local text below it. Removing the resource removes only the Source
  section. Existing file policies keep their behavior.
- Add Simple and Advanced setup guidance, numbered configuration choices, and
  opt-in Tailscale device discovery.
- Add a harness-to-harness skill for importing supported agent configuration
  into one canonical harness and projecting it to other supported targets.

`append-local` supports regular, non-executable UTF-8 text files. Edits to the
managed Source section are reported as drift. Recovery preserves local edits
made after a failed apply and retains the snapshots needed for manual recovery.

Full changelog: https://github.com/Microck/canonfig/compare/v3.0.1...v3.1.0

## v3.0.1 - 2026-09-05

Canonfig 3.0.1 requires Node.js 24 or newer.

This release changes no behavior. The package contents are identical to v3.0.0
apart from the version string.

### Supply chain

- The package is published through npm trusted publishing, so it carries a
  provenance attestation linking the tarball to the workflow run and commit that
  built it. Verify it with `npm audit signatures` after installing, or read the
  provenance on the npm package page.
- v3.0.0 was published from a local machine after the trusted publisher
  configuration failed, so it has no attestation. Prefer 3.0.1 when you want a
  verifiable build. v3.0.0 remains installable and is functionally identical.

Full changelog: https://github.com/Microck/canonfig/compare/v3.0.0...v3.0.1

## v3.0.0 - 2026-09-05

Canonfig 3.0.0 requires Node.js 24 or newer.

This release resolves a full hand audit of the 2.x CLI. It changes several
published behaviors, so read the breaking changes before upgrading a fleet.

### Breaking changes

- The `schedule` Profile Resource kind is removed. A Follower Machine now owns
  its native synchronization job outright: it inherits the profile's optional
  `scheduleDefault` or chooses its own with `canonfig schedule set`, and that
  choice survives an apply. Move a declared schedule to `scheduleDefault`, or
  set it per follower. A profile that omits `scheduleDefault` now schedules
  nothing rather than inheriting a daily midnight job.
- A Machine Profile may declare only a daily or weekly `scheduleDefault` in the
  follower's own timezone, written as `"timezone": "local"`. A `custom`
  expression and a named timezone are rejected at publication, because launchd
  and Windows Task Scheduler refuse both at apply and such a follower would end
  up with no scheduled synchronization at all. Set anything backend-specific
  per follower with `canonfig schedule set --timezone`.
- `replace` on a directory is a true mirror and removes entries Canonfig never
  wrote, so the managed subtree ends up exactly the desired subtree. Use
  `mirror-owned` to keep local files.
- A `tool` with no usable installation recipe no longer produces an Agent Task
  unless it declares an `agentInstall` block naming the paths and origins a
  bounded agent may use. Without it the resource is reported as Human Action
  Required.
- Exit codes follow the semantic failure class rather than words matched in an
  internal error type name. Refusals that exited 1 now exit 2, 3, 4 or 5, and
  exit 1 is reserved for defects. Replaying a consumed invitation exits 5
  rather than 6.
- Usage errors honor `--json` and emit a `canonfig.cli/v1` envelope on standard
  error instead of two plain lines.
- `canonfig follower enroll` requires `--profile`, which the help text always
  showed as required and the runtime always refused without.
- A `merge` config removes keys Canonfig owned that the profile no longer
  declares. A key claimed through the follower's Local Overlay is preserved.

### Convergence and reliability

- A follower whose native scheduler does not work converges. Reconciling the
  native job happens after a converged run and tolerates failure, so a
  container, headless server or CI host is no longer blocked by it.
- A removed symlink resource no longer fails every plan. Removal verification
  follows the applied record's own shape instead of assuming a digest.
- Two resources with identical content no longer collide. A blob is addressed
  by its content, so identical specifications share one blob, transfer once and
  are written to both targets.
- A deleted managed target is reinstalled under `replace-if-unmodified`, since
  absence is not a local edit. A target that exists but cannot be verified is
  still reported rather than overwritten.
- Recovering an interrupted directory action no longer fails when the captured
  tree was absent, which used to leave the follower unable to converge or
  recover without creating the directory by hand.
- `canonfig abandon` terminally closes an interrupted run whose revision is no
  longer authorized. It is not a rollback: what the run applied stays applied.
- Installers and `command` verifications run under their own limit, defaulting
  to ten minutes, rather than the ten second transport timeout.
- An `executable-present` verification naming an absolute path is checked by
  inspecting that path.
- A `bun` recipe with a registry tarball is decided at planning and reported as
  Human Action Required rather than failing the run at execution.
- Drift conflicts report the differing filesystem modes, so mode-only drift is
  no longer two identical digests with no explanation.

### Agents

- `agent-propose` invokes the harness during apply, records the proposal and
  stops, which is what the documentation always described.
- A harness that is denied, times out, overruns its output limit or returns
  unusable output is Human Action Required rather than a failed run, so one
  declining task no longer rolls back the rest of the profile.
- `sync --plan` reports a harness refusal against the task it would have
  attempted instead of dropping it silently.

### Enrollment and credentials

- The credential store is checked before an invitation is spent, so a machine
  that cannot keep a credential no longer burns a single-use invitation, and
  reports a human action rather than a transport failure.
- The credential policy recorded at enrollment is what later runs read, so a
  scheduled job no longer depends on an environment variable it does not carry.
- Enrolling a different name over a completed enrollment requires `--replace`.
  Re-enrolling the same name still rotates the credential.
- `canonfig doctor` probes the agent policy and harness the follower actually
  runs under instead of a file enrollment stops using.

### Diagnostics

- Failures name what went wrong instead of printing an internal error type.
  Every tagged error in the tree is classified explicitly, and a test fails when
  a new one is unclassified.
- Stray arguments and unknown options are reported as themselves rather than
  making the command that received them look unknown.
- `canonfig harness --help` prints help.
- A `harness.yaml` naming a missing source reports the `SOURCE_MISSING`
  diagnostic instead of a raw `ENOENT`.
- Text an operator writes around a marker-managed block stays where they put
  it; the block is replaced in place rather than moved to the end of the file.
- A failed `canonfig source serve` exits instead of blocking forever.
- Revoking an unknown follower says the follower is unknown rather than
  claiming the credential is invalid.

### Platforms

- Updating a macOS schedule from inside a scheduled run no longer boots out the
  agent that owns the running process.
- Publication rejects calendars and timezones that macOS or Windows followers
  cannot apply. Such a profile used to leave those followers unable to converge
  at all, and after the scheduler moved out of the resource transaction it left
  them converged with no scheduled synchronization and no signal saying so.

Full changelog: https://github.com/Microck/canonfig/compare/v2.2.0...v3.0.0

## v2.2.0 - 2026-09-02

Canonfig 2.2.0 requires Node.js 24 or newer.

### Features

- Added privacy-safe JSON Lines command lifecycle logging with user-only file permissions, explicit opt-out, normalized command names, and catchable-signal completion records.
- Added first-class strict JSON harness configuration through `canonfig harness init --format json`, using the same schema and compiler as YAML.
- Added secure secret synchronization between authorized enrolled devices over pinned TLS, backed by native credential stores and automatic synchronization after successful apply operations.

### Security and reliability

- Secret values are accepted through standard input only and are never written to manifests, command arguments, normal output, or command logs.
- Revocation, source deletion, collisions, interrupted transfers, aggregate payload limits, and failed credential cleanup are handled fail-closed with retryable durable state.
- Ambiguous YAML and JSON harness configurations are rejected instead of silently selecting one.
- Command logs never record unrecognized tokens and apply protected current-user-only access controls on Windows.

### Documentation

- Updated the README, complete CLI reference, security reference, installation skills, and platform-specific installation instructions.
- Added a reproducible release runbook and validated command examples across repository and website documentation.

Full changelog: https://github.com/Microck/canonfig/compare/v2.1.1...v2.2.0

## v2.1.1 - 2026-09-01

### Bug Fixes

- Synchronization now preserves exact authored modes, symlink targets, empty directories, ordered skill roots, and native schedule definitions across Linux, macOS, and Windows.
- Recovery now rolls back interrupted filesystem and native scheduler changes safely, including resource removals.
- Restrictive directory modes and object-kind changes now converge without leaving partial state.
- Release artifacts are minified without identifier renaming and remain within the original size budget.

**Full Changelog**: https://github.com/Microck/canonfig/compare/v2.1.0...v2.1.1

## v2.1.0 - 2026-08-31

### What's Changed
* fix: disable standalone output on Vercel by @Microck in https://github.com/Microck/canonfig/pull/5
* feat(harness-config): project .canonfig into native agent harness configuration by @Microck in https://github.com/Microck/canonfig/pull/6
* feat(harness-config): add Kimi, Kilo, Hermes, and Qwen adapters by @Microck in https://github.com/Microck/canonfig/pull/7


**Full Changelog**: https://github.com/Microck/canonfig/compare/v2.0.0...v2.1.0

## v2.0.0 - 2026-08-20

Canonfig v2 is a one-way configuration synchronizer that publishes a canonical AI agent setup from one Source Machine and converges Linux, macOS, and Windows Follower Machines.

### Install

```bash
npm install --global @microck/canonfig@2.0.0
```

The npm package is scoped as `@microck/canonfig`; the installed executable remains `canonfig`.

### Highlights

- Source and Follower lifecycle with signed immutable profile revisions
- Cross-platform machine state, credentials, schedules, and package recipes
- Transactional synchronization, drift handling, rollback journals, and recovery
- Bounded agent command authorization and controlled subprocess execution
- Packed CLI validation and Linux, macOS, and Windows acceptance coverage
