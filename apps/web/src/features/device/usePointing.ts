/** Pointing at something on the phone: what is there, and what the person picked. */
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { isInspectShortcut } from "@/features/browser/hooks/useBrowserInspection";
import type { Attachment } from "./deviceQueries";
import type { Size } from "./phoneShape";
import { androidThings, iosThings, targetAt, type Point, type Target } from "./pointing";
import type { PhoneClient } from "./usePhoneClient";

/** What is on the screen, by name. Until it is sure, it can be from the last time somebody pointed. */
interface Reading {
  things: readonly Target[];
  sure: boolean;
}
const unreadable: Reading = { things: [], sure: true };

/** What has changed on an iPhone since its last reading comes within this time. */
const sureMs = 2000;
/** An Android app moves on while the person looks for the right thing. */
const staleMs = 1500;

/** An iPhone is followed: its last reading comes at once, then every change. */
function useIosReading(url: string | null) {
  const [reading, setReading] = useState<Reading | null>(null);
  useEffect(() => {
    if (!url) return;
    let sure = false;
    const timer = setTimeout(() => {
      sure = true;
      setReading((was) => was && { ...was, sure });
    }, sureMs);
    const source = new EventSource(url);
    source.onmessage = ({ data }) => {
      const things = iosThings(JSON.parse(data));
      setReading((was) => ({ things, sure: sure || !!was }));
    };
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setReading(unreadable);
    };
    return () => {
      clearTimeout(timer);
      source.close();
      setReading(null);
    };
  }, [url]);
  return reading;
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
    if (read && read.capturedAt >= since) return { things: androidThings(read.nodes), sure: true };
    return failed ? unreadable : null;
  }, [since, read, failed]);
  return {
    reading,
    /** The pointer moved, so what it is over had better be right. */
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
  // A click does not wait for the reading. What it hit is looked up when that is sure.
  const [pick, setPick] = useState<Point | Target | null>(null);
  const stop = () => {
    setSince(null);
    setPick(null);
  };
  const toggle = () => (on ? stop() : setSince(Date.now()));
  if (on && !lit) stop();

  const ios = viewing?.device.platform === "ios";
  const followed = useIosReading(
    on && ios ? `${viewing.baseUrl}/ax?device=${encodeURIComponent(viewing.device.id)}` : null
  );
  const android = useAndroidReading(client, ios ? null : since);
  const reading = ios ? followed : android.reading;
  const picked = useMemo(
    () => pick && ("box" in pick ? pick : targetAt(pick, reading?.things ?? [], glass)),
    [pick, reading, glass]
  );
  // From here on the app may move on, and what was picked stays.
  if (picked && picked !== pick && reading?.sure) setPick(picked);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const here = e.target === document.body || pane.current?.contains(e.target as Node);
      if (allowed && isInspectShortcut(e)) toggle();
      else if (!on || !here || e.key !== "Escape" || e.shiftKey || e.isComposing) return;
      else if (pick) setPick(null);
      else stop();
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  return {
    on,
    /** Null until the first reading. */
    things: reading?.things ?? null,
    picked,
    pick: setPick,
    toggle,
    stop,
    stir: android.stir,
  };
}
