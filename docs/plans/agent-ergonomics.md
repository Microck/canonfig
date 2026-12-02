# Agent ergonomics plan

Status: implemented for [#522](https://github.com/Microck/canonfig/issues/522).
The sections below preserve the v7.10.2 baseline and the design for the
additive `canonfig.cli/v1` changes.

## Problem

An agent that drives Canonfig learns the system from three prose skills
(`skills/README.md:3-17`) and then rebuilds the state machine itself. The
binary knows the role, the Profile Revision, what blocks Convergence and the
legal next command. The `canonfig.cli/v1` envelope carries `schema`,
`command`, `status`, `exitCode`, `message` and `data`
(`src/cli/render.ts:18-25`). The agent pays for the gap in tokens and guesses:

- Orientation takes three calls, and four on a Source Machine. The agent
  merges them by hand (`skills/operate-canonfig/SKILL.md:20-24`, `:48`).
- The next step lives in the skills and in human output. The operate skill
  tells agents to confirm flags on the installed version with
  `canonfig --help` (`skills/operate-canonfig/SKILL.md:26-28`).
- A failure is a number and a sentence. The envelope names neither the failure
  category nor the error.
- `sync --apply` plans again. The setup skill tells the agent to compare the
  two plans by hand (`skills/setup-canonfig/SKILL.md:154-159`).

## Design: one tower, each layer names the next

| Layer | Question it answers | Surface | Today |
| --- | --- | --- | --- |
| Vocabulary | What do these words mean? | Domain glossary in `AGENTS.md` | Exists. The wire spells some terms several ways. |
| Contract | What can I run, and what comes back? | `canonfig --help --json` | Prints plain text and ignores `--json`. |
| Situation | Where is this machine now? | `canonfig status --json` | Exists. A Source Machine reports little. |
| Plan | What would change? | `canonfig sync --plan --json` | Exists and returns `planDigest`. |
| Run | What changed? | `canonfig sync --apply --json` | Exists. The CLI cannot name the reviewed plan. |
| Receipt | Is it converged, and what proves it? | `status --json`, `completionReceipt` | Exists on a Follower Machine only. |

The Situation, Plan and Run envelopes carry `next`, so the agent reads the
next command from the reply. "Current state" backs the Today column.

## Current state

### Envelope and failures

| Path | Commands | Exit code comes from | Error identity in the envelope |
| --- | --- | --- | --- |
| Main tree, `runCli` | 49 command tags (`src/cli/cli.ts:59-202`) | The `category` of the failure (`src/cli/cli.ts:1359`). `failureTaxonomy` gives each of 149 tagged errors a category (`src/cli/failure-taxonomy.ts:151-871`). A test fails when a tag is missing or repeated (`tests/cli-failure-taxonomy.test.ts:72-87`). | None. `CliCommandFailure` has no field for the tag (`src/cli/source-commands.ts:19-26`), and `commandFailure` drops it (`src/runtime/layers.ts:190-199`). 45 more call sites in that file build the failure from a category and a sentence. |
| `skills` | 5 | Three literal codes, then `commandFailureExitCode`, a regular expression over the code name (`src/skills/cli.ts:123-127`, `src/cli/command-output.ts:52-64`) | `data.code` (`src/skills/cli.ts:128`) |
| `secrets` | 5 | A switch over the secret error's own category (`src/secrets/cli.ts:58-69`) | `data.category` and `data.operation`, in the secret vocabulary (`src/secrets/cli.ts:380-394`) |
| `installer` | 4 | 3 for `HumanActionRequiredError`, else 2 (`src/runtime/installer-cli.ts:105`) | None |
| `self-update` | 7 | 2 for a parse error, else 3 (`src/runtime/self-update/cli.ts:86`) | None |
| `report-issue` | 1 | A literal at each call (`src/cli/report-issue.ts:209-214`) | None |

| Fact | Where |
| --- | --- |
| `renderCliResult` builds every envelope. A success goes to stdout and a failure goes to stderr. | `src/cli/render.ts:159-186`, `src/cli/cli.ts:1386-1387` |
| Seven failure categories map one to one onto exit codes 1 to 7. Human output names the category in its last line. JSON output has the number only. | `src/cli/exit-codes.ts:1-45`, `src/cli/human-summary.ts:640-648`, `:669-671` |
| The GUI error body carries `category`, `exitCode` and `message`. `doctor` probes and `watch` passes carry `category` in `data`. | `src/gui/routing.ts:15-17`, `src/runtime/doctor.ts:73`, `src/gui/contract/synchronization.ts:24-33` |
| The regular expression path covers the `skills` module only. Its error class, `CanonfigError`, has 29 codes at 69 raise sites. `commandFailureExitCode` has two callers. | `src/skills/errors.ts:1-7`, `src/skills/cli.ts:127`, `src/gui/routes/profile.ts:55` |
| No skill code contains `APPLY`, `WRITE` or `ROLLBACK`, so the exit 7 branch never matches. `UNSAFE_PATH`, `PATH_CREATE_FAILED`, `PATH_COMPONENT_NOT_DIRECTORY` and `SKILL_SYMLINK_CYCLE` match no word and exit 1 as internal defects. The CLI reference says that every failure Canonfig can explain uses a code other than 1. | `src/skills/path.ts:15`, `src/skills/filesystem.ts:73`, `:79`, `:98`, `website/content/docs/reference/cli.mdx:46-47` |
| `ExitCode` is a second exit code table. It puts drift at 3 and human action at 4, and nothing imports it. | `src/domain/synchronization.ts:896-905` |

### `status --json` data

`status` builds `data` in `src/runtime/layers.ts:1429-1543`. A bare line
number in this section refers to that file.

| Wanted for orientation | Follower Machine | Source Machine, or a machine with no role |
| --- | --- | --- |
| All keys of `data` | `machineRole`, `sourceIdentity`, `follower`, `fleetUpdate`, `enrollmentLifecycle`, `enrollmentRecovery`, `activeRecovery`, `lifecycle`, `tunnel`, `completionReceipt` (`:1492-1516`). `status` also probes the Source Machine over the network (`:1475-1484`). | `machineRole`, `fleetUpdate`, `lifecycle`, `tunnel` (`:1455-1466`) |
| Role | `machineRole.role` (`:1493-1498`) | `machineRole.role` is `source` or `unconfigured` (`:1436-1446`) |
| Applied Profile Revision | `completionReceipt.revision`, from the last completed run (`:853`) | Absent |
| Authorized Profile Revision | Prose only, inside `lifecycle.converged.detail` (`src/enrollment/follower-client.ts:879-896`) | Absent. `profile list` returns the published revisions (`:475-486`). |
| Convergence | `lifecycle.converged.reached` (`:1508-1512`) | Always `false`, beside four more unreached Follower steps (`:1458-1464`). Human output hides them on a Source Machine (`src/cli/human-summary.ts:196-200`). |
| Outcome of the last run | A name inside prose, `completionReceipt.applied.detail` (`:862-865`) | Absent |
| Human Action Required steps, Follower Drift conflicts | Absent. The run stores its whole outcome (`src/state/state-repository.layer.ts:2403`). The deployment receipt copies the outcome name only, and the reader of a finished run returns the name only (`:2212`, `:2553` in that file). | Absent |
| Interrupted Synchronization Run | `activeRecovery`, with a prose `next` (`:1489-1491`, `src/synchronization/run-status.ts:76-78`) | Absent. The GUI reads it from another endpoint (`src/gui/routes/synchronization.ts:154-157`). |
| Synchronization Schedule | `completionReceipt.scheduled` (`:823-844`) | Does not apply |
| Watch state, harnesses, health probes | Absent. `watch status`, `harnesses` and `doctor` report them (`:1774-1782`, `:1417-1421`, `:1849-1914`). | Same |

### Plans and approvals

| Flow | What pins the plan | CLI | GUI |
| --- | --- | --- | --- |
| `sync` | `planDigest` hashes the plan digest, the backup choice, and the agent policy and harness (`src/synchronization/planner.ts:658-667`). Plan and apply both compute it. Apply fails with `SynchronizationPlanChangedError`, exit 4, when `expectedPlanDigest` differs (`src/synchronization/follower-orchestration.ts:959-962`, `src/projection/sync.ts:561-564`). | Returns `data.planDigest`. Never sets `expectedPlanDigest` (`src/cli/cli.ts:904-929`, `:1181-1188`). | Sends the digest with every apply (`src/gui/routes/synchronization.ts:150`). |
| `setup` | A journal holds the plan and its `planDigest`. `setup approve` records that digest. `setup apply` runs the journal's plan only when an approval matches it (`src/setup/setup.plan.ts:27-47`, `:80-88`, `:281-282`, `src/setup/setup.controller.ts:1293-1300`). | `setup approve` approves the plan that the journal holds at that moment. It cannot name a digest (`src/cli/cli.ts:544-553`, `:1228-1229`). | Sends `planDigest` with approve and apply (`src/gui/contract/enrollment.ts:41-44`). A stale digest exits 4 (`src/setup/setup.controller.ts:92-94`). |

### Next-step hints that exist

| Hint | Shape | Where |
| --- | --- | --- |
| Interrupted Synchronization Run | Prose in `status`, `data.activeRecovery.next`. The GUI prints it. | `src/synchronization/run-status.ts:76-78`, `ui/src/workspace/follower-evidence.tsx:149` |
| Next setup stage | An enum in `setup status`, `data.stage` | `src/setup/setup.plan.ts:289-311`, `src/setup/setup.controller.ts:1414` |
| Human Action Required | `reason`, `instructions` and `resource` in `data.outcome.actions` of a stopped run. `reason` and `instructions` on a planned `human-action`. | `src/domain/synchronization.ts:235`, `:291-295`, `src/runtime/layers.ts:749-755` |
| Steps left in a Target Harness after an apply | `data.clientSteps` | `src/synchronization/client-review.ts:12-19`, `src/synchronization/follower-orchestration.ts:1063-1072` |
| Apply the plan, approve the setup plan, apply the setup plan | Prose that human output alone prints | `src/cli/human-summary.ts:394-396`, `:595-600` |
| Recovery text of an error | `HumanActionRequiredError` joins `action` and `recovery` into `message`. No output reads `SetupError.recovery`. | `src/cli/failure-taxonomy.ts:603-606`, `:566-581`, `src/setup/setup.errors.ts:17-22` |
| GUI Overview of a Follower Machine | The browser derives one of two sentences from `lifecycle`. | `ui/src/workspace/follower.tsx:238-248` |

### Command description, flags and stdin

| Fact | Where |
| --- | --- |
| `helpGroups` holds `title`, `areas`, `usage` lines and `notes` for 23 command groups. | `src/cli/help.ts:28-33`, `:37-432` |
| No command declares its roles, whether it mutates, or the shape of its `data`. `data` is an untyped JSON union. The parser is written by hand for each command. | `src/cli/source-commands.ts:11-17`, `src/cli/cli.ts:839-1070` |
| `npm run docs:validate` runs each fenced `canonfig` example in the docs and skills through the real parsers. The capability matrix is a Markdown table. | `website/scripts/validate-commands.ts:15-21`, `package.json:45`, `docs/plans/canonfig-ui.md:27-41` |
| `canonfig --help --json` and `canonfig <group> --help --json` print plain text. `canonfig --version --json` prints the build identity as bare JSON with no envelope. | `src/cli/help.ts:506-519`, `src/runtime/main.ts:144-148` |
| `secrets`, `skills`, `self-update` and `installer` answer `--help --json` in four ways: five command names in `data`, a message with no usage, the help text in `message`, and plain text. | `src/secrets/cli.ts:409-416`, `src/skills/cli.ts:84-86`, `src/runtime/self-update/cli.ts:56-60`, `src/runtime/installer-cli.ts:18-21` |
| `--json` is global in the main tree. `ui` refuses it. `mcp run` and `mcp proxy` have no JSON output. | `src/cli/cli.ts:1076-1079`, `:852`, `src/runtime/command-routing.ts:47-49` |
| `--no-input` is not global. `sync`, `recover` and `doctor` accept it. `skills` and `self-update` strip it. Every other main-tree command exits 2 with `Unknown option`. `secrets`, `installer`, `report-issue` and `mcp run` also exit 2, each with its own usage message. | `src/cli/cli.ts:910`, `:1007`, `:1031`, `:271`, `src/skills/cli.ts:81`, `src/runtime/self-update/cli.ts:34`, `tests/cli.test.ts:493-498` |
| On `sync`, `--no-input` changes one reason string and silences human output on a successful apply. `recover` ignores it. `doctor` echoes it. | `src/runtime/layers.ts:1266`, `src/agent/agent-resolution.layer.ts:101-103`, `src/cli/cli.ts:1378-1384`, `src/runtime/layers.ts:1372`, `src/runtime/doctor.ts:848` |
| Three commands read stdin. `mcp run` passes its stdin to the MCP server (`src/runtime/mcp-run.ts:156`). No other command reads stdin or tests for a terminal, so none can prompt. | `process.stdin` appears only at `src/runtime/main.ts:170`, `:254` and `src/secrets/cli.ts:421` |
| `follower enroll --stdin` and `secrets set <name>` read a pipe to the end of input with a 10 s limit. On a terminal the first refuses and the second prompts with hidden entry. | `src/runtime/enrollment-input.ts:58-73`, `src/secrets/cli.ts:89`, `:331-345` |
| `report-issue --stdin` exits 2 on a terminal. On a pipe it reads to the end of input with no time limit. | `src/cli/report-issue.ts:33-41`, `:236-241` |
| `watch`, `source serve`, `ui`, `mcp run` and `mcp proxy` run until stopped. `schedule run` waits up to two hours by default. | `src/cli/help.ts:69`, `:395-397`, `src/runtime/main.ts:300-310`, `src/schedule/schedule-manager.types.ts:12-13` |

### Glossary terms on the wire

| Term | Wire spellings | Where |
| --- | --- | --- |
| Human Action Required | `HumanActionRequired` for a run outcome, `human-action-required` for a failure category, `human-action` for a plan action | `src/domain/synchronization.ts:300`, `:177`, `src/cli/exit-codes.ts:16` |
| Follower Drift | `FollowerDrift` for a run outcome, `drift-conflict` for a plan action, `conflict-or-drift` for a failure category. `drifted` is another thing: a stale native service definition for `watch` or the Source service. It also exits 4. | `src/domain/synchronization.ts:301`, `:179`, `src/cli/exit-codes.ts:17`, `src/gui/contract/synchronization.ts:39`, `src/runtime/layers.ts:444`, `:1778` |
| Synchronization Run | `run`. An interrupted or running one is `activeRecovery`. | `src/synchronization/run-status.ts:28-39`, `src/runtime/layers.ts:1503` |
| Source Machine | Its own plans and runs carry `follower: "local"`. | `src/domain/synchronization.ts:914`, `src/projection/plan.ts:1028` |
| Target Harness | `client`, in `clientLoaded` and `clientSteps[].client` | `src/gui/contract/session.ts:30`, `src/synchronization/client-review.ts:12-19` |
| Takeover Snapshot | `snapshot` | `src/synchronization/follower-orchestration.ts:1069`, `src/projection/sync.ts:587` |
| No term | `planDigest` is the review digest in `sync` output and the plan digest in an adoption review file. The two values differ. | `src/projection/sync.ts:561-568`, `:511` |

## Changes

Every change adds fields or flags. The schema stays `canonfig.cli/v1`.

### 1. Failures name their category and their error

| Change | How |
| --- | --- |
| Add `category` to every failure envelope. | `renderCliResult` derives it from `exitCode`, so all six paths get it with no change at their call sites. The GUI error body carries the same field. A `secrets` failure keeps `data.category` in the secret vocabulary. |
| Add `code` when a tagged error caused the failure. | `describeRuntimeError` returns the tag that it looks up (`src/cli/failure-taxonomy.ts:887-907`), and `CliCommandFailure` carries it. A failure built from a category and a sentence gets a `code` when an agent needs to branch on it. |
| Give the 29 skill codes a typed table of categories. | The table replaces `commandFailureExitCode` and the reverse table in `src/gui/routes/profile.ts:54-55`. The code type is the keys of the table, as in `failureTaxonomy`, so a new code needs a category to compile. The skill code also goes to `code`. |
| Pin the list of codes with one snapshot test. | The test reads `classifiedErrorTags` (`src/cli/failure-taxonomy.ts:884-885`). A renamed error then shows in review as a contract change. |
| Delete the unused `ExitCode` table. | Nothing imports it. |

### 2. `next` names the next step

`next` is a list of entries. The docs command check parses fenced examples, so
the shape is a table here.

| Field | In an `agent` entry | In a `human` entry |
| --- | --- | --- |
| `actor` | `"agent"` | `"human"` |
| `command` | The full command line to run next, such as the plan step of `sync` | Absent |
| `instructions` | Absent | The recorded step for the person |
| `why` | One sentence on what state calls for it | Same |
| `mutates` | `true` or `false` | Absent |

- `status`, `sync`, `recover`, `abandon` and `setup` envelopes carry `next` on
  success and on failure. An empty `next` says nothing about Convergence.
- One pure function builds the list from the command name, `data` and the
  failure. It selects by command name as `renderHumanSummary` does
  (`src/cli/human-summary.ts:628-638`) and reads the hints that exist. A
  `human` entry carries the recorded `instructions` in place of `command`.
- Human output prints `next` in place of its three fixed hints. The GUI status
  route calls the same function (`src/gui/routes/session.ts:34-40`). The demo
  fills the same shape in the same pull request (`AGENTS.md:13`,
  `ui/src/workspace/machines.tsx:74-108`).
- The entry has no `needsApproval`. Whether to ask a person is judgment, which
  change 4 leaves in the skills. `mutates` is the fact that a skill needs.

### 3. `status --json` is the whole situation

Add four fields to `data`. `harnesses` and `doctor` stay as detail views.

| Field | Roles | What it holds |
| --- | --- | --- |
| `activeRecovery` | Every role | A Source Machine and a machine with no role report the open run of their own projection. The GUI then reads one source. |
| `lastRun` | Every role | `run`, `revision` and the stored `outcome` object, which lists each Human Action Required step and each Follower Drift conflict. It needs one new repository reader. |
| `lifecycle.converged.revision` | Follower Machine | The authorized Profile Revision. `completionReceipt.revision` holds the applied one. |
| `watch.state` | Source Machine, or a machine with no role | A running watcher applies a saved change after 0.5 s (`src/runtime/watch.ts:40-45`), so the agent must know before it edits the Canonical Folder. |
| No change to `lifecycle` | Source Machine | It keeps its five Follower steps under `v1`. There the agent reads `lastRun.outcome`. |

### 4. The contract ships in the binary

`canonfig --help --json` returns the envelope. Its `data` holds `helpGroups`,
the exit codes with their category names, and the global options. The four
separate dispatchers return the same `data` for their group. `help.ts` builds
the envelope, because it must not load Effect (`src/cli/help.ts:4-6`). Skills
then drop their flag lists and their exit code table
(`skills/operate-canonfig/SKILL.md:98-103`) and keep judgment. The capability
matrix records `--help --json` as CLI-only, like `report-issue`
(`docs/plans/canonfig-ui.md:35`).

### 5. A plan is a value

The mechanism exists and the GUI uses it. The CLI needs one flag.

- `sync --apply --expect-plan <digest>` sets `expectedPlanDigest`
  (`src/cli/follower-commands.ts:34-35`). A changed plan exits 4.
- `setup approve` and `setup apply` take the same flag for their `planDigest`
  inputs (`src/cli/setup-commands.ts:29-32`, `:41`).
- The name follows `import --expect-key` (`src/cli/cli.ts:972`). `--plan` is a
  switch that excludes `--apply` (`src/cli/cli.ts:913-915`).
- The scheduled job and `watch` keep planning at run time. `sync` gets no plan
  journal, because the digest check needs no stored state.

### 6. The wire speaks the glossary

- Each field that this plan adds uses a glossary term.
- The spellings in "Glossary terms on the wire" stay. The GUI contract decodes
  them (`src/gui/contract/session.ts:24-68`), so renames wait for a
  `canonfig.cli/v2`.
- No test bans the glossary "Avoid" words. `snapshot` is one for Machine
  Profile (`AGENTS.md:52`) and the wire name of a Takeover Snapshot.

### 7. A noninteractive call behaves the same on every command

Accept `--no-input` on every command, as `--json` is accepted. The flag
changes nothing outside `sync`, because no other command prompts. Give
`report-issue --stdin` the 10 s input limit of the other two stdin readers.

## Order

5, 1, 4, 7, 3, 2. Change 6 applies as each change adds fields. Change 5 is one
flag on three commands, and the logic exists. Changes 1, 4 and 7 are small and
independent. Change 3 needs the new repository reader. Change 2 builds on
changes 1, 3 and 5, and it removes the most calls and the most skill text.
Each change adds `CHANGELOG.md` entries and a capability matrix row
(`AGENTS.md:9`, `:32`).

## Not doing

- An MCP server that wraps Canonfig. The envelope is the one machine interface.
- Natural-language commands. Deterministic code stays the authority.
- `canonfig describe` with roles, a mutation flag and a JSON Schema for each
  command. No code declares those facts today.
- `canonfig explain <blocker-id>`. `lastRun.outcome` and `sync --plan` return
  the evidence for each resource.
- Failure envelopes on stdout. The CLI reference documents stderr
  (`website/content/docs/reference/cli.mdx:1314`).
