import { toast } from "sonner";
import type { AgentAuthAnswer, AuthLogin, HarnessAuth } from "@shared/agent-auth";
import { agentReadiness } from "@shared/agent-readiness";
import type { AgentHarness } from "@shared/enums";
import { harnessInfo } from "@shared/harnesses";
import { api } from "@shared/api";
import { openExternalPending } from "@/platform/native/window";
import { queryClient } from "@/shared/api/queryClient";
import { call } from "@/platform/ws";
import { needsRemoteAuth } from "@/platform/ws/device-auth";
import { requestAgentInstall } from "./local-agent-installs";

export type LocalAgentState = ReturnType<typeof readLocalAgent>;

/**
 * Personal accounts often carry an auto-generated `<email>'s Organization` label.
 * Hide that echo so team orgs stay distinct and the row stays scannable.
 */
function meaningfulOrganization(auth: HarnessAuth): string | undefined {
  const org = auth.organization?.trim();
  if (!org) return undefined;
  const email = auth.email?.trim().toLowerCase();
  if (email && org.toLowerCase() === `${email}'s organization`) return undefined;
  return org;
}

export interface LocalAccountPresentation {
  /** Plan or credential pill (e.g. "Claude Max", "ChatGPT Pro", "API key · environment"). */
  badge?: string;
  badgeTone: "subscription" | "api_key";
  /** Compact subtitle line joining email and team organization (or vendor fallback). */
  detail?: string;
}

export function accountPresentation(auth: HarnessAuth): LocalAccountPresentation {
  const isApiKey = auth.credential === "api_key";
  const source =
    isApiKey && ["environment", "settings"].includes(auth.source ?? "") ? auth.source : undefined;
  const baseLabel = auth.label ?? (isApiKey ? "API key" : undefined);
  const badge = [baseLabel, source].filter(Boolean).join(" · ") || undefined;
  const organization = meaningfulOrganization(auth);
  const identity = [auth.email, organization].filter(Boolean).join(" · ") || undefined;
  const detail =
    identity ?? (!badge ? harnessInfo(auth.harness)?.vendor || auth.harness : undefined);
  return {
    badge,
    badgeTone: isApiKey ? "api_key" : "subscription",
    detail,
  };
}

/** "Claude Max · you@example.com". */
export function accountLine(auth: HarnessAuth): string {
  const { badge, detail } = accountPresentation(auth);
  return (
    [badge, detail].filter(Boolean).join(" · ") || harnessInfo(auth.harness)?.vendor || auth.harness
  );
}

/** A browser's automatic callback returns to the CLI's computer. On another
 * device use the page that gives the person a code to paste into Deus. */
function loginOnThisDevice(login: AuthLogin): AuthLogin {
  if (login.url && login.codeUrl && needsRemoteAuth()) return { ...login, url: undefined };
  return login;
}

/** An unknown login, or one the read could not get, is not a signed-out one. */
export function readLocalAgent(
  query: { data?: AgentAuthAnswer; isFetching: boolean; isError: boolean },
  harness: AgentHarness
) {
  const pending = { status: query.isFetching ? "checking" : "failed" } as const;
  if (query.data?.error) return { status: "failed", detail: query.data.error } as const;
  if (query.isError || !query.data) return pending;
  const agent = agentReadiness(query.data, harness);
  switch (agent.state) {
    case "ready":
      return { status: "signed-in", auth: agent.auth, account: accountLine(agent.auth) } as const;
    case "signed_out": {
      const login = query.data.logins.find((row) => row.harness === harness);
      return {
        status: "signed-out",
        auth: agent.auth,
        login: login && loginOnThisDevice(login),
      } as const;
    }
    case "not_installed":
      return { status: "not-installed", detail: agent.detail } as const;
    case "unknown":
      return agent.status === "failed" && query.isFetching ? pending : agent;
  }
}

/** Why a request was refused or failed, for a toast. */
function reasonOf(error: unknown, otherwise: string): string {
  return (error instanceof Error && error.message) || otherwise;
}

export function installLabel(state: LocalAgentState) {
  if (state.status === "first-turn") return "Install";
  return state.status === "install-failed" ? "Try again" : undefined;
}

/** Install the selected agent's CLI. */
export async function installLocalAgent(
  harness: AgentHarness,
  onError?: () => void
): Promise<void> {
  const finish = requestAgentInstall(queryClient, harness);
  try {
    await call(api.agentPrepareClis, { harness });
  } catch (error) {
    onError?.();
    finish(reasonOf(error, "Couldn’t start the install"));
  }
}

function subscriptionMethod(auth: HarnessAuth, kind: "browser" | "device_code") {
  return auth.methods.find(
    (method) => method.kind === kind && method.credential === "subscription"
  );
}

export function localSignIn(state: LocalAgentState) {
  if (state.status !== "signed-out") return undefined;
  const { auth, login } = state;
  if (login?.codeUrl && !login.url) return { kind: "code", loginId: login.loginId } as const;
  if (!login && subscriptionMethod(auth, "browser")) return { kind: "start", auth } as const;
  return undefined;
}

/**
 * Sign this computer's agent in. A login it already has of that kind (a
 * terminal's, another app's) is picked up and nothing opens; otherwise the
 * CLI's own sign-in opens in the browser, and its end arrives as
 * The `agentAuthChanges` stream.
 */
export async function signInLocalAgent(
  harness: AgentHarness,
  auth: HarnessAuth,
  { preferDeviceCode, onError }: { preferDeviceCode?: boolean; onError?: () => void } = {}
): Promise<void> {
  const device = preferDeviceCode && subscriptionMethod(auth, "device_code");
  const method = device || subscriptionMethod(auth, "browser");
  if (!method) return;
  // A browser opens a tab only while it handles the click: take it now, blank,
  // and send it to the sign-in page once the backend answers.
  const page = openExternalPending();
  try {
    const answer = await call(
      api.agentSignIn,
      { harness, method: method.id },
      { timeoutMs: 60_000 }
    );
    if ("already" in answer) {
      page.cancel();
      toast.success(`Already signed in on this computer: ${accountLine(answer.already)}`);
      return;
    }
    const login = loginOnThisDevice(answer.login);
    const url = login.url ?? login.codeUrl;
    if (url) await page.open(url);
    else page.cancel();
  } catch (error) {
    onError?.();
    page.cancel();
    toast.error(reasonOf(error, "Couldn’t start the sign-in"));
  }
}

/** The code the sign-in page showed (signing in on another device). */
export async function finishLocalSignIn(loginId: string, code: string): Promise<void> {
  try {
    await call(api.agentLoginCode, { loginId, code });
  } catch (error) {
    toast.error(reasonOf(error, "That code didn’t work"));
  }
}

export async function cancelLocalSignIn(loginId: string): Promise<void> {
  await call(api.agentLoginCancel, { loginId }).catch(() => {});
}

export async function signOutLocalAgent(harness: AgentHarness): Promise<void> {
  try {
    await call(api.agentLogout, { harness });
  } catch (error) {
    toast.error(reasonOf(error, "Couldn’t sign out"));
  }
}
