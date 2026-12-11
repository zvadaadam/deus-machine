export const ONBOARDING_STEPS = ["welcome", "sign-in", "tools", "projects"] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export function stepIndex(step: OnboardingStep): number {
  return ONBOARDING_STEPS.indexOf(step);
}

export function advanceOnboardingStep(current: OnboardingStep, direction: 1 | -1): OnboardingStep {
  const nextIndex = Math.max(
    0,
    Math.min(stepIndex(current) + direction, ONBOARDING_STEPS.length - 1)
  );
  return ONBOARDING_STEPS[nextIndex]!;
}

export type { RecentProject } from "@shared/types/onboarding";
