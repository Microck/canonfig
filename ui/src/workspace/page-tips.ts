// First-visit tips: one card per page that has something non-obvious to
// learn, shown the first time the page opens and again from its "?" button.
// Every tip targets that "?" (`page-help` in kit PageHeader) and opens below it,
// like a popover from its trigger, as far down or across as it must go to keep
// clear of open details, header actions and the page's controls (tour.tsx placeTip).
// Pages that follow common conventions (lists, settings forms) get none, so
// the tips stay rare enough to be read.
import type { TourStep } from "@/tour/tour";
import type { View } from "./store";

/** Shield is per machine, so both roles share its tip. */
const SHIELD_TIP: TourStep = {
  target: ["page-help"],
  title: "What an approval covers",
  body: "Approving a plugin pins its exact files. If any of them change, the plugin stays off until you review it again.",
};

export const PAGE_TIPS: Record<"source" | "follower" | "unconfigured", Partial<Record<View, TourStep>>> = {
  unconfigured: {},
  source: {
    profile: {
      target: ["page-help"],
      title: "Reading this list",
      body: "Each item is a file or a canonfig.jsonc entry in ~/.canonfig. Click one to change it. A letter beside an item (A added, M modified, D removed) marks a change machines haven't received yet; it clears when you publish.",
    },
    machines: {
      target: ["page-help"],
      title: "Your machines at a glance",
      body: "The line colour shows each machine's state; hover a line to see why. Double-click a machine to open it, or use the brush to name it and pick an icon.",
    },
    shield: SHIELD_TIP,
  },
  follower: {
    sync: {
      target: ["page-help"],
      title: "Review changes before applying",
      body: "Check for updates shows what would change. If a file you edited conflicts with the update, Canonfig keeps your edit and the update can stop. Resolve the conflict before checking again.",
    },
    local: {
      target: ["page-help"],
      title: "Items only this machine has",
      body: "Everything here lives in ~/.canonfig/local and never goes to the Source. Local items automatically override published items of the same name on this machine.",
    },
    backups: {
      target: ["page-help"],
      title: "What a restore does",
      body: "Restoring puts back what a harness had before Canonfig first wrote to it, then excludes that harness on this machine so the next update leaves it alone.",
    },
    shield: SHIELD_TIP,
  },
};
