import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionProvider } from "@/features/session/context";
import { RecordingStopToolRenderer } from "@/features/session/ui/tools/renderers/RecordingToolRenderers";
import {
  parseRecordingResult,
  parseRecordingStopResult,
  seekTimeForKey,
} from "@/features/session/lib/recordingHelpers";

vi.mock("@/features/file-browser/api/useFileUrl", () => ({
  useFileUrl: (_kind: string, path?: string) => ({
    url: path ? `https://example.test${path}` : undefined,
    failed: false,
    onError: vi.fn(),
    onLoadedMetadata: vi.fn(),
    onProgress: vi.fn(),
  }),
}));

vi.mock("@radix-ui/react-dialog", async (original) => {
  const radix = await original<typeof import("@radix-ui/react-dialog")>();
  return {
    ...radix,
    Root: (props: ComponentProps<typeof radix.Root>) =>
      createElement(radix.Root, { ...props, open: true }),
    Portal: ({ children }: ComponentProps<typeof radix.Portal>) => children,
  };
});

describe("parseRecordingResult", () => {
  it("accepts structured object tool results directly", () => {
    const payload = { outputPath: "/tmp/demo.mp4", duration: 12.5, eventCount: 3 };
    expect(parseRecordingResult({ content: payload })).toBe(payload);
  });

  it("parses JSON strings and text content blocks safely", () => {
    expect(parseRecordingResult({ content: '{"sessionId":"rec-1"}' })).toEqual({
      sessionId: "rec-1",
    });
    expect(
      parseRecordingResult({
        content: [
          { type: "image", data: "..." },
          { type: "text", text: '{"outputPath":"/tmp/a.mp4"}' },
        ],
      })
    ).toEqual({ outputPath: "/tmp/a.mp4" });
  });

  it("rejects malformed JSON and non-object payloads", () => {
    expect(parseRecordingResult(undefined)).toBeNull();
    expect(parseRecordingResult({ content: "{broken" })).toBeNull();
    expect(parseRecordingResult({ content: "[1, 2, 3]" })).toBeNull();
    expect(parseRecordingResult({ content: '"just a string"' })).toBeNull();
    expect(parseRecordingResult({ content: [null, { type: "text", text: "123" }] })).toBeNull();
  });
});

describe("parseRecordingStopResult", () => {
  it("distinguishes capture completion from render progress, failure and cancellation", () => {
    const status = (video: object) =>
      parseRecordingStopResult({ content: JSON.stringify({ status: "complete", video }) });
    expect(status({ status: "rendering", progress: "45%" }).summary).toBe("Rendering · 45%");
    expect(status({ status: "failed", error: "Disk full" }).summary).toBe("Disk full");
    expect(status({ status: "cancelled" }).summary).toBe("Render cancelled");
    expect(parseRecordingStopResult({ content: { status: "rendering" } }).summary).toBe(
      "Rendering video"
    );
  });

  it("retains the timeline when the video arrives on a later status call", () => {
    const video = {
      status: "done",
      outputPath: "/tmp/result.mp4",
      duration: 7,
      chapters: [{ title: "Finish", time: 4 }],
      events: [{ type: "click", time: 5 }],
    };
    const reply = { status: "complete", outputPath: video.outputPath, video };
    expect(parseRecordingStopResult({ content: JSON.stringify(reply) })).toMatchObject({
      outputPath: video.outputPath,
      chapters: video.chapters,
      events: video.events,
      eventCount: 1,
    });
  });

  it("validates fields and ignores malformed chapters or events", () => {
    const parsed = parseRecordingStopResult({
      content: {
        outputPath: "/tmp/demo.mp4",
        thumbnailPath: "/tmp/thumb.png",
        duration: 42,
        chapters: [
          { title: "Intro", time: 0 },
          { title: "Broken", time: -1 },
          { title: 123, time: 5 },
          null,
        ],
        events: [
          { type: "click", time: 2.5 },
          { type: "navigate", time: 10, url: "http://localhost:1420" },
          { type: "bad", time: Number.NaN },
        ],
      },
    });

    expect(parsed).toEqual({
      outputPath: "/tmp/demo.mp4",
      thumbnailPath: "/tmp/thumb.png",
      duration: 42,
      chapters: [{ title: "Intro", time: 0 }],
      events: [
        { type: "click", time: 2.5 },
        { type: "navigate", time: 10, url: "http://localhost:1420" },
      ],
      eventCount: 2,
    });
  });

  it("returns empty defaults for missing or invalid content", () => {
    expect(parseRecordingStopResult({ content: "not-json" })).toEqual({
      chapters: [],
      events: [],
      eventCount: 0,
    });
  });
});

describe("seekTimeForKey", () => {
  it("handles arrow, Shift+arrow, Home, and End keys with clamping", () => {
    expect(seekTimeForKey("ArrowRight", 10, 30)).toBe(15);
    expect(seekTimeForKey("ArrowLeft", 10, 30)).toBe(5);
    expect(seekTimeForKey("ArrowRight", 10, 30, true)).toBe(20);
    expect(seekTimeForKey("ArrowLeft", 3, 30)).toBe(0);
    expect(seekTimeForKey("ArrowRight", 28, 30)).toBe(30);
    expect(seekTimeForKey("Home", 18, 30)).toBe(0);
    expect(seekTimeForKey("End", 18, 30)).toBe(30);
    expect(seekTimeForKey("ArrowRight", 2, 6)).toBe(3); // short clips step 1s
    expect(seekTimeForKey("Enter", 10, 30)).toBeNull();
    expect(seekTimeForKey("ArrowRight", 0, 0)).toBeNull();
  });
});

describe("RecordingStopToolRenderer accessibility and semantic tokens", () => {
  const client = new QueryClient();

  afterEach(() => {
    client.clear();
  });

  it("renders keyboard-accessible play button, ARIA slider, and semantic media tokens", () => {
    client.setQueryData(["fileUrl", "recording", "/tmp/demo.mp4"], "https://example.test/demo.mp4");
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SessionProvider, {
          sessionId: "s1",
          sessionStatus: "idle",
          subagentMessages: new Map(),
          children: createElement(RecordingStopToolRenderer, {
            toolUse: { type: "tool_use", id: "rec-1", name: "recording_stop", input: {} },
            toolResult: {
              type: "tool_result",
              tool_use_id: "rec-1",
              content: {
                outputPath: "/tmp/demo.mp4",
                thumbnailPath: "/tmp/thumb.png",
                duration: 30,
                chapters: [
                  { title: "Start", time: 0 },
                  { title: "Result", time: 15 },
                ],
                events: [{ type: "click", time: 4 }],
              },
            },
          }),
        })
      )
    );

    expect(html).toContain('aria-label="Play recording"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-label="Seek recording"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="30"');
    expect(html).toContain('aria-valuenow="0"');
    expect(html).toContain('aria-valuetext="0:00 of 0:30"');
    expect(html).toContain("bg-media-backdrop");
    expect(html).toContain("text-media-foreground");
    expect(html).not.toMatch(/\b(?:neutral-900|neutral-50|bg-black|text-white|fill-white)\b/);
  });
});
