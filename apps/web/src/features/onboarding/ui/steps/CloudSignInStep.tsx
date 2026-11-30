import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Cloud, Copy, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { initialsFrom } from "@/shared/lib/formatters";
import { queryKeys } from "@/shared/api/queryKeys";
import { useDeusCloudSession } from "@/shared/hooks/useDeusCloudSession";
import { CLOUD_SETTINGS_QUERY_KEY } from "@/shared/hooks/useCloudSettings";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { capabilities } from "@/platform/capabilities";
import { cancelLogin, onLoginUrlChanged, startLogin } from "@/platform/native/deus-cloud";
import { OnboardingButton, OnboardingStepFrame } from "../components/OnboardingStepFrame";

interface CloudSignInStepProps {
  onNext: () => void;
  onBack: () => void;
}

/**
 * Step 1 — Required Deus sign-in in the desktop app.
 *
 * When `capabilities.deusCloudSignIn` is true (desktop), signing in is required
 * before continuing. In non-desktop browser preview where native loopback login
 * is unavailable, Continue remains available so local development is not blocked.
 */
export function CloudSignInStep({ onNext, onBack }: CloudSignInStepProps) {
  const queryClient = useQueryClient();
  const session = useDeusCloudSession();
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const { copy, copied } = useCopyToClipboard({ resetDelay: 1800 });

  useEffect(() => onLoginUrlChanged(setLoginUrl), []);

  const signIn = useMutation({
    mutationFn: startLogin,
    onSuccess: async (result) => {
      setLoginUrl(null);
      if (result.cancelled) return;
      if (!result.success) {
        toast.error(result.error ?? "Deus sign-in did not complete");
        return;
      }
      queryClient.setQueryData(queryKeys.deusCloud.session, result.session);
      await queryClient.invalidateQueries({ queryKey: CLOUD_SETTINGS_QUERY_KEY });
    },
    onError: (err) => {
      setLoginUrl(null);
      toast.error(err instanceof Error ? err.message : "Sign-in failed");
    },
  });

  const data = session.data;
  const signedIn = data?.signedIn === true;
  const nativeSignInSupported = capabilities.deusCloudSignIn;
  const pending = signIn.isPending && !signedIn;

  async function handleCancelSignIn() {
    if (cancelling) return;
    setCancelling(true);
    try {
      await cancelLogin();
    } finally {
      setCancelling(false);
      setLoginUrl(null);
    }
  }

  function handleBack() {
    if (pending) void cancelLogin();
    onBack();
  }

  const footerRight = signedIn ? (
    <OnboardingButton variant="primary" onClick={onNext}>
      Continue
    </OnboardingButton>
  ) : !nativeSignInSupported ? (
    <OnboardingButton variant="primary" onClick={onNext}>
      Continue
    </OnboardingButton>
  ) : !pending ? (
    <OnboardingButton variant="primary" onClick={() => signIn.mutate()}>
      Sign in
    </OnboardingButton>
  ) : null;

  return (
    <OnboardingStepFrame
      title="Sign in to Deus"
      description="Sign in to sync your account, run cloud agents, and pick up work from anywhere."
      onBack={handleBack}
      backDisabled={cancelling}
      footerRight={footerRight}
    >
      {signedIn ? (
        <div className="bg-onboarding-foreground/[0.05] flex items-center gap-3 rounded-xl px-4 py-3.5">
          <div className="bg-onboarding-foreground/10 flex size-10 shrink-0 items-center justify-center rounded-full">
            <span className="text-onboarding-foreground text-xs font-semibold">
              {initialsFrom(data?.accountName, data?.accountEmail) ?? "DC"}
            </span>
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-onboarding-foreground truncate text-sm font-medium">
              {data?.accountName ?? "Signed in"}
            </p>
            <p className="text-onboarding-foreground/50 truncate text-xs">
              {data?.accountEmail ?? data?.accountId}
            </p>
          </div>
          <span
            aria-label="Signed in"
            className="bg-success/20 text-success flex size-7 shrink-0 items-center justify-center rounded-full"
          >
            <Check className="size-4" />
          </span>
        </div>
      ) : pending ? (
        <div className="flex flex-col gap-3">
          <div className="bg-onboarding-foreground/[0.05] flex items-center gap-3 rounded-xl px-4 py-3.5">
            <div className="bg-onboarding-foreground/10 flex size-10 shrink-0 items-center justify-center rounded-full">
              <Loader2 className="text-onboarding-foreground/70 size-5 animate-spin" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-onboarding-foreground text-sm font-medium">
                Continue signing in with your browser
              </p>
              <p className="text-onboarding-foreground/45 text-xs">
                We’ll bring you back here once sign-in finishes.
              </p>
            </div>
            <OnboardingButton
              variant="secondary"
              compact
              onClick={() => void handleCancelSignIn()}
              disabled={cancelling}
            >
              Cancel sign-in
            </OnboardingButton>
          </div>

          <div className="flex items-center justify-between gap-3 px-1 text-xs">
            <span className="text-onboarding-foreground/45">Browser didn’t open?</span>
            <button
              type="button"
              disabled={!loginUrl}
              onClick={() => loginUrl && void copy(loginUrl)}
              className="control-interaction text-onboarding-foreground/75 hover:text-onboarding-foreground inline-flex items-center gap-1.5 font-medium disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? "Copied" : "Copy sign-in link"}
            </button>
          </div>
        </div>
      ) : (
        <div className="bg-onboarding-foreground/[0.05] flex items-center gap-3 rounded-xl px-4 py-3.5">
          <div className="bg-onboarding-foreground/10 flex size-10 shrink-0 items-center justify-center rounded-full">
            <Cloud className="text-onboarding-foreground/50 size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-onboarding-foreground truncate text-sm font-medium">
              {nativeSignInSupported
                ? "Deus account"
                : "Desktop sign-in is unavailable in browser preview"}
            </p>
            <p className="text-onboarding-foreground/50 truncate text-xs">
              {nativeSignInSupported
                ? "Opens your browser to authenticate"
                : "Continue to finish setting up your local workspace"}
            </p>
          </div>
        </div>
      )}
    </OnboardingStepFrame>
  );
}
