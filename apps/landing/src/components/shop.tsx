import { Capture } from "./parts";
import { Playing, appears, useMoves, type Track } from "./motion";
import { Working } from "./working";
import window1 from "@/images/shop/window-1.webp";
import window2 from "@/images/shop/window-2.webp";
import window3 from "@/images/shop/window-3.webp";
import window4 from "@/images/shop/window-4.webp";
import app1 from "@/images/shop/app-1.webp";
import app2 from "@/images/shop/app-2.webp";
import app3 from "@/images/shop/app-3.webp";
import app4 from "@/images/shop/app-4.webp";
import clock from "@/images/shop/clock.webp";
import chat1 from "@/images/shop/chat-1.webp";
import chat2 from "@/images/shop/chat-2.webp";

/* Asked, built, tried: the still is the last moment, and the scene starts and ends on it. */
const TICKS = 33;
const BUILDING: Track[] = [
  [
    ".ticks",
    [
      [1, { transform: "translateY(0)", easing: `steps(${TICKS - 1})` }],
      [4.2, { transform: `translateY(${(1 / TICKS - 1) * 100}%)` }],
    ],
  ],
  [
    ".first",
    [
      [1, { opacity: 0 }],
      [1.3, { opacity: 1 }],
    ],
  ],
  appears(".built", 4.2, 0.25),
  appears(".saved", 6, 0.12),
  appears(".both", 7, 0.12),
];
const BUILDING_LENGTH = 11;

/** The chat's working line, running: placed in the capture's own pixels over the still one. */
function Clock({
  size: [W, H],
  scale,
  at: [x, y],
}: {
  size: [number, number];
  scale: number;
  at: [number, number];
}) {
  const box = (left: number, width: number) => ({
    left: `${((x + left * scale) / W) * 100}%`,
    top: `${(y / H) * 100}%`,
    width: `${((width * scale) / W) * 100}%`,
    height: `${((20 * scale) / H) * 100}%`,
  });
  return (
    <div className="first absolute inset-0" style={{ opacity: 0 }}>
      <span className="absolute bg-(--panel)" style={box(0, 82)} />
      <div className="absolute" style={box(0, 20)}>
        <Working mark="tool" size={20} />
      </div>
      <div className="absolute overflow-hidden" style={box(32, 50)}>
        <img loading="lazy" src={clock} alt="" className="ticks w-full" />
      </div>
    </div>
  );
}

/** Captures that take over from one another, each when its class appears. */
function Built({ shots }: { shots: readonly (readonly [moment: string, src: string])[] }) {
  return shots.map(([moment, src]) => (
    <img
      key={src}
      loading="lazy"
      src={src}
      alt=""
      className={`${moment} absolute inset-0 h-full w-full`}
      style={{ opacity: 0 }}
    />
  ));
}

/** A chat and the app it is building, together: one window, or on a phone one above the other. */
export function Shop() {
  const wide = useMoves("width >= 40rem");
  const narrow = useMoves("width < 40rem");
  return (
    <>
      <div className="relative mx-8 mt-6 hidden overflow-hidden rounded-t-2xl border border-b-0 border-(--line) sm:block">
        <Capture
          src={window4}
          alt="A chat that asked for a wishlist, and beside it the shop with the wishlist built: two pots are saved"
          size={[2090, 1580]}
          className="w-full"
        />
        {wide && (
          <Playing tracks={BUILDING} length={BUILDING_LENGTH}>
            <Built shots={[["first", window1]]} />
            <Clock size={[2090, 1580]} scale={2.5} at={[82, 835]} />
            <Built
              shots={[
                ["built", window2],
                ["saved", window3],
                ["both", window4],
              ]}
            />
          </Playing>
        )}
      </div>
      <div className="relative mx-3 my-3 sm:hidden">
        <Capture
          src={chat2}
          alt="A chat: “Let people save products to a wishlist.” The agent answers that the wishlist works."
          size={[1170, 666]}
          className="w-full"
        />
        <Capture
          src={app4}
          alt="The shop it built, running: four pots, two of them saved to the wishlist"
          size={[988, 1395]}
          className="mt-1 w-full rounded-2xl border border-(--line)"
        />
        {narrow && (
          <Playing tracks={BUILDING} length={BUILDING_LENGTH}>
            <img loading="lazy" src={chat1} alt="" className="first absolute top-0 left-0 w-full" />
            <div className="absolute inset-x-0 top-0 aspect-[1170/666]">
              <Clock size={[1170, 666]} scale={3} at={[60, 579]} />
            </div>
            <img loading="lazy" src={chat2} alt="" className="built absolute top-0 left-0 w-full" />
            <div className="absolute inset-x-0 bottom-0 aspect-[988/1395] overflow-hidden rounded-2xl border border-(--line)">
              <Built
                shots={[
                  ["first", app1],
                  ["built", app2],
                  ["saved", app3],
                  ["both", app4],
                ]}
              />
            </div>
          </Playing>
        )}
      </div>
    </>
  );
}
