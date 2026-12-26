/**
 * A chat's session-level error, inline in the transcript: what went wrong in
 * the person's words, and the one action that can help. A refused AI provider
 * account (`PROVIDER_ACCOUNT_CATEGORY`) opens Settings → AI Providers and
 * offers no retry, since a retry cannot help until the account is fixed.
 */
import { useRef, useState, type ReactNode } from "react";
import { match } from "ts-pattern";
import { LogIn, MessageSquarePlus } from "lucide-react";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { cn } from "@/shared/lib/utils";
import { call } from "@/platform/ws";
import { uiActions, type AISettingsScope } from "@/shared/stores/uiStore";
import { PROVIDER_ACCOUNT_CATEGORY } from "@shared/lib/send-refusal";

import type { AgentHarness } from "@shared/enums";
import { knownHarness } from "@shared/harnesses";
import { getAgentLabel } from "@/shared/agents";
import { useAgentAuth } from "@/features/settings/api/settings.queries";
import {
  localSignIn,
  readLocalAgent,
  signInLocalAgent,
} from "@/features/settings/lib/local-agent-login";
import { LoginCodeForm } from "@/features/settings/ui/sections/LoginCodeForm";
import { useQueuedMessages } from "../api/session.queries";
import { useLimitReset } from "../lib/queuedMessages";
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

function TryAgain({ sessionId, className }: { sessionId: string; className?: string }) {
  const { pending, run } = usePending();
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={pending}
      className={cn("pointer-coarse:min-h-11", className)}
      onClick={() => void run(() => call(api.resumeQueuedMessages, { sessionId }))}
    >
      Try again
    </Button>
  );
}

function UsageLimit({ sessionId, message }: Pick<SessionErrorCardProps, "sessionId" | "message">) {
  const limit = useQueuedMessages(sessionId).data?.limit;
  const hasReset = useLimitReset(limit?.resetsAt);
  const { pending, run } = usePending();

  if (!limit) return message;

  if (limit.resetsAt === undefined) {
    return (
      <>
        The provider is rate limiting this chat. You can try again when it is ready.
        <ErrorDetails message={message} />
        <TryAgain sessionId={sessionId} className="mt-1.5" />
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
        <Button
          variant="outline"
          size="xs"
          disabled={pending}
          className="pointer-coarse:min-h-11"
          onClick={toggle}
        >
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
  /** The chat's failed last turn can go on (`canTryAgain`). */
  retry?: boolean;
}

export function SessionErrorCard({
  sessionId,
  message,
  category,
  agentHarness,
  cloud,
  onNewChat,
  retry,
}: SessionErrorCardProps) {
  const title = match(category)
    .with("auth", () => "Authentication Error")
    .with("usage_limit", () => "Usage limit reached")
    .with("rate_limit", () => "Rate Limited")
    .with("context_limit", () => "Limit Reached")
    .with("network", () => "Connection Error")
    .with("db_write", () => "Database Error")
    .with("process_exit", () => "Process Crashed")
    .with("_gateway", () => "Gateway")
    .with(
      "_install",
      () => `Couldn’t install ${agentHarness ? getAgentLabel(agentHarness) : "the agent"}`
    )
    .with(PROVIDER_ACCOUNT_CATEGORY, () => "AI account needed")
    .otherwise(() => (agentHarness ? `${getAgentLabel(agentHarness)} Error` : "Error"));

  const aiSettingsScope: AISettingsScope =
    cloud || category === PROVIDER_ACCOUNT_CATEGORY ? "cloud" : "local";

  let action;
  let description: ReactNode = message;
  if (category === "usage_limit") {
    if (!cloud) description = <UsageLimit sessionId={sessionId} message={message} />;
  } else if (category === "_install") {
    description = (
      <>
        Check your internet connection and free disk space, then send your message again.
        <ErrorDetails message={message} />
      </>
    );
  } else if (category === "auth" && !cloud) {
    const harness = knownHarness(agentHarness);
    action = harness ? <LoginAction harness={harness} /> : <AIProvidersButton scope="local" />;
  } else if (
    category === "_gateway" ||
    category === "auth" ||
    category === PROVIDER_ACCOUNT_CATEGORY
  ) {
    action = <AIProvidersButton scope={aiSettingsScope} />;
  } else if (category === "context_limit" && onNewChat) {
    action = (
      <Button variant="outline" size="xs" onClick={() => onNewChat()}>
        <MessageSquarePlus className="mr-1.5 size-3.5" />
        New chat
      </Button>
    );
  } else if (retry) {
    action = <TryAgain sessionId={sessionId} />;
  }

  return (
    <div className="border-destructive/20 border-l-destructive bg-destructive/5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-l-2 px-3 py-2.5">
      <div className="min-w-[min(100%,16rem)] flex-1">
        <p className="text-destructive/80 text-xs font-medium">{title}</p>
        <div className="text-foreground/80 mt-0.5 text-sm break-words">{description}</div>
        {category === "process_exit" && (
          <p className="text-muted-foreground mt-1 text-xs">
            The agent process exited unexpectedly.
          </p>
        )}
      </div>
      {action}
    </div>
  );
}

/** Only a local authentication error needs the local CLI's sign-in methods. */
function LoginAction({ harness }: { harness: AgentHarness }) {
  const auth = useAgentAuth();
  const [busy, setBusy] = useState(false);
  const signIn = localSignIn(readLocalAgent(auth, harness));
  if (!signIn) return <AIProvidersButton scope="local" />;
  if (signIn.kind === "code") return <LoginCodeForm loginId={signIn.loginId} />;
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void signInLocalAgent(harness, signIn.auth).finally(() => setBusy(false));
      }}
    >
      <LogIn className="mr-1.5 size-3.5" />
      Sign in
    </Button>
  );
}
