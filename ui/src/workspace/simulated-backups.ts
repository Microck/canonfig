// The demo's Backups page: made-up policies, run history and copies in the shapes /api/backup returns, so the same
// Backups page renders live and demo data. Changes stay in memory, like the rest of the demo.
import { useState } from "react";
import { Schema } from "effect";
import { minimatch } from "minimatch";
import { GuiBackupStatus } from "../../../src/gui/contract/backup";
import { BackupSnapshot, retainedSnapshots, sessionStores, validInspectionPaths, type BackupCategory, type LocalBackupPolicy } from "../../../src/backup/backup.types";
import type { BackupSlice } from "./workspace-types";
import { GuiRequestError } from "../gui-client";

const READY = { loading: false, error: null };
const DAY = 86_400_000;
type Snapshot = typeof BackupSnapshot.Type;
type Status = typeof GuiBackupStatus.Type;

const base = { folder: true, include: [], exclude: [], sourceIdentity: false, sharedSecrets: false, includeCredentials: false, maximumBytes: 50 * 1024 ** 3, maximumFiles: 1_000_000 };
const POLICIES = {
  nightly: { ...base, destination: { kind: "local", path: "/mnt/backup/canonfig" }, harnesses: { mode: "managed", targets: ["codex", "claude-code", "opencode"] }, compression: "balanced",
    passwordReference: "nightly", retention: { last: 5, daily: 7, weekly: 4 }, schedule: { kind: "daily", localTime: "03:00" }, drillSchedule: { kind: "weekly", weekdays: ["Sun"], localTime: "04:00" } },
  github: { ...base, destination: { kind: "git", remote: "git@github.com:maria/canonfig-backup.git" }, harnesses: { mode: "none", targets: [] }, compression: "fast",
    retention: { last: 10, daily: 0, weekly: 0 }, schedule: { kind: "daily", localTime: "09:00" } },
  "drive-full": { ...base, destination: { kind: "rclone", remote: "gdrive:Backups/canonfig" }, harnesses: { mode: "full", targets: ["codex", "claude-code"] }, compression: "max",
    passwordReference: "drive-full", sourceIdentity: true, sharedSecrets: true, retention: { last: 3, daily: 0, weekly: 8 }, schedule: { kind: "weekly", weekdays: ["Sun"], localTime: "02:00" } },
} as const;

// Node's path.matchesGlob uses minimatch with these options for POSIX paths.
const matches = minimatch.defaults({ windowsPathsNoEscape: true, nonegate: true, nocomment: true, optimizationLevel: 2 });

type DemoCategory = BackupCategory | "credentials";
type DemoEntry = { readonly file: string; readonly category?: DemoCategory };

function demoHarnessFiles(id: LocalBackupPolicy["harnesses"]["targets"][number], policy: LocalBackupPolicy): DemoEntry[] {
  const root = `.${id}`;
  const sessionEntry = sessionStores[id][0];
  const sessionBase = id === "amp" || id === "opencode" || id === "kilo" ? `.local/share/${id}` : root;
  const sessionFile = sessionEntry === undefined ? undefined
    : /\.(?:db|jsonl|sqlite)$/u.test(sessionEntry) ? `${sessionBase}/${sessionEntry}` : `${sessionBase}/${sessionEntry}/recent.jsonl`;
  if (policy.harnesses.mode === "managed") return [{ file: `${root}/AGENTS.md` }];
  if (policy.harnesses.mode === "full") {
    return [
      { file: `${root}/AGENTS.md` },
      ...(sessionFile ? [{ file: sessionFile }] : []),
      ...(policy.includeCredentials ? [{ file: `${root}/auth.json` }] : []),
    ];
  }
  const byCategory: Record<BackupCategory, string[]> = {
    configuration: [`${root}/AGENTS.md`],
    skills: [`${root}/skills/review/SKILL.md`],
    agents: [`${root}/agents/reviewer.md`],
    mcp: [`${root}/mcp.json`],
    plugins: [`${root}/plugins/guard/index.js`],
    sessions: sessionFile ? [sessionFile] : [],
    memory: [`${root}/memories/notes.md`],
    history: [`${root}/history.jsonl`],
    caches: [id === "amp" || id === "opencode" || id === "kilo" ? `.cache/${id}/index.json` : `${root}/cache/index.json`],
  };
  const files: DemoEntry[] = (policy.harnesses.categories ?? []).flatMap((category) =>
    byCategory[category].map((file) => ({ file, category })));
  if (policy.includeCredentials) files.push({ file: `${root}/auth.json`, category: "credentials" });
  return files;
}

/** A small set of example files for preview and inspection. Freeze the selection when a demo copy is made. */
function demoFiles(policy: LocalBackupPolicy) {
  const sources = new Map<string, DemoEntry[]>();
  if (policy.folder) sources.set("folder/", ["AGENTS.md", "canonfig.jsonc", "skills/review/SKILL.md"].map((file) => ({ file })));
  if (policy.harnesses.mode !== "none") {
    for (const id of policy.harnesses.targets) sources.set(`harnesses/${id}/`, demoHarnessFiles(id, policy));
  }
  if (policy.extraDirectory) sources.set(`extra/${policy.extraDirectory.name}/`, ["note.md", "archive/old.md"].map((file) => ({ file })));
  const excluded = (prefix: string, file: string, walked: boolean) => {
    if (!walked) return policy.exclude.some(glob => matches(prefix + file, glob));
    const parts = file.split("/");
    return parts.some((_, index) => {
      const candidate = prefix + parts.slice(0, index + 1).join("/");
      return policy.exclude.some(glob => matches(candidate, glob));
    });
  };
  const missing = new Set<DemoCategory>(
    policy.harnesses.mode === "selected"
      ? [...(policy.harnesses.categories ?? []), ...(policy.includeCredentials ? ["credentials" as const] : [])]
      : [],
  );
  const members: string[] = [];
  const roots = [...sources].map(([prefix, entries]) => {
    const walked = prefix.startsWith("extra/") || (prefix.startsWith("harnesses/") && policy.harnesses.mode !== "managed");
    const selected = entries
      .filter(({ file }) => !excluded(prefix, file, walked))
      .map((entry) => ({ ...entry, path: prefix + entry.file }))
      .filter(({ path }) => !policy.include.length || policy.include.some(glob => matches(path, glob)));
    for (const entry of selected) {
      if (entry.category !== undefined) missing.delete(entry.category);
      members.push(entry.path);
    }
    return { prefix, files: selected.length };
  });
  const unmatched = policy.include.filter(glob => !members.some(path => matches(path, glob)));
  const problems: string[] = [];
  if (missing.size) {
    const category = missing.size === 1 && missing.has("sessions") ? "session" : [...missing].join(", ");
    problems.push(`Found no ${category} files. Check the selected harnesses, credential consent and file filters.`);
  }
  if (policy.extraDirectory && !members.some(path => path.startsWith("extra/"))) {
    problems.push("The extra directory selected no regular files. Check its contents and filters.");
  }
  if (!problems.length && !members.length && !policy.sourceIdentity && !policy.sharedSecrets) {
    problems.push("This policy selected no regular files. Check the selected roots and filters.");
  }
  const problem = problems.length ? problems.join(" ") : undefined;
  const warnings = [...problems];
  if (unmatched.length) warnings.push("Some include patterns matched no files. Filters only narrow the selected roots.");
  return { members, problem, preview: { roots, include: policy.include, exclude: policy.exclude, unmatched, skippedLinks: 0, warnings } };
}

/** A hex id unique to (policy, index), standing in for the archive SHA-256. */
const hexId = (policy: string, index: number) => [...`${index}:${policy}`].map((character) => character.charCodeAt(0).toString(16)).join("").padEnd(64, "0").slice(0, 64);

/** One copy a day for daily policies, one a week for weekly ones, counting back from when the demo opened. */
function copies(policy: string, owner: string, count: number, everyDays: number, hour: number, bytes: number, files: number, encrypted: boolean, skipFirst = false): Snapshot[] {
  const today = new Date();
  today.setHours(hour, 0, 0, 0);
  return Array.from({ length: count }, (_, index) => index + (skipFirst ? 1 : 0)).map((index) => Schema.decodeUnknownSync(BackupSnapshot)({
    version: 1, id: hexId(policy, index), archiveSha256: hexId(policy, index), createdAt: new Date(today.getTime() - index * everyDays * DAY).toISOString(),
    policy, owner, compression: "balanced", codec: "zstd", encrypted, parts: [{ sha256: hexId(policy, index), bytes: bytes - index * 61_000 }],
    bytes: bytes - index * 61_000, files: files - index * 3,
  }));
}

function seed(role: "source" | "follower", owner: string) {
  const now = new Date();
  const at = (hour: number, daysAgo = 0) => { const date = new Date(now.getTime() - daysAgo * DAY); date.setHours(hour, 0, 0, 0); return date.toISOString(); };
  const lastSunday = now.getDay() || 7;
  // On a Follower, "nightly" comes from the Source and "laptop-extra" is this machine's own.
  const local = role === "source" ? POLICIES : { "laptop-extra": { ...POLICIES.github, destination: { kind: "local", path: "/Users/maria/Backups/canonfig" } } };
  const declared = role === "source" ? {} : { nightly: POLICIES.nightly };
  const status: Status = Schema.decodeUnknownSync(GuiBackupStatus)({
    local: { version: 1, policies: local, passwords: { nightly: "canonfig-backup-demo-1", "drive-full": "canonfig-backup-demo-2" }, disabled: [], allowCredentials: role === "source" ? ["drive-full"] : [] },
    declared, policies: { ...declared, ...local },
    runs: {
      nightly: { run: { at: at(3), ok: true, bytes: 49_758_568, files: 11_288 }, drill: { at: at(4, lastSunday), ok: true, files: 11_270, owner } },
      github: { run: { at: at(9), ok: true, bytes: 523_044, files: 182 } },
      "laptop-extra": { run: { at: at(9), ok: true, bytes: 523_044, files: 182 } },
      "drive-full": { run: { at: at(2, lastSunday), ok: false, message: "rclone could not reach gdrive: its sign-in expired. Run rclone config reconnect gdrive:, then back up again." } },
    },
    owner,
    schedules: [],
  });
  const snapshots: Record<string, Snapshot[]> = {
    nightly: copies("nightly", owner, 14, 1, 3, 49_758_568, 11_288, true),
    github: copies("github", owner, 8, 1, 9, 523_044, 182, false),
    "laptop-extra": copies("laptop-extra", owner, 6, 1, 9, 523_044, 182, false),
    // The newest Sunday run failed, so the copies start a week earlier.
    "drive-full": copies("drive-full", owner, 3, 7, 2, 4_210_000_000, 249_421, true, true),
  };
  return { status, snapshots };
}

/** Each request makes the change `canonfig backup` would, after a short wait for the slower ones. */
export function useSimulatedBackups(role: "source" | "follower", owner: string): BackupSlice {
  const [state, setState] = useState(() => seed(role, owner));
  const [members, setMembers] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(Object.entries(state.snapshots).flatMap(([name, snapshots]) => {
      const policy = state.status.policies[name];
      return policy ? snapshots.map(copy => [copy.id, demoFiles(policy).members]) : [];
    })));
  const [action, setAction] = useState<BackupSlice["action"]>(READY);
  const [listings, setListings] = useState<BackupSlice["listings"]>({});
  const [owners, setOwners] = useState<BackupSlice["owners"]>({});
  const update = (change: (status: Status, snapshots: Record<string, Snapshot[]>) => { status: Status; snapshots?: Record<string, Snapshot[]> }) =>
    setState((previous) => { const next = change(previous.status, previous.snapshots); return { status: next.status, snapshots: next.snapshots ?? previous.snapshots }; });
  const withRuns = (status: Status, name: string, kind: "run" | "drill", outcome: Status["runs"][string]["run"]) =>
    ({ ...status, runs: { ...status.runs, [name]: { ...status.runs[name], [kind]: outcome } } });

  // The demo machine has these rclone remotes; saving a cloud backup that names another fails like the real check.
  const demoRemotes = ["gdrive", "onedrive"];
  const run: BackupSlice["run"] = async request => {
    const slow = request.action === "run" || request.action === "drill" || request.action === "restore" || request.action === "list" || request.action === "owners";
    setAction({ loading: true, error: null });
    if (slow) await new Promise((resolve) => window.setTimeout(resolve, request.action === "list" ? 300 : 1200));
    if (request.action === "configure" && request.policy.destination.kind === "rclone") {
      const remote = request.policy.destination.remote.split(":")[0] ?? "";
      if (!demoRemotes.includes(remote)) {
        setAction({ loading: false, error: new GuiRequestError({ category: "usage-or-configuration", exitCode: 2,
          message: `rclone has no remote called "${remote}". Run rclone config to add it, or use one of: ${demoRemotes.join(", ")}.` }) });
        return null;
      }
    }
    const at = new Date().toISOString();
    const previousCopies = "name" in request && Object.hasOwn(state.snapshots, request.name) ? state.snapshots[request.name] ?? [] : [];
    switch (request.action) {
      case "preview": {
        const { preview } = demoFiles(request.policy);
        setAction(READY);
        return { warnings: preview.warnings, preview };
      }
      case "inspect": {
        if (!validInspectionPaths(request.paths)) {
          setAction({ loading: false, error: new GuiRequestError({ category: "usage-or-configuration", exitCode: 2,
            message: "Choose exact archive-relative files under folder/, harnesses/ or extra/. Recovery entries are private." }) });
          return null;
        }
        const snapshot = request.snapshot ?? previousCopies[0]!.id;
        const paths = new Set(request.paths);
        const matches = (members[snapshot] ?? []).filter(path => paths.delete(path))
          .map(path => ({ path, size: path.length * 82, sha256: hexId(path, 1) }));
        setAction(READY);
        return { warnings: [], inspection: { snapshot, verified: true, matches, missing: [...paths] } };
      }
      case "configure": update((status) => {
        const policies = { ...status.local.policies, [request.name]: request.policy };
        const allowCredentials = request.allowCredentials ? [...new Set([...status.local.allowCredentials, request.name])] : status.local.allowCredentials.filter((name) => name !== request.name);
        const disabled = request.paused ? [...new Set([...status.local.disabled, request.name])] : status.local.disabled.filter((name) => name !== request.name);
        return { status: { ...status, local: { ...status.local, policies, allowCredentials, disabled }, policies: { ...status.declared, ...policies } } };
      }); break;
      case "password": update((status) => ({ status: Schema.decodeUnknownSync(GuiBackupStatus)({ ...status, local: { ...status.local, passwords: { ...status.local.passwords, [request.name]: `canonfig-backup-demo-${request.name}` } } }) })); break;
      case "enable": case "disable": update((status) => ({ status: { ...status, local: { ...status.local, disabled: request.action === "disable" ? [...status.local.disabled, request.name] : status.local.disabled.filter((name) => name !== request.name) } } })); break;
      case "allow-credentials": case "deny-credentials": update((status) => ({ status: { ...status, local: { ...status.local, allowCredentials: request.action === "allow-credentials" ? [...status.local.allowCredentials, request.name] : status.local.allowCredentials.filter((name) => name !== request.name) } } })); break;
      case "prune": {
        const keep = retainedSnapshots(previousCopies, state.status.policies[request.name]!.retention);
        const removed = previousCopies.filter(copy => !keep.has(copy.id)).map(copy => copy.id);
        if (request.apply) {
          const remaining = previousCopies.filter(copy => keep.has(copy.id));
          update((status, snapshots) => ({ status, snapshots: { ...snapshots, [request.name]: remaining } }));
          setListings(previous => ({ ...previous, [request.name]: { owner, snapshots: remaining } }));
        }
        setAction(READY);
        return { warnings: [], removed };
      }
      case "run": {
        // The expired cloud sign-in fails the same way again.
        if (request.name === "drive-full") {
          update((status) => ({ status: withRuns(status, request.name, "run", { ...status.runs[request.name]!.run!, at }) }));
          setAction({ loading: false, error: new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "Sign in to the cloud drive again." }) });
          return null;
        }
        const selection = demoFiles(state.status.policies[request.name]!);
        if (selection.problem) {
          update(status => ({ status: withRuns(status, request.name, "run", { at, ok: false, message: selection.problem }) }));
          setAction({ loading: false, error: new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: selection.problem }) });
          return null;
        }
        const previous = previousCopies;
        const latest = previous[0];
        const copy = Schema.decodeUnknownSync(BackupSnapshot)({ ...(latest ?? copies(request.name, owner, 1, 1, new Date().getHours(), 1_812_480, 182, false)[0]),
          encrypted: state.status.policies[request.name]?.passwordReference !== undefined, files: selection.members.length,
          id: hexId(request.name, Date.now()), archiveSha256: hexId(request.name, Date.now()), createdAt: at });
        setMembers(previous => ({ ...previous, [copy.id]: selection.members }));
        update((status, snapshots) => ({ status: withRuns(status, request.name, "run", { at, ok: true, bytes: copy.bytes, files: copy.files }), snapshots: { ...snapshots, [request.name]: [copy, ...previous] } }));
        if (Object.hasOwn(listings, request.name)) setListings((previous) => ({ ...previous, [request.name]: { owner, snapshots: [copy, ...previous[request.name]!.snapshots] } }));
        break;
      }
      case "drill": update((status) => ({ status: withRuns(status, request.name, "drill", { at, ok: true, files: previousCopies[0]?.files ?? 0, owner: request.owner ?? owner }) })); break;
      // The demo machine is the only writer, so another writer's copies list empty.
      case "list": setListings((previous) => ({ ...previous, [request.name]: { owner: request.owner ?? owner, snapshots: (request.owner ?? owner) === owner ? previousCopies : [] } })); break;
      case "owners": setOwners((previous) => ({ ...previous, [request.name]: [owner] })); break;
      default: break;
    }
    setAction(READY);
    return { warnings: request.action === "configure" ? demoFiles(request.policy).preview.warnings : [] };
  };
  return { status: state.status, state: READY, action, listings, owners, run };
}

