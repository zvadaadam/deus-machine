import { useCallback, useEffect, useMemo, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { simulatorPower } from "@shared/api/device-hub";
import type { HubDevice } from "@shared/types/device-hub";
import { useStream } from "@/shared/hooks/useStream";
import {
  useWorkspaceLayoutStore,
  workspaceLayoutActions,
} from "@/features/workspace/store/workspaceLayoutStore";
import {
  copySimulatorOptions,
  inventoryOptions,
  recoveryMs,
  startDeviceOptions,
  type Attachment,
} from "./deviceQueries";
import {
  canClearMissingDevice,
  defaultDevice,
  deviceKey,
  usableDevices,
  withSimulator,
} from "./devices";

export function useDeviceSelection(
  workspaceId: string,
  instance: string,
  attached: Attachment | null,
  onAttach: (attachment: Attachment | null) => void,
  shown: HubDevice | null
) {
  const client = useQueryClient();
  const choice = useWorkspaceLayoutStore((state) => state.layouts[workspaceId]?.deviceChoice);
  const id = choice?.key;
  // A boot can outlive its panel. A returning viewer must not submit another one.
  const options = useMemo(() => startDeviceOptions(workspaceId, instance), [workspaceId, instance]);
  const starting = useIsMutating({ mutationKey: options.mutationKey }) > 0;
  const copyOptions = copySimulatorOptions(workspaceId);
  const copy = useMutation(copyOptions);
  const creatingCopy = useIsMutating({ mutationKey: copyOptions.mutationKey }) > 0;
  // Resolve the initial choice once any Start from the previous visit has finished.
  const [deadline, setDeadline] = useState<number | "restore" | null>("restore");
  if (deadline === "restore" && choice && !starting)
    setDeadline(() => (choice.started ? Date.now() + recoveryMs : null));
  const recoverUntil = choice?.started && typeof deadline === "number" ? deadline : null;
  const list = useQuery(inventoryOptions(workspaceId, instance, id, recoverUntil));
  const start = useMutation(options);
  const { mutate, reset } = start;
  const { reset: resetCopy } = copy;
  const { refetch } = list;
  const attach = useCallback(
    (device: HubDevice, boot: boolean) => {
      if (client.isMutating({ mutationKey: options.mutationKey })) return;
      mutate(
        { device, boot },
        {
          onSuccess: onAttach,
          onSettled(result) {
            setDeadline(null);
            if (result?.device.platform !== "ios") void refetch();
          },
        }
      );
    },
    [client, mutate, onAttach, options.mutationKey, refetch]
  );
  const choose = useCallback(
    (key: string | null) => {
      workspaceLayoutActions.setLayout(workspaceId, {
        deviceChoice: key ? { key, started: false } : null,
      });
      onAttach(null);
      reset();
      resetCopy();
    },
    [onAttach, reset, resetCopy, workspaceId]
  );
  // Keep the subscription while the phone is off. Expo can keep streaming the
  // last frame after Xcode confirms shutdown, even through a picker refresh.
  const [stopped, setStopped] = useState<Attachment | null>(null);
  const simulator =
    attached?.device.platform === "ios" && deviceKey(attached.device) === id
      ? attached.device
      : null;
  let inventory = list.data;
  if (inventory && simulator) {
    if (stopped === attached) inventory = withSimulator(inventory, { ...simulator, booted: false });
    else if (shown === simulator) inventory = withSimulator(inventory, simulator);
  }
  const devices = usableDevices(inventory);
  const selected = devices.find((d) => deviceKey(d) === id);
  // Only an empty first visit gets a default. Losing an explicit choice
  // must not hand the viewer or the agent a different running device.
  const preferred = !id && deadline === "restore" ? defaultDevice(devices) : undefined;
  const viewing =
    selected?.booted && attached?.device.id === selected.id && deviceKey(attached.device) === id
      ? attached
      : null;

  useEffect(() => {
    if (!recoverUntil) return;
    // Stop polling, but keep the listener for an in-flight connection.
    const timer = setTimeout(() => setDeadline(null), Math.max(0, recoverUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [recoverUntil]);
  useEffect(() => {
    if (!list.isSuccess || list.isFetching || !list.isFetchedAfterMount || starting || creatingCopy)
      return;
    if (!id) {
      if (preferred) choose(deviceKey(preferred));
    } else if (!selected) {
      if (canClearMissingDevice(id, list.data)) choose(null);
    } else if (selected.booted && !viewing && start.isIdle) {
      // Initial pick, switch and restore can attach. Only a deliberate Start may boot.
      attach(selected, false);
    }
  }, [
    attach,
    id,
    list.data,
    list.isSuccess,
    list.isFetching,
    starting,
    creatingCopy,
    list.isFetchedAfterMount,
    preferred,
    viewing,
    choose,
    selected,
    start.isIdle,
  ]);
  const reconnect = useCallback(() => {
    onAttach(null);
    reset();
    setDeadline(Date.now() + recoveryMs);
    void refetch();
  }, [onAttach, refetch, reset]);
  useStream(
    simulatorPower,
    simulator ? { workspaceId, deviceId: simulator.id } : null,
    ({ deviceId, booted }) => {
      if (!attached || simulator?.id !== deviceId) return;
      if (!booted) setStopped(attached);
      else if (stopped === attached && !starting) reconnect();
    }
  );
  return {
    list,
    inventory,
    empty: !inventory?.devices.some((d) => d.platform === "ios" || inventory.available.android),
    selected,
    viewing,
    recovering: recoverUntil !== null,
    starting: starting || start.isPending,
    error: start.error,
    requestedBoot: start.variables?.boot,
    reconnect,
    creatingCopy: creatingCopy || copy.isPending,
    copyError: copy.error,
    createCopy(device: HubDevice) {
      if (
        device.platform !== "ios" ||
        starting ||
        client.isMutating({ mutationKey: copyOptions.mutationKey })
      )
        return;
      copy.mutate(device.id, {
        onSuccess: () => {
          setDeadline(null);
          onAttach(null);
          reset();
        },
      });
    },
    select(key: string) {
      if (key !== id && !starting && !creatingCopy && devices.some((d) => deviceKey(d) === key)) {
        setDeadline(null);
        choose(key);
      }
    },
    start() {
      if (selected && !starting && !creatingCopy && !viewing) {
        setDeadline(null);
        attach(selected, !selected.booted);
      }
    },
  };
}
