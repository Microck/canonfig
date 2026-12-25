<div align="center">

  <img src="https://raw.githubusercontent.com/Microck/canonfig/main/.github/assets/canonfig-animation.gif" width="320" alt="canonfig chest filled with AI agent logos">

  <h1>canonfig</h1>
  <p>one-way sync for ai agent configuration.</p>

  <p>
    <a href="https://www.npmjs.com/package/@microck/canonfig"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/npm/@microck/canonfig.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark"><img src="https://shieldcn.dev/npm/@microck/canonfig.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="npm version"></picture></a>
    <a href="https://www.npmjs.com/package/@microck/canonfig"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/npm/dt/@microck/canonfig.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark"><img src="https://shieldcn.dev/npm/dt/@microck/canonfig.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="npm total downloads"></picture></a>
    <a href="https://github.com/Microck/canonfig/actions/workflows/acceptance.yml"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/ci/Microck/canonfig.svg?workflow=acceptance.yml&amp;branch=main&amp;variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark"><img src="https://shieldcn.dev/github/ci/Microck/canonfig.svg?workflow=acceptance.yml&amp;branch=main&amp;variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="ci status"></picture></a>
    <a href="LICENSE"><picture><source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/license/Microck/canonfig.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark"><img src="https://shieldcn.dev/github/license/Microck/canonfig.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="license"></picture></a>
  </p>
</div>


---

`canonfig` keeps your global ai agent setup consistent across linux, macos, and
windows. you author it once in `~/.canonfig/` on the Source Machine: shared
instructions, rules, skills, agents, commands, hooks, MCP servers, settings and
tool recipes. canonfig projects that folder into every installed harness's own
global files, publishes it as immutable, signed Profile Revisions, and
Follower Machines mirror and project what they are authorized to receive.
followers never publish changes back.

deterministic actions run first. optional Configuration Agents handle bounded
fallback tasks; an agent's claim never counts as proof of convergence.

[website](https://canonfig.micr.dev) | [documentation](https://canonfig.micr.dev/docs) | [interactive demo](https://canonfig.micr.dev/demo/) | [first sync](https://canonfig.micr.dev/docs/tutorials/first-sync/) | [CLI reference](https://canonfig.micr.dev/docs/reference/cli/)

## why

every agent harness keeps its own instructions, skills and MCP config in its
own format. keeping them in sync across harnesses and machines usually means
copying files by hand. canonfig gives you one folder for all of it, writes each
harness's native files for you, backs up what it replaces, and keeps
machine-local items in `~/.canonfig/local/`. native schedules keep followers up
to date without a resident follower daemon.

## install

requires Node.js 24.15+ or 26+ and npm. install the same release on the source and every follower:

```sh
npm install --global @microck/canonfig@9.4.0
canonfig --version
canonfig doctor --no-input
```

check the `credentials` result before continuing. canonfig stores credentials
in private owner-only files outside `~/.canonfig/` (`$XDG_DATA_HOME/canonfig/credentials`
on linux, `~/Library/Application Support/canonfig/credentials` on macos, and
`%LOCALAPPDATA%\canonfig\credentials` on windows).

## set up with an agent

paste this into Claude Code, Codex, or any agent that runs shell commands:

```text
Set up Canonfig on this computer.
1. Install it: npm install --global @microck/canonfig@latest
2. Install its agent skills: npx skills add https://github.com/Microck/canonfig.git --skill '*' --global --yes
3. Follow the skill named setup-canonfig. If new skills only load after a restart, read ~/.agents/skills/setup-canonfig/SKILL.md.
```

the setup skill inspects first, explains what will change, and waits for your
approval before writing. it defaults to sharing skills, MCP servers, and global
instructions across harnesses on one computer, or routes to Source/Follower
setup for multiple machines. after setup, use the
[operate](skills/operate-canonfig/SKILL.md) skill for edits, syncs, and
recovery, or the [debug](skills/debug-canonfig/SKILL.md) skill to triage
cross-machine issues into local fixes vs Canonfig bugs.

## browser interface

<img src="https://raw.githubusercontent.com/Microck/canonfig/main/.github/assets/readme/walkthrough.gif" width="880" alt="the canonfig browser interface: the Source overview, the machine map, the profile, then a follower's sync page checking for updates">

run the browser interface on this machine:

```sh
canonfig ui
```

it opens this machine's workspace, or setup when the machine is not configured.
the server runs in your terminal on `127.0.0.1` with a free port. use
`canonfig ui --port 5317 --no-open` to choose a port and open the printed
single-use URL yourself. stop it with Ctrl-C.

on a Source, author the profile, choose harnesses and groups, validate and publish
revisions, manage secrets, export the profile, and invite followers. on a Follower,
inspect and apply sync plans, edit local items, manage harness exclusions,
restore backups, refresh secrets, and set the schedule. click any machine on the
machines map to zoom into its harness patchboard and review held local edits in a
docked diff inspector. both roles show real status and settings.
errors keep the CLI's diagnostics. map names and appearance stay in this browser.
the Source card on a Follower shows "Source" and its endpoint because enrollment
does not store the Source machine's name.

update status, checks, and apply are available on the Version page in Settings.
after activation, restart with `canonfig ui`. unenrollment leaves applied files,
the native schedule and tunnel configuration in place, as the CLI does.

the [interactive demo](https://canonfig.micr.dev/demo/) and images below use made-up
machines. its fleet health, revision and progress displays are not remote
telemetry from the live GUI.

<table>
  <tr>
    <td width="50%"><img src="https://raw.githubusercontent.com/Microck/canonfig/main/.github/assets/readme/overview.png" alt="Source overview: unpublished changes and which machines are not up to date, and why"><br><b>overview</b>: what you haven't published yet, and which machines are behind and why</td>
    <td width="50%"><img src="https://raw.githubusercontent.com/Microck/canonfig/main/.github/assets/readme/machines.png" alt="machine map: the Source atlas connected to laptop, studio, gaming-pc and build-box, each with its sync state"><br><b>machines</b>: every follower, its revision and its sync state</td>
  </tr>
  <tr>
    <td width="50%"><img src="https://raw.githubusercontent.com/Microck/canonfig/main/.github/assets/readme/sync.png" alt="follower sync page: the planned changes for each harness on a follower"><br><b>sync</b>: the planned changes on a follower, per harness</td>
    <td width="50%"><img src="https://raw.githubusercontent.com/Microck/canonfig/main/.github/assets/readme/setup.png" alt="setup: what should this machine do, make this the Source or copy the setup from another machine"><br><b>setup</b>: a new machine becomes the Source or copies its setup from one</td>
  </tr>
</table>

## sync machines

start with the [first sync tutorial](https://canonfig.micr.dev/docs/tutorials/first-sync/).
it covers setup, the folder, the source service, the pinned connection, and
follower enrollment.

on the source, setup detects your harnesses and scaffolds `~/.canonfig/`.
the plan lists content available for one-time import. add
`--import <harness|item-id>` or `--import-all` to the planning command to include
that content.

```sh
canonfig setup plan --role source
canonfig setup apply
```

edit the folder, then project it into this machine's harnesses:

```sh
canonfig sync --plan
canonfig sync --apply
```

setup writes a `profile` named after the machine's hostname into
`~/.canonfig/canonfig.jsonc`; rename it there if you want, then publish:

```sh
canonfig source publish --reviewer "$USER"
```

after enrollment, run on the follower:

```sh
canonfig sync --plan
canonfig sync --apply
canonfig status
```

`Converged` means declared resources match, not that an agent client has
loaded them. see [publish from the folder](https://canonfig.micr.dev/docs/how-to/publish-from-the-folder/)
and the [folder reference](https://canonfig.micr.dev/docs/reference/canonfig-folder/).

### harnesses

canonfig projects into codex, claude-code, amp, oh-my-pi, pi, factory-droid,
cursor, devin, opencode, grok-build, antigravity, copilot-cli, kimi, kilo,
hermes, qwen and zcode. a machine projects the harnesses listed in `canonfig.jsonc`
that are installed and not excluded locally:

```sh
canonfig harnesses
canonfig harnesses exclude cursor
```

see [choose harnesses](https://canonfig.micr.dev/docs/how-to/choose-harnesses/)
and the [harness reference](https://canonfig.micr.dev/docs/reference/harnesses/).

[Shield](https://canonfig.micr.dev/docs/how-to/keep-agent-installs-in-the-folder/)
saves what agents and installers add or edit in harness folders to the Canonical Folder
on a Source or the local folder on a Follower. a synced skill deleted there comes back,
so delete it from the Canonical Folder instead. you can review native plugins before they run.
On a Follower, enabling Shield starts a watcher that syncs new native installs
into `~/.canonfig/local/`. If Shield was already on, run `canonfig watch enable` once.
if private Codex skills conflict or cached plugins contain symlinks inside `node_modules/`,
Shield warns you and keeps importing other items.

On Windows, the watcher and Source service run without a console window. After upgrading from an earlier version, rerun `canonfig watch enable` or `canonfig source service install` with your existing settings to update the task.

If Shield blocked tool calls on Windows with `ENAMETOOLONG`, run `canonfig sync --apply` after upgrading and restart the affected agents.

### backups and restore

you can [schedule portable backups](https://canonfig.micr.dev/docs/how-to/back-up-and-restore/)
to a local folder, Git or rclone, choose which harness files to include,
verify each copy and test a restore.

if you excluded Canonical Folder files only because a backup reported a literal credential, remove those exclusions after upgrading to 9.2.0. a policy with credential consent, which is always encrypted, now keeps them.

before its first write to a harness, and before `import --replace` replaces
folder entries, canonfig snapshots what it replaces under
`~/.canonfig/.backups/`. it keeps the first harness snapshot, the first folder
snapshot and the four most recent.

```sh
canonfig restore
```

see [restore from a backup](https://canonfig.micr.dev/docs/how-to/restore-from-a-backup/).

### export and import

canonfig 9 reads and writes version 2 archives only. make a fresh export on
the original machine after upgrading, or follow the
[version 1 recovery steps](https://canonfig.micr.dev/docs/how-to/export-and-import/#recover-from-a-version-1-export)
if you only have the old archive.

export writes the folder (plus `local/`) to one private `.tar.gz` with a
`manifest.json` of every file's size, sha-256 and mode, signed with the source
key when you export on the source. state, backups and credentials never go in.
import verifies any signature and every checksum, then writes the folder in a
journaled run. `--expect-key` requires a signature from the key you specify.

```sh
canonfig export --output ~/canonfig-setup.tar.gz
```

transfer the archive to a destination machine that isn't an enrolled follower.
if it already has folder entries the archive would replace, preview and apply
with `--replace`.

```sh
canonfig import ~/canonfig-setup.tar.gz --dry-run
canonfig import ~/canonfig-setup.tar.gz
```

see [export and import](https://canonfig.micr.dev/docs/how-to/export-and-import/).

### machine-local items

put rules, skills, agents and commands for one machine in `~/.canonfig/local/`,
and MCP servers and settings in `~/.canonfig/local/local.jsonc`. they are never
published and never replaced. see
[add machine-local items](https://canonfig.micr.dev/docs/how-to/add-machine-local-items/).

### schedule updates

```sh
canonfig schedule set daily@09:00
canonfig schedule status
```

schedules follow the user's login session by default. see
[schedules](https://canonfig.micr.dev/docs/how-to/manage-schedules/) and
[unattended operation](https://canonfig.micr.dev/docs/how-to/run-unattended/)
for boot or logged-out operation.

## update upstream skills

register an existing skill's Git source with `canonfig skills track`, then
preview updates before applying them:

```sh
canonfig skills check
canonfig skills update --apply
```

local edits block an update rather than being discarded. see
[tracking, local edits and recovery](docs/skill-updates.md).

## update pinned tools

compare the versions pinned under `tools` with their registries, then raise the
ones you want:

```sh
canonfig tools check
canonfig tools update --name gh --apply
```

only `canonfig.jsonc` changes. publish a revision to send the new versions to
followers. see
[raise pinned versions](https://canonfig.micr.dev/docs/explanation/tools-and-recipes/#raise-pinned-versions).

## updates

`canonfig update` installs stable same-major releases for user-owned global npm
installs, and `canonfig source update --apply` rolls out the Source's release to
enrolled followers on their next sync. read
[updates and fleet rollouts](docs/self-update.md) for details.

## what gets applied

| folder item | default behavior |
| --- | --- |
| instructions, rules, agents, commands | written into each harness's native files and directories |
| skills | replaced only if the installed copy is unmodified |
| MCP servers, hooks, settings | merged as owned keys; harness-owned keys and credentials are preserved |
| tools | run a platform recipe and independently verify it |
| credentials | require a local credential reference; never copy it as profile content |

read the [folder reference](https://canonfig.micr.dev/docs/reference/canonfig-folder/)
for every key and file.

## trust and boundaries

- enrollment pins source TLS and signing identities; changed pins, invalid
  signatures and replayed invitations fail closed
- each follower has an independently revocable identity and group assignment
- profile credentials stay local; named secrets are shared only with followers
  enrolled in `canonfig:secrets`
- Configuration Agents are bounded by allowlists; elevation, login, restart and
  reboot are denied

see [security and credentials](https://canonfig.micr.dev/docs/reference/security/).

## agent skills

the [setup](skills/setup-canonfig/SKILL.md),
[operate](skills/operate-canonfig/SKILL.md), and
[debug](skills/debug-canonfig/SKILL.md) skills let an AI agent set up, operate,
or debug canonfig for you. see [set up with an agent](#set-up-with-an-agent) to
install them.

## development

```sh
npm ci
npm ci --prefix ui
npm run build:cli
npm run docs:validate
npm test
```

the browser frontend lives in [`ui/`](ui/README.md). its development server runs
the simulated demo (`npm --prefix ui ci`, then `npm run ui:dev`). see the
[release runbook](docs/release-runbook.md) for every release gate.

to report a bug or send a pull request, read [CONTRIBUTING.md](CONTRIBUTING.md).
ai-assisted pull requests are welcome, with the disclosure it describes.

## license

[MIT](LICENSE)
