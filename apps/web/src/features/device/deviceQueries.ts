import { RuntimeError } from "@deus/runtime-client";
import { mutationOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import * as api from "@shared/api/device-hub";
import { deviceIdentity, type HubDevice, type HubInventory } from "@shared/types/device-hub";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { getBaseURL } from "@/shared/config/api.config";
import { call } from "@/platform/ws";
import { deviceKey, needsRecoveryPoll, withSimulator } from "./devices";

export const recoveryMs = 30_000;
// Attaching an already booted iPhone still starts serve-sim. Its two possible
// grid starts each have 190 seconds, independent of how long we poll for a boot.
const startTimeoutMs = 410_000;
// "This workspace" in one picker means "another workspace" in the next.
const inventoryKey = (workspaceId: string, instance?: string) =>
  instance === undefined
    ? ([api.deviceHubDevices.name, workspaceId] as const)
    : ([api.deviceHubDevices.name, workspaceId, instance] as const);

export type Attachment = {
  workspaceId: string;
  instance: string;
  device: HubDevice;
  baseUrl: string;
};

function recordSimulator(
  client: QueryClient,
  workspaceId: string,
  device: HubDevice,
  instance?: string
) {
  // A new simulator belongs to the workspace even if the hub restarted
  // during creation. A connection is only valid on the hub that started it.
  const filter = { queryKey: inventoryKey(workspaceId, instance) };
  for (const [queryKey, inventory] of client.getQueriesData<HubInventory>(filter)) {
    // An older picker read may omit a new simulator or still show it stopped.
    void client.cancelQueries({ queryKey, exact: true });
    if (inventory) client.setQueryData(queryKey, withSimulator(inventory, device));
    else void client.refetchQueries({ queryKey, exact: true, type: "active" });
  }
}

export function copySimulatorOptions(workspaceId: string) {
  return mutationOptions({
    mutationKey: [api.createWorkspaceSimulator.name, workspaceId],
    onMutate: () => workspaceLayoutActions.getLayout(workspaceId).deviceChoice,
    mutationFn: (sourceId: string) =>
      call(api.createWorkspaceSimulator, { workspaceId, sourceId }, { timeoutMs: 135_000 }),
    onSuccess(device, _source, previousChoice, { client }) {
      recordSimulator(client, workspaceId, device);
      // Creation can finish while a different workspace is visible. Keep a
      // newer selection if the user has since changed the original workspace.
      if (workspaceLayoutActions.getLayout(workspaceId).deviceChoice === previousChoice) {
        workspaceLayoutActions.setLayout(workspaceId, {
          deviceChoice: { key: deviceKey(device), started: false },
        });
      }
    },
  });
}

export function startDeviceOptions(workspaceId: string, instance: string) {
  return mutationOptions({
    mutationKey: [api.startHubDevice.name, workspaceId, instance],
    mutationFn: async ({ device, boot }: { device: HubDevice; boot: boolean }) => {
      const [connected, apiBase] = await Promise.all([
        call(
          api.startHubDevice,
          { workspaceId, platform: device.platform, identity: deviceIdentity(device), boot },
          { timeoutMs: boot || device.platform === "ios" ? startTimeoutMs : 30_000 }
        ).catch((error: unknown) => {
          if (!(error instanceof RuntimeError) || error.kind === "rejected") throw error;
          throw new Error(
            boot
              ? "Deus didn’t hear back. The device may still be starting. Check the device list before trying again."
              : "Deus didn’t hear back from the device. Try connecting again.",
            { cause: error }
          );
        }),
        getBaseURL(),
      ]);
      const vendor = connected.platform === "ios" ? "serve-sim" : "serve-emu";
      return {
        workspaceId,
        instance,
        device: connected,
        baseUrl: apiBase + "/device-hub/vendor/" + vendor,
      };
    },
    // Both updates must survive a workspace switch while the device is starting.
    onSuccess(attachment, _variables, _result, { client }) {
      const { workspaceId, device } = attachment;
      if (device.platform === "ios")
        recordSimulator(client, workspaceId, device, attachment.instance);
      const choice = workspaceLayoutActions.getLayout(workspaceId).deviceChoice;
      if (choice?.key === deviceKey(device) && !choice.started) {
        workspaceLayoutActions.setLayout(workspaceId, {
          deviceChoice: { ...choice, started: true },
        });
      }
    },
  });
}

export function inventoryOptions(
  workspaceId: string,
  instance: string,
  id: string | undefined,
  recoverUntil: number | null
) {
  return queryOptions({
    queryKey: inventoryKey(workspaceId, instance),
    queryFn: () => call(api.deviceHubDevices, { workspaceId }),
    refetchOnMount: "always",
    retry: false,
    refetchInterval: ({ state: { data, error } }) => {
      if (!id || !recoverUntil || Date.now() >= recoverUntil) return false;
      return error || (data && needsRecoveryPoll(id, data)) ? 2500 : false;
    },
  });
}
