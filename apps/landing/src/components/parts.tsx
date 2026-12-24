import { Playing, appears, useMoves, type Track } from "./motion";
import empty from "@/images/ending/composer-empty.webp";
import typed from "@/images/ending/composer-typed.webp";

const SOURCE = "https://github.com/zvadaadam/deus-machine";
const DOWNLOAD = `${SOURCE}/releases`;
const EMAIL = "hello@deusmachine.ai";

/** The logo: DEUS, then MACHINE in its capsule. */
function Wordmark() {
  return (
    <span className="flex items-center gap-[0.35em] text-[17px] leading-none font-semibold tracking-[-0.01em]">
      DEUS
      <span className="inline-flex items-center rounded-full border-[1.5px] border-current px-[0.6em] py-[0.2em] font-mono text-[0.72em] leading-none font-medium tracking-[0.02em] uppercase">
        Machine
      </span>
    </span>
  );
}

export function DownloadButton() {
  return (
    <a
      href={DOWNLOAD}
      className="press inline-flex h-11 shrink-0 items-center justify-center rounded-lg bg-white px-5 text-[15px] font-medium whitespace-nowrap text-(--ink) hover:bg-white/90"
    >
      Download for Mac and Linux
    </a>
  );
}

export function Header({ className }: { className: string }) {
  return (
    <header className={`flex h-[72px] items-center justify-between ${className}`}>
      <a href="/" aria-label="Deus Machine" className="text-white">
        <Wordmark />
      </a>
      <a
        href="/login"
        className="press inline-flex h-9 items-center rounded-lg bg-(--control) px-4 text-[14px] font-medium hover:bg-(--control-hover)"
      >
        Open App
      </a>
    </header>
  );
}

const LINKS = [
  ["GitHub", SOURCE],
  ["Releases", DOWNLOAD],
  [EMAIL, `mailto:${EMAIL}`],
];

export function Footer() {
  return (
    <footer className="flex flex-col gap-6 border-t border-(--line) pt-8 pb-10 sm:flex-row sm:items-center sm:justify-between">
      <span className="text-white">
        <Wordmark />
      </span>
      <nav aria-label="Footer" className="-mx-2 grid grid-cols-2 sm:flex sm:gap-3">
        {LINKS.map(([label, href]) => (
          <a
            key={label}
            href={href}
            className="type-label flex min-h-11 items-center px-2 text-(--secondary-text) hover:text-white"
          >
            {label}
          </a>
        ))}
      </nav>
    </footer>
  );
}

/** A headline in two tones, the second quieter. */
export function Tones({ lines: [first, second] }: { lines: readonly [string, string] }) {
  return (
    <>
      {first} <br />
      <span className="text-(--quiet)">{second}</span>
    </>
  );
}

/** Names in a row, one chosen. The stylesheet reads the radios, so it works before React starts. */
export function Tabs({
  legend,
  labels,
  chosen,
  className = "",
}: {
  legend: string;
  labels: readonly string[];
  chosen: string;
  className?: string;
}) {
  return (
    <fieldset className={`tabs flex w-fit rounded-full border border-(--line) p-1 ${className}`}>
      <legend className="sr-only">{legend}</legend>
      {labels.map((label) => (
        <label key={label} className="type-label font-medium text-(--secondary-text)">
          <input type="radio" name="tab" value={label} defaultChecked={label === chosen} />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

/** A real capture of the app. */
export function Capture({
  src,
  alt,
  size: [width, height],
  className = "",
  loading = "lazy",
}: {
  src: string;
  alt: string;
  size: readonly [number, number];
  className?: string;
  loading?: "lazy" | "eager";
}) {
  return (
    <img
      src={src}
      alt={alt}
      width={width}
      height={height}
      loading={loading}
      className={className}
    />
  );
}

/* "Ship it." a letter at a time: how far each one reaches across the capture. */
const LETTERS = [3, 7.3, 9.7, 10.8, 13.3, 13.8, 15.3, 16.9, 18.4];
const START = 0.8;
const SENT = START + LETTERS.length * 0.1;
const TYPING: Track[] = [
  appears(".hush", START, 0.01),
  [
    ".typed",
    LETTERS.map((edge, i) => [
      START + i * 0.1,
      { clipPath: `inset(0 ${100 - edge}% 55% 0)`, easing: "steps(1)" },
    ]),
  ],
  appears(".send", SENT),
];

/**
 * The channel's composer, with the visitor's last word in it. The build inlines these two captures,
 * and WebKit does not decode an inlined image that is lazy, so the scene's are not.
 */
export function LastWord({ className }: { className: string }) {
  const moves = useMoves();
  const layer = "absolute inset-0 h-full w-full";
  return (
    <div className={`last-word relative overflow-hidden ${className}`}>
      <Capture
        src={typed}
        alt="A message to the coordinator: “Ship it.”"
        size={[1099, 270]}
        className="w-full"
      />
      {moves && (
        <Playing tracks={TYPING} length={SENT + 0.3} once>
          <img src={empty} alt="" className={layer} />
          <span className="hush absolute top-[12%] left-[4%] h-[36%] w-3/5 bg-(--composer)" />
          <img src={typed} alt="" className={`typed ${layer}`} />
          <img
            src={typed}
            alt=""
            className={`send ${layer}`}
            style={{ clipPath: "inset(45% 0 0 80%)" }}
          />
        </Playing>
      )}
    </div>
  );
}
