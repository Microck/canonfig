import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { CanonicalFolderError } from "./folder.ts";
import { ShieldLogEntry, shieldLogDays, shieldLogSegments } from "./shield-log.types.ts";

/*
 * What Shield did on this machine, newest last, in `<folder>/.shield/log.jsonl`. Three writers append to it: the
 * generated hook guard when it blocks a harness write (`blocked`, see shield.ts), `shield install` after a redirected
 * installer (`installed`), and apply-time ingestion when sync moves a stray item (`ingested`).
 */
export const shieldLogPath = (folder: string) => join(folder, ...shieldLogSegments);

/** `~/...` for paths inside HOME, so the log and the GUI read the same way on every machine. */
export const homeRelative = (path: string, home: string) =>
  path === home ? "~" : path.startsWith(home + "/") || path.startsWith(home + "\\") ? "~" + path.slice(home.length) : path;

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(ShieldLogEntry));
const recent = (entry: ShieldLogEntry, now: number) => now - Date.parse(entry.at) <= shieldLogDays * 86_400_000;
/** A decodable entry from the last 30 days, or undefined for an old, torn or foreign line. */
const keptEntry = (line: string, now: number) => {
  const decoded = decodeLine(line);
  return decoded._tag === "Some" && recent(decoded.value, now) ? decoded.value : undefined;
};

const readLines = async (path: string) => (await readFile(path, "utf8").catch((error) => {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
  throw error;
})).split("\n");

const pendingWrites = new Map<string, Promise<void>>();

const serializeLogWrite = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
  const previous = pendingWrites.get(key) ?? Promise.resolve();
  let release = (): void => undefined;
  const current = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  const tail = previous.then(() => current);
  pendingWrites.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (pendingWrites.get(key) === tail) pendingWrites.delete(key);
  }
};

/**
 * Entries from the last 30 days, newest first. Hook guards append from many agent processes at once without a lock,
 * so a torn or foreign line is skipped instead of hiding every other entry.
 */
export const readShieldLog = async (folder: string, now = Date.now()): Promise<ReadonlyArray<ShieldLogEntry>> =>
  (await readLines(shieldLogPath(folder)))
    .flatMap((line) => {
      const entry = line.trim() === "" ? undefined : keptEntry(line, now);
      return entry === undefined ? [] : [entry];
    })
    .reverse();

/**
 * Append entries and drop ones older than 30 days. Same-process writes serialize per log file and rewrites use a
 * unique temporary file before renaming, so concurrent calls never collide on a shared temp path or drop updates.
 */
export const appendShieldLog = async (folder: string, entries: ReadonlyArray<ShieldLogEntry>, now = Date.now()) => {
  if (entries.length === 0) return;
  const path = shieldLogPath(folder);
  await serializeLogWrite(resolve(path), async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const lines = await readLines(path);
    let nonEmpty = 0;
    const kept = lines.filter((line) => {
      if (line.trim() === "") return false;
      nonEmpty++;
      return keptEntry(line, now) !== undefined;
    });
    const added = entries.map((entry) => JSON.stringify(entry));
    // Nothing to drop: append in place, so a concurrent guard append is never at risk.
    if (kept.length === nonEmpty) {
      await appendFile(path, added.join("\n") + "\n", { mode: 0o600 });
      return;
    }
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, [...kept, ...added].join("\n") + "\n", { mode: 0o600 });
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  });
};

/** For Canonfig's own writers: the items are already admitted when this runs, so a failure says exactly that. */
export const recordShieldLog = (folder: string, entries: ReadonlyArray<ShieldLogEntry>) => Effect.tryPromise({
  try: () => appendShieldLog(folder, entries),
  catch: (error) => new CanonicalFolderError({ path: folder, message: `Shield: items admitted, but the Shield log could not be written: ${String(error)}` }),
});
