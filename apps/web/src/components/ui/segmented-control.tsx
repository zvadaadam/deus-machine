import type { ReactNode } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { Glide } from "@/components/ui/glide";

type SegmentedControlProps<T extends string> = {
  label: string;
  options: readonly { value: T; label: ReactNode }[];
} & ({ mode: "tabs" } | { mode: "group"; value: T; onValueChange: (value: T) => void });

const row = "relative isolate flex items-center gap-0.5";
const item =
  "text-text-tertiary hover:text-text-primary aria-selected:text-text-primary aria-pressed:text-text-primary focus-visible:ring-ring flex h-7 items-center gap-1.5 rounded-lg px-2 text-sm transition-colors outline-none focus-visible:ring-2 aria-pressed:font-medium aria-selected:font-medium pointer-coarse:h-9";

/** The chosen item stands on the pressed fill, and the pointer's fill goes to the others only. */
function Fills({ chosen }: { chosen: "aria-selected" | "aria-pressed" }) {
  return (
    <>
      <Glide rows="button" selected={`[${chosen}=true]`} className="bg-control-hover rounded-lg" />
      <Glide
        follow={chosen}
        className="motion-safe:data-[travel]:tempo-moderate data-[travel]:ease-move bg-control-pressed rounded-lg"
      />
    </>
  );
}

/** The chosen word is heavier, and its room is kept, so its neighbours stay where they are. */
const words = (label: ReactNode) =>
  typeof label === "string" ? <span data-medium-label={label}>{label}</span> : label;

/**
 * A row of choices. The chosen one stands on a soft fill that slides to the next, and there is no track.
 * `tabs` is the tab list of the Radix `Tabs.Root` around it, `group` a set of toggle buttons.
 */
export function SegmentedControl<T extends string>(props: SegmentedControlProps<T>) {
  const { label, options } = props;
  if (props.mode === "tabs")
    return (
      <Tabs.List aria-label={label} className={row}>
        <Fills chosen="aria-selected" />
        {options.map((option) => (
          <Tabs.Trigger key={option.value} value={option.value} className={item}>
            {words(option.label)}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
    );
  return (
    <div role="group" aria-label={label} className={row}>
      <Fills chosen="aria-pressed" />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === props.value}
          onClick={() => props.onValueChange(option.value)}
          className={item}
        >
          {words(option.label)}
        </button>
      ))}
    </div>
  );
}
