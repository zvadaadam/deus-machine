/**
 * A step only the person can take, on one line of the transcript: whose step it is, what holds
 * now, and the button that does it. Every word on the card is here. A finished step loses its
 * outline and reads as any quiet line, and no state changes the card's height.
 */
import { createElement } from "react";
import { ArrowUpRight, Check, Cpu } from "lucide-react";
import type { PersonStep } from "@shared/person-step";
import { getAgentLogo } from "@/assets/agents";
import { Button } from "@/components/ui/button";
import { CopyIcon } from "@/components/ui/copy-icon";
import { ItemIcon } from "@/features/customize/ui/ItemIcon";
import { GitHubIcon } from "@/shared/components/icons/GitHubIcon";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { cn } from "@/shared/lib/utils";

/** Why no button here can do the step. */
export type PersonStepBlock = "other-computer" | "soon" | "missing" | "customize-off";

export type PersonStepState =
  | { status: "checking" }
  /**
   * `again`: a sign-in that stopped working. `setup`: the button opens the page where it is set up.
   * `busy`: the button was pressed and nothing has answered yet.
   */
  | {
      status: "todo";
      way?: "install" | "again" | "setup" | "off" | "check" | "unchecked";
      busy?: boolean;
    }
  /** Under way. A sign-in's button opens its page again; a device login asks for `code`. */
  | { status: "doing"; code?: string; install?: { percent?: number } }
  | { status: "done"; as?: string }
  /** The status could not be read. The button reads it again. */
  | { status: "unknown" }
  | { status: "unavailable"; why: PersonStepBlock };

export interface PersonStepCardProps {
  step: PersonStep;
  name: string;
  /** An app's mark in the catalog. */
  icon?: string;
  state: PersonStepState;
  onAction: () => void;
}

const BLOCKED: Record<PersonStepBlock, string> = {
  "other-computer": "Sign in on the computer running Deus",
  soon: "Not available in Deus yet",
  missing: "Not available on this computer",
  "customize-off": "Customize is off",
};

interface Reading {
  status: string;
  action?: string;
  /** The button leaves Deus for a page in the browser. */
  leaves?: boolean;
}

function readTodo(step: PersonStep, way: Extract<PersonStepState, { status: "todo" }>["way"]) {
  const app = step.step === "app";
  switch (way) {
    case "install":
      return { status: "Not installed", action: "Install" };
    case "off":
      return { status: "Off", action: "Open Customize" };
    case "unchecked":
      return { status: "Not checked", action: "Open Customize" };
    case "check":
      return { status: "Couldn’t check", action: "Open Customize" };
    case "again":
      return { status: "Signed out", action: "Sign in again" };
    case "setup":
      return app
        ? { status: "Not connected", action: "Open Customize" }
        : { status: "Not signed in", action: "Open AI Providers" };
    case undefined:
      return app
        ? { status: "Not connected", action: "Connect" }
        : { status: "Not signed in", action: "Sign in" };
  }
}

function read(step: PersonStep, state: PersonStepState): Reading {
  switch (state.status) {
    case "checking":
      return { status: "Checking…" };
    case "todo":
      return readTodo(step, state.way);
    case "doing": {
      if (state.install) {
        const { percent } = state.install;
        return { status: percent === undefined ? "Installing…" : `Installing · ${percent}%` };
      }
      return {
        status: state.code ? "Enter" : "Waiting for sign-in…",
        action: step.step === "github" ? "Open GitHub" : "Open again",
        leaves: true,
      };
    }
    case "done": {
      const done = step.step === "app" ? "Connected" : "Signed in";
      return { status: state.as ? `${done} as ${state.as}` : done };
    }
    case "unknown":
      return { status: "Couldn’t check", action: "Check again" };
    case "unavailable":
      return { status: BLOCKED[state.why] };
  }
}

function StepMark({ step, name, icon }: Pick<PersonStepCardProps, "step" | "name" | "icon">) {
  switch (step.step) {
    case "github":
      return <GitHubIcon className="size-3.5 shrink-0" />;
    case "agent":
      return createElement(getAgentLogo(step.agent) ?? Cpu, {
        className: "size-3.5 shrink-0",
        "aria-hidden": true,
      });
    case "app":
      return (
        <ItemIcon
          icon={icon}
          name={name}
          size="sm"
          className="size-3.5 rounded-none border-0 bg-transparent"
        />
      );
  }
}

/** A one-time device code. The whole chip copies it, for a page open on this device. */
function DeviceCode({ code }: { code: string }) {
  const { copy, copied } = useCopyToClipboard();
  return (
    <button
      type="button"
      onClick={() => void copy(code)}
      aria-label={`Copy code ${code}`}
      className="control-interaction text-text-primary hover:bg-control-hover active:bg-control-pressed relative -my-0.5 -ml-0.5 inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.5 font-mono whitespace-nowrap pointer-coarse:after:absolute pointer-coarse:after:-inset-3"
    >
      {code}
      <CopyIcon copied={copied} className="text-text-tertiary size-3" />
    </button>
  );
}

export function PersonStepCard({ step, name, icon, state, onAction }: PersonStepCardProps) {
  const { status, action, leaves } = read(step, state);
  const done = state.status === "done";
  const busy = state.status === "todo" && !!state.busy;
  return (
    // The transcript is itself a polite log. Only the status announces.
    <div role="group" aria-label={name} aria-live="off" className="@container max-w-md">
      <div
        className={cn(
          "flex min-h-12 items-center gap-2 rounded-lg px-2 text-sm inset-ring transition-shadow @sm:min-h-10 pointer-coarse:min-h-14",
          done ? "inset-ring-transparent" : "inset-ring-border-strong"
        )}
      >
        <StepMark step={step} name={name} icon={icon} />
        <div className="flex min-w-0 flex-1 flex-col gap-x-2 @sm:flex-row @sm:items-baseline">
          <span
            className={cn(
              "max-w-full shrink-0 truncate font-medium",
              done ? "text-foreground/70" : "text-foreground"
            )}
          >
            {name}
          </span>
          <span
            role="status"
            className="text-text-tertiary flex min-w-0 items-center gap-1 tabular-nums"
          >
            <span className="truncate" title={status}>
              {status}
            </span>
            {state.status === "doing" && state.code && <DeviceCode code={state.code} />}
            {done && <Check aria-hidden className="text-success size-3.5 shrink-0" />}
          </span>
        </div>
        {action && (
          <Button
            size="xs"
            variant={state.status === "todo" ? "default" : "outline"}
            // Not `disabled`: that would take keyboard focus off the button just pressed.
            aria-disabled={busy}
            onClick={busy ? undefined : onAction}
            className="relative aria-disabled:pointer-events-none aria-disabled:opacity-50 pointer-coarse:h-8 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
          >
            {action}
            {leaves && <ArrowUpRight className="size-3 opacity-60" />}
          </Button>
        )}
      </div>
    </div>
  );
}
