import { match } from "ts-pattern";
import { PROVIDER_ACCOUNT_CATEGORY } from "@shared/lib/send-refusal";
import { getAgentLabel } from "@/shared/agents";

/** A failed chat's heading, on its card and in its notification. */
export function errorTitle(category: string | null | undefined, agentHarness?: string | null) {
  const agent = agentHarness && getAgentLabel(agentHarness);
  return match(category)
    .with("auth", () => "Sign-in error")
    .with("usage_limit", () => "Usage limit reached")
    .with("rate_limit", () => "Rate limited")
    .with("context_limit", () => "Context limit reached")
    .with("network", () => "Connection error")
    .with("db_write", () => "Database error")
    .with("process_exit", () => `${agent || "Agent"} crashed`)
    .with("_gateway", () => "Gateway error")
    .with("_install", () => `Couldn’t install ${agent || "the agent"}`)
    .with(PROVIDER_ACCOUNT_CATEGORY, () => "AI account needed")
    .otherwise(() => `${agent || "Agent"} error`);
}
