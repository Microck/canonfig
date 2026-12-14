// Official harness brand marks and compact machine-card footprint strips.
import { cn } from "@/lib/utils";
import { HARNESS_NAMES, type HarnessId } from "@/shared/metadata";
import { isHarnessManaged, type MachineHarness } from "./harnesses";

const LOGOS = import.meta.glob<string>("./logos/*.png", { eager: true, import: "default" });

/** Official harness mark on a neutral tile; harnesses without a bundled mark show their initial. */
export function HarnessLogo({
  id,
  size = "md",
  dimmed = false,
}: {
  id: HarnessId;
  size?: "xs" | "sm" | "md" | "lg";
  dimmed?: boolean;
}) {
  const src = LOGOS[`./logos/${id}.png`];
  const boxClass =
    size === "xs"
      ? "size-5 rounded-[4px]"
      : size === "sm"
        ? "size-6 rounded-[5px]"
        : size === "lg"
          ? "size-9 rounded-lg"
          : "size-7 rounded-md";
  const imgClass =
    size === "xs"
      ? "size-3"
      : size === "sm"
        ? "size-3.5"
        : size === "lg"
          ? "size-[22px]"
          : "size-[18px]";
  const px = size === "xs" ? 12 : size === "sm" ? 14 : size === "lg" ? 22 : 18;
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center border border-border bg-background",
        boxClass,
        dimmed && "opacity-45 grayscale",
      )}
    >
      {src ? (
        <img src={src} alt="" width={px} height={px} draggable={false} className={cn(imgClass, "object-contain")} />
      ) : (
        <span className="text-xs font-semibold text-muted-foreground">{HARNESS_NAMES[id].charAt(0)}</span>
      )}
    </span>
  );
}

/** Compact harness mark strip on a Fleet machine card showing up to 4 harnesses and any overflow count. */
export function HarnessFootprintStrip({
  harnesses,
  maxVisible = 4,
}: {
  harnesses: readonly MachineHarness[] | undefined;
  maxVisible?: number;
}) {
  if (harnesses === undefined) {
    return <span className="text-xs text-faint">Awaiting harness report</span>;
  }
  const active = harnesses.filter((h) => h.installed || h.listed);
  if (active.length === 0) {
    return <span className="text-xs text-faint">No harnesses detected</span>;
  }
  const shown = active.slice(0, maxVisible);
  const rest = active.length - shown.length;
  return (
    <div className="flex min-w-0 items-center gap-1" aria-label={`${active.length} harnesses`}>
      {shown.map((h) => {
        const managed = isHarnessManaged(h);
        const dotColor =
          h.state === "drift"
            ? "bg-warn"
            : h.state === "human-action"
              ? "bg-act"
              : h.state === "failed"
                ? "bg-bad"
                : null;
        return (
          <span key={h.id} className="relative shrink-0" title={HARNESS_NAMES[h.id]}>
            <HarnessLogo id={h.id} size="xs" dimmed={!managed} />
            {dotColor && (
              <span
                aria-hidden
                className={cn(
                  "absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-1 ring-raised",
                  dotColor,
                )}
              />
            )}
          </span>
        );
      })}
      {rest > 0 && (
        <span className="ml-0.5 text-xs text-muted-foreground tabular-nums">+{rest}</span>
      )}
    </div>
  );
}
