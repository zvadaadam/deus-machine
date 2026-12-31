// agent-server/agents/deus-tools/index.ts
// Composes workspace + BrowserShow + DeviceOpen + recording + automation + artifact tools
// into one source the engine gives every harness (`hostTools`): Claude runs it
// in process, Codex and Gemini reach it at the engine's loopback. Agents drive
// both browsers (`agent-browser`) and simulators (`agent-device`) with the
// bundled CLIs Deus ships on PATH and briefs them on in turn instructions.

import type { HostToolSource } from "@zvada/agent-server/core";
import { z } from "zod";
import { TELL_USER } from "@shared/agent-message";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import { HostRpc } from "../../host-link";
import { createWorkspaceTools } from "./workspace";
import { personStep } from "./person-step";
import { deviceOpen } from "./device";
import { createBrowserTools } from "./browser";
import { createAutomationTools } from "./automations";
import { createRecordingTools } from "./recording";
import { createArtifactTools } from "./artifacts";
import { type DeusTool, tool } from "@shared/host-tool";

const tellUser = tool(
  TELL_USER,
  "Send the person a message while you work, as complete Markdown. " +
    "Until you finish, only what you send appears to them; your final reply appears by itself, " +
    "so do not send it with this tool. Sub-agents report to their caller instead of calling it. " +
    "To message another chat, use `send_message`.",
  {
    message: z
      .string()
      .max(100_000)
      .regex(/\S/, "Write a message for the person.")
      .describe("Complete Markdown message to show the person while you work."),
  },
  async () => ({ content: [{ type: "text", text: "Message sent." }] }),
  { readOnly: true }
);

/** The Deus tools of one chat. */
export function deusTools(sessionId: string): HostToolSource {
  const tools: DeusTool<[signal?: AbortSignal]>[] = [
    ...createWorkspaceTools(sessionId),
    ...createBrowserTools(sessionId),
    personStep,
    deviceOpen(sessionId),
    ...createAutomationTools(sessionId),
    ...createRecordingTools(sessionId),
    ...createArtifactTools(sessionId),
  ];
  if (HostRpc.hasAgentMessages(sessionId)) tools.push(tellUser);
  return {
    name: DEUS_TOOLS_SERVER,
    tools,
    call: async (name, args, caller, signal) => {
      const found = tools.find((each) => each.name === name);
      if (!found) throw new Error(`No Deus tool ${name}`);
      if (found.annotations?.readOnly === false && caller.permissionMode === "plan") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Leave Plan mode to use ${name}.`,
            },
          ],
        };
      }
      return found.run(args, signal);
    },
  };
}
