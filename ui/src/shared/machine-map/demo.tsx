// The machine map alone, full size, with simulated data for screenshots and review.
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { MachineMap } from "./map-view";
import { demoFollowerHarnesses, followerSelf, followers, harnesses as seedHarnesses, machine, revisions } from "../data";
import { SOURCE_ID, type MapRole } from "./model";
import type { MachineHarnessSet } from "./harnesses";

// By default the laptop is mid-run so every edge style shows at once.
const DEMO_SYNCING = ["f_8c21"];

export function MachineMapDemo({
  role,
  publishing = false,
  syncing = DEMO_SYNCING,
  customize = null,
}: {
  role: MapRole;
  publishing?: boolean;
  syncing?: readonly string[];
  /** Machine whose Customize sheet starts open; the demo drives the sheet as a host panel would. */
  customize?: string | null;
}) {
  const [customizeId, setCustomizeId] = useState(customize);
  const selfId = followers.find((follower) => follower.name === followerSelf.name)?.id;
  const harnessesByMachine = useMemo<Record<string, MachineHarnessSet>>(() => {
    const sourceRows = seedHarnesses
      .filter((h) => h.listed || h.installed || h.excluded)
      .map((h) => ({ ...h, preserveMcp: false }));
    const out: Record<string, MachineHarnessSet> = {
      [SOURCE_ID]: { harnesses: sourceRows, localEditable: role === "source" },
    };
    for (const f of followers) {
      out[f.id] = {
        harnesses: demoFollowerHarnesses[f.id],
        localEditable: role === "follower" && f.id === selfId,
      };
    }
    return out;
  }, [role, selfId]);

  return (
    <div className="dark flex h-svh flex-col gap-3 bg-canvas p-3 text-foreground">
      <header className="flex items-baseline gap-2 px-1">
        <h1 className="font-medium">Machines</h1>
        <span className="text-sm text-faint">{role === "source" ? "Source view" : "Follower view"}</span>
      </header>
      <MachineMap
        role={role}
        source={machine}
        followers={followers}
        latestRevision={revisions[0].sequence}
        selfId={selfId}
        syncing={syncing}
        publishing={publishing}
        customizeId={customizeId}
        onCustomizeChange={setCustomizeId}
        harnessesByMachine={harnessesByMachine}
        className="flex-1"
        onOpenMachine={(id) => toast(`Open machine ${id}`)}
        onInvite={() => toast("Invite a follower")}
      />
    </div>
  );
}
