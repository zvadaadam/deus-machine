import { useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  Minus,
  Plus,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { DialogClose, DialogTitle } from "@/components/ui/dialog";
import { useFileUrl } from "@/features/file-browser/api/useFileUrl";
import { FileMedia, FileMediaElement } from "@/features/file-browser/ui/FileMedia";
import { chatPlaceNow, openFromChat } from "@/features/session/lib/openFromChat";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";
import { openFile, localFolder } from "@/features/workspace/lib/reach";
import { cn } from "@/shared/lib/utils";
import { useBoardWorkspace } from "./workspaces";
import type { BoardPreview } from "./postFiles";

const control =
  "pointer-events-auto inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-media-foreground/85 hover:bg-media-foreground/15 hover:text-media-foreground focus-visible:outline-media-foreground disabled:opacity-30 pointer-coarse:size-11";

export function BoardLightbox({
  item,
  items,
  index,
  select,
  close,
}: {
  item: BoardPreview;
  items: BoardPreview[];
  index: number;
  select(index: number): void;
  close(): void;
}) {
  const media = useFileUrl(...item.file);
  const workspace = useBoardWorkspace(item.file[2] ?? null);
  const stage = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const [lastItem, setLastItem] = useState(item.file[1]);
  const [naturalWidth, setNaturalWidth] = useState(0);
  if (lastItem !== item.file[1]) {
    setLastItem(item.file[1]);
    setZoom(null);
  }
  const multi = items.length > 1;
  const step = (offset: number) => select((index + offset + items.length) % items.length);
  const toggleZoom = () => {
    const img = stage.current?.querySelector("img");
    if (!img?.naturalWidth) return;
    setNaturalWidth(img.naturalWidth);
    setZoom(zoom === null ? 1 : null);
  };
  const changeZoom = (direction: number) => {
    const img = stage.current?.querySelector("img");
    if (!img?.naturalWidth) return;
    setNaturalWidth(img.naturalWidth);
    const current = zoom ?? img.width / img.naturalWidth;
    setZoom(Math.min(8, Math.max(0.05, direction > 0 ? current * 1.5 : current / 1.5)));
  };
  async function download() {
    try {
      const url = (await media.refetch()).data;
      if (!url) throw new Error();
      const response = await fetch(url);
      if (!response.ok) throw new Error();
      const blobUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = item.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    } catch {
      toast.error("Could not download " + item.name);
    }
  }
  const button = (label: string, icon: ReactNode, action: () => void) => (
    <button type="button" title={label} aria-label={label} className={control} onClick={action}>
      {icon}
    </button>
  );
  return (
    <>
      <div className="bg-media-backdrop/35 pointer-events-auto grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 px-3 pt-[env(safe-area-inset-top)] md:grid-cols-[1fr_auto_1fr] md:px-5">
        <DialogTitle title={item.name} className="truncate py-4 text-sm font-medium">
          {item.name}
        </DialogTitle>
        <div className="col-span-2 row-start-2 flex items-center justify-center gap-1 pb-1 text-xs tabular-nums md:col-span-1 md:col-start-2 md:row-start-1 md:pb-0">
          {multi && (
            <span className="text-media-foreground/65 px-3">
              {index + 1} / {items.length}
            </span>
          )}
          {item.kind === "image" && (
            <>
              {multi && <span className="bg-media-foreground/20 h-4 w-px" />}
              {button("Zoom out", <Minus size={16} />, () => changeZoom(-1))}
              <button
                type="button"
                aria-label={zoom === null ? "View at 100%" : "Fit image"}
                title={zoom === null ? "View at 100%" : "Fit image"}
                className={cn(control, "w-14 pointer-coarse:w-14")}
                onClick={toggleZoom}
              >
                {zoom === null ? "Fit" : Math.round(zoom * 100) + "%"}
              </button>
              {button("Zoom in", <Plus size={16} />, () => changeZoom(1))}
            </>
          )}
        </div>
        <div className="col-start-2 row-start-1 flex justify-end gap-1 md:col-start-3">
          <button
            type="button"
            aria-label="Download"
            title="Download"
            disabled={!media.url || media.failed}
            className={cn(control, "gap-2 text-xs md:w-auto md:px-3")}
            onClick={() => void download()}
          >
            <Download size={16} />
            <span className="hidden md:inline">Download</span>
          </button>
          {workspace &&
            media.url &&
            !media.failed &&
            item.file[0] === "preview" &&
            button("Open in workspace", <ArrowUpRight size={17} />, () => {
              showWorkspace(workspace.id);
              void openFromChat(
                workspace.id,
                openFile(
                  item.file[1],
                  chatPlaceNow(workspace.id, {
                    cloud: workspace.kind === "cloud",
                    folder: localFolder(workspace),
                  }),
                  "files"
                )
              );
            })}
          <DialogClose className={control} title="Close" aria-label="Close">
            <X size={18} />
          </DialogClose>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={stage}
          className="pointer-events-auto absolute inset-0 flex overflow-auto p-3 md:px-16 md:py-6"
          onDoubleClick={(event) => {
            if (event.target instanceof HTMLImageElement) toggleZoom();
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            className={cn(
              "pointer-events-none m-auto flex h-full w-full shrink-0 items-center justify-center",
              zoom !== null && "h-auto w-auto"
            )}
            style={zoom !== null ? { width: naturalWidth * zoom } : undefined}
          >
            <FileMediaElement
              key={item.file.join("/")}
              media={media}
              name={item.name}
              kind={item.kind}
              className={cn(
                "pointer-events-auto block max-h-full max-w-full object-contain",
                item.kind === "image" &&
                  (zoom === null ? "cursor-zoom-in" : "w-full max-w-none cursor-zoom-out")
              )}
            />
          </div>
        </div>
        {multi &&
          [-1, 1].map((offset) => (
            <button
              type="button"
              key={offset}
              aria-label={offset < 0 ? "Previous media" : "Next media"}
              className={cn(
                control,
                "border-media-foreground/15 bg-media-backdrop/55 absolute top-1/2 -translate-y-1/2 rounded-full border",
                offset < 0 ? "left-2 md:left-4" : "right-2 md:right-4"
              )}
              onClick={() => step(offset)}
            >
              {offset < 0 ? <ChevronLeft size={20} /> : <ChevronRight size={20} />}
            </button>
          ))}
      </div>
      {multi && (
        <div
          aria-label="Media thumbnails"
          role="group"
          className="pointer-events-auto mx-auto flex max-w-full shrink-0 gap-2 overflow-x-auto px-3 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]"
        >
          {items.map((entry, i) => (
            <button
              key={entry.file.join("/")}
              type="button"
              aria-label={`Show ${entry.name}`}
              title={entry.name}
              aria-pressed={i === index}
              onClick={() => select(i)}
              className={cn(
                "bg-media-backdrop/35 grid h-11 w-14 shrink-0 place-items-center overflow-hidden rounded-md border-2",
                i === index
                  ? "border-media-foreground/90"
                  : "border-transparent opacity-55 hover:opacity-100"
              )}
            >
              {entry.kind === "video" ? (
                <Film size={18} />
              ) : (
                <span aria-hidden className="contents">
                  <FileMedia {...entry} className="size-full object-cover" />
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
