import { useQueryClient } from "@tanstack/react-query";
import { showDevice } from "@shared/api/device-hub";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { useStream } from "@/shared/hooks/useStream";
import { chooseDevice, refreshDevices } from "./deviceQueries";
import { keyFor } from "./devices";

/** Brings the Device tab to the front, on the phone that an agent of this workspace has opened. */
export function useAgentDevice(workspaceId: string | null) {
  const client = useQueryClient();
  useStream(showDevice, workspaceId ? { workspaceId } : null, ({ platform, id }) => {
    if (!workspaceId) return;
    chooseDevice(workspaceId, keyFor(platform, id), true);
    refreshDevices(client, workspaceId, true);
    // Replacing a focused tool would send the person's next keystrokes elsewhere.
    if (
      typeof document !== "undefined" &&
      document.activeElement?.closest('[data-slot="workspace-content-pane"]')
    ) {
      const { workspaceTabs, activeWorkspaceTabId } = workspaceLayoutActions.getLayout(workspaceId);
      if (workspaceTabs.find((tab) => tab.id === activeWorkspaceTabId)?.kind !== "device") return;
    }
    workspaceLayoutActions.openToolTab(workspaceId, "device");
  });
}
