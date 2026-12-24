---
name: operate-canonfig
description: Operate an existing Canonfig setup. Edit ~/.canonfig/, plan and apply syncs, exclude harnesses or preserve MCPs, restore Takeover Snapshots, resolve Follower Drift or Human Action Required, or manage Source and Follower machines.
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
`canonfig --help --json` lists the installed command groups, global options and exit categories. Give it a group name to narrow the response.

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
tool install, and blocker. Apply only after approval, using the reviewed `data.planDigest`:

```bash
canonfig sync --apply --expect-plan <digest>
canonfig status --json
```

Check `data.watch.state` in `canonfig status --json` on a Source or unenrolled machine. When
it is `running`, every saved change to `~/.canonfig/` applies within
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
   resource per OS and list the others in each machine's `exclusions.resources`.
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
  `~/.canonfig/`. Audit `canonfig local mcp status` and `~/.canonfig/local/local.jsonc`
  whenever expected MCPs are missing so forgotten `exclusions.mcp` locks, stale
  `"enabled": false` overrides, or wrong-OS paths do not mask Source updates.
- Back up `~/.canonfig/local/local.jsonc` before editing it. Keep
  `{ "fromSecret": "..." }` or `{ "fromEnv": "..." }` references intact in
  local MCP overrides and never embed plaintext tokens or API keys.
- Keep specific skills local (requires `local.appendLocal` to include
  `skills`): `canonfig local skills list|add <name>|remove <name>`. Keep
  runtime artifacts (`__pycache__`, `*.pyc`, `.DS_Store`) and unmanaged skill
  folders out of managed skill directories.
- With Shield on, a Follower keeps edits to published skills and to the global
  instructions, and merges later updates into them. Edit the file where the
  harness reads it, then sync. `canonfig local changes` lists the edits.
  - Leave it as a change (the default) while it is still the same skill. Updates
    keep arriving.
  - Run `canonfig local changes detach skills/<name>` only when the skill has
    become something else on this machine. It then gets no more updates.
  - On `LOCAL_CHANGE_CONFLICT`, compare both versions. If this machine's version
    already covers the update, or you have edited it so that it does, run
    `canonfig local changes keep <item>`. Ask the user before you `drop` a change
    they made.
- Hand a harness back to its pre-Canonfig state: `canonfig restore [snapshot]`.
  Restore writes the Takeover Snapshot back and excludes those harnesses here.
  It refuses before writing if a surface was edited after Canonfig last applied
  it.

## 4. Handle stops without losing work

Read `category`, `code` when present, and `next` in JSON failures on stderr.
Every failure has at least one `next` step. Work through them yourself: do what
`why` says, run each `agent` command with `"mutates": false`, then run the
failed command again. Stop and ask the user when a step has `"actor": "human"`,
when it writes, or when the same failure comes back after you followed its steps.
`doctor` changes no configuration, but it starts each configured MCP server to
test it and updates this machine's health report.
Read `next` on success too. An empty array says nothing about convergence.
Show recorded human instructions to the user. Get approval for commands that
write, and keep the digest from the plan the user approved.

- Preserve local edits on Follower Drift. Show the conflict and let the user
  choose whether to publish the edit on the Source, move it to allowed local
  configuration, or move it aside and apply the Source version. Never force-overwrite drift.
- If a previous apply stopped partway or was killed, re-run `canonfig sync --plan`
  and `canonfig sync --apply` to finish converging, or restore pre-Canonfig files from
  the Takeover Snapshot with `canonfig restore [snapshot]`.
- Keep the existing identity pins after an authentication refusal. Obtain a
  fresh invitation before re-enrolling. For transport failures, check the
  Source service and any managed tunnel.
- Preserve evidence of internal defects and follow section 5.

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
