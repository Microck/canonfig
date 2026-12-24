// The demo's Settings > History page: made-up commits in the shape /api/history returns, so the same page renders
// live and demo data. Publishing in the demo records a commit here, and restoring one publishes it, like a real Source.
import { useState } from "react";
import type { HistoryRequest } from "../../../src/gui/contract/history";
import { GuiRequestError } from "../gui-client";
import { itemPath } from "../shared/metadata";
import type { HistoryResult, HistorySlice, PendingChange, ResourceState, Workspace } from "./workspace-types";

const READY: ResourceState = { loading: false, error: null };
const DAY = 86_400_000;

interface Commit {
  id: string; date: string; author: string; subject: string; sequence: number;
  /** `git diff --name-status` rows of what this commit changed. */
  files: readonly string[];
}
interface DemoHistory { enabled: boolean; remote?: string; branch: string; pushed: number; commits: readonly Commit[] }

/** A hex id unique to its revision, standing in for the commit SHA-1. */
const commitId = (sequence: number) => (((sequence + 11) * 0x9e3779b1) >>> 0).toString(16).padStart(8, "a").repeat(5);

const commit = (sequence: number, date: Date, author: string, summary: string, files: readonly string[]): Commit =>
  ({ id: commitId(sequence), date: date.toISOString(), author, subject: `Revision ${sequence}: ${summary}`, sequence, files });

/** The seeded revisions, newest first. A Source fresh out of onboarding starts with History off, as the CLI does. */
function seed(fresh: boolean): DemoHistory {
  if (fresh) return { enabled: false, branch: "main", pushed: 0, commits: [] };
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  return { enabled: true, remote: "github.com/maria/agent-config.git", branch: "main", pushed: 7, commits: [
    commit(7, ago(0), "maria", "add agents:researcher; change instructions", ["A\tagents/researcher.md", "M\tAGENTS.md"]),
    commit(6, ago(4), "maria", "change skills:code-review", ["M\tskills/code-review/SKILL.md"]),
    commit(5, ago(9), "maria", "add tools:cuda-toolkit", ["M\tcanonfig.jsonc"]),
    commit(4, ago(17), "maria", "change settings:codex", ["M\tcanonfig.jsonc"]),
  ] };
}

function changedFile(change: PendingChange): string {
  if (change.area !== "item") return "M\tcanonfig.jsonc";
  const path = itemPath(change.resource.category, change.id.slice(change.id.indexOf("/") + 1));
  if (path.startsWith("canonfig.jsonc")) return "M\tcanonfig.jsonc";
  const status = { added: "A", modified: "M", removed: "D" }[change.change];
  return `${status}\t${path.endsWith("/") ? `${path}SKILL.md` : path}`;
}

/** What `history diff <commit>` compares: every file a later commit changed. */
function diff(history: DemoHistory, from: string) {
  const index = history.commits.findIndex(({ id, sequence }) => id === from || String(sequence) === from);
  const [entry, latest] = [history.commits[index], history.commits[0]];
  if (entry === undefined || latest === undefined) {
    throw new GuiRequestError({ category: "usage-or-configuration", exitCode: 2, message: "That revision is not in this Canonical Folder's history" });
  }
  const names = [...new Set(history.commits.slice(0, index).flatMap(({ files }) => files))];
  const patch = names.map((row) => {
    const path = row.slice(2);
    return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-Text in revision ${entry.sequence}\n+Text in revision ${latest.sequence}`;
  }).join("\n");
  return { from: entry.id, to: latest.id, names, patch };
}

/** The same host/path label `canonfig history` prints instead of the full address. */
const remoteLabel = (remote: string) => remote.replace(/^[a-z]+:\/\//u, "").replace(/^[^@/]+@/u, "").replace(/^([^:/]+):/u, "$1/");

export function useSimulatedHistory(
  workspace: Pick<Workspace, "role" | "latest" | "pending" | "publish" | "demoRestoreRevision">,
): { history: HistorySlice; publish: Workspace["publish"] } {
  const [history, setHistory] = useState(() => seed(workspace.latest === 0));
  const [action, setAction] = useState(READY);
  const source = workspace.role === "source";
  const next = (workspace.latest ?? 0) + 1;

  const record = (author: string, summary: string, files: readonly string[]) => setHistory((current) => current.enabled ? {
    ...current, pushed: current.remote === undefined ? current.pushed : next,
    commits: [commit(next, new Date(), author, summary, files), ...current.commits],
  } : current);

  const publish: Workspace["publish"] = (reviewer, onDone) => {
    const { pending } = workspace;
    workspace.publish(reviewer, () => {
      record(reviewer, pending.map(({ id, change }) => `${change} ${id}`).join("; ") || "update profile", [...new Set(pending.map(changedFile))]);
      onDone();
    });
  };

  const restore = async (revision: string, reviewer: string) => {
    const { names } = diff(history, revision);
    const sequence = history.commits.find(({ id }) => id === revision)?.sequence ?? Number(revision);
    await new Promise<void>((resolve) => { workspace.demoRestoreRevision?.(sequence, reviewer, resolve); });
    // Undoing an addition removes the file, and undoing a removal adds it back.
    record(reviewer, `restore revision ${sequence}`, names.map((row) => row.replace(/^[AD]/u, (status) => status === "A" ? "D" : "A")));
    return { backup: new Date().toISOString().replace(/[:.]/gu, "-") };
  };

  const perform = async (request: HistoryRequest): Promise<HistoryResult> => {
    switch (request.action) {
      case "diff": return { diff: diff(history, request.from) };
      case "restore": return await restore(request.revision, request.reviewer ?? "");
      case "disable": setHistory((current) => ({ ...current, enabled: false })); return {};
      case "push": setHistory((current) => ({ ...current, pushed: current.commits[0]?.sequence ?? 0 })); return {};
      case "enable": setHistory((current) => {
        const remote = request.remote === undefined ? current.remote : request.remote === null ? undefined : remoteLabel(request.remote);
        const branch = request.branch ?? current.branch;
        // A new destination holds none of the commits yet.
        const pushed = remote === current.remote && branch === current.branch ? current.pushed : 0;
        return { ...current, enabled: true, remote, branch, pushed };
      }); return {};
      default: return {};
    }
  };

  return { publish, history: {
    status: source ? {
      enabled: history.enabled, branch: history.branch, ...(history.remote === undefined ? {} : { remote: history.remote }),
      backlog: history.remote === undefined ? 0 : history.commits.filter(({ sequence }) => sequence > history.pushed).length,
      entries: history.commits.map(({ files: _, ...entry }) => ({ ...entry, pushed: entry.sequence <= history.pushed })),
    } : null,
    state: READY, action,
    run: async (request) => {
      setAction({ loading: true, error: null });
      try {
        const result = await perform(request);
        setAction(READY);
        return result;
      } catch (cause) {
        if (!(cause instanceof GuiRequestError)) throw cause;
        setAction({ loading: false, error: cause });
        return null;
      }
    },
  } };
}
