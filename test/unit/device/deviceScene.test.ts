import { expect, it, vi } from "vitest";
import type { HubDevice, HubInventory, HubStatus } from "@shared/types/device-hub";
import { deviceScene } from "@/features/device/deviceScene";

vi.mock("@/platform/ws", () => ({
  OpError: class extends Error {
    constructor(
      message: string,
      readonly details: string
    ) {
      super(message);
    }
  },
}));
const { OpError } = (await import("@/platform/ws")) as unknown as {
  OpError: new (message: string, details: string) => Error;
};

const off: HubDevice = {
  platform: "ios",
  id: "A0-B0",
  name: "iPhone 17 Pro",
  version: "iOS 27.0",
  booted: false,
};
const on = { ...off, booted: true };
const inventory: HubInventory = {
  devices: [off],
  available: { ios: true, android: false },
  detail: { ios: null, android: null },
};
const none = (ios: boolean, android: boolean) => ({
  empty: true,
  selected: undefined,
  inventory: { ...inventory, devices: [], available: { ios, android } },
});
const viewing = { device: on, baseUrl: "" };
const failed = new OpError("It stopped.", "simctl boot: 405");

interface Case {
  hub?: HubStatus;
  /** Null until the device service runs. */
  selection?: object | null;
  screen?: { status: string; framePresented?: boolean };
  wasOn?: boolean;
  stopping?: boolean;
  erasing?: boolean;
  making?: string;
}
const sceneOf = ({ hub, selection, screen, ...rest }: Case) =>
  deviceScene({
    hub: hub ?? { phase: "ready", instance: "1" },
    selection: (selection === null
      ? null
      : { list: { error: null }, inventory, selected: off, ...selection }) as never,
    screen: { error: null, framePresented: false, ...screen } as never,
    name: off.name,
    ...rest,
  });

it.each<[string, Case, string, string | undefined, string | undefined]>([
  ["a phone that is off", {}, "iPhone 17 Pro", "iOS 27.0", "start"],
  ["one that was on before", { wasOn: true }, "iPhone 17 Pro", "Shut down", "start"],
  ["one that runs elsewhere", { selection: { selected: on } }, "iPhone 17 Pro", "Running", "start"],
  [
    "a start",
    { selection: { starting: true } },
    "Starting iPhone 17 Pro",
    "The first start can take a few minutes.",
    undefined,
  ],
  [
    "a connection to a running phone",
    { selection: { selected: on, starting: true } },
    "Almost there",
    "Bringing up the picture.",
    undefined,
  ],
  [
    "a picture that is on its way",
    { selection: { viewing }, screen: { status: "connecting" } },
    "Almost there",
    "Bringing up the picture.",
    undefined,
  ],
  [
    "a picture that never came",
    { selection: { viewing }, screen: { status: "error" } },
    "The picture isn’t coming",
    "Deus keeps trying.",
    "reconnect",
  ],
  [
    "a picture that stayed away",
    { selection: { viewing }, screen: { status: "error", framePresented: true } },
    "Lost the picture",
    "Deus keeps trying.",
    "reconnect",
  ],
  [
    "a start that failed",
    { selection: { error: failed, requestedBoot: true } },
    "iPhone 17 Pro didn’t start",
    "It stopped.",
    "start",
  ],
  [
    "a connection that failed",
    { selection: { selected: on, error: failed } },
    "Couldn’t connect to iPhone 17 Pro",
    "It stopped.",
    "start",
  ],
  [
    "a list that failed",
    { selection: { list: { error: failed } } },
    "Couldn’t load devices",
    "It stopped.",
    "list",
  ],
  [
    "a Mac without Xcode",
    { selection: none(false, false) },
    "An iPhone needs Xcode",
    undefined,
    "xcode",
  ],
  [
    "an Xcode without simulators",
    { selection: none(true, false) },
    "No devices yet",
    "Make one of any iPhone or iPad that Xcode has.",
    "create",
  ],
  [
    "an Android SDK without phones",
    { selection: none(false, true) },
    "No devices yet",
    undefined,
    "xcode",
  ],
  ["no choice", { selection: { selected: undefined } }, "Choose a device", undefined, "choose"],
  ["a device service that comes up", { selection: null }, "Getting ready", undefined, undefined],
  [
    "a list that is not there yet",
    { selection: { inventory: undefined } },
    "Getting ready",
    undefined,
    undefined,
  ],
  [
    "a device service that stopped",
    {
      hub: { phase: "error", message: "The device service stopped.", detail: null },
      selection: null,
    },
    "The device service stopped.",
    undefined,
    "hub",
  ],
])("%s says so and offers the way on", (_, input, title, text, does) => {
  const scene = sceneOf(input);
  expect(scene.picture).toBeNull();
  if (scene.picture) return;
  expect(scene.words.title).toBe(title);
  if (text) expect(scene.words.text).toBe(text);
  expect(scene.words.actions?.[0]?.does).toBe(does);
});

it("keeps the picture through a drop and a failed list", () => {
  const streaming = { status: "streaming", framePresented: true };
  const dropped = { status: "reconnecting", framePresented: true };
  const watched = { viewing, list: { error: failed } };
  expect(sceneOf({ selection: watched, screen: streaming })).toEqual({ picture: "live" });
  expect(sceneOf({ selection: watched, screen: dropped })).toEqual({ picture: "lost" });
});

it.each<[Case, string]>([
  [{ stopping: true }, "Shutting down iPhone 17 Pro"],
  [{ erasing: true }, "Erasing iPhone 17 Pro"],
  [{ making: "iPhone 17e" }, "Making your own iPhone 17e"],
])("says what was asked for before what it shows: %o", (input, title) => {
  const live = { selection: { viewing }, screen: { status: "streaming", framePresented: true } };
  expect(sceneOf({ ...live, ...input })).toMatchObject({ picture: null, words: { title } });
});

it("gives the tool's own words with a failure", () => {
  const scene = sceneOf({ selection: { error: failed, requestedBoot: true } });
  expect(scene).toMatchObject({ words: { detail: "simctl boot: 405" } });
});
