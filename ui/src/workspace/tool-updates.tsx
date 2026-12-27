// Compares the versions pinned under `tools` in canonfig.jsonc with their registries, then raises the ticked pins.
import { useState } from "react";
import { toast } from "sonner";
import { WarningCircle } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CliText, Mono } from "@/shared/shared";
import type { ToolRecipeCheck, ToolUpdateReport } from "../../../src/domain/recipe-versions";
import { useDialogReturnFocus } from "./kit";
import { useWorkspace } from "./store";

const raisable = (recipe: ToolRecipeCheck) => recipe.status === "outdated" || recipe.status === "held";
/** The shared Button is 32px tall; DESIGN.md asks for 40px, and 44px for touch. */
const TARGET = "h-10 pointer-coarse:h-11";
const pins = (count: number) => `${count} ${count === 1 ? "pin" : "pins"}`;

/** Joins recipes whose text is the same, so one version pinned on three platforms reads as one line. */
function joined(recipes: readonly ToolRecipeCheck[], text: (recipe: ToolRecipeCheck) => string | undefined, member: (recipe: ToolRecipeCheck) => string) {
  const groups = new Map<string, Set<string>>();
  for (const recipe of recipes) {
    const key = text(recipe);
    if (key === undefined) continue;
    const members = groups.get(key) ?? new Set<string>();
    members.add(member(recipe));
    groups.set(key, members);
  }
  return [...groups].map(([key, members]) => ({ key, members: [...members].join(", ") }));
}

export function ToolUpdatesDialog({ open, onOpenChange, onReturnFocus }: { open: boolean; onOpenChange: (open: boolean) => void; onReturnFocus: () => void }) {
  const updates = useWorkspace().toolUpdates;
  const focus = useDialogReturnFocus(onReturnFocus);
  const report = updates.report;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!updates.busy) onOpenChange(next); }}>
      {open && <DialogContent className="sm:max-w-2xl" {...focus}>
        <DialogHeader>
          <DialogTitle>Tool updates</DialogTitle>
          <DialogDescription>Updates change the versions in canonfig.jsonc and stay on this Source until you publish.</DialogDescription>
        </DialogHeader>
        {updates.error && <p role="alert" className="flex items-start gap-2 text-sm text-bad"><WarningCircle className="mt-0.5 size-4 shrink-0" /><span className="whitespace-pre-wrap [overflow-wrap:anywhere]"><CliText>{updates.error.message}</CliText></span></p>}
        {report ? <ToolReview key={report.digest} report={report} onClose={() => onOpenChange(false)} /> : <>
          <p aria-live="polite" className="text-sm text-muted-foreground">{updates.busy ? "Checking the registries…" : "The tools were not checked."}</p>
          <DialogFooter>
            <Button type="button" className={TARGET} variant="ghost" disabled={updates.busy} onClick={() => onOpenChange(false)}>Close</Button>
            <Button type="button" className={TARGET} variant="secondary" disabled={updates.busy} onClick={updates.check}>Check again</Button>
          </DialogFooter>
        </>}
      </DialogContent>}
    </Dialog>
  );
}

function ToolReview({ report, onClose }: { report: ToolUpdateReport; onClose: () => void }) {
  const updates = useWorkspace().toolUpdates;
  const behindRecipes = report.recipes.filter(raisable);
  const behind = [...new Set(behindRecipes.map(({ tool }) => tool))].map((tool) => ({ tool, recipes: behindRecipes.filter((recipe) => recipe.tool === tool) }));
  // An exact pin was chosen on purpose, so its tool starts unticked.
  const [selected, setSelected] = useState(() => new Set(behind.filter(({ recipes }) => recipes.every(({ status }) => status === "outdated")).map(({ tool }) => tool)));
  const chosen = behindRecipes.filter(({ tool }) => selected.has(tool));
  const unknown = report.recipes.filter(({ status }) => status === "unanswered");
  const manual = report.recipes.filter(({ status }) => status === "manual");
  const current = report.recipes.filter(({ status }) => status === "current").length;
  return <>
    {/* A large folder pins many tools; the list scrolls so the title and buttons stay on screen. */}
    <div className="-mx-4 grid max-h-[min(55vh,480px)] gap-3 overflow-y-auto overscroll-contain border-t border-border px-4 pt-3" aria-live="polite">
      {behind.length > 0 && <fieldset disabled={updates.busy} className="grid">
        <legend className="mb-1 text-sm font-medium">Newer versions</legend>
        {behind.map(({ tool, recipes }) => <label key={tool} className="flex min-h-10 cursor-pointer items-start gap-2 border-t border-border py-2 text-sm pointer-coarse:min-h-11">
          <Checkbox className="mt-0.5" checked={selected.has(tool)} onCheckedChange={(checked) => setSelected((previous) => { const next = new Set(previous); if (checked === true) next.add(tool); else next.delete(tool); return next; })} />
          <span className="grid min-w-0 gap-0.5">
            <Mono className="break-all font-medium">{tool}</Mono>
            {joined(recipes, ({ pinned, latest, breaking, status }) => `${pinned} → ${latest}${breaking ? ". May break things" : ""}${status === "held" ? ". Pinned to an exact version" : ""}`, ({ platform }) => platform)
              .map(({ key, members }) => <span key={key} className="text-muted-foreground">{key} <span className="text-faint">({members})</span></span>)}
            {joined(recipes, ({ verificationWarning }) => verificationWarning, ({ platform }) => platform)
              .map(({ key, members }) => <span key={key} className="text-warn">{key} <span className="text-muted-foreground">({members})</span></span>)}
          </span>
        </label>)}
      </fieldset>}
      {unknown.length > 0 && <section className="grid gap-1 text-sm">
        <h3 className="font-medium">Not known</h3>
        {joined(unknown, ({ detail }) => detail ?? "", ({ tool }) => tool).map(({ key, members }) => <p key={key} className="text-warn">{key} <span className="text-muted-foreground">{members}</span></p>)}
      </section>}
      {manual.length > 0 && <section className="grid gap-1 text-sm">
        <h3 className="font-medium">Check by hand</h3>
        {joined(manual, ({ detail }) => detail ?? "", ({ tool }) => tool).map(({ key, members }) => <p key={key} className="text-muted-foreground">{key} <span className="text-faint">{members}</span></p>)}
      </section>}
      <p className="text-sm text-muted-foreground">{current} of {report.recipes.length} recipes are up to date.</p>
    </div>
    <DialogFooter>
      <Button type="button" className={TARGET} variant="ghost" disabled={updates.busy} onClick={onClose}>Close</Button>
      <Button type="button" className={TARGET} variant="outline" disabled={updates.busy} onClick={updates.check}>Check again</Button>
      {behind.length > 0 && <Button type="button" className={TARGET} variant="primary" disabled={updates.busy || chosen.length === 0} onClick={async () => {
        if (!await updates.raise(report.digest, chosen)) return;
        onClose();
        toast.success(`Raised ${pins(chosen.length)}`, {
          description: chosen.some(({ verificationWarning }) => verificationWarning)
            ? "Review the unchanged verify.expectContains checks in canonfig.jsonc before publishing."
            : "Publish to send the new versions to your machines.",
        });
      }}>{updates.busy ? "Raising…" : `Raise ${pins(chosen.length)}`}</Button>}
    </DialogFooter>
  </>;
}
