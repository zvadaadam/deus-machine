// Answer the chat's step request from the accounts the person sees in Deus.
// Only a sign-in the host can confirm tells the agent to carry on.
import { agentReadiness } from "@shared/agent-readiness";
import { HARNESSES } from "@shared/harnesses";
import { CATALOG } from "@shared/integrations/catalog";
import { catalogApp, composeSnapshot } from "@shared/integrations/compose";
import { appStepAction, PersonStepSchema } from "@shared/person-step";
import { isExperimentalFeatureEnabled } from "@shared/experimental";
import { checkApp } from "../integrations/checks";
import { getAllSettings } from "../settings.service";
import { ghSignInStatus, publishGhAuthChange } from "../gh-identity.service";
import { getState } from "../integrations";
import type { LocalAgents } from "./local-agents";

function shown(action: string) {
  return {
    text: `Only the chat’s own request shows a button to ${action}. It is not done yet. End your turn. Wait for confirmation before continuing.`,
  };
}

function unavailable(name: string) {
  return {
    text: `Deus cannot connect ${name} on this computer right now. Tell the person and go on without it if you can.`,
  };
}

function unknown(name: string) {
  return {
    text: `Deus could not check ${name}. The person can check again in this chat. End your turn if you need their help.`,
  };
}

/** The tool asks without a click time. Only a confirmed account supplies a reply. */
export async function personStep(
  input: unknown,
  agents: Pick<LocalAgents, "status">,
  since?: string
): Promise<{ text: string; isError?: true; reply?: string; notReadyAt?: string }> {
  const step = PersonStepSchema.parse(input);
  switch (step.step) {
    case "github": {
      const gh = await ghSignInStatus();
      if (since === undefined) publishGhAuthChange();
      if (gh.checkFailed) return unknown("GitHub");
      if (gh.isAuthenticated)
        return {
          text: `GitHub is already signed in${gh.login ? ` as @${gh.login}` : ""}. Go on.`,
          reply: "I signed in to GitHub. Carry on.",
        };
      return gh.isInstalled ? shown("sign in to GitHub") : unavailable("GitHub");
    }
    case "agent": {
      const name = HARNESSES[step.agent].label;
      const status = await agents.status(step.agent).catch(() => undefined);
      if (!status || status.error) return unknown(name);
      const agent = agentReadiness(status, step.agent);
      if (agent.state === "ready")
        return {
          text: `${name} is already signed in. Go on.`,
          reply: `${name} is ready. Carry on.`,
        };
      if (agent.state === "signed_out") return shown(`sign in to ${name}`);
      if (agent.state === "not_installed") return unavailable(name);
      if (agent.status === "failed") return unknown(name);
      if (agent.status === "installing")
        return {
          text: `Deus is installing ${name}. This chat shows progress. If you need it, end your turn and ask the person to reply when it is ready.`,
        };
      return shown(`install ${name}`);
    }
    case "app": {
      const view = catalogApp(composeSnapshot(CATALOG, getState()), step.app);
      if (!view)
        return {
          isError: true,
          text: `Unknown app. Nothing was shown. Use one of these ids in app: ${CATALOG.apps.map((app) => app.id).join(", ")}.`,
        };
      const name = view.app.name;
      const action = isExperimentalFeatureEnabled(getAllSettings(), "experimental_customize")
        ? appStepAction(view, since)
        : "unavailable";
      switch (action) {
        case "done":
          return {
            text: `${name} is already connected. If its tools are missing, check again next turn.`,
            reply: `I connected ${name}. Carry on.`,
          };
        case "checking":
          void checkApp(step.app);
          return {
            text: `Deus is checking ${name}. If you need it, end your turn and ask the person to reply when it is ready.`,
          };
        case "unavailable":
        case "setup":
        case "connect": {
          const answer = action === "unavailable" ? unavailable(name) : shown(`connect ${name}`);
          if (since && (action === "unavailable" || view.readiness !== "ready"))
            return { ...answer, notReadyAt: new Date().toISOString() };
          return answer;
        }
      }
    }
  }
}
