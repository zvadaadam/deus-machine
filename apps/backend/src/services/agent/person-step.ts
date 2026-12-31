// Answer the chat's step request from the accounts the person sees in Deus.
// Only a sign-in the host can confirm tells the agent to carry on.
import { agentReadiness } from "@shared/agent-readiness";
import { HARNESSES } from "@shared/harnesses";
import { CATALOG } from "@shared/integrations/catalog";
import { composeSnapshot } from "@shared/integrations/compose";
import { PersonStepSchema } from "@shared/person-step";
import { getGhIdentity } from "../gh-identity.service";
import { getState } from "../integrations";
import type { LocalAgents } from "./local-agents";

function shown(action: string) {
  return {
    text: `This chat has a button for the person to ${action}. It is not done yet. End your turn. A message arrives here when the person finishes through the button.`,
  };
}

function unavailable(name: string) {
  return {
    text: `Deus cannot connect ${name} on this computer right now. Tell the person and go on without it if you can.`,
  };
}

export async function personStep(input: unknown, agents: LocalAgents) {
  const step = PersonStepSchema.parse(input);
  switch (step.step) {
    case "github": {
      const gh = await getGhIdentity();
      if (gh.isAuthenticated)
        return { text: `GitHub is already signed in${gh.login ? ` as @${gh.login}` : ""}. Go on.` };
      return gh.isInstalled ? shown("sign in to GitHub") : unavailable("GitHub");
    }
    case "agent": {
      const name = HARNESSES[step.agent].label;
      const agent = agentReadiness(await agents.status(step.agent), step.agent);
      if (agent.state === "ready") return { text: `${name} is already signed in. Go on.` };
      if (agent.state === "signed_out") return shown(`sign in to ${name}`);
      if (agent.state === "not_installed" || agent.status === "failed") return unavailable(name);
      return shown(`install ${name}`);
    }
    case "app": {
      const view = composeSnapshot(CATALOG, getState()).apps.find(
        ({ source, app }) => source === "catalog" && app.id === step.app
      );
      if (!view)
        return {
          isError: true,
          text: `Unknown app. Nothing was shown. Use one of these ids in app: ${CATALOG.apps.map((app) => app.id).join(", ")}.`,
        };
      const { app, readiness } = view;
      if (readiness === "ready")
        return {
          text: `${app.name} is already connected. If its tools are missing, check again next turn.`,
        };
      if (!view.available || readiness === "disabled") return unavailable(app.name);
      return shown(`connect ${app.name}`);
    }
  }
}
