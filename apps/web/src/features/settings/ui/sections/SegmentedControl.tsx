import type { ReactNode } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { Glide } from "@/components/ui/glide";
import { cn } from "@/shared/lib/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

/**
 * Reusable `<Glide>`-backed segmented control.
 * - `mode="tabs"` renders a Radix `Tabs.List` + `Tabs.Trigger` set (`follow="aria-selected"`).
 * - `mode="group"` renders a button group (`aria-pressed`, `follow="data-selected"`).
 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onValueChange,
  mode = "group",
  size = "md",
  disabled = false,
}: {
  label: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onValueChange?: (value: T) => void;
  mode?: "tabs" | "group";
  size?: "sm" | "md";
  disabled?: boolean;
}) {
  const trackClass = cn(
    "border-border-subtle bg-bg-muted relative isolate inline-flex border",
    size === "sm" ? "rounded-lg p-0.5" : "rounded-xl p-1"
  );
  const thumbClass = cn("bg-bg-surface shadow-xs", size === "sm" ? "rounded-md" : "rounded-lg");
  const itemClass = cn(
    "text-text-muted hover:text-foreground focus-visible:ring-ring inline-flex items-center gap-2 font-medium transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50",
    size === "sm" ? "rounded-md px-3 py-1.5 text-xs" : "rounded-lg px-3 py-1.5 text-sm"
  );

  if (mode === "tabs") {
    return (
      <Tabs.List aria-label={label} className={trackClass}>
        <Glide follow="aria-selected" className={thumbClass} />
        {options.map((option) => (
          <Tabs.Trigger
            key={option.value}
            value={option.value}
            disabled={disabled || option.disabled}
            className={cn(itemClass, "data-[state=active]:text-foreground")}
          >
            {option.label}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
    );
  }

  return (
    <div role="group" aria-label={label} className={trackClass}>
      <Glide follow="data-selected" className={thumbClass} />
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            data-selected={active ? "true" : undefined}
            disabled={disabled || option.disabled}
            onClick={() => onValueChange?.(option.value)}
            className={cn(itemClass, active && "text-foreground")}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
