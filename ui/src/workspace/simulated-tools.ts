// The demo's tool check: reads the pins in the demo tools' install commands and answers from made-up registry
// versions, in the shape /api/profile/tools/check returns, so the same dialog renders live and demo data.
import { useState } from "react";
import type { Resource } from "@/shared/data";
import { toolVerificationWarning, type ToolRecipeCheck, type ToolUpdateReport } from "../../../src/domain/recipe-versions";
import type { ProfileSlice } from "./workspace-types";

type Answer = Pick<ToolRecipeCheck, "latest" | "status" | "breaking" | "detail">;

/** Packages behind their registry until their pin reaches `latest`. */
const NEWER = new Map<string, Answer & { latest: string }>([
  ["@biomejs/biome", { latest: "2.3.8", status: "outdated", breaking: false, detail: null }],
  ["typescript", { latest: "6.0.2", status: "held", breaking: true, detail: "versionPolicy is exact, so this pin changes only when you name the tool." }],
]);
const PLATFORMS = ["macOS", "Linux", "Windows"];
const INSTALL = /^(npm|brew|apt|winget) install (?:-g )?(@?[^@\s]+)(?:@(\S+))?$/u;

function answer(method: string, name: string, pinned: string | undefined): Answer {
  const manual = (detail: string): Answer => ({ latest: null, status: "manual", breaking: false, detail });
  if (method === "apt") return manual("The newest apt version depends on each machine's repositories.");
  if (method === "winget") return manual("winget has no version lookup that works on every platform.");
  if (pinned === undefined) return manual("The recipe pins no version.");
  const newer = NEWER.get(name);
  return newer && newer.latest !== pinned ? newer : { latest: pinned, status: "current", breaking: false, detail: null };
}

function checkPins(resources: readonly Resource[]): ToolUpdateReport {
  const recipes = resources.filter(({ category, change }) => category === "tools" && change !== "removed").flatMap(({ id, detail }) =>
    PLATFORMS.flatMap((platform, index): ToolRecipeCheck[] => {
      const install = INSTALL.exec(detail[platform] ?? "");
      if (!install) return [];
      const [, method, name, pinned] = install;
      const check = answer(method, name, pinned);
      const verificationWarning = toolVerificationWarning(check.status, pinned, detail["verify.expectContains"]);
      return [{ tool: id.slice("tools/".length), index, platform: platform.toLowerCase(), method, package: name, pinned: pinned ?? null, ...check, verificationWarning }];
    }));
  return { digest: "demo", applied: false, recipes };
}

/** Writes each checked recipe's newest version into its install command and leaves the tool unpublished. */
function raisePins(resources: Resource[], recipes: readonly ToolRecipeCheck[]): Resource[] {
  return resources.map((resource) => {
    const raised = recipes.filter(({ tool }) => resource.id === `tools/${tool}`);
    if (raised.length === 0) return resource;
    const detail = { ...resource.detail };
    for (const { index, package: name, latest } of raised) detail[PLATFORMS[index]] = `npm install -g ${name}@${latest}`;
    return { ...resource, detail, change: resource.change ?? "modified" };
  });
}

export function useSimulatedToolUpdates(readResources: () => Resource[], setResources: ProfileSlice["setResources"], later: (fn: () => void, ms: number) => void): ProfileSlice["toolUpdates"] {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<ToolUpdateReport | null>(null);
  return {
    busy, error: null, report,
    check: () => {
      setBusy(true); setReport(null);
      later(() => { setReport(checkPins(readResources())); setBusy(false); }, 700);
    },
    raise: async (_digest, recipes) => {
      setResources((previous) => raisePins(previous, recipes));
      setReport(null);
      return true;
    },
  };
}
