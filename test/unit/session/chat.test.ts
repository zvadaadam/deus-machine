import React, { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createReasoningPart,
  createSteerEchoParts,
  createTextPart,
  createUserEchoParts,
  echoMessageId,
  steerMessageId,
} from "@zvada/agent-server/protocol/factories";
import { describe, expect, it, vi } from "vitest";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import { ANSWERS_HEADER } from "@shared/bot-messages";
import { foldEvent, messagesKey } from "@/features/session/lib/agentEventFold";
import { useOpenChatStore } from "@/features/session/lib/openChat";
import { queryKeys } from "@/shared/api/queryKeys";
import { Chat } from "@/features/session/ui/Chat";
import * as activity from "@/features/session/ui/TurnStatsHeader";
import { SessionProvider } from "@/features/session/context";
import type { SessionStatus } from "@shared/enums";
import type { LifecycleEvent, Part, ReportedOrigin } from "@shared/protocol-types";
import type { Message, PaginatedMessages, SessionTurn } from "@shared/types/session";

const scroll = vi.hoisted(() => vi.fn());
const virtualization = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tanstack/react-virtual")>();
  return {
    ...original,
    useVirtualizer: (options: Parameters<typeof original.useVirtualizer>[0]) =>
      original.useVirtualizer({ ...options, initialRect: virtualization(options) }),
  };
});
vi.mock("@/features/session/hooks/useAutoScroll", () => ({
  useAutoScroll: (options: unknown) => ({
    showScrollButton: !!scroll(options),
    handleScrollToBottomClick: () => {},
    transcriptRef: () => {},
    liveTailRef: () => {},
    preserveScrollPosition: (restore: () => void) => restore(),
  }),
}));

const messages: Message[] = [
  {
    id: "message-1",
    session_id: "session-1",
    turn_id: "turn-1",
    seq: 0,
    role: "user",
    sent_at: "2026-09-09T10:00:00.000Z",
  },
];

function reply(turnId: string, seq: number, text: string): Message {
  const ctx = { sessionId: messages[0].session_id, messageId: `${turnId}-${seq}` };
  return {
    ...messages[0],
    id: ctx.messageId,
    turn_id: turnId,
    role: "assistant",
    seq,
    parts: [createReasoningPart(ctx, "Checking", false), createTextPart(ctx, text, false)],
  };
}

function renderChat(client: QueryClient, props: Parameters<typeof Chat>[0]) {
  virtualization.mockReturnValueOnce({ width: 800, height: 900 });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(SessionProvider, {
        sessionId: props.sessionId,
        sessionStatus: props.sessionStatus,
        subagentMessages: new Map(),
        children: createElement(Chat, props),
      })
    )
  );
}

it("keeps a deferred reply visible when the next turn starts in an Agent messages chat", () => {
  const client = new QueryClient();
  const a = { turnId: "turn-1", startedAt: 1 };
  const b = { turnId: "turn-2", startedAt: 3 };
  const first = [...messages, reply(a.turnId, 1, "Answer from A.")];
  const next = [
    ...first,
    { ...messages[0], id: "prompt-b", turn_id: b.turnId, seq: 2 },
    reply(b.turnId, 3, "Answer from B."),
  ];

  // Replay the inputs on one Chat hook state in the static renderer.
  function Handoff({ through }: { through: number }) {
    const [step, advance] = useState(0);
    if (step < through) advance(step + 1);
    return Chat({
      sessionId: messages[0].session_id,
      loading: false,
      agentMessages: true,
      sessionStatus: step === 1 ? "idle" : "working",
      messages: step === 2 ? next : first,
      turns: step === 0 ? [a] : [{ ...a, endedAt: 2 }, ...(step === 2 ? [b] : [])],
    });
  }
  const render = (through: number) =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(SessionProvider, {
          sessionId: messages[0].session_id,
          sessionStatus: through === 1 ? "idle" : "working",
          subagentMessages: new Map(),
          children: createElement(Handoff, { through }),
        })
      )
    );
  try {
    virtualization.mockReturnValue({ width: 800, height: 900 });
    scroll.mockReturnValue(true);
    expect(render(0)).not.toContain("Answer from A.");
    const idle = render(1);
    expect(idle).toContain("Answer from A.");
    expect(idle).not.toContain("activity, Worked");
    const started = render(2);
    expect(started).toContain("Answer from A.");
    expect(started).not.toContain("activity, Worked");
    expect(started).not.toContain("Answer from B.");
  } finally {
    scroll.mockReset();
    virtualization.mockReset();
    client.clear();
  }
});

it("keeps Worked open when older messages of the same reply are prepended", () => {
  const client = new QueryClient();
  const sessionId = messages[0].session_id;
  const steer = {
    ...messages[0],
    id: steerMessageId("s"),
    seq: 3,
    parts: createSteerEchoParts("Go on", "s"),
  };
  const page = [reply("turn-1", 2, "Later answer"), steer, reply("turn-1", 4, "After steer")];
  const render = (rows: Message[]) =>
    renderChat(client, { sessionId, messages: rows, loading: false, sessionStatus: "idle" });
  // Read the live fold state on each static render, as a mounted chat does.
  const useSnapshot = React.useSyncExternalStore;
  const snapshots = vi
    .spyOn(React, "useSyncExternalStore")
    .mockImplementation((subscribe, read, initial) =>
      useSnapshot(subscribe, read, subscribe === useOpenChatStore.subscribe ? read : initial)
    );
  const buttons = vi.spyOn(activity, "ActivityButton");
  try {
    expect(render(page).match(/Expand activity, Worked/g)).toHaveLength(2);
    buttons.mock.calls[0][0].onToggle();
    expect(render(page)).toContain("Collapse activity, Worked");
    expect(render([reply("turn-1", 1, "Earlier work"), ...page])).toMatch(
      /Collapse activity, Worked.*Earlier work.*Expand activity, Worked/s
    );
    useOpenChatStore.setState({ transcriptFolds: {} });
    buttons.mockClear();
    render(page.slice(1));
    buttons.mock.calls[0][0].onToggle();
    expect(render(page)).toMatch(
      /Expand activity, Worked.*Collapse activity, Worked.*After steer/s
    );
  } finally {
    buttons.mockRestore();
    snapshots.mockRestore();
    useOpenChatStore.setState({ transcriptFolds: {} });
    client.clear();
  }
});

it("folds a read steer between replies and finishes the same turn once", () => {
  const client = new QueryClient();
  const sessionId = "chat";
  const turnId = "turn";
  const ctx = {
    queryClient: client,
    activeSessionId: sessionId,
    folds: new Map(),
    requestRefetch: vi.fn(),
    scheduleFlush: vi.fn(),
  };
  const feed = (event: LifecycleEvent) => foldEvent(ctx, sessionId, event);
  const stamp = { sessionId, turnId, timestamp: 1000 };
  function message(
    role: "user" | "assistant",
    outputIndex: number,
    messageId: string,
    part: Part,
    origin?: ReportedOrigin
  ) {
    const address = { ...stamp, messageId, outputIndex, timestamp: stamp.timestamp + outputIndex };
    feed({ type: "message.started", role, origin, ...address });
    feed({
      type: "message.part",
      ...address,
      partIndex: 0,
      part: { ...part, sessionId, messageId },
    });
    feed({ type: "message.ended", ...address });
  }
  function render(sessionStatus: SessionStatus, agentMessages = false) {
    const page = client.getQueryData<PaginatedMessages>(messagesKey(sessionId))!;
    expect(page.turns.map((turn) => turn.turnId)).toEqual([turnId]);
    return renderChat(client, { sessionId, ...page, loading: false, sessionStatus, agentMessages });
  }
  try {
    feed({ type: "turn.started", ...stamp });
    message("user", 0, echoMessageId(turnId), createUserEchoParts("Review the change", turnId)[0], {
      kind: "assistant",
      id: "reviewer",
      name: "Reviewer",
    });
    message(
      "assistant",
      1,
      "before",
      createTextPart({ sessionId, messageId: "before" }, "First reply", false)
    );
    message("assistant", 2, "in-progress", {
      type: "tool",
      id: "tool",
      sessionId,
      messageId: "in-progress",
      toolCallId: "build",
      toolName: "Bash",
      state: { status: "in_progress", input: {}, title: "Building", time: { start: 1 } },
    });
    message("user", 3, steerMessageId("s"), createSteerEchoParts("Focus on the tests", "s")[0]);
    message(
      "assistant",
      4,
      "checking",
      createReasoningPart({ sessionId, messageId: "checking" }, "Checking the tests", false)
    );
    message(
      "assistant",
      5,
      "after",
      createTextPart({ sessionId, messageId: "after" }, "Second reply", false)
    );

    const bubbles = render("working");
    expect(bubbles).toMatch(/Review the change.*First reply.*Focus on the tests.*Second reply/s);
    expect(bubbles).toContain('aria-label="Expand activity, Building · 1 tool call"');
    expect(bubbles).not.toMatch(/<article[^>]*\bopacity-60\b/);

    expect(render("working", true)).not.toContain("Second reply");
    // A confirmed stop can release the session before its turn end arrives.
    for (const status of ["idle", "error"] as const) {
      const released = render(status, true);
      expect(released).toContain("First reply");
      expect(released).toContain("Second reply");
      expect(released).not.toContain("activity, Worked");
    }

    client.setQueryData(queryKeys.settings.all, { chat_view: "full" });
    const active = render("working");
    expect(active).toMatch(
      /Sent from.*Reviewer.*Review the change.*First reply.*Focus on the tests.*Second reply/s
    );
    expect(active.match(/Sent from/g)).toHaveLength(1);
    expect(active).not.toContain("Copy response");
    const mutedArticles = [...active.matchAll(/<article[^>]*\bopacity-60\b/g)];
    expect(mutedArticles).toHaveLength(1);
    expect(mutedArticles[0].index).toBeGreaterThan(active.indexOf("Focus on the tests"));

    feed({ type: "turn.ended", ...stamp, timestamp: 2000, stopReason: "cancelled" });
    client.setQueryData(queryKeys.settings.all, { chat_view: "bubbles" });
    // The turn end and the session status travel on separate subscriptions.
    expect(render("working").match(/turn-footer-slot/g)).toHaveLength(1);
    const settled = render("idle");
    expect(settled).toContain("First reply");
    expect(settled).toContain("Second reply");
    expect(settled.match(/Response stopped/g)).toHaveLength(1);
    expect(settled.match(/aria-label="Copy response"/g)).toHaveLength(1);
    expect(settled.match(/aria-label="Expand activity, Worked"/g)).toHaveLength(2);
    expect(settled).toContain('aria-label="Turn took 1s. Started ');
    expect(settled).not.toContain("View turn details");
    expect(settled.indexOf("Response stopped")).toBeGreaterThan(settled.indexOf("Second reply"));
    const virtual = virtualization.mock.calls.at(-1)![0];
    const keys = Array.from({ length: virtual.count }, (_, index) => virtual.getItemKey(index));
    expect(new Set(keys).size).toBe(4);
  } finally {
    client.clear();
  }
});

/**
 * One turn of `ask_bot` calls in a chat's page, reasoning between each two (two rows), folded as
 * a client folds the engine's events.
 */
function askingTurn(client: QueryClient, sessionId: string, names: string[], ended: boolean) {
  const turnId = "turn";
  const ctx = {
    queryClient: client,
    activeSessionId: sessionId,
    folds: new Map(),
    requestRefetch: vi.fn(),
    scheduleFlush: vi.fn(),
  };
  const feed = (event: LifecycleEvent) => foldEvent(ctx, sessionId, event);
  const stamp = { sessionId, turnId, timestamp: 1000 };
  function message(role: "user" | "assistant", outputIndex: number, messageId: string, part: Part) {
    const address = { ...stamp, messageId, outputIndex, timestamp: stamp.timestamp + outputIndex };
    feed({ type: "message.started", role, ...address });
    feed({
      type: "message.part",
      ...address,
      partIndex: 0,
      part: { ...part, sessionId, messageId },
    });
    feed({ type: "message.ended", ...address });
  }
  feed({ type: "turn.started", ...stamp });
  message("user", 0, echoMessageId(turnId), createUserEchoParts("Look", turnId)[0]);
  for (const [index, name] of names.entries()) {
    if (index)
      message(
        "assistant",
        2 * index,
        `thinking-${index}`,
        createReasoningPart({ sessionId, messageId: `thinking-${index}` }, "And then", false)
      );
    message("assistant", 2 * index + 1, `asking-${name}`, {
      type: "tool",
      id: `ask-${name}`,
      sessionId,
      messageId: `asking-${name}`,
      toolCallId: `ask-${name}`,
      kind: "other",
      toolName: `mcp__${DEUS_TOOLS_SERVER}__ask_bot`,
      mcp: { server: DEUS_TOOLS_SERVER, tool: "ask_bot" },
      state: {
        status: "completed",
        input: { bot: name, message: "Check the migration order." },
        output: "",
        time: { start: 1, end: 2 },
      },
    } as Part);
  }
  if (ended) feed({ type: "turn.ended", ...stamp, timestamp: 2000, stopReason: "end_turn" });
  return client.getQueryData<PaginatedMessages>(messagesKey(sessionId))!;
}

it("shows an ended turn that only asked bots as its closed Asked line, with no card, on a fresh mount", () => {
  const client = new QueryClient();
  const sessionId = "asked";
  const buttons = vi.spyOn(activity, "ActivityButton");
  try {
    // Reasoning between the two calls makes two asks rows; the folded line names both bots.
    const page = askingTurn(client, sessionId, ["Reviewer", "Tester"], true);
    const html = renderChat(client, { sessionId, ...page, loading: false, sessionStatus: "idle" });
    expect(html).toContain("Expand activity, Asked");
    expect(html).toMatch(/Asked.*>Reviewer<.*>Tester</s);
    // No row under the line until it opens: not the ask's card.
    expect(html).not.toContain("ask_bot tool details");
    expect(html).not.toContain("Check the migration order.");
    // Its button takes focus back when the fold closes over a focused row, as "Worked"'s does.
    const asked = buttons.mock.calls.find(([props]) => props.label === "Asked")![0];
    expect(asked.buttonRef).toBeDefined();
  } finally {
    buttons.mockRestore();
    client.clear();
  }
});

it("draws an answers message as an ordinary message when the chat's bots read failed, nothing while it is pending", () => {
  // A mount after a failed read would retry it first; this render reads the failure as it stands.
  const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  const sessionId = "answered";
  const message: Message = {
    id: "answers",
    session_id: sessionId,
    turn_id: "carried",
    seq: 0,
    role: "user",
    sent_at: "2026-09-09T10:00:00.000Z",
    origin: { kind: "session", sessionId: "bot-chat" },
    parts: createUserEchoParts(`${ANSWERS_HEADER}\n"Reviewer" answered.`, "carried"),
  } as Message;
  const render = () =>
    renderChat(client, { sessionId, messages: [message], loading: false, sessionStatus: "idle" });
  try {
    expect(render()).not.toContain("Reviewer");
    client
      .getQueryCache()
      .build(client, { queryKey: queryKeys.sessions.chatBots(sessionId) })
      .setState({ status: "error", error: new Error("offline"), fetchStatus: "idle" });
    expect(render()).toContain("Reviewer&quot; answered.");
  } finally {
    client.clear();
  }
});

describe("session alert visibility", () => {
  it.each([
    ["working", true],
    ["needs_response", true],
    ["needs_plan_response", true],
    ["error", true],
    ["idle", false],
  ] satisfies [SessionStatus, boolean][])("%s shows the alert: %s", (sessionStatus, visible) => {
    const client = new QueryClient();
    try {
      const html = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(Chat, {
            sessionId: "session-1",
            messages,
            loading: false,
            sessionStatus,
            errorMessage: "The agent never confirmed the stop request.",
          })
        )
      );
      expect(html.includes('role="alert"')).toBe(visible);
      expect(html.includes("The agent never confirmed the stop request.")).toBe(visible);
    } finally {
      client.clear();
    }
  });
});

it.each(["worktree", "cloud"] as const)("paints %s user messages on mount", (workspaceKind) => {
  const client = new QueryClient();
  try {
    const html = renderChat(client, {
      sessionId: "session-1",
      messages,
      sessionStatus: "working",
      loading: false,
      workspaceKind,
    });
    expect(html).toContain('data-message-id="message-1"');
    expect(html).not.toContain("chat-item-enter");
    expect(html).not.toContain("chat-user-enter");
  } finally {
    client.clear();
  }
});

it.each(["needs_response", "needs_plan_response"] as const)(
  "%s reads live work from the open turn and keeps the progress slot idle",
  (sessionStatus) => {
    // The request can reach the chat before its turn record or the next part update.
    const part = { sessionId: "session-1", messageId: "reply" };
    const reply: Message = {
      ...messages[0],
      id: part.messageId,
      role: "assistant",
      seq: 1,
      parts: [
        { ...part, type: "text", id: "text", text: "See [notes](README.md).", state: "done" },
        { ...part, type: "reasoning", id: "thought", text: "Checking options", state: "streaming" },
      ],
    };
    const client = new QueryClient();
    try {
      virtualization.mockReturnValueOnce({ width: 800, height: 600 });
      const chat = createElement(Chat, {
        sessionId: "session-1",
        messages: [...messages, reply],
        sessionStatus,
        loading: false,
        compactions: [
          {
            compaction_id: "compact",
            session_id: "session-1",
            turn_id: "turn-1",
            status: "completed",
            trigger: "auto",
            created_at: "2026-09-09T10:01:00.000Z",
          },
        ],
      });
      const html = renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, {
            sessionId: part.sessionId,
            sessionStatus,
            subagentMessages: new Map(),
            children: chat,
          })
        )
      );
      expect(html).toContain('aria-label="Expand activity, Thinking"');
      expect(html).toContain(">README.md<");
      expect(html).not.toContain("Copy response");
      expect(html).not.toContain("Auto-compacted");
    } finally {
      client.clear();
    }
  }
);

it("keeps separate assistant groups distinct when older messages have no turn ID", () => {
  const client = new QueryClient();
  const rows: Message[] = ["user", "assistant", "user", "assistant"].map((role, index) => ({
    ...messages[0],
    id: `old-${index}`,
    seq: index,
    turn_id: null,
    role: role as Message["role"],
    parts: [{ type: "text", id: `part-${index}`, text: role, state: "done" }],
  }));
  try {
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Chat, {
          sessionId: "session-1",
          messages: rows,
          loading: false,
          sessionStatus: "idle",
        })
      )
    );
    const options = virtualization.mock.calls.at(-1)![0];
    const keys = Array.from({ length: options.count }, (_, index) => options.getItemKey(index));
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(keys.length);
  } finally {
    client.clear();
  }
});

it("notifies scrolling for appended messages within a turn and empty outcomes, but identifies prepended history", () => {
  const client = new QueryClient();
  const assistant = (id: string): Message => ({
    id,
    role: "assistant",
    session_id: "session-1",
    turn_id: "turn-1",
    seq: 1,
    parts: [
      {
        type: "text",
        id: `part-${id}`,
        sessionId: "session-1",
        messageId: id,
        text: id,
        state: "done",
      },
    ],
  });
  function render(rows: Message[], turns: SessionTurn[] = []) {
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Chat, {
          sessionId: "session-1",
          messages: rows,
          turns,
          loading: false,
          sessionStatus: "working",
        })
      )
    );
    return scroll.mock.calls.at(-1)![0] as { contentCount: number; lastContentId: string };
  }
  try {
    const rows = [...messages, assistant("first")];
    const initial = render(rows);
    const continued = render([...rows, assistant("after-tool")]);
    expect(continued.contentCount).toBeGreaterThan(initial.contentCount);
    expect(continued.lastContentId).not.toBe(initial.lastContentId);
    const prompt = [...rows, { ...messages[0], id: "next-prompt", turn_id: "turn-2", seq: 3 }];
    const pending = render(prompt);
    const ended = render(prompt, [{ turnId: "turn-2", stopReason: "cancelled" }]);
    expect(ended.contentCount).toBeGreaterThan(pending.contentCount);
    expect(ended.lastContentId).not.toBe(pending.lastContentId);
    const prepended = render([{ ...messages[0], id: "older", turn_id: "older" }, ...rows]);
    expect(prepended.contentCount).toBeGreaterThan(initial.contentCount);
    expect(prepended.lastContentId).toBe(initial.lastContentId);
  } finally {
    client.clear();
  }
});

it("opens a bot's chat with no messages on the bot, and any other chat on its workspace", () => {
  const client = new QueryClient();
  client.setQueryData(queryKeys.settings.all, { bots: true });
  client.setQueryData(queryKeys.bots, {
    folder: "/bots",
    bots: [{ slug: "reviewer", name: "Reviewer", role: "Second opinions.", mark: "eye:green" }],
    skipped: [],
  });
  client.setQueryData(queryKeys.sessions.detail("bot-chat"), {
    id: "bot-chat",
    bot_id: "reviewer",
  });
  const empty = (sessionId: string) =>
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Chat, { sessionId, messages: [], loading: false, sessionStatus: "idle" })
      )
    );
  try {
    const bot = empty("bot-chat");
    expect(bot).toContain(
      "Talk to Reviewer here. Tell it how to work from now on and it changes its brief."
    );
    expect(bot).toContain(">Second opinions.<");
    expect(bot).not.toContain("What would you like to work on?");
    expect(empty("plain")).toContain("What would you like to work on?");
  } finally {
    client.clear();
  }
});

it("keeps a first-send refusal in an otherwise empty chat", () => {
  const client = new QueryClient();
  try {
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Chat, {
          sessionId: "session-1",
          messages: [],
          loading: false,
          sessionStatus: "error",
          errorMessage: "The engine refused this send.",
        })
      )
    );
    expect(html).toContain("The engine refused this send.");
    expect(html).not.toContain("What would you like to work on?");
  } finally {
    client.clear();
  }
});

it("shows a local install in the working line and a failed download only for that agent", () => {
  const client = new QueryClient();
  const harness = "codex-app-server";
  const render = (props: Partial<Parameters<typeof Chat>[0]> = {}) =>
    renderChat(client, {
      sessionId: messages[0].session_id,
      messages,
      sessionStatus: "working",
      loading: false,
      agentHarness: harness,
      ...props,
    });
  try {
    client.setQueryData(queryKeys.settings.agentAuth, {
      clis: [{ harness, state: "installing", receivedBytes: 2, totalBytes: 5 }],
    });
    expect(render()).toContain("Installing Codex · 40%");
    expect(render({ workspaceKind: "cloud" })).not.toContain("Installing");
    expect(render({ agentHarness: "claude-code" })).not.toContain("Installing");
    client.setQueryData(queryKeys.settings.agentAuth, {
      clis: [{ harness, state: "failed", category: "network" }],
    });
    const error = {
      sessionStatus: "error",
      errorCategory: "network",
      errorMessage: "Registry offline",
    } as const;
    const failure = render(error);
    expect(failure).toContain("Couldn’t download Codex");
    expect(failure).toContain("Check your internet connection and send your message again.");
    expect(failure).toContain(">Details</summary>Registry offline");
    expect(render({ ...error, workspaceKind: "cloud" })).not.toContain("download");
    client.setQueryData(queryKeys.settings.agentAuth, {
      clis: [{ harness, state: "ready" }],
      auth: [],
    });
    expect(render(error)).toContain("Registry offline");
    expect(render(error)).not.toContain("download");
    expect(render()).toContain('aria-label="Working for ');
  } finally {
    client.clear();
  }
});

it("shows the working indicator when an off-page turn starts after an ended assistant reply", () => {
  const client = new QueryClient();
  try {
    const html = renderChat(client, {
      sessionId: messages[0].session_id,
      messages: [
        ...messages,
        reply("turn-1", 1, "Previous reply."),
        {
          ...messages[0],
          id: "turn-2-shell",
          turn_id: "turn-2",
          role: "assistant",
          seq: 2,
          parts: [],
        },
      ],
      turns: [{ turnId: "turn-1", startedAt: 1, endedAt: 2, stopReason: "end_turn" }],
      loading: false,
      sessionStatus: "working",
    });
    expect(html).toContain("Previous reply.");
    expect(html).toContain('aria-label="Working for ');
  } finally {
    client.clear();
  }
});

describe("in-chat pending steering and sending bubbles", () => {
  it("renders steering and sending rows as subtle bubbles with captions and preserves key stability on echo", () => {
    const client = new QueryClient();
    const sessionId = messages[0].session_id;
    const steerId = "s-live";
    const steerMsgId = steerMessageId(steerId);
    const activeMessages = [...messages, reply("turn-1", 1, "Working now")];
    try {
      client.setQueryData(queryKeys.sessions.queued(sessionId), {
        paused: null,
        items: [
          {
            id: "steer-row",
            text: "Check the edge cases",
            images: 2,
            state: "steering",
            messageId: steerMsgId,
          },
          {
            id: "waiting-row",
            text: "Stays in tray",
            images: 0,
            state: "waiting",
          },
        ],
      });

      const pendingHtml = renderChat(client, {
        sessionId,
        messages: activeMessages,
        turns: [{ turnId: "turn-1", startedAt: 1 }],
        loading: false,
        sessionStatus: "working",
        workspaceKind: "worktree",
      });
      const pendingVirtual = virtualization.mock.calls.at(-1)![0];
      const pendingKeys = Array.from({ length: pendingVirtual.count }, (_, i) =>
        pendingVirtual.getItemKey(i)
      );
      expect(pendingKeys.at(-1)).toBe(steerMsgId);
      expect(pendingHtml).toContain(`data-message-id="${steerMsgId}"`);
      expect(pendingHtml).toContain('data-pending-state="steering"');
      expect(pendingHtml).toContain("bg-user-bubble-pending");
      expect(pendingHtml).toContain("Check the edge cases");
      expect(pendingHtml).toContain("2 images");
      expect(pendingHtml).toContain(">Waiting to be read<");
      expect(pendingHtml).not.toContain("Stays in tray");

      // Once the steer echo lands (even before queuedMessages removes it), it promotes in place
      // under the exact same virtualizer key without duplication.
      const echoed: Message = {
        ...messages[0],
        id: steerMsgId,
        turn_id: "turn-1",
        seq: 2,
        parts: createSteerEchoParts("Check the edge cases", steerId),
      };
      const committedHtml = renderChat(client, {
        sessionId,
        messages: [...activeMessages, echoed],
        turns: [{ turnId: "turn-1", startedAt: 1 }],
        loading: false,
        sessionStatus: "working",
        workspaceKind: "worktree",
      });
      const committedVirtual = virtualization.mock.calls.at(-1)![0];
      const committedKeys = Array.from({ length: committedVirtual.count }, (_, i) =>
        committedVirtual.getItemKey(i)
      );
      expect(committedKeys[pendingKeys.indexOf(steerMsgId)]).toBe(steerMsgId);
      expect(committedHtml.match(/Check the edge cases/g)).toHaveLength(1);
      expect(committedHtml).not.toContain('data-pending-state="steering"');
      expect(committedHtml).not.toContain("Waiting to be read");
      expect(committedHtml).toContain("from-user-bubble");
    } finally {
      client.clear();
    }
  });

  it("renders a sending row in an empty local chat and ignores queued rows on cloud chats", () => {
    const client = new QueryClient();
    const sessionId = "sending-chat";
    try {
      client.setQueryData(queryKeys.sessions.queued(sessionId), {
        paused: null,
        items: [
          {
            id: "next-turn",
            text: "Start the build",
            images: 0,
            state: "sending",
            messageId: echoMessageId("next-turn"),
          },
        ],
      });

      const localHtml = renderChat(client, {
        sessionId,
        messages: [],
        loading: false,
        sessionStatus: "idle",
        workspaceKind: "worktree",
      });
      expect(localHtml).toContain('data-pending-state="sending"');
      expect(localHtml).toContain("chat-user-enter");
      expect(localHtml).toContain("Start the build");
      expect(localHtml).toContain(">Sending<");
      expect(localHtml).not.toContain("What would you like to work on?");

      const cloudHtml = renderChat(client, {
        sessionId,
        messages: [],
        loading: false,
        sessionStatus: "idle",
        workspaceKind: "cloud",
      });
      expect(cloudHtml).not.toContain("Start the build");
      expect(cloudHtml).not.toContain('data-pending-state="sending"');
      expect(cloudHtml).toContain("What would you like to work on?");
    } finally {
      client.clear();
    }
  });

  it("retains pending steer text and image pill across a parts:[] message.started frame after queue removal", () => {
    const client = new QueryClient();
    const sessionId = "steer-handoff-frame";
    const steerId = "s-frame";
    const steerMsgId = steerMessageId(steerId);
    const activeMessages: Message[] = [
      {
        ...messages[0],
        session_id: sessionId,
        turn_id: "turn-1",
        parts: createUserEchoParts("Initial prompt", "turn-1"),
      },
    ];
    const emptyEcho: Message = {
      ...messages[0],
      id: steerMsgId,
      session_id: sessionId,
      turn_id: "turn-1",
      seq: 2,
      parts: [],
    };
    const fullEcho: Message = {
      ...emptyEcho,
      parts: createSteerEchoParts("Do not flash empty", steerId),
    };

    function FrameReplay({ through }: { through: number }) {
      const [step, advance] = useState(0);
      const element = Chat({
        sessionId,
        messages:
          step === 0
            ? activeMessages
            : step === 1
              ? [...activeMessages, emptyEcho]
              : [...activeMessages, fullEcho],
        turns: [{ turnId: "turn-1", startedAt: 1 }],
        loading: false,
        sessionStatus: "working",
        workspaceKind: "worktree",
      });
      if (step < through) {
        if (step === 0) {
          // Step 1 simulates message.started clearing queuedMessages before message.part arrives.
          client.setQueryData(queryKeys.sessions.queued(sessionId), { paused: null, items: [] });
        }
        advance(step + 1);
      }
      return element;
    }

    const renderStep = (through: number) => {
      client.setQueryData(queryKeys.sessions.queued(sessionId), {
        paused: null,
        items: [
          {
            id: steerId,
            text: "Do not flash empty",
            images: 1,
            state: "steering",
            messageId: steerMsgId,
          },
        ],
      });
      virtualization.mockReturnValue({ width: 800, height: 900 });
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client },
          createElement(SessionProvider, {
            sessionId,
            sessionStatus: "working",
            subagentMessages: new Map(),
            children: createElement(FrameReplay, { through }),
          })
        )
      );
    };

    try {
      const midFrame = renderStep(1);
      expect(midFrame).toContain("Do not flash empty");
      expect(midFrame).toContain("1 image");
      expect(midFrame).toContain('data-pending-state="steering"');

      const finalFrame = renderStep(2);
      expect(finalFrame).toContain("Do not flash empty");
      expect(finalFrame).not.toContain('data-pending-state="steering"');
      expect(finalFrame).not.toContain("Waiting to be read");
    } finally {
      virtualization.mockReset();
      client.clear();
    }
  });
});
