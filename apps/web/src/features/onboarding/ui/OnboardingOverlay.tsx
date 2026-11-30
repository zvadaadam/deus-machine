import { useState, useEffect, useRef } from "react";
import { m, useReducedMotion } from "framer-motion";
import { match } from "ts-pattern";
import { native } from "@/platform";
import { cn } from "@/shared/lib/utils";
import { tempo } from "@/shared/lib/tempo";
import { track } from "@/platform/analytics";
import { StepIndicator } from "./components/StepIndicator";
import { WelcomeStep } from "./steps/WelcomeStep";
import { CloudSignInStep } from "./steps/CloudSignInStep";
import { AIToolsCheckStep } from "./steps/AIToolsCheckStep";
import { ProjectSelectionStep } from "./steps/ProjectSelectionStep";
import { ONBOARDING_STEPS, advanceOnboardingStep, stepIndex, type OnboardingStep } from "../types";

/** Full-screen onboarding view — dark, grain-textured, CLI-inspired. */
export function OnboardingOverlay() {
  const [currentStep, setCurrentStep] = useState<OnboardingStep>("welcome");
  const [direction, setDirection] = useState<1 | -1>(1);
  const [phase, setPhase] = useState<"enter" | "exit">();
  const prefersReducedMotion = Boolean(useReducedMotion());
  const onboardingStartRef = useRef(0);

  useEffect(() => {
    onboardingStartRef.current = Date.now();
    native.window.enterOnboarding().catch(console.error);
    return () => void native.window.exitOnboarding().catch(console.error);
  }, []);

  const trackedRef = useRef(false);
  useEffect(() => {
    if (trackedRef.current) return;
    trackedRef.current = true;
    track("onboarding_started");
  }, []);

  function commitStepChange(by: 1 | -1) {
    const next = advanceOnboardingStep(currentStep, by);
    setCurrentStep(next);
    if (by === 1) {
      track("onboarding_step_viewed", { step: stepIndex(next), step_name: next });
    }
  }

  function changeStep(by: 1 | -1) {
    if (phase === "exit") return;
    setDirection(by);
    if (prefersReducedMotion) {
      commitStepChange(by);
      setPhase(undefined);
      return;
    }
    setPhase("exit");
  }

  function finishStepExit(event: React.AnimationEvent) {
    if (event.target !== event.currentTarget || event.animationName !== "onboarding-step-exit")
      return;
    commitStepChange(direction);
    setPhase("enter");
  }

  const goForward = () => changeStep(1);
  const goBack = () => changeStep(-1);

  function handleComplete() {
    track("onboarding_completed", { duration_ms: Date.now() - onboardingStartRef.current });
  }

  return (
    <m.div
      className="fixed inset-0 flex items-center justify-center"
      style={{ zIndex: 9999 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: tempo.slow.exit }}
      transition={tempo.slow}
    >
      {/* Background: black → dark gray gradient (bottom up) */}
      <div
        className="absolute inset-0"
        style={{
          background: "linear-gradient(to top, oklch(0.14 0.005 264), oklch(0.04 0.002 264) 70%)",
        }}
      />

      {/* Film grain overlay */}
      <div className="onboarding-grain absolute inset-0 opacity-[0.035]" />

      {/* Content */}
      <div
        className={cn(
          "relative z-10 w-full max-w-[560px] px-10",
          !prefersReducedMotion &&
            "animate-[onboarding-card-enter_var(--tempo-slow)_var(--tempo-ease)]",
          currentStep === "welcome" && "h-[80vh]"
        )}
      >
        {currentStep !== "welcome" && (
          <div className="flex justify-center pb-6">
            <StepIndicator
              currentStep={stepIndex(currentStep)}
              totalSteps={ONBOARDING_STEPS.length}
            />
          </div>
        )}

        <div
          onAnimationEnd={finishStepExit}
          className={cn(
            "w-full",
            currentStep === "welcome" && "h-full",
            direction === -1 && "[--step-x:-60px]",
            phase === "exit" &&
              "animate-[onboarding-step-exit_var(--tempo-slow-exit)_var(--tempo-ease)_forwards]",
            phase === "enter" &&
              "animate-[onboarding-step-enter_var(--tempo-slow)_var(--tempo-ease)]"
          )}
        >
          {match(currentStep)
            .with("welcome", () => <WelcomeStep onNext={goForward} />)
            .with("sign-in", () => <CloudSignInStep onNext={goForward} onBack={goBack} />)
            .with("tools", () => <AIToolsCheckStep onNext={goForward} onBack={goBack} />)
            .with("projects", () => (
              <ProjectSelectionStep onBack={goBack} onComplete={handleComplete} />
            ))
            .exhaustive()}
        </div>
      </div>
    </m.div>
  );
}
