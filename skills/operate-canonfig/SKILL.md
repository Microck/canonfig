---
name: operate-canonfig
description: Operate an existing Canonfig setup. Edit ~/.canonfig/, plan and apply syncs, exclude harnesses or preserve MCPs, restore Takeover Snapshots, resolve Follower Drift or Human Action Required, recover interrupted runs, or manage Source and Follower machines.
---

# Operate Canonfig

Inspect current state first, plan before mutating, verify after applying, and
preserve local edits, pins, journals, and backups.

For Source publishing, services, invitations, revocation, Follower schedules,
tunnels, unenrollment, or Linux/macOS/Windows credential and scheduler
boundaries, read [references/multi-machine.md](references/multi-machine.md).
For systematic multi-machine debugging and A-vs-B triage (operator error vs
Canonfig product bug), switch to
[debug-canonfig](../debug-canonfig/SKILL.md).

## 1. Inspect

```bash
canonfig status --json
canonfig harnesses --json
canonfig doctor --no-input --timeout-ms 5000 --json
```

Read the role from `data.machineRole.role` in `status --json`: `source`,
`follower`, or `unconfigured` (unenrolled local). A command run on the wrong
role exits 2. `doctor` exits nonzero when any probe fails; read `data.probes`.
`canonfig <group> --help` lists that group's flags on the installed version.

## 2. Edit and sync

Make shared changes in `~/.canonfig/` (on a Follower, shared changes belong on
the Source Machine; put machine-only items in `~/.canonfig/local/`). Always
plan before applying:

```bash
canonfig sync --plan --json
```

A plan exits 0 even when it holds blockers. Read
`data.plan.actions[].detail.kind`: `drift-conflict`, `human-action`, and
`agent-task` actions stop the apply, so resolve them first (section 4). Show
the user every affected harness surface, Takeover Snapshot, MCP list change,
tool install, and blocker. Apply only after approval:

```bash
canonfig sync --apply
canonfig status --json
```

Check `canonfig watch status --json` on a Source or unenrolled machine. When
`data.state` is `running`, every saved change to `~/.canonfig/` applies within
about a second, so describe the change and get approval before you write the
file. `canonfig watch enable|disable` turns automatic apply on or off. A
Follower refuses `watch enable`; `watch disable` still removes a watcher
installed before enrollment.

Tool-login steps: a tool that logs in needs its login synced too, or it is
installed but signed out on every other machine.

1. Store the value on the Source through stdin before planning:
   `printf '%s' "$VALUE" | canonfig secrets set <name>`.
2. Add a `config` resource that writes `{ "fromSecret": "<name>" }` into the
   tool's own config file. When that file's path differs by OS, add one
   resource per OS and list the others in each machine's `excludeResources`.
3. Each Follower needs the secret: enrollment in `canonfig:secrets`, or
   `canonfig secrets set <name>` on that machine. Otherwise its sync stops on
   the missing secret.
4. Confirm with the tool's auth status command on every machine.

Use `--no-input --json` only for noninteractive callers. Keep Takeover
Snapshots enabled unless `--no-backup` is explicitly approved. `Converged`
proves files are verified on disk; `clientLoaded` stays `not-verified`, so
remind the user to approve hooks or project trust in each harness when those
changed.

## 3. Harnesses, local exceptions, and restore

- Exclude or re-include a harness on this machine only:
  `canonfig harnesses exclude <id>` / `canonfig harnesses include <id>`.
- Keep native MCP lists untouched (globally or per harness):
  `canonfig local mcp status`, `canonfig local mcp preserve [--harness <id>]`,
  `canonfig local mcp project [--harness <id>]`. Report preserved MCP maps
  separately from synced config; preservation does not make them match
  `~/.canonfig/`. Audit `canonfig local mcp status` and `canonfig overlay list`
  whenever expected MCPs are missing so forgotten `preserveMcp` locks, stale
  `"enabled": false` overlays, or wrong-OS paths do not mask Source updates.
- Back up `~/.canonfig/local/local.jsonc` before editing it. Keep
  `{ "fromSecret": "..." }` or `{ "fromEnv": "..." }` references intact in
  local MCP overlays and never embed plaintext tokens or API keys.
- Keep specific skills local (requires `local.appendLocal` to include
  `skills`): `canonfig local skills list|add <name>|remove <name>`. Keep
  runtime artifacts (`__pycache__`, `*.pyc`, `.DS_Store`) and unmanaged skill
  folders out of managed skill directories.
- Hand a harness back to its pre-Canonfig state: `canonfig restore [snapshot]`.
  Restore writes the Takeover Snapshot back and excludes those harnesses here.
  It refuses before writing if a surface was edited after Canonfig last applied
  it.

## 4. Exit codes: handle stops without losing work

Branch on the exit code. With `--json`, exit 0 writes the `canonfig.cli/v1`
envelope to stdout; any other exit writes it to stderr with `exitCode`,
`message`, and often `data`. This table is the reference for all three skills.

| Exit | Outcome | What to do |
| ---: | --- | --- |
| 0 | Success | Continue. For `sync --plan`, still read the actions (section 2). |
| 1 | Internal defect | Keep the evidence and report it (section 5). |
| 2 | Usage or configuration | Fix what `message` names: a flag, the machine's role, a config error, or a Source and Follower on different `major.minor` versions. |
| 3 | **Human Action Required** | Show the recorded resource, reason, and exact non-secret step (login, locked credential store, parse error, changed pinned root, `local/` name collision). Re-plan after the user completes it. |
| 4 | **Follower Drift** | Keep the local file and show the conflict. Let the user choose: keep the Source version (move local copy aside, then sync), promote the change on the Source, or keep it machine-local under `~/.canonfig/local/` with another name (when `local.allow` admits that category) and restore the mirror copy. Never force-overwrite drift. |
| 4 | Open run (`run still open`) | An earlier run was interrupted. On a Follower, `canonfig status --json` shows it as `data.activeRecovery`. After approval, resume from the journal with `canonfig recover` (or `canonfig recover --no-input --json`). Only if Canonfig reports it cannot be recovered, get approval to run `canonfig abandon` and then `canonfig sync --apply`. |
| 4 | Run lock held | Wait for the named PID to finish, then retry. Keep lock and state files. |
| 5 | Authentication or revocation | The Follower credential or invitation was refused. Keep the pins. Get a fresh invitation from the Source and re-enroll ([multi-machine](references/multi-machine.md)). |
| 6 | Transport | The Source did not answer. Check the Source service and `canonfig tunnel status`, then retry. |
| 7 | Verification or apply failure | The run failed or was interrupted, or `schedule run` timed out. Run `canonfig status --json`, then treat it as an open run. |

## 5. Report a Canonfig bug

When you hit a reproducible Canonfig defect, search
[github.com/Microck/canonfig/issues](https://github.com/Microck/canonfig/issues)
for duplicates first. Use the private security advisory form for security bugs.

1. Run `canonfig report-issue automatic status --json`.
2. If `data.status` is `ask`, run `canonfig report-issue automatic account --json`
   and ask the user (naming `@<login>`) whether to **Enable automatic
   reporting**, **Review this report only**, or **Don't report**. Apply their
   choice via `canonfig report-issue automatic enable --account <id> --revision <revision> --json`
   or `disable --json`.
3. Pipe JSON (`{"title":"...","body":"..."}` with repro steps and zero secrets,
   credentials, or private paths) into:
   - `canonfig report-issue --stdin --automatic --json` when automatic is
     enabled, or
   - `canonfig report-issue --stdin --json` to preview, then `--stdin --submit --json`
     after explicit approval.
4. Return `data.url`.
