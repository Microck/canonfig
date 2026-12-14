// Machine map: the Source Machine on top and an arrow to each follower.
// Clicking a machine zooms inside it on the same continuous canvas to show its
// ~/.canonfig hub, harness racks, surface routing cables, and conflict diffs.
import "@xyflow/react/dist/base.css";
import "./machine-map.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { AnimatePresence, cubicBezier } from "motion/react";
import {
  Background,
  BackgroundVariant,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Edge,
  type NodeChange,
  type Viewport,
} from "@xyflow/react";
import {
  ArrowCounterClockwise,
  ArrowLeft,
  CornersOut,
  EyeSlash,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
  PaintBrush,
  SlidersHorizontal,
} from "@/components/icons";
import { cn, SNAP } from "@/lib/utils";
import { usePrefersReducedMotion } from "@/lib/dither";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Mono, StatusMark, Term } from "@/shared/shared";
import {
  HARNESS_NAMES,
  STATE_META,
  SURFACE_CATEGORIES,
  type Follower,
  type HarnessId,
  type SurfaceCategory,
} from "@/shared/metadata";
import {
  AddNode,
  CanonfigHubNode,
  EmptyInteriorNode,
  HarnessRackNode,
  MachineLookTile,
  MachineNode,
  PatchEdge,
  type AddNodeType,
  type CanonfigHubNodeType,
  type EmptyInteriorNodeType,
  type HarnessRackNodeType,
  type MachineNodeType,
  type PatchEdgeData,
  type PatchEdgeType,
} from "./machine-node";
import { CustomizeSheet } from "./customize-sheet";
import { IssueInspectorPanel } from "./diff-viewer";
import { SyncEdge, type SyncEdgeType } from "./sync-edge";
import {
  effectiveSurfacesFor,
  isHarnessManaged,
  type MachineHarness,
  type MachineHarnessActions,
  type MachineHarnessSet,
  type SurfaceHubSummary,
} from "./harnesses";
import {
  ADD_ID,
  ADD_W,
  COARSE_GRID_GAP,
  COARSE_GRID_SIZE,
  defaultLayout,
  FINE_GRID_GAP,
  FINE_GRID_SIZE,
  fromPublishedLook,
  HUB_ESTIMATED_H,
  linkFor,
  MapActionsContext,
  mapStore,
  mergeMapNodes,
  NODE_H,
  NODE_W,
  PACKET_FILL,
  PACKET_PATH,
  RACK_GAP_Y,
  RACK_OFFSET_X,
  resolveLook,
  ROOM_PAD_BOTTOM,
  ROOM_PAD_TOP,
  ROOM_PAD_X,
  SOURCE_ID,
  TONE_STROKE,
  toPublishedLook,
  useMapStore,
  WORLD_SCALE,
  type Link,
  type MapActions,
  type MapRole,
  type PublishedLook,
  type ResolvedLook,
  type XY,
} from "./model";

export type MapFollower = Pick<Follower, "id" | "name"> &
  Partial<Pick<Follower, "platform" | "state" | "revision" | "schedule" | "behind">>;

export interface MachineMapProps {
  role: MapRole;
  /** Opens the workspace machine detail panel for this machine. The Source's id is `SOURCE_ID`. */
  onOpenMachine?: (id: string) => void;
  /** The dashed "Add machine" node (Source role only). */
  onInvite?: () => void;
  className?: string;
  source: { hostname: string; platform?: Follower["platform"]; endpoint?: string; look?: PublishedLook | undefined };
  followers: readonly MapFollower[];
  /** Newest Profile Revision sequence. Followers below it show packets on their way. */
  latestRevision?: number;
  /** Follower ids with a Synchronization Run in progress. */
  syncing?: readonly string[];
  /** Follower role: the enrolled identity of this machine. */
  selfId?: string;
  /** The Source is publishing a new Profile Revision: it glows until this turns false. */
  publishing?: boolean;
  /**
   * The machine whose Customize sheet is open (`SOURCE_ID` for the Source), or `null` for none.
   * Set it to control the sheet from outside; leave it `undefined` and the map keeps its own.
   */
  customizeId?: string | null;
  /** The sheet opened for a machine (its id) or closed (`null`). Called in both modes. */
  onCustomizeChange?: (id: string | null) => void;
  /** Source role: the Source card's Customize sheet closed; publish what it saved (undefined after a reset) to Followers. */
  onSourceLookSave?: (look: PublishedLook | undefined) => void;
  /** Harness inventory per machine id (`SOURCE_ID` or follower id). Omitted machines show a waiting skeleton inside. */
  harnessesByMachine?: Readonly<Record<string, MachineHarnessSet>>;
  /** Whether the active session has Source profile surface routing metadata (false on live Followers). */
  routingAvailable?: boolean;
  /** Source profile surface overrides: omitted key means every surface that harness supports. */
  surfaces?: Partial<Record<HarnessId, SurfaceCategory[]>>;
  /** Supported surface categories per harness id from projection metadata. */
  supportedSurfaces?: Readonly<Record<string, readonly string[]>>;
  /** Item count and concise summary for each surface category in the ~/.canonfig hub. */
  surfaceSummaries?: Partial<Record<SurfaceCategory, SurfaceHubSummary>>;
  /** Interactive profile, local exclusion, MCP preservation, backup restore, and conflict actions. */
  harnessActions?: MachineHarnessActions;
  /** Controlled active machine room id; pass `null` from a parent breadcrumb to fly smoothly back out. */
  activeMachineId?: string | null;
  /** Notified whenever the user enters, switches, or leaves a machine room. */
  onActiveMachineChange?: (id: string | null) => void;
}

type UnifiedMapNode =
  | MachineNodeType
  | AddNodeType
  | CanonfigHubNodeType
  | HarnessRackNodeType
  | EmptyInteriorNodeType;

const nodeTypes = {
  machine: MachineNode,
  add: AddNode,
  "canonfig-hub": CanonfigHubNode,
  "harness-rack": HarnessRackNode,
  "empty-interior": EmptyInteriorNode,
};
const edgeTypes = {
  sync: SyncEdge,
  patch: PatchEdge,
};

const NO_SYNCING: readonly string[] = [];
const EMPTY_SURFACES: Partial<Record<HarnessId, SurfaceCategory[]>> = {};
const EMPTY_SUMMARIES: Partial<Record<SurfaceCategory, SurfaceHubSummary>> = {};

const MIN_ZOOM = 0.04;
const MAX_ZOOM = 2.4;
const ZOOM_STEP = 1.2;
const ZOOM_TAU = 30;
const ZOOM_DONE = 0.003;
const SMOOTH_ABOVE = Math.log(1.08);
const VIEW_EASE = cubicBezier(...SNAP);
const PORTAL_EASE = cubicBezier(0.32, 0.72, 0, 1);
const FLIGHT_MS = 490;
const HOP_LEG1_MS = 280;
const HOP_LEG2_MS = 364;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function machineNodeAttributes(id: string): NonNullable<MachineNodeType["domAttributes"]> & { "data-cf-machine": string } {
  return { "data-cf-machine": id };
}

function estimatedHarnessHeight(h: MachineHarness): number {
  if (h.state === "drift" && h.issue) return 244;
  if ((h.state === "human-action" || h.state === "failed") && h.issue) return 192;
  return 126;
}

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

function viewportForBounds(
  bounds: Bounds,
  viewW: number,
  viewH: number,
  opts: { padding: number; minZoom: number; maxZoom: number },
): Viewport {
  const availW = Math.max(120, viewW * (1 - opts.padding * 2));
  const availH = Math.max(120, viewH * (1 - opts.padding * 2));
  const rawZoom = Math.min(availW / bounds.width, availH / bounds.height);
  const zoom = Math.max(opts.minZoom, Math.min(opts.maxZoom, rawZoom));
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  return {
    x: viewW / 2 - cx * zoom,
    y: viewH / 2 - cy * zoom,
    zoom,
  };
}

/**
 * Projective logarithmic camera interpolation (Van Wijk & Nuij optical-velocity zoom).
 * Zoom scales exponentially for constant perceived speed while the screen center follows the
 * exact projective path so the destination card never drifts off-center mid-flight.
 */
function interpolateProjectiveViewport(
  from: Viewport,
  to: Viewport,
  u: number,
  viewW: number,
  viewH: number,
): Viewport {
  const cx0 = (viewW / 2 - from.x) / from.zoom;
  const cy0 = (viewH / 2 - from.y) / from.zoom;
  const cx1 = (viewW / 2 - to.x) / to.zoom;
  const cy1 = (viewH / 2 - to.y) / to.zoom;

  const zoom = from.zoom * Math.pow(to.zoom / from.zoom, u);
  const w =
    Math.abs(to.zoom - from.zoom) < 1e-4
      ? u
      : (1 / from.zoom - 1 / zoom) / (1 / from.zoom - 1 / to.zoom);

  const cx = cx0 + (cx1 - cx0) * w;
  const cy = cy0 + (cy1 - cy0) * w;
  return {
    x: viewW / 2 - cx * zoom,
    y: viewH / 2 - cy * zoom,
    zoom,
  };
}

function computeFleetBounds(positions: Record<string, XY>): Bounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [id, pos] of Object.entries(positions)) {
    const w = id === ADD_ID ? ADD_W : NODE_W;
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + w);
    maxY = Math.max(maxY, pos.y + NODE_H);
  }
  if (!Number.isFinite(minX)) {
    return { x: -NODE_W / 2, y: 0, width: NODE_W, height: NODE_H };
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(NODE_W, maxX - minX),
    height: Math.max(NODE_H, maxY - minY),
  };
}

interface MachineInteriorMetrics {
  hubOffsetY: number;
  rackOffsets: number[];
  expandedHeight: number;
  initialFrameHeight: number;
}

function computeInteriorMetrics(harnesses: readonly MachineHarness[] | undefined): MachineInteriorMetrics {
  if (!harnesses || harnesses.length === 0) {
    return {
      hubOffsetY: Math.round((NODE_H - HUB_ESTIMATED_H) / 2),
      rackOffsets: [],
      expandedHeight: NODE_H,
      initialFrameHeight: NODE_H,
    };
  }
  const rackOffsets: number[] = [];
  let cursorY = ROOM_PAD_TOP;
  let frameBottom = ROOM_PAD_TOP + HUB_ESTIMATED_H;

  harnesses.forEach((h, i) => {
    rackOffsets.push(cursorY);
    const nextBottom = cursorY + estimatedHarnessHeight(h);
    if (i < 4) frameBottom = Math.max(frameBottom, nextBottom);
    cursorY = nextBottom + RACK_GAP_Y;
  });

  const totalRackH = cursorY - RACK_GAP_Y - ROOM_PAD_TOP;
  const contentBottom = Math.max(ROOM_PAD_TOP + HUB_ESTIMATED_H, ROOM_PAD_TOP + totalRackH);
  const expandedHeight = Math.max(NODE_H, contentBottom + ROOM_PAD_BOTTOM);
  const initialFrameHeight = Math.max(NODE_H, Math.min(expandedHeight, frameBottom + ROOM_PAD_BOTTOM));

  const hubOffsetY =
    harnesses.length <= 4
      ? Math.max(ROOM_PAD_TOP, Math.round((initialFrameHeight - HUB_ESTIMATED_H) / 2))
      : ROOM_PAD_TOP;

  return { hubOffsetY, rackOffsets, expandedHeight, initialFrameHeight };
}

/* -------------------------------------------------------------------------- */
/*  Direct GPU Flight Layer Cache (Zero Inherited CSS Vars, Zero Store Churn) */
/* -------------------------------------------------------------------------- */

interface PatternTarget {
  svg: SVGSVGElement;
  pattern: SVGPatternElement | null;
  circle: SVGCircleElement | null;
  gap: number;
  size: number;
}

interface FlightLayerCache {
  viewportEl: HTMLElement | null;
  siblings: HTMLElement[];
  fleetEdges: HTMLElement[];
  focusedFace: HTMLElement | null;
  focusedOuterShell: HTMLElement | null;
  focusedInnerShell: HTMLElement | null;
  interiorMains: HTMLElement[];
  interiorOverflows: HTMLElement[];
  coarseGrid: PatternTarget | null;
  fineGrid: PatternTarget | null;
}

function readPatternTarget(svg: SVGSVGElement | undefined, gap: number, size: number): PatternTarget | null {
  if (!svg) return null;
  const pattern = svg.querySelector<SVGPatternElement>("pattern");
  const circle = pattern?.querySelector<SVGCircleElement>("circle") ?? null;
  return { svg, pattern, circle, gap, size };
}

function captureFlightLayers(stage: HTMLElement): FlightLayerCache {
  const svgs = Array.from(stage.querySelectorAll<SVGSVGElement>(".react-flow__background"));
  return {
    viewportEl: stage.querySelector<HTMLElement>(".react-flow__viewport"),
    siblings: Array.from(stage.querySelectorAll<HTMLElement>("[data-fleet-sibling]")),
    fleetEdges: Array.from(stage.querySelectorAll<HTMLElement>("[data-fleet-edge], .cf-fleet-edge")),
    focusedFace: stage.querySelector<HTMLElement>('[data-room-face="focused"]'),
    focusedOuterShell: stage.querySelector<HTMLElement>('[data-room-shell="outer"]'),
    focusedInnerShell: stage.querySelector<HTMLElement>('[data-room-shell="inner"]'),
    interiorMains: Array.from(stage.querySelectorAll<HTMLElement>('[data-interior="main"]')),
    interiorOverflows: Array.from(stage.querySelectorAll<HTMLElement>('[data-interior="overflow"]')),
    coarseGrid: readPatternTarget(svgs[0], COARSE_GRID_GAP, COARSE_GRID_SIZE),
    fineGrid: readPatternTarget(svgs[1], FINE_GRID_GAP, FINE_GRID_SIZE),
  };
}

/** True when interior nodes or PatchEdge cables mounted or remounted after the flight cache was captured. */
function interiorLayersStale(stage: HTMLElement, layers: FlightLayerCache): boolean {
  if (layers.interiorMains.length <= 1) return true;
  for (const el of layers.interiorMains) {
    if (!el.isConnected) return true;
  }
  for (const el of layers.interiorOverflows) {
    if (!el.isConnected) return true;
  }
  const cachedCount = layers.interiorMains.length + layers.interiorOverflows.length;
  return stage.querySelectorAll("[data-interior]").length !== cachedCount;
}

function syncDotPattern(target: PatternTarget | null, vp: Viewport) {
  if (!target?.pattern) return;
  const scaledGap = target.gap * vp.zoom || 1;
  const offset = scaledGap / 2;
  target.pattern.setAttribute("x", String(vp.x % scaledGap));
  target.pattern.setAttribute("y", String(vp.y % scaledGap));
  target.pattern.setAttribute("width", String(scaledGap));
  target.pattern.setAttribute("height", String(scaledGap));
  target.pattern.setAttribute("patternTransform", `translate(-${offset},-${offset})`);
  if (target.circle) {
    const r = (target.size * vp.zoom) / 2;
    target.circle.setAttribute("cx", String(r));
    target.circle.setAttribute("cy", String(r));
    target.circle.setAttribute("r", String(r));
  }
}

/** Write composite-only opacity directly to each cached layer element. */
function applyLayerOpacities(layers: FlightLayerCache, rawDive: number, forceFleetEdgesVisible = false) {
  const dive = clamp01(rawDive);
  const siblingOp = clamp01(1 - Math.max(0, dive - 0.1) * 1.9).toFixed(3);
  const fleetEdgeOp = forceFleetEdgesVisible ? "1" : clamp01(1 - Math.max(0, dive - 0.72) * 3.8).toFixed(3);
  const faceOp = clamp01(1 - Math.max(0, dive - 0.04) * 3.4).toFixed(3);
  const outerShellOp = clamp01(1 - Math.max(0, dive - 0.08) * 2.4).toFixed(3);
  const innerShellOp = clamp01((dive - 0.12) * 2.2).toFixed(3);
  const mainOp = clamp01((dive - 0.06) * 2.35).toFixed(3);
  const overflowOp = clamp01((dive - 0.52) * 2.6).toFixed(3);
  const coarseOp = clamp01(1 - dive * 1.55).toFixed(3);
  const fineOp = clamp01((dive - 0.22) * 1.35).toFixed(3);

  for (const el of layers.siblings) el.style.opacity = siblingOp;
  for (const el of layers.fleetEdges) el.style.opacity = fleetEdgeOp;
  if (layers.focusedFace) layers.focusedFace.style.opacity = faceOp;
  if (layers.focusedOuterShell) layers.focusedOuterShell.style.opacity = outerShellOp;
  if (layers.focusedInnerShell) layers.focusedInnerShell.style.opacity = innerShellOp;
  for (const el of layers.interiorMains) el.style.opacity = mainOp;
  for (const el of layers.interiorOverflows) el.style.opacity = overflowOp;
  if (layers.coarseGrid) layers.coarseGrid.svg.style.opacity = coarseOp;
  if (layers.fineGrid) layers.fineGrid.svg.style.opacity = fineOp;
}

/** Clear inline flight opacities so declarative CSS resting rules govern future re-renders. */
function clearFlightLayerOpacities(layers: FlightLayerCache, settledDive: number) {
  const dive = clamp01(settledDive);
  for (const el of layers.siblings) el.style.opacity = "";
  for (const el of layers.fleetEdges) el.style.opacity = "";
  if (layers.focusedFace) layers.focusedFace.style.opacity = "";
  if (layers.focusedOuterShell) layers.focusedOuterShell.style.opacity = "";
  if (layers.focusedInnerShell) layers.focusedInnerShell.style.opacity = "";
  for (const el of layers.interiorMains) el.style.opacity = "";
  for (const el of layers.interiorOverflows) el.style.opacity = "";
  if (layers.coarseGrid) layers.coarseGrid.svg.style.opacity = dive >= 0.5 ? "0" : "1";
  if (layers.fineGrid) layers.fineGrid.svg.style.opacity = dive >= 0.5 ? "1" : "0";
}

/** Smooth wheel/button zoom that preserves consistent scroll-to-zoom everywhere on the canvas. */
function useSmoothZoom(ref: RefObject<HTMLDivElement | null>, isFlyingRef: RefObject<boolean>, onZoomStop?: () => void) {
  const { getViewport, setViewport } = useReactFlow();
  const reduced = usePrefersReducedMotion();
  const target = useRef<{ zoom: number; sx: number; sy: number; wx: number; wy: number } | null>(null);
  const frame = useRef(0);
  const last = useRef(0);
  const reducedRef = useRef(reduced);
  useEffect(() => {
    reducedRef.current = reduced;
  }, [reduced]);

  const stop = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    target.current = null;
    onZoomStop?.();
  }, [onZoomStop]);

  const zoomAt = useCallback(
    (factor: number, sx: number, sy: number, smooth: boolean) => {
      if (isFlyingRef.current) return;
      const vp = getViewport();
      const base = target.current?.zoom ?? vp.zoom;
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, base * factor));
      const wx = (sx - vp.x) / vp.zoom;
      const wy = (sy - vp.y) / vp.zoom;
      if (!smooth || reducedRef.current) {
        stop();
        void setViewport({ x: sx - wx * next, y: sy - wy * next, zoom: next });
        return;
      }
      target.current = { zoom: next, sx, sy, wx, wy };
      if (!frame.current) {
        last.current = performance.now();
        const tick = (now: number) => {
          const t = target.current;
          if (!t || isFlyingRef.current) {
            frame.current = 0;
            return;
          }
          const { zoom } = getViewport();
          const dt = Math.min(now - last.current, 64);
          last.current = now;
          const nextZ = Math.exp(
            Math.log(zoom) + (Math.log(t.zoom) - Math.log(zoom)) * (1 - Math.exp(-dt / ZOOM_TAU)),
          );
          const done = Math.abs(nextZ - t.zoom) / t.zoom < ZOOM_DONE;
          const z = done ? t.zoom : nextZ;
          void setViewport({ x: t.sx - t.wx * z, y: t.sy - t.wy * z, zoom: z });
          if (done) {
            frame.current = 0;
            target.current = null;
          } else {
            frame.current = requestAnimationFrame(tick);
          }
        };
        frame.current = requestAnimationFrame(tick);
      }
    },
    [getViewport, isFlyingRef, setViewport, stop],
  );

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(".react-flow__pane")) return;
      e.preventDefault();
      e.stopPropagation();
      const mode = e.deltaMode === 1 ? 0.05 : e.deltaMode ? 1 : 0.002;
      const mult = e.ctrlKey ? 10 : 1;
      const delta = Math.max(-Math.log(ZOOM_STEP), Math.min(Math.log(ZOOM_STEP), -e.deltaY * mode * mult));
      if (!delta) return;
      const rect = el.getBoundingClientRect();
      zoomAt(Math.exp(delta), e.clientX - rect.left, e.clientY - rect.top, !e.ctrlKey || Math.abs(delta) > SMOOTH_ABOVE);
    };
    el.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      el.removeEventListener("wheel", onWheel, { capture: true });
      cancelAnimationFrame(frame.current);
    };
  }, [ref, zoomAt]);

  const zoomBy = useCallback(
    (factor: number) => {
      const el = ref.current;
      if (!el) return;
      zoomAt(factor, el.clientWidth / 2, el.clientHeight / 2, true);
    },
    [ref, zoomAt],
  );

  return { zoomBy, stop };
}

/* -------------------------------------------------------------------------- */
/*  Fleet Legend & Status Indicator Helpers                                   */
/* -------------------------------------------------------------------------- */

const LEGEND_ITEMS: { key: string; label: string; match: (l: Link) => boolean; swatch: ReactNode }[] = [
  {
    key: "converged",
    label: STATE_META.converged.label,
    match: (l) => l.tone === "quiet" && !l.flowing,
    swatch: <line x1="0" y1="3" x2="18" y2="3" stroke={TONE_STROKE.quiet} strokeWidth="1.5" />,
  },
  {
    key: "flowing",
    label: "Update on its way",
    match: (l) => l.flowing,
    swatch: (
      <>
        <line x1="0" y1="3" x2="18" y2="3" stroke={TONE_STROKE.quiet} strokeWidth="1" />
        <path d={PACKET_PATH} transform="translate(6 0) scale(1.5)" fill={PACKET_FILL.quiet} />
      </>
    ),
  },
  {
    key: "drift",
    label: STATE_META.drift.label,
    match: (l) => l.tone === "warn",
    swatch: <line x1="0" y1="3" x2="18" y2="3" stroke={TONE_STROKE.warn} strokeWidth="1.5" />,
  },
  {
    key: "act",
    label: STATE_META["human-action"].label,
    match: (l) => l.tone === "act",
    swatch: <line x1="0" y1="3" x2="18" y2="3" stroke={TONE_STROKE.act} strokeWidth="1.5" />,
  },
  {
    key: "broken",
    label: STATE_META.offline.label,
    match: (l) => l.broken,
    swatch: <line x1="0" y1="3" x2="18" y2="3" stroke={TONE_STROKE.bad} strokeWidth="1.5" strokeDasharray="3 3" />,
  },
];

function Legend({ links }: { links: Link[] }) {
  const shown = LEGEND_ITEMS.filter((item) => links.some(item.match));
  if (shown.length === 0) return null;
  return (
    <div
      data-fleet-sibling=""
      className="pointer-events-auto hidden flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-panel/95 px-2.5 py-1.5 text-xs text-muted-foreground shadow-sm shadow-black/30 md:flex"
    >
      {shown.map(({ key, label, swatch }) => (
        <span key={key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <svg aria-hidden width={18} height={6} viewBox="0 0 18 6" className="shrink-0">
            {swatch}
          </svg>
          {label}
        </span>
      ))}
    </div>
  );
}

function ControlButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onClick}
          aria-label={label}
          className="size-10 pointer-coarse:size-11"
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

/* -------------------------------------------------------------------------- */
/*  Public Wrapper & Single-World Patchboard Map                              */
/* -------------------------------------------------------------------------- */

export function MachineMap(props: MachineMapProps) {
  return (
    <ReactFlowProvider>
      <MapCanvas {...props} />
    </ReactFlowProvider>
  );
}

function MapCanvas({
  role,
  onOpenMachine,
  onInvite,
  className,
  source: machine,
  followers: allFollowers,
  latestRevision: latest,
  syncing = NO_SYNCING,
  selfId,
  publishing = false,
  customizeId,
  onCustomizeChange,
  onSourceLookSave,
  harnessesByMachine,
  routingAvailable = true,
  surfaces = EMPTY_SURFACES,
  supportedSurfaces,
  surfaceSummaries = EMPTY_SUMMARIES,
  harnessActions,
  activeMachineId,
  onActiveMachineChange,
}: MachineMapProps) {
  const store = useMapStore();
  const reduced = usePrefersReducedMotion();
  const { getViewport, setViewport } = useReactFlow();
  const stageRef = useRef<HTMLDivElement>(null);

  const visible = useMemo(
    () => (role === "source" ? allFollowers : allFollowers.filter((f) => f.id === selfId)),
    [role, allFollowers, selfId],
  );
  const syncingIds = useMemo(() => new Set(syncing), [syncing]);
  const rowKey = visible.map((f) => f.id).join(",");
  const defaultPositions = useMemo(
    () => defaultLayout(role === "source" ? [...(rowKey ? rowKey.split(",") : []), ADD_ID] : rowKey ? rowKey.split(",") : []),
    [role, rowKey],
  );
  const sourceActive = publishing || visible.some((f) => syncingIds.has(f.id));

  /* ---------- Customize Sheet State ---------- */
  const [ownCustomizeId, setOwnCustomizeId] = useState<string | null>(null);
  const requestedId = customizeId === undefined ? ownCustomizeId : customizeId;
  const sheetId = requestedId === SOURCE_ID || visible.some((f) => f.id === requestedId) ? requestedId : null;
  const sourceLookAtOpen = useRef<string | undefined>(undefined);

  const setCustomize = useCallback(
    (id: string | null) => {
      if (onSourceLookSave && id === SOURCE_ID && sheetId !== SOURCE_ID) {
        const seeded = store.looks[SOURCE_ID] ?? fromPublishedLook(machine.look);
        if (store.looks[SOURCE_ID] === undefined && seeded !== undefined) mapStore.setLook(SOURCE_ID, seeded);
        sourceLookAtOpen.current = JSON.stringify(seeded ?? null);
      }
      if (onSourceLookSave && sheetId === SOURCE_ID && id !== SOURCE_ID) {
        const local = mapStore.look(SOURCE_ID);
        const before = sourceLookAtOpen.current;
        if (before === undefined ? local !== undefined : JSON.stringify(local ?? null) !== before) {
          onSourceLookSave(toPublishedLook(local));
        }
        sourceLookAtOpen.current = undefined;
      }
      setOwnCustomizeId(id);
      onCustomizeChange?.(id);
    },
    [onCustomizeChange, onSourceLookSave, sheetId, store.looks, machine.look],
  );

  /* ---------- Machine Looks & Interior Metrics ---------- */
  const looks = useMemo(() => {
    const out: Record<string, ResolvedLook> = {
      [SOURCE_ID]: resolveLook(SOURCE_ID, machine.hostname, machine.platform, {
        ...fromPublishedLook(machine.look),
        ...store.looks[SOURCE_ID],
      }),
    };
    for (const f of visible) out[f.id] = resolveLook(f.id, f.name, f.platform, store.looks[f.id]);
    return out;
  }, [store.looks, visible, machine.hostname, machine.platform, machine.look]);

  const machineOrder = useMemo(
    () => [
      { id: SOURCE_ID, kind: "source" as const, hostname: machine.hostname, state: null as Follower["state"] | null, isSelf: role === "source" },
      ...visible.map((f) => ({
        id: f.id,
        kind: "follower" as const,
        hostname: f.name,
        state: f.state ?? null,
        isSelf: role === "follower" && f.id === selfId,
      })),
    ],
    [machine.hostname, role, selfId, visible],
  );

  const interiorMetricsById = useMemo(() => {
    const out: Record<string, MachineInteriorMetrics> = {};
    for (const m of machineOrder) {
      out[m.id] = computeInteriorMetrics(harnessesByMachine?.[m.id]?.harnesses);
    }
    return out;
  }, [harnessesByMachine, machineOrder]);

  /* ---------- Single-World Room, Flight & Inspection State ---------- */
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [ownActiveId, setOwnActiveId] = useState<string | null>(null);
  const [isFlying, setIsFlying] = useState(false);
  const [flightDir, setFlightDir] = useState<"in" | "out">("in");
  const [hoveredCat, setHoveredCat] = useState<SurfaceCategory | null>(null);
  const [lockedCat, setLockedCat] = useState<SurfaceCategory | null>(null);
  const [hoveredHarness, setHoveredHarness] = useState<HarnessId | null>(null);
  const [inspectedTarget, setInspectedTarget] = useState<{ machineId: string; harnessId: HarnessId } | null>(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [fleetDragged, setFleetDragged] = useState(() => Object.keys(mapStore.positions(role)).length > 0);
  const [fleetOffsets, setFleetOffsets] = useState<Record<string, XY>>(() => mapStore.positions(role));
  const [panHintMachineId, setPanHintMachineId] = useState<string | null>(null);

  const flightRafRef = useRef<number | null>(null);
  const prepRafRef = useRef<number | null>(null);
  const liveVpRef = useRef<Viewport | null>(null);
  const savedFleetVpRef = useRef<Viewport | null>(null);
  const zoomRangeRef = useRef<{ fleetZoom: number; interiorZoom: number }>({
    fleetZoom: 0.18,
    interiorZoom: 0.86,
  });
  const focusedIdRef = useRef<string | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const isFlyingRef = useRef(false);
  const activeFlightLayersRef = useRef<FlightLayerCache | null>(null);
  const [pendingRestore, setPendingRestore] = useState<{ machineId: string; snapshotId: string } | null>(null);
  const interiorDraggedRef = useRef(false);
  const panHintDismissedRef = useRef(false);
  const downWheelHitsRef = useRef<number[]>([]);
  const panHintTimerRef = useRef<number | null>(null);

  const activeId = ownActiveId;
  const setActiveIdSynced = useCallback(
    (next: string | null) => {
      activeIdRef.current = next;
      setOwnActiveId(next);
      onActiveMachineChange?.(next);
    },
    [onActiveMachineChange],
  );

  useEffect(() => {
    focusedIdRef.current = focusedId;
  }, [focusedId]);

  const fleetPositions = useMemo(() => {
    const out: Record<string, XY> = {};
    for (const [id, pos] of Object.entries(defaultPositions)) {
      out[id] = fleetOffsets[id] ?? pos;
    }
    return out;
  }, [defaultPositions, fleetOffsets]);

  const fleetBounds = useMemo(() => computeFleetBounds(fleetPositions), [fleetPositions]);

  const diveFromZoom = useCallback((zoom: number) => {
    const { fleetZoom, interiorZoom } = zoomRangeRef.current;
    if (interiorZoom <= fleetZoom * 1.05) return zoom > fleetZoom ? 1 : 0;
    return clamp01(Math.log(Math.max(0.05, zoom) / fleetZoom) / Math.log(interiorZoom / fleetZoom));
  }, []);

  const clearTrackedFlightLayers = useCallback((settledDive?: number) => {
    if (activeFlightLayersRef.current) {
      clearFlightLayerOpacities(activeFlightLayersRef.current, settledDive ?? 0);
      activeFlightLayersRef.current = null;
    }
    const stage = stageRef.current;
    if (!stage) return;
    // Sweep every room face, shell, and sibling wrapper so departing cards never keep stale inline opacity.
    for (const el of stage.querySelectorAll<HTMLElement>(
      "[data-room-face], [data-room-shell], [data-fleet-sibling], [data-fleet-edge], .cf-fleet-edge, [data-interior]",
    )) {
      el.style.opacity = "";
    }
    if (settledDive !== undefined) {
      clearFlightLayerOpacities(captureFlightLayers(stage), settledDive);
    }
  }, []);

  const syncRestingOpacities = useCallback(
    (dive: number) => {
      clearTrackedFlightLayers(dive);
    },
    [clearTrackedFlightLayers],
  );

  const cancelFlight = useCallback(() => {
    if (prepRafRef.current !== null) {
      cancelAnimationFrame(prepRafRef.current);
      prepRafRef.current = null;
    }
    if (flightRafRef.current !== null) {
      cancelAnimationFrame(flightRafRef.current);
      flightRafRef.current = null;
      if (liveVpRef.current) {
        void setViewport(liveVpRef.current, { duration: 0 });
      }
    }
    clearTrackedFlightLayers();
    isFlyingRef.current = false;
    setIsFlying(false);
  }, [clearTrackedFlightLayers, setViewport]);

  const { zoomBy, stop: stopZoom } = useSmoothZoom(stageRef, isFlyingRef);

  const computeFleetViewport = useCallback((): Viewport => {
    const stage = stageRef.current;
    const viewW = stage?.clientWidth || 1080;
    const viewH = stage?.clientHeight || 640;
    return viewportForBounds(fleetBounds, viewW, viewH, {
      padding: 0.06,
      minZoom: 0.08,
      maxZoom: 1.15 / WORLD_SCALE,
    });
  }, [fleetBounds]);

  const computeInteriorViewport = useCallback(
    (machineId: string, fitFull = false): Viewport => {
      const stage = stageRef.current;
      const viewW = stage?.clientWidth || 1080;
      const viewH = stage?.clientHeight || 640;
      const pos = fleetPositions[machineId] ?? { x: 0, y: 0 };
      const metrics = interiorMetricsById[machineId] ?? computeInteriorMetrics(undefined);
      const targetHeight = fitFull ? metrics.expandedHeight : metrics.initialFrameHeight;
      return viewportForBounds(
        { x: pos.x, y: pos.y, width: NODE_W, height: targetHeight },
        viewW,
        viewH,
        { padding: fitFull ? 0.08 : 0.06, minZoom: 0.28, maxZoom: 1.04 },
      );
    },
    [fleetPositions, interiorMetricsById],
  );

  const flyTo = useCallback(
    (
      to: Viewport,
      opts: {
        durationMs: number;
        fromOverride?: Viewport;
        forceFleetEdgesVisible?: boolean;
        onComplete?: () => void;
      },
    ) => {
      cancelFlight();
      stopZoom();
      const stage = stageRef.current;
      if (!stage) return;
      const viewW = stage.clientWidth || window.innerWidth;
      const viewH = stage.clientHeight || window.innerHeight;
      const from = opts.fromOverride ?? liveVpRef.current ?? getViewport();
      let layers = captureFlightLayers(stage);
      activeFlightLayersRef.current = layers;

      const showFleetEdges = Boolean(opts.forceFleetEdgesVisible);
      if (reduced || opts.durationMs <= 16) {
        liveVpRef.current = to;
        void setViewport(to, { duration: 0 });
        applyLayerOpacities(layers, diveFromZoom(to.zoom), showFleetEdges);
        opts.onComplete?.();
        return;
      }

      const startTime = performance.now();
      isFlyingRef.current = true;
      applyLayerOpacities(layers, diveFromZoom(from.zoom), showFleetEdges);
      setIsFlying(true);

      const tick = (now: number) => {
        if (focusedIdRef.current !== null && interiorLayersStale(stage, layers)) {
          layers = captureFlightLayers(stage);
          activeFlightLayersRef.current = layers;
        }
        const raw = Math.min(1, (now - startTime) / opts.durationMs);
        const u = PORTAL_EASE(raw);
        const vp = interpolateProjectiveViewport(from, to, u, viewW, viewH);
        liveVpRef.current = vp;

        if (layers.viewportEl) {
          layers.viewportEl.style.transform = `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`;
        }
        syncDotPattern(layers.coarseGrid, vp);
        syncDotPattern(layers.fineGrid, vp);
        applyLayerOpacities(layers, diveFromZoom(vp.zoom), showFleetEdges);

        if (raw < 1) {
          flightRafRef.current = requestAnimationFrame(tick);
        } else {
          flightRafRef.current = null;
          isFlyingRef.current = false;
          void setViewport(to, { duration: 0 });
          setIsFlying(false);
          opts.onComplete?.();
        }
      };

      flightRafRef.current = requestAnimationFrame(tick);
    },
    [cancelFlight, diveFromZoom, getViewport, reduced, setViewport, stopZoom],
  );

  /* ---------- Build Unified Nodes & Edges ---------- */
  const focusedMeta = machineOrder.find((m) => m.id === focusedId) ?? null;
  const focusedSet = focusedId ? harnessesByMachine?.[focusedId] : undefined;

  const builtNodes = useMemo((): UnifiedMapNode[] => {
    const out: UnifiedMapNode[] = [];
    const fleetDraggable = activeId === null && focusedId === null;

    out.push({
      id: SOURCE_ID,
      type: "machine",
      domAttributes: machineNodeAttributes(SOURCE_ID),
      position: fleetPositions[SOURCE_ID] ?? { x: -NODE_W / 2, y: 0 },
      draggable: fleetDraggable,
      selectable: activeId === null,
      deletable: false,
      zIndex: focusedId === SOURCE_ID ? 2 : 1,
      ariaLabel: `${looks[SOURCE_ID].name}, the Source${role === "source" ? ", this machine" : ""}${latest === undefined ? "" : `, revision ${latest}`}${publishing ? ", publishing" : ""}`,
      data: {
        kind: "source",
        hostname: machine.hostname,
        endpoint: role === "follower" ? machine.endpoint : undefined,
        platform: machine.platform,
        look: looks[SOURCE_ID],
        revision: latest,
        latest,
        state: null,
        isSelf: role === "source",
        active: sourceActive,
        publishing,
        harnesses: harnessesByMachine?.[SOURCE_ID]?.harnesses,
        expandedHeight: interiorMetricsById[SOURCE_ID]?.expandedHeight ?? NODE_H,
      },
    });

    for (const f of visible) {
      const look = looks[f.id];
      const behind = latest !== undefined && f.revision !== undefined && (f.revision === null || f.revision < latest);
      out.push({
        id: f.id,
        type: "machine",
        domAttributes: machineNodeAttributes(f.id),
        position: fleetPositions[f.id] ?? { x: 0, y: NODE_H },
        draggable: fleetDraggable,
        selectable: activeId === null,
        deletable: false,
        zIndex: focusedId === f.id ? 2 : 1,
        ariaLabel: `${look.name}${f.state === undefined ? "" : `, ${STATE_META[f.state].label}`}${f.revision === undefined ? "" : `, revision ${f.revision ?? "none"}`}${behind ? `, revision ${latest} waiting` : ""}${role === "follower" ? ", this machine" : ""}`,
        data: {
          kind: "follower",
          hostname: f.name,
          platform: f.platform,
          look,
          revision: f.revision,
          latest,
          state: f.state ?? null,
          isSelf: role === "follower" && f.id === selfId,
          active: syncingIds.has(f.id),
          publishing: false,
          harnesses: harnessesByMachine?.[f.id]?.harnesses,
          expandedHeight: interiorMetricsById[f.id]?.expandedHeight ?? NODE_H,
        },
      });
    }

    if (role === "source") {
      out.push({
        id: ADD_ID,
        type: "add",
        position: fleetPositions[ADD_ID] ?? { x: 0, y: NODE_H },
        draggable: false,
        selectable: false,
        deletable: false,
        zIndex: 1,
        data: {},
      });
    }

    if (focusedMeta) {
      const origin = fleetPositions[focusedMeta.id] ?? { x: 0, y: 0 };
      const metrics = interiorMetricsById[focusedMeta.id] ?? computeInteriorMetrics(undefined);
      const harnesses = focusedSet?.harnesses;
      const machineName = looks[focusedMeta.id]?.name ?? focusedMeta.hostname;

      out.push({
        id: `interior-hub-${focusedMeta.id}`,
        type: "canonfig-hub",
        position: { x: origin.x + ROOM_PAD_X, y: origin.y + metrics.hubOffsetY },
        draggable: true,
        selectable: false,
        deletable: false,
        zIndex: 20,
        data: {
          machineId: focusedMeta.id,
          harnesses: harnesses ?? [],
          keptSkills: focusedSet?.keptSkills ?? [],
        },
      });

      if (harnesses === undefined || harnesses.length === 0) {
        out.push({
          id: `interior-empty-${focusedMeta.id}`,
          type: "empty-interior",
          position: {
            x: origin.x + RACK_OFFSET_X,
            y: origin.y + (harnesses === undefined ? ROOM_PAD_TOP : Math.round((NODE_H - 220) / 2)),
          },
          draggable: true,
          selectable: false,
          zIndex: 20,
          data: {
            machineId: focusedMeta.id,
            machineName,
            machineState: focusedMeta.state ?? null,
            kind: harnesses === undefined ? "unreported" : "none",
          },
        });
      } else {
        harnesses.forEach((h, i) => {
          out.push({
            id: `interior-h-${focusedMeta.id}-${h.id}`,
            type: "harness-rack",
            position: { x: origin.x + RACK_OFFSET_X, y: origin.y + (metrics.rackOffsets[i] ?? ROOM_PAD_TOP) },
            draggable: true,
            selectable: false,
            zIndex: 20,
            data: {
              machineId: focusedMeta.id,
              machineName,
              isSelf: focusedMeta.isSelf,
              localEditable: focusedSet?.localEditable ?? false,
              busy: focusedSet?.busy ?? false,
              harness: h,
              overflow: i >= 4,
            },
          });
        });
      }
    }

    return out;
  }, [
    activeId,
    fleetPositions,
    focusedId,
    focusedMeta,
    focusedSet,
    harnessesByMachine,
    interiorMetricsById,
    latest,
    looks,
    machine.endpoint,
    machine.hostname,
    machine.platform,
    publishing,
    role,
    selfId,
    sourceActive,
    syncingIds,
    visible,
  ]);

  const [nodes, setNodes, onNodesChange] = useNodesState<UnifiedMapNode>(builtNodes);

  const handleNodesChange = useCallback(
    (changes: NodeChange<UnifiedMapNode>[]) => {
      const safe = changes.filter((c) => c.type !== "remove");
      if (safe.length === 0) return;
      onNodesChange(safe);
      for (const c of safe) {
        if (c.type === "position" && !c.dragging && c.position && c.id !== ADD_ID) {
          if (c.id.startsWith("interior-")) {
            interiorDraggedRef.current = true;
          } else {
            const nextPos = c.position;
            setFleetDragged(true);
            setFleetOffsets((prev) => {
              const next = { ...prev, [c.id]: nextPos };
              mapStore.setPositions(role, next);
              return next;
            });
          }
        }
      }
    },
    [onNodesChange, role],
  );

  const graphSignature = `${focusedId ?? "fleet"}:${rowKey}:${role}:${layoutVersion}`;
  const lastGraphSigRef = useRef(graphSignature);

  useLayoutEffect(() => {
    const graphChanged = lastGraphSigRef.current !== graphSignature;
    if (graphChanged) {
      lastGraphSigRef.current = graphSignature;
      interiorDraggedRef.current = false;
    }
    setNodes((prev) =>
      mergeMapNodes(prev, builtNodes, {
        graphChanged,
        interiorDragged: interiorDraggedRef.current,
      }),
    );
  }, [builtNodes, graphSignature, setNodes]);

  useEffect(() => {
    if (focusedId && activeId && !isFlying) {
      requestAnimationFrame(() => syncRestingOpacities(1));
    } else if (!focusedId && !isFlying) {
      requestAnimationFrame(() => syncRestingOpacities(0));
    }
  }, [activeId, focusedId, isFlying, layoutVersion, harnessesByMachine, surfaces, syncRestingOpacities]);

  const selectedFleetId = activeId === null ? (nodes.find((n) => n.selected)?.id ?? null) : null;
  const fleetEdges = useMemo((): (SyncEdgeType | Edge)[] => {
    const out: (SyncEdgeType | Edge)[] = visible.map((f) => {
      const name = looks[f.id].name;
      if (f.state === undefined || f.revision === undefined || latest === undefined) {
        return {
          id: `e-${f.id}`,
          source: SOURCE_ID,
          target: f.id,
          selectable: false,
          focusable: false,
          zIndex: 3,
          className: "cf-fleet-edge",
          ariaLabel: `${name}: enrolled`,
          style: {
            stroke: "var(--border-strong)",
            strokeWidth: 1.15 * WORLD_SCALE,
          },
        };
      }
      const link = linkFor(
        { state: f.state, revision: f.revision, schedule: f.schedule ?? "Scheduled", behind: f.behind },
        latest,
        syncingIds.has(f.id),
      );
      return {
        id: `e-${f.id}`,
        source: SOURCE_ID,
        target: f.id,
        type: "sync",
        selectable: false,
        focusable: false,
        zIndex: 3,
        ariaLabel: `${name}: ${STATE_META[link.state].label}. ${link.detail ?? STATE_META[link.state].hint}`,
        data: { link, name, emphasis: selectedFleetId === f.id || selectedFleetId === SOURCE_ID },
      };
    });
    if (role === "source") {
      out.push({
        id: `e-${ADD_ID}`,
        source: SOURCE_ID,
        target: ADD_ID,
        selectable: false,
        focusable: false,
        zIndex: 3,
        className: "cf-fleet-edge",
        style: {
          stroke: "var(--border-strong)",
          strokeWidth: WORLD_SCALE,
          strokeDasharray: `${2 * WORLD_SCALE} ${4 * WORLD_SCALE}`,
        },
      });
    }
    return out;
  }, [latest, looks, role, selectedFleetId, syncingIds, visible]);

  const fleetLinks = useMemo((): Link[] => {
    const links: Link[] = [];
    for (const e of fleetEdges) {
      if (e.type === "sync" && e.data && "link" in e.data) {
        links.push((e as SyncEdgeType).data!.link);
      }
    }
    return links;
  }, [fleetEdges]);

  const edges = useMemo((): Edge[] => {
    const harnesses = focusedSet?.harnesses;
    if (!focusedMeta || !harnesses || harnesses.length === 0) {
      return fleetEdges;
    }
    const hubId = `interior-hub-${focusedMeta.id}`;
    const patchEdges: PatchEdgeType[] = [];
    harnesses.forEach((h, index) => {
      const managed = isHarnessManaged(h);
      const tone: PatchEdgeData["tone"] = !managed
        ? "muted"
        : h.state === "failed"
          ? "bad"
          : h.state === "human-action"
            ? "act"
            : h.state === "drift"
              ? "warn"
              : h.state === "converged"
                ? "ok"
                : "neutral";
      const targetId = `interior-h-${focusedMeta.id}-${h.id}`;
      const overflow = index >= 4;

      if (!routingAvailable) {
        patchEdges.push({
          id: `wire-${focusedMeta.id}-bus-${h.id}`,
          source: hubId,
          sourceHandle: "bus",
          target: targetId,
          targetHandle: "in",
          type: "patch",
          selectable: false,
          focusable: false,
          zIndex: 10,
          data: {
            category: null,
            harnessId: h.id,
            active: managed,
            tone,
            overflow,
          },
        });
        return;
      }

      const receiving = effectiveSurfacesFor(h.id, surfaces, supportedSurfaces);
      for (const cat of SURFACE_CATEGORIES) {
        if (!receiving.includes(cat)) continue;
        const bypassedLocalMcp = cat === "mcp" && h.preserveMcp;
        patchEdges.push({
          id: `wire-${focusedMeta.id}-${cat}-${h.id}`,
          source: hubId,
          sourceHandle: cat,
          target: targetId,
          targetHandle: "in",
          type: "patch",
          selectable: false,
          focusable: false,
          zIndex: 10,
          data: {
            category: cat,
            harnessId: h.id,
            active: managed && !bypassedLocalMcp,
            tone: bypassedLocalMcp ? "warn" : tone,
            overflow,
          },
        });
      }
    });
    return [...fleetEdges, ...patchEdges];
  }, [fleetEdges, focusedMeta, focusedSet?.harnesses, routingAvailable, supportedSurfaces, surfaces]);

  /* ---------- Camera Flight Actions ---------- */
  const enterRoom = useCallback(
    (machineId: string) => {
      if (activeIdRef.current === machineId) return;
      cancelFlight();
      setHoveredCat(null);
      setLockedCat(null);
      setHoveredHarness(null);
      setInspectedTarget(null);
      setPanHintMachineId(null);
      panHintDismissedRef.current = false;
      downWheelHitsRef.current = [];

      const fromVp = liveVpRef.current ?? getViewport();
      savedFleetVpRef.current = fromVp;
      const targetVp = computeInteriorViewport(machineId);
      zoomRangeRef.current = {
        fleetZoom: Math.min(fromVp.zoom, targetVp.zoom * 0.45),
        interiorZoom: targetVp.zoom,
      };

      setFlightDir("in");
      if (!reduced) {
        isFlyingRef.current = true;
        setIsFlying(true);
      }
      focusedIdRef.current = machineId;
      setFocusedId(machineId);
      setActiveIdSynced(machineId);

      const startFlight = () => {
        if (focusedIdRef.current !== machineId) return;
        flyTo(targetVp, {
          durationMs: FLIGHT_MS,
          fromOverride: fromVp,
          onComplete: () => syncRestingOpacities(1),
        });
      };

      prepRafRef.current = requestAnimationFrame(() => {
        prepRafRef.current = requestAnimationFrame(() => {
          prepRafRef.current = null;
          startFlight();
        });
      });
    },
    [cancelFlight, computeInteriorViewport, flyTo, getViewport, reduced, setActiveIdSynced, syncRestingOpacities],
  );

  const exitRoom = useCallback(() => {
    const departingId = activeIdRef.current ?? focusedIdRef.current;
    if (!departingId) return;
    cancelFlight();
    setHoveredCat(null);
    setLockedCat(null);
    setHoveredHarness(null);
    setInspectedTarget(null);
    setPanHintMachineId(null);

    setFlightDir("out");
    setActiveIdSynced(null);

    // Wait one frame so unmounting a docked IssueInspectorPanel restores full stage width before measuring fleetVp.
    prepRafRef.current = requestAnimationFrame(() => {
      prepRafRef.current = null;
      const fleetVp = computeFleetViewport();
      savedFleetVpRef.current = fleetVp;
      const curVp = liveVpRef.current ?? getViewport();
      zoomRangeRef.current = {
        fleetZoom: fleetVp.zoom,
        interiorZoom: Math.max(curVp.zoom, fleetVp.zoom * 2.2),
      };

      flyTo(fleetVp, {
        durationMs: FLIGHT_MS,
        fromOverride: curVp,
        forceFleetEdgesVisible: true,
        onComplete: () => {
          focusedIdRef.current = null;
          setFocusedId(null);
          requestAnimationFrame(() => {
            syncRestingOpacities(0);
            stageRef.current?.querySelector<HTMLElement>(`[data-map-node="${CSS.escape(departingId)}"]`)?.focus();
          });
        },
      });
    });
  }, [cancelFlight, computeFleetViewport, flyTo, getViewport, setActiveIdSynced, syncRestingOpacities]);

  const switchRoom = useCallback(
    (nextId: string) => {
      if (nextId === activeIdRef.current) return;
      cancelFlight();
      setHoveredCat(null);
      setLockedCat(null);
      setHoveredHarness(null);
      setInspectedTarget(null);
      setPanHintMachineId(null);
      panHintDismissedRef.current = false;
      downWheelHitsRef.current = [];

      const startSwitch = () => {
        const fleetVp = computeFleetViewport();
        savedFleetVpRef.current = fleetVp;
        const targetVp = computeInteriorViewport(nextId);

        if (reduced) {
          focusedIdRef.current = nextId;
          setFocusedId(nextId);
          setActiveIdSynced(nextId);
          zoomRangeRef.current = { fleetZoom: fleetVp.zoom, interiorZoom: targetVp.zoom };
          liveVpRef.current = targetVp;
          void setViewport(targetVp, { duration: 0 });
          requestAnimationFrame(() => syncRestingOpacities(1));
          return;
        }

        const stage = stageRef.current;
        const viewW = stage?.clientWidth || window.innerWidth;
        const viewH = stage?.clientHeight || window.innerHeight;
        const fromPos = fleetPositions[activeIdRef.current ?? ""] ?? { x: 0, y: 0 };
        const toPos = fleetPositions[nextId] ?? { x: 0, y: 0 };
        const midWorldX = (fromPos.x + toPos.x) / 2 + NODE_W / 2;
        const midWorldY = (fromPos.y + toPos.y) / 2 + NODE_H / 2;
        const midZoom = Math.max(fleetVp.zoom * 1.06, Math.min(fleetVp.zoom * 1.24, targetVp.zoom * 0.34));
        const midVp: Viewport = {
          x: viewW / 2 - midWorldX * midZoom,
          y: viewH / 2 - midWorldY * midZoom,
          zoom: midZoom,
        };

        setFlightDir("out");
        flyTo(midVp, {
          durationMs: HOP_LEG1_MS,
          onComplete: () => {
            clearTrackedFlightLayers();
            setFlightDir("in");
            if (!reduced) {
              isFlyingRef.current = true;
              setIsFlying(true);
            }
            focusedIdRef.current = nextId;
            setFocusedId(nextId);
            setActiveIdSynced(nextId);
            prepRafRef.current = requestAnimationFrame(() => {
              prepRafRef.current = requestAnimationFrame(() => {
                prepRafRef.current = null;
                const freshTargetVp = computeInteriorViewport(nextId);
                zoomRangeRef.current = {
                  fleetZoom: Math.min(fleetVp.zoom, freshTargetVp.zoom * 0.45),
                  interiorZoom: freshTargetVp.zoom,
                };
                flyTo(freshTargetVp, {
                  durationMs: HOP_LEG2_MS,
                  fromOverride: midVp,
                  onComplete: () => syncRestingOpacities(1),
                });
              });
            });
          },
        });
      };

      // Wait one frame so closing a docked IssueInspectorPanel restores full stage width before computing viewports.
      prepRafRef.current = requestAnimationFrame(() => {
        prepRafRef.current = null;
        startSwitch();
      });
    },
    [cancelFlight, clearTrackedFlightLayers, computeFleetViewport, computeInteriorViewport, fleetPositions, flyTo, reduced, setActiveIdSynced, setViewport, syncRestingOpacities],
  );

  // Sync controlled activeMachineId changes from parent breadcrumbs (e.g. clicking "Machines" in PageHeader).
  useEffect(() => {
    if (activeMachineId === undefined) return;
    if (activeMachineId === null && activeIdRef.current !== null) {
      exitRoom();
    } else if (activeMachineId !== null && activeMachineId !== activeIdRef.current) {
      if (activeIdRef.current === null) enterRoom(activeMachineId);
      else switchRoom(activeMachineId);
    }
  }, [activeMachineId, enterRoom, exitRoom, switchRoom]);

  // Fit cleanly on initial mount and container resize (e.g. side panel opening or closing).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const fitCurrent = () => {
      if (isFlyingRef.current) return;
      const id = activeIdRef.current;
      const vp = id ? computeInteriorViewport(id) : computeFleetViewport();
      liveVpRef.current = vp;
      if (!id) savedFleetVpRef.current = vp;
      void setViewport(vp, { duration: 0 });
      syncRestingOpacities(id ? 1 : 0);
    };
    const ro = new ResizeObserver(fitCurrent);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [computeFleetViewport, computeInteriorViewport, setViewport, syncRestingOpacities]);

  // Refit smoothly when follower count changes while on Fleet view.
  const prevRowKey = useRef(rowKey);
  useEffect(() => {
    if (prevRowKey.current === rowKey) return;
    prevRowKey.current = rowKey;
    if (activeIdRef.current === null) {
      const vp = computeFleetViewport();
      liveVpRef.current = vp;
      savedFleetVpRef.current = vp;
      void setViewport(vp, { duration: reduced ? 0 : 240, ease: VIEW_EASE });
    }
  }, [computeFleetViewport, reduced, rowKey, setViewport]);

  // Escape hierarchy: close Issue Inspector -> close CustomizeSheet -> exit Machine room.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (inspectedTarget !== null) {
        setInspectedTarget(null);
        return;
      }
      if (sheetId !== null) {
        setCustomize(null);
        return;
      }
      if (activeIdRef.current !== null) {
        exitRoom();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [exitRoom, inspectedTarget, setCustomize, sheetId]);

  useEffect(() => {
    return () => {
      if (prepRafRef.current !== null) cancelAnimationFrame(prepRafRef.current);
      if (flightRafRef.current !== null) cancelAnimationFrame(flightRafRef.current);
      if (panHintTimerRef.current !== null) window.clearTimeout(panHintTimerRef.current);
    };
  }, []);

  /* ---------- Tall-Room Pan Hint ---------- */
  const activeTallRoom =
    activeId !== null && (interiorMetricsById[activeId]?.expandedHeight ?? NODE_H) > NODE_H + 8;

  const dismissPanHint = useCallback(() => {
    panHintDismissedRef.current = true;
    setPanHintMachineId(null);
    if (panHintTimerRef.current !== null) {
      window.clearTimeout(panHintTimerRef.current);
      panHintTimerRef.current = null;
    }
  }, []);

  const handleStageWheelCapture = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      if (!activeTallRoom || !activeId || panHintDismissedRef.current) return;
      if (e.deltaY <= 0) return;
      const now = performance.now();
      const recent = downWheelHitsRef.current.filter((t) => now - t < 1800);
      recent.push(now);
      downWheelHitsRef.current = recent;
      if (recent.length >= 2) {
        setPanHintMachineId(activeId);
        if (panHintTimerRef.current !== null) window.clearTimeout(panHintTimerRef.current);
        panHintTimerRef.current = window.setTimeout(() => {
          setPanHintMachineId(null);
        }, 5500);
      }
    },
    [activeId, activeTallRoom],
  );

  const fitFullRoom = useCallback(() => {
    if (!activeId) return;
    dismissPanHint();
    const vp = computeInteriorViewport(activeId, true);
    liveVpRef.current = vp;
    void setViewport(vp, { duration: reduced ? 0 : 280, ease: VIEW_EASE });
  }, [activeId, computeInteriorViewport, dismissPanHint, reduced, setViewport]);

  const handleFitView = useCallback(() => {
    stopZoom();
    if (activeId) {
      fitFullRoom();
      return;
    }
    const vp = computeFleetViewport();
    liveVpRef.current = vp;
    savedFleetVpRef.current = vp;
    void setViewport(vp, { duration: reduced ? 0 : 260, ease: VIEW_EASE });
  }, [activeId, computeFleetViewport, fitFullRoom, reduced, setViewport, stopZoom]);

  const handleResetLayout = useCallback(() => {
    stopZoom();
    if (activeId) {
      interiorDraggedRef.current = false;
      setLayoutVersion((v) => v + 1);
      const vp = computeInteriorViewport(activeId, false);
      liveVpRef.current = vp;
      void setViewport(vp, { duration: reduced ? 0 : 260, ease: VIEW_EASE });
      return;
    }
    mapStore.resetPositions(role);
    setFleetOffsets({});
    setFleetDragged(false);
    setLayoutVersion((v) => v + 1);
    const vp = viewportForBounds(computeFleetBounds(defaultPositions), stageRef.current?.clientWidth || 1080, stageRef.current?.clientHeight || 640, {
      padding: 0.06,
      minZoom: 0.08,
      maxZoom: 1.15 / WORLD_SCALE,
    });
    liveVpRef.current = vp;
    savedFleetVpRef.current = vp;
    void setViewport(vp, { duration: reduced ? 0 : 260, ease: VIEW_EASE });
  }, [activeId, computeInteriorViewport, defaultPositions, reduced, role, setViewport, stopZoom]);

  /* ---------- Docked Issue Inspector Lookup ---------- */
  const inspectedEntry = useMemo(() => {
    if (!inspectedTarget) return null;
    const set = harnessesByMachine?.[inspectedTarget.machineId];
    const harness = set?.harnesses?.find((h) => h.id === inspectedTarget.harnessId);
    if (!harness || !harness.issue) return null;
    const meta = machineOrder.find((m) => m.id === inspectedTarget.machineId);
    const machineName = looks[inspectedTarget.machineId]?.name ?? meta?.hostname ?? inspectedTarget.machineId;
    return {
      machineId: inspectedTarget.machineId,
      machineName,
      isSelf: meta?.isSelf ?? false,
      harness,
      issue: harness.issue,
    };
  }, [harnessesByMachine, inspectedTarget, looks, machineOrder]);

  const openIssue = useCallback(
    (machineId: string, harnessId: HarnessId) => {
      setCustomize(null);
      setInspectedTarget({ machineId, harnessId });
    },
    [setCustomize],
  );

  const toggleCustomize = useCallback(
    (id: string) => {
      setInspectedTarget(null);
      setCustomize(sheetId === id ? null : id);
    },
    [setCustomize, sheetId],
  );

  const openDetails = useCallback(
    (id: string) => {
      setInspectedTarget(null);
      setCustomize(null);
      onOpenMachine?.(id);
    },
    [onOpenMachine, setCustomize],
  );

  const actions = useMemo<MapActions>(
    () => ({
      role,
      enterRoom,
      exitRoom,
      openDetails,
      invite: () => onInvite?.(),
      toggleCustomize,
      customizingId: sheetId,
      focusedId,
      activeId,
      focusCat: hoveredCat ?? lockedCat,
      lockedCat,
      setHoveredCat,
      toggleLockedCat: (cat) => setLockedCat((prev) => (prev === cat ? null : cat)),
      hoveredHarness,
      setHoveredHarness,
      inspectedIssue: inspectedEntry
        ? {
            machineId: inspectedEntry.machineId,
            harnessId: inspectedEntry.harness.id,
            category: inspectedEntry.issue.category,
          }
        : null,
      openIssue,
      routingAvailable,
      requestRestoreSnapshot: harnessActions?.onRestoreSnapshot
        ? (machineId, snapshotId) => setPendingRestore({ machineId, snapshotId })
        : undefined,
      surfaces,
      supportedSurfaces,
      surfaceSummaries,
      harnessActions,
    }),
    [
      activeId,
      enterRoom,
      exitRoom,
      focusedId,
      harnessActions,
      hoveredCat,
      hoveredHarness,
      inspectedEntry,
      lockedCat,
      onInvite,
      openDetails,
      openIssue,
      role,
      routingAvailable,
      sheetId,
      supportedSurfaces,
      surfaceSummaries,
      surfaces,
      toggleCustomize,
    ],
  );

  const sheetTarget =
    sheetId === null
      ? null
      : sheetId === SOURCE_ID
        ? {
            id: SOURCE_ID,
            hostname: machine.hostname,
            saved: { ...fromPublishedLook(machine.look), ...store.looks[SOURCE_ID] },
            resolved: looks[SOURCE_ID],
            shared: Boolean(onSourceLookSave),
          }
        : (() => {
            const f = visible.find((x) => x.id === sheetId);
            return f
              ? {
                  id: f.id,
                  hostname: f.name,
                  saved: store.looks[f.id],
                  resolved: looks[f.id],
                  shared: false,
                }
              : null;
          })();

  const activeMachineMeta = activeId ? machineOrder.find((m) => m.id === activeId) ?? null : null;

  return (
    <MapActionsContext value={actions}>
      <div className={cn("cf-map relative flex h-full w-full min-h-0 flex-1 overflow-hidden", className)}>
        <div
          ref={stageRef}
          data-canvas-stage=""
          data-in-room={focusedId !== null ? "true" : "false"}
          data-flying={isFlying ? "true" : "false"}
          data-flight-dir={flightDir}
          onWheelCapture={handleStageWheelCapture}
          onPointerDownCapture={() => {
            if (panHintMachineId !== null) dismissPanHint();
          }}
          className="relative min-w-0 flex-1 overflow-hidden bg-panel"
        >
          {/* Smooth room sub-toolbar overlaid cleanly at the top of the canvas when inside a machine */}
          <div
            data-map-bar={activeId !== null ? "visible" : "hidden-down"}
            aria-hidden={activeId === null}
            inert={activeId === null ? true : undefined}
            className="pointer-events-none absolute inset-x-0 top-0 z-20 flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-panel/92 px-3 py-1.5 backdrop-blur-sm"
          >
            <div className="pointer-events-auto flex min-w-0 items-center gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={exitRoom} className="shrink-0 gap-1.5">
                <ArrowLeft className="size-3.5" />
                Back to fleet
              </Button>
              <span aria-hidden className="h-4 w-px shrink-0 bg-border" />
              {activeMachineMeta && (
                <Select value={activeMachineMeta.id} onValueChange={switchRoom}>
                  <SelectTrigger
                    aria-label="Switch machine"
                    className="h-8 w-auto max-w-64 min-w-36 gap-2 border-border bg-background/80 px-2.5 text-sm font-medium"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {machineOrder.map((m) => {
                      const look = looks[m.id];
                      const statusKind =
                        m.state === "drift"
                          ? "warn"
                          : m.state === "human-action"
                            ? "act"
                            : m.state === "failed"
                              ? "bad"
                              : m.state === "offline"
                                ? "offline"
                                : "ok";
                      return (
                        <SelectItem key={m.id} value={m.id}>
                          <span className="flex items-center gap-2">
                            <MachineLookTile kind={m.kind} look={look} size="xs" />
                            <span className="truncate font-medium">
                              <bdi dir="auto">{look.name}</bdi>
                            </span>
                            {m.state && <StatusMark kind={statusKind} className="size-3 shrink-0" />}
                            {m.isSelf && <span className="text-xs text-faint">This machine</span>}
                          </span>
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              )}
            </div>

            {activeMachineMeta && (
              <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
                {activeTallRoom && (
                  <Button type="button" size="sm" variant="ghost" onClick={fitFullRoom} className="gap-1.5">
                    <CornersOut className="size-3.5" />
                    Fit all
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => toggleCustomize(activeMachineMeta.id)}
                  className="gap-1.5"
                >
                  <PaintBrush className="size-3.5" />
                  Customize
                </Button>
                {onOpenMachine && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => openDetails(activeMachineMeta.id)}
                    className="gap-1.5"
                  >
                    <SlidersHorizontal className="size-3.5" />
                    Machine details
                  </Button>
                )}
              </div>
            )}
          </div>

          <ReactFlow<UnifiedMapNode, Edge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={handleNodesChange}
            onMoveEnd={(_e, vp) => {
              if (!isFlyingRef.current) {
                liveVpRef.current = vp;
                if (activeIdRef.current === null) savedFleetVpRef.current = vp;
              }
            }}
            minZoom={MIN_ZOOM}
            maxZoom={MAX_ZOOM}
            panOnDrag
            zoomOnScroll={false}
            zoomOnPinch
            zoomOnDoubleClick={false}
            preventScrolling
            nodesConnectable={false}
            elementsSelectable={activeId === null}
            deleteKeyCode={null}
            attributionPosition="top-right"
            proOptions={{ hideAttribution: false }}
          >
            {/* Coarse fleet dot grid */}
            <Background
              id="cf-coarse-grid"
              variant={BackgroundVariant.Dots}
              gap={COARSE_GRID_GAP}
              size={COARSE_GRID_SIZE}
              color="var(--border)"
            />
            {/* Fine interior room dot grid */}
            <Background
              id="cf-fine-grid"
              variant={BackgroundVariant.Dots}
              gap={FINE_GRID_GAP}
              size={FINE_GRID_SIZE}
              color="var(--border)"
              style={{ opacity: 0 }}
            />

            {role === "follower" && activeId === null && (
              <Panel position="top-left">
                <div
                  data-fleet-sibling=""
                  className="pointer-events-auto flex items-center gap-1.5 rounded-md border border-border bg-panel/95 px-2.5 py-1.5 text-xs text-muted-foreground shadow-sm shadow-black/30"
                >
                  <EyeSlash className="size-3.5 shrink-0 text-faint" />
                  <span>
                    Other machines aren't shown from a <Term term="Follower Machine" />
                  </span>
                </div>
              </Panel>
            )}

            <Panel position="bottom-left">
              <Legend links={fleetLinks} />
            </Panel>

            {panHintMachineId !== null && panHintMachineId === activeId && (
              <Panel position="bottom-center">
                <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-border-strong bg-panel/95 py-1 pr-1.5 pl-3 text-xs text-muted-foreground shadow-lg shadow-black/40">
                  <span>Drag to pan, scroll to zoom</span>
                  <Button type="button" size="xs" variant="outline" onClick={fitFullRoom} className="h-6 rounded-full px-2.5 text-xs">
                    Fit all
                  </Button>
                </div>
              </Panel>
            )}

            <Panel position="bottom-right">
              <div className="pointer-events-auto flex items-center gap-0.5 rounded-md border border-border bg-panel/95 p-0.5 shadow-sm shadow-black/30">
                <ControlButton label="Zoom in" onClick={() => zoomBy(ZOOM_STEP)}>
                  <MagnifyingGlassPlus className="size-4" />
                </ControlButton>
                <ControlButton label="Zoom out" onClick={() => zoomBy(1 / ZOOM_STEP)}>
                  <MagnifyingGlassMinus className="size-4" />
                </ControlButton>
                <ControlButton label={activeId ? "Fit room" : "Fit map"} onClick={handleFitView}>
                  <CornersOut className="size-4" />
                </ControlButton>
                {(fleetDragged || activeId !== null) && (
                  <ControlButton
                    label={activeId ? "Reset room layout" : "Reset map layout"}
                    onClick={handleResetLayout}
                  >
                    <ArrowCounterClockwise className="size-4" />
                  </ControlButton>
                )}
              </div>
            </Panel>
          </ReactFlow>
        </div>

        {/* Docked Conflict / Issue Inspector */}
        {inspectedEntry && (
          <IssueInspectorPanel
            key={`${inspectedEntry.machineId}:${inspectedEntry.harness.id}`}
            machineId={inspectedEntry.machineId}
            machineName={inspectedEntry.machineName}
            isSelf={inspectedEntry.isSelf}
            harness={inspectedEntry.harness}
            issue={inspectedEntry.issue}
            latestRevision={latest}
            onResolve={harnessActions?.onResolveIssue}
            onClose={() => setInspectedTarget(null)}
          />
        )}

        {/* Canonfig's real Customize appearance sheet */}
        <AnimatePresence>
          {sheetTarget && (
            <CustomizeSheet
              key={sheetTarget.id}
              id={sheetTarget.id}
              hostname={sheetTarget.hostname}
              saved={sheetTarget.saved}
              look={sheetTarget.resolved}
              shared={sheetTarget.shared}
              onClose={() => setCustomize(null)}
            />
          )}
        </AnimatePresence>

        {/* Snapshot-level restore confirmation disclosing all affected harnesses and exclusion side effects */}
        {(() => {
          if (!pendingRestore) return null;
          const set = harnessesByMachine?.[pendingRestore.machineId];
          const affected = (set?.harnesses ?? []).filter((h) => h.snapshot === pendingRestore.snapshotId);
          const affectedNames = affected.map((h) => HARNESS_NAMES[h.id]).join(", ");
          const firstAffected = affected[0]?.id ?? "codex";
          const restoreBusy = Boolean(set?.busy);
          return (
            <Dialog open onOpenChange={(open) => { if (!open) setPendingRestore(null); }}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>
                    Restore takeover snapshot <Mono>{pendingRestore.snapshotId}</Mono>?
                  </DialogTitle>
                  <DialogDescription>
                    {affected.length > 0
                      ? `This snapshot covers ${affectedNames} (plus any other harness files captured in this snapshot). Restoring writes back every entry in the snapshot and excludes those harnesses and resources from future Canonfig sync until you include them again.`
                      : "Restoring writes back every entry captured in this takeover snapshot and excludes its harnesses and resources from future Canonfig sync until you include them again."}
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setPendingRestore(null)}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={restoreBusy}
                    onClick={() => {
                      const target = pendingRestore;
                      setPendingRestore(null);
                      harnessActions?.onRestoreSnapshot?.(target.machineId, firstAffected, target.snapshotId);
                    }}
                  >
                    Restore snapshot
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          );
        })()}
      </div>
    </MapActionsContext>
  );
}
