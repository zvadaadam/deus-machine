import type { ButtonHTMLAttributes, ReactNode } from "react";
import { match } from "ts-pattern";
import { cn } from "@/shared/lib/utils";

type OnboardingButtonVariant = "primary" | "secondary" | "outline" | "ghost";

interface OnboardingButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: OnboardingButtonVariant;
  compact?: boolean;
}

export function OnboardingButton({
  variant = "primary",
  compact = false,
  type = "button",
  className,
  ...props
}: OnboardingButtonProps) {
  const variantClasses = match(variant)
    .with(
      "primary",
      () =>
        "bg-onboarding-foreground text-onboarding-contrast hover:bg-onboarding-foreground/90 active:bg-onboarding-foreground/80 font-medium"
    )
    .with(
      "secondary",
      () =>
        "bg-onboarding-foreground/10 text-onboarding-foreground/80 hover:bg-onboarding-foreground/15 hover:text-onboarding-foreground font-normal"
    )
    .with(
      "outline",
      () =>
        "border border-onboarding-foreground/12 text-onboarding-foreground/80 hover:bg-onboarding-foreground/[0.06] hover:text-onboarding-foreground font-normal"
    )
    .with(
      "ghost",
      () => "text-onboarding-foreground/50 hover:text-onboarding-foreground/80 font-normal"
    )
    .exhaustive();

  return (
    <button
      type={type}
      className={cn(
        "control-interaction inline-flex shrink-0 items-center justify-center gap-2 rounded-lg text-sm disabled:cursor-not-allowed disabled:opacity-45",
        compact ? "px-3 py-1.5" : "px-5 py-2.5",
        variantClasses,
        className
      )}
      {...props}
    />
  );
}

interface OnboardingStepFrameProps {
  title: string;
  description: string;
  children: ReactNode;
  error?: string | null;
  onBack?: () => void;
  backDisabled?: boolean;
  footerRight?: ReactNode;
  className?: string;
}

export function OnboardingStepFrame({
  title,
  description,
  children,
  error,
  onBack,
  backDisabled = false,
  footerRight,
  className,
}: OnboardingStepFrameProps) {
  return (
    <div className={cn("mx-auto flex w-full max-w-[480px] flex-col gap-5", className)}>
      <div className="space-y-1.5">
        <h2 className="text-onboarding-foreground text-2xl font-semibold tracking-tight">
          {title}
        </h2>
        <p className="text-onboarding-foreground/50 text-sm leading-relaxed">{description}</p>
      </div>

      {children}

      {error && (
        <p role="alert" className="text-onboarding-foreground/75 text-xs leading-relaxed">
          {error}
        </p>
      )}

      <div className="flex items-center gap-3 pt-1">
        {onBack && (
          <OnboardingButton
            variant="ghost"
            onClick={onBack}
            disabled={backDisabled}
            className="px-3"
          >
            Back
          </OnboardingButton>
        )}
        <div className="flex-1" />
        {footerRight}
      </div>
    </div>
  );
}
