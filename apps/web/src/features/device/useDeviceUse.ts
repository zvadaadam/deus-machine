import { useState } from "react";
import * as api from "@shared/api/device-controls";
import { harnessInfo } from "@shared/harnesses";
import type { HubDevice } from "@shared/types/device-hub";
import { getAgentLogo, type AgentLogoComponent } from "@/assets/agents";
import { useSession } from "@/features/session/api/session.queries";
import { useStream } from "@/shared/hooks/useStream";

export interface ChatAgent {
  name: string;
  Logo?: AgentLogoComponent;
  working: boolean;
}

/** The agent of a chat, by its first name: "Claude" rather than "Claude Code". */
export function useChatAgent(sessionId: string | null): ChatAgent {
  const { data: session } = useSession(sessionId);
  const harness = session?.agent_harness;
  return {
    name: (harness && harnessInfo(harness)?.label.split(" ")[0]) || "the agent",
    Logo: getAgentLogo(harness),
    working: session?.status === "working",
  };
}

/** What an agent is doing with the device on screen. */
export function useDeviceUse(workspaceId: string, device: HubDevice | undefined) {
  const deviceId = device?.id;
  const [use, setUse] = useState<{ deviceId?: string; now: api.DeviceUse | null }>({ now: null });
  useStream(
    api.deviceUse,
    device ? { workspaceId, platform: device.platform, deviceId } : null,
    (now) => setUse({ deviceId, now })
  );
  return deviceId && use.deviceId === deviceId ? use.now : null;
}
