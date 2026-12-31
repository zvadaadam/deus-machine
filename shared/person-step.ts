// The steps a chat can offer. Only the target crosses from the agent to the card.
// Names, actions and sign-in pages all come from Deus.
import { z } from "zod";
import { DEUS_TOOLS_SERVER, toolCardInput } from "./mcp-servers";
import type { ToolPart } from "./protocol-types";
import { AgentHarnessSchema } from "./enums";

export const PERSON_STEP = "PersonStep";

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

/** Both windows send the same turn. Its id also identifies the call it answered in history. */
export function stepTurnId(partId: string) {
  return `step-${partId}`;
}
