/** What the phone in the pane shows: its picture, or a dark glass with one thing to say and one way on. */
import type { DeviceScreenClient } from "@expo/hub-client";
import { getErrorMessage } from "@shared/lib/errors";
import type { HubInventory, HubStatus } from "@shared/types/device-hub";
import { OpError } from "@/platform/ws";
import { deviceSetup } from "./devices";
import type { useDeviceSelection } from "./useDeviceSelection";

export type SceneAction =
  | "start"
  | "hub"
  | "list"
  | "reconnect"
  | "choose"
  | "create"
  | "xcode"
  | "android";

export interface Words {
  id: string;
  title: string;
  text?: string;
  /** The tool's own words, for whoever wants them. */
  detail?: string | null;
  tone?: "busy" | "trouble";
  /** The way on, then another. */
  actions?: { label: string; does: SceneAction }[];
  /** What to ask the agent, when it could look into the trouble. */
  ask?: string;
}

/** A lost picture is the last one, kept while the connection comes back. */
export type Scene = { picture: "live" | "lost" } | { picture: null; words: Words };

const dark = (words: Words): Scene => ({ picture: null, words });
const busy = (title: string, text?: string) => dark({ id: "busy", tone: "busy", title, text });
// Several short steps say one thing, so that no words flash by.
const gettingReady = busy("Getting ready");
const almostThere = busy("Almost there", "Bringing up the picture.");
const reason = (error: unknown) => ({
  text: getErrorMessage(error),
  detail: error instanceof OpError && typeof error.details === "string" ? error.details : null,
});

const getXcode = { label: "Get Xcode", does: "xcode" } as const;

function nothingToShow({ available, detail }: HubInventory): Words {
  if (available.ios)
    return {
      id: "empty",
      title: "No devices yet",
      text: "Make one of any iPhone or iPad that Xcode has.",
      detail: detail.ios,
      actions: [{ label: "New simulator", does: "create" }],
    };
  if (available.android)
    return {
      id: "empty",
      title: "No devices yet",
      text: deviceSetup.android.create,
      detail: detail.android,
      actions: [getXcode],
    };
  return {
    id: "empty",
    title: "An iPhone needs Xcode",
    text: "It’s Apple’s free app for making iPhone apps. Install it once; Deus notices when it’s there.",
    actions: [getXcode, { label: "Use an Android phone", does: "android" }],
  };
}

export function deviceScene({
  hub,
  selection,
  screen,
  name = "the device",
  making,
  stopping,
  erasing,
  wasOn,
}: {
  hub: HubStatus;
  /** Null until the device service runs. */
  selection: ReturnType<typeof useDeviceSelection> | null;
  screen: Pick<DeviceScreenClient, "status" | "framePresented" | "error">;
  name?: string;
  /** The model this workspace is getting its own copy of. */
  making?: string | null;
  stopping?: boolean;
  erasing?: boolean;
  /** Its picture has been here before, so it was shut down rather than never started. */
  wasOn?: boolean;
}): Scene {
  if (stopping) return busy(`Shutting down ${name}`);
  if (erasing) return busy(`Erasing ${name}`, "It comes back as new.");
  if (making) return busy(`Making your own ${making}`, "A clean one, for this workspace only.");
  if (hub.phase === "error")
    return dark({
      id: "hub",
      tone: "trouble",
      title: hub.message,
      detail: hub.detail,
      actions: [{ label: "Try again", does: "hub" }],
      ask: "Deus couldn’t set up devices on this Mac. Find out why and fix it.",
    });
  if (hub.phase === "installing") return busy("Setting up devices", "This happens once.");
  if (!selection) return gettingReady;

  const { list, inventory, selected, viewing } = selection;
  // A failed list refresh belongs in the picker while there is a picture to look at.
  if (viewing) {
    if (screen.status === "error")
      return dark({
        id: "stream",
        tone: "trouble",
        title: screen.framePresented ? "Lost the picture" : "The picture isn’t coming",
        text: "Deus keeps trying.",
        detail: screen.error,
        actions: [{ label: "Reconnect", does: "reconnect" }],
        ask: `The Device tab can’t show the picture of ${name}. Find out why and fix it.`,
      });
    if (!screen.framePresented) return almostThere;
    return { picture: screen.status === "streaming" ? "live" : "lost" };
  }
  if (list.error)
    return dark({
      id: "list",
      tone: "trouble",
      title: "Couldn’t load devices",
      ...reason(list.error),
      actions: [{ label: "Try again", does: "list" }],
    });
  if (!inventory) return gettingReady;
  const off = selected && !selected.booted;
  if (selection.error)
    return dark({
      id: "failed",
      tone: "trouble",
      title: selection.requestedBoot ? `${name} didn’t start` : `Couldn’t connect to ${name}`,
      ...reason(selection.error),
      actions: [
        {
          label: off && !selection.requestedBoot ? "Start" : "Try again",
          does: selected ? "start" : "list",
        },
      ],
      ask: `${name} won’t ${selection.requestedBoot ? "start" : "connect"} in the Device tab. Find out why and fix it.`,
    });
  if (selection.recovering && !off) return almostThere;
  if (selection.empty) return dark(nothingToShow(inventory));
  if (!selected)
    return dark({
      id: "choose",
      title: "Choose a device",
      text: "This workspace will remember it.",
      actions: [{ label: "Choose", does: "choose" }],
    });
  if (selection.starting)
    return off ? busy(`Starting ${name}`, "The first start can take a few minutes.") : almostThere;
  return dark({
    id: "off",
    title: name,
    text: !off ? "Running" : wasOn ? "Shut down" : selected.version,
    actions: [{ label: off ? "Start" : "Connect", does: "start" }],
  });
}
