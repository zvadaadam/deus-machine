// The steps a chat can offer. Only the target crosses from the agent to the card.
// Names, actions and sign-in pages all come from Deus.
import { z } from "zod";
import { DEUS_TOOLS_SERVER, toolCardInput } from "./mcp-servers";
import { opensSignInPage, runsOnThisComputer } from "./integrations/compose";
import type { AppView } from "./integrations/types";
import type { ToolPart } from "./protocol-types";
import { AgentHarnessSchema } from "./enums";

export const PERSON_STEP = "PersonStep";
export const STEP_TURN_PREFIX = "step-";

export const PersonStepSchema = z.discriminatedUnion("step", [
  z.strictObject({ step: z.literal("github") }),
  z.strictObject({ step: z.literal("agent"), agent: AgentHarnessSchema }),
  z.strictObject({ step: z.literal("app"), app: z.string().min(1) }),
]);
export type PersonStep = z.infer<typeof PersonStepSchema>;

/** Only an explicit request from Deus, even when the harness supplies no result text. */
export function requestedStep(part: ToolPart): PersonStep | undefined {
  if (
    part.mcp?.server === DEUS_TOOLS_SERVER &&
    part.mcp.tool === PERSON_STEP &&
    part.state.status === "completed"
  )
    return PersonStepSchema.safeParse(toolCardInput(part)).data;
  return undefined;
}

/** Customize handles setup. A saved account only counts after its server answers. */
export function appStepAction(
  { app, readiness, unavailable, checkedAt, checkError }: AppView,
  since?: string
) {
  if (unavailable === "soon") return "unavailable";
  if (readiness === "ready") {
    if (!checkedAt || (since && checkedAt < since)) return "checking";
    return checkError === null ? "done" : "setup";
  }
  if (readiness === "disabled" || unavailable || runsOnThisComputer(app)) return "setup";
  return opensSignInPage(app.auth) ? "connect" : "setup";
}
