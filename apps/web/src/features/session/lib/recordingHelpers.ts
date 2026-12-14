/**
 * Pure parsing, formatting, and keyboard-scrubbing helpers for screen recording tool cards.
 */

export interface MappedChapter {
  title: string;
  time: number;
}

export interface MappedEvent {
  type: string;
  time: number;
  text?: string;
  url?: string;
  direction?: string;
}

interface RecordingStopData {
  summary?: string;
  outputPath?: string;
  thumbnailPath?: string;
  duration?: number;
  chapters: MappedChapter[];
  events: MappedEvent[];
  eventCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Extract a structured recording payload from a tool result.
 * Prefers structured object output directly, with a safe JSON fallback for
 * text/content-block records from older tool results.
 */
export function parseRecordingResult(toolResult?: {
  content?: unknown;
}): Record<string, unknown> | null {
  const content = toolResult?.content;
  if (!content) return null;
  if (isRecord(content)) return content;

  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const textBlock = content.find(
      (block): block is { type: "text"; text: string } =>
        isRecord(block) && block.type === "text" && typeof block.text === "string"
    );
    if (textBlock) text = textBlock.text;
  }
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Status reports capture on the outside and the render (including chapters) under video. */
export function recordingVideo(toolResult?: { content?: unknown }) {
  const result = parseRecordingResult(toolResult);
  return isRecord(result?.video) ? result.video : result;
}

function recordingSummary(result: Record<string, unknown>): string | undefined {
  switch (result.status) {
    case "rendering":
      return typeof result.progress === "string"
        ? `Rendering · ${result.progress}`
        : "Rendering video";
    case "failed":
      return typeof result.error === "string" ? result.error : "Rendering failed";
    case "cancelled":
      return "Render cancelled";
    case "recording":
      return "Recording";
    case "complete":
      return "Capture complete";
    default:
      return undefined;
  }
}

export function parseRecordingStopResult(toolResult?: { content?: unknown }): RecordingStopData {
  const result = recordingVideo(toolResult);
  if (!result) {
    return { chapters: [], events: [], eventCount: 0 };
  }

  const outputPath =
    typeof result.outputPath === "string" && result.outputPath.length > 0
      ? result.outputPath
      : undefined;
  const thumbnailPath =
    typeof result.thumbnailPath === "string" && result.thumbnailPath.length > 0
      ? result.thumbnailPath
      : undefined;
  const duration = finiteNonNegative(result.duration);

  const chapters: MappedChapter[] = Array.isArray(result.chapters)
    ? result.chapters.flatMap((item): MappedChapter[] => {
        if (!isRecord(item) || typeof item.title !== "string") return [];
        const time = finiteNonNegative(item.time);
        return time !== undefined ? [{ title: item.title, time }] : [];
      })
    : [];

  const events: MappedEvent[] = Array.isArray(result.events)
    ? result.events.flatMap((item): MappedEvent[] => {
        if (!isRecord(item) || typeof item.type !== "string") return [];
        const time = finiteNonNegative(item.time);
        if (time === undefined) return [];
        return [
          {
            type: item.type,
            time,
            ...(typeof item.text === "string" ? { text: item.text } : {}),
            ...(typeof item.url === "string" ? { url: item.url } : {}),
            ...(typeof item.direction === "string" ? { direction: item.direction } : {}),
          },
        ];
      })
    : [];

  const eventCount = finiteNonNegative(result.eventCount) ?? events.length;

  return {
    outputPath,
    thumbnailPath,
    duration,
    chapters,
    events,
    eventCount,
    summary: recordingSummary(result),
  };
}

/**
 * Compute the next playback position for keyboard scrubbing on the progress slider.
 * Returns `null` for keys that do not seek.
 */
export function seekTimeForKey(
  key: string,
  currentTime: number,
  duration: number,
  shiftKey = false
): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const baseStep = duration < 10 ? 1 : 5;
  const step = shiftKey ? baseStep * 2 : baseStep;
  const clamped = Math.max(0, Math.min(duration, currentTime));
  switch (key) {
    case "ArrowLeft":
    case "ArrowDown":
      return Math.max(0, clamped - step);
    case "ArrowRight":
    case "ArrowUp":
      return Math.min(duration, clamped + step);
    case "Home":
      return 0;
    case "End":
      return duration;
    default:
      return null;
  }
}

export function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs.toFixed(0)}s`;
}

const EVENT_LABELS: Record<string, string> = {
  click: "Click",
  type: "Type",
  scroll: "Scroll",
  navigate: "Navigate",
  drag: "Drag",
};

export function eventLabel(event: MappedEvent): string {
  const base = EVENT_LABELS[event.type] ?? event.type;
  if (event.type === "navigate" && event.url) {
    try {
      const parsed = new URL(event.url);
      const path = parsed.pathname.replace(/\/$/, "");
      if (!path || path === "") {
        return `Navigate → ${parsed.hostname}`;
      }
      const full = `${parsed.hostname}${path}`;
      if (full.length > 35) {
        const segments = path.split("/").filter(Boolean);
        if (segments.length > 1) {
          return `Navigate → ${parsed.hostname}/${segments[0]}/…`;
        }
        return `Navigate → ${full.slice(0, 32)}…`;
      }
      return `Navigate → ${full}`;
    } catch {
      return base;
    }
  }
  if (event.type === "type" && event.text) {
    const preview = event.text.length > 25 ? event.text.slice(0, 25) + "…" : event.text;
    return `Type "${preview}"`;
  }
  if (event.type === "scroll" && event.direction) {
    return `Scroll ${event.direction}`;
  }
  return base;
}
