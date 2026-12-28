/** Pointing at something on the phone: what is there, and what the person picked. */
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isInspectShortcut } from "@/features/browser/hooks/useBrowserInspection";
import { useDocumentVisible } from "@/shared/hooks/useDocumentVisible";
import type { Attachment } from "./deviceQueries";
import type { Size } from "./phoneShape";
import {
  androidThings,
  clicked,
  hungMs,
  iosThings,
  isOld,
  spotAt,
  thingAt,
  type Click,
  type Front,
  type IosNode,
  type Point,
  type Reading,
  type Target,
} from "./pointing";
import type { PhoneClient } from "./usePhoneClient";

/** The app moves on while the person looks for the right thing. */
const staleMs = 1500;

/**
 * An iPhone is read when pointing starts, when another app comes to the front, when the pointer
 * moves after a while and for a click on what had no name. One reading at a time.
 */
function useIosReading(url: string | null, app: PhoneClient["foregroundApp"]) {
  const issued = useRef(0);
  const client = useQueryClient();
  const visible = useDocumentVisible();
  const enabled = !!url && visible;
  const queryKey = useMemo(() => ["device-reading", url], [url]);
  useEffect(() => {
    if (url && !visible) void client.cancelQueries({ queryKey });
  }, [client, queryKey, url, visible]);
  // An app that was built again comes back under its own name.
  const id = app && `${app.id} ${app.pid}`;
  const [front, setFront] = useState<Front & { id: string | null; generation: number }>({
    id,
    name: app?.label,
    before: new Set(),
    since: 0,
    generation: 0,
  });
  const {
    data: last = null,
    isFetching,
    refetch,
  } = useQuery({
    queryKey,
    async queryFn({ signal }): Promise<Reading & { generation: number }> {
      const reading = {
        request: ++issued.current,
        askedAt: Date.now(),
        generation: front.generation,
      };
      try {
        const answer = await fetch(url!, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(hungMs)]),
        });
        const nodes: IosNode[] | null = answer.ok ? await answer.json() : null;
        return {
          things: nodes ? iosThings(nodes) : [],
          ...reading,
          app: nodes?.[0].AXLabel?.trim(),
        };
      } catch (error) {
        if (signal.aborted) throw error;
        return { things: [], ...reading };
      }
    },
    enabled,
    // Only the person or a change of app asks again. The helper is local even when offline.
    networkMode: "always",
    staleTime: Infinity,
    gcTime: 0,
  });
  let generation = front.generation;
  if (front.id !== id) {
    generation++;
    // Several apps can pass through the foreground before even the first reply.
    const before = new Set(front.before);
    if (front.name) before.add(front.name);
    if (last?.app) before.add(last.app);
    setFront(() => ({
      id,
      name: app?.label,
      before,
      since: Date.now(),
      generation,
    }));
  } else if (app?.label && app.label !== front.name) setFront({ ...front, name: app.label });
  // One request per change, including a change during an earlier read.
  // A stale label alone never asks again while the pointer rests.
  const behind = !!last && last.generation !== front.generation;
  const reading = last && !behind && !isOld(last, front) ? last : null;
  const ask = enabled && !isFetching ? refetch : undefined;
  useEffect(() => {
    if (behind) void ask?.({ cancelRefetch: false });
  }, [behind, ask, last]);
  return {
    reading,
    generation,
    last,
    ask,
    pending: isFetching,
    // If even a post-click reply is stale, use the spot. A resting pointer
    // cannot ask again, and the previous app cannot supply its name.
    clickedReading: behind ? null : (reading ?? (last && { ...last, things: [] })),
    request: () => issued.current,
    stir() {
      if (!reading || Date.now() - reading.askedAt > staleMs) void ask?.({ cancelRefetch: false });
    },
  };
}

/** An Android phone is read once, and again when the pointer moves after a while. */
function useAndroidReading(
  {
    accessibility: read,
    accessibilityPending: pending,
    accessibilityError: failed,
    refreshAccessibility: refresh,
  }: PhoneClient,
  since: number | null
) {
  useEffect(() => {
    if (since) refresh();
  }, [since, refresh]);
  const rested = useRef(0);
  useEffect(() => {
    if (!pending) rested.current = Date.now();
  }, [pending]);
  const reading = useMemo<Reading | null>(() => {
    if (!since) return null;
    // It is not asked again for a click, so it has the last word on one.
    const request = Infinity;
    if (read && read.capturedAt >= since)
      return { things: androidThings(read.nodes), request, askedAt: read.capturedAt };
    return failed ? { things: [], request, askedAt: since } : null;
  }, [since, read, failed]);
  return {
    reading,
    pending,
    stir() {
      if (since && !pending && Date.now() - rested.current > staleMs) refresh();
    },
  };
}

export function usePointing({
  client,
  viewing,
  glass,
  lit,
  allowed,
  pane,
}: {
  client: PhoneClient;
  viewing: Attachment | null | undefined;
  glass: Size;
  /** There is a picture, if only the last one. */
  lit: boolean;
  /** The picture is live, and there is a chat to put things in. */
  allowed: boolean;
  pane: RefObject<HTMLElement>;
}) {
  /** When it was turned on. */
  const [since, setSince] = useState<number | null>(null);
  const on = !!since;
  const [capture, setCapture] = useState<{
    target: Click | Target;
    generation: number;
    app?: string;
    glass: Size;
    picture: Promise<Blob | null>;
  } | null>(null);
  const pick = capture?.target ?? null;
  const stop = () => {
    setSince(null);
    setCapture(null);
  };
  const toggle = () => (on ? stop() : setSince(Date.now()));
  if (on && !lit) stop();

  const ios = viewing?.device.platform === "ios";
  const iphone = useIosReading(
    on && ios ? `${viewing.baseUrl}/helper/${encodeURIComponent(viewing.device.id)}/ax` : null,
    client.foregroundApp
  );
  const android = useAndroidReading(client, ios ? null : since);
  const reading = ios ? iphone.reading : android.reading;
  let picked: Target | null = null;
  if (capture) {
    const { target, glass } = capture;
    if ("box" in target) picked = target;
    else if (capture.generation !== iphone.generation) picked = spotAt(target.at, glass);
    else picked = clicked(target, ios ? iphone.clickedReading : reading, glass);
  }
  // From here on the app may move on, and what was picked stays.
  if (capture && picked && picked !== pick) setCapture({ ...capture, target: picked });
  const waiting = pick && !picked && "at" in pick ? pick : null;
  const { ask, last } = iphone;
  useEffect(() => {
    // The in-flight read might have finished in the very batch that handled
    // the click. Its request number, even on a fast reply, decides who was first.
    if (waiting && (!last || last.request <= waiting.after)) void ask?.({ cancelRefetch: false });
  }, [waiting, last, ask]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const here = e.target === document.body || pane.current?.contains(e.target as Node);
      if (allowed && isInspectShortcut(e)) toggle();
      else if (!on || !here || e.key !== "Escape" || e.shiftKey || e.isComposing) return;
      else if (pick) setCapture(null);
      else stop();
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  return {
    on,
    /** Null while it is not known what is on the screen. */
    things: reading?.things ?? null,
    picked,
    capture,
    /** A click that waits for its name. */
    waiting: waiting?.at ?? null,
    reading: ios ? iphone.pending : android.pending,
    pick(to: Point | Target) {
      const target =
        "box" in to
          ? to
          : ((reading && thingAt(to, reading.things, glass)) ?? {
              at: to,
              after: iphone.request(),
            });
      const app = client.foregroundApp;
      // Even if we still need the name, the frame is the one clicked now.
      const picture = client.screenshot({ format: "png" }).then(
        (shot) => shot?.blob ?? null,
        () => null
      );
      setCapture({
        target,
        generation: iphone.generation,
        app: app?.label ?? app?.id,
        glass,
        picture,
      });
    },
    toggle,
    stop,
    stir: ios ? iphone.stir : android.stir,
  };
}
