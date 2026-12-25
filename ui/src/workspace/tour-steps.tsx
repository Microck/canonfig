// The tour: four stops per role, the most a tour can have before most people
// drop out (Chameleon 2025 benchmark). It covers only what a first-time user
// needs to find on day one; everything else is learned in place (page tips) or
// by doing (Get started).
//
// Chapters are the longer, opt-in guide: "Take the tour" lists them after the
// short tour. Each covers one area in 3-5 stops, so no single run outlasts the
// same benchmark, and together they visit every page of the role. Every stop
// declares its own page and points at a control that is there in
// the default demo state at desktop and phone widths; a stop whose control is
// missing in some state (Publish with nothing to publish) is skipped by the
// engine. Copy follows the glossary as the UI words it: Source, follower,
// profile, revision, Local settings.
import type { TourStep } from "@/tour/tour";
import type { MachinesMode, ProfileTab } from "./routes";
import type { View, Workspace } from "./store";

export type WorkspaceTourStep = Omit<TourStep, "before" | "action"> & {
  action?: { label: string; run: (current: Workspace) => void };
} & (
  // A sidebar spotlight stays on the current page and uses the sidebar's target.
  | { sidebar: View; route?: never; target?: never; selector?: never }
  | { sidebar?: never; route?: { view: View; profileTab?: ProfileTab; machinesMode?: MachinesMode } }
);

export function tourChapterPages(chapter: TourChapter): View[] {
  return [...new Set(chapter.steps.flatMap(({ route, sidebar }) => {
    const page = sidebar ?? route?.view;
    return page === undefined ? [] : [page];
  }))];
}

/** One entry in the tour picker: the short tour ("quick") or a chapter. */
export interface TourChapter {
  id: string;
  title: string;
  /** One line in the picker saying what the chapter covers. */
  summary: string;
  steps: WorkspaceTourStep[];
}

/**
 * The picker's entries for this role, short tour first. Each chapter's last stop offers the
 * next chapter, so the chapters can be read straight through or one at a time.
 */
export function tourChapters(ws: Workspace): TourChapter[] {
  const quick: TourChapter = {
    id: "quick",
    title: "Quick tour",
    summary: ws.role === "source" ? "Your Source, the profile, your machines and what to do next." : "This machine, Sync, Local settings and what to do next.",
    steps: tourSteps(ws),
  };
  const chapters = ws.capabilities.simulatedTelemetry
    ? ws.role === "source" ? sourceChapters() : followerChapters()
    : ws.role === "follower" ? [agentsChapter()] : [];
  const linked = chapters.map((chapter, i): TourChapter => {
    const next = chapters[i + 1];
    if (!next) return chapter;
    const last = chapter.steps[chapter.steps.length - 1];
    return { ...chapter, steps: [...chapter.steps.slice(0, -1), { ...last, action: { label: "Next chapter", run: (current) => current.startTour(next.id) } }] };
  });
  return [quick, ...linked];
}

function tourSteps(ws: Workspace): WorkspaceTourStep[] {
  const checklist = ws.capabilities.simulatedTelemetry && !ws.getStartedHidden;
  const handOver: WorkspaceTourStep = {
    target: checklist ? ["get-started"] : undefined,
    title: "Your next steps",
    body: checklist
      ? "After the tour, Get started shows your next task on Overview. Each task is checked off when you finish it."
      : ws.role === "source"
        ? "After the tour, open Profile to review what you want to share. Publish a revision when you're ready."
        : "After the tour, open Sync and check for updates. Review the changes before you apply them.",
    route: { view: "overview" },
  };

  if (ws.role === "source")
    return [
      {
        target: ["machine"],
        title: "This is your Source",
        body: `${ws.machineName} holds the one true copy of your setup. Your other machines copy it from here.`,
      },
      {
        sidebar: "profile",
        title: "Profile: what gets synced",
        body: "Your Canonfig folder: instructions, rules, skills, MCP servers, settings and tools. Nothing reaches another machine until you publish.",
      },
      {
        sidebar: "machines",
        title: "Machines",
        body: ws.capabilities.simulatedTelemetry
          ? "Every machine on one map: who's up to date, why not, and where to add a new one."
          : "See the enrolled machines and their groups. The Source does not report their sync health.",
      },
      handOver,
    ];

  return [
    {
      target: ["machine"],
      title: ws.capabilities.simulatedTelemetry ? "This machine follows atlas" : "This machine follows a Source",
      body: ws.capabilities.simulatedTelemetry
        ? `${ws.machineName} copies its setup from atlas. You change the setup there, not here.`
        : `${ws.machineName} copies its setup from its enrolled Source. You change the shared setup there, not here.`,
    },
    {
      sidebar: "sync",
      title: "Sync: get the latest",
      body: "See exactly what an update would change here, then apply it.",
    },
    {
      sidebar: "local",
      title: "Items only this machine has",
      body: "Local settings lets you add items just for this machine and choose which apps Canonfig manages here.",
    },
    handOver,
  ];
}

/** The Agent policy page exists only on a Follower, where runs call the agent. */
function agentsChapter(): TourChapter {
  return {
    id: "agents",
    title: "AI agents",
    summary: "When an AI agent may help, and what it may change.",
    steps: [
      {
        target: ["agent-mode"],
        title: "When an agent may help",
        body: "Deterministic only never calls an agent. Agent proposes lets an agent draft fixes, and Agent applies lets it make them within the bounds below.",
        route: { view: "agent" },
      },
      {
        target: ["agent-harness"],
        title: "Which agent runs",
        body: "The selected command runs for each job. It can be codex, claude or a custom command.",
        route: { view: "agent" },
      },
      {
        target: ["agent-paths"],
        title: "Where the agent may write",
        body: "The agent can write only in these folders; everything else is read-only to it. Save policy keeps your changes.",
        route: { view: "agent" },
      },
    ],
  };
}

const healthCheck: WorkspaceTourStep = {
  target: ["doctor-results"],
  title: "Health check",
  body: "A health check tests whether this machine can run Canonfig. It reports problems without changing your setup.",
  route: { view: "doctor" },
};

function sourceChapters(): TourChapter[] {
  return [
    {
      id: "source",
      title: "Your Source",
      summary: "What the Overview says about your profile and machines.",
      steps: [
        {
          target: ["overview-head"],
          title: "Where things stand",
          body: "This band says whether your machines have everything you published, and what you haven't published yet.",
          route: { view: "overview" },
        },
        {
          target: ["overview-pending"],
          title: "Unpublished changes",
          body: "Your profile edits collect here until you publish them. Each change opens its details.",
          route: { view: "overview" },
        },
        {
          target: ["overview-behind"],
          title: "Machines that are behind",
          body: "Each machine that isn't up to date says why. What to do shows how to fix it.",
          route: { view: "overview" },
        },
        {
          target: ["overview-grid"],
          title: "Each item on each machine",
          body: "Each square is one item on one machine. Solid is up to date, striped needs attention, and dotted isn't applied yet.",
          route: { view: "overview" },
        },
        {
          target: ["overview-this-machine"],
          title: "This machine",
          body: "Here you can see whether the Source service is running, review health checks and find local sync, managed apps and backups.",
          route: { view: "overview" },
        },
      ],
    },
    {
      id: "profile",
      title: "Profile",
      summary: "What every machine gets, and how to add to it.",
      steps: [
        {
          target: ["profile-items"],
          title: "What your machines get",
          body: "Each item is a file in ~/.canonfig or an entry in its canonfig.jsonc: instructions, rules, skills, agents, commands, MCP servers, hooks, settings and tools. A letter beside an item marks a change machines don't have yet. A skill that came from a Git repository can follow it: the skill’s details include an update check.",
          route: { view: "profile" },
        },
        {
          target: ["profile-folder"],
          title: "The Canonfig folder",
          body: "~/.canonfig holds the profile. Canonfig writes your edits into its files and keeps the comments in canonfig.jsonc, and your own edits to the folder show up here.",
          route: { view: "profile" },
        },
        {
          target: ["profile-harnesses"],
          title: "Harnesses",
          body: "Selected harnesses receive the shared configuration. Each machine manages the listed ones it has installed, and can exclude any for itself.",
          route: { view: "profile", profileTab: "harnesses" },
        },
        {
          target: ["profile-groups"],
          title: "Groups",
          body: "A group adds items on top of the base profile, for machines that need more. A machine's groups come from its invitation.",
          route: { view: "profile", profileTab: "groups" },
        },
        {
          target: ["schedule-when"],
          title: "Default schedule",
          body: "New machines check for revisions at this time unless they set their own. Machines receive the saved schedule when you publish.",
          route: { view: "profile", profileTab: "defaults" },
        },
      ],
    },
    {
      id: "publishing",
      title: "Publishing and revisions",
      summary: "How changes reach your machines, and the revisions you published.",
      steps: [
        {
          target: ["revisions-next"],
          title: "Waiting to publish",
          body: "Your unpublished changes become the next revision. Your machines don't see them until you publish.",
          route: { view: "revisions" },
        },
        {
          target: ["publish"],
          title: "Publish a revision",
          body: "Canonfig records who reviewed the changes. That can be you. Machines apply the new revision at their next check.",
          route: { view: "revisions" },
        },
        {
          target: ["revisions-list"],
          title: "Every revision you published",
          body: "A revision never changes once it's published. To go back, restore the old content in the profile and publish it as a new revision.",
          route: { view: "revisions" },
        },
      ],
    },
    {
      id: "machines",
      title: "Machines",
      summary: "Each machine's state, and how to add new ones.",
      steps: [
        {
          target: ["machine-map"],
          title: "The machine map",
          body: "Each line runs from this Source to one machine. After the tour, double-clicking a machine opens its details.",
          route: { view: "machines" },
        },
        {
          target: ["map-key"],
          title: "What the lines mean",
          body: "A line's colour and style show that machine's state. The key lists only the states on the map right now.",
          route: { view: "machines" },
        },
        {
          target: ["machines-add"],
          title: "Add a machine",
          body: "Each invitation file works once. The new machine joins with it as a follower and gets its own identity.",
          route: { view: "machines" },
        },
        {
          target: ["machines-list"],
          title: "The same machines as a list",
          body: "Each row shows a machine’s revision, status and last update and opens its details.",
          route: { view: "machines", machinesMode: "list" },
        },
      ],
    },
    {
      id: "secrets",
      title: "Secrets",
      summary: "Tokens and keys, and which machines receive them.",
      steps: [
        {
          target: ["secrets-about"],
          title: "Who gets secrets",
          body: "Only machines in the canonfig:secrets group receive them. This Source keeps the values in its credential store.",
          route: { view: "secrets" },
        },
        {
          target: ["secrets-list"],
          title: "Your shared secrets",
          body: "You see names and dates, never values. A value can't be viewed again after you set it.",
          route: { view: "secrets" },
        },
        {
          target: ["secrets-set"],
          title: "Set a secret",
          body: "Each secret has a name and a value. The row menu lets you replace the value later.",
          route: { view: "secrets" },
        },
        {
          target: ["secrets-share"],
          title: "Share with more machines",
          body: "Adding a machine to the secrets group requires it to join again. Canonfig makes it a new invitation, and it receives secrets once it re-joins.",
          route: { view: "secrets" },
        },
      ],
    },
    shieldChapter(),
    {
      id: "health",
      title: "Service and health",
      summary: "The source service, setup, health check and backups.",
      steps: [
        {
          target: ["service-status"],
          title: "Source service",
          body: "Your other machines fetch revisions through this background service. This page shows whether it keeps running after you log out.",
          route: { view: "service" },
        },
        {
          target: ["setup-plan"],
          title: "Setup plan",
          body: "The plan lists what setup will do. In this demo, Simulate setup walks through the steps without changing your computer.",
          route: { view: "setup" },
        },
        healthCheck,
        {
          target: ["backups-list"],
          title: "Backups",
          body: "Each backup copies your setup to a folder, a Git repository or cloud storage. Pick one to see its copies and restore any of them.",
          route: { view: "backups" },
        },
      ],
    },
  ];
}

/** Shield is per machine and reads the same on both roles. */
function shieldChapter(): TourChapter {
  return {
    id: "shield",
    title: "Shield",
    summary: "What agents changed, and the plugins waiting for review.",
    steps: [
      {
        target: ["shield-switch"],
        title: "Shield",
        body: "Agents and installers work as usual. When one adds a skill or MCP server, or edits a skill or the instructions, the next sync saves it in your Canonfig folder and gives it to your other harnesses.",
        route: { view: "shield" },
      },
      {
        target: ["shield-log"],
        title: "What Shield caught",
        body: "The last 30 days: what sync added to your folder, and what Shield stopped. Plugins run code, so they stay off until you review them here.",
        route: { view: "shield" },
      },
      {
        target: ["shield-harnesses"],
        title: "Harnesses",
        body: "A harness without hook support can't be stopped before it installs a plugin. Sync moves the plugin here for review instead.",
        route: { view: "shield" },
      },
    ],
  };
}

function followerChapters(): TourChapter[] {
  return [
    {
      id: "machine",
      title: "This machine",
      summary: "Where this machine stands, and what it can see.",
      steps: [
        {
          target: ["overview-head"],
          title: "Where things stand",
          body: "This band says which revision this machine has, and whether a newer one is ready to review.",
          route: { view: "overview" },
        },
        {
          target: ["follower-this-machine"],
          title: "This machine at a glance",
          body: "Shows this machine's revision, next check, harnesses, local items, backups and tunnel. Each row links to its page.",
          route: { view: "overview" },
        },
        {
          target: ["follower-runs"],
          title: "Recent updates",
          body: "Lists this machine's latest updates, newest first, and how each one ended.",
          route: { view: "overview" },
        },
        {
          target: ["machine-map"],
          title: "What this machine can see",
          body: "The map shows the Source and this machine. Followers can't see each other.",
          route: { view: "machines" },
        },
      ],
    },
    {
      id: "sync",
      title: "Sync",
      summary: "What an update will change here, before it does.",
      steps: [
        {
          target: ["sync-check"],
          title: "Check for updates",
          body: "Check for updates asks the Source whether a newer revision is available. If you set a schedule, it also checks on its own.",
          route: { view: "sync" },
        },
        {
          target: ["sync-summary"],
          title: "What this update brings",
          body: "Shows the revision you're on, the one that's ready and how many changes it makes here.",
          route: { view: "sync" },
        },
        {
          target: ["sync-plan", "sync-held"],
          title: "Every change, before it happens",
          body: "Each row says what Canonfig will do, to which file, and why. Each row opens more details.",
          route: { view: "sync" },
        },
        {
          target: ["sync-held"],
          title: "Items you edited here",
          body: "In this demo, the update skips the skill you edited. The Held row explains how to keep your edit or go back to the published version.",
          route: { view: "sync" },
        },
        {
          target: ["sync-apply"],
          title: "Apply changes",
          body: "Nothing changes on this machine until you apply. Items you edited here stay as you left them.",
          route: { view: "sync" },
        },
      ],
    },
    {
      id: "schedule",
      title: "Schedule",
      summary: "When this machine updates on its own.",
      steps: [
        {
          target: ["schedule-when"],
          title: "When it updates",
          body: "Updates can follow the Source's schedule or run on days and times you choose. The system scheduler then checks for new revisions and applies them.",
          route: { view: "schedule" },
        },
        {
          target: ["schedule-next"],
          title: "Next check",
          body: "This is when the next automatic update runs. If the machine is asleep then, the update runs when it wakes up.",
          route: { view: "schedule" },
        },
        {
          target: ["schedule-save"],
          title: "Save schedule",
          body: "A new schedule starts once you save it. You can still update by hand from Sync.",
          route: { view: "schedule" },
        },
      ],
    },
    {
      id: "local",
      title: "Local settings",
      summary: "Items, harnesses and backups that are this machine's own.",
      steps: [
        {
          target: ["local-list"],
          title: "Your local folder",
          body: "Rules, skills, MCP servers and settings in ~/.canonfig/local. Canonfig adds them to what the Source publishes and never sends them to it.",
          route: { view: "local" },
        },
        {
          target: ["local-add"],
          title: "Add a local item",
          body: "A local item with the same name as a published item overrides it on this machine with a shadowing notice.",
          route: { view: "local" },
        },
        {
          target: ["local-harnesses"],
          title: "Harnesses on this machine",
          body: "Unselected harnesses are excluded on this machine. The Source's list stays as it is.",
          route: { view: "local" },
        },
        {
          target: ["local-backups"],
          title: "Backups",
          body: "Canonfig backs up a harness before it first writes there. Only this machine can turn that off.",
          route: { view: "local" },
        },
        {
          target: ["backups-before"],
          title: "Before Canonfig",
          body: "Putting one of these back restores what a harness had before Canonfig, then stops syncing that harness here.",
          route: { view: "backups" },
        },
      ],
    },
    shieldChapter(),
    {
      id: "secrets",
      title: "Secrets",
      summary: "Shared tokens and keys this machine receives.",
      steps: [
        {
          target: ["secrets-about"],
          title: "Where secrets come from",
          body: "Machines in the canonfig:secrets group receive shared secrets from the Source. Canonfig writes them straight into this machine's credential store.",
          route: { view: "secrets" },
        },
        {
          target: ["secrets-list"],
          title: "Secrets on this machine",
          body: "The list shows each name and when the Source last changed it. Values never show here.",
          route: { view: "secrets" },
        },
        {
          target: ["secrets-update"],
          title: "Update secrets",
          body: "Update secrets fetches the latest values from the Source.",
          route: { view: "secrets" },
        },
      ],
    },
    agentsChapter(),
    {
      id: "health",
      title: "Health and recovery",
      summary: "What stops updates, and how to fix it.",
      steps: [
        {
          target: ["follower-needs"],
          title: "Needs you",
          body: "Anything that stops an update shows up here, like a file you edited or a sign-in only you can do.",
          route: { view: "overview" },
        },
        healthCheck,
        {
          target: ["tunnel-status"],
          title: "SSH tunnel",
          body: "This machine opens an SSH tunnel to the Source automatically whenever it syncs, then closes it when done.",
          route: { view: "tunnel" },
        },
        {
          target: ["enrollment-stop"],
          title: "Stop syncing",
          body: "Stops updates and deletes this machine's identity. Files stay where they are.",
          route: { view: "machine" },
        },
      ],
    },
  ];
}
