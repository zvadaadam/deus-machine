import { cloneElement, type ReactElement } from "react";
import { cn } from "@/shared/lib/utils";

type SwapGlyph = ReactElement<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>;

function swapSlot(hidden: boolean, hoverClass?: string) {
  return cn(
    "col-start-1 row-start-1 transition-[opacity,scale,filter]",
    hidden && "tempo-fast-exit opacity-0 motion-safe:scale-60 motion-safe:blur-[4px]",
    hoverClass
  );
}

/**
 * Two glyphs sharing one grid cell, crossfading with opacity, scale, and blur
 * (Fluid Functionalism icon swap). Both stay mounted directly as grid children
 * so the slot never resizes and transition classes live on the SVG glyphs.
 */
export function IconSwap({
  a,
  b,
  showB,
  showBOnRowHover = false,
  className,
}: {
  a: SwapGlyph;
  b: SwapGlyph;
  showB: boolean;
  /** Also crossfade A → B while an ancestor `.group/row` is hovered (CSS-only). */
  showBOnRowHover?: boolean;
  className?: string;
}) {
  const hoverHideA =
    !showB && showBOnRowHover
      ? "group-hover/row:tempo-fast-exit group-hover/row:opacity-0 group-hover/row:motion-safe:scale-60 group-hover/row:motion-safe:blur-[4px]"
      : undefined;
  const hoverShowB =
    !showB && showBOnRowHover
      ? "group-hover/row:tempo-fast group-hover/row:opacity-100 group-hover/row:motion-safe:scale-100 group-hover/row:motion-safe:blur-none"
      : undefined;

  return (
    <span className={cn("grid shrink-0 place-items-center", className)}>
      {cloneElement(a, {
        "aria-hidden": true,
        className: cn(swapSlot(showB, hoverHideA), a.props.className),
      })}
      {cloneElement(b, {
        "aria-hidden": true,
        className: cn(swapSlot(!showB, hoverShowB), b.props.className),
      })}
    </span>
  );
}
