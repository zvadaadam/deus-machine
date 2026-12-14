/**
 * Recording Tool Renderers
 *
 * - recording_start → minimal status row
 * - recording_stop and recording_status → render progress or a playable video
 */

import { useState, useRef, useCallback, type KeyboardEvent, type MouseEvent } from "react";
import { Video, Play, Pause, X, Film } from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { BaseToolRenderer } from "../components";
import { TOOL_ICON_CLS, TOOL_ICON_MUTED_CLS } from "../toolColors";
import { cn } from "@/shared/lib/utils";
import { useFileUrl } from "@/features/file-browser/api/useFileUrl";
import type { ToolRendererProps } from "../../chat-types";
import {
  eventLabel,
  formatDuration,
  formatTime,
  parseRecordingResult,
  parseRecordingStopResult,
  seekTimeForKey,
  type MappedChapter,
  type MappedEvent,
} from "@/features/session/lib/recordingHelpers";

// ---------------------------------------------------------------------------
// recording_start
// ---------------------------------------------------------------------------

export function RecordingStartToolRenderer({ toolUse, toolResult, isLoading }: ToolRendererProps) {
  const result = parseRecordingResult(toolResult);
  const sessionId = typeof result?.sessionId === "string" ? result.sessionId : undefined;

  return (
    <BaseToolRenderer
      toolName="Start Recording"
      icon={<Video className={cn(TOOL_ICON_CLS, TOOL_ICON_MUTED_CLS)} />}
      toolUse={toolUse}
      toolResult={toolResult}
      isLoading={isLoading}
      renderSummary={() =>
        sessionId ? (
          <code className="text-muted-foreground font-mono text-xs">{sessionId}</code>
        ) : null
      }
    />
  );
}

// ---------------------------------------------------------------------------
// recording_stop
// ---------------------------------------------------------------------------

export function RecordingStopToolRenderer({ toolUse, toolResult, isLoading }: ToolRendererProps) {
  const { outputPath, thumbnailPath, duration, chapters, events, eventCount, summary } =
    parseRecordingStopResult(toolResult);

  if (!outputPath || isLoading || toolResult?.is_error) {
    return (
      <BaseToolRenderer
        toolName="Screen Recording"
        icon={<Video className={cn(TOOL_ICON_CLS, TOOL_ICON_MUTED_CLS)} />}
        toolUse={toolUse}
        toolResult={toolResult}
        isLoading={isLoading}
        renderSummary={() =>
          !isLoading &&
          !toolResult?.is_error && (
            <span className="text-muted-foreground text-xs italic">
              {summary ?? "No video available"}
            </span>
          )
        }
      />
    );
  }

  // Video available — use BaseToolRenderer as structural host but make the card prominent.
  // BaseToolRenderer is required because the parent ToolUseBlock uses CSS containment
  // that collapses content rendered outside it.
  return (
    <BaseToolRenderer
      toolName="Screen Recording"
      icon={<Film className={cn(TOOL_ICON_CLS, TOOL_ICON_MUTED_CLS)} />}
      toolUse={toolUse}
      toolResult={toolResult}
      defaultExpanded
      renderSummary={() =>
        duration != null ? (
          <span className="text-muted-foreground text-sm">{formatDuration(duration)}</span>
        ) : null
      }
    >
      <Dialog>
        <RecordingCard thumbnailPath={thumbnailPath} duration={duration} eventCount={eventCount} />
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          overlayClassName="bg-media-backdrop/80 backdrop-blur-sm"
          className="border-border/40 flex max-h-[85vh] w-[90vw] flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl sm:max-w-5xl"
        >
          <DialogTitle className="sr-only">Recording player</DialogTitle>
          <RecordingPlayer
            outputPath={outputPath}
            thumbnailPath={thumbnailPath}
            duration={duration}
            chapters={chapters}
            events={events}
            eventCount={eventCount}
          />
        </DialogContent>
      </Dialog>
    </BaseToolRenderer>
  );
}

// ---------------------------------------------------------------------------
// RecordingCard — prominent inline card in chat flow
// ---------------------------------------------------------------------------

function RecordingCard({
  thumbnailPath,
  duration,
  eventCount,
}: {
  thumbnailPath?: string;
  duration?: number;
  eventCount: number;
}) {
  const thumbnail = useFileUrl("recording", thumbnailPath);

  return (
    <DialogTrigger
      type="button"
      className={cn(
        "border-border/40 group relative w-full overflow-hidden rounded-xl border text-left",
        "bg-background",
        "cursor-pointer transition-[border-color,box-shadow]",
        "hover:border-border/60 hover:shadow-lg"
      )}
      aria-label="Open recording player"
    >
      {/* Thumbnail container — 16:9 */}
      <div className="relative" style={{ width: "100%", paddingBottom: "56.25%" }}>
        {/* Thumbnail image */}
        {thumbnail.url && !thumbnail.failed ? (
          <img
            key={thumbnailPath}
            src={thumbnail.url}
            onError={(e) => void thumbnail.onError(e.currentTarget)}
            onLoad={(e) => thumbnail.onProgress(e.currentTarget)}
            alt="Recording thumbnail"
            className="absolute inset-0 h-full w-full object-cover transition-transform motion-safe:group-hover:scale-[1.02]"
          />
        ) : (
          <div className="bg-muted absolute inset-0" />
        )}

        {/* Center play button */}
        <div className="absolute inset-0 flex items-center justify-center">
          <div
            className={cn(
              "flex h-14 w-14 items-center justify-center rounded-full",
              "bg-media-backdrop/65 text-media-foreground shadow-lg backdrop-blur-md",
              "transition-[scale,background-color]",
              "group-hover:bg-media-backdrop/80 motion-safe:group-hover:scale-110"
            )}
          >
            <Play className="ml-1 h-6 w-6 fill-current" aria-hidden="true" />
          </div>
        </div>

        {/* Bottom gradient bar */}
        <div className="from-background/90 via-background/50 absolute right-0 bottom-0 left-0 flex items-end justify-between bg-gradient-to-t to-transparent px-4 pt-10 pb-3">
          {/* Left: label + event count */}
          <div className="flex items-center gap-2">
            <Film className="text-muted-foreground h-3.5 w-3.5" />
            <span className="text-foreground text-[13px] font-medium">Screen Recording</span>
            {eventCount > 0 && (
              <>
                <span className="text-muted-foreground/50">·</span>
                <span className="text-muted-foreground text-[13px]">{eventCount} events</span>
              </>
            )}
          </div>

          {/* Right: duration badge */}
          {duration != null && (
            <span className="bg-muted/80 text-foreground rounded-md px-2 py-0.5 text-[13px] font-medium tabular-nums backdrop-blur-sm">
              {formatDuration(duration)}
            </span>
          )}
        </div>
      </div>
    </DialogTrigger>
  );
}

// ---------------------------------------------------------------------------
// Recording player and timeline
// ---------------------------------------------------------------------------

function RecordingPlayer({
  outputPath,
  thumbnailPath,
  duration,
  chapters,
  events,
  eventCount,
}: {
  outputPath: string;
  thumbnailPath?: string;
  duration?: number;
  chapters: MappedChapter[];
  events: MappedEvent[];
  eventCount: number;
}) {
  const video = useFileUrl("recording", outputPath);
  const thumbnail = useFileUrl("recording", thumbnailPath);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const seeking = useRef(false);
  const [{ currentTime, seek }, setPlayhead] = useState({ currentTime: 0, seek: false });

  const totalDuration = duration ?? 0;
  const hasChapters = chapters.length > 0;
  const meaningfulEvents = events.filter((e) => e.type !== "idle" && e.type !== "screenshot");

  const seekTo = useCallback(
    (time: number) => {
      if (!videoRef.current) return;
      const clamped =
        totalDuration > 0 ? Math.max(0, Math.min(totalDuration, time)) : Math.max(0, time);
      seeking.current = true;
      videoRef.current.currentTime = clamped;
      if (!playing) videoRef.current.play().catch(() => {});
    },
    [playing, totalDuration]
  );

  const handlePlayPause = useCallback(() => {
    if (!videoRef.current) return;
    if (playing) videoRef.current.pause();
    else videoRef.current.play().catch(() => {});
  }, [playing]);

  return (
    <>
      <DialogClose
        className="control-interaction bg-media-backdrop/65 text-media-foreground hover:bg-media-backdrop/80 absolute top-3 right-3 z-10 flex h-8 w-8 items-center justify-center rounded-full backdrop-blur-sm"
        aria-label="Close player"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </DialogClose>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-visible">
        {/* Video panel */}
        <div className="flex min-w-0 shrink-0 flex-col md:flex-1">
          <div className="bg-media-backdrop relative w-full" style={{ aspectRatio: "16 / 9" }}>
            {video.url && !video.failed && (
              <video
                key={outputPath}
                ref={videoRef}
                src={video.url}
                onError={(e) => void video.onError(e.currentTarget)}
                onLoadedMetadata={(e) => video.onLoadedMetadata(e.currentTarget)}
                poster={thumbnail.failed ? undefined : thumbnail.url}
                className="absolute inset-0 h-full w-full object-contain"
                onEnded={() => setPlaying(false)}
                onPause={() => setPlaying(false)}
                onPlay={(e) => {
                  video.onProgress(e.currentTarget);
                  setPlaying(true);
                }}
                onTimeUpdate={(e) => {
                  video.onProgress(e.currentTarget);
                  setPlayhead({ currentTime: e.currentTarget.currentTime, seek: seeking.current });
                  seeking.current = false;
                }}
                preload="auto"
              />
            )}

            {video.failed ? (
              <p
                className="text-media-foreground absolute inset-0 grid place-items-center px-4 text-center text-sm"
                role="alert"
              >
                This recording can&#39;t be played right now.
              </p>
            ) : (
              <button
                type="button"
                onClick={handlePlayPause}
                aria-label={playing ? "Pause recording" : "Play recording"}
                aria-pressed={playing}
                className={cn(
                  "focus-visible:ring-ring absolute inset-0 flex cursor-pointer items-center justify-center transition-opacity focus-visible:opacity-100 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset",
                  playing ? "opacity-0 hover:opacity-100" : "opacity-100"
                )}
              >
                <span className="bg-media-backdrop/65 text-media-foreground flex h-14 w-14 items-center justify-center rounded-full backdrop-blur-sm">
                  {playing ? (
                    <Pause className="h-6 w-6 fill-current" aria-hidden="true" />
                  ) : (
                    <Play className="ml-1 h-6 w-6 fill-current" aria-hidden="true" />
                  )}
                </span>
              </button>
            )}

            {/* Time */}
            {totalDuration > 0 && !video.failed && (
              <div className="bg-media-backdrop/75 text-media-foreground pointer-events-none absolute right-3 bottom-3 rounded px-2 py-1 text-xs font-medium tabular-nums">
                {formatTime(currentTime)} / {formatTime(totalDuration)}
              </div>
            )}
          </div>

          {/* Progress bar */}
          {totalDuration > 0 && !video.failed && (
            <ProgressBar
              duration={totalDuration}
              currentTime={currentTime}
              seek={seek}
              chapters={chapters}
              onSeek={seekTo}
              onTogglePlay={handlePlayPause}
            />
          )}
        </div>

        {(meaningfulEvents.length > 0 || hasChapters) && (
          <div className="border-border/40 flex shrink-0 flex-col border-t md:w-64 md:border-t-0 md:border-l">
            <div className="text-muted-foreground px-3 pt-3 pb-2 text-[11px] font-semibold tracking-wider uppercase">
              Timeline
            </div>
            <div className="chat-scroll-contain flex-1 overflow-y-auto">
              {hasChapters
                ? chapters.map((ch, i) => {
                    const chapterEvents = meaningfulEvents.filter((e) => {
                      const nextChapter = chapters[i + 1];
                      return e.time >= ch.time && (!nextChapter || e.time < nextChapter.time);
                    });
                    return (
                      <div key={i} className="border-border/20 border-b last:border-b-0">
                        <button
                          type="button"
                          className="text-foreground hover:bg-muted/40 flex w-full items-baseline gap-2 px-3 py-2 text-left text-xs font-medium transition-colors"
                          onClick={() => seekTo(ch.time)}
                        >
                          <span className="text-muted-foreground flex-shrink-0 font-mono text-[10px]">
                            {formatTime(ch.time)}
                          </span>
                          <span className="truncate">{ch.title}</span>
                        </button>
                        {chapterEvents.map((evt, j) => (
                          <button
                            key={j}
                            type="button"
                            className="text-muted-foreground hover:bg-muted/30 hover:text-foreground flex w-full items-baseline gap-2 px-3 py-1 pl-6 text-left text-[11px] transition-colors"
                            onClick={() => seekTo(evt.time)}
                          >
                            <span className="flex-shrink-0 font-mono text-[10px]">
                              {formatTime(evt.time)}
                            </span>
                            <span className="truncate">{eventLabel(evt)}</span>
                          </button>
                        ))}
                      </div>
                    );
                  })
                : meaningfulEvents.map((evt, i) => (
                    <button
                      key={i}
                      type="button"
                      className="text-muted-foreground hover:bg-muted/30 hover:text-foreground flex w-full items-baseline gap-2 px-3 py-1.5 text-left text-[11px] transition-colors"
                      onClick={() => seekTo(evt.time)}
                    >
                      <span className="flex-shrink-0 font-mono text-[10px]">
                        {formatTime(evt.time)}
                      </span>
                      <span className="truncate">{eventLabel(evt)}</span>
                    </button>
                  ))}
            </div>
            <div className="border-border/40 text-muted-foreground flex items-center gap-2 border-t px-3 py-2 text-[11px]">
              {eventCount > 0 && <span>{eventCount} events</span>}
              {eventCount > 0 && hasChapters && <span>·</span>}
              {hasChapters && <span>{chapters.length} chapters</span>}
            </div>
          </div>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// ProgressBar
// ---------------------------------------------------------------------------

function ProgressBar({
  duration,
  currentTime,
  seek,
  chapters,
  onSeek,
  onTogglePlay,
}: {
  duration: number;
  currentTime: number;
  seek: boolean;
  chapters: MappedChapter[];
  onSeek: (time: number) => void;
  onTogglePlay: () => void;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const clampedTime = Math.max(0, Math.min(duration, currentTime));
  const fill = cn("bg-primary absolute inset-y-0 left-0", seek && "ease-move transition-[width]");

  const handleClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!barRef.current) return;
    const rect = barRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    onSeek(pct * duration);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === " " || e.key === "Spacebar") {
      e.preventDefault();
      onTogglePlay();
      return;
    }
    const nextTime = seekTimeForKey(e.key, clampedTime, duration, e.shiftKey);
    if (nextTime !== null) {
      e.preventDefault();
      onSeek(nextTime);
    }
  };

  const sliderProps = {
    ref: barRef,
    role: "slider" as const,
    tabIndex: 0,
    "aria-label": "Seek recording",
    "aria-valuemin": 0,
    "aria-valuemax": Number(duration.toFixed(1)),
    "aria-valuenow": Number(clampedTime.toFixed(1)),
    "aria-valuetext": `${formatTime(clampedTime)} of ${formatTime(duration)}`,
    onClick: handleClick,
    onKeyDown: handleKeyDown,
  };

  if (chapters.length === 0) {
    const progress = (clampedTime / duration) * 100;
    return (
      <div
        {...sliderProps}
        className="bg-muted/50 focus-visible:ring-ring group relative h-1.5 cursor-pointer transition-[height] hover:h-2.5 focus-visible:h-2.5 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
      >
        <div className={fill} style={{ width: `${progress}%` }} />
      </div>
    );
  }

  const segments = chapters.map((ch, i) => ({
    ...ch,
    start: ch.time,
    end: i < chapters.length - 1 ? chapters[i + 1].time : duration,
  }));

  return (
    <div
      {...sliderProps}
      className="focus-visible:ring-ring group flex h-1.5 cursor-pointer gap-px transition-[height] hover:h-2.5 focus-visible:h-2.5 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
    >
      {segments.map((seg, i) => {
        const span = Math.max(0, seg.end - seg.start);
        const segWidth = (span / duration) * 100;
        const progress =
          clampedTime >= seg.end
            ? 100
            : span > 0 && clampedTime >= seg.start
              ? ((clampedTime - seg.start) / span) * 100
              : 0;

        return (
          <div
            key={i}
            className="bg-muted-foreground/20 relative h-full overflow-hidden"
            style={{ width: `${segWidth}%` }}
          >
            <div className={fill} style={{ width: `${progress}%` }} />
          </div>
        );
      })}
    </div>
  );
}
