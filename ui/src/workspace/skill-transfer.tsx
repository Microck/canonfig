import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { LocalItem } from "@/shared/metadata";
import { GuiSkillImport, GuiSkillTransfer, profileEndpoints } from "../../../src/gui/contract/profile";
import { useWorkspace } from "./store";

const messages = {
  unavailable: "No applied shared copy is available. Sync after publication, then check again.",
  "mirror-drift": "The mirror differs from the last sync. Resolve the drift before removing anything.",
  shadowed: "The files match, but removing the local copy would reactivate an older edit. Review it in Shield under Changed on this machine first.",
  matches: "All files match the applied shared copy. You can remove the local copy separately.",
  different: "The copies differ. Keep your local edits until you resolve the differences.",
};

export function LocalSkillTransfer({ item, dirty }: { item: LocalItem; dirty: boolean }) {
  const ws = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const name = item.id.slice("skills/".length);
  async function check(exporting: boolean) {
    setBusy(true);
    try {
      if (!ws.enrollmentBackend) {
        const shared = ws.resources.find((entry) => entry.id === item.id && !entry.change);
        const comparison = !shared ? "unavailable"
          : shared.detail.Body !== item.detail?.Body || shared.detail.Description !== item.detail?.Description ? "different"
          : ws.shield.data?.changes.some((change) => change.item === item.id && change.state === "shadowed") ? "shadowed" : "matches";
        setMessage(exporting ? "This demo prepared one skill for review. No files were downloaded." : messages[comparison]);
        return;
      }
      const result = await ws.enrollmentBackend.request(profileEndpoints.localSkill, GuiSkillTransfer, new AbortController().signal, {
        method: "POST", body: { name, exporting },
      });
      if (result.transfer !== undefined) {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([result.transfer], { type: "application/json" }));
        link.download = `${name}.skill.json`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        setMessage("Send the file privately to the Source operator for review. Nothing was published.");
      } else {
        setMessage([messages[result.comparison], result.revision].filter(Boolean).join(" "));
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not read the skill.");
    } finally { setBusy(false); }
  }
  return <section className="space-y-2 text-sm">
    <p>This skill stays on this machine. Sharing requires separate Source review and publication.</p>
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" size="sm" disabled={busy || dirty} onClick={() => void check(true)}>Export skill</Button>
      {ws.role === "follower" && <Button type="button" variant="outline" size="sm" disabled={busy || dirty} onClick={() => void check(false)}>Compare shared copy</Button>}
    </div>
    <p role="status" className="break-all text-muted-foreground">{dirty ? "Save your edits first." : message}</p>
  </section>;
}

type Review = { transfer: string; report: typeof GuiSkillImport.Type };

export function SkillImportButton() {
  const ws = useWorkspace();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const sample = ws.local.find((entry) => entry.category === "skills");
  async function preview(file?: File) {
    setBusy(true);
    setError("");
    setReview(null);
    try {
      if (ws.enrollmentBackend && file) {
        if (file.size > 16 * 1024 * 1024) throw new Error("The skill transfer exceeds 16 MiB.");
        const transfer = await file.text();
        const report = await ws.enrollmentBackend.request(profileEndpoints.importSkill, GuiSkillImport, new AbortController().signal, {
          method: "POST", body: { transfer },
        });
        setReview({ transfer, report });
      } else if (sample) {
        const path = sample.id;
        const transfer = JSON.stringify(sample.detail, null, 2);
        setReview({ transfer, report: {
          path, reviewDigest: "Demo preview", applied: false, warning: null,
          files: [{ path: `${path}/SKILL.md`, bytes: new TextEncoder().encode(transfer).length, executable: false }],
          scope: "Followers receive the skill only after publication and sync.",
          conflict: ws.resources.some((item) => item.id === path) ? `${path} already exists. Import never replaces a Source skill.` : null,
        } });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not preview the skill.");
    } finally { setBusy(false); }
  }
  async function apply({ transfer, report }: Review) {
    setBusy(true);
    try {
      if (ws.enrollmentBackend) {
        await ws.enrollmentBackend.request(profileEndpoints.importSkill, GuiSkillImport, new AbortController().signal, {
          method: "POST", body: { transfer, reviewedDigest: report.reviewDigest },
        });
        ws.profileLive?.reload();
      } else if (sample) {
        const { id, path, summary, detail } = sample;
        ws.setResources((items) => [...items, { id, path, summary, category: "skills", groups: [], change: "added", detail: detail ?? {} }]);
      }
      setOpen(false);
      toast.success(`Imported ${report.path}`, { description: "Review all unpublished changes before publishing." });
    } catch (cause) {
      setReview(null);
      setError(cause instanceof Error ? cause.message : "Could not import the skill. Review it again.");
    } finally { setBusy(false); }
  }
  return <>
    <Button size="sm" variant="outline" disabled={!ws.capabilities.profileWrite || ws.profileLive?.busy} onClick={() => { setOpen(true); setReview(null); setError(""); }}>Import skill</Button>
    <Dialog open={open} onOpenChange={(value) => { if (!busy) setOpen(value); }}>
      <DialogContent className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import one skill</DialogTitle>
          <DialogDescription>Review the files and scripts before adding them to the Canonical Folder. Import leaves the skill unpublished.</DialogDescription>
        </DialogHeader>
        {ws.enrollmentBackend
          ? <Input key={error} aria-label="Skill transfer" type="file" accept=".json" disabled={busy} onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void preview(file);
          }} />
          : <Button variant="outline" disabled={!sample} onClick={() => void preview()}>Preview {sample?.id} from the demo Follower</Button>}
        {error && <p role="alert" className="text-sm text-bad">{error}</p>}
        {review && <section className="grid min-w-0 gap-2 text-sm">
          {review.report.files.map((file) => <p key={file.path} className="break-all">{file.path} · {file.bytes} bytes{file.executable && " · executable"}</p>)}
          <details><summary className="cursor-pointer">Transfer contents</summary><pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all">{review.transfer}</pre></details>
          <code className="break-all text-muted-foreground">{review.report.reviewDigest}</code>
          <p>{review.report.scope}</p>
          {review.report.warning && <p>{review.report.warning}</p>}
          {review.report.conflict && <p role="alert" className="text-bad">{review.report.conflict}</p>}
        </section>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
          <Button disabled={busy || !review || !!review.report.conflict} onClick={() => { if (review) void apply(review); }}>Add unpublished skill</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
