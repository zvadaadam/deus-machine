/**
 * A chat's session-level error, inline in the transcript: what went wrong in
 * the person's words, and the actions that can help. A refused AI provider
 * account (`PROVIDER_ACCOUNT_CATEGORY`) opens Settings → AI Providers and
 * offers no retry, since a retry cannot help until the account is fixed.
 */
import { useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, LogIn, RotateCw } from "lucide-react";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { call } from "@/platform/ws";
import { uiActions, type AISettingsScope } from "@/shared/stores/uiStore";
import { PROVIDER_ACCOUNT_CATEGORY } from "@shared/lib/send-refusal";

import type { AgentHarness } from "@shared/enums";
import { knownHarness } from "@shared/harnesses";
import { isTerminalLogin } from "@shared/subscriptions";
import { useAgentAuth } from "@/features/settings/api/settings.queries";
import {
  localSignIn,
  readLocalAgent,
  signInLocalAgent,
} from "@/features/settings/lib/local-agent-login";
import { LoginCodeForm } from "@/features/settings/ui/sections/LoginCodeForm";
import { useQueuedMessages } from "../api/session.queries";
import { errorTitle } from "../lib/errorTitle";
import { useLimitReset } from "../lib/queuedMessages";
import { retryInNewChat } from "../lib/retryInNewChat";
import { signInSubscription, useSubscriptions } from "@/features/subscriptions/api";
import { ContinueElsewhere, type RanOn } from "@/features/subscriptions/ContinueElsewhere";
import { limitTime } from "@/shared/lib/formatters";

function ErrorDetails({ message }: { message: string }) {
  return (
    <details className="text-text-secondary mt-1 text-xs">
      <summary>Details</summary>
      {message}
    </details>
  );
}

/** One request at a time, its failure in a toast. */
function usePending() {
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const run = (action: () => Promise<unknown>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    return action()
      .catch((error) => toast.error(getErrorMessage(error)))
      .finally(() => {
        pendingRef.current = false;
        setPending(false);
      });
  };
  return { pending, run };
}

interface RetryProps {
  sessionId: string;
  /** The chat's failed last turn can go on here (`canRetry`). */
  here?: boolean;
  /** A new chat in this workspace can take it over (`canRetryInNewChat`). */
  newChatIn?: string;
}

function Retry({ sessionId, here, newChatIn }: RetryProps) {
  const { pending, run } = usePending();
  const button = { size: "xs", disabled: pending } as const;
  return (
    <>
      {here && (
        <Button
          {...button}
          onClick={() => void run(() => call(api.resumeQueuedMessages, { sessionId }))}
        >
          <RotateCw className="size-3" />
          Retry
        </Button>
      )}
      {newChatIn && (
        <Button
          {...button}
          variant={here ? "outline" : "default"}
          onClick={() => void run(() => retryInNewChat(newChatIn, sessionId))}
        >
          Retry in new chat
          <ArrowUpRight className="size-3 opacity-60" />
        </Button>
      )}
    </>
  );
}

function UsageLimit({
  sessionId,
  message,
  agentHarness,
  ranOn,
}: Pick<SessionErrorCardProps, "sessionId" | "message" | "agentHarness" | "ranOn">) {
  const limit = useQueuedMessages(sessionId).data?.limit;
  const hasReset = useLimitReset(limit?.resetsAt);
  const { pending, run } = usePending();

  if (!limit) return message;
  // Its own window has room again: nowhere better to go.
  const elsewhere = ranOn && !hasReset && (
    <ContinueElsewhere
      {...ranOn}
      sessionId={sessionId}
      harness={knownHarness(agentHarness)}
      pending={pending}
      run={run}
    />
  );

  if (limit.resetsAt === undefined) {
    return (
      <>
        The provider is rate limiting this chat. You can try again when it is ready.
        <ErrorDetails message={message} />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {elsewhere}
          <Retry sessionId={sessionId} here />
        </div>
      </>
    );
  }
  const at = limitTime(limit.resetsAt + 60_000);
  const scheduled = limit.continues;
  const continueLabel = hasReset ? "Continue" : `Continue at ${at}`;
  const toggle = () => void run(() => call(api.continueAfterLimit, { sessionId, on: !scheduled }));
  return (
    <>
      {hasReset ? "Reset" : "Resets"} at {limitTime(limit.resetsAt)}.
      <span className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-2 text-xs">
        {scheduled && `Continues at ${at} while Deus stays open.`}
        {elsewhere}
        <Button variant="outline" size="xs" disabled={pending} onClick={toggle}>
          {scheduled ? "Cancel" : continueLabel}
        </Button>
      </span>
    </>
  );
}

function AIProvidersButton({ scope }: { scope: AISettingsScope }) {
  return (
    <Button variant="outline" size="xs" onClick={() => uiActions.showAISettings(scope)}>
      Open AI Providers
    </Button>
  );
}

interface SessionErrorCardProps {
  sessionId: string;
  message: string;
  /** Structured error category (e.g. "auth", "rate_limit", "_provider_account"). */
  category?: string;
  agentHarness?: string | null;
  cloud?: boolean;
  onNewChat?: () => void;
  /** The failed turn, and what it ran on. */
  ranOn?: RanOn;
  retry?: Omit<RetryProps, "sessionId">;
}

export function SessionErrorCard({
  sessionId,
  message,
  category,
  agentHarness,
  cloud,
  onNewChat,
  ranOn,
  retry,
}: SessionErrorCardProps) {
  const aiSettingsScope: AISettingsScope =
    cloud || category === PROVIDER_ACCOUNT_CATEGORY ? "cloud" : "local";

  let action;
  let description: ReactNode = message;
  if (category === "usage_limit") {
    if (!cloud)
      description = (
        <UsageLimit
          sessionId={sessionId}
          message={message}
          agentHarness={agentHarness}
          ranOn={ranOn}
        />
      );
  } else if (category === "_install") {
    description = (
      <>
        Check your internet connection and free disk space, then send your message again.
        <ErrorDetails message={message} />
      </>
    );
  } else if (category === "auth" && !cloud) {
    const harness = knownHarness(agentHarness);
    action = harness ? (
      <LoginAction harness={harness} subscriptionId={ranOn?.subscriptionId} />
    ) : (
      <AIProvidersButton scope="local" />
    );
  } else if (
    category === "_gateway" ||
    category === "auth" ||
    category === PROVIDER_ACCOUNT_CATEGORY
  ) {
    action = <AIProvidersButton scope={aiSettingsScope} />;
  } else if (retry?.here || retry?.newChatIn) {
    action = <Retry sessionId={sessionId} {...retry} />;
  } else if (category === "context_limit" && onNewChat) {
    action = (
      <Button size="xs" onClick={() => onNewChat()}>
        New chat
        <ArrowUpRight className="size-3 opacity-60" />
      </Button>
    );
  }

  return (
    <div className="bg-destructive-tint rounded-lg px-3 py-2.5 pointer-coarse:[&_button]:min-h-11">
      <p className="text-destructive text-sm font-medium">{errorTitle(category, agentHarness)}</p>
      <div className="text-foreground mt-0.5 text-sm break-words">{description}</div>
      {action && <div className="mt-2 flex flex-wrap items-center gap-2">{action}</div>}
    </div>
  );
}

/** Signs in the account the chat runs on: one added to Deus, or the terminal's own login. */
function LoginAction({
  harness,
  subscriptionId,
}: {
  harness: AgentHarness;
  subscriptionId?: string | null;
}) {
  const added = useSubscriptions().find(({ id }) => id === subscriptionId && !isTerminalLogin(id));
  if (!added) return <TerminalLogin harness={harness} />;
  const { id, name, state, login } = added;
  if (login?.codeUrl && !login.url) return <LoginCodeForm loginId={login.loginId} />;
  return (
    <SignInButton disabled={state === "signing_in"} signIn={() => signInSubscription({ id })}>
      Reconnect {name}
    </SignInButton>
  );
}

function TerminalLogin({ harness }: { harness: AgentHarness }) {
  const signIn = localSignIn(readLocalAgent(useAgentAuth(), harness));
  if (!signIn) return <AIProvidersButton scope="local" />;
  if (signIn.kind === "code") return <LoginCodeForm loginId={signIn.loginId} />;
  return <SignInButton signIn={() => signInLocalAgent(harness, signIn.auth)}>Sign in</SignInButton>;
}

function SignInButton({
  signIn,
  disabled = false,
  children,
}: {
  signIn: () => Promise<unknown>;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={busy || disabled}
      onClick={() => {
        setBusy(true);
        void signIn().finally(() => setBusy(false));
      }}
    >
      <LogIn className="size-3" />
      {children}
    </Button>
  );
}
