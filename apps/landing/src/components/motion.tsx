/**
 * The page's motion. A scene is a stack of real captures with one clock: it starts once its images
 * are in, stops off screen, and never starts for a visitor who asked for less motion. The still
 * under it is complete on its own.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

const OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
export const MOVE = "cubic-bezier(0.77, 0, 0.175, 1)";

/** Whether the window matches; false until the page has started. */
export function useMedia(query: string) {
  return useSyncExternalStore(
    (changed) => {
      const media = matchMedia(query);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => matchMedia(query).matches,
    () => false
  );
}

/** True in a browser that wants motion and, if a query is given, matches it. */
export function useMoves(query?: string) {
  const wantsMotion = "(prefers-reduced-motion: no-preference)";
  return useMedia(query ? `${wantsMotion} and (${query})` : wantsMotion);
}

/** A moment of a scene: its second, then what is true from there on. */
type Moment = readonly [second: number, frame: Keyframe];
export type Track = readonly [selector: string, moments: readonly Moment[]];

/** Something that appears at one second, and stays. */
export const appears = (selector: string, second: number, over = 0.2): Track => [
  selector,
  [
    [second, { opacity: 0, easing: OUT }],
    [second + over, { opacity: 1 }],
  ],
];

const frames = (moments: readonly Moment[], length: number): Keyframe[] => {
  const first = moments[0];
  const last = moments[moments.length - 1];
  return [
    { ...first[1], easing: "linear", offset: 0 },
    ...moments.map(([second, frame]) => ({ ...frame, offset: second / length })),
    { ...last[1], offset: 1 },
  ];
};

/** Plays the tracks on the elements inside the returned ref while they are on screen. */
function useScene(tracks: readonly Track[], length: number, once: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    let running: Animation[] = [];
    let seen = false;
    let gone = false;
    const run = () => running.forEach((one) => (seen ? one.play() : one.pause()));
    const watch = new IntersectionObserver(
      ([entry]) => {
        const now = entry.isIntersecting;
        if (now === seen) return;
        seen = now;
        if (!once || running[0]?.playState !== "finished") run();
      },
      { threshold: 0.4 }
    );
    void Promise.all([...root.querySelectorAll("img")].map((image) => image.decode())).then(
      () => {
        if (gone) return;
        running = tracks.flatMap(([selector, moments]) =>
          [...root.querySelectorAll(selector)].map((element) => {
            const one = element.animate(frames(moments, length), {
              duration: length * 1000,
              iterations: once ? 1 : Infinity,
              fill: "both",
            });
            one.pause();
            return one;
          })
        );
        run();
      },
      () => undefined // An image that did not load leaves the still.
    );
    watch.observe(root);
    return () => {
      gone = true;
      watch.disconnect();
      running.forEach((one) => one.cancel());
    };
  }, [tracks, length, once]);
  return ref;
}

/** A scene over its still. */
export function Playing({
  tracks,
  length,
  once = false,
  children,
}: {
  tracks: readonly Track[];
  length: number;
  once?: boolean;
  children: ReactNode;
}) {
  const ref = useScene(tracks, length, once);
  return (
    <div ref={ref} aria-hidden className="scene absolute inset-0">
      {children}
    </div>
  );
}

/** Whether the image given the ref is in: a scene waits for its still, which is the first paint. */
export function useArrived() {
  const [arrived, set] = useState(false);
  const ref = useCallback((image: HTMLImageElement) => {
    const arrive = () => set(true);
    if (image.complete) arrive();
    image.addEventListener("load", arrive);
    return () => image.removeEventListener("load", arrive);
  }, []);
  return [arrived, ref] as const;
}

/** False until the page has settled, so what is out of sight never competes with the first paint. */
export function useSettled() {
  const [settled, set] = useState(false);
  useEffect(() => {
    const go = () => set(true);
    if (document.readyState === "complete") {
      const wait = setTimeout(go, 200);
      return () => clearTimeout(wait);
    }
    addEventListener("load", go, { once: true });
    return () => removeEventListener("load", go);
  }, []);
  return settled;
}
