import type { ReactNode } from "react";
import { Check, Copy, Loader2, Minus, X } from "lucide-react";
import { match } from "ts-pattern";
import { cn } from "@/shared/lib/utils";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { OnboardingButton } from "./OnboardingStepFrame";

export type CliRowStatus = "loading" | "ready" | "missing" | "unknown";

export interface CliRowAction {
  label: string;
  onClick: () => void;
  icon?: ReactNode;
  busy?: boolean;
  disabled?: boolean;
}

interface CliStatusRowProps {
  name: string;
  description: string;
  status: CliRowStatus;
  detail?: string;
  action?: CliRowAction;
  secondaryAction?: CliRowAction;
  copyLinkUrl?: string;
}

export function CliStatusRow({
  name,
  description,
  status,
  detail,
  action,
  secondaryAction,
  copyLinkUrl,
}: CliStatusRowProps) {
  const { copy, copied } = useCopyToClipboard({ resetDelay: 1800 });

  return (
    <div className="bg-onboarding-foreground/[0.05] flex items-center gap-3 rounded-xl px-3.5 py-2.5">
      <div
        className={cn(
          "flex h-8 w-8 shrink-0 items-center justify-center rounded-full [&>svg]:size-4",
          status === "ready"
            ? "bg-success/20 text-success"
            : "bg-onboarding-foreground/10 text-onboarding-foreground/40"
        )}
      >
        {match(status)
          .with("loading", () => <Loader2 className="text-onboarding-foreground/50 animate-spin" />)
          .with("unknown", () => <Minus role="img" aria-label="Status could not be read" />)
          .with("ready", () => <Check />)
          .with("missing", () => <X />)
          .exhaustive()}
      </div>

      <div className="min-w-0 flex-1">
        <p className="text-onboarding-foreground text-sm font-medium">{name}</p>
        <div className="flex min-w-0 items-center gap-2">
          <p className="text-onboarding-foreground/50 truncate text-xs">
            {status === "loading" ? (detail ?? "Checking…") : detail || description}
          </p>
          {copyLinkUrl && (
            <button
              type="button"
              onClick={() => void copy(copyLinkUrl)}
              className="control-interaction text-onboarding-foreground/60 hover:text-onboarding-foreground decoration-onboarding-foreground/25 inline-flex shrink-0 items-center gap-1 text-xs underline underline-offset-2"
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copied ? "Copied" : "Copy link"}
            </button>
          )}
        </div>
      </div>

      {action && (
        <OnboardingButton
          variant="primary"
          compact
          onClick={action.onClick}
          disabled={action.disabled || action.busy}
          className="gap-1.5"
        >
          {action.busy ? <Loader2 className="h-3 w-3 animate-spin" /> : action.icon}
          {action.label}
        </OnboardingButton>
      )}

      {secondaryAction && (
        <OnboardingButton
          variant="secondary"
          compact
          onClick={secondaryAction.onClick}
          disabled={secondaryAction.disabled || secondaryAction.busy}
          className="text-onboarding-foreground/70 hover:bg-onboarding-foreground/20 gap-1.5"
        >
          {secondaryAction.busy ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            secondaryAction.icon
          )}
          {secondaryAction.label}
        </OnboardingButton>
      )}
    </div>
  );
}
