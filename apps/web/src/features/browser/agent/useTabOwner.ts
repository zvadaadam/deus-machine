// Whose tab an agent's Browser tab is: its chat's agent, by name and logo, and whether it works
// now.

import { harnessInfo } from "@shared/harnesses";
import { getAgentLogo, type AgentLogoComponent } from "@/assets/agents";
import { useSession } from "@/features/session/api/session.queries";

export interface TabOwner {
  /** The agent's name, or "the agent" until its chat is read. */
  name: string;
  Logo: AgentLogoComponent | undefined;
  chatTitle: string | null;
  working: boolean;
}

/** Null for a tab of the person's own. */
export function useTabOwner(sessionId: string): TabOwner;
export function useTabOwner(sessionId: string | undefined): TabOwner | null;
export function useTabOwner(sessionId: string | undefined): TabOwner | null {
  const { data: session } = useSession(sessionId ?? null);
  if (!sessionId) return null;
  return {
    name: (session && harnessInfo(session.agent_harness)?.label) ?? "the agent",
    Logo: getAgentLogo(session?.agent_harness),
    chatTitle: session?.title ?? null,
    working: session?.status === "working",
  };
}
