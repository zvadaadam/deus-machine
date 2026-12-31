import { z } from "zod";
import { tool } from "@shared/host-tool";
import { getErrorMessage } from "@shared/lib/errors";
import { HostRpc } from "../../host-link";

export function deviceOpen(sessionId: string) {
  return tool(
    "DeviceOpen",
    "Use the device on screen, or start this workspace’s own iOS simulator and show it in the Device tab. Returns the exact agent-device flags. A model always requests a workspace simulator.",
    {
      model: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .optional()
        .describe("iPhone or iPad model, for example iPhone 18 Pro."),
    },
    async ({ model }, signal?: AbortSignal) => {
      try {
        const text = await HostRpc.requestDeviceOpen({ sessionId, model, signal });
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: getErrorMessage(error) }] };
      }
    },
    { readOnly: false }
  );
}
