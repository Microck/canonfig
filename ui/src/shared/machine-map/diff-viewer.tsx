// Docked conflict/issue inspector and wide Expand diff modal shared by the Machine Map room.
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowCounterClockwise, Check, Copy, CornersOut, X } from "@/components/icons";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Mono, StatusMark } from "@/shared/shared";
import { HARNESS_NAMES } from "@/shared/metadata";
import { HarnessLogo } from "./harness-logo";
import {
  buildSplitDisplayRows,
  countDiffStats,
  flattenDiffItems,
  middleTruncatePath,
  normalizeDiffFiles,
  type HarnessDiffFile,
  type HarnessIssueDetails,
  type HarnessIssueResolution,
  type MachineHarness,
} from "./harnesses";

const COMPACT_DIFF_LINE_LIMIT = 36;
const MODAL_DIFF_LINE_LIMIT = 180;
const NUM_FMT = new Intl.NumberFormat();

function copyPath(value: string) {
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    void navigator.clipboard
      .writeText(value)
      .then(() => toast("Path copied"))
      .catch(() => toast(`Path: ${value}`));
  } else {
    toast(`Path: ${value}`);
  }
}

/**
 * Memoized diff viewer shared by the docked inspector and the wide Expand modal.
 * Hover previews run purely via CSS [data-diff-preview] with zero React re-renders.
 */
export const DiffViewer = memo(function DiffViewer({
  file,
  fileIdx,
  diffMode,
  machineName,
  latestRevision,
  expandedHunks,
  onToggleHunk,
  showAll,
  onShowAll,
  initialLimit,
  wide = false,
}: {
  file: HarnessDiffFile;
  fileIdx: number;
  diffMode: "unified" | "split";
  machineName: string;
  latestRevision?: number;
  expandedHunks: ReadonlySet<string>;
  onToggleHunk: (hunkKey: string) => void;
  showAll: boolean;
  onShowAll: () => void;
  initialLimit: number;
  wide?: boolean;
}) {
  const stats = useMemo(() => countDiffStats(file), [file]);
  const allItems = useMemo(
    () => (file.diff ? flattenDiffItems(file.diff, fileIdx, expandedHunks) : []),
    [file.diff, fileIdx, expandedHunks],
  );
  const visibleItems = useMemo(
    () => (showAll ? allItems : allItems.slice(0, initialLimit)),
    [allItems, initialLimit, showAll],
  );
  const remainingLines = Math.max(0, allItems.length - visibleItems.length);
  const splitRows = useMemo(
    () => (diffMode === "split" ? buildSplitDisplayRows(visibleItems) : []),
    [diffMode, visibleItems],
  );
  const revLabel = latestRevision !== undefined ? `rev ${NUM_FMT.format(latestRevision)}` : "latest";

  if (file.binary) {
    return (
      <div className="overflow-hidden rounded-lg border border-border bg-background/85">
        <div className="flex items-center justify-between gap-2 border-b border-border/80 bg-raised/50 px-3 py-1.5 text-xs text-muted-foreground">
          <span>
            Binary file · Profile {revLabel} vs <bdi dir="auto">{machineName}</bdi>
          </span>
          <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-xs text-foreground">Binary</span>
        </div>
        <div className="grid gap-3 p-3.5 text-xs">
          <p className="text-pretty text-muted-foreground">{file.binary.reason}</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="rounded-md border border-border bg-raised/40 p-2.5">
              <div className="text-xs font-medium text-muted-foreground">Profile · {revLabel}</div>
              <div className="mt-1 font-mono text-xs text-foreground">{file.binary.profileSize}</div>
              <div className="mt-0.5 truncate font-mono text-xs text-faint" title={file.binary.profileDigest}>
                {file.binary.profileDigest}
              </div>
            </div>
            <div className="rounded-md border border-border bg-raised/40 p-2.5">
              <div className="text-xs font-medium text-muted-foreground">
                Local · <bdi dir="auto">{machineName}</bdi>
              </div>
              <div className="mt-1 font-mono text-xs text-foreground">{file.binary.localSize}</div>
              <div className="mt-0.5 truncate font-mono text-xs text-faint" title={file.binary.localDigest}>
                {file.binary.localDigest}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-background/85">
      <div className="flex items-center justify-between gap-2 border-b border-border/80 bg-raised/50 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          Profile {revLabel} vs <bdi dir="auto">{machineName}</bdi>
        </span>
        <span className="shrink-0 font-mono text-xs text-faint tabular-nums">
          {stats.hunks} {stats.hunks === 1 ? "hunk" : "hunks"}
        </span>
      </div>

      {diffMode === "unified" ? (
        <div className="grid gap-px py-1.5 font-mono text-xs leading-5">
          {visibleItems.map((item, i) => {
            if (item.kind === "hunk") {
              const expandable = item.hiddenCount > 0;
              return (
                <button
                  key={item.hunkKey}
                  type="button"
                  disabled={!expandable}
                  aria-expanded={expandable ? item.expanded : undefined}
                  onClick={() => {
                    if (expandable) onToggleHunk(item.hunkKey);
                  }}
                  className={cn(
                    "my-0.5 flex w-full items-center justify-between gap-3 border-y border-border/70 bg-raised/65 px-3 py-1 text-left font-mono text-xs text-muted-foreground transition-colors",
                    expandable &&
                      "min-h-10 cursor-pointer pointer-coarse:min-h-11 hover:bg-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
                  )}
                >
                  <span className="min-w-0 truncate">{item.text}</span>
                  {expandable && (
                    <span className="shrink-0 text-xs font-medium text-foreground">
                      {item.expanded ? "Hide context" : `Expand ${item.hiddenCount} lines`}
                    </span>
                  )}
                </button>
              );
            }
            const { line } = item;
            const isDel = line.kind === "del";
            const isAdd = line.kind === "add";
            return (
              <div
                key={i}
                data-diff-kind={line.kind}
                className={cn(
                  "flex min-w-0 items-baseline gap-2 px-3 py-0.5 transition-opacity duration-150",
                  isDel && "bg-bad/10 text-bad",
                  isAdd && "bg-ok/10 text-ok",
                  !isDel && !isAdd && "text-muted-foreground",
                )}
              >
                <span className="w-10 shrink-0 text-right text-faint tabular-nums select-none">
                  {line.oldLine ?? ""}
                </span>
                <span className="w-10 shrink-0 text-right text-faint tabular-nums select-none">
                  {line.newLine ?? ""}
                </span>
                <span aria-hidden className="w-2.5 shrink-0 select-none">
                  {isDel ? "-" : isAdd ? "+" : " "}
                </span>
                <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{line.text}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <div
            className={cn(
              "grid grid-cols-2 divide-x divide-border font-mono text-xs leading-5",
              !wide && "min-w-[560px]",
            )}
          >
            <div className="border-b border-border/70 bg-raised/30 px-2.5 py-1 text-xs font-medium text-muted-foreground">
              Profile · {revLabel}
            </div>
            <div className="border-b border-border/70 bg-raised/30 px-2.5 py-1 text-xs font-medium text-muted-foreground">
              Local · <bdi dir="auto">{machineName}</bdi>
            </div>
            {splitRows.map((row, i) => {
              if (row.kind === "hunk") {
                const expandable = row.hiddenCount > 0;
                return (
                  <button
                    key={row.hunkKey}
                    type="button"
                    disabled={!expandable}
                    aria-expanded={expandable ? row.expanded : undefined}
                    onClick={() => {
                      if (expandable) onToggleHunk(row.hunkKey);
                    }}
                    className={cn(
                      "col-span-2 flex w-full items-center justify-between gap-3 border-y border-border/70 bg-raised/65 px-3 py-1 text-left font-mono text-xs text-muted-foreground transition-colors",
                      expandable &&
                        "min-h-10 cursor-pointer pointer-coarse:min-h-11 hover:bg-raised hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
                    )}
                  >
                    <span className="min-w-0 truncate">{row.text}</span>
                    {expandable && (
                      <span className="shrink-0 text-xs font-medium text-foreground">
                        {row.expanded ? "Hide context" : `Expand ${row.hiddenCount} lines`}
                      </span>
                    )}
                  </button>
                );
              }
              const leftDel = row.left?.kind === "del";
              const rightAdd = row.right?.kind === "add";
              return (
                <div key={i} className="contents">
                  <div
                    data-diff-kind={leftDel ? "del" : "ctx"}
                    className={cn(
                      "flex min-w-0 items-baseline gap-2 px-2 py-0.5 transition-opacity duration-150",
                      leftDel ? "bg-bad/10 text-bad" : "text-muted-foreground",
                    )}
                  >
                    <span className="w-10 shrink-0 text-right text-faint tabular-nums select-none">
                      {row.left?.oldLine ?? ""}
                    </span>
                    <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{row.left?.text ?? ""}</span>
                  </div>
                  <div
                    data-diff-kind={rightAdd ? "add" : "ctx"}
                    className={cn(
                      "flex min-w-0 items-baseline gap-2 px-2 py-0.5 transition-opacity duration-150",
                      rightAdd ? "bg-ok/10 text-ok" : "text-muted-foreground",
                    )}
                  >
                    <span className="w-10 shrink-0 text-right text-faint tabular-nums select-none">
                      {row.right?.newLine ?? ""}
                    </span>
                    <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{row.right?.text ?? ""}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {remainingLines > 0 && (
        <div className="border-t border-border/80 bg-raised/40 p-2">
          <Button type="button" size="sm" variant="outline" onClick={onShowAll} className="w-full">
            Show remaining {NUM_FMT.format(remainingLines)} lines
          </Button>
        </div>
      )}
    </div>
  );
});

export function IssueInspectorPanel({
  machineId,
  machineName,
  isSelf,
  harness,
  issue,
  latestRevision,
  onResolve,
  onClose,
}: {
  machineId: string;
  machineName: string;
  isSelf: boolean;
  harness: MachineHarness;
  issue: HarnessIssueDetails;
  latestRevision?: number;
  onResolve?: (machineId: string, harnessId: MachineHarness["id"], mode: HarnessIssueResolution) => void;
  onClose: () => void;
}) {
  const [diffMode, setDiffMode] = useState<"unified" | "split">("unified");
  const [selectedFileIdx, setSelectedFileIdx] = useState(0);
  const [expandedHunks, setExpandedHunks] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllByFile, setShowAllByFile] = useState<Record<number, boolean>>({});
  const [modalOpen, setModalOpen] = useState(false);

  const asideRef = useRef<HTMLElement>(null);
  const modalBodyRef = useRef<HTMLDivElement>(null);

  const diffFiles = useMemo(() => normalizeDiffFiles(issue), [issue]);
  const isDrift = harness.state === "drift" && diffFiles.length > 0;
  const isMultiFile = diffFiles.length > 1;
  const keepLocalLabel = isMultiFile ? "Keep local edits" : "Keep local edit";
  const activeFileIdx = Math.min(selectedFileIdx, Math.max(0, diffFiles.length - 1));
  const activeFile = diffFiles[activeFileIdx];
  const activeStats = useMemo(
    () => (activeFile ? countDiffStats(activeFile) : { added: 0, removed: 0, hunks: 0 }),
    [activeFile],
  );
  const displayPath = activeFile?.fullPath ?? issue.fullPath;
  const revLabel = latestRevision !== undefined ? `rev ${NUM_FMT.format(latestRevision)}` : "latest";

  const setPreviewTarget = useCallback((el: HTMLElement | null, mode: "keep-local" | "use-profile" | null) => {
    if (!el) return;
    if (mode) el.dataset.diffPreview = mode;
    else delete el.dataset.diffPreview;
  }, []);

  const toggleHunk = useCallback((hunkKey: string) => {
    setExpandedHunks((prev) => {
      const next = new Set(prev);
      if (next.has(hunkKey)) next.delete(hunkKey);
      else next.add(hunkKey);
      return next;
    });
  }, []);

  const showAllCurrentFile = useCallback(() => {
    setShowAllByFile((prev) => ({ ...prev, [activeFileIdx]: true }));
  }, [activeFileIdx]);

  const badgeTone =
    harness.state === "drift" ? "warn" : harness.state === "human-action" ? "act" : "bad";
  const badgeLabel =
    harness.state === "drift"
      ? isSelf
        ? "You edited this"
        : "Edited on that machine"
      : harness.state === "human-action"
        ? "Needs you"
        : "Update failed";

  const handleResolve = (mode: HarnessIssueResolution) => {
    setModalOpen(false);
    onResolve?.(machineId, harness.id, mode);
    onClose();
  };

  const renderFileTabs = (maxChars: number) =>
    diffFiles.length > 1 ? (
      <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Conflicting files">
        {diffFiles.map((file, idx) => {
          const active = idx === activeFileIdx;
          const fStats = countDiffStats(file);
          return (
            <button
              key={file.fullPath}
              type="button"
              role="tab"
              aria-selected={active}
              title={file.fullPath}
              onClick={() => setSelectedFileIdx(idx)}
              className={cn(
                "relative inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 font-mono text-xs transition-colors after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                active
                  ? "border-warn/55 bg-warn/12 text-foreground"
                  : "border-border bg-background/60 text-muted-foreground hover:border-border-strong hover:text-foreground",
              )}
            >
              <span className="truncate">
                <bdi dir="auto">{middleTruncatePath(file.fileLabel, maxChars)}</bdi>
              </span>
              {file.binary ? (
                <span className="shrink-0 rounded bg-raised px-1.5 py-px text-xs text-muted-foreground">Binary</span>
              ) : (
                <span className="shrink-0 tabular-nums">
                  <span className="text-ok">+{NUM_FMT.format(fStats.added)}</span>{" "}
                  <span className="text-bad">-{NUM_FMT.format(fStats.removed)}</span>
                </span>
              )}
            </button>
          );
        })}
      </div>
    ) : null;

  return (
    <>
      <aside
        ref={asideRef}
        aria-label={`${HARNESS_NAMES[harness.id]} issue inspector`}
        className={cn(
          "z-20 flex h-full shrink-0 flex-col border-l border-border bg-panel",
          isDrift ? "w-full max-w-[460px] sm:w-[460px]" : "w-full max-w-96 sm:w-96",
        )}
      >
        <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <HarnessLogo id={harness.id} size="md" />
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-1.5">
                <h2 className="truncate text-sm font-semibold text-foreground">{HARNESS_NAMES[harness.id]}</h2>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                  <StatusMark kind={badgeTone} className="size-3 shrink-0" />
                  {badgeLabel}
                </span>
              </div>
              <p className="truncate text-xs text-muted-foreground">
                <bdi dir="auto">{machineName}</bdi>
                {issue.editedAgo ? ` · ${issue.editedAgo}` : ""}
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            onClick={onClose}
            aria-label="Close issue inspector"
            className="size-10 shrink-0 pointer-coarse:size-11"
          >
            <X className="size-4" />
          </Button>
        </div>

        <div className="grid min-h-0 flex-1 content-start gap-3.5 overflow-y-auto p-4">
          <section className="grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">{issue.title}</h3>
              {isMultiFile && (
                <span className="shrink-0 rounded bg-raised px-2 py-0.5 text-xs text-muted-foreground tabular-nums">
                  {NUM_FMT.format(diffFiles.length)} files
                </span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-pretty text-muted-foreground">{issue.summary}</p>
            <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-background/70 px-2.5 py-1.5">
              <span className="min-w-0 truncate" title={displayPath}>
                <Mono className="text-xs text-foreground">
                  <bdi dir="auto">{middleTruncatePath(displayPath, 48)}</bdi>
                </Mono>
              </span>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label="Copy path"
                title="Copy path"
                onClick={() => copyPath(displayPath)}
                className="relative size-7 shrink-0 text-muted-foreground after:absolute after:-inset-1.5 pointer-coarse:after:-inset-2 hover:text-foreground"
              >
                <Copy className="size-3.5" />
              </Button>
            </div>
          </section>

          {isDrift && activeFile ? (
            <section className="grid gap-2.5">
              {renderFileTabs(30)}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {!activeFile.binary && (
                    <div
                      className="inline-flex items-center rounded-md border border-border bg-background/70 p-0.5 text-xs"
                      role="group"
                      aria-label="Diff layout"
                    >
                      <button
                        type="button"
                        aria-pressed={diffMode === "unified"}
                        onClick={() => setDiffMode("unified")}
                        className={cn(
                          "relative min-h-7 cursor-pointer rounded px-2.5 py-1 font-medium transition-colors after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                          diffMode === "unified"
                            ? "bg-raised text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        Unified
                      </button>
                      <button
                        type="button"
                        aria-pressed={diffMode === "split"}
                        onClick={() => setDiffMode("split")}
                        className={cn(
                          "relative min-h-7 cursor-pointer rounded px-2.5 py-1 font-medium transition-colors after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                          diffMode === "split"
                            ? "bg-raised text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        Split
                      </button>
                    </div>
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    aria-label="Expand diff view"
                    title="Open full-width diff"
                    onClick={() => setModalOpen(true)}
                    className="relative min-h-7 shrink-0 after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2"
                  >
                    <CornersOut className="size-3.5" />
                    Expand
                  </Button>
                </div>
                {!activeFile.binary && (
                  <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
                    <span className="text-ok">+{NUM_FMT.format(activeStats.added)} local</span>
                    <span className="text-faint">·</span>
                    <span className="text-bad">-{NUM_FMT.format(activeStats.removed)} profile</span>
                  </div>
                )}
              </div>

              <DiffViewer
                file={activeFile}
                fileIdx={activeFileIdx}
                diffMode={diffMode}
                machineName={machineName}
                latestRevision={latestRevision}
                expandedHunks={expandedHunks}
                onToggleHunk={toggleHunk}
                showAll={Boolean(showAllByFile[activeFileIdx])}
                onShowAll={showAllCurrentFile}
                initialLimit={COMPACT_DIFF_LINE_LIMIT}
              />
            </section>
          ) : (
            issue.facts && (
              <section className="grid gap-1.5 rounded-lg border border-border bg-background/70 p-3 text-xs">
                {issue.facts.map((f) => (
                  <div key={f.label} className="flex min-w-0 items-baseline justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">{f.label}</span>
                    <span className="min-w-0 text-right break-words text-foreground">{f.value}</span>
                  </div>
                ))}
              </section>
            )
          )}
        </div>

        {/* Equal-weight Canonfig action buttons */}
        {onResolve && (
          <div className="border-t border-border bg-background/40 px-4 py-3">
            {isDrift ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="lg"
                  variant="default"
                  onMouseEnter={() => setPreviewTarget(asideRef.current, "keep-local")}
                  onMouseLeave={() => setPreviewTarget(asideRef.current, null)}
                  onFocus={() => setPreviewTarget(asideRef.current, "keep-local")}
                  onBlur={() => setPreviewTarget(asideRef.current, null)}
                  onClick={() => handleResolve("keep-local")}
                  className="min-w-0 flex-1"
                >
                  <Check className="size-4" />
                  {keepLocalLabel}
                </Button>
                <Button
                  type="button"
                  size="lg"
                  variant="default"
                  onMouseEnter={() => setPreviewTarget(asideRef.current, "use-profile")}
                  onMouseLeave={() => setPreviewTarget(asideRef.current, null)}
                  onFocus={() => setPreviewTarget(asideRef.current, "use-profile")}
                  onBlur={() => setPreviewTarget(asideRef.current, null)}
                  onClick={() => handleResolve("use-profile")}
                  className="min-w-0 flex-1"
                >
                  <ArrowCounterClockwise className="size-4" />
                  Use profile ({revLabel})
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                size="lg"
                variant="default"
                onClick={() => handleResolve(harness.state === "human-action" ? "sign-in" : "retry")}
                className="w-full"
              >
                {harness.state === "human-action" ? "Complete sign-in" : "Retry sync"}
              </Button>
            )}
          </div>
        )}
      </aside>

      {isDrift && activeFile && (
        <Dialog open={modalOpen} onOpenChange={setModalOpen}>
          <DialogContent
            showCloseButton={false}
            className="flex h-[88vh] max-h-[88vh] w-[min(94vw,1120px)] max-w-[min(94vw,1120px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(94vw,1120px)]"
          >
            <div ref={modalBodyRef} className="flex min-h-0 flex-1 flex-col">
              <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-3.5">
                <div className="flex min-w-0 items-center gap-3">
                  <HarnessLogo id={harness.id} size="md" />
                  <div className="min-w-0">
                    <DialogTitle className="truncate text-sm font-semibold text-foreground">
                      {HARNESS_NAMES[harness.id]} · {issue.title}
                    </DialogTitle>
                    <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground" title={displayPath}>
                      <bdi dir="auto">{middleTruncatePath(displayPath, 88)}</bdi>
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {!activeFile.binary && (
                    <div
                      className="inline-flex items-center rounded-md border border-border bg-background/70 p-0.5 text-xs"
                      role="group"
                      aria-label="Expanded diff layout"
                    >
                      <button
                        type="button"
                        aria-pressed={diffMode === "unified"}
                        onClick={() => setDiffMode("unified")}
                        className={cn(
                          "relative min-h-7 cursor-pointer rounded px-2.5 py-1 font-medium transition-colors after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                          diffMode === "unified"
                            ? "bg-raised text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        Unified
                      </button>
                      <button
                        type="button"
                        aria-pressed={diffMode === "split"}
                        onClick={() => setDiffMode("split")}
                        className={cn(
                          "relative min-h-7 cursor-pointer rounded px-2.5 py-1 font-medium transition-colors after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                          diffMode === "split"
                            ? "bg-raised text-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        Split
                      </button>
                    </div>
                  )}
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Close expanded diff"
                    onClick={() => setModalOpen(false)}
                    className="size-10 pointer-coarse:size-11"
                  >
                    <X className="size-4" />
                  </Button>
                </div>
              </div>

              {diffFiles.length > 1 && (
                <div className="border-b border-border/80 bg-background/35 px-5 py-2.5">{renderFileTabs(46)}</div>
              )}

              <div className="min-h-0 flex-1 overflow-y-auto p-5">
                <DiffViewer
                  file={activeFile}
                  fileIdx={activeFileIdx}
                  diffMode={diffMode}
                  machineName={machineName}
                  latestRevision={latestRevision}
                  expandedHunks={expandedHunks}
                  onToggleHunk={toggleHunk}
                  showAll={Boolean(showAllByFile[activeFileIdx])}
                  onShowAll={showAllCurrentFile}
                  initialLimit={MODAL_DIFF_LINE_LIMIT}
                  wide
                />
              </div>

              {onResolve && (
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-background/40 px-5 py-3">
                  <Button
                    type="button"
                    size="lg"
                    variant="default"
                    onMouseEnter={() => setPreviewTarget(modalBodyRef.current, "keep-local")}
                    onMouseLeave={() => setPreviewTarget(modalBodyRef.current, null)}
                    onFocus={() => setPreviewTarget(modalBodyRef.current, "keep-local")}
                    onBlur={() => setPreviewTarget(modalBodyRef.current, null)}
                    onClick={() => handleResolve("keep-local")}
                  >
                    <Check className="size-4" />
                    {keepLocalLabel}
                  </Button>
                  <Button
                    type="button"
                    size="lg"
                    variant="default"
                    onMouseEnter={() => setPreviewTarget(modalBodyRef.current, "use-profile")}
                    onMouseLeave={() => setPreviewTarget(modalBodyRef.current, null)}
                    onFocus={() => setPreviewTarget(modalBodyRef.current, "use-profile")}
                    onBlur={() => setPreviewTarget(modalBodyRef.current, null)}
                    onClick={() => handleResolve("use-profile")}
                  >
                    <ArrowCounterClockwise className="size-4" />
                    Use profile ({revLabel})
                  </Button>
                </div>
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
