// Answer the chat's step request from the accounts the person sees in Deus.
// Only a sign-in the host can confirm tells the agent to carry on.
import { agentReadiness } from "@shared/agent-readiness";
import { HARNESSES } from "@shared/harnesses";
import { CATALOG } from "@shared/integrations/catalog";
import { composeSnapshot } from "@shared/integrations/compose";
import { PersonStepSchema, type PersonStep } from "@shared/person-step";
import { ValidationError } from "../../lib/errors";
import { ghSignInStatus } from "../gh-identity.service";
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

export async function personStep(input: unknown, agents: Pick<LocalAgents, "status">) {
  const step = PersonStepSchema.parse(input);
  switch (step.step) {
    case "github": {
      const gh = await ghSignInStatus();
      if (gh.isAuthenticated)
        return { text: `GitHub is already signed in${gh.login ? ` as @${gh.login}` : ""}. Go on.` };
      return gh.isInstalled ? shown("sign in to GitHub") : unavailable("GitHub");
    }
    case "agent": {
      const name = HARNESSES[step.agent].label;
      const agent = agentReadiness(await agents.status(step.agent), step.agent);
      if (agent.state === "ready") return { text: `${name} is already signed in. Go on.` };
      if (agent.state === "signed_out") return shown(`sign in to ${name}`);
      if (agent.state === "not_installed") return unavailable(name);
      if (agent.status === "failed")
        return {
          text: `Deus could not check ${name}. The person can check again in this chat. End your turn if you need their help.`,
        };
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
      if (view.unavailable === "soon") return unavailable(app.name);
      return shown(`connect ${app.name}`);
    }
  }
}

/** The completion is the person's message. No account details go into the transcript. */
export function stepMessage(step: PersonStep) {
  switch (step.step) {
    case "github":
      return "I signed in to GitHub. Carry on.";
    case "agent":
      return `${HARNESSES[step.agent].label} is ready. Carry on.`;
    case "app": {
      const app = CATALOG.apps.find(({ id }) => id === step.app);
      if (!app) throw new ValidationError("That app is no longer in the catalog.");
      return `I connected ${app.name}. Carry on.`;
    }
  }
}
