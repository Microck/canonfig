import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { Effect } from "effect";
import { BackupIoError } from "../git/tool-process.ts";
import { AnchoredLinkError, openAnchoredDirectory } from "../machine/anchored-directory.ts";
import { prospectiveRealPath } from "../machine/real-path.ts";
import { BUILTIN_ADAPTERS } from "../projection/adapters/index.ts";
import { archiveHarnessTargets, archivePathProblem, collectArchiveConfiguration, type ArchiveFile } from "../projection/archive.ts";
import { emptyModel } from "../projection/detect.ts";
import { rootContext, sharedSkillsOwner } from "../projection/plan.ts";
import { selectedCategories, selectedRoots, type HarnessRoot } from "./backup-categories.ts";
import { backupWork, missingBackupFile } from "./backup-config.ts";
import { capturesCredentials, type BackupPreview, type LocalBackupPolicy } from "./backup.types.ts";

const SQLITE_SIDECAR = /-(?:wal|shm|journal)$/u;

/**
 * Credential names are an exclusion list, not proof that an arbitrary history/database is safe. Files adapters
 * document as credentials under generic names arrive separately as `credentials`.
 */
export const credentialPath = (path: string): boolean => path.replace(SQLITE_SIDECAR, "").split("/").some(part =>
  /^(?:\.?env(?:\..*)?|\.?credentials?(?:\..*)?|auth(?:\.json)?|oauth(?:[-_].*)?|tokens?|secrets|id_rsa|id_ed25519)$/iu.test(part)
  || /\.(?:pem|key|p12|pfx)$/iu.test(part));

export const below = (root: string, path: string): boolean => {
  const fromRoot = relative(root, path);
  return fromRoot === "" || (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`));
};

export const filtered = (policy: LocalBackupPolicy, path: string) =>
  (policy.include.length > 0 && !policy.include.some(pattern => matchesGlob(path, pattern)))
  || policy.exclude.some(pattern => matchesGlob(path, pattern));

type CaptureRoot = HarnessRoot | { readonly root: string; readonly extra: string };
type WalkOperation = { kind: "preview" | "check" } | { kind: "capture"; staging: string };

export const backupSelection = (folder: string, policy: LocalBackupPolicy, environment: (name: string) => string | undefined) =>
  Effect.gen(function*() {
    const roots = yield* rootContext(environment);
    const model = emptyModel(folder);
    const allLayouts = new Map(BUILTIN_ADAPTERS.map(adapter => [adapter.descriptor.id, adapter.layout(roots, model)]));
    const layouts = policy.harnesses.targets.map(harness => ({ harness, layout: allLayouts.get(harness)! }));
    // Harnesses that read ~/.agents/skills share it, so it is captured once under the shared owner Canonfig uses for it.
    const sharedSkillRoots = [...new Set(layouts.flatMap(({ layout }) => layout.skillSources.filter(source => source.shared === true).map(source => source.path)))];
    const owners = new Set<string>([...policy.harnesses.targets, ...(sharedSkillRoots.length > 0 ? [sharedSkillsOwner] : [])]);
    const managed = policy.harnesses.mode === "managed" ? yield* archiveHarnessTargets(owners, path => filtered(policy, path)) : undefined;
    if (managed) yield* backupWork("Check managed backup roots", async () => {
      for (const { harness, target } of managed.targets) {
        await rootStatus(managed.realHome, target.absolute, "managed").catch(error =>
          missingBackupFile(error) ? undefined : rootFailure(`${harness} (managed)`, error));
      }
    });
    // A full capture takes the harness root plus what the adapter keeps outside it: state folders (OpenCode keeps
    // opencode.db under the XDG data directory), config files (Claude's ~/.claude.json) and other surfaces (Devin's
    // ~/.devin/rules), each path once. Paths that don't exist yet are skipped.
    const harnessRoots = policy.harnesses.mode === "selected"
      ? selectedRoots(policy, roots, layouts)
      : policy.harnesses.mode === "full" ? [
      ...layouts.flatMap(({ harness, layout }) => {
        // Native skill folders count too (Kilo reads ~/.kilo/skills); shared ones are captured once below.
        const surfaces = [
          ...layout.surfaces.flatMap(surface => surface.kind === "config" ? [surface.target, ...(surface.alternatives ?? [])] : [surface.target]),
          ...layout.skillSources.filter(source => source.shared !== true).map(source => source.path),
        ];
        const outside = [...new Set([...layout.neverTouch, ...surfaces])].filter(path => !below(layout.root, path));
        const extra = outside.filter(path => !outside.some(other => other !== path && below(other, path)));
        return [{ harness, root: layout.root }, ...extra.map(root => ({ harness, root }))];
      }),
      ...sharedSkillRoots.map(root => ({ harness: sharedSkillsOwner, root })),
    ] : [];
    const inputs: CaptureRoot[] = harnessRoots.filter((entry, index) => harnessRoots.findIndex(other => other.root === entry.root) === index);
    if (policy.extraDirectory) inputs.push({ root: resolve(policy.extraDirectory.path), extra: policy.extraDirectory.name });
    return { policy, folder, home: roots.home, owners, managed, roots: inputs,
      // Pi and Oh My Pi can share a directory. Honor credential declarations even for unselected adapters.
      credentials: [...allLayouts.values()].flatMap(layout => layout.credentials ?? []),
    };
  });

export type Selection = Effect.Success<ReturnType<typeof backupSelection>>;

export const collectConfiguration = ({ folder, policy, managed }: Selection, stage: (file: ArchiveFile) => Promise<void>) =>
  collectArchiveConfiguration({ folder, stage, maximumBytes: policy.maximumBytes, includeFolder: policy.folder,
    harnesses: managed, skip: path => filtered(policy, path),
    allowLiteralCredentials: capturesCredentials(policy) });

export interface SelectedFile {
  readonly source: string;
  readonly info: BigIntStats;
  readonly archivePath: string;
  readonly harness?: string;
  readonly target?: string;
  readonly sqlite: boolean;
}

const rootLabel = (root: CaptureRoot) => "extra" in root ? `Extra directory ${root.extra}`
  : `${root.harness} (${root.categories ? [...root.categories].join(", ") : "entire harness folder"})`;

const rootFailure = (label: string, error: NodeJS.ErrnoException): never => {
  const { code } = error;
  if (error instanceof AnchoredLinkError || code === "ELOOP") {
    throw new BackupIoError("BACKUP_INVALID", `${label} uses a junction or symbolic link. Choose a real directory or deselect this root and back it up separately.`);
  }
  if (code === "EACCES" || code === "EPERM") {
    throw new BackupIoError("BACKUP_INVALID", `${label} denied access. Grant this account read access or deselect it.`);
  }
  throw error;
};

/** Check readability without following links. Only capture reads the SQLite header. */
const probeFile = async (path: string, capture: boolean): Promise<boolean> => {
  const probe = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!capture) return false;
    const header = Buffer.alloc(16);
    return (await probe.read(header, 0, 16, 0)).bytesRead === 16 && header.toString("latin1") === "SQLite format 3\0";
  } finally { await probe.close(); }
};

/** A missing built-in root is normal (e.g. OpenCode installed with only its data store). A link never is. */
const rootStatus = async (home: string, root: string, mode: "managed" | "walk") => {
  const parent = await openAnchoredDirectory(home, dirname(root));
  try {
    const source = join(parent.base, basename(root));
    const status = await lstat(source);
    if (status.isSymbolicLink()) throw new AnchoredLinkError();
    if (mode === "managed" && status.isFile()) await probeFile(source, false);
    await parent.verify();
    return status;
  } finally { await parent.close(); }
};

/** Reconciliation checks just the roots. Preview and capture also enumerate the files below them. */
export const checkedBackupRoots = async ({ home, folder, policy, roots }: Selection, operation: WalkOperation = { kind: "check" }) => {
  const staging = operation.kind === "capture" ? operation.staging : tmpdir();
  const destination = roots.length && policy.destination.kind === "local"
    ? operation.kind === "preview" ? resolve(policy.destination.path) : await prospectiveRealPath(policy.destination.path) : undefined;
  const checked: { root: CaptureRoot; directory: boolean }[] = [];
  for (const root of roots) {
    const extra = "extra" in root;
    if (extra && archivePathProblem(root.extra)) throw new BackupIoError("BACKUP_INVALID", "Choose a portable archive name for the extra directory.");
    const invalid = () => new BackupIoError("BACKUP_INVALID", `${rootLabel(root)} must be below HOME, separate from the Canonical Folder, and cannot contain the destination or staging directory.`);
    if (!relative(home, root.root) || !below(home, root.root) || below(root.root, staging)
      || (destination && below(root.root, destination)) || (extra && (below(folder, root.root) || below(root.root, folder)))) {
      throw invalid();
    }
    const status = await rootStatus(home, root.root, "walk").catch(error => missingBackupFile(error) ? undefined : rootFailure(rootLabel(root), error));
    if (extra && !status?.isDirectory()) throw new BackupIoError("BACKUP_INVALID", `${rootLabel(root)} must be an existing directory.`);
    if (!status) continue;
    if (extra) {
      const canonical = await realpath(folder);
      const directory = await realpath(root.root);
      if (below(canonical, directory) || below(directory, canonical) || (destination && below(directory, destination))) throw invalid();
    }
    if (!status.isDirectory() && !status.isFile()) throw new BackupIoError("BACKUP_INVALID", `${rootLabel(root)} must be a regular file or directory.`);
    checked.push({ root, directory: status.isDirectory() });
  }
  return checked;
};

export const walkBackupRoots = async (
  selection: Selection, signal: AbortSignal, visit: (file: SelectedFile) => Promise<void>, operation: WalkOperation,
) => {
  const { home, policy, credentials } = selection;
  const captured = new Set<string>();
  const snapshotted = new Set<string>();
  const missing = selectedCategories(policy);
  let skippedCredentials = 0;
  let skippedLinks = 0;
  let extraFiles = 0;
  for (const { root, directory } of await checkedBackupRoots(selection, operation)) {
    const extra = "extra" in root;
    const walk = async (path: string, only?: string): Promise<void> => {
      signal.throwIfAborted();
      const anchor = await openAnchoredDirectory(home, path);
      try {
        const entries = only ? [only] : (await readdir(anchor.base)).sort((a, b) => a.localeCompare(b));
        for (const name of entries) {
          const source = join(anchor.base, name);
          const absolute = join(path, name);
          const homePath = relative(home, absolute).split(sep).join("/");
          const archivePath = extra ? `extra/${root.extra}/${relative(root.root, absolute).split(sep).join("/")}`
            : `harnesses/${root.harness}/${homePath}`;
          const info = await lstat(source, { bigint: true });
          if (info.isSymbolicLink()) {
            if (only) throw new AnchoredLinkError();
            skippedLinks += 1;
            continue;
          }
          // Extra folders never grant access to known credential stores, even beside a credential-inclusive harness.
          const store = absolute.replace(SQLITE_SIDECAR, "");
          if ((extra || !policy.includeCredentials) && (credentialPath(homePath) || credentials.some(credential => below(credential, store)))) {
            skippedCredentials += 1;
            continue;
          }
          if (info.isDirectory()) {
            if (only) throw new BackupIoError("BACKUP_CONFLICT", `${rootLabel(root)} changed during capture. Check the selection and retry.`);
            if (!policy.exclude.some(pattern => matchesGlob(archivePath, pattern))) await walk(absolute);
            continue;
          }
          if (filtered(policy, archivePath)) continue;
          // Two harnesses can share one HOME path. Keep extra entries distinct until the recovery path check.
          const key = extra ? archivePath : `home/${homePath}`;
          if (captured.has(key) || (SQLITE_SIDECAR.test(key) && snapshotted.has(key.replace(SQLITE_SIDECAR, "")))) continue;
          if (!extra && root.categories) {
            if (root.harness === "claude-code" && basename(root.root) === "projects") {
              const category = relative(root.root, absolute).split(sep)[1] === "memory" ? "memory"
                : name.endsWith(".jsonl") ? "sessions" : undefined;
              if (!category || !root.categories.has(category)) continue;
              missing.delete(category);
            } else for (const category of root.categories) missing.delete(category);
          }
          if (!info.isFile()) throw new BackupIoError("BACKUP_INVALID", `${rootLabel(root)} contains a socket, pipe or device. Exclude it before backing up.`);
          const sqlite = await probeFile(source, operation.kind === "capture");
          await visit({ source, info, archivePath, sqlite, harness: extra ? undefined : root.harness, target: extra ? undefined : `~/${homePath}` });
          captured.add(key);
          if (sqlite) snapshotted.add(key);
          if (extra) extraFiles += 1;
        }
        await anchor.verify();
      } finally { await anchor.close(); }
    };
    await (directory ? walk(root.root) : walk(dirname(root.root), basename(root.root))).catch(error => rootFailure(rootLabel(root), error));
  }
  const warnings: string[] = [];
  if (missing.size) {
    const category = missing.size === 1 && missing.has("sessions") ? "session" : [...missing].join(", ");
    warnings.push(`Found no ${category} files. Check the selected harnesses, credential consent and file filters.`);
  }
  if (policy.extraDirectory && !extraFiles) warnings.push("The extra directory selected no regular files. Check its contents and filters.");
  return { skippedCredentials, skippedLinks, warnings };
};

export const previewBackup = (folder: string, policy: LocalBackupPolicy, environment: (name: string) => string | undefined, operation: "preview" | "check") =>
  Effect.gen(function*() {
    const selection = yield* backupSelection(folder, policy, environment);
    const counts = new Map<string, number>();
    if (policy.folder) counts.set("folder/", 0);
    if (policy.harnesses.mode !== "none") for (const owner of selection.owners) counts.set(`harnesses/${owner}/`, 0);
    if (policy.extraDirectory) counts.set(`extra/${policy.extraDirectory.name}/`, 0);
    const unmatched = new Set(policy.include);
    const count = (path: string) => {
      const [kind, name] = path.split("/", 2);
      const prefix = kind === "folder" ? "folder/" : `${kind}/${name}/`;
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
      for (const pattern of unmatched) if (matchesGlob(path, pattern)) unmatched.delete(pattern);
    };
    const { skippedLinks, warnings } = yield* backupWork("Preview backup files", signal =>
      walkBackupRoots(selection, signal, async file => count(file.archivePath), { kind: operation }));
    if (policy.folder || policy.harnesses.mode === "managed") {
      const checked = (file: ArchiveFile) => { if (policy.includeCredentials || !credentialPath(file.path)) count(file.path); };
      yield* collectConfiguration(selection, async file => checked(file)).pipe(
        Effect.map(configuration => configuration.harnesses.files.forEach(checked)),
        Effect.catch(() => Effect.sync(() => { warnings.push("Could not finish checking Canonical Folder or managed files. Check access, contents and size limits."); })),
      );
    }
    const roots = [...counts].map(([prefix, files]) => ({ prefix, files }));
    if (unmatched.size) warnings.push("Some include patterns matched no files. Filters only narrow the selected roots.");
    if (!warnings.length && roots.length && roots.every(root => root.files === 0)) warnings.push("This policy selected no regular files. Check the selected roots and filters.");
    return { roots, include: policy.include, exclude: policy.exclude, unmatched: [...unmatched], skippedLinks, warnings } satisfies BackupPreview;
  });
