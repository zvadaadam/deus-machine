import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { simulatorPower } from "@shared/api/device-hub";
import type { HubDevice, SimulatorModel } from "@shared/types/device-hub";
import { useStream } from "@/shared/hooks/useStream";
import { useWorkspaceLayoutStore } from "@/features/workspace/store/workspaceLayoutStore";
import {
  chooseDevice,
  currentChoice,
  copySimulatorOptions,
  powerOptions,
  type Choice,
  inventoryOptions,
  recoveryMs,
  startDeviceOptions,
  type Attachment,
} from "./deviceQueries";
import {
  canClearMissingDevice,
  defaultDevice,
  deviceKey,
  needsRecoveryPoll,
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
  const choice = useWorkspaceLayoutStore(
    (state) => state.layouts[workspaceId]?.deviceChoice ?? null
  );
  const id = choice?.key;
  // A boot can outlive its panel. A returning viewer must not submit another one.
  const options = useMemo(() => startDeviceOptions(workspaceId, instance), [workspaceId, instance]);
  const start = useMutation(options);
  const starting = useIsMutating({ mutationKey: options.mutationKey }) > 0;
  const copyOptions = copySimulatorOptions(workspaceId);
  const copy = useMutation(copyOptions);
  const power = useMutation(powerOptions(workspaceId));
  const creatingCopy = useIsMutating({ mutationKey: copyOptions.mutationKey }) > 0;
  // Resolve the initial choice once any Start from the previous visit has finished.
  const [deadline, setDeadline] = useState<number | "restore" | null>("restore");
  const [following, follow] = useState(choice);
  if (choice !== following) {
    follow(choice);
    const connecting =
      start.data?.choice === choice || (start.isPending && start.variables.choice === choice);
    setDeadline(choice?.started && !connecting ? "restore" : null);
  } else if (deadline === "restore" && choice && !starting)
    setDeadline(() => (choice.started ? Date.now() + recoveryMs : null));
  const recoverUntil = choice?.started && typeof deadline === "number" ? deadline : null;
  const query = inventoryOptions(workspaceId, instance, id, recoverUntil);
  const list = useQuery(query);
  const revision = client.getQueryState(query.queryKey)?.dataUpdateCount ?? 0;
  const { mutate, reset } = start;
  const { reset: resetCopy } = copy;
  const { refetch } = list;
  const attach = useCallback(
    (device: HubDevice, boot: boolean, previous: Choice) => {
      if (client.isMutating({ mutationKey: options.mutationKey })) return;
      mutate(
        { device, boot, choice: previous },
        {
          onSuccess({ attachment, choice: next }) {
            if (!next || next !== currentChoice(workspaceId)) return;
            follow(next);
            setDeadline(null);
            onAttach(attachment);
          },
          onError() {
            if (currentChoice(workspaceId) !== previous) return;
            setDeadline(null);
            void refetch();
          },
        }
      );
    },
    [client, mutate, onAttach, options.mutationKey, refetch, workspaceId]
  );
  const choose = useCallback(
    (key: string | null) => {
      chooseDevice(workspaceId, key);
      reset();
      resetCopy();
    },
    [reset, resetCopy, workspaceId]
  );
  useEffect(() => {
    if (attached && deviceKey(attached.device) !== id) onAttach(null);
  }, [attached, id, onAttach]);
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
  // An agent can open a different phone or bring back the same one after a failed start.
  const tried =
    !!start.variables &&
    deviceKey(start.variables.device) === id &&
    (start.variables.choice === choice || start.data?.choice === choice);
  const viewing =
    selected?.booted && attached?.device.id === selected.id && deviceKey(attached.device) === id
      ? attached
      : null;

  const missing = useRef<{ choice: Choice; revision: number } | null>(null);
  useEffect(() => {
    if (!recoverUntil) return;
    // Stop polling, but keep the listener for an in-flight connection.
    const timer = setTimeout(() => setDeadline(null), Math.max(0, recoverUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [recoverUntil]);
  useEffect(() => {
    if (!list.isSuccess || list.isFetching || !list.isFetchedAfterMount || starting || creatingCopy)
      return;
    if (selected) missing.current = null;
    if (!id) {
      if (preferred) choose(deviceKey(preferred));
    } else if (!selected) {
      if (!canClearMissingDevice(id, list.data)) return;
      // The recovery deadline can end polling, but it can't confirm a missing phone.
      const first = missing.current;
      if (!choice.started || (first?.choice === choice && first.revision !== revision))
        choose(null);
      else {
        missing.current = { choice, revision };
        if (!recoverUntil || !needsRecoveryPoll(id, list.data))
          void refetch({ cancelRefetch: false });
      }
    } else if (selected.booted && !viewing && !tried) {
      // Initial pick, switch and restore can attach. Only a deliberate Start may boot.
      attach(selected, false, choice);
    }
  }, [
    attach,
    choice,
    recoverUntil,
    refetch,
    id,
    list.data,
    revision,
    list.isSuccess,
    list.isFetching,
    starting,
    creatingCopy,
    list.isFetchedAfterMount,
    preferred,
    viewing,
    choose,
    selected,
    tried,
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
    error: tried ? start.error : null,
    requestedBoot: tried && start.variables?.boot,
    reconnect,
    creatingCopy: creatingCopy || copy.isPending,
    copyError: copy.variables?.choice === choice ? copy.error : null,
    powerPending:
      power.isPending && power.variables.choice === choice ? power.variables.action : null,
    power(
      action: "erase" | "shutdown",
      device: HubDevice,
      onSuccess?: () => void,
      onError?: (error: Error) => void
    ) {
      if (currentChoice(workspaceId) !== choice) return;
      power.mutate(
        { action, device, choice },
        {
          onSuccess(next) {
            if (!next || next !== currentChoice(workspaceId)) return;
            onAttach(null);
            reset();
            onSuccess?.();
            if (action === "erase" && device.booted)
              attach({ ...device, booted: false }, true, next);
          },
          onError(error) {
            if (currentChoice(workspaceId) === choice) onError?.(error);
          },
        }
      );
    },
    dismissCopyError: resetCopy,
    createCopy(device: HubDevice | SimulatorModel) {
      if (
        ("platform" in device && device.platform !== "ios") ||
        starting ||
        client.isMutating({ mutationKey: copyOptions.mutationKey })
      )
        return;
      copy.mutate(
        { source: device, choice },
        {
          onSuccess({ device: made, choice: next }) {
            if (!next || currentChoice(workspaceId) !== next) return;
            onAttach(null);
            attach(made, !made.booted, next);
          },
        }
      );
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
        attach(selected, !selected.booted, choice);
      }
    },
  };
}
