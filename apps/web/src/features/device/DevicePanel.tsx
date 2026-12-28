import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { DeviceClientProvider } from "@expo/hub-client";
import * as api from "@shared/api/device-hub";
import {
  HUB_STREAM_MODE,
  type HubDevice,
  type HubInventory,
  type HubStatus,
} from "@shared/types/device-hub";
import { useStream } from "@/shared/hooks/useStream";
import { useWorkspaceLayoutStore } from "@/features/workspace/store/workspaceLayoutStore";
import { DevicePane } from "./DevicePane";
import { deviceKey } from "./devices";
import type { Attachment } from "./deviceQueries";
import { useDeviceSelection } from "./useDeviceSelection";

type Pane = Omit<Parameters<typeof DevicePane>[0], "selection">;

function ReadyPane({
  instance,
  attached,
  shown,
  onAttach,
  ...pane
}: Pane & {
  instance: string;
  attached: Attachment | null;
  shown: HubDevice | null;
  onAttach: (attachment: Attachment | null) => void;
}) {
  const selection = useDeviceSelection(pane.workspaceId, instance, attached, onAttach, shown);
  const { viewing } = selection;
  return (
    <DeviceClientProvider
      platform={viewing?.device.platform ?? null}
      options={{
        baseUrl: viewing?.baseUrl ?? null,
        device: viewing?.device.id,
        streamMode: HUB_STREAM_MODE,
      }}
    >
      <DevicePane {...pane} selection={selection} />
    </DeviceClientProvider>
  );
}

/** The chosen device as an earlier list had it, so that the right phone is there from the start. */
function useKnownDevice(workspaceId: string) {
  const client = useQueryClient();
  const key = useWorkspaceLayoutStore((s) => s.layouts[workspaceId]?.deviceChoice?.key);
  return client
    .getQueriesData<HubInventory>({ queryKey: [api.deviceHubDevices.name, workspaceId] })
    .flatMap(([, inventory]) => inventory?.devices ?? [])
    .find((device) => deviceKey(device) === key);
}

export default function DevicePanel({
  workspaceId,
  defaultSession,
  onSendAgentMessage,
}: {
  workspaceId: string;
  defaultSession: string | null;
  onSendAgentMessage?: (text: string) => void;
}) {
  const activeSession = useWorkspaceLayoutStore(
    (s) => s.layouts[workspaceId]?.activeChatTabSessionId
  );
  const [status, setStatus] = useState<HubStatus>({ phase: "idle" });
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const attached =
    status.phase === "ready" &&
    attachment?.instance === status.instance &&
    attachment.workspaceId === workspaceId
      ? attachment
      : null;
  const [shown, setShown] = useState<HubDevice | null>(null);
  useStream(
    api.deviceHubStatus,
    {
      workspaceId,
      platform: attached?.device.platform ?? null,
      deviceId: attached?.device.id ?? null,
      displayedInstance:
        status.phase === "ready" && attached && shown === attached.device ? status.instance : null,
    },
    setStatus
  );
  const pane: Pane = {
    workspaceId,
    hub: status,
    known: useKnownDevice(workspaceId),
    session: activeSession ?? defaultSession,
    onSend: onSendAgentMessage,
    onDisplay: setShown,
  };
  return status.phase === "ready" ? (
    <ReadyPane
      {...pane}
      key={workspaceId + ":" + status.instance}
      instance={status.instance}
      attached={attached}
      shown={shown}
      onAttach={setAttachment}
    />
  ) : (
    <DeviceClientProvider platform={null} options={{ baseUrl: null, streamMode: HUB_STREAM_MODE }}>
      <DevicePane {...pane} selection={null} />
    </DeviceClientProvider>
  );
}
