# One item that cannot sync holds up only itself

Status: accepted.

A sync used to stop at the first item it could not write safely. One edited skill then kept every harness from getting updates, and an item Shield could not import aborted the run before it began. A sync now leaves such an item exactly as it is, applies everything that does not depend on it, and lists it for review.

## What is held

- **Follower Drift**: something changed on this machine, and capture (ADR 0005) could not save it.
- **An item Shield can neither import nor write over**, such as an agent whose permissions cannot be converted, a plugin with links in it, or an MCP entry with a credential in it.

A run that holds anything does not converge. It ends as Follower Drift (exit 4) or Human Action Required (exit 3), and its outcome names every held item. The next run looks at them again.

## How much is held

The unit is what a person thinks of as one item. In a folder of skills, agents, rules or commands that is one top-level entry. A native plugin, an authored directory resource and a single file are held whole, because half an update there may not work. A config file is held whole too: its Applied Resource Record has one digest over all its keys, so it cannot say which key changed.

A held entry is left out of what the run wants, finds and verifies, so nothing can touch it. Afterwards the run records it as Canonfig last wrote it. Recording it as found would make the next sync treat the edit as its own and write over it.

A resource that depends on a held one waits. A plugin is not switched on while its files are held, because the files on disk are not the ones that were reviewed. An old hook runtime is not removed while a harness file is held, because that file may still call it. Only the held file is listed: nobody can settle the runtime itself, and the next sync after the file is settled removes it. In the same way, new hooks wait for an edited hook script, which harnesses run from the mirror itself. Two orderings are not such dependencies. Any other edited file in a Follower's mirror holds up nothing, because projections come from the published revision. A rule that a harness links to is read where it is, so that harness sees the edit until it is settled. A leftover that was edited stays, and new items do not wait for it.

On a Follower, an MCP server's required tools hold up only the config files that register that server. Other settings in the same file wait with it. A harness that skips the server or keeps its own MCP map can still receive its settings.

A plugin that Shield cannot import is held, with one exception: a copy in a marketplace cache that sync never writes to, which stays switched off in its harness after the sync. It is in nobody's way and runs no code, so sync only warns about it.

A failed write still stops the run, because the cause may be the machine itself. Import and restore still refuse as a whole: each is one deliberate step.

## Settling one

`canonfig local changes` and the Shield page list held items with the reason. Going back to the synced version moves this machine's version to `.backups/held/` and lets the next sync write its own, as it does for any missing item. A config file also holds the harness's own settings, and harnesses save it while they run, so it is copied but not touched. This machine's values are recorded as known, and the next sync replaces them like its own. If they change again first, they are held again. A shared instructions file has no such choice, because its other half belongs to the machine.

## Rejected alternatives

- Overwriting after a backup without asking: an agent would lose work it has just done and not know why.
- Reporting success with a warning: scripts and schedules would take a machine with an old skill for an up-to-date one.
- Remembering held items in a separate list: the applied record already shows the difference on every run, and a list could go stale.
