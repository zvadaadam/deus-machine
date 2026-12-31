import { RuntimeError } from "@deus/runtime-client";
import { mutationOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import * as api from "@shared/api/device-hub";
import {
  deviceIdentity,
  type HubDevice,
  type HubInventory,
  type SimulatorModel,
} from "@shared/types/device-hub";
import {
  workspaceLayoutActions,
  type WorkspaceLayoutState,
} from "@/features/workspace/store/workspaceLayoutStore";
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

export type Choice = WorkspaceLayoutState["deviceChoice"];
export const currentChoice = (workspaceId: string) =>
  workspaceLayoutActions.getLayout(workspaceId).deviceChoice;

export function chooseDevice(workspaceId: string, key: string | null, started = false) {
  const deviceChoice = key ? { key, started } : null;
  workspaceLayoutActions.setLayout(workspaceId, { deviceChoice });
  return deviceChoice;
}

export function refreshDevices(client: QueryClient, workspaceId: string, replace = false) {
  const filter = { queryKey: inventoryKey(workspaceId) };
  // Only a new show supersedes a pending first list. Late writes join the newer read.
  if (replace) void client.cancelQueries(filter);
  void client.invalidateQueries(filter, { cancelRefetch: false });
}

// The action can outlive its panel. Keep its result for a returning viewer,
// unless somebody chose again (even the same phone) in the meantime.
function completed(
  client: QueryClient,
  workspaceId: string,
  previous: Choice,
  device: HubDevice,
  instance?: string
) {
  if (currentChoice(workspaceId) !== previous) {
    refreshDevices(client, workspaceId);
    return;
  }
  if (device.platform === "ios") {
    const filter = { queryKey: inventoryKey(workspaceId, instance) };
    for (const [queryKey, inventory] of client.getQueriesData<HubInventory>(filter)) {
      void client.cancelQueries({ queryKey, exact: true });
      if (inventory) client.setQueryData(queryKey, withSimulator(inventory, device));
      else void client.refetchQueries({ queryKey, exact: true, type: "active" });
    }
  } else refreshDevices(client, workspaceId, true);
  return chooseDevice(workspaceId, deviceKey(device), device.booted);
}

export function copySimulatorOptions(workspaceId: string) {
  return mutationOptions({
    mutationKey: [api.createWorkspaceSimulator.name, workspaceId],
    async mutationFn(
      { source, choice }: { source: HubDevice | SimulatorModel; choice: Choice },
      { client }
    ) {
      const device = await call(
        api.createWorkspaceSimulator,
        "id" in source
          ? { workspaceId, sourceId: source.id }
          : { workspaceId, model: { deviceType: source.deviceType, runtime: source.runtime } },
        { timeoutMs: 135_000 }
      );
      return { device, choice: completed(client, workspaceId, choice, device) };
    },
  });
}

export function powerOptions(workspaceId: string) {
  return mutationOptions({
    async mutationFn(
      {
        action,
        device,
        choice,
      }: { action: "erase" | "shutdown"; device: HubDevice; choice: Choice },
      { client }
    ) {
      if (action === "erase")
        await call(
          api.eraseWorkspaceSimulator,
          { workspaceId, udid: device.id },
          { timeoutMs: 200_000 }
        );
      else
        await call(
          api.shutDownHubDevice,
          { workspaceId, platform: device.platform, identity: deviceIdentity(device) },
          { timeoutMs: 100_000 }
        );
      return completed(client, workspaceId, choice, { ...device, booted: false });
    },
  });
}

export function startDeviceOptions(workspaceId: string, instance: string) {
  return mutationOptions({
    mutationKey: [api.startHubDevice.name, workspaceId, instance],
    mutationFn: async (
      { device, boot, choice }: { device: HubDevice; boot: boolean; choice: Choice },
      { client }
    ) => {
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
      const attachment = {
        workspaceId,
        instance,
        device: connected,
        baseUrl: apiBase + "/device-hub/vendor/" + vendor,
      };
      return { attachment, choice: completed(client, workspaceId, choice, connected, instance) };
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
