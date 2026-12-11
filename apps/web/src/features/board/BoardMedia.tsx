import { useRef } from "react";
import { Expand } from "lucide-react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FileMedia } from "@/features/file-browser/ui/FileMedia";
import { cn } from "@/shared/lib/utils";
import type { BoardPreview } from "./postFiles";
import { BoardLightbox } from "./BoardLightbox";

export function BoardMedia({
  media,
  activeIndex,
  select,
}: {
  media: BoardPreview[];
  activeIndex: number | null;
  select: (index: number | null) => void;
}) {
  const feed = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  if (!media.length) return null;
  const single = media.length === 1;
  const active = activeIndex === null ? null : media[activeIndex];
  return (
    <>
      <div
        ref={feed}
        className={cn(
          "mt-2 grid max-w-xl items-start gap-2",
          single
            ? "max-w-md grid-cols-1"
            : "grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))]"
        )}
      >
        {media.map((item, index) => {
          const preview = (
            <FileMedia
              {...item}
              className={cn(
                "mx-auto max-h-72 max-w-full object-contain",
                !single && "aspect-video w-full"
              )}
            />
          );
          const name = "Enlarge " + item.name;
          return item.kind === "video" ? (
            <div
              key={item.file.join("/")}
              data-no-thread-open
              className="bg-media-backdrop relative overflow-hidden rounded-lg"
              title={item.name}
            >
              {preview}
              <button
                type="button"
                aria-label={name}
                title={name}
                className="bg-media-backdrop/65 text-media-foreground hover:bg-media-backdrop absolute top-2 right-2 grid size-8 place-items-center rounded-md"
                onClick={() => select(index)}
              >
                <Expand size={15} />
              </button>
            </div>
          ) : (
            <button
              key={item.file.join("/")}
              type="button"
              aria-label={name}
              title={item.name}
              onClick={() => select(index)}
              className={cn(
                "control-interaction bg-bg-muted/40 border-border-default block max-w-full cursor-zoom-in overflow-hidden rounded-lg border",
                !single && "w-full"
              )}
            >
              {preview}
            </button>
          );
        })}
      </div>
      <Dialog
        open={!!active}
        onOpenChange={(open) => {
          if (!open) select(null);
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          showCloseButton={false}
          overlayClassName="bg-media-backdrop/85 backdrop-blur-sm"
          className="text-media-foreground pointer-events-none flex h-dvh w-screen max-w-none flex-col gap-0 rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"
          onOpenAutoFocus={() => {
            feed.current?.querySelectorAll("video").forEach((video) => video.pause());
            trigger.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            trigger.current?.focus({ preventScroll: true });
          }}
          onKeyDown={(e) => {
            if (activeIndex === null || media.length < 2) return;
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              select(
                (activeIndex + (e.key === "ArrowLeft" ? -1 : 1) + media.length) % media.length
              );
            }
          }}
        >
          {active && activeIndex !== null && (
            <BoardLightbox
              close={() => select(null)}
              item={active}
              items={media}
              index={activeIndex}
              select={select}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
