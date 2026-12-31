// A read-only request for a step in this chat. The call ends as soon as the host
// checks the account, leaving the card to follow the sign-in.
import { z } from "zod";
import { AgentHarnessSchema } from "@shared/enums";
import { type DeusTool, toolInputSchema } from "@shared/host-tool";
import { PERSON_STEP, PersonStepSchema } from "@shared/person-step";
import { HostRpc } from "../../host-link";

export const personStep: DeusTool = {
  name: PERSON_STEP,
  description: `Puts a button in this chat for a step only the person can take. Call it as soon as something you need is missing:
- github: a push, gh or a pull request needs a GitHub sign-in on this computer.
- app: the task needs a service such as Linear, Sentry or Stripe and you have no tool for it, or its tool says it is signed out. Pass its id in app, for example linear.
- agent: a chat on Claude Code, Codex or Gemini cannot start because that agent is signed out or not installed. Pass its id in agent.

It answers at once. If the step is already done, go on. If the button is shown, end your turn. A message arrives in this chat when the person has done it. Say in one sentence what you need it for.`,
  annotations: { readOnly: true },
  // MCP expects one object at the root. The same strict union checks calls and cards.
  inputSchema: toolInputSchema(
    z.strictObject({
      step: z.enum(["github", "agent", "app"]),
      agent: AgentHarnessSchema.optional().describe('With step "agent", which agent.'),
      app: z
        .string()
        .optional()
        .describe(
          'With step "app", the catalog id, usually its name in lower case with hyphens (linear, google-analytics).'
        ),
    })
  ),
  async run(args) {
    const input = PersonStepSchema.safeParse(args);
    if (!input.success) {
      const text = `Use only step "github", step "agent" with agent (${AgentHarnessSchema.options.join(", ")}), or step "app" with its catalog id in app. Nothing was shown.`;
      return { isError: true, content: [{ type: "text", text }] };
    }
    const { text, isError } = await HostRpc.personStep(input.data);
    return { isError, content: [{ type: "text", text }] };
  },
};
