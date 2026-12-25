# Local changes stay on top of published content

Status: accepted.

A Follower can change a published skill or the published instructions and keep receiving updates to them. Canonfig stores the change, not a replacement, and merges it with each new published version.

## Storage

`local/changes/skills/<name>/` and `local/changes/instructions/` each hold two trees. `base/` is the published version the change was made against. `edited/` is this machine's version of it. A change to instructions stores `AGENTS.md` in both. The folder is machine-local like the rest of `local/`: it is never published or mirrored.

`base/` can be empty; see Capture.

Loading the folder computes the result from `base`, `edited` and the published version of the moment. Nothing merged is stored, so a result can never be stale, and dropping a change is deleting its folder.

## Merge

Files are compared one by one. A file only one side changed takes that side. A text file both sides changed is merged by lines. These cases have no safe answer: both sides changed the same lines, a file that is not UTF-8 text changed on both sides, one side deleted what the other changed, the Source removed the skill, or the merged `SKILL.md` no longer loads.

One such file makes the whole item a conflict. The machine then keeps all of `edited/`, because a skill half in one version and half in another may not work. The conflict is reported and everything else syncs. A change the Source has since published itself has no effect, and sync removes it: left in place, it would conflict with the Source's next edit to the same lines.

A clean merge by lines can still combine two statements that contradict each other. Each change is therefore listed, with a way to drop it.

## Capture

Sync notices an edit by comparing a projected file with the Applied Resource Record, and only while Shield is on. The new `edited` is the file as found. The new `base` depends on what is known:

- The record matches what the folder projected before this sync, and the item has no open conflict: the published version the mirror held.
- Otherwise, the item already has a change: the base of that change. An older base is safe, because text both sides have merges.
- Otherwise: empty. Every difference from the published version is then a conflict, so the machine keeps its version and no published update is undone silently.

An edit to instructions is moved back to the text it came from. Text added after the published instructions goes to `local/AGENTS.md`, where it cannot conflict. An edit to a skill in `local/skills/` goes into that skill. An edit to text Canonfig generates is not captured.

Edits to several harness copies are merged. Copies whose edits touch the same lines are a conflict between two local versions, so they stay Follower Drift for a person to settle.

The capture is part of the reviewed plan. Its digest covers the captured bytes, and the change is stored before any projected file is written. The planner then treats exactly those bytes as known. If a file no longer holds them, the run stops before it stores anything, and the next one starts from the new text. Edits in a harness this machine excludes, or that is not installed, are left alone.

`canonfig local changes keep <item>` settles a conflict by making the current published version the base.

An installer such as `npx skills add` can replace a projected skill with a link to its copy in `~/.agents/skills`. Sync reads the skill through that one kind of link, removes the link and writes a normal folder again.

## On a Source

An edit belongs to the Canonical Folder itself and becomes an unpublished change there. The folder can have changed since the last sync too, and only digests of that sync are left. So each file takes the side that changed, and a file both sides changed is drift, with neither side written. Instructions are captured only when the folder still renders what the edit was made on. Text added after the instructions goes to the folder's `AGENTS.md`. An edit to a skill or instructions in `local/` goes there.

## A full copy

`local/skills/<name>/` still replaces a published skill and stops its updates. `canonfig local changes detach <item>` turns a change into such a copy, for a skill that has become something else. A full copy wins over a change to the same skill.

## Rejected alternatives

- A copy of the whole skill for every edit: a one-line change would stop all later updates to that skill.
- Storing a patch: it needs the same base to apply again, and a person cannot read or edit the result.
- `git merge-file`: Git is not required on a Follower.
- Conflict markers in projected files: an agent would read them as instructions.
