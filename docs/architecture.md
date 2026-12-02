# Canonfig architecture

Canonfig is a one-way configuration synchronizer for AI-assisted development machines. A Source Machine publishes its Machine Profile as immutable Profile Revisions. Each Follower Machine plans, applies, and verifies a Profile Revision while preserving declared local configuration and any modified skill that Canonfig previously installed.

The Configuration Agent is part of the product contract, but it is not the source of truth. Deterministic code owns discovery evidence, policy, execution, verification, and history. The agent resolves work only when Canonfig cannot select one safe action from declared facts.

> [!IMPORTANT]
> This document defines the accepted architecture.

## How to read this system

Read the system as six layers. Each layer answers one question and names the next.

1. Vocabulary. The [domain glossary](../AGENTS.md#domain-glossary) defines the terms. This document uses them as defined there.
2. Contract. [CLI contract](#cli-contract) defines what every command returns: one `canonfig.cli/v1` envelope and one of eight exit codes. `canonfig --help` lists every command.
3. Situation. `canonfig status --json` reports the machine's role. On a Follower Machine it also reports enrollment, any open Synchronization Run and the completion receipt. `canonfig harnesses --json` and `canonfig doctor --json` add Target Harness detection and readiness probes.
4. Plan. `canonfig sync --plan --json` returns the planned actions and changes no managed target. See [Synchronization flow](#synchronization-flow).
5. Run. `canonfig sync --apply --json` records the plan, applies it and returns one outcome. See [Failure and recovery](#failure-and-recovery).
6. Receipt. `completionReceipt` in `canonfig status --json` holds the evidence for Convergence. See [Scheduling](#scheduling).

The table takes each glossary term to the module that owns it, the command that reads or changes it, what that command reports, and the record that outlives the process. The tables it names are in `~/.canonfig/state.sqlite`. [Deep modules](#deep-modules) describes the modules.

| Glossary term | Owning module | Command | Outcome or exit code | Durable record |
|---|---|---|---|---|
| Source Machine, Follower Machine | Enrollment, StateRepository | `canonfig source init` or `canonfig follower enroll` sets the role. `canonfig status --json` reads it. | `data.machineRole.role`. Exit 2 when a command belongs to the other role. | `enrollment_source`, `follower_sync_configuration` |
| Machine Profile, Canonical Folder | ProfileCatalog. The loader is `src/projection/folder.ts`. | `canonfig setup plan`, `approve` and `apply` scaffold the folder. A person or the GUI edits it. | Exit 2 when the folder does not load. | `~/.canonfig/canonfig.jsonc` and the item files beside it |
| Profile Change Proposal, Installation Recipe | ProfileCatalog `scan` | `canonfig source scan`. `--write` adds the accepted `tools` entries. | The proposal in `data.tools`, with `data.evidence`. | `tools.<id>` in `canonfig.jsonc` |
| Profile Revision, Profile Resource | ProfileCatalog `publish` | `canonfig source publish --reviewer <name>`. `canonfig profile list` and `canonfig profile show <revision-id>` read it. | The revision in `data`. Exit 2 when a resource fails validation. | `profile_revisions`, `revision_approvals`, `resource_blob_manifests`, `resource_blob_chunks` |
| Follower Identity, Follower Group | Enrollment | `canonfig source invite`, `canonfig follower enroll`, `canonfig source revoke <follower-id>`, `canonfig follower unenroll`. `--group` on `source invite` sets the groups. | Exit 5 when an invitation or credential is rejected. | `enrollment_invitations`, `followers`, `follower_credentials` |
| Observed State, Apply Policy | Synchronization, MachineState | `canonfig sync --plan` | The planned actions in `data.plan.actions`. Exit 0. | None. A plan persists no revision, journal or resource record. |
| Synchronization Run | Synchronization, StateRepository | `canonfig sync --apply`, `canonfig restore` and `canonfig import` start one. `canonfig recover` resumes one. `canonfig abandon` closes one without rollback. | `data.outcome.outcome`: `Converged` exits 0, `HumanActionRequired` 3, `FollowerDrift` 4, `Failed` and `Interrupted` 7. | `synchronization_runs`, `run_actions`, `action_journal` |
| Follower Drift | Synchronization | `canonfig sync --plan` lists it. `canonfig sync --apply` stops on it. | Plan actions of kind `drift-conflict`. Then outcome `FollowerDrift`, exit 4, with `data.outcome.conflicts`. | `drift_records` |
| Human Action Required | Synchronization | `canonfig sync --plan` lists it. `canonfig sync --apply` reports it. | Plan actions of kind `human-action`. Then outcome `HumanActionRequired`, exit 3, with `reason` and `instructions` in `data.outcome.actions`. | `outcome_json` in `synchronization_runs` |
| Applied Resource Record | StateRepository | `canonfig sync --apply` writes it after verification. | No output of its own. The drift rule reads it on the next plan. | `applied_resources` |
| Convergence | Synchronization, StateRepository | `canonfig status --json` on a Follower Machine | `data.lifecycle.converged` and `data.completionReceipt` | `deployment_receipts` |
| Target Harness, Projection, Takeover Snapshot | Projection in `src/projection/`. See [global-folder.md](global-folder.md). | `canonfig harnesses`, `canonfig harnesses include` and `exclude`, `canonfig sync`, `canonfig restore [<snapshot>]` | Detected, listed and excluded harnesses, pinned roots and snapshots. Exit 3 when a pinned root changed. | `harness_takeovers`, `~/.canonfig/.backups/` |
| Local folder, Local Overlay, Key Claim, Append-local | Projection | `canonfig overlay list`, `set` and `remove`. `canonfig sync --plan --review-local` writes a private review of a first Append-local adoption. | Exit 3 when a local item has a published item's name and no Local Overlay names it. | `~/.canonfig/local/` and `local/local.jsonc`. `local.appendLocal` in `canonfig.jsonc`. |
| Configuration Agent, Agent Task | AgentResolution | `canonfig agent policy` and `canonfig agent harness` on a Follower Machine. `canonfig sync --plan --json` lists the tasks. | `data.plan.agentTasks` and `data.agentResolutions`. A task that Canonfig does not apply ends the run with exit 3. | Policy and harness bounds in `follower_sync_configuration` |
| Synchronization Schedule | MachineState, `src/schedule/` | `canonfig schedule set`, `status`, `run` and `remove` | `schedule run` exits with the scheduled run's outcome. | The native scheduler job, `scheduled_invocations` |
| Fleet Update | Enrollment and the self-updater. See [ADR 0005 on Fleet Updates](adr/0005-source-driven-fleet-updates.md). | `canonfig source update --canary <follower-id>`, `canonfig source update status`, `canonfig source update stop`. Each Follower Machine checks at the start of `canonfig sync --apply`. | The rollout state in `data`. | `~/.canonfig/state.sqlite.fleet-update.json` on the Source Machine |

## Product invariants

1. A Canonfig installation has one Source Machine. Followers never publish upstream state.
2. Every sync targets one immutable, authenticated Profile Revision.
3. Canonfig always produces and records a plan before it changes a follower.
4. Transfer behavior and apply behavior are separate. Transfers are content-addressed and incremental; each Profile Resource declares its own Apply Policy.
5. A modified follower skill is Follower Drift. Canonfig preserves it and reports the conflict instead of overwriting it.
6. Profile credential resources verify local references. A separate shared-secret
   flow transfers explicitly shared values only to authorized Followers.
7. Deterministic Installation Recipes run before any Agent Task is considered.
8. An Agent Task has explicit allowed paths, commands, network origins, time limits, and completion checks.
9. Scheduled sync uses the same command path as an interactive sync. There is no second reconciliation implementation.
10. Linux, macOS, and Windows adapters must pass the same conformance suite.

## System shape

```text
                         Source Machine

         ~/.canonfig/ (Canonical Folder)
                 |
                 v
       +--------------------+
       |   ProfileCatalog   |----> Profile Change Proposal
       +--------------------+                |
                 |                           v
                 +----------------> immutable Profile Revision
                                             |
                                  HTTPS + follower credential
                                             |
                                             v
                         Follower Machine

       +-------------+     +-----------------------+
       | CLI/Schedule|---->|    Synchronization    |
       +-------------+     +-----------------------+
                                   | plan/run/recover/status
                 +-----------------+-----------------+
                 |                 |                 |
                 v                 v                 v
       +----------------+  +---------------+  +----------------+
       | MachineState   |  | StateRepository|  | AgentResolution|
       +----------------+  +---------------+  +----------------+
                 |                 |                 |
                 v                 v                 v
       filesystem/tools       local SQLite      configured AI CLI
       platform adapters      and run journal   + controlled executor
```

The CLI and native schedulers decode input, call domain services, render the typed outcome and set the process exit code. The live GUI calls the same services through authenticated browser routes. Most commands and routes enter through three command services, `SourceCommands`, `FollowerCommands` and `SetupCommands`, declared in `src/cli/` and implemented in `src/runtime/layers.ts` and `src/setup/setup.layer.ts`. `secrets`, `skills`, `installer`, `self-update`, `mcp` and `report-issue` have their own dispatchers in `src/runtime/main.ts`. See the [CLI/GUI capability matrix](plans/canonfig-ui.md#screen-and-action-inventory).

## Deep modules

### ProfileCatalog

`ProfileCatalog` owns source discovery, profile validation, proposals, publication, revision history, content addressing, and source signatures.

Its public interface is intentionally small:

```ts
interface ProfileCatalog {
  readonly scan: (input: FolderScanInput) => Effect.Effect<FolderScanResult, ProfileCatalogScanError>
  readonly publish: (input: PublishFolderInput) => Effect.Effect<ProfileRevision, ProfileCatalogPublishError>
  readonly getRevision: (id: ProfileRevisionId) => Effect.Effect<ProfileRevision, ProfileCatalogRevisionError>
}
```

`scan` never edits a published revision. It produces a Profile Change Proposal, the `FolderScanResult`, with evidence for each discovery. Publication parses the authoring files, checks every resource, resolves content digests, signs the canonical Profile Revision payload, and then makes the revision visible.

### Synchronization

`Synchronization` is the main follower interface. It hides transport, state observation, planning, ordering, application, agent escalation, verification, and recovery.

```ts
// Planning is a pure function in src/synchronization/planner.ts.
declare const planSynchronization: (input: SynchronizationPlannerInput) => Effect.Effect<PlannedSynchronization, SynchronizationPlanningError>

// The service applies a recorded plan and recovers an interrupted one.
interface Synchronization {
  readonly run: (input: SynchronizationRunInput) => Effect.Effect<SynchronizationOutcome, StateRepositoryError | SynchronizationExecutionInputError>
  readonly recover: (input: SynchronizationRecoveryInput) => Effect.Effect<SynchronizationOutcome, StateRepositoryError | SynchronizationRecoveryError>
}
```

The CLI and the GUI call `FollowerCommands.synchronize`, which plans and then runs, and `FollowerCommands.recover`, which resumes the recorded plan. `FollowerCommands.abandon` closes the recorded run, and `FollowerCommands.status` reads the recorded state. These callers do not fetch a profile, open SQLite, inspect the machine, or invoke the agent. Those are implementation details behind the module. [How the modules connect](#how-the-modules-connect) names the functions in between.

### Enrollment

`Enrollment` owns Source Machine identity, one-time enrollment invitations, Follower Identity issuance, group membership, credential rotation, and revocation.

A private invitation envelope contains an HTTPS endpoint, a pinned Source certificate fingerprint and a short-lived single-use token. After enrollment, each follower uses its own revocable credential. A source-signed revision remains independently verifiable after download.

Transport uses pinned HTTPS over either a loopback SSH tunnel or a direct
Tailscale/Headscale connection. Opt-in tailnet listeners use LocalAPI discovery,
bind only an address assigned to this node, and advertise MagicDNS. Each client
connection freezes a DNS result after verifying that all answers are tailnet
addresses. Source identity is the exact pinned certificate, not its DNS name;
certificate validity and revision signatures remain independently checked.
Canonfig never changes Serve, Funnel, network policy or login state. See
[ADR 0004 on tailnet transport](adr/0004-tailnet-transport.md).

The follower cache keeps one unfinished blob transfer. It records complete
HTTPS ranges against the authenticated Source, signed revision, blob digest,
and length. A later fetch checks the saved prefix before requesting the
remaining bytes. The verified cache receives the blob only after its full
length and digest match the signed revision.

### MachineState

`MachineState` is an internal seam with three real platform adapters: Linux, macOS, and Windows. It owns filesystem operations, executable discovery, process execution, credential storage, package-manager probes, user directories, and native scheduler integration.

Platform adapters return domain values. They do not expose raw command output or OS-specific paths to Synchronization.

### AgentResolution

`AgentResolution` accepts an Agent Task and returns a typed proposal or completion record. Codex, Claude Code and custom command adapters sit behind this seam.

The agent cannot directly change the published profile. Discovery or repair suggestions become Profile Change Proposals on the Source Machine. Follower-side Agent Tasks may change only resources and commands authorized by the active plan.

### StateRepository

`StateRepository` owns local SQLite state and transactions. It stores:

- source and follower identities
- published revision metadata and content references
- follower enrollment and group membership
- harness takeovers with their pinned roots and local projection revisions
- synchronization runs and their plans
- per-action progress and verification evidence
- Applied Resource Records
- Follower Drift and Human Action Required outcomes
- schedule configuration

The live adapter uses the matching Effect v4 SQLite package. Tests use a temporary real SQLite database, not a mocked repository.

A run is `Preparing`, `Applying`, `Interrupted`, `Finalizing`, `Abandoning`,
or `Complete`. Repository transactions own transitions. Projection records
the preparing run before reserving a surface or capturing its first snapshot.
Only a reserved surface can await capture; applying requires a durable backup
choice. Verified writes establish `Owned` surfaces. Incomplete inverses leave
`Uncertain` ownership and a recoverable run rather than a fresh takeover.

An execution outcome does not close its run. Finalization first finishes
restore exclusions and ownership release, then deletes run artifacts and
records completion and the deployment receipt. Recovery resumes that work
without replaying completed actions. Explicit abandonment records its intent
before cleanup, so an interrupted cleanup cannot resume execution by mistake.
Action replay and repository writes share `transitionAction`: unstarted tail
actions stay `Pending`, semantic blockers stay `Blocked`, and `RolledBack`
is distinct from execution failure. Verification method strings describe proof,
not lifecycle.
Normal execution and recovery also share `reduceActionResult`: each failed,
human-blocked, or drift-blocked result requires its matching payload and
stops aggregation. No stopped result can turn into convergence through an
omitted optional field.

State format 7 creates the current schema directly. Any earlier migration
history is refused before schema or data writes. Move `~/.canonfig/state.sqlite`
aside and set the machine up again. There is no in-place state upgrade or
conversion of older on-disk journal shapes.

### How the modules connect

Each stage hands one value to the next.

| Stage | Entry point | Takes | Gives |
|---|---|---|---|
| Author | `loadAuthoredFolder` and `loadCanonicalFolder` in `src/projection/folder.ts` | `~/.canonfig/` | The decoded folder |
| Publish | `ProfileCatalog.publish` | The folder and a reviewer name | A signed Profile Revision and its blobs in StateRepository |
| Serve | The Source server that Enrollment runs for `canonfig source serve` | A follower credential | The revision metadata and blob ranges that the follower's groups authorize |
| Fetch | `fetchRevision` in `src/enrollment/follower-client.ts` | The Source endpoint, the pinned certificate and the credential | Verified metadata and cached blobs |
| Plan | `planBuilt` in `src/projection/plan.ts`, which observes each target and calls `planSynchronization` | Desired resources, Observed State and Applied Resource Records | A `PlannedSynchronization`: actions, Agent Tasks and a digest |
| Run | `Synchronization.run`, or `Synchronization.recover` after an interruption | The plan, its revision and the content | One `SynchronizationOutcome`, the action journal and new Applied Resource Records |
| Report | `FollowerCommands` in `src/runtime/layers.ts`, then `runCli` in `src/cli/cli.ts` | The outcome | The `canonfig.cli/v1` envelope and the exit code |

`canonfig sync` enters through `FollowerCommands.synchronize`. On an enrolled Follower Machine it runs `synchronizeFollower` in `src/synchronization/follower-orchestration.ts`: Fetch, Plan, Run. On the Source Machine or an unenrolled machine it runs `synchronizeLocal` in `src/projection/sync.ts`: Plan and Run from the local Canonical Folder, with no Fetch.

## Profile contract

The Source Machine authors its Machine Profile as the Canonical Folder:

```text
~/.canonfig/
  canonfig.jsonc      profile, harnesses, surfaces, mcp, hooks, settings, tools, credentials, resources, groups, scheduleDefault, local
  AGENTS.md
  rules/<id>.md
  skills/<name>/SKILL.md
  agents/<id>.md
  commands/<id>.md
  hooks/<script>
  files/...           content of authored resources
  local/              machine-local, never published
```

The folder is the authoring format; the signed Profile Revision is the wire format. `canonfig source publish` compiles the folder into one Profile Resource per item, encodes the canonical Profile Revision, and signs it. Comments and authoring layout never affect the revision digest. The reviewer and signed revision digest commit in the same SQLite transaction as the immutable revision. Followers mirror each authorized item into their own `~/.canonfig/` and project the mirror plus `local/` into their Target Harnesses. Resource ids, the follower mirror, projection, takeover snapshots and restore are described in [global-folder.md](global-folder.md).

`scheduleDefault` is an optional suggested schedule. A Machine Profile does not apply a schedule: the native synchronization job belongs to the Follower Machine, which accepts the profile's suggestion with `canonfig schedule set --default` or chooses its own calendar with `canonfig schedule set`. Sync never installs, re-enables, or recreates a job; when no decision exists it only reports that a schedule is available. Repairing that job happens after a converged run rather than as part of one, so a follower whose native scheduler does not work still converges. `tools.<id>` entries in `canonfig.jsonc` declare executables, installation recipes, login requirements, bounded agent installation and verification.

### Profile Resource kinds

| Kind | Desired outcome | Apply Policy |
|---|---|---|
| `skill` | Canonical skill tree | `replace-if-unmodified` |
| `tool` | Installed executable and configuration | `ensure` |
| `credential` | A usable local credential reference | `require-local` |

Instructions, rules, agents, commands and hook scripts travel as `file` resources and `canonfig.jsonc` entries as JSON `config` resources. These are wire encodings of folder items: they are never authored, and a follower refuses any resource that is not a Canonical Folder item. Projection plans internal `file`, `directory` and `config` resources at the targets each harness adapter computes. The only `file`, `directory` and `config` resources a person authors are the `resources.<id>` entries of `canonfig.jsonc`, with their content under `files/`. Their targets stay outside every Target Harness.

A Machine Profile's `scheduleDefault` accepts only daily and weekly calendars
in the follower's own timezone, because those are the only shapes every
follower backend renders. A follower sets a backend-specific calendar or a
named timezone locally instead.

A `tool` declares `agentInstall` paths and origins to permit a bounded
Configuration Agent to install it. Those bounds are authored, never inferred
from the target, and a tool with no usable recipe and no `agentInstall` is
Human Action Required rather than an Agent Task, because a task with no
writable path and no origin cannot install anything.

Each Applied Resource Record has one explicit ownership mode: `WholeFile`,
`Symlink`, `SourceSection`, `DirectoryEntries`, `ConfigKeys`, or `QualifiedTool`.
The mode requires its own evidence: regular-file permissions, a link target,
directory entries, config keys and format, or qualified installer provenance.
Execution and recovery use the same verified-state constructor. A config
handover records only the keys still owned after the write, with their digest;
releasing every key remains an explicit empty key set. Retirement interprets
every mode, while qualified tools release provenance without uninstalling
software. Incomplete or contradictory persisted ownership is a recovery error,
not permission to skip retirement or assume file modes.

Apply Policies mean:

- `replace`: atomically replace the target after recording rollback material.
- `merge`: update declared keys through a format-specific codec. A key Canonfig owned that the profile no longer declares is removed; keys the harness owns are preserved.
- `replace-if-unmodified`: replace only when current content equals the Applied Resource Record or already equals desired content. An absent target is reinstalled, because absence is not a local edit; a target that exists but cannot be verified is left alone and reported. On a directory the whole tree is listed, so an entry Canonfig never wrote is a local edit.
- `append-local`: share the target with the machine. Canonfig owns a marked Source section of a text file, or only its own entries of a directory, and keeps everything else the machine put there. The Source Machine declares it in `local.appendLocal` or on an authored `file` or `directory` resource. See [ADR 0003, section 11](adr/0003-global-canonfig-folder.md#11-machine-owned-content-append-local-local-overlays-authored-resources).
- `ensure`: reach and verify a declared capability without removing unrelated software.
- `require-local`: verify a local credential and return Human Action Required when it is absent.

Exact numeric modes are part of file convergence even when content is
unchanged. Follower observation uses no-follow final-component semantics and
records the actual object kind. A symlink, directory, reparse point, or
special object at a regular-file target is drift; Canonfig never reads through
it to decide content or permission convergence. The same no-follow contract
applies during post-apply verification.

Resource dependencies form a directed acyclic graph. Canonfig observes independent resources with bounded concurrency and applies actions in dependency order. Mutating actions for one target are serialized.

Publication rejects distinct resource IDs that claim the same normalized filesystem
target or unsafe parent/child targets. Skill file paths participate
in that check, as do normalized aliases such as `./` and Windows separators.
Validation uses the follower platform's path and case rules and rejects names
that are reserved or ambiguous on that platform.

## Tool discovery and installation

Discovery (`canonfig source scan`) reads the folder's instructions, skills, hook scripts, and MCP commands, plus any extra files `setup plan --file` names. It runs no processes. Markdown prose alone is not executable evidence. Canonfig records the file, line, command shape, and resolved executable or package when available. Discovery proposes only `tools` entries; `source scan --write` adds the accepted ones to `canonfig.jsonc`, keeping its comments. Every other item is authored as a folder file or `canonfig.jsonc` entry.

Each `tools.<id>` entry in `canonfig.jsonc` contains:

```jsonc
"ripgrep": {
  "executable": "rg",
  "recipes": [
    { "platform": "linux", "method": "apt", "package": "ripgrep", "version": "declared-version", "upstream": "https://github.com/BurntSushi/ripgrep" },
    { "platform": "macos", "method": "brew", "package": "ripgrep", "version": "declared-version" },
    { "platform": "windows", "method": "winget", "package": "BurntSushi.ripgrep.MSVC", "version": "declared-version" }
  ],
  "verify": { "method": "command", "command": ["rg", "--version"], "expectContains": "declared-version" },
  "login": { "required": false }
}
```

An Installation Recipe must be platform-specific and version-aware. Canonfig never assumes that a package has the same name or installation method across operating systems.

Recipe versions are validated at authoring, planning, and execution boundaries
with the grammar of the selected method. Every automatic package-manager
recipe requires a deterministic version. npm-family recipes (npm, pnpm, and
bun) require an exact registry package name and exact three-part semver,
including only valid prerelease and build metadata; tags, ranges, aliases,
URLs, Git/GitHub references, local/workspace/link forms, encoded separators,
and option-like values are rejected. Homebrew, winget, uv, cargo, and apt use
their corresponding safe version grammars. An immutable reviewed artifact may
carry its exact version in its canonical source metadata when the package
manager supports that artifact form. A method that cannot represent a
requested version fails closed before its installer is spawned. Publication
refuses an automatic recipe without an exact version, so an unversioned recipe
never reaches a follower.

Recipe methods are closed to the supported set: npm, pnpm, bun, brew, homebrew,
winget, uv, cargo, apt, binary, and source. Unknown methods are rejected during
authoring, planning, persisted-plan decoding, and execution; Canonfig does not
coerce unrecognized aliases.

Binary recipes declare one native executable, an explicit platform and x64/arm64
architecture, exact version, canonical credential-free HTTPS URL, and full
sha256/sha512 SRI digest. Downloads allow at most five HTTPS redirects, 128 MiB,
and a 30-second total deadline. Installation verifies integrity and native format
before an anchored, no-replace write into an existing real `~/.local/bin` directory.
It never creates that directory by relocating home. Different existing bytes
require explicit operator removal. Installed bytes identify the pin only when
their integrity, native format, architecture, and executable permissions match.
Archives, scripts, universal Mach-O files, and build steps are not supported.

Reviewed package recipes retain optional `source` and `integrity` metadata from
discovery through the signed profile, transport, plan, and execution boundary.
An HTTPS npm-family tarball source must be the canonical registry tarball for
the declared package and exact version, and package-manager installs without an
artifact source are pinned to `https://registry.npmjs.org`. Credentials,
redirected or non-HTTPS sources, mutable Git forms, and package/source
mismatches are rejected before an installer is looked up. Automatic
npm-family artifact installation requires a reviewed `sha256` or `sha512`
SRI `integrity` value. The bounded transport streams exact bytes without
following redirects, verifies the digest before atomically caching them under a
digest-coupled cache entry, and invokes the package manager only with that
verified local tarball path. A remote source without supported integrity is
Human Action Required rather than an automatic install.
The source spelling is exact and case-sensitive: mixed-case schemes or hosts,
default ports, dot segments, encoded path aliases, credentials, queries, and
fragments are rejected rather than normalized. Before spawn, Canonfig parses
the verified gzip/tar archive within entry, manifest, and decompression bounds.
Only a single `package/package.json` with no peer or package-manager
indirection, and with dependencies physically embedded and covered by the
same top-level digest, is accepted. npm and pnpm then receive explicit offline
installation flags; bun artifacts remain Human Action Required because its
local tarball command has no guaranteed offline mode.

Every recipe also carries a reviewed `buildPolicy`. The default is
`{ "mode": "scripts-disabled" }`; npm installs use
`--ignore-scripts` and `uv tool install` uses `--no-build`. A package that
requires lifecycle hooks or an sdist must publish
`{ "mode": "required", "reviewedBy", "reviewedAt", "executables", "paths",
"origins", "capabilities", "steps" }`. Those bounds are part of the signed
recipe/action contract and are validated at publication. The current process
executor cannot confine lifecycle descendants, so required-build recipes stop
with Human Action Required rather than silently enabling scripts. Git, local,
and other source dependency specifications are likewise denied unless a
separately bounded execution plan is reviewed and published. Reviewed source
recipes remain safe immutable profile references, but the current executor
never fetches or builds them and always routes them to Human Action Required.
Cargo recipes are always Human Action Required under the default
`scripts-disabled` policy because Cargo can execute `build.rs` and procedural
macros without a disable-scripts mode. A future bounded builder policy must be
introduced separately before Cargo can be automated.

Registry-backed agent installs are pinned to reviewed HTTPS origins shared by
the task and follower harness. npm-family invocations replace explicit registry
options with the canonical npm origin, while deterministic uv invocations use
the reviewed full simple-index policy described below. These paths reject
conflicting extra indexes or find-links, requirement/constraint/override files,
insecure or trusted hosts, proxy or certificate overrides, config-setting
options, separator forms, and inherited package manager configuration or
credential environment. The controlled executor
repeats the origin and environment boundary immediately before spawn.

Deterministic uv recipes carry an optional reviewed `indexPolicy` with a full
credential-free HTTPS simple-index URL plus reviewer and review timestamp. A
missing policy uses the fixed `https://pypi.org/simple` index. The complete
private path is retained when explicitly reviewed; origins are never substituted
for a reviewed simple-index path. Index URLs reject credentials, fragments,
non-HTTPS schemes, and non-simple paths before executable lookup. The uv action
always supplies `--no-config`, the approved full `--default-index`, an exact
version, `--no-python-downloads` (with `UV_PYTHON_DOWNLOADS=never` in the child
environment, so uv never fetches an interpreter), and `--no-build` under the
default build policy.

Recipes also name the platforms a tool is for. A follower plans nothing for an
absent tool whose recipes all target other platforms, so a macOS-and-Linux tool
does not stop a Windows follower with an action no one can take. A tool with no
recipes, or with `agentInstall` bounds, still asks for a person or an agent, and
a present tool is verified on every platform.

A bare verifier executable resolves first in the directories where the tool's
recipes install executables on that platform (for example the uv tool bin
directory, the npm global prefix, `~/.cargo/bin`, or the WinGet links
directory), then `~/.local/bin`, then `PATH`, which in a scheduled run is the
job's bounded `PATH`. A missing executable fails verification and lists every
directory searched. A failed installer's error carries the last 20 lines
(at most 1536 characters) of its output, redacted.

For npm/pnpm recipes bound to Node and an explicit package-manager entrypoint,
bare Node-script verifiers use that same approved Node executable. Canonfig
reads only a bounded file header after resolving executable symlinks. Standard
Windows Node shim launch lines become direct Node-plus-script arguments; shell
text is never executed and conflicting or unsupported entrypoints fail closed.
Native binaries and explicit absolute verification commands retain their own
executable. The native process environment, including scheduler `PATH`, is
unchanged.

When no recipe is unambiguous, Canonfig creates an Agent Task containing the upstream URL and discovery evidence. The Configuration Agent may propose a recipe. The controlled executor applies it only under the configured agent policy, and verification must pass before the tool converges.

## Agent execution policy

Each follower selects one policy:

| Policy | Scheduled behavior | Interactive behavior |
|---|---|---|
| `deterministic-only` | Stop with Human Action Required | Show the unresolved task |
| `agent-propose` | Record a proposal and stop | Ask the user before execution |
| `agent-apply` | Execute only pre-authorized capabilities | Execute within the declared policy |

`deterministic-only` is the default: enrollment stores it. Change it on the Follower Machine with `canonfig agent policy <policy>`, and set the harness and its bounds with `canonfig agent harness`. Scheduled runs never wait for input. Under every policy, a task that Canonfig does not apply ends the run `HumanActionRequired` with exit code 3. `canonfig sync --plan --json` lists the tasks in `data.plan.agentTasks` and each proposal or refusal in `data.agentResolutions`. `canonfig source scan --json` lists discovery tasks in `data.agentTasks`.

An Agent Task is one `AgentTask` value, defined in `src/domain/synchronization.ts`. The harness receives it on standard input inside a `canonfig.agent-task/v1` document and prints one JSON proposal. [ADR 0002](adr/0002-agent-harness-model-and-custom.md) fixes that harness contract. A Configuration Agent can check itself against this list:

| Part | Field | Declares |
|---|---|---|
| Inputs | `summary`, `desiredOutcome` | The desired resource state |
| Inputs | `observedEvidence` | Observed evidence: the observed state of the target, or the scan evidence for a discovery task |
| Allowed actions | `allowedPaths` | Allowed filesystem roots |
| Allowed actions | `allowedExecutables`, `executableAuthorizations` | Canonical executable identities classified as direct leaf operations or bounded script-file interpreters |
| Allowed actions | `allowedOrigins` | Allowed network origins |
| Allowed actions | `forbidden` | Whether elevation, login, restart, or reboot is forbidden |
| Allowed actions | `timeLimitSeconds`, `outputLimitBytes` | Wall-clock and output limits |
| Proof of completion | `verification` | The verification contract: a command, and optional text its output must contain |
| Proof of completion | `responseContract` in the document | The expected structured completion result: JSON `{ summary, actions }`, where every action is a `process` with `executable`, `arguments`, `paths`, `origins` and `capabilities`. `selfReportIsProof` is `false`. |

Canonfig checks every proposed action against both the task and the follower harness bounds before it runs. Under `agent-apply` it then runs `verification.command` itself. The task is complete only when that command exits 0, its output contains the expected text when one is set, and the resource's own verification passes.

The task and follower harness policies must both authorize the same executable
execution model. Executables classified as launchers (tools that run a nested
command selected by an argument or embedded in program text, such as `xargs`,
`find -exec`, `awk`, `perl`, `make`, `npx`, elevation wrappers, and package or
task runners) cannot be authorized by any configuration because their
descendant command is not derivable from argv. They stop with Human Action
Required before spawn. Inline interpreter programs and unclassified executables
fail the same way. An allowlisted utility never implicitly authorizes
descendants. The same rules apply to proposal actions and independent
verification commands.

The executor captures stdout, stderr, exit status, changed paths, and verification evidence. It redacts known credentials before persistence. An agent statement is never proof of completion by itself.

Controlled subprocesses move through `Starting`, `Running`, `Stopping`,
`Closing`, and `Settled` under one transition owner. The first stop cause wins:
a later timeout or cancellation cannot replace an output-limit or input-write
failure that already started termination. Settlement waits for native close
and owned process-tree termination, then removes the timer and abort listeners.
Cancellation is checked after asynchronous input authorization and again after
the listeners are attached.

## Skill drift rule

For each managed skill file, the Applied Resource Record stores the digest Canonfig last wrote.

```text
observed == desired       -> no change
observed == last applied  -> safe to update or remove
otherwise                 -> Follower Drift; preserve follower content
```

Canonfig does not merge modified canonical skills. The user can move the changes into `~/.canonfig/local/skills/` under a different name, or discard them so the next sync replaces the skill. This keeps the automatic rule deterministic.

`canonfig sync --plan` shows each conflict as a `drift-conflict` action. `canonfig sync --apply` then ends `FollowerDrift` with exit code 4, returns the conflicts in `data.outcome.conflicts` and records them in the `drift_records` table.

Upstream skill replacement has a separate version 2 `.pending` journal beside
`skills-sources.json`. It records staging ownership before any stage tree is
created, then each skill's rename intent, installed state, and rollback result.
The transaction moves through `Preparing`, `Swapping`, `PublishingConfig`,
`ConfigCommitted`, `RollingBack`, and `Finished`. Configuration publication
requires every selected swap to be installed. A committed configuration never
enters rollback. A blocked rollback records the affected skill and keeps its
backup and journal; newer local edits are not removed.

Recovery stays manual when interruption leaves a rename or configuration
publication ambiguous. Invalid journals fail the same decoder as any other
malformed record.
Preserve the journal and backups, compare trees and configuration against their
recorded digests, and finish or restore the interrupted update before removing
the journal and any stale lock.

The Local folder (`~/.canonfig/local/`) holds machine-owned rules, skills, agents and commands as files, and MCP servers and settings in `local/local.jsonc`. Projection adds them within the categories the Source's `local.allow` names. They are never published and never replaced; a local item named like a published one is Human Action Required unless a Local Overlay names it. `canonfig overlay set <category>/<name>` records a Local Overlay, and `canonfig overlay set settings/<harness>#<key>` records a Key Claim. Both live in the `overlays` list of `local/local.jsonc`.

## Synchronization flow

```text
1. Authenticate follower and fetch revision metadata.
2. Verify the source signature and content digests.
3. Download only missing content-addressed blobs.
4. Load Applied Resource Records and the Local folder.
5. Observe every target resource.
6. Build a complete Synchronization Plan and persist it before apply mode can
   mutate the follower.
7. Return the plan when running in plan-only mode. Planning may refresh the
   verified transport cache, but does not persist revisions, journals, or
   resource records and never resolves an `agent-apply` action.
8. Apply deterministic actions in dependency order.
9. Escalate eligible unresolved actions through AgentResolution only after
   the apply run and its pending action journal have been durably recorded.
10. Verify every required resource.
11. Commit Applied Resource Records and the run outcome.
```

Signed revision metadata contains file paths, modes, symlink targets, blob
digests, and exact byte lengths, but never embeds file content. At publication,
every folder file item, named by its `source` path relative to the Canonical
Folder, becomes an immutable per-file blob. A `source` file is hashed by
streaming it from disk, then
streamed again into the Source state database as fixed 1 MiB chunks
(`resource_blob_chunks`, committed with a `resource_blob_manifests` row in one
transaction); a file that changed between the two reads fails publication.
Memory use does not grow with file size. Followers request each authorized
blob through its selected revision in verified bounded byte ranges, which the
Source writes from the stored chunks without joining them. A response
with a missing, conflicting, truncated, or aborted range is discarded before
the cache entry is atomically trusted; denial is returned before any blob length
header is written.

A run outcome is one of `Converged`, `HumanActionRequired`, `FollowerDrift`, `Failed`, or `Interrupted`. In that order, the command that ran it exits 0, 3, 4, 7 and 7; see [CLI contract](#cli-contract). A run is one transaction for filesystem and configuration changes: if a deterministic action fails, Canonfig rolls back every file, directory, and config mutation of that run in reverse order, including resources independent of the failed one, restores their prior ownership records, and reports `resource <id> could not be applied to <target>: <cause>`. Tool installs are outside that transaction and are not rolled back. A resource that needs a person does not stop the run or roll back the others: the run keeps applying resources that do not depend on it, holds those that list it as a prerequisite, ends `HumanActionRequired` with every such resource listed, and records the resources it verified. Follower Drift and failure still stop the run. External operations that cannot guarantee rollback remain visible and recoverable. Canonfig never reports convergence because some actions succeeded.

## Failure and recovery

Before each mutation, Canonfig writes an action journal entry and any rollback material needed for owned files. File writes use a sibling temporary file, durability sync where supported, and atomic rename. Before the first write to a harness surface, local projection also writes a Takeover Snapshot under `~/.canonfig/.backups/`; see [file-rollback.md](file-rollback.md).

If a later deterministic action fails, the executor rolls back earlier file,
directory, and config mutations from the same run in reverse order. It restores the prior
Applied Resource Record, or removes a newly created record, only after the
filesystem rollback succeeds.

When a removed resource is journaled, its prior ownership metadata remains in the
durable journal even after the live Applied Resource Record is deleted. Recovery
uses that metadata to reconstruct the removal context and never re-persists a
resource that was successfully removed.

Package installation, login, and arbitrary agent commands cannot promise full rollback. Canonfig records their evidence and reruns their idempotent verification during recovery. `canonfig recover` resumes the recorded plan when its Profile Revision is still available. Otherwise it explains why a new plan is required. An `Interrupted` run remains recoverable and blocks a new synchronization run for that follower until recovery completes or `canonfig abandon` records an explicit terminal abandonment outcome. While the run is open, `canonfig sync --apply` exits 4 and names both commands. Terminal historical runs remain available to status and diagnostic queries.

Profile Revisions and content blobs are immutable. Canonfig does not perform automatic source garbage collection. A later explicit source maintenance command can remove unreachable revisions after policy is defined.

## Scheduling

Followers use native schedulers:

- Linux: systemd user timer
- macOS: launchd user agent
- Windows: Task Scheduler

There is no built-in schedule. A follower accepts an optional profile default with `canonfig schedule set --default` or explicitly selects its own calendar; sync never installs one and never recreates or re-enables a job disabled outside Canonfig. Native jobs invoke `canonfig sync --apply --no-input --scheduled`; the application does not keep a follower daemon running. A schedule is verified only when its effective native state is current and a scheduled invocation has completed.

`canonfig status --json` renders a completion receipt from durable revision,
deployment, action-journal, scheduler, and build evidence. Publication, apply,
explicit loading by a Target Harness, scheduling, and independent verification
remain separate states: `published`, `applied`, `clientLoaded`, `scheduled` and
`independentlyVerified` in `data.completionReceipt`. A successful generic
command check never implies that a Target Harness loaded the resource.

## Effect program design

Canonfig uses matching, exactly pinned Effect v4 packages. Until Effect v4 is stable, all Effect packages must use the same prerelease line. Do not combine the v3 `latest` tag with v4 `rc` packages.

- Boundary data uses `Schema.Struct`, branded scalar schemas, and `Schema.TaggedUnion`.
- Expected failures use `Schema.TaggedErrorClass` and caller-actionable public unions.
- Public methods use `Effect.fn` and one span per operation.
- Configuration uses `Config`; credentials stay `Redacted` until an adapter consumes them.
- Retries use bounded `Schedule` values only for proven idempotent operations.
- Long-lived source serving uses scoped resources and fibers.
- Tests use matching `@effect/vitest`, `it.effect`, temporary SQLite, real temporary filesystems, loopback HTTPS, and test layers. Module mocking and method spying are forbidden.

The live SQLite implementation uses `@effect/sql-sqlite-node`, rather than depending directly on the experimental `node:sqlite` interface. It and `@effect/platform-node-shared` are installed through the npm aliases `@canonfig/effect-sql-sqlite-node` and `@canonfig/effect-platform-node-shared`, pinned to the exact `effect` version.

## Setup controller

`canonfig setup` is a typed, journaled controller rather than an agent adapter.
It establishes `source` or `follower` before role-specific inspection, then
performs a bounded preflight and inventory of OS identity, account, loopback
transport, Node runtime, native installers, and declared discovery files.
Source preflight requires usable signing and TLS key storage before Source
initialization. Each Source state directory has its own credential namespace.
If the state directory predates namespaced credentials, move it aside,
initialize a new Source, and enroll its Followers with new invitations.

The plan digest covers intent, exclusions, inventory, and exact per-resource
steps. Approval is valid only for that digest. Apply uses structured executable
and argv fields, verifies installed tools, records qualified provenance, and
persists item evidence. The dependency graph isolates optional integrations;
restart resumes at the next required stage without repeating unchanged
discovery or approval.

## CLI contract

```text
canonfig setup plan --role source --intent "prepare source"
canonfig setup approve --approver operator
canonfig setup apply
canonfig setup status

canonfig source init
canonfig source scan --write
canonfig source publish --reviewer operator
canonfig source serve
canonfig source service install
canonfig source invite --endpoint https://127.0.0.1:17342 --output ./canonfig-invite
canonfig source revoke follower-one

cat ./canonfig-invite | canonfig follower enroll --stdin --name laptop
canonfig follower unenroll
canonfig tunnel start
canonfig tunnel stop --forget
canonfig harnesses
canonfig harnesses exclude cursor
canonfig sync --plan
canonfig sync --apply --no-backup
canonfig restore
canonfig recover --no-input
canonfig abandon
canonfig status --json
canonfig doctor --no-input
canonfig schedule set daily@00:00
canonfig schedule set --default
canonfig schedule remove
```

Commands print a concise human-readable summary by default (the message, one line per action or probe, and `exit N: <category>` on failure) and the stable `canonfig.cli/v1` JSON envelope with `--json`. Expected outcomes have distinct exit codes so schedulers and agents can distinguish drift, human action, operational failure, and invalid input. The complete command surface is `canonfig --help`. Proposed additions that let an agent read state, errors and the next step from the envelope itself are in the [agent ergonomics plan](plans/agent-ergonomics.md).

With `--json`, a command prints one envelope: `schema` (`canonfig.cli/v1`), `command` (a dotted name such as `sync.apply`), `status` (`success` or `error`), `exitCode`, `message`, and `data` when there is a payload. A success goes to standard output. A failure goes to standard error, and its `data` carries the evidence, such as the plan and `outcome` of a stopped run.

The exit code is the failure category. `src/cli/exit-codes.ts` defines the eight codes, `src/cli/failure-taxonomy.ts` assigns each error type to a category, and `canonfig --help` prints the list.

| Code | Category | Canonfig returns it when | An agent should |
|---|---|---|---|
| 0 | success | The command completed. A Synchronization Run ended `Converged`. `canonfig sync --plan` also exits 0 when its plan holds `drift-conflict`, `human-action` or `agent-task` actions. | Continue. Read `data`. Check `data.plan.actions` before applying a plan. |
| 1 | `internal` | Canonfig hit a defect: an error it does not classify, a malformed plan, or a stored record it cannot decode. | Stop and relay `message`. Do not retry. For an uncaught failure, `CANONFIG_DEBUG=1` adds `data.diagnostic`. |
| 2 | `usage-or-configuration` | The input is wrong: an unknown option, a Canonical Folder that does not load, a profile that fails validation, a name that does not exist, or a command that belongs to the other role. | Fix the command or the file that `message` names, then run it again. The same input fails the same way. |
| 3 | `human-action-required` | Only a person can continue: a run ended `HumanActionRequired`, the credential store is unavailable, a local item collides with a published one, or a pinned harness root changed. | Stop. Relay `message` and every `instructions` in `data.outcome.actions` to the user. Run again after they act. |
| 4 | `conflict-or-drift` | State moved under the command: a run ended `FollowerDrift`, another run is open or holds the run lock, or a reviewed plan or digest is stale. | Plan again. Show Follower Drift to the user and never overwrite it. For an open run, run `canonfig recover` or `canonfig abandon`. For a held lock, wait and retry. |
| 5 | `authentication-or-revocation` | An identity check failed: an expired, reused or unknown invitation, an invalid or revoked follower credential, or a certificate pin or signature that does not match. | Stop and relay. A retry cannot succeed until a person issues a new invitation or corrects the pin. |
| 6 | `transport` | The Source Machine could not be reached or answered badly: the tunnel is down, a response was interrupted or malformed, or an artifact did not match its digest. | Retry a bounded number of times. Check `canonfig tunnel status` and `canonfig doctor` between tries. |
| 7 | `verification-or-apply-failure` | A write, an install or a verification failed, or a run ended `Failed` or `Interrupted`. | Read `data.outcome`. Run `canonfig recover` when the outcome is `Interrupted` or `rollbackIncomplete` is true. Otherwise fix the cause that `message` or `data.outcome.reason` names, then plan again. |

Some commands report a state through these codes, or use other codes:

- `canonfig doctor` exits with the category of its failed probes and still returns the full report in `data`.
- `canonfig watch status` and `canonfig source service status` exit 3 when the service is installed but not working, and 4 when its installed definition differs from the one Canonfig renders now. The report is in `data`.
- `canonfig mcp run <name>` hands standard input and output to an MCP server. It exits 20 for a missing secret, 21 when the credential store is unavailable, 22 when the server cannot start, and otherwise with the server's own status.
- A resident process such as `canonfig ui`, `canonfig source serve` or `canonfig watch` exits 75 when an update replaced its release, so its supervisor restarts it.

## Repository layout

```text
src/
  domain/                 schemas and pure decisions
  profile/                ProfileCatalog service, layer, errors, and folder compilation
  projection/             Canonical Folder loading, harness adapters, projection, import, and takeover snapshots
  synchronization/        Synchronization service, planner, executor, and recovery
  enrollment/             Enrollment service, HTTPS transport, and identities
  machine/                MachineState seam and Linux/macOS/Windows adapters
  agent/                  AgentResolution service, harness adapters, and executor policy
  state/                  StateRepository service, SQLite layer, and migrations
  schedule/               native scheduler adapters
  setup/                  typed setup controller, plan journal, and recipe executor
  cli/                    command parsing and output rendering
  gui/                    browser GUI server, routes, and shared contracts
  secrets/                shared-secret store, transfer client, and CLI
  skills/                 upstream skill tracking and updates
  source-service/         native Source service
  logging/                command log
  runtime/                production layer graph and entrypoint
tests/
  contract/               platform and resource conformance suites
  integration/            SQLite, filesystem, HTTPS, and recovery tests
ui/                       browser GUI frontend, shared by the installed GUI and the demo
website/                  Fumadocs application
skills/                   Canonfig agent skills
tools/oxlint/anti-slop/   vendored lint rules
```

Service tags, implementing layers, public errors, and domain types remain separate within each module. Pure helpers stay near their owning module. The repository does not add generic `utils.ts`, pass-through repositories, or one-file-per-function wrappers.

## Deliberate exclusions

Canonfig does not provide:

- bidirectional synchronization
- copying of Source identity credentials or undeclared local secrets
- silent conflict resolution for modified skills
- arbitrary whole-home-directory backup
- a hosted fleet control plane
- unattended GUI automation without a documented adapter
- guaranteed rollback for external installers
- automatic profile publication from follower observations
- automatic deletion of historical revisions or blobs

These exclusions keep authority, recovery, and user-visible outcomes explicit.
