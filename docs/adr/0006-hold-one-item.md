# One item that cannot sync holds up only itself

Status: accepted.

A sync used to stop at the first item it could not write safely. One edited skill then kept every harness from getting updates, and an item Shield could not import aborted the run before it began. A sync now leaves such an item exactly as it is, applies everything that does not depend on it, and lists it for review.

## What is held

- **Follower Drift**: something changed on this machine, and capture (ADR 0005) could not save it.
- **An item Shield can neither import nor write over**, such as an agent whose permissions cannot be converted, a plugin with links in it, or an MCP entry with a credential in it.

A run that holds anything does not converge. It ends as Follower Drift (exit 4) or Human Action Required (exit 3), and its outcome names every held item. The next run looks at them again.

## How much is held

The unit is what a person thinks of as one item. In a folder of skills, agents, rules or commands that is one top-level entry. A native plugin, an authored directory resource and a single file are held whole, because half an update there may not work. A config file is held whole too: its Applied Resource Record has one digest over all its keys, so it cannot say which key changed.

A held entry is put into the desired tree as it is on disk, so there is nothing to write for it and verification accepts it. The run records it as Canonfig last wrote it. Recording it as found would make the next sync treat the edit as its own and write over it.

A resource that depends on a held one waits: an old hook runtime is not removed while a held file still calls it. Two orderings are not such dependencies. An edited file in a Follower's mirror holds up nothing, because projections come from the published revision and never from the mirror's files. A leftover that was edited stays, and new items do not wait for it.

A failed write still stops the run, because the cause may be the machine itself. Import and restore still refuse as a whole: each is one deliberate step.

## Settling one

`canonfig local changes` and the Shield page list held items with the reason. Going back to the synced version moves this machine's version to `.backups/held/` and lets the next sync write its own, as it does for any missing item. For a config file only Canonfig's keys are removed, after a copy of the file is kept. A shared instructions file has no such choice, because its other half belongs to the machine.

## Rejected alternatives

- Overwriting after a backup without asking: an agent would lose work it has just done and not know why.
- Reporting success with a warning: scripts and schedules would take a machine with an old skill for an up-to-date one.
- Remembering held items in a separate list: the applied record already shows the difference on every run, and a list could go stale.
