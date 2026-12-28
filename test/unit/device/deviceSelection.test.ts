import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RuntimeError } from "@deus/runtime-client";
import { afterAll, beforeEach, expect, it, vi, onTestFinished } from "vitest";
import type { HubDevice, HubInventory } from "@shared/types/device-hub";
import {
  createWorkspaceSimulator,
  deviceHubDevices,
  showDevice,
  eraseWorkspaceSimulator,
  shutDownHubDevice,
  simulatorPower,
  startHubDevice,
} from "@shared/api/device-hub";
import { defaultDevice, deviceKey, withSimulator } from "@/features/device/devices";
import { recoveryMs, startDeviceOptions, type Attachment } from "@/features/device/deviceQueries";
import { useAgentDevice } from "@/features/device/useAgentDevice";
import { useDeviceSelection } from "@/features/device/useDeviceSelection";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";

const call = vi.hoisted(() => {
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      HTMLIFrameElement: class {},
      localStorage: { getItem: () => null, setItem: () => {} },
    })
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return vi.fn();
});
vi.mock("@/platform/ws", () => ({ call }));
const stream = vi.hoisted(() => vi.fn());
vi.mock("@/shared/hooks/useStream", () => ({ useStream: stream }));
vi.mock("@/shared/config/api.config", () => ({ getBaseURL: async () => "http://localhost/api" }));

const device: HubDevice = {
  platform: "ios",
  id: "A0-B0",
  name: "iPhone",
  version: "27",
  booted: false,
};
const chosen = { key: deviceKey(device), started: false };
const replacement = { key: "ios:C0-D0", started: false };

beforeEach(() => {
  workspaceLayoutActions.resetAll();
  call.mockReset();
  stream.mockClear();
});
afterAll(() => vi.unstubAllGlobals());

it.each([
  ["remembers the Start", chosen, { ...chosen, started: true }],
  ["keeps a replacement choice", replacement, replacement],
  ["keeps a cleared choice", null, null],
] as const)("%s when the boot finishes without a mounted panel", async (_, choice, expected) => {
  const client = new QueryClient();
  const boot = Promise.withResolvers<HubDevice>();
  call.mockReturnValueOnce(boot.promise);
  workspaceLayoutActions.setLayout("origin", { deviceChoice: chosen });
  workspaceLayoutActions.setLayout("other", { deviceChoice: chosen });
  const mutation = client.getMutationCache().build(client, startDeviceOptions("origin", "hub"));
  const finished = mutation.execute({ device, boot: true, choice: chosen });
  await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
  workspaceLayoutActions.setLayout("origin", { deviceChoice: choice });
  boot.resolve({ ...device, booted: true });
  await finished;
  expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toEqual(expected);
  expect(workspaceLayoutActions.getLayout("other").deviceChoice).toEqual(chosen);
  client.clear();
});

const other = { ...device, id: "C0-D0" };
const running = { ...device, booted: true };
const inventory = (listed = device): HubInventory => ({
  devices: [listed, other],
  available: { ios: true, android: false },
  detail: { ios: null, android: null },
});

async function mountPanel(
  initial = inventory(),
  choice: { key: string; started: boolean } | null = chosen
) {
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  const client = new QueryClient();
  onTestFinished(() => {
    act(() => root.unmount());
    client.clear();
  });
  const boot = Promise.withResolvers<HubDevice>();
  client.setQueryData([deviceHubDevices.name, "origin", "hub"], initial);
  workspaceLayoutActions.setLayout("origin", { deviceChoice: choice });
  call.mockImplementation(async (op, params) => {
    if (op === deviceHubDevices) return initial;
    if (op !== startHubDevice) throw new Error("Unexpected operation");
    return params.boot
      ? boot.promise
      : (initial.devices.find((d) => d.id === params.identity && d.booted) ?? running);
  });
  const onAttach = vi.fn();
  const recovering: boolean[] = [];
  let selection!: ReturnType<typeof useDeviceSelection>;
  let instance = "hub";
  function Panel({ live }: { live: boolean }) {
    useAgentDevice("origin");
    const [attached, setAttached] = useState<Attachment | null>(null);
    selection = useDeviceSelection(
      "origin",
      instance,
      attached,
      (next) => {
        onAttach(next);
        setAttached(next);
      },
      live ? (attached?.device ?? null) : null
    );
    recovering.push(selection.recovering);
    return null;
  }
  const render = (live = false) =>
    act(async () => {
      root.render(createElement(QueryClientProvider, { client }, createElement(Panel, { live })));
    });
  await render();
  return {
    client,
    onAttach,
    recovering,
    render,
    get selection() {
      return selection;
    },
    starts: () => call.mock.calls.filter(([op]) => op === startHubDevice).map(([, input]) => input),
    start: () => act(async () => selection.start()),
    leave: () => act(async () => root.render(null)),
    async reopen(nextInstance = instance) {
      await act(async () => root.render(null));
      instance = nextInstance;
      await render();
    },
    async finishBoot() {
      await act(async () => boot.resolve(running));
      await vi.waitFor(async () => {
        await flush();
        expect(selection.viewing?.device).toEqual(running);
      });
      expect(onAttach).toHaveBeenCalledOnce();
      expect(onAttach.mock.calls[0][0]).toMatchObject({ workspaceId: "origin", device: running });
    },
  };
}

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

it("shows a successful Start without waiting for another inventory", async () => {
  const panel = await mountPanel();
  await panel.start();
  await panel.finishBoot();
  expect(panel.recovering).not.toContain(true);
  expect(call.mock.calls.filter(([op]) => op === deviceHubDevices)).toHaveLength(1);
});

it("ignores a late pre-boot inventory but honors the next picker refresh", async () => {
  const pendingList = Promise.withResolvers<HubInventory>();
  call.mockReturnValueOnce(pendingList.promise);
  const panel = await mountPanel();
  panel.client.setQueryData([deviceHubDevices.name, "origin", "other-hub"], inventory());
  await panel.start();
  await panel.finishBoot();
  await act(async () => pendingList.resolve(inventory()));
  expect(panel.client.getQueryData([deviceHubDevices.name, "origin", "hub"])).toEqual(
    inventory(running)
  );
  expect(panel.client.getQueryData([deviceHubDevices.name, "origin", "other-hub"])).toEqual(
    inventory()
  );
  await act(async () => {
    await panel.selection.list.refetch();
  });
  await flush();
  expect(panel.selection.viewing).toBeNull();
  expect(panel.selection.selected).toEqual(device);
  expect(panel.starts()).toHaveLength(1);
});

it("keeps a live iOS stream when a picker refresh disagrees with the screen", async () => {
  const panel = await mountPanel();
  await panel.start();
  await panel.finishBoot();
  await panel.render(true);
  await act(async () => {
    await panel.selection.list.refetch();
  });
  await flush();
  expect(panel.selection.viewing?.device).toEqual(running);
  expect(panel.selection.inventory).toEqual(inventory(running));
  await act(async () => {
    panel.client.setQueryData([deviceHubDevices.name, "origin", "hub"], {
      ...inventory(),
      devices: [other],
    });
  });
  await flush();
  expect(panel.selection.inventory?.devices).toEqual([other, running]);
  expect(panel.selection.viewing?.device).toEqual(running);
  await panel.render(false);
  expect(panel.selection.viewing).toBeNull();
});

it("drops a still-streaming phone on confirmed shutdown and connects on its next external boot", async () => {
  const panel = await mountPanel();
  await panel.start();
  await panel.finishBoot();
  await panel.render(true);
  const power = (booted: boolean, deviceId = device.id) =>
    act(async () => stream.mock.lastCall![2]({ deviceId, booted }));
  expect(stream).toHaveBeenLastCalledWith(
    simulatorPower,
    { workspaceId: "origin", deviceId: device.id },
    expect.any(Function)
  );
  await power(false, other.id);
  expect(panel.selection.viewing?.device).toEqual(running);
  await power(false);
  expect(panel.selection.viewing).toBeNull();
  expect(panel.selection.selected?.booted).toBe(false);
  expect(panel.selection.inventory?.devices[0].booted).toBe(false);
  await act(async () => {
    panel.client.setQueryData([deviceHubDevices.name, "origin", "hub"], inventory(running));
  });
  await flush();
  expect(panel.selection.selected?.booted).toBe(false);
  expect(panel.starts()).toHaveLength(1);
  call.mockResolvedValueOnce(inventory(running));
  await power(true);
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.viewing?.device).toEqual(running);
  });
  expect(panel.starts().map(({ boot }) => boot)).toEqual([true, false]);
});

it("recovers a Start that outlives the panel and prevents a duplicate boot on return", async () => {
  const panel = await mountPanel();
  await panel.start();
  await panel.reopen();
  expect(panel.onAttach).not.toHaveBeenCalled();
  expect(panel.selection.starting).toBe(true);
  await panel.start();
  await panel.finishBoot();
  expect(panel.recovering).toContain(true);
  expect(panel.starts().map(({ boot }) => boot)).toEqual([true, false]);
});

it("keeps a connection started just before recovery polling expires", async () => {
  const panel = await mountPanel();
  await panel.start();
  await panel.finishBoot();
  const refresh = Promise.withResolvers<HubInventory>();
  const connection = Promise.withResolvers<HubDevice>();
  call.mockReturnValueOnce(refresh.promise).mockReturnValueOnce(connection.promise);
  vi.useFakeTimers();
  try {
    await act(async () => panel.selection.reconnect());
    await act(() => vi.advanceTimersByTimeAsync(recoveryMs - 100));
    await act(async () => {
      refresh.resolve(inventory(running));
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(panel.starts().map(({ boot }) => boot)).toEqual([true, false]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(panel.selection.recovering).toBe(false);
    await act(async () => {
      connection.resolve(running);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(panel.selection.viewing?.device).toEqual(running);
  } finally {
    vi.useRealTimers();
  }
});

it("waits for a slow iOS attachment after an external boot without sending a second start", async () => {
  const panel = await mountPanel();
  vi.useFakeTimers();
  try {
    call.mockImplementation(async (op, _input, options) => {
      if (op === deviceHubDevices) return inventory(running);
      return new Promise((resolve, reject) => {
        setTimeout(
          () => reject(new RuntimeError("unknown-outcome", "startHubDevice timed out")),
          options.timeoutMs
        );
        setTimeout(() => resolve(running), 45_000);
      });
    });
    await act(async () => panel.selection.reconnect());
    await act(() => vi.advanceTimersByTimeAsync(10));
    await act(() => vi.advanceTimersByTimeAsync(46_000));
    expect(panel.selection.viewing?.device).toEqual(running);
    expect(panel.starts().map(({ boot }) => boot)).toEqual([false]);
  } finally {
    vi.useRealTimers();
  }
});

it("explains a lost connection reply without exposing the operation name or retrying", async () => {
  const panel = await mountPanel();
  call.mockRejectedValueOnce(
    new RuntimeError(
      "unknown-outcome",
      "startHubDevice timed out. The operation may have completed; check its result before retrying."
    )
  );
  await act(async () => {
    panel.client.setQueryData([deviceHubDevices.name, "origin", "hub"], inventory(running));
  });
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.error?.message).toContain("Deus didn’t hear back");
  });
  expect(panel.selection.error?.message).not.toContain("startHubDevice");
  expect(panel.starts()).toHaveLength(1);
});

it("drops a live Android stream if the same serial moves to another AVD", async () => {
  const panel = await mountPanel();
  const pixel: HubDevice = {
    platform: "android",
    name: "Pixel",
    id: "emulator-5554",
    version: "15",
    booted: true,
  };
  const android = {
    ...inventory(),
    devices: [pixel],
    available: { ios: true, android: true },
  };
  call.mockImplementation(async (op) => (op === deviceHubDevices ? android : pixel));
  await act(async () => {
    await panel.selection.list.refetch();
  });
  await flush();
  await act(async () => panel.selection.select(deviceKey(pixel)));
  await panel.render(true);
  await flush();
  expect(panel.selection.viewing?.device).toEqual(pixel);
  expect(panel.starts()).toEqual([
    { workspaceId: "origin", platform: "android", identity: "Pixel", boot: false },
  ]);
  const moved = { ...android, devices: [{ ...pixel, name: "Tablet" }] };
  const confirm = Promise.withResolvers<HubInventory>();
  call.mockResolvedValueOnce(moved).mockReturnValueOnce(confirm.promise);
  await act(async () => {
    await panel.selection.list.refetch();
  });
  await flush();
  expect(panel.selection.viewing).toBeNull();
  expect(workspaceLayoutActions.getLayout("origin").deviceChoice?.key).toBe(deviceKey(pixel));
  await act(async () => confirm.resolve(moved));
  await flush();
  expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toBeNull();
});

it.each([true, false])(
  "waits for a fresh inventory on reconnect and never boots (running %s)",
  async (booted) => {
    const panel = await mountPanel();
    await panel.start();
    await panel.finishBoot();
    const refresh = Promise.withResolvers<HubInventory>();
    call.mockReturnValueOnce(refresh.promise);
    await act(async () => panel.selection.reconnect());
    await flush();
    expect(panel.starts()).toHaveLength(1);
    expect(panel.selection.viewing).toBeNull();
    await act(async () => refresh.resolve(inventory({ ...device, booted })));
    await flush();
    if (booted) {
      await vi.waitFor(async () => {
        await flush();
        expect(panel.selection.viewing?.device).toEqual(running);
      });
      expect(panel.starts()[1]).toEqual({
        workspaceId: "origin",
        platform: "ios",
        identity: device.id,
        boot: false,
      });
    } else {
      expect(panel.selection.selected).toEqual(device);
      expect(panel.selection.viewing).toBeNull();
      expect(panel.starts()).toHaveLength(1);
    }
  }
);

it("returns to Start without retrying when the pane clears the started flag after shutdown", async () => {
  const panel = await mountPanel();
  await panel.start();
  await panel.finishBoot();
  const refresh = Promise.withResolvers<HubInventory>();
  call.mockReturnValueOnce(refresh.promise);
  await act(async () => {
    workspaceLayoutActions.setLayout("origin", { deviceChoice: chosen });
    panel.selection.reconnect();
  });
  await flush();
  expect(panel.selection.viewing).toBeNull();
  await act(async () => refresh.resolve(inventory()));
  await flush();
  expect(panel.selection.recovering).toBe(false);
  expect(panel.selection.selected).toEqual(device);
  expect(panel.starts().map(({ boot }) => boot)).toEqual([true]);
});

const mine: HubDevice = { ...device, id: "mine", owner: { kind: "workspace" } };
const theirs: HubDevice = { ...running, id: "theirs", owner: { kind: "other", name: "Catalog" } };

it("chooses the newest iOS on a first visit without booting it or changing a saved choice", async () => {
  const older = { ...device, version: "iOS 27.0" };
  const newest = { ...other, version: "iOS 27.2" };
  const list = { ...inventory(), devices: [older, newest] };
  const panel = await mountPanel(list, null);
  await flush();
  expect(panel.selection.selected).toEqual(newest);
  expect(panel.starts()).toEqual([]);
  await act(async () => panel.selection.select(deviceKey(older)));
  await panel.reopen();
  await flush();
  expect(panel.selection.selected).toEqual(older);
});

it("orders iOS versions numerically and prefers a running phone on the newest version", () => {
  const older = { ...running, version: "iOS 27.2" };
  const latest = { ...other, version: "iOS 27.10" };
  const active = { ...latest, id: "active", booted: true };
  expect(defaultDevice([older, latest])).toBe(latest);
  expect(defaultDevice([older, latest, active])).toBe(active);
  expect(defaultDevice([older, { ...mine, version: "iOS 26.4" }])).toMatchObject({ id: mine.id });
});

it("keeps a running Android default when the iOS simulators are off", () => {
  const pixel: HubDevice = {
    ...running,
    platform: "android",
    name: "Pixel",
    version: "Android 16",
  };
  expect(defaultDevice([other, pixel])).toBe(pixel);
});

it("keeps Xcode's version when a start or a live frame updates the picker", () => {
  const list = inventory({ ...device, version: "iOS 27.2" });
  const updated = withSimulator(list, { ...running, version: "iOS 27" });
  expect(updated.devices[0]).toMatchObject({ version: "iOS 27.2", booted: true });
});

it("defaults to the workspace copy ahead of a running personal simulator and never boots on selection", async () => {
  const panel = await mountPanel({ ...inventory(), devices: [theirs, running, mine] }, null);
  await flush();
  expect(panel.selection.selected).toEqual(mine);
  expect(panel.starts()).toEqual([]);
  expect(call).toHaveBeenCalledWith(deviceHubDevices, { workspaceId: "origin" });
  await act(async () => panel.selection.select(deviceKey(theirs)));
  expect(panel.selection.selected).toEqual(mine);
  expect(panel.starts()).toEqual([]);
});

it("automatically connects once to a running default after the first fresh list", async () => {
  const fresh = Promise.withResolvers<HubInventory>();
  call.mockReturnValueOnce(fresh.promise);
  const panel = await mountPanel(inventory(running), null);
  expect(panel.starts()).toEqual([]);
  const active = { ...mine, booted: true };
  call.mockResolvedValueOnce(active);
  await act(async () => fresh.resolve({ ...inventory(), devices: [theirs, active] }));
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.viewing?.device).toEqual(active);
  });
  expect(panel.starts()).toEqual([
    { workspaceId: "origin", platform: "ios", identity: mine.id, boot: false },
  ]);
});

it("never restores another workspace’s simulator or silently switches when a remembered device is unavailable", async () => {
  const panel = await mountPanel(
    { ...inventory(), devices: [theirs, running] },
    { key: deviceKey(theirs), started: true }
  );
  await flush();
  expect(panel.selection.selected).toBeUndefined();
  expect(panel.selection.viewing).toBeNull();
  expect(panel.starts()).toEqual([]);
});

it("drops a live frame if the inventory identifies its UDID as another workspace’s", async () => {
  const panel = await mountPanel();
  await panel.start();
  await panel.finishBoot();
  await panel.render(true);
  const reserved = { ...theirs, id: device.id };
  await act(async () => {
    panel.client.setQueryData([deviceHubDevices.name, "origin", "hub"], inventory(reserved));
  });
  await flush();
  expect(panel.selection.viewing).toBeNull();
  expect(panel.selection.selected).toBeUndefined();
  expect(panel.selection.inventory?.devices[0]).toEqual(reserved);
  expect(panel.starts()).toHaveLength(1);
});

it("doesn’t automatically repeat a failed connection on a fresh inventory", async () => {
  const panel = await mountPanel();
  call.mockRejectedValueOnce(new Error("No reply"));
  await act(async () => {
    panel.client.setQueryData([deviceHubDevices.name, "origin", "hub"], inventory(running));
  });
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.error?.message).toBe("No reply");
  });
  call.mockResolvedValueOnce(inventory(running));
  await act(async () => {
    await panel.selection.list.refetch();
  });
  await flush();
  expect(panel.starts().map(({ boot }) => boot)).toEqual([false]);
});

it("starts the returned simulator when copying another workspace’s model", async () => {
  const panel = await mountPanel({ ...inventory(), devices: [theirs] }, null);
  const created = Promise.withResolvers<HubDevice>();
  call.mockReturnValueOnce(created.promise);
  const elsewhere = [deviceHubDevices.name, "another", "hub"];
  panel.client.setQueryData(elsewhere, inventory());
  await act(async () => {
    panel.selection.createCopy(theirs);
    panel.selection.createCopy(theirs);
  });
  await flush();
  expect(panel.selection.creatingCopy).toBe(true);
  expect(call.mock.calls.filter(([op]) => op === createWorkspaceSimulator)).toEqual([
    [createWorkspaceSimulator, { workspaceId: "origin", sourceId: theirs.id }, expect.any(Object)],
  ]);
  await act(async () => created.resolve(mine));
  await flush();
  expect(panel.selection.creatingCopy).toBe(false);
  expect(panel.selection.copyError).toBeNull();
  expect(panel.selection.selected).toEqual(mine);
  expect(panel.starts()).toMatchObject([{ identity: mine.id, boot: true }]);
  expect(panel.client.getQueryData(elsewhere)).toEqual(inventory());
  expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toEqual({
    key: deviceKey(mine),
    started: false,
  });
});

it("leaves the selected device in place on copy failure and resets the error on switch", async () => {
  const panel = await mountPanel();
  call.mockRejectedValueOnce(new Error("Couldn’t create simulator"));
  await act(async () => panel.selection.createCopy(device));
  await flush();
  expect(panel.selection.copyError?.message).toContain("Couldn’t create");
  expect(panel.selection.selected).toEqual(device);
  expect(panel.starts()).toEqual([]);
  await act(async () => panel.selection.select(deviceKey(other)));
  expect(panel.selection.copyError).toBeNull();
  expect(panel.selection.selected).toEqual(other);
});

it("keeps the workspace copy selected if the hub restarts during creation", async () => {
  const panel = await mountPanel();
  const created = Promise.withResolvers<HubDevice>();
  call.mockReturnValueOnce(created.promise);
  await act(async () => panel.selection.createCopy(device));
  await panel.reopen("new-hub");
  await flush();
  expect(panel.selection.creatingCopy).toBe(true);
  expect(panel.selection.inventory).toEqual(inventory());
  await act(async () => created.resolve(mine));
  await flush();
  expect(panel.selection.selected).toEqual(mine);
  expect(panel.starts()).toEqual([]);
});

it.each([true, false])(
  "keeps a completed copy in its original workspace after leaving the panel (choice changed %s)",
  async (changed) => {
    const panel = await mountPanel();
    const created = Promise.withResolvers<HubDevice>();
    call.mockReturnValueOnce(created.promise);
    await act(async () => panel.selection.createCopy(device));
    await panel.leave();
    workspaceLayoutActions.setLayout("another", { deviceChoice: chosen });
    if (changed) workspaceLayoutActions.setLayout("origin", { deviceChoice: replacement });
    created.resolve(mine);
    await vi.waitFor(() => expect(panel.client.isMutating()).toBe(0));
    expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toEqual(
      changed ? replacement : { key: deviceKey(mine), started: false }
    );
    expect(workspaceLayoutActions.getLayout("another").deviceChoice).toEqual(chosen);
    expect(panel.starts()).toEqual([]);
  }
);

it("creates a listed model using only its runtime and device type, then selects the result", async () => {
  const panel = await mountPanel();
  const model = {
    name: "iPad Air",
    family: "iPad",
    deviceType: "type",
    runtime: "iOS-27-2",
  } as const;
  call.mockResolvedValueOnce(mine);
  await act(async () => panel.selection.createCopy(model));
  await flush();
  expect(call).toHaveBeenCalledWith(
    createWorkspaceSimulator,
    { workspaceId: "origin", model: { deviceType: "type", runtime: "iOS-27-2" } },
    expect.any(Object)
  );
  expect(panel.selection.selected).toEqual(mine);
});

it("shows the phone an agent opened in place of the one the person started", async () => {
  const opened = { ...other, booted: true };
  const panel = await mountPanel({ ...inventory(), devices: [device, opened] });
  await panel.start();
  await panel.finishBoot();
  const [, filter, onEvent] = stream.mock.calls.findLast(([op]) => op === showDevice)!;
  expect(filter).toEqual({ workspaceId: "origin" });
  await act(async () => onEvent({ platform: "ios", id: opened.id }));
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.viewing?.device).toEqual(opened);
  });
  // It runs already, so nothing is started.
  expect(panel.starts().at(-1)).toMatchObject({ identity: opened.id, boot: false });
  const { workspaceTabs, activeWorkspaceTabId } = workspaceLayoutActions.getLayout("origin");
  expect(workspaceTabs.find(({ id }) => id === activeWorkspaceTabId)).toMatchObject({
    kind: "device",
  });
});

it("discards even the first inventory if it predates the agent's new phone", async () => {
  const panel = await mountPanel();
  const stale = Promise.withResolvers<HubInventory>();
  const fresh = { ...inventory(), devices: [device, { ...other, booted: true }] };
  call
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValueOnce(fresh)
    .mockResolvedValueOnce(fresh.devices[1]);
  await panel.reopen("new-hub");
  const [, , show] = stream.mock.calls.findLast(([op]) => op === showDevice)!;
  await act(async () => show({ platform: "ios", id: other.id }));
  await act(async () => stale.resolve({ ...inventory(), devices: [device] }));
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.viewing?.device.id).toBe(other.id);
  });
});

it("attaches after an agent opens the same phone that previously failed to start", async () => {
  const panel = await mountPanel();
  call.mockRejectedValueOnce(new Error("Start failed"));
  await panel.start();
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.error).toBeTruthy();
  });
  call.mockResolvedValueOnce(inventory(running));
  const [, , show] = stream.mock.calls.findLast(([op]) => op === showDevice)!;
  await act(async () => show({ platform: "ios", id: running.id }));
  await vi.waitFor(async () => {
    await flush();
    expect(panel.selection.viewing?.device).toEqual(running);
  });
  expect(panel.starts().map(({ boot }) => boot)).toEqual([true, false]);
});

const show = (next: HubDevice) =>
  act(async () => {
    stream.mock.calls.findLast(([op]) => op === showDevice)![2]({
      platform: next.platform,
      id: next.id,
    });
  });
const opened = { ...other, booted: true };
it.each(["Start", "copy", "shutdown", "erase"])(
  "leaves a newer show and its pending read alone after %s",
  async (action) => {
    const panel = await mountPanel({ ...inventory(), devices: [device] });
    const pending = Promise.withResolvers<HubDevice>();
    const fresh = Promise.withResolvers<HubInventory>();
    const result = { ...inventory(), devices: [running, opened] };
    call.mockReturnValueOnce(pending.promise);
    await act(async () => {
      if (action === "copy") panel.selection.createCopy(device);
      else if (action === "Start") panel.selection.start();
      else panel.selection.power(action === "erase" ? "erase" : "shutdown", running);
    });
    await flush();
    call.mockImplementation(async (op) => (op === deviceHubDevices ? fresh.promise : opened));
    await show(opened);
    await act(async () => pending.resolve(action === "copy" ? mine : running));
    await flush();
    expect(workspaceLayoutActions.getLayout("origin").deviceChoice?.key).toBe(deviceKey(opened));
    expect(panel.onAttach.mock.calls.filter(([a]) => a)).toEqual([]);
    await act(async () => fresh.resolve(result));
    await vi.waitFor(async () => {
      await flush();
      expect(panel.selection.viewing?.device).toEqual(opened);
    });
    expect(panel.starts().at(-1)).toMatchObject({ identity: opened.id, boot: false });
    expect(panel.starts()).toHaveLength(action === "Start" ? 2 : 1);
  }
);
it.each(["missing", "off"])(
  "recovers a show of the same phone when Start is superseded and the first row is %s",
  async (state) => {
    const panel = await mountPanel();
    const pending = Promise.withResolvers<HubDevice>();
    const stale = Promise.withResolvers<HubInventory>();
    call.mockReturnValueOnce(pending.promise).mockReturnValueOnce(stale.promise);
    await panel.start();
    await flush();
    expect(panel.selection.starting).toBe(true);
    vi.useFakeTimers();
    try {
      await show(running);
      await act(async () => pending.resolve(running));
      await act(() => vi.advanceTimersByTimeAsync(10));
      call.mockResolvedValueOnce(inventory(running));
      await act(async () =>
        stale.resolve(state === "off" ? inventory() : { ...inventory(), devices: [other] })
      );
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(panel.selection.recovering).toBe(true);
      expect(panel.onAttach).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(2600));
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(panel.selection.viewing?.device).toEqual(running);
      expect(panel.starts().map(({ boot }) => boot)).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  }
);

it.each([true, false])(
  "confirms a late miss after the recovery deadline (gone %s)",
  async (gone) => {
    vi.useFakeTimers();
    try {
      const saved = { ...chosen, started: true };
      const missing = { ...inventory(), devices: [other] };
      const first = Promise.withResolvers<HubInventory>();
      const next = Promise.withResolvers<HubInventory>();
      call.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
      const panel = await mountPanel(inventory(running), saved);
      await act(() => vi.advanceTimersByTimeAsync(recoveryMs - 1000));
      await act(async () => first.resolve(missing));
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(call).toHaveBeenCalledOnce();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toEqual(saved);
      expect(call).toHaveBeenCalledTimes(2);
      await act(async () => {
        next.resolve(gone ? missing : inventory(running));
        await vi.advanceTimersByTimeAsync(10);
      });
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toEqual(gone ? null : saved);
      expect(panel.selection.viewing?.device).toEqual(gone ? undefined : running);
      expect(panel.starts().map(({ boot }) => boot)).toEqual(gone ? [] : [false]);
    } finally {
      vi.useRealTimers();
    }
  }
);

it("clears an unstarted choice on the first complete miss", async () => {
  await mountPanel({ ...inventory(), devices: [other] });
  await flush();
  expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toBeNull();
  expect(call).toHaveBeenCalledOnce();
});

it.each(["gone", "back", "incomplete"])(
  "checks a second list before clearing a restored phone (%s)",
  async (state) => {
    vi.useFakeTimers();
    // Distinct reads can have identical data and timestamps.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const missing = { ...inventory(), devices: [other] };
      const saved = { ...chosen, started: true };
      const partial = { ...missing, detail: { ios: "Xcode timed out", android: null } };
      call
        .mockResolvedValueOnce(missing)
        .mockResolvedValueOnce(
          state === "gone" ? missing : state === "back" ? inventory(running) : partial
        );
      const panel = await mountPanel(inventory(running), saved);
      await act(() => vi.advanceTimersByTimeAsync(10));
      await panel.render();
      expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toEqual(saved);
      expect(panel.selection.recovering).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(2600));
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(workspaceLayoutActions.getLayout("origin").deviceChoice).toEqual(
        state === "gone" ? null : saved
      );
      expect(panel.selection.viewing?.device).toEqual(state === "back" ? running : undefined);
      expect(panel.selection.recovering).toBe(state === "incomplete");
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  }
);

it.each(["missing", "off"])(
  "releases the old viewer on show and recovers after a %s row even if attach fails",
  async (state) => {
    const panel = await mountPanel();
    await panel.start();
    await panel.finishBoot();
    await panel.render(true);
    vi.useFakeTimers();
    try {
      call
        .mockResolvedValueOnce({
          ...inventory(),
          devices: state === "missing" ? [running] : [running, other],
        })
        .mockResolvedValueOnce({ ...inventory(), devices: [running, opened] })
        .mockRejectedValueOnce(new Error("Cannot connect"));
      await show(opened);
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(panel.onAttach).toHaveBeenLastCalledWith(null);
      expect(stream.mock.calls.findLast(([op]) => op === simulatorPower)?.[1]).toBeNull();
      expect(panel.selection.recovering).toBe(true);
      expect(panel.starts()).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(2600));
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(panel.starts().at(-1)).toMatchObject({ identity: opened.id, boot: false });
      expect(panel.selection.error?.message).toContain("Cannot connect");
      expect(panel.onAttach).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  }
);
it("leaves a focused terminal in front while choosing the agent's device", async () => {
  await mountPanel();
  workspaceLayoutActions.setLayout("origin", {
    workspaceTabs: [{ id: "shell", kind: "terminal" }],
    activeWorkspaceTabId: "shell",
  });
  const active = workspaceLayoutActions.getLayout("origin").activeWorkspaceTabId;
  vi.stubGlobal("document", {
    activeElement: {
      closest: (selector: string) => (selector.includes("workspace-content-pane") ? {} : null),
    },
  });
  try {
    await show(other);
    expect(workspaceLayoutActions.getLayout("origin")).toMatchObject({
      activeWorkspaceTabId: active,
      deviceChoice: { key: deviceKey(other), started: true },
    });
  } finally {
    Reflect.deleteProperty(globalThis, "document");
  }
});
it.each(["erase on", "erase off", "shutdown", "erase away"])(
  "uses the result for %s without waiting for another inventory",
  async (action) => {
    const panel = await mountPanel();
    if (action !== "erase off") {
      await panel.start();
      await panel.finishBoot();
    }
    const operation = Promise.withResolvers<void>();
    call.mockReturnValueOnce(operation.promise);
    await act(async () =>
      panel.selection.power(action === "shutdown" ? "shutdown" : "erase", panel.selection.selected!)
    );
    expect(call.mock.calls.at(-1)?.[0]).toBe(
      action === "shutdown" ? shutDownHubDevice : eraseWorkspaceSimulator
    );
    const old = Promise.withResolvers<HubInventory>();
    call.mockImplementation(async (op) => (op === deviceHubDevices ? old.promise : running));
    if (action === "erase away") await panel.leave();
    await act(async () => operation.resolve());
    await flush();
    expect(panel.starts().map(({ boot }) => boot)).toEqual(
      action === "erase on" ? [true, true] : action === "erase off" ? [] : [true]
    );
    if (action === "erase on") expect(panel.starts().at(-1)?.identity).toBe(device.id);
    if (action === "shutdown" || action === "erase off")
      expect(panel.selection.selected?.booted).toBe(false);
    old.resolve(inventory(running));
  }
);
it("never starts the previous choice when returning to a failed creation", async () => {
  const panel = await mountPanel(inventory(mine), { key: deviceKey(mine), started: false });
  const pending = Promise.withResolvers<HubDevice>();
  call.mockReturnValueOnce(pending.promise);
  await act(async () => panel.selection.createCopy(other));
  await panel.reopen();
  await act(async () => pending.reject(new Error("Cancelled")));
  await flush();
  expect(panel.starts()).toEqual([]);
});
