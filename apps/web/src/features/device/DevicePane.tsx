/** The Device tab: one phone that is always there, the controls over it, and what Deus has to say. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { displayScreen } from "@expo/hub-client";
import { toast } from "sonner";
import { match } from "ts-pattern";
import * as api from "@shared/api/device-hub";
import { getErrorMessage } from "@shared/lib/errors";
import { deviceIdentity, type HubDevice, type HubStatus } from "@shared/types/device-hub";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  attachImageFiles,
  composerTarget,
  sessionComposerActions,
  type ComposerTarget,
} from "@/features/session/store/sessionComposerStore";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { openExternal } from "@/platform/native/window";
import { call } from "@/platform/ws";
import { AgentTouch } from "./AgentTouch";
import { Capsule, type Card, type Say } from "./Capsule";
import { DarkGlass } from "./DarkGlass";
import { DeviceBar } from "./DeviceBar";
import { DevicePicker, deviceName } from "./DevicePicker";
import { deviceScene, type SceneAction } from "./deviceScene";
import { DeviceView } from "./DeviceView";
import { deviceKey, deviceSetup } from "./devices";
import { standOn, usePhone, type Size } from "./phoneShape";
import { markShot, type Box } from "./pointing";
import { PointLayer, PointPrompt } from "./PointLayer";
import type { useDeviceSelection } from "./useDeviceSelection";
import { useChatAgent, useDeviceUse } from "./useDeviceUse";
import { switchApps, usePhoneClient } from "./usePhoneClient";
import { usePointing } from "./usePointing";

const added: Say = { icon: "done", words: ["Added to the chat", "Added"] };
const noteMs = 2600;
/** What a phone shows when no app is open. */
const homeScreen = /springboard|launcher/i;

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return [ref, size] as const;
}

export function DevicePane({
  workspaceId,
  hub,
  selection,
  known,
  session,
  onSend,
  onDisplay,
}: {
  workspaceId: string;
  hub: HubStatus;
  /** Null until the device service runs. */
  selection: ReturnType<typeof useDeviceSelection> | null;
  /** The chosen device as it was last seen, for the time before there is a list. */
  known?: HubDevice;
  session: string | null;
  /** Sends the chat a message at once. */
  onSend?: (text: string) => void;
  onDisplay: (device: HubDevice | null) => void;
}) {
  const pane = useRef<HTMLElement>(null);
  const [stageRef, stage] = useSize();
  const client = usePhoneClient();
  const { viewing, selected } = selection ?? {};
  const device = selected ?? known;
  const id = device ? deviceKey(device) : "";
  const name = device && deviceName(device);
  const shown = viewing?.device;
  const phone = usePhone(device, shown ? client.screen : null);
  const at = useMemo(() => standOn(stage, phone), [stage, phone]);
  const streaming = !!shown && client.framePresented && client.status === "streaming";
  const noun = phone.tablet ? "tablet" : "phone";

  const shutDown = useMutation({
    mutationFn: (target: HubDevice) =>
      call(
        api.shutDownHubDevice,
        { workspaceId, platform: target.platform, identity: deviceIdentity(target) },
        { timeoutMs: 100_000 }
      ),
    async onSuccess(_result, target) {
      // It was turned off on purpose, so nothing waits for it to come back.
      workspaceLayoutActions.setLayout(workspaceId, {
        deviceChoice: { key: deviceKey(target), started: false },
      });
      selection?.reconnect();
      await selection?.list.refetch({ cancelRefetch: false });
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  // A phone made for this workspace was asked for to be used, so it starts by itself.
  const making = !!selection?.creatingCopy;
  const [model, setModel] = useState("simulator");
  const wasMaking = useRef(making);
  useEffect(() => {
    const made = wasMaking.current && !making;
    wasMaking.current = making;
    if (!made || !selection) return;
    if (selection.copyError) toast.error(getErrorMessage(selection.copyError));
    else if (selection.selected?.owner?.kind === "workspace") selection.start();
  }, [making, selection]);

  const [wasOn, setWasOn] = useState("");
  if (streaming && wasOn !== id) setWasOn(id);
  const scene = deviceScene({
    hub,
    selection,
    screen: client,
    name,
    making: making ? model : null,
    stopping: shutDown.isPending,
    wasOn: wasOn === id,
  });
  // The tools act on what the person sees, not on a phone that is on its way out.
  const live = scene.picture === "live";

  useEffect(() => {
    if (!shown || !streaming) return;
    onDisplay(shown);
    return () => onDisplay(null);
  }, [shown, streaming, onDisplay]);
  const reconnect = selection?.reconnect;
  const refetch = selection?.list.refetch;
  const down = !!shown && !streaming && !shutDown.isPending;
  // A different AVD can take the serial while the stream is disconnected.
  const lostEmulator = down && shown.platform === "android" && client.framePresented;
  useEffect(() => {
    if (lostEmulator) reconnect?.();
  }, [lostEmulator, reconnect]);
  // Expo retries transient drops. Look once when the picture is lost, and again when Expo gives
  // up, so that a simulator shut down outside Deus offers Start without a picker visit.
  const isLost = client.status === "reconnecting" || client.status === "error";
  const lost = down && shown.platform === "ios" && isLost ? client.status : null;
  useEffect(() => {
    if (lost) void refetch?.();
  }, [lost, refetch]);
  const empty = !scene.picture && scene.words.id === "empty";
  useEffect(() => {
    if (!empty) return;
    const look = () => void refetch?.();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [empty, refetch]);

  const agent = useChatAgent(session);
  const use = useDeviceUse(workspaceId, live ? shown : undefined);
  const user = useChatAgent(use?.sessionId ?? null);
  const pointing = usePointing({
    client,
    viewing,
    glass: phone.glass,
    lit: !!scene.picture,
    allowed: live && !!session,
    pane,
  });

  const [note, setNote] = useState<Say | null>(null);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), noteMs);
    return () => clearTimeout(timer);
  }, [note]);
  const [typed, setTyped] = useState(false);
  const sayKeys = () => {
    if (typed) return;
    setTyped(true);
    setNote({
      icon: "keys",
      words: [`Typing goes to the ${noun} · ⇧Esc`, "Typing here · ⇧Esc", "Typing here"],
    });
  };

  const [flash, setFlash] = useState(0);
  const shoot = useMutation({
    async mutationFn({ target, mark }: { target: ComposerTarget; mark?: Box }) {
      const shot = await client.screenshot({ format: "png" });
      if (!shot) throw new Error("The device could not take a screenshot.");
      const picture = mark ? await markShot(shot.blob, mark, phone.glass) : shot.blob;
      const file = new File([picture], "device-screenshot.png", { type: picture.type });
      if (!(await attachImageFiles(target, [file])))
        throw new Error("The screenshot could not be added to the chat.");
    },
    onMutate: () => setFlash((count) => count + 1),
    onSuccess: () => setNote(added),
    onError: (error) => toast.error(getErrorMessage(error)),
  });
  const addPointed = (text: string) => {
    if (!session || !pointing.picked) return;
    const { role, name: innerText, box } = pointing.picked;
    const { width, height } = phone.glass;
    const place = {
      x: box.x * width,
      y: box.y * height,
      width: box.width * width,
      height: box.height * height,
    };
    const app = client.foregroundApp;
    const target = composerTarget(session);
    sessionComposerActions.appendDraft(target, text);
    sessionComposerActions.addInspectedElement(target, {
      ref: "",
      tagName: role,
      path: [name, app?.label ?? app?.id].filter(Boolean).join(" > "),
      innerText,
      context: "local",
      attributes: Object.entries(place)
        .map(([side, points]) => `${side}=${Math.round(points)}`)
        .join("; "),
    });
    pointing.stop();
    shoot.mutate({ target, mark: box });
  };

  const retry = useMutation({
    mutationFn: () => call(api.retryDeviceHub),
    onError: (error) => toast.error(getErrorMessage(error)),
  });
  const [choosing, setChoosing] = useState(false);
  const act = (does: SceneAction) =>
    match(does)
      .with("start", () => selection?.start())
      .with("hub", () => retry.mutate())
      .with("list", () => void refetch?.())
      .with("reconnect", () => reconnect?.())
      .with("choose", () => setChoosing(true))
      .with("xcode", () => void openExternal(deviceSetup.ios.url))
      .with("android", () => void openExternal(deviceSetup.android.url))
      .exhaustive();

  // One offer for a phone started here, until an app has been open on it.
  const [settled, setSettled] = useState("");
  const app = live ? client.foregroundApp : null;
  if (app && !homeScreen.test(app.id) && settled !== id) setSettled(id);
  const offers = live && selection?.requestedBoot && settled !== id && !agent.working && !use;
  const { inputError } = client;
  // Answered, for as long as this trouble lasts. The client can still tell of it after a reconnect.
  const [ignored, setIgnored] = useState<string | null>(null);
  if (ignored && !inputError) setIgnored(null);
  let card: Card | null = null;
  if (live && inputError && inputError !== ignored)
    card = {
      title: `Taps don’t reach the ${noun}`,
      text: "You can still watch it.",
      actions: [
        {
          label: "Reconnect",
          run() {
            setIgnored(inputError);
            reconnect?.();
          },
        },
        { label: "Not now", run: () => setIgnored(inputError) },
      ],
    };
  else if (offers && onSend)
    card = {
      title: "Run your app here?",
      text: `${agent.name} builds and opens it.`,
      actions: [
        {
          label: "Run it",
          run() {
            setSettled(id);
            onSend(`Run the app on the ${name}.`);
          },
        },
        { label: "Not now", run: () => setSettled(id) },
      ],
    };

  let say = note;
  if (scene.picture === "lost") say = { icon: "wait", words: ["Reconnecting…"] };
  if (pointing.on && !pointing.picked)
    say = pointing.things
      ? { icon: "point", words: ["Click what to change", "Click something"] }
      : { icon: "wait", words: ["Reading the screen…", "Reading…"] };

  // An iPhone counts in points. An Android phone counts in the pixels of its display.
  const space = shown?.platform === "ios" ? phone.glass : displayScreen(client.screen);
  const inGlass = ({ x, y }: { x: number; y: number }) => ({
    x: x / space!.width,
    y: y / space!.height,
  });
  const touch = space && use?.touch;
  const { glass } = at;
  const { picked } = pointing;
  const busy = !selection || selection.starting || making || shutDown.isPending;
  return (
    <section
      ref={pane}
      aria-label="Device panel"
      className="bg-background text-foreground flex h-full min-h-0 flex-col"
    >
      <TooltipProvider delayDuration={500} skipDelayDuration={300}>
        <DeviceBar
          workspaceId={workspaceId}
          width={stage.width}
          picker={
            <DevicePicker
              device={device}
              inventory={selection?.inventory}
              selected={selected}
              disabled={busy}
              refreshFailed={!!selection?.list.error}
              showVersion={stage.width >= 340}
              open={choosing}
              onOpenChange={(open) => {
                setChoosing(open);
                if (open) pointing.stop();
              }}
              onRefresh={() => void refetch?.()}
              onSelect={(key) => selection?.select(key)}
              onCopy={(source) => {
                setModel(source.name);
                selection?.createCopy(source);
              }}
            />
          }
          device={!busy && selected?.booted ? selected : undefined}
          live={live}
          client={client}
          pointing={pointing.on}
          onPoint={session ? pointing.toggle : undefined}
          onShoot={
            session
              ? () => shoot.isPending || shoot.mutate({ target: composerTarget(session) })
              : undefined
          }
          onSwitchApps={() =>
            void switchApps(client, shown?.platform === "ios" && !phone.homeButton)
          }
          onShutDown={shutDown.mutate}
          onMenu={pointing.stop}
        />
        <div ref={stageRef} className="relative min-h-0 flex-1 overflow-hidden">
          {stage.width > 0 && (
            <DeviceView
              id={id}
              name={name ?? "Device"}
              phone={phone}
              at={at}
              picture={shown && (scene.picture ?? "dark")}
              covered={pointing.on}
              flash={flash}
              words={
                scene.picture
                  ? null
                  : {
                      id: scene.words.id,
                      content: (
                        <DarkGlass
                          words={scene.words}
                          agent={agent}
                          small={glass.width < 215}
                          onAction={act}
                          onAsk={onSend}
                        />
                      ),
                    }
              }
              capsule={
                <Capsule
                  phone={phone}
                  k={at.k}
                  width={glass.width}
                  say={say}
                  card={card}
                  holder={use && { agent: user, recordingSince: use.recordingSince }}
                />
              }
              onLock={
                device?.platform === "android" ? () => client.pressButton("power") : undefined
              }
              onType={sayKeys}
              onLeave={() => setNote((was) => (was?.icon === "keys" ? null : was))}
            >
              {pointing.on && (
                <PointLayer
                  things={pointing.things}
                  points={phone.glass}
                  glass={glass}
                  picked={picked}
                  onPick={pointing.pick}
                  onStir={pointing.stir}
                />
              )}
              <AgentTouch
                touch={
                  touch
                    ? { id: touch.id, ...inGlass(touch), to: touch.to && inGlass(touch.to) }
                    : null
                }
              />
            </DeviceView>
          )}
          {picked && <PointPrompt target={picked} at={at} stage={stage} onSubmit={addPointed} />}
        </div>
      </TooltipProvider>
    </section>
  );
}
