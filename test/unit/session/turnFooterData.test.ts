import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TurnFooter } from "@/features/session/ui/TurnFooter";
import { describe, expect, it } from "vitest";
import { getTurnFooterData } from "@/features/session/ui/utils/getTurnFooterData";
import type { Message } from "@/shared/types";

function createMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: overrides.id ?? "message-1",
    session_id: "session-1",
    seq: overrides.seq ?? 1,
    role: overrides.role ?? "assistant",
    parts: overrides.parts,
    sent_at: overrides.sent_at ?? null,
    ...overrides,
  };
}

describe("getTurnFooterData", () => {
  it("uses the recorded turn start for duration and its timestamp tooltip", () => {
    const promptTime = "2026-04-13T10:00:00.000Z";
    const startedAt = Date.parse("2026-04-13T10:00:05.000Z");
    const endedAt = Date.parse("2026-04-13T10:00:08.000Z");
    expect(getTurnFooterData([], promptTime, { turnId: "turn", startedAt, endedAt })).toMatchObject(
      {
        startedAt,
        durationMs: 3000,
      }
    );
    expect(
      getTurnFooterData(
        [[createMessage({ sent_at: new Date(endedAt).toISOString() })]],
        promptTime,
        {
          turnId: "turn",
          startedAt,
        }
      )
    ).toMatchObject({ startedAt, durationMs: 3000 });
  });

  it("keeps reversed timestamps unknown while preserving a genuine zero duration", () => {
    expect(
      getTurnFooterData([], undefined, { turnId: "reversed", startedAt: 2000, endedAt: 1000 })
    ).toMatchObject({ durationMs: null });
    expect(
      getTurnFooterData([], undefined, { turnId: "zero", startedAt: 1000, endedAt: 1000 })
    ).toMatchObject({ durationMs: 0 });
  });

  it("shows recorded execution for an empty turn without inventing an account or default model", () => {
    const attribution = { execution: { harness: "codex-app-server" } };
    const result = getTurnFooterData([], undefined, { turnId: "turn", ...attribution });
    expect(result.attribution).toEqual(attribution);
    expect(result.attribution?.providerCredentialSource).toBeUndefined();
    expect(result.attribution?.execution?.model).toBeUndefined();
    expect(result.attribution?.execution?.thinkingLevel).toBeUndefined();
  });

  it("copies the latest text-bearing assistant message and uses the latest part end time", () => {
    const messages: Message[] = [
      createMessage({
        id: "message-1",
        sent_at: "2026-04-13T10:00:03.000Z",
        parts: [
          {
            type: "text",
            id: "part-1",
            sessionId: "session-1",
            messageId: "message-1",
            text: "Done.",
            state: "done",
          },
        ],
      }),
      createMessage({
        id: "message-2",
        sent_at: "2026-04-13T10:00:05.000Z",
        parts: [
          {
            type: "tool",
            id: "part-2",
            sessionId: "session-1",
            messageId: "message-2",
            toolCallId: "tool-1",
            toolName: "Read",
            state: {
              status: "completed",
              input: { file_path: "src/app.ts" },
              time: {
                start: 1776074404000,
                end: 1776074409000,
              },
            },
          },
        ],
      }),
    ];

    expect(getTurnFooterData([messages], "2026-04-13T10:00:00.000Z")).toEqual({
      copyText: "Done.",
      startedAt: Date.parse("2026-04-13T10:00:00.000Z"),
      durationMs: 9000,
      tokens: null,
      cost: null,
    });
  });

  it("trims each passage before joining the copied reply", () => {
    const parts = ["\n  First paragraph.  ", "  Second paragraph.\n"].map((text, index) => ({
      id: String(index),
      sessionId: "session-1",
      messageId: "message-1",
      type: "text" as const,
      state: "done" as const,
      text,
    }));
    expect(getTurnFooterData([[createMessage({ parts })]]).copyText).toBe(
      "First paragraph.\n\nSecond paragraph."
    );
  });

  it("falls back to the last assistant sent_at when no part timings are available", () => {
    const messages: Message[] = [
      createMessage({
        id: "message-3",
        sent_at: "2026-04-13T10:00:06.000Z",
        parts: [
          {
            type: "text",
            id: "part-3",
            sessionId: "session-1",
            messageId: "message-3",
            text: "Short answer",
            state: "done",
          },
        ],
      }),
    ];

    expect(getTurnFooterData([messages], "2026-04-13T10:00:00.000Z")).toEqual({
      copyText: "Short answer",
      startedAt: Date.parse("2026-04-13T10:00:00.000Z"),
      durationMs: 6000,
      tokens: null,
      cost: null,
    });
  });

  it("uses the turn end time for interrupted turns and omits invalid durations", () => {
    const messages: Message[] = [
      createMessage({
        id: "message-4",
        parts: [
          {
            type: "text",
            id: "part-4",
            sessionId: "session-1",
            messageId: "message-4",
            text: "Partial response",
            state: "done",
          },
        ],
      }),
    ];

    const turn = { turnId: "turn", endedAt: Date.parse("2026-04-13T10:00:08.000Z") };
    expect(getTurnFooterData([messages], "not-a-date", turn)).toEqual({
      copyText: "Partial response",
      startedAt: null,
      durationMs: null,
      tokens: null,
      cost: null,
    });
    expect(getTurnFooterData([messages], "2026-04-13T10:00:00.000Z", turn)).toEqual({
      copyText: "Partial response",
      startedAt: Date.parse("2026-04-13T10:00:00.000Z"),
      durationMs: 8000,
      tokens: null,
      cost: null,
    });
  });

  it("reads billing totals from the turn independently of its messages", () => {
    const messages: Message[] = [
      createMessage({ id: "message-1", sent_at: "2026-04-13T10:00:01.000Z" }),
      createMessage({
        id: "message-2",
        sent_at: "2026-04-13T10:00:02.000Z",
        parts: [
          {
            type: "text",
            id: "part-1",
            sessionId: "session-1",
            messageId: "message-2",
            text: "Done.",
            state: "done",
          },
        ],
      }),
    ];

    expect(
      getTurnFooterData([messages], "2026-04-13T10:00:00.000Z", {
        turnId: "turn",
        tokens: { input: 100, output: 20, cache: { read: 5, write: 1 } },
        cost: 0.0123,
      })
    ).toMatchObject({
      copyText: "Done.",
      tokens: { input: 100, output: 20, cache: { read: 5, write: 1 } },
      cost: 0.0123,
    });
  });

  it("distinguishes unknown usage from a reported zero", () => {
    expect(getTurnFooterData([], undefined, { turnId: "unknown" })).toMatchObject({
      tokens: null,
      cost: null,
    });
    expect(
      getTurnFooterData([], undefined, { turnId: "zero", tokens: { input: 0, output: 0 }, cost: 0 })
    ).toMatchObject({ tokens: { input: 0, output: 0 }, cost: 0 });
  });
});

it("shows the route from the turn with one separator between adjacent footer metrics", () => {
  for (const via of [undefined, "CLIProxyAPI"] as const) {
    const footer = getTurnFooterData([], undefined, {
      turnId: "one",
      startedAt: 1000,
      endedAt: 7000,
      cost: 0.0006,
      execution: { harness: "claude-code", model: "fixture:model", via },
      tokens: { input: 8, output: 7 },
    });
    const text = renderToStaticMarkup(
      createElement(TurnFooter, { ...footer, workedTime: null })
    ).replace(/<[^>]+>/g, "");
    expect(text).toContain((via ? "fixture:model via CLIProxyAPI•" : "") + "6s•15 tok•$0.0006");
    expect(text.includes("CLIProxyAPI")).toBe(!!via);
    expect(text).not.toContain("••");
  }
});

it("shows workedTime on the View turn details trigger when present and keeps Details when workedTime is null", () => {
  const footer = getTurnFooterData([], undefined, {
    turnId: "one",
    startedAt: 1000,
    endedAt: 7000,
    cost: 0.0006,
    execution: { harness: "claude-code", model: "fixture:model" },
    tokens: { input: 8, output: 7 },
  });

  const bubbleHtml = renderToStaticMarkup(
    createElement(TurnFooter, { ...footer, workedTime: "18s" })
  );
  const trigger = /<button[^>]*aria-label="View turn details"[^>]*>(.*?)<\/button>/s;
  const bubbleTrigger = bubbleHtml.match(trigger);
  expect(bubbleTrigger?.[0]).toContain('title="View turn details"');
  expect(bubbleTrigger?.[0]).toContain("font-mono");
  expect(bubbleTrigger?.[0]).toContain("tabular-nums");
  expect(bubbleTrigger?.[1]).toBe("18s");
  expect(bubbleHtml).not.toContain(">Details<");

  const fullRunHtml = renderToStaticMarkup(
    createElement(TurnFooter, { ...footer, workedTime: null })
  );
  const fullRunText = fullRunHtml.replace(/<[^>]+>/g, "");
  expect(fullRunText).toContain("6s•15 tok•$0.0006");
  expect(fullRunHtml.match(trigger)?.[1]).toBe("Details");
});
