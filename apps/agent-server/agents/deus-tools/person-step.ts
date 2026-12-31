// A read-only request for a step in this chat. The call ends as soon as the host
// checks the account, leaving the card to follow the sign-in.
import { z } from "zod";
import { AgentHarnessSchema } from "@shared/enums";
import { type DeusTool, toolInputSchema } from "@shared/host-tool";
import { PERSON_STEP, PersonStepSchema } from "@shared/person-step";
import { HostRpc } from "../../host-link";

export const personStep: DeusTool = {
  name: PERSON_STEP,
  description: `Puts a button in this chat for a step only the person can take. Call it even if no tool for the app is listed.
- GitHub CLI or git needs a sign-in to push or open a pull request: {"step":"github"}.
- You need a service such as Linear, Sentry or Stripe and have no tool for it: {"step":"app","app":"linear"} with its catalog id.
- A chat cannot start because its agent is signed out or not installed: {"step":"agent","agent":"codex-app-server"} with its harness id.

Use the button instead of writing where to click or starting a sign-in yourself. gh auth login and codex login wait for input only the person can give. If a failed app call already shows a button, do not ask twice.

This answers at once. If already done, go on. If shown, say in one sentence what you need it for and end your turn. A message arrives in this chat when the person finishes through the button. Until then do not claim success, try another way or repeat this request.`,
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
