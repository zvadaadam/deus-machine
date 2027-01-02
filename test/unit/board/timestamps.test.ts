import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BoardRows } from "@/features/board/BoardMessage";
import { formatClock, lastReplyLabel, localDate } from "@/features/board/timestamps";
import { makeBoard, makeThread } from "./fixtures";

vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });
vi.mock("@/features/board/BoardReceipt", () => ({ BoardReceipt: () => null }));
vi.mock("@/features/board/BoardReactions", () => ({ BoardReactions: () => null }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));

describe("lastReplyLabel", () => {
  const now = new Date(2026, 11, 2, 14, 30, 0);

  it("formats replies from today as 'Last reply <time>'", () => {
    const today = new Date(2026, 11, 2, 19, 40, 0);
    expect(lastReplyLabel(today, now)).toBe(`Last reply ${formatClock(today)}`);
  });

  it("formats replies from yesterday as 'Last reply yesterday at <time>'", () => {
    const yesterday = new Date(2026, 11, 1, 19, 40, 0);
    expect(lastReplyLabel(yesterday, now)).toBe(
      `Last reply yesterday at ${formatClock(yesterday)}`
    );
  });

  it("formats older replies from the same year with month and day, and prior years with year", () => {
    const sameYear = new Date(2026, 10, 29, 10, 15, 0);
    const sameYearExpected = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(sameYear);
    expect(lastReplyLabel(sameYear, now)).toBe(`Last reply ${sameYearExpected}`);

    const priorYear = new Date(2025, 10, 29, 10, 15, 0);
    const priorYearExpected = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(priorYear);
    expect(lastReplyLabel(priorYear, now)).toBe(`Last reply ${priorYearExpected}`);
  });

  it("returns null for an invalid date", () => {
    expect(lastReplyLabel(new Date("not-a-date"), now)).toBeNull();
  });
});

const board = makeBoard();

describe("BoardRows last reply time", () => {
  it("renders a <time> element beside the reply count when reply_count > 0 and last_reply_at is set", () => {
    const post = makeThread();
    const expectedDate = localDate(post.last_reply_at!);
    const expectedLabel = lastReplyLabel(expectedDate)!;
    const html = renderToStaticMarkup(
      createElement(BoardRows, {
        board,
        profile: { displayName: "Ada" },
        posts: [post],
        channel: true,
      })
    );
    expect(html).toContain("2 replies");
    expect(html).toContain(`dateTime="${expectedDate.toISOString()}"`);
    expect(html).toContain(expectedLabel);
    expect(html).toContain("lucide-chevron-right");
  });

  it("omits last reply time when reply_count is 0 or last_reply_at is null", () => {
    const zeroReplies = renderToStaticMarkup(
      createElement(BoardRows, {
        board,
        profile: { displayName: "Ada" },
        posts: [makeThread({ reply_count: 0, last_reply_at: "2026-12-01 12:30:00" })],
        channel: true,
      })
    );
    expect(zeroReplies).toContain("Reply in thread");
    expect(zeroReplies).not.toContain("Last reply");

    const nullTimestamp = renderToStaticMarkup(
      createElement(BoardRows, {
        board,
        profile: { displayName: "Ada" },
        posts: [makeThread({ reply_count: 2, last_reply_at: null })],
        channel: true,
      })
    );
    expect(nullTimestamp).toContain("2 replies");
    expect(nullTimestamp).not.toContain("Last reply");
  });
});
