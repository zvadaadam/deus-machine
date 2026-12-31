/** Point at something on the phone and say what should change. */
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { ArrowUp, MousePointer2 } from "lucide-react";
import { InputGroup, InputGroupButton } from "@/components/ui/input-group";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/shared/lib/utils";
import type { Place, Size } from "./phoneShape";
import { spotAt, step, thingAt, type Point, type Target } from "./pointing";

const room = 5;

export function PointLayer({
  things,
  points,
  glass,
  picked,
  waiting,
  onPick,
  onStir,
}: {
  /** Null while the screen is being read. */
  things: readonly Target[] | null;
  /** The glass in the phone’s points, and as it is on this screen. */
  points: Size;
  glass: Size;
  picked: Target | null;
  /** A click that waits for its name. */
  waiting: Point | null;
  onPick: (at: Point | Target) => void;
  onStir: () => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const [pointer, setPointer] = useState<Point | null>(null);
  const [stepped, setStepped] = useState<Target | null>(null);
  // Read before the layer covers the phone, which takes the keyboard from it.
  const [before] = useState(() => document.activeElement);
  useEffect(
    () => () => {
      if (document.activeElement === document.body && before instanceof HTMLElement)
        before.focus({ preventScroll: true });
    },
    [before]
  );
  const idle = !picked;
  useEffect(() => {
    if (idle) layer.current?.focus({ preventScroll: true });
  }, [idle]);
  // An arrow-key choice belongs to the reading it came from, never the app that replaces it.
  const over =
    stepped && things?.includes(stepped)
      ? stepped
      : pointer && things && thingAt(pointer, things, points);
  const shown =
    picked ??
    (waiting ? spotAt(waiting, points) : (over ?? (pointer && things && spotAt(pointer, points))));
  const box = shown && {
    left: shown.box.x * glass.width - room,
    top: shown.box.y * glass.height - room,
    width: shown.box.width * glass.width + room * 2,
    height: shown.box.height * glass.height + room * 2,
  };
  const at = ({ clientX, clientY, currentTarget }: PointerEvent): Point => {
    const { left, top, width, height } = currentTarget.getBoundingClientRect();
    return { x: (clientX - left) / width, y: (clientY - top) / height };
  };
  return (
    <div
      ref={layer}
      tabIndex={0}
      role="application"
      aria-label="Point at something. Arrow keys move, Return picks."
      className="focus-visible:inset-ring-ring absolute inset-0 cursor-crosshair touch-none outline-none focus-visible:inset-ring-2"
      onPointerMove={(e) => {
        setStepped(null);
        setPointer(at(e));
        onStir();
      }}
      onPointerLeave={(e) => e.pointerType === "mouse" && setPointer(null)}
      // The words typed for one thing stay when another is picked, and so does the focus.
      onMouseDown={(e) => e.preventDefault()}
      // It picks on release, so that the pointer can still move to the right thing.
      onPointerDown={(e) => {
        if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerUp={(e) => {
        const { x, y } = at(e);
        const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
        if (inside && e.currentTarget.hasPointerCapture(e.pointerId)) onPick({ x, y });
      }}
      onKeyDown={(e) => {
        if (!things || e.nativeEvent.isComposing) return;
        const by = /^Arrow(Down|Right)$/.test(e.key) ? 1 : /^Arrow(Up|Left)$/.test(e.key) ? -1 : 0;
        const target = over ?? pointer;
        if (by) setStepped(step(over ?? null, by, things));
        else if (e.key === "Enter" && target) onPick(target);
        else return;
        e.preventDefault();
      }}
    >
      {shown && box && (
        <>
          <span
            aria-hidden
            className="border-primary bg-primary/12 pointer-events-none absolute top-0 left-0 rounded-[10px] border-[1.5px]"
            style={{
              transform: `translate(${box.left}px, ${box.top}px)`,
              width: box.width,
              height: box.height,
            }}
          />
          {!picked && !waiting && (
            <span
              role="status"
              className="bg-primary text-primary-foreground pointer-events-none absolute left-0 flex h-5 max-w-[calc(100%-12px)] items-center gap-1 rounded-md px-1.5 text-xs font-medium whitespace-nowrap"
              style={{
                top: box.top > 60 ? box.top - 24 : box.top + box.height + 4,
                transform: `translateX(clamp(6px, ${box.left}px, calc(${glass.width}px - 100% - 6px)))`,
              }}
            >
              {shown.name !== "This spot" && <span className="opacity-70">{shown.role}</span>}
              <span className="truncate">{shown.name}</span>
            </span>
          )}
        </>
      )}
    </div>
  );
}

/** The Browser’s prompt, at the thing that was picked. */
export function PointPrompt({
  target,
  at: { body, glass },
  stage,
  onSubmit,
}: {
  target: Target | null;
  at: Place;
  stage: Size;
  onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  // Keep the words while another click waits for its name.
  const ready = !!target;
  useEffect(() => field.current?.focus({ preventScroll: true }), [ready]);
  if (!target) return null;
  const { name, box } = target;
  const top = body.top + glass.top + box.y * glass.height;
  const below = top + box.height * glass.height + 14;
  const above = below + 100 > stage.height - 8 && top > 120;
  // Under the thing and within the glass, or across the middle of a phone that is too narrow.
  const width = Math.min(Math.max(glass.width - 16, 300), 340, stage.width - 20);
  const play = Math.max(0, (glass.width - width) / 2 - 8);
  const aside = (box.x + box.width / 2 - 0.5) * glass.width;
  const middle = body.left + body.width / 2 + Math.min(Math.max(aside, -play), play);
  const submit = () => text.trim() && onSubmit(text.trim());
  return (
    <div
      role="dialog"
      aria-label="Say what to change"
      className={cn(
        "bg-bg-overlay/90 ring-border-subtle absolute animate-[dropdown-enter_var(--tempo-moderate)_var(--tempo-ease)] rounded-2xl shadow-lg ring-1 backdrop-blur-xl",
        above ? "[--dropdown-slide-y:4px]" : "[--dropdown-slide-y:-4px]"
      )}
      style={{
        left: middle - width / 2,
        width,
        ...(above
          ? { bottom: stage.height - top + 14 }
          : { top: Math.min(below, stage.height - 108) }),
      }}
    >
      <div className="flex px-3 pt-2">
        <span className="bg-primary/8 border-primary/20 text-foreground/80 flex min-w-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs">
          <MousePointer2 className="text-primary/70 size-3 shrink-0" />
          <span className="truncate">{name}</span>
        </span>
      </div>
      <InputGroup data-no-ring className="border-0 bg-transparent shadow-none">
        <Textarea
          ref={field}
          data-slot="input-group-control"
          aria-label="What to change"
          value={text}
          rows={1}
          placeholder="Describe what to change…"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            submit();
          }}
          className="max-h-28 min-h-10 flex-1 resize-none rounded-none border-0 bg-transparent py-2 shadow-none focus-visible:ring-0 pointer-coarse:text-[16px]"
        />
        <InputGroupButton
          variant="default"
          size="icon-sm"
          aria-label="Add to the chat"
          disabled={!text.trim()}
          onClick={submit}
          className="mr-2 mb-2 self-end rounded-full pointer-coarse:size-11"
        >
          <ArrowUp />
        </InputGroupButton>
      </InputGroup>
    </div>
  );
}
