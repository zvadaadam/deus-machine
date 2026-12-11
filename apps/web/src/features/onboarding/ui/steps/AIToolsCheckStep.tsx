import { Check } from "lucide-react";
import { match } from "ts-pattern";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { GitHubIcon } from "@/shared/components/icons/GitHubIcon";
import { useAgentAuth } from "@/features/settings/api/settings.queries";
import {
  installLabel,
  installLocalAgent,
  localSignIn,
  readLocalAgent,
  signInLocalAgent,
  type LocalAgentState,
} from "@/features/settings/lib/local-agent-login";
import { LoginCodeForm } from "@/features/settings/ui/sections/LoginCodeForm";
import { useGhSignIn, useGhStatus } from "@/features/workspace/api";
import type { AgentHarness } from "@shared/enums";
import { HARNESSES, LOCAL_HARNESSES } from "@shared/harnesses";
import { CliStatusRow, type CliRowAction, type CliRowStatus } from "../components/CliStatusRow";
import { OnboardingButton, OnboardingStepFrame } from "../components/OnboardingStepFrame";

interface AIToolsCheckStepProps {
  onNext: () => void;
  onBack: () => void;
}

function statusOf(state: LocalAgentState): { status: CliRowStatus; detail: string } {
  return match(state)
    .with({ status: "checking" }, () => ({ status: "loading" as const, detail: "Checking…" }))
    .with({ status: "failed" }, () => ({
      status: "unknown" as const,
      detail: "Couldn’t check account",
    }))
    .with({ status: "installing" }, ({ percent }) => ({
      status: "loading" as const,
      detail: `Installing${percent !== undefined ? ` · ${percent}%` : "…"}`,
    }))
    .with(
      { status: "not-installed" },
      { status: "first-turn" },
      { status: "install-failed" },
      ({ detail }) => ({ status: "missing" as const, detail })
    )
    .with({ status: "signed-out" }, ({ login }) => ({
      status: login ? ("loading" as const) : ("missing" as const),
      detail: login ? "Waiting for sign-in…" : "Sign in on this computer",
    }))
    .with({ status: "signed-in" }, ({ account }) => ({ status: "ready" as const, detail: account }))
    .exhaustive();
}

function getGitHubInitials(displayName: string | null, login: string | null): string {
  if (displayName) {
    const parts = displayName.trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
    return displayName.slice(0, 2).toUpperCase();
  }
  if (login) return login.slice(0, 2).toUpperCase();
  return "GH";
}

export function AIToolsCheckStep({ onNext, onBack }: AIToolsCheckStepProps) {
  const auth = useAgentAuth();
  const ghStatus = useGhStatus();
  const ghAuthLogin = useGhSignIn();

  function providerRow(harness: AgentHarness) {
    const state = readLocalAgent(auth, harness);
    const signIn = localSignIn(state);
    const install = installLabel(state);

    let action: CliRowAction | undefined;
    if (signIn?.kind === "start") {
      action = {
        label: "Sign in",
        onClick: () => void signInLocalAgent(harness, signIn.auth),
      };
    } else if (install) {
      action = {
        label: install,
        onClick: () => void installLocalAgent(harness),
      };
    }

    const secondaryAction: CliRowAction | undefined =
      state.status === "failed" || state.status === "signed-out"
        ? { label: "Check again", onClick: () => void auth.refetch() }
        : undefined;

    const copyLinkUrl =
      state.status === "signed-out" ? (state.login?.url ?? state.login?.codeUrl) : undefined;

    return {
      codeLoginId: signIn?.kind === "code" ? signIn.loginId : undefined,
      ...statusOf(state),
      action,
      secondaryAction,
      copyLinkUrl,
    };
  }

  const ghInstalled = ghStatus.data?.isInstalled;
  const ghAuthenticated = ghStatus.data?.isAuthenticated === true;
  const ghLogin = ghStatus.data?.login ?? null;
  const ghDisplayName = ghStatus.data?.displayName ?? null;
  const ghAvatarUrl = ghStatus.data?.avatarUrl ?? null;
  const ghProfileUrl = ghStatus.data?.htmlUrl ?? (ghLogin ? `https://github.com/${ghLogin}` : null);

  const ghCliAvailable = ghStatus.isLoading ? null : (ghInstalled ?? false);
  const ghChecking = ghCliAvailable === true && (ghStatus.isLoading || ghAuthLogin.isPending);
  const ghRowStatus: CliRowStatus =
    ghCliAvailable === null || ghChecking
      ? "loading"
      : ghCliAvailable === true && ghAuthenticated
        ? "ready"
        : "missing";
  const ghCanSignIn = ghCliAvailable === true && !ghStatus.isLoading && !ghAuthenticated;

  const ghAction: CliRowAction | undefined = ghCanSignIn
    ? {
        label: ghAuthLogin.page ? "Open GitHub" : ghAuthLogin.isPending ? "Signing in" : "Sign in",
        icon: <GitHubIcon className="h-3 w-3" />,
        busy: ghAuthLogin.isPending && !ghAuthLogin.page,
        onClick: ghAuthLogin.page ? ghAuthLogin.openPage : () => ghAuthLogin.mutate(),
      }
    : undefined;

  const ghSecondaryAction: CliRowAction | undefined =
    ghCliAvailable === false
      ? { label: "Check again", onClick: () => void ghStatus.refetch() }
      : undefined;

  function getGitHubDetail(): string {
    if (ghStatus.data && ghInstalled === false) return "Bundled GitHub CLI is unavailable";
    if (ghStatus.isLoading) return "Checking authentication…";
    if (ghAuthLogin.page) return `Enter ${ghAuthLogin.page.code} on GitHub to finish signing in`;
    if (ghAuthLogin.isPending) return "Complete sign-in in your browser";
    return "Optional · for branches and pull requests";
  }

  return (
    <OnboardingStepFrame
      title="Connect your tools"
      description="Local agents use the accounts signed in on this computer. Connect GitHub for pull requests."
      onBack={onBack}
      footerRight={
        <OnboardingButton variant="primary" onClick={onNext}>
          Continue
        </OnboardingButton>
      }
    >
      <div className="flex flex-col gap-4">
        <section className="flex flex-col gap-2">
          <h3 className="text-onboarding-foreground/40 px-0.5 text-[11px] font-medium tracking-wider uppercase">
            AI Providers
          </h3>
          <div className="flex flex-col gap-2">
            {LOCAL_HARNESSES.map((harness) => {
              const { label, vendor } = HARNESSES[harness];
              const { codeLoginId, ...rowProps } = providerRow(harness);
              return (
                <div key={harness} className="flex flex-col gap-2">
                  <CliStatusRow
                    name={label}
                    description={`${vendor}'s coding agent`}
                    {...rowProps}
                  />
                  {codeLoginId !== undefined && <LoginCodeForm loginId={codeLoginId} />}
                </div>
              );
            })}
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-0.5">
            <h3 className="text-onboarding-foreground/40 text-[11px] font-medium tracking-wider uppercase">
              GitHub
            </h3>
            <span className="text-onboarding-foreground/30 text-[11px]">Optional</span>
          </div>

          {ghAuthenticated && ghLogin && ghProfileUrl ? (
            <a
              href={ghProfileUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={`Open @${ghLogin} on GitHub`}
              className="bg-onboarding-foreground/[0.05] hover:bg-onboarding-foreground/[0.08] flex items-center gap-3 rounded-xl px-3.5 py-2.5 transition-colors"
            >
              <div className="relative shrink-0">
                <Avatar className="size-8">
                  {ghAvatarUrl && <AvatarImage src={ghAvatarUrl} alt={ghDisplayName || ghLogin} />}
                  <AvatarFallback className="bg-onboarding-foreground/10 text-onboarding-foreground text-[11px] font-semibold">
                    {getGitHubInitials(ghDisplayName, ghLogin)}
                  </AvatarFallback>
                </Avatar>
                <span
                  aria-hidden="true"
                  className="bg-onboarding-foreground text-onboarding-contrast ring-onboarding-contrast absolute -right-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full ring-2"
                >
                  <GitHubIcon className="size-2" />
                </span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-onboarding-foreground truncate text-sm font-medium">
                  {ghDisplayName || ghLogin}
                </p>
                <p className="text-onboarding-foreground/50 truncate text-xs">
                  {ghDisplayName ? `@${ghLogin}` : "Signed in to GitHub"}
                </p>
              </div>
              <span
                aria-label="GitHub connected"
                className="bg-success/20 text-success flex size-6 shrink-0 items-center justify-center rounded-full"
              >
                <Check className="size-3.5" />
              </span>
            </a>
          ) : (
            <CliStatusRow
              name="GitHub"
              description="Optional · for branches and pull requests"
              status={ghRowStatus}
              detail={getGitHubDetail()}
              action={ghAction}
              secondaryAction={ghSecondaryAction}
              copyLinkUrl={ghAuthLogin.page?.url}
            />
          )}
        </section>
      </div>
    </OnboardingStepFrame>
  );
}
