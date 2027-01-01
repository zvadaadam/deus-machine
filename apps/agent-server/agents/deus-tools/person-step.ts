// A read-only request for a step in this chat. The call ends as soon as the host
// checks the account, leaving the card to follow the sign-in.
import { z } from "zod";
import { AgentHarnessSchema } from "@shared/enums";
import { type DeusTool, toolInputSchema } from "@shared/host-tool";
import { PERSON_STEP, PersonStepSchema } from "@shared/person-step";
import { HostRpc } from "../../host-link";

export const personStep: DeusTool = {
  name: PERSON_STEP,
  description: `Ask the person to take a step with a button in this chat. Only the chat's own agent calls this tool. If you are a sub-agent, report the need to the agent that started you.
- Use {"step":"github"} when git or the GitHub CLI needs a sign-in to push or open a pull request.
- Use {"step":"app","app":"linear"} with the catalog id when you need an app, even if no tool for it is listed.
- Use {"step":"agent","agent":"codex-app-server"} with the harness id when an agent needs installation or sign-in.

Do not start a sign-in yourself or write directions. If already done, go on. If shown, say briefly why you need it and end your turn. Wait for a message confirming the step before continuing. Do not claim success or repeat the request.`,
  annotations: { readOnly: true },
  // MCP expects one object at the root. The same strict union checks calls and cards.
  inputSchema: toolInputSchema(
    z.strictObject({
      step: z.enum(PersonStepSchema.options.map((option) => option.shape.step.value)),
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
