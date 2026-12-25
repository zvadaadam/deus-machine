import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { Plus } from "lucide-react";
import { cn } from "@/shared/lib/utils";

type SidebarRowVariant = "repo" | "workspace" | "action";

interface SidebarRowProps extends React.ComponentProps<"div"> {
  variant?: SidebarRowVariant;
  isActive?: boolean;
  asChild?: boolean;
}

/**
 * SidebarRow — V2: Jony Ive
 *
 * Active: bg-selection (warm white in light, elevated in dark)
 * Hover: 4% foreground overlay (barely visible, theme-agnostic)
 * Padding: 6px 12px (single-line rows, ~32px)
 * Touch: a workspace row is 40px, with or without its Archive button
 * Workspace items use same left padding as repo — alignment comes from 20x20 icon wrappers.
 */
const rowVariants: Record<SidebarRowVariant, string> = {
  repo: "min-h-8 py-1.5 px-3",
  workspace: "py-1.5 px-3 pointer-coarse:min-h-10",
  action: "py-1.5 px-3",
};

export const SidebarRow = React.forwardRef<HTMLDivElement, SidebarRowProps>(function SidebarRow(
  { variant = "repo", isActive = false, asChild = false, className, ...props },
  ref
) {
  const Comp = asChild ? Slot : "div";

  return (
    <Comp
      ref={ref}
      data-sidebar-row=""
      data-active={isActive || undefined}
      className={cn(
        "group/sidebar-row relative flex w-full items-center justify-between gap-3 rounded-lg",
        "transition-colors",
        rowVariants[variant],
        isActive && "bg-bg-selection",
        className
      )}
      {...props}
    />
  );
});

interface SidebarRowMainProps extends React.ComponentProps<"div"> {
  asChild?: boolean;
}

export function SidebarRowMain({ asChild = false, className, ...props }: SidebarRowMainProps) {
  const Comp = asChild ? Slot : "div";

  return <Comp className={cn("flex min-w-0 flex-1 items-center gap-2", className)} {...props} />;
}

/** Flush-left icon slot — aligns glyphs with the repo label above. */
export function SidebarRowIconSlot({ className, ...props }: React.ComponentProps<"span">) {
  return <span className={cn("flex h-5 w-3.5 shrink-0 items-center", className)} {...props} />;
}

export function SidebarRowRight({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("flex shrink-0 items-center gap-2", className)} {...props} />;
}

/** Names a section of the sidebar. Its child adds to the section. */
export function SidebarHeading({ children, title }: { children?: React.ReactNode; title: string }) {
  return (
    <div className="flex min-h-7 items-center justify-between pr-2 pl-3">
      <h2 className="text-text-muted text-xs font-medium">{title}</h2>
      {children}
    </div>
  );
}

type AddProps = Omit<React.ComponentPropsWithoutRef<"button">, "children"> & { label: string };

/** The plus beside a section's heading, once the section has something in it. */
export const SidebarHeadingAdd = React.forwardRef<HTMLButtonElement, AddProps>(
  function SidebarHeadingAdd({ label, ...props }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        aria-label={label}
        title={label}
        className="control-interaction text-text-muted hover:bg-control-hover hover:text-foreground relative grid size-6 place-items-center rounded-md pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
        {...props}
      >
        <Plus size={14} />
      </button>
    );
  }
);

/** A full row where a list's first item will be. */
export const SidebarAddRow = React.forwardRef<HTMLButtonElement, AddProps>(function SidebarAddRow(
  { label, ...props },
  ref
) {
  return (
    <SidebarRow
      variant="action"
      className="text-text-tertiary hover:text-text-secondary text-left text-base pointer-coarse:min-h-10"
      asChild
    >
      <button ref={ref} type="button" {...props}>
        <SidebarRowMain>
          <SidebarRowIconSlot>
            <Plus className="h-3.5 w-3.5" />
          </SidebarRowIconSlot>
          <span className="font-normal">{label}</span>
        </SidebarRowMain>
      </button>
    </SidebarRow>
  );
});
