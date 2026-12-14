// Machine map nodes and interior Patchboard cables:
// one scaled room card per machine, the dashed "Add machine" slot,
// and the 1:1 native-resolution ~/.canonfig hub, harness racks, and Bezier cables inside.
import { memo, use, useCallback, useEffect, useState, type ComponentProps, type CSSProperties } from "react";
import { AnimatePresence, motion } from "motion/react";
import { BaseEdge, getBezierPath, Handle, Position, type Edge, type EdgeProps, type Node, type NodeProps } from "@xyflow/react";
import { ArrowRight, Folder, PaintBrush, Plus, X } from "@/components/icons";
import { cn, SNAP } from "@/lib/utils";
import { DitherShader, usePrefersReducedMotion } from "@/lib/dither";
import { cornerWashPaths } from "@/lib/dither/geometry";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Mono, StateLabel, StatusMark, Term } from "@/shared/shared";
import {
  HARNESS_NAMES,
  SURFACE_CATEGORIES,
  SURFACE_NAMES,
  type Follower,
  type FollowerState,
  type HarnessId,
  type SurfaceCategory,
} from "@/shared/metadata";
import { HarnessFootprintStrip, HarnessLogo } from "./harness-logo";
import {
  countDiffStats,
  effectiveSurfacesFor,
  harnessDisplayStatus,
  isHarnessManaged,
  middleTruncatePath,
  normalizeDiffFiles,
  supportedSurfacesFor,
  surfaceShortLabel,
  type MachineHarness,
} from "./harnesses";
import {
  ADD_FACE_W,
  ADD_W,
  DEVICE_ICONS,
  FACE_H,
  FACE_W,
  HUB_W,
  ICON_TILE_TINT,
  MapActionsContext,
  NODE_H,
  NODE_W,
  RACK_W,
  WORLD_SCALE,
  type ResolvedLook,
} from "./model";

const PLATFORM: Record<NonNullable<Follower["platform"]>, string> = {
  macos: "macOS",
  linux: "Linux",
  windows: "Windows",
};
const NUM_FMT = new Intl.NumberFormat();

export type MachineNodeData = {
  kind: "source" | "follower";
  hostname: string;
  endpoint?: string;
  platform: Follower["platform"] | undefined;
  look: ResolvedLook;
  revision: number | null | undefined;
  latest: number | undefined;
  /** Follower state; `null` for the Source. */
  state: FollowerState | null;
  isSelf: boolean;
  /** Work in progress: a follower's Synchronization Run, or on the Source a publish or any run. */
  active: boolean;
  /** Source only: a new Profile Revision is being published. */
  publishing: boolean;
  /** Reported harnesses for this machine; `undefined` when no report has arrived yet. */
  harnesses: readonly MachineHarness[] | undefined;
  /** Height of the room container when opened (grows vertically for 5+ harnesses). */
  expandedHeight: number;
};
export type MachineNodeType = Node<MachineNodeData, "machine">;
export type AddNodeType = Node<Record<string, never>, "add">;

export type CanonfigHubNodeData = {
  machineId: string;
  harnesses: readonly MachineHarness[];
  keptSkills: readonly string[];
};
export type CanonfigHubNodeType = Node<CanonfigHubNodeData, "canonfig-hub">;

export type HarnessRackNodeData = {
  machineId: string;
  machineName: string;
  isSelf: boolean;
  localEditable: boolean;
  busy: boolean;
  harness: MachineHarness;
  overflow: boolean;
};
export type HarnessRackNodeType = Node<HarnessRackNodeData, "harness-rack">;

export type EmptyInteriorNodeData = {
  machineId: string;
  machineName: string;
  machineState: FollowerState | null;
  kind: "unreported" | "none";
};
export type EmptyInteriorNodeType = Node<EmptyInteriorNodeData, "empty-interior">;

export type PatchEdgeData = {
  category: SurfaceCategory | null;
  harnessId: HarnessId;
  active: boolean;
  tone: "ok" | "warn" | "act" | "bad" | "neutral" | "muted";
  overflow: boolean;
};
export type PatchEdgeType = Edge<PatchEdgeData, "patch">;

// The Source's glow: a soft dithered halo that drifts while data moves.
const GLOW_X = Math.round(96 * WORLD_SCALE);
const GLOW_Y = Math.round(64 * WORLD_SCALE);
const GLOW_FIELD = `
float field(vec2 uv, vec2 res, float t) {
  vec2 p = (uv - 0.5) * 2.0;
  vec2 drift = 0.06 * vec2(sin(t * 0.23), cos(t * 0.17));
  float body = 1.0 - smoothstep(0.15, 0.9, length(p - drift));
  float grain = smoothstep(0.2, 0.85, fbm(p * 2.2 + vec2(t * 0.08, -t * 0.06)));
  return pow(body, 1.4) * (0.15 + 0.85 * grain) * 0.8;
}
`;
const GLOW_PALETTE = ["transparent", "green"] as const;

// Crisp Bayer 4x4 diagonal corner wash (24x24 cells = 1.5px cells on the 36px tile).
const TILE_CELLS = 24;
const TILE_WASH = {
  source: cornerWashPaths(TILE_CELLS, true),
  follower: cornerWashPaths(TILE_CELLS, false),
} as const;
const SHEEN_FPS = 15;
const SHEEN_STILL = 0.45;
const SHEEN_CYCLE = 2.8;
const SHEEN_SWEEP = 1.3;
const SHEEN_BAND = 0.14;
const SHEEN_BOOST = 0.65;
const SHEEN_LUT = new Uint8Array([0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]);

function sheenPaths(source: boolean, phase: number): [string, string, string] {
  const n = TILE_CELLS;
  const p = source ? phase : 1 - phase;
  const band = p < SHEEN_SWEEP / SHEEN_CYCLE ? (p * SHEEN_CYCLE) / SHEEN_SWEEP * 2.4 - 0.7 : -10;
  const out = ["", "", ""];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const fx = (x + 0.5) / n;
      const fy = (y + 0.5) / n;
      const corner = source ? 1 - fx : fx;
      const d = Math.hypot(corner, 1 - fy);
      let v = Math.max(0, 1 - d / 1.15);
      v *= v * 0.92;
      const diag = fx + fy;
      const dist = Math.abs(diag - band);
      if (dist < SHEEN_BAND) {
        const lift = 1 - dist / SHEEN_BAND;
        v += lift * lift * SHEEN_BOOST * (0.28 + 0.72 * v);
      }
      const q = Math.min(3, Math.floor(v * 3 + SHEEN_LUT[((y & 3) << 2) | (x & 3)] / 16));
      if (q > 0) out[q - 1] += `M${x} ${y}h1v1h-1z`;
    }
  }
  return [out[0], out[1], out[2]];
}

const BRIGHT = { fill: "color-mix(in oklab, currentColor 64%, var(--foreground))" };

function TileWash({ kind, active }: { kind: "source" | "follower"; active: boolean }) {
  const reduced = usePrefersReducedMotion();
  const [phase, setPhase] = useState(0);
  useEffect(() => {
    if (!active || reduced) return;
    let id = 0;
    let last = 0;
    const step = (now: number) => {
      if (now - last >= 1000 / SHEEN_FPS) {
        last = now;
        setPhase(((now / 1000) % SHEEN_CYCLE) / SHEEN_CYCLE);
      }
      id = requestAnimationFrame(step);
    };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [active, reduced]);
  const paths = active ? sheenPaths(kind === "source", reduced ? SHEEN_STILL : phase) : TILE_WASH[kind];
  return (
    <svg
      aria-hidden
      className={cn("pointer-events-none absolute inset-0 size-full", active && "cf-map-tile-run")}
      viewBox={`0 0 ${TILE_CELLS} ${TILE_CELLS}`}
      shapeRendering="crispEdges"
    >
      <path d={paths[0]} fill="currentColor" fillOpacity={0.28} />
      <path d={paths[1]} fill="currentColor" fillOpacity={0.72} />
      <path d={paths[2]} style={BRIGHT} />
    </svg>
  );
}

/** A machine's icon: its chosen Solar preset, or its uploaded SVG/PNG drawn as a mask in the accent colour. */
export function LookIcon({
  look,
  bold,
  className,
}: {
  look: Pick<ResolvedLook, "icon" | "iconSrc">;
  bold?: boolean;
  className?: string;
}) {
  if (look.icon === "custom" && look.iconSrc) {
    return (
      <span
        aria-hidden
        className={cn("inline-block bg-current [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]", className)}
        style={{ maskImage: `url("${look.iconSrc}")` }}
      />
    );
  }
  const Icon = DEVICE_ICONS[look.icon === "custom" ? "desktop" : look.icon].Icon;
  return <Icon bold={bold} className={className} />;
}

/** Small dither-washed icon tile for room selectors and headers. */
export function MachineLookTile({
  kind,
  look,
  lit = false,
  size = "md",
  active = false,
}: {
  kind: "source" | "follower";
  look: ResolvedLook;
  lit?: boolean;
  size?: "xs" | "sm" | "md";
  active?: boolean;
}) {
  const accent = look.color;
  const box =
    size === "xs"
      ? "size-5 rounded-[4px]"
      : size === "sm"
        ? "size-7 rounded-[5px]"
        : "size-9 rounded-md";
  const iconSize = size === "xs" ? "size-3" : size === "sm" ? "size-4" : "size-5";

  return (
    <span
      className={cn("relative grid shrink-0 place-items-center overflow-hidden", box)}
      style={{
        color: accent,
        backgroundColor: `color-mix(in oklab, ${accent} ${Math.round(ICON_TILE_TINT * 100)}%, transparent)`,
      }}
    >
      <TileWash kind={kind} active={active} />
      <span
        aria-hidden
        className="absolute inset-0 rounded-[inherit] border"
        style={{ borderColor: `color-mix(in oklab, ${accent} 40%, transparent)` }}
      />
      <LookIcon look={look} bold={lit} className={cn("relative", iconSize)} />
    </span>
  );
}

/** The Source's soft dithered halo while publishing or syncing; fades out when zoomed into a room. */
function SourceGlow({ show }: { show: boolean }) {
  const reduced = usePrefersReducedMotion();
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          key="glow"
          aria-hidden
          data-fleet-sibling=""
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduced ? 0 : 0.45, ease: SNAP }}
          className="pointer-events-none absolute"
          style={{ left: -GLOW_X, top: -GLOW_Y, width: NODE_W + GLOW_X * 2, height: NODE_H + GLOW_Y * 2 }}
        >
          <DitherShader field={GLOW_FIELD} palette={GLOW_PALETTE} cell={Math.round(3 * WORLD_SCALE)} fps={15} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * A single-world machine card: displays its Fleet summary face at WORLD_SCALE on the outside,
 * and opens smoothly into a clean 1:1 Patchboard room container when clicked.
 */
export const MachineNode = memo(function MachineNode({ id, data, selected }: NodeProps<MachineNodeType>) {
  const actions = use(MapActionsContext);
  const { look, revision, harnesses, expandedHeight } = data;
  const accent = look.color;
  const isFocused = actions.focusedId === id;
  const isSibling = actions.focusedId !== null && !isFocused;
  const isCustomizing = actions.customizingId === id;
  const lit = selected || isCustomizing;
  const behind = data.latest !== undefined && revision !== undefined && (revision === null || revision < data.latest);
  const hasExtension = isFocused && expandedHeight > NODE_H + 8;

  const onKeyDown = useCallback(
    (e: Parameters<NonNullable<ComponentProps<"button">["onKeyDown"]>>[0]) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        actions.enterRoom(id);
      }
    },
    [actions, id],
  );

  return (
    <div
      data-fleet-sibling={isSibling ? "" : undefined}
      className="relative"
      style={{ width: NODE_W, height: NODE_H }}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} />
      {data.kind === "source" && <SourceGlow show={data.active && actions.focusedId === null} />}

      {/* Two static GPU-composited shell layers (cross-faded via opacity only). */}
      <div
        data-room-shell={isFocused ? "outer" : undefined}
        className="pointer-events-none absolute inset-0 border border-solid border-border bg-raised shadow-sm shadow-black/30"
        style={{
          borderWidth: WORLD_SCALE,
          borderRadius: Math.round(8 * WORLD_SCALE),
          boxShadow: lit
            ? `0 0 0 ${WORLD_SCALE}px ${accent}, 0 0 0 ${4 * WORLD_SCALE}px color-mix(in oklab, ${accent} 16%, transparent)`
            : undefined,
        }}
      />

      {isFocused && (
        <div
          data-room-shell="inner"
          className={cn(
            "pointer-events-none absolute inset-0 rounded-2xl border border-border/90 bg-panel/25",
            hasExtension && "rounded-b-none border-b-0",
          )}
        />
      )}

      {isFocused && (
        <div data-interior="main" className="nodrag nopan pointer-events-auto absolute top-3 right-3 z-30">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Close ${look.name} canvas`}
            title="Close (Esc)"
            onClick={(e) => {
              e.stopPropagation();
              actions.exitRoom();
            }}
            className="relative size-8 rounded-md text-muted-foreground hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
          >
            <X className="size-4" />
          </Button>
        </div>
      )}

      {hasExtension && (
        <div
          aria-hidden
          data-interior="overflow"
          className="pointer-events-none absolute inset-x-0 rounded-b-2xl border-x border-b border-border/80 bg-panel/25"
          style={{
            top: NODE_H - 1,
            height: expandedHeight - NODE_H + 1,
          }}
        />
      )}

      {/* Exterior Fleet summary cover at native 268x148 CSS pixels scaled by WORLD_SCALE */}
      <div
        data-room-face={isFocused ? "focused" : undefined}
        className="absolute top-0 left-0"
        style={{
          width: FACE_W,
          height: FACE_H,
          transform: `scale(${WORLD_SCALE})`,
          transformOrigin: "0 0",
        }}
      >
        <div
          data-map-fleet-card=""
          style={{ "--card-accent": accent } as CSSProperties}
          className="relative flex h-full w-full flex-col rounded-lg border border-transparent text-left"
        >
          {data.isSelf && (
            <span className="pointer-events-none absolute -top-2 left-3 z-10 rounded-[4px] border border-border bg-raised px-1 text-xs leading-4 text-muted-foreground select-none">
              This machine
            </span>
          )}

          {/* Full-card click target dives directly inside this machine */}
          <button
            type="button"
            data-map-node={id}
            tabIndex={actions.activeId !== null ? -1 : 0}
            onClick={(e) => {
              e.stopPropagation();
              actions.enterRoom(id);
            }}
            onKeyDown={onKeyDown}
            aria-label={`Open ${look.name} harnesses`}
            className="flex h-full w-full cursor-pointer flex-col rounded-lg text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3 px-3 pt-2.5 pb-1.5 pr-9">
              <MachineLookTile kind={data.kind} look={look} lit={lit} active={data.active} />
              <div className="min-w-0 flex-1">
                <div
                  className="truncate text-base leading-[18px] font-semibold text-foreground"
                  title={look.name === data.hostname ? undefined : data.hostname}
                >
                  <bdi dir="auto">{look.name}</bdi>
                </div>
                <div className="truncate text-xs text-muted-foreground" title={data.endpoint}>
                  {data.endpoint ? (
                    <Mono>{data.endpoint}</Mono>
                  ) : (
                    <>
                      {data.platform && <>{PLATFORM[data.platform]} · </>}
                      {look.purpose || <span className="text-faint">No purpose set</span>}
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 px-3 pb-2">
              <HarnessFootprintStrip harnesses={harnesses} />
              <span
                data-map-enter-hint=""
                aria-hidden
                className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground"
              >
                Open
                <ArrowRight className="size-3" />
              </span>
            </div>

            <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-t border-border px-3 text-xs">
              <span className="flex min-w-0 items-center gap-1.5 text-faint">
                {revision === undefined ? (
                  "Revision not reported"
                ) : revision === null ? (
                  "No revision yet"
                ) : (
                  <span className="truncate font-mono tabular-nums">
                    rev {NUM_FMT.format(revision)}
                    {behind && data.latest !== undefined && (
                      <span className="text-muted-foreground"> → {NUM_FMT.format(data.latest)}</span>
                    )}
                  </span>
                )}
              </span>
              {data.state ? (
                <StateLabel state={data.state} self={data.isSelf} />
              ) : data.publishing ? (
                <span className="text-xs text-ok">Publishing…</span>
              ) : (
                <span className="text-xs text-muted-foreground">
                  <Term term={data.kind === "source" ? "Source Machine" : "Follower Machine"} />
                </span>
              )}
            </div>
          </button>

          {/* Calm top-right customize trigger (stops propagation so it never enters the room) */}
          <button
            type="button"
            data-map-card-customize=""
            tabIndex={actions.activeId !== null ? -1 : 0}
            aria-label={`Customize ${look.name} appearance`}
            title="Customize appearance"
            onClick={(e) => {
              e.stopPropagation();
              actions.toggleCustomize(id);
            }}
            className={cn(
              "nodrag nopan absolute top-2 right-2 z-20 grid size-6 cursor-pointer place-items-center rounded-md border border-transparent text-muted-foreground after:absolute after:-inset-2 pointer-coarse:after:-inset-2.5 hover:border-border hover:bg-panel hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
              isCustomizing && "border-border bg-panel text-foreground opacity-100",
            )}
          >
            <PaintBrush className="size-3.5" />
          </button>
        </div>
      </div>

      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
});

export const AddNode = memo(function AddNode() {
  const actions = use(MapActionsContext);
  const isSibling = actions.focusedId !== null;
  return (
    <div
      data-fleet-sibling={isSibling ? "" : undefined}
      className="relative"
      style={{ width: ADD_W, height: NODE_H }}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <div
        className="absolute top-0 left-0"
        style={{
          width: ADD_FACE_W,
          height: FACE_H,
          transform: `scale(${WORLD_SCALE})`,
          transformOrigin: "0 0",
        }}
      >
        <Button
          type="button"
          variant="outline"
          tabIndex={actions.activeId !== null ? -1 : 0}
          onClick={actions.invite}
          className="nodrag pointer-events-auto h-full w-full flex-col gap-2 border-dashed border-border-strong px-3 text-center"
        >
          <span className="grid size-9 shrink-0 place-items-center rounded-md border border-border-strong">
            <Plus className="size-5" />
          </span>
          <span className="leading-tight">
            <span className="block font-medium">Add machine</span>
            <span className="block text-xs text-faint">Invite a follower</span>
          </span>
        </Button>
      </div>
    </div>
  );
});

/* -------------------------------------------------------------------------- */
/*  Interior Patchboard Nodes & Live Cables (1:1 Native Resolution)           */
/* -------------------------------------------------------------------------- */

export const CanonfigHubNode = memo(function CanonfigHubNode({ data }: NodeProps<CanonfigHubNodeType>) {
  const actions = use(MapActionsContext);
  const { harnesses, keptSkills } = data;
  const managedTotal = harnesses.filter(isHarnessManaged).length;

  return (
    <div
      data-interior="main"
      className="flex flex-col gap-2 rounded-xl border border-border-strong bg-panel/95 p-3 shadow-lg shadow-black/35"
      style={{ width: HUB_W }}
    >
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/75 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Folder className="size-4 shrink-0 text-muted-foreground" />
          <Mono className="truncate text-sm font-medium text-foreground">~/.canonfig</Mono>
        </div>
        <span className="shrink-0 font-mono text-xs text-faint tabular-nums">
          {NUM_FMT.format(managedTotal)} {managedTotal === 1 ? "harness" : "harnesses"}
        </span>
      </div>

      {!actions.routingAvailable ? (
        <div className="relative rounded-lg border border-border bg-raised/60 px-3 py-3">
          <div className="text-sm font-medium text-foreground">Profile routing</div>
          <p className="mt-1 text-xs leading-relaxed text-pretty text-muted-foreground">
            Surface routing and shared items are authored on the Source Machine. This room shows the harnesses reported here.
          </p>
          {keptSkills.length > 0 && (
            <div className="mt-2 inline-flex rounded bg-background/80 px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
              {NUM_FMT.format(keptSkills.length)} local {keptSkills.length === 1 ? "skill" : "skills"} kept
            </div>
          )}
          <Handle
            type="source"
            id="bus"
            position={Position.Right}
            isConnectable={false}
            style={{ right: 17, top: "50%" }}
          />
        </div>
      ) : (
      <div className="grid gap-1.5">
        {SURFACE_CATEGORIES.map((cat) => {
          const managedReceiving = harnesses.filter(
            (h) =>
              isHarnessManaged(h) &&
              !(cat === "mcp" && h.preserveMcp) &&
              effectiveSurfacesFor(h.id, actions.surfaces, actions.supportedSurfaces).includes(cat),
          ).length;
          const keptSkillsCount = cat === "skills" ? keptSkills.length : 0;
          const isLit = actions.focusCat === cat;
          const summary = actions.surfaceSummaries[cat]?.summary;
          return (
            <div key={cat} className="relative">
              <button
                type="button"
                aria-pressed={actions.lockedCat === cat}
                onMouseEnter={() => actions.setHoveredCat(cat)}
                onMouseLeave={() => actions.setHoveredCat(null)}
                onClick={() => actions.toggleLockedCat(cat)}
                className={cn(
                  "nodrag flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-[color,background-color,border-color,transform] duration-150 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  isLit
                    ? "border-ring/75 bg-raised text-foreground"
                    : "border-border bg-raised/70 text-foreground hover:border-border-strong",
                )}
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{SURFACE_NAMES[cat]}</span>
                    {keptSkillsCount > 0 && (
                      <span className="shrink-0 rounded bg-background/80 px-1.5 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
                        {NUM_FMT.format(keptSkillsCount)} kept local
                      </span>
                    )}
                  </div>
                  {summary && <div className="truncate text-xs text-faint">{summary}</div>}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {managedReceiving}/{managedTotal}
                  </span>
                  <span
                    aria-hidden
                    className={cn(
                      "pointer-events-none size-2.5 rounded-full border transition-[background-color,border-color] duration-150",
                      managedReceiving > 0
                        ? isLit
                          ? "border-ok bg-ok"
                          : "border-ok/70 bg-ok/50"
                        : "border-border-strong bg-background",
                    )}
                  />
                </div>
              </button>
              <Handle
                type="source"
                id={cat}
                position={Position.Right}
                isConnectable={false}
                style={{ right: 17, top: "50%" }}
              />
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
});

export const HarnessRackNode = memo(function HarnessRackNode({ data }: NodeProps<HarnessRackNodeType>) {
  const actions = use(MapActionsContext);
  const { machineId, machineName, isSelf, localEditable, busy, harness: h, overflow } = data;

  const canEditProfile = actions.role === "source" && Boolean(actions.harnessActions?.onToggleSurface);
  const canEditListed = actions.role === "source" && Boolean(actions.harnessActions?.onToggleListed);
  const canEditLocal = localEditable;
  const managed = isHarnessManaged(h);
  const status = harnessDisplayStatus(h, isSelf);
  const supported = supportedSurfacesFor(h.id, actions.supportedSurfaces);
  const receiving = effectiveSurfacesFor(h.id, actions.surfaces, actions.supportedSurfaces);
  const allWired = supported.every((c) => receiving.includes(c));
  const isHighlighted = actions.hoveredHarness === h.id;
  const hasIssue = Boolean(h.issue) && (h.state === "drift" || h.state === "human-action" || h.state === "failed");

  const jackColor = !managed
    ? "border-border-strong bg-background"
    : h.state === "failed"
      ? "border-bad bg-bad"
      : h.state === "human-action"
        ? "border-act bg-act"
        : h.state === "drift"
          ? "border-warn bg-warn"
          : h.state === "converged"
            ? "border-ok bg-ok"
            : "border-border-strong bg-muted-foreground";

  return (
    <div
      data-interior={overflow ? "overflow" : "main"}
      onMouseEnter={() => actions.setHoveredHarness(h.id)}
      onMouseLeave={() => actions.setHoveredHarness(null)}
      className={cn(
        "relative rounded-xl border bg-panel/95 p-3 shadow-md shadow-black/30 transition-[border-color] duration-150",
        isHighlighted ? "border-border-strong" : "border-border",
      )}
      style={{ width: RACK_W }}
    >
      <Handle
        type="target"
        id="in"
        position={Position.Left}
        isConnectable={false}
        style={{ left: 17, top: 30 }}
      />

      <div className={cn(!managed && "opacity-65")}>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span aria-hidden className={cn("pointer-events-none size-2.5 shrink-0 rounded-full border", jackColor)} />
            <HarnessLogo id={h.id} size="md" dimmed={!managed} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="truncate text-sm font-medium text-foreground">{HARNESS_NAMES[h.id]}</span>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                  <StatusMark kind={status.kind} className="size-3 shrink-0" />
                  {status.label}
                </span>
              </div>
              <span className="block min-w-0 truncate text-xs text-faint" title={h.root ?? undefined}>
                <Mono>
                  <bdi dir="auto">{h.root ? middleTruncatePath(h.root) : "Not synced yet"}</bdi>
                </Mono>
              </span>
            </div>
          </div>

          <div className="nodrag flex shrink-0 flex-wrap items-center justify-end gap-1.5">
            {canEditProfile && actions.routingAvailable && h.listed && actions.harnessActions?.onSetAllSurfaces && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => actions.harnessActions?.onSetAllSurfaces?.(h.id, allWired ? "none" : "all")}
                className="relative min-h-7 px-2 text-xs text-muted-foreground after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 hover:text-foreground"
              >
                {allWired ? "Clear all" : "Include all"}
              </Button>
            )}

            {h.listed && ((canEditLocal && Boolean(actions.harnessActions?.onTogglePreserveMcp)) || h.preserveMcp) && (
              <button
                type="button"
                disabled={busy && canEditLocal}
                onClick={() => {
                  if (canEditLocal && actions.harnessActions?.onTogglePreserveMcp) {
                    actions.harnessActions.onTogglePreserveMcp(machineId, h.id, !h.preserveMcp);
                  } else {
                    actions.openDetails(machineId);
                  }
                }}
                aria-pressed={canEditLocal ? h.preserveMcp : undefined}
                title={
                  canEditLocal
                    ? "Keep this harness's own MCP servers untouched in local/local.jsonc"
                    : `Native MCP is kept on ${machineName} in local/local.jsonc. Open machine details to inspect.`
                }
                className={cn(
                  "relative min-h-7 shrink-0 cursor-pointer rounded-md border px-2 text-xs transition-colors duration-150 after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  h.preserveMcp
                    ? "border-warn/40 bg-warn/10 text-foreground hover:border-warn/65"
                    : "border-border bg-background/60 text-muted-foreground hover:border-border-strong hover:text-foreground",
                )}
              >
                {h.preserveMcp ? "Native MCP kept" : "Keep native MCP"}
              </button>
            )}

            {canEditLocal && h.snapshot && !h.excluded && actions.requestRestoreSnapshot && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  if (h.snapshot) actions.requestRestoreSnapshot?.(machineId, h.snapshot);
                }}
                className="relative min-h-7 shrink-0 text-xs after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2"
              >
                Restore snapshot…
              </Button>
            )}

            {canEditLocal && actions.harnessActions?.onToggleExcluded ? (
              <label
                className="relative flex min-h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background/60 px-2 text-xs text-muted-foreground after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2"
                title="Include or exclude this harness on this machine (local/local.jsonc)"
              >
                <span>Included</span>
                <Switch
                  checked={!h.excluded}
                  disabled={busy}
                  onCheckedChange={(checked) => actions.harnessActions?.onToggleExcluded?.(machineId, h.id, !checked)}
                  aria-label={`Include ${HARNESS_NAMES[h.id]} on ${machineName}`}
                />
              </label>
            ) : canEditListed ? (
              <label
                className="relative flex min-h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background/60 px-2 text-xs text-muted-foreground after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2"
                title="Include or remove this harness in the shared profile (canonfig.jsonc)"
              >
                <span>In profile</span>
                <Switch
                  checked={h.listed}
                  disabled={busy}
                  onCheckedChange={(checked) => actions.harnessActions?.onToggleListed?.(h.id, checked)}
                  aria-label={`Include ${HARNESS_NAMES[h.id]} in shared profile`}
                />
              </label>
            ) : null}
          </div>
        </div>

        {/* Surface routing chips: shown only when profile routing metadata is available */}
        {actions.routingAvailable && h.listed && (
          <div className="nodrag mt-2.5 flex flex-wrap gap-1.5">
            {supported.map((cat) => {
              const on = receiving.includes(cat);
              const bypassed = cat === "mcp" && h.preserveMcp;
              const isCatFocused = actions.focusCat === cat;
              const chipTone = bypassed
                ? "border-warn/40 bg-warn/10 text-warn"
                : on && managed
                  ? isCatFocused
                    ? "border-ring/75 bg-raised text-foreground"
                    : "border-border-strong bg-raised/90 text-foreground"
                  : "border-border bg-background/50 text-faint";

              if (canEditProfile) {
                return (
                  <button
                    key={cat}
                    type="button"
                    disabled={busy}
                    aria-pressed={on}
                    onMouseEnter={() => actions.setHoveredCat(cat)}
                    onMouseLeave={() => actions.setHoveredCat(null)}
                    onClick={() => actions.harnessActions?.onToggleSurface?.(h.id, cat)}
                    className={cn(
                      "relative inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors duration-150 after:absolute after:-inset-y-1.5 after:inset-x-0 pointer-coarse:after:-inset-y-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                      chipTone,
                      "hover:border-border-strong",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 rounded-full",
                        bypassed ? "bg-warn" : on && managed ? "bg-ok" : "bg-faint/40",
                      )}
                    />
                    <span>{surfaceShortLabel(cat)}</span>
                    {bypassed && <span className="text-xs text-muted-foreground">Native</span>}
                  </button>
                );
              }

              return (
                <span
                  key={cat}
                  onMouseEnter={() => actions.setHoveredCat(cat)}
                  onMouseLeave={() => actions.setHoveredCat(null)}
                  className={cn(
                    "inline-flex min-h-7 items-center gap-1.5 rounded-md border px-2 text-xs",
                    chipTone,
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 rounded-full",
                      bypassed ? "bg-warn" : on && managed ? "bg-ok" : "bg-faint/40",
                    )}
                  />
                  <span>{surfaceShortLabel(cat)}</span>
                  {bypassed && <span className="text-xs text-muted-foreground">Native</span>}
                </span>
              );
            })}
          </div>
        )}

        {/* Inline conflict diff preview or diagnostic card */}
        {hasIssue && h.issue && (() => {
          const issue = h.issue;
          const isInspected =
            actions.inspectedIssue?.machineId === machineId &&
            actions.inspectedIssue?.harnessId === h.id;

          if (h.state === "drift") {
            const files = normalizeDiffFiles(issue);
            const firstFile = files[0];
            const firstDiff = firstFile?.diff ?? [];
            const stats = firstFile ? countDiffStats(firstFile) : { added: 0, removed: 0, hunks: 0 };
            const previewLines = firstDiff.filter((l) => l.kind === "del" || l.kind === "add").slice(0, 3);
            const extraFiles = Math.max(0, files.length - 1);

            return (
              <button
                type="button"
                onClick={() => actions.openIssue(machineId, h.id)}
                className={cn(
                  "nodrag group mt-2.5 block w-full cursor-pointer overflow-hidden rounded-lg border border-l-2 border-l-warn bg-background/80 text-left transition-[border-color,background-color] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  isInspected
                    ? "border-warn/60 bg-background/95 ring-1 ring-warn/35"
                    : "border-border hover:border-warn/45 hover:bg-background/90",
                )}
              >
                <div className="flex min-w-0 items-center justify-between gap-3 border-b border-border/70 px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate" title={issue.fullPath}>
                      <Mono className="text-xs text-foreground">
                        <bdi dir="auto">{middleTruncatePath(issue.fileLabel, 42)}</bdi>
                      </Mono>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-raised px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums">
                      <span className="text-ok">+{NUM_FMT.format(stats.added)}</span>
                      <span className="text-bad">-{NUM_FMT.format(stats.removed)}</span>
                    </span>
                    {extraFiles > 0 && (
                      <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 text-xs leading-none text-muted-foreground tabular-nums">
                        +{NUM_FMT.format(extraFiles)} {extraFiles === 1 ? "file" : "files"}
                      </span>
                    )}
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-warn transition-transform duration-150 group-hover:translate-x-0.5">
                    {isInspected ? "Comparing diff" : "Compare diff"}
                    <ArrowRight className="size-3.5" />
                  </span>
                </div>

                {previewLines.length > 0 && (
                  <div className="grid gap-px py-1.5 font-mono text-xs leading-5">
                    {previewLines.map((line, idx) => (
                      <div
                        key={idx}
                        className={cn(
                          "flex min-w-0 items-baseline gap-2 px-3 py-0.5",
                          line.kind === "del" ? "bg-bad/10 text-bad" : "bg-ok/10 text-ok",
                        )}
                      >
                        <span aria-hidden className="w-2.5 shrink-0 select-none opacity-80">
                          {line.kind === "del" ? "-" : "+"}
                        </span>
                        <span className="min-w-0 truncate">{line.text}</span>
                      </div>
                    ))}
                  </div>
                )}
              </button>
            );
          }

          const accentBorder = h.state === "human-action" ? "border-l-act" : "border-l-bad";
          const activeRing =
            h.state === "human-action"
              ? "border-act/55 ring-1 ring-act/30"
              : "border-bad/55 ring-1 ring-bad/30";

          return (
            <div
              className={cn(
                "nodrag mt-2.5 flex min-w-0 items-center justify-between gap-3 rounded-lg border border-l-2 bg-background/75 px-3 py-2 text-xs transition-[border-color] duration-150",
                accentBorder,
                isInspected ? activeRing : "border-border",
              )}
            >
              <button
                type="button"
                onClick={() => actions.openIssue(machineId, h.id)}
                className="min-w-0 flex-1 cursor-pointer text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <div className="truncate font-medium text-foreground">{issue.title}</div>
                <div className="mt-0.5 truncate text-muted-foreground" title={issue.fullPath}>
                  <bdi dir="auto">{middleTruncatePath(issue.fileLabel, 48)}</bdi>
                </div>
              </button>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => actions.openIssue(machineId, h.id)}
                  className="min-h-8 shrink-0"
                >
                  {isInspected ? "Viewing" : "Inspect"}
                </Button>
                {actions.harnessActions?.onResolveIssue && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      actions.harnessActions?.onResolveIssue?.(
                        machineId,
                        h.id,
                        h.state === "human-action" ? "sign-in" : "retry",
                      )
                    }
                    className="min-h-8 shrink-0 active:scale-[0.96]"
                  >
                    {h.state === "human-action" ? "Complete sign-in" : "Retry sync"}
                  </Button>
                )}
              </div>
            </div>
          );
        })()}
      </div>
    </div>
  );
});

const SKELETON_CHIP_WIDTHS = [62, 46, 44, 68, 62, 48, 44, 54] as const;

export const EmptyInteriorNode = memo(function EmptyInteriorNode({ data }: NodeProps<EmptyInteriorNodeType>) {
  const actions = use(MapActionsContext);
  const { machineId, machineName, machineState, kind } = data;
  return (
    <div data-interior="main" className="nodrag grid gap-3" style={{ width: RACK_W }}>
      <div className="rounded-xl border border-dashed border-border-strong bg-panel/95 p-6 text-center shadow-md shadow-black/30">
        <h3 className="text-base font-medium text-balance text-foreground">
          {kind === "unreported" ? (
            <>
              Waiting for harness report from <bdi dir="auto">{machineName}</bdi>
            </>
          ) : (
            <>
              No harnesses detected on <bdi dir="auto">{machineName}</bdi>
            </>
          )}
        </h3>
        <p className="mx-auto mt-1.5 max-w-md text-sm text-pretty text-muted-foreground">
          {kind === "unreported" ? (
            "This machine has not checked in yet."
          ) : (
            <>
              Install an AI coding tool on <bdi dir="auto">{machineName}</bdi>, then sync to apply ~/.canonfig to it.
            </>
          )}
        </p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {machineState === "offline" && actions.harnessActions?.onRetryConnection && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => actions.harnessActions?.onRetryConnection?.(machineId)}
            >
              Retry connection
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" onClick={() => actions.openDetails(machineId)}>
            Machine details
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={actions.exitRoom}>
            Back to fleet
          </Button>
        </div>
      </div>

      {/* Calm static rack skeleton placeholders so an unreported room never looks blank */}
      {kind === "unreported" && (
        <div aria-hidden className="pointer-events-none grid gap-3 opacity-80 select-none">
          {[0, 1].map((row) => (
            <div key={row} className="rounded-xl border border-dashed border-border-strong/70 bg-panel/80 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <span className="size-2.5 rounded-full border border-border-strong bg-raised" />
                  <span className="size-7 rounded-md border border-border-strong/60 bg-raised" />
                  <div className="grid gap-1.5">
                    <span className="h-3 w-36 rounded bg-raised" />
                    <span className="h-2.5 w-24 rounded bg-raised/70" />
                  </div>
                </div>
                <span className="h-6 w-20 rounded-md border border-border/70 bg-raised/90" />
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {SKELETON_CHIP_WIDTHS.map((w, idx) => (
                  <span
                    key={idx}
                    className="h-6 rounded-md border border-border/80 bg-raised/60"
                    style={{ width: w }}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

export const PatchEdge = memo(function PatchEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
}: EdgeProps<PatchEdgeType>) {
  const actions = use(MapActionsContext);
  const [edgePath] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition: Position.Right,
    targetX,
    targetY,
    targetPosition: Position.Left,
    curvature: 0.36,
  });

  const active = data?.active ?? false;
  const tone = data?.tone ?? "muted";
  const overflow = data?.overflow ?? false;
  const manualFocus = actions.focusCat !== null || actions.hoveredHarness !== null;
  const issueMatch =
    !manualFocus &&
    actions.inspectedIssue !== null &&
    actions.inspectedIssue.harnessId === data?.harnessId &&
    (data?.category === null || actions.inspectedIssue.category === data?.category);
  const highlighted =
    issueMatch ||
    (actions.focusCat !== null && data?.category !== null && actions.focusCat === data?.category) ||
    (actions.hoveredHarness !== null && actions.hoveredHarness === data?.harnessId);
  const dimmed = (manualFocus || actions.inspectedIssue !== null) && !highlighted;

  const stroke =
    tone === "bad"
      ? "var(--bad)"
      : tone === "act"
        ? "var(--act)"
        : tone === "warn"
          ? "var(--warn)"
          : tone === "ok"
            ? "var(--ok)"
            : tone === "neutral"
              ? "var(--muted-foreground)"
              : "var(--border-strong)";

  const opacity = highlighted ? 0.96 : dimmed ? 0.08 : active ? 0.36 : 0.2;
  const strokeWidth = highlighted ? 2.1 : active ? 1.35 : 1.05;

  return (
    <g data-interior={overflow ? "overflow" : "main"}>
      <BaseEdge
        id={id}
        path={edgePath}
        data-map-cable=""
        style={{
          stroke,
          strokeWidth,
          opacity,
          strokeDasharray: active ? undefined : "4 5",
          strokeLinecap: "round",
        }}
      />
    </g>
  );
});
