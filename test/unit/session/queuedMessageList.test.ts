import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@shared/api";
import type { QueuedMessages } from "@shared/api/sessions";
import { ANSWERS_HEADER, composeAsk } from "@shared/bot-messages";
import { queryKeys } from "@/shared/api/queryKeys";
import { useEditQueuedMessage } from "@/features/session/api/session.queries";
import { QueuedMessageList } from "@/features/session/ui/QueuedMessageList";
import { SIDEBAR_WORKSPACE_STATE } from "@/features/workspace/api/workspace.queries";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  composerStore,
  sessionComposerActions,
} from "@/features/session/store/sessionComposerStore";

const { button, call, subscribe, error, info, presence, sortable } = vi.hoisted(() => ({
  button: vi.fn(),
  call: vi.fn(),
  subscribe: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  presence: vi.fn(() => true),
  sortable: vi.fn(),
}));
vi.mock("framer-motion", async (original) => ({
  ...(await original<typeof import("framer-motion")>()),
  useIsPresent: presence,
}));
vi.mock("@dnd-kit/sortable", async (original) => {
  const dnd = await original<typeof import("@dnd-kit/sortable")>();
  return {
    ...dnd,
    useSortable: (params: Parameters<typeof dnd.useSortable>[0]) => {
      sortable(params);
      return dnd.useSortable(params);
    },
  };
});
vi.mock("@/platform/ws", () => ({ call }));
vi.mock("@/shared/hooks/useQuerySubscription", () => ({ useQuerySubscription: subscribe }));
vi.mock("sonner", () => ({ toast: { error, info } }));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      button(props);
      return createElement(actual.Button, props);
    },
  };
});

const client = new QueryClient();
const sessionId = "queued-chat";
const queryKey = queryKeys.sessions.queued(sessionId);
const item = { id: "waiting", text: "Review this", images: 2, state: "waiting" } as const;
const params = { sessionId, id: item.id };

it("makes a departing row inert and removes it from drag and drop during its exit", () => {
  presence.mockReturnValueOnce(false);
  const html = render({ paused: null, items: [item] });
  expect(sortable).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: item.id, disabled: { draggable: true, droppable: true } })
  );
  expect(html).toContain('inert=""');
});

function List({ canSteer }: { canSteer: boolean }) {
  const { edit, editing } = useEditQueuedMessage(sessionId);
  return createElement(QueuedMessageList, {
    sessionId,
    turnId: "turn-on-screen",
    canSteer,
    onEdit: edit,
    editDisabled: editing,
  });
}

function render(data: QueuedMessages, canSteer = true) {
  client.setQueryData(queryKey, data);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(TooltipProvider, null, createElement(List, { canSteer }))
    )
  );
}

function click(label: string, detail = 1) {
  vi.stubGlobal("window", { clearTimeout });
  const props = button.mock.calls.find(([p]) => (p["aria-label"] ?? p.children) === label)![0];
  return props.onClick({ detail });
}

afterEach(() => {
  client.clear();
  sessionComposerActions.discard(sessionId);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["steering", "sending"] as const)(
  "omits %s rows from the queue tray so they render in the chat transcript instead",
  (state) => {
    const waiting = { ...item, text: "", images: 1 };
    const html = render({
      paused: null,
      items: [{ id: "head", text: "Change direction", images: 2, state }, waiting],
    });
    expect(subscribe.mock.calls.filter(([op]) => op === api.queuedMessages)).toEqual([
      [api.queuedMessages, { queryKey, params: { sessionId } }],
    ]);
    expect(html).toContain('aria-label="Queued messages"');
    expect(html).not.toContain(">Queued<");
    expect(html).not.toContain("Change direction");
    expect(html).not.toContain("Waiting to be read");
    expect(html).not.toContain(">Sending<");
    expect(html).toContain(">1 image<");
    expect(html).toContain('aria-label="Send to current turn"');
    expect(button.mock.calls.map(([p]) => p["aria-label"] ?? p.children)).toEqual([
      "Reorder queued message 1",
      "Edit queued message",
      "Remove queued message",
      "Send to current turn",
    ]);

    const onlyInFlight = render({
      paused: null,
      items: [{ id: "head", text: "Change direction", images: 2, state }],
    });
    expect(onlyInFlight).not.toContain("data-queued-row");
    expect(onlyInFlight).not.toContain("Change direction");
  }
);

it.each([
  ["1 image", 1],
  ["2 images", 2],
] as const)("spells out %s alone and labels its icon beside text", (label, images) => {
  const withText = render({ paused: null, items: [{ ...item, images }] });
  expect(withText).toContain(`role="img" aria-label="${label}"`);
  expect(withText).toContain("lucide-image");
  expect(withText).toContain(`>${images}<`);
  expect(withText).not.toContain(`>${label}<`);

  const pictureOnly = render({ paused: null, items: [{ ...item, text: "", images }] });
  expect(pictureOnly).toContain(`>${label}<`);
  expect(pictureOnly).not.toContain("lucide-image");
});

it("links a queued message to its sending chat and leaves the person's row unmarked", () => {
  client.setQueryData(queryKeys.sessions.detail("sender"), { workspace_id: "w", title: "Review" });
  client.setQueryData(queryKeys.workspaces.byRepo(SIDEBAR_WORKSPACE_STATE), [
    { workspaces: [{ id: "w", title: "Review" }] },
  ]);
  const html = render({
    paused: null,
    items: [{ ...item, id: "review", origin: { kind: "session", sessionId: "sender" } }, item],
  });
  expect(html).toMatch(/Sent from<\/span>.*?<button[^>]*title="Review"[^>]*>Review<\/button>/s);
  expect(html.match(/Sent from/g)).toHaveLength(1);
});

it("gives the reason its own full-width line on a person's returned row", () => {
  const html = render({ paused: null, items: [{ ...item, reason: "Connection changed." }] });
  expect(html).toMatch(
    /<div class="[^"]*\bgrid [^"]*"><span[^>]*>Review this<\/span><span class="[^"]*col-span-full[^"]*">Connection changed\.<\/span>/
  );
});

it.each([
  ["stopped", "Queue paused. The agent was stopped."],
  ["failed", "Queue paused after an error."],
] as const)("keeps a %s queue on screen until Resume reaches the host", async (paused, reason) => {
  const items = [item];
  const html = render({ paused, items }, false);
  expect(html).toContain(reason);
  expect(html).toContain("Review this");
  expect(html).not.toContain('aria-label="Send to current turn"');
  call.mockResolvedValueOnce({});
  await click("Resume");
  expect(call).toHaveBeenCalledExactlyOnceWith(api.resumeQueuedMessages, { sessionId });
  expect(client.getQueryData(queryKey)).toEqual({ paused, items });
});

it.each(["stopped", "failed", "limit"] as const)(
  "shows a %s pause only while the queue tray has waiting rows",
  (paused) => {
    const empty = render({ paused, items: [] });
    expect(empty).not.toMatch(/Queue paused|>Resume</);
    expect(render({ paused, items: [{ ...item, state: "waiting" }] })).toContain(">Resume<");
    for (const state of ["sending", "steering"] as const) {
      expect(render({ paused, items: [{ ...item, state }] })).not.toMatch(/Queue paused|>Resume</);
    }
  }
);

it("names only a future reset on the paused queue and keeps Resume available", () => {
  const reset = new Date(2026, 10, 24, 5, 10).getTime();
  vi.useFakeTimers({ now: reset - 1 });
  for (const [resetsAt, sentence] of [
    [reset, "Queue paused until 05:10."],
    [reset - 60_000, "Queue paused. A usage limit was reached."],
    [undefined, "Queue paused. A usage limit was reached."],
  ] as const) {
    const html = render({ paused: "limit", limit: { resetsAt, continues: false }, items: [item] });
    expect(html).toContain(sentence);
    expect(html).toContain(">Resume<");
  }
});

it("keeps twenty rows in order with a full preview for truncated text", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    ...item,
    id: String(i),
    text: `Follow-up ${i + 1} ${"long ".repeat(80)}`,
  }));
  const html = render({ paused: null, items }, false);
  expect(html.match(/aria-label="Edit queued message"/g)).toHaveLength(20);
  expect(html.indexOf(items[0].text)).toBeLessThan(html.indexOf(items[19].text));
  expect(html).toContain(`title="${items[19].text}"`);
});

it.each([true, false, "lost reply"] as const)(
  "keeps the restored text and picture after the host removes the row (Remove result %s)",
  async (result) => {
    vi.stubGlobal(
      "FileReader",
      class {
        onload!: (event: { target: { result: string } }) => void;
        async readAsDataURL(blob: Blob) {
          const base64 = Buffer.from(await blob.arrayBuffer()).toString("base64");
          this.onload({ target: { result: `data:${blob.type};base64,${base64}` } });
        }
      }
    );
    sessionComposerActions.setDraft(sessionId, "Typed since");
    render({ paused: null, items: [{ ...item, text: "Original full message", images: 1 }] });
    const content = JSON.stringify([
      { type: "text", text: "Original full message" },
      { type: "image", mimeType: "image/png", data: "AQID" },
    ]);
    const remove = Promise.withResolvers<{ removed: boolean }>();
    call.mockResolvedValueOnce({ content }).mockReturnValueOnce(remove.promise);
    const edit = click("Edit queued message");
    await vi.waitFor(() =>
      expect(call.mock.calls).toEqual([
        [api.queuedMessage, params],
        [api.removeQueuedMessage, params],
      ])
    );
    const draft = () => composerStore(client).getState().pendingContent[sessionId];
    const restored = {
      draft: "Original full message\n\nTyped since",
      imageAttachments: [{ type: "image/png", preview: "data:image/png;base64,AQID" }],
    };
    expect(draft()).toMatchObject(restored);

    const emptyQueue: QueuedMessages = { paused: null, items: [] };
    client.setQueryData(queryKey, emptyQueue);
    if (result === "lost reply") remove.reject(new Error("Connection lost"));
    else remove.resolve({ removed: result });
    await edit;

    expect(client.getQueryData(queryKey)).toEqual(emptyQueue);
    expect(draft()).toMatchObject(restored);
    expect(error.mock.calls).toEqual(result === "lost reply" ? [["Connection lost"]] : []);
    expect(info.mock.calls).toEqual(
      result === false
        ? [["That message already left the queue — a copy was placed in the composer"]]
        : []
    );
  }
);

it("leaves the draft alone when the message has already left the queue", async () => {
  sessionComposerActions.setDraft(sessionId, "Typed since");
  render({ paused: null, items: [item] });
  call.mockResolvedValueOnce({ content: null });
  await click("Edit queued message");
  expect(call).toHaveBeenCalledExactlyOnceWith(api.queuedMessage, params);
  expect(composerStore(client).getState().pendingContent[sessionId]?.draft).toBe("Typed since");
  expect(error).not.toHaveBeenCalled();
});

it("leaves the draft and row alone when Edit's read fails", async () => {
  const data = { paused: null, items: [item] };
  sessionComposerActions.setDraft(sessionId, "Typed since");
  render(data);
  call.mockRejectedValueOnce(new Error("Connection lost"));
  await click("Edit queued message");
  expect(call).toHaveBeenCalledExactlyOnceWith(api.queuedMessage, params);
  expect(client.getQueryData(queryKey)).toEqual(data);
  expect(composerStore(client).getState().pendingContent[sessionId]).toMatchObject({
    draft: "Typed since",
    imageAttachments: [],
  });
  expect(error).toHaveBeenCalledExactlyOnceWith("Connection lost");
});

it("a double click sends the row to the displayed turn once and leaves the host's rows intact", async () => {
  vi.stubGlobal("window", { clearTimeout });
  const data = { paused: null, items: [item] };
  render(data);
  call.mockResolvedValueOnce({ outcome: "steered" });
  await click("Send to current turn");
  await click("Send to current turn", 2);
  call.mockResolvedValueOnce({ removed: true });
  await click("Remove queued message");
  expect(call.mock.calls).toEqual([
    [api.steerQueuedMessage, { sessionId, id: item.id, turnId: "turn-on-screen" }],
    [api.removeQueuedMessage, { sessionId, id: item.id }],
  ]);
  expect(composerStore(client).getState().pendingContent[sessionId]).toBeUndefined();
  expect(client.getQueryData(queryKey)).toEqual(data);
  expect(error).not.toHaveBeenCalled();
  expect(info).not.toHaveBeenCalled();
});

it("uses a refined secondary push button instead of a primary CTA circle", () => {
  const html = render({ paused: null, items: [item, { ...item, id: "second" }] });
  const steerButton = /<button[^>]*aria-label="Send to current turn"[^>]*>.*?<\/button>/s;
  const markup = html.match(steerButton)?.[0] ?? "";
  expect(markup).not.toBe("");
  expect(markup).not.toContain("bg-button-primary");
  expect(markup).not.toContain("text-button-primary-foreground");
  expect(markup).toContain("bg-control-surface");
  expect(markup).toContain("ring-border-strong");
  // Rows must not carry the bare `border` class token (unlayered global.css paints a box stroke).
  const rowClasses = [...html.matchAll(/data-queued-row=""[\s\S]*?<div class="([^"]*)"/g)].map(
    (m) => m[1]
  );
  expect(rowClasses.length).toBeGreaterThan(0);
  for (const cls of rowClasses) expect(cls.split(/\s+/)).not.toContain("border");
  expect(html).toContain("border-border-subtle border-t");
});

it.each([
  ["steered", null],
  ["sent", null],
  ["gone", null],
  ["question", "Answer the open question first"],
  ["plan", "Respond to the open plan first"],
  ["refused", "Couldn't steer the current turn — moved to front to send next"],
  ["queued", "Couldn't steer the current turn — moved to front to send next"],
  ["unconfirmed", "Sent — waiting for confirmation"],
  ["own_turn", "Runs next in its own turn"],
] as const)("surfaces honest feedback for %s steer outcome", async (outcome, message) => {
  render({ paused: null, items: [item] });
  call.mockResolvedValueOnce({ outcome });
  await click("Send to current turn");
  expect(call).toHaveBeenCalledExactlyOnceWith(api.steerQueuedMessage, {
    sessionId,
    id: item.id,
    turnId: "turn-on-screen",
  });
  expect(info.mock.calls).toEqual(message ? [[message]] : []);
  expect(error).not.toHaveBeenCalled();
});

it("prevents concurrent steer clicks while a steer request is in flight", async () => {
  const pending = Promise.withResolvers<{ outcome: "steered" }>();
  call.mockReturnValueOnce(pending.promise);
  render({ paused: null, items: [item] });
  const first = click("Send to current turn");
  const second = click("Send to current turn");
  expect(call).toHaveBeenCalledOnce();
  pending.resolve({ outcome: "steered" });
  await Promise.all([first, second]);
  call.mockResolvedValueOnce({ outcome: "steered" });
  await click("Send to current turn");
  expect(call).toHaveBeenCalledTimes(2);
});

it("renders Next on the first ownTurn row and Move to front on later ownTurn rows", async () => {
  const post1 = {
    id: "post-1",
    text: "Board post 1",
    images: 0,
    state: "waiting",
    ownTurn: true,
  } as const;
  const post2 = {
    id: "post-2",
    text: "Board post 2",
    images: 0,
    state: "waiting",
    ownTurn: true,
  } as const;
  const html = render({
    paused: null,
    items: [{ id: "active", text: "Starting", images: 0, state: "sending" }, post1, post2],
  });
  expect(html).not.toContain('aria-label="Send to current turn"');
  expect(html).toContain(">Next<");
  expect(html).toContain('aria-label="Move to front"');
  expect(button.mock.calls.map(([p]) => p["aria-label"] ?? p.children)).toEqual([
    "Reorder queued message 1",
    "Edit queued message",
    "Remove queued message",
    "Reorder queued message 2",
    "Edit queued message",
    "Remove queued message",
    "Move to front",
  ]);

  const move = Promise.withResolvers<{ moved: boolean }>();
  call.mockReturnValueOnce(move.promise);
  const firstClick = click("Move to front");
  const duplicateClick = click("Move to front");
  expect(call).toHaveBeenCalledExactlyOnceWith(api.moveQueuedMessage, {
    sessionId,
    id: post2.id,
    before: post1.id,
  });
  move.resolve({ moved: true });
  await Promise.all([firstClick, duplicateClick]);
  expect(error).not.toHaveBeenCalled();
});

it("omits steer and ownTurn controls on held waiting rows even when canSteer is true", () => {
  const html = render({
    paused: "stopped",
    items: [
      { ...item, id: "held-normal", held: true },
      { ...item, id: "held-board", ownTurn: true, held: true },
    ],
  });
  expect(html).not.toContain('aria-label="Send to current turn"');
  expect(html).not.toContain('aria-label="Move to front"');
  expect(html).not.toContain(">Next<");
  expect(html).not.toContain(">Paused<");
  expect(html).toContain(">Resume<");
});

it("marks held rows as Paused when mixed with newly queued unheld rows", () => {
  const html = render({
    paused: "stopped",
    items: [
      { ...item, id: "fresh", text: "Fresh follow-up" },
      { ...item, id: "older", text: "Older held item", held: true },
    ],
  });
  expect(html).toContain(">Paused<");
  expect(html).toContain('aria-label="Send to current turn"');
});

it("stops an ask whose waiting row is removed in a bot's chat, and removes any other row", async () => {
  const ask = composeAsk(
    { from: '"checkout:1"', question: "Is the rounding right?", conversation: [] },
    (text) => `  | ${text}`
  );
  const origin = { kind: "session", sessionId: "asker" } as const;
  client.setQueryData(queryKeys.sessions.detail(sessionId), { id: sessionId, bot_id: "reviewer" });
  render({ paused: null, items: [{ ...item, id: "ask-turn", images: 0, text: ask, origin }] });
  call.mockResolvedValue({ stopped: "queued" });
  await click("Remove queued message");
  expect(call).toHaveBeenCalledExactlyOnceWith(api.stopAsk, {
    botSessionId: sessionId,
    botTurnId: "ask-turn",
  });
  // The person's own row in the bot's chat goes as any row does.
  call.mockClear();
  button.mockClear();
  render({ paused: null, items: [item] });
  await click("Remove queued message");
  expect(call).toHaveBeenCalledExactlyOnceWith(api.removeQueuedMessage, params);
});

it("shows the person's words for what Deus writes between a chat and a bot, never its text", () => {
  const origin = { kind: "session", sessionId: "other" } as const;
  const answers = `${ANSWERS_HEADER}\n"Reviewer" answered.`;
  const ask = composeAsk(
    { from: '"checkout:1"', question: "Is the rounding right?", conversation: [] },
    (text) => `  | ${text}`
  );
  const row = (text: string, state: "waiting" | "sending") => ({
    ...item,
    id: `${state}-${text.length}`,
    images: 0,
    text,
    state,
    origin,
  });
  // Deus's words only where they can be Deus's: answers from a bot's chat, an ask in one.
  const chat = (id: string, botId: string | null) =>
    client.setQueryData(queryKeys.sessions.detail(id), { id, bot_id: botId });

  // While it is sent, the answers message is no row at all: no flash, and nothing moves.
  const sending = render({ paused: null, items: [row(answers, "sending")] });
  expect(sending).not.toContain("Deus:");
  expect(sending).not.toContain("data-queued-row");

  chat("other", "reviewer");
  chat(sessionId, "tester");
  button.mockClear();
  const waiting = render({ paused: null, items: [row(answers, "waiting"), row(ask, "waiting")] });
  expect(waiting).not.toContain("Deus:");
  expect(waiting).toContain("Answers from the bots you asked");
  expect(waiting).toContain("Is the rounding right?");
  // Deus's words are not the person's to edit; they can still be removed.
  const labels = button.mock.calls.map(([props]) => props["aria-label"]);
  expect(labels.filter((label) => label === "Remove queued message")).toHaveLength(2);
  expect(labels).not.toContain("Edit queued message");

  // From an ordinary chat, into an ordinary chat: the agent's own text, with its Edit.
  chat("other", null);
  chat(sessionId, null);
  button.mockClear();
  const plain = render({ paused: null, items: [row(answers, "waiting"), row(ask, "waiting")] });
  expect(plain).toContain("Deus:");
  expect(plain).not.toContain("Answers from the bots you asked");
  expect(plain).toContain("the agent of the chat");
  expect(button.mock.calls.map(([props]) => props["aria-label"])).toContain("Edit queued message");

  // Anyone else's message keeps its own words and its Edit.
  button.mockClear();
  expect(render({ paused: null, items: [{ ...item, text: answers }] })).toContain("Deus:");
  expect(button.mock.calls.map(([props]) => props["aria-label"])).toContain("Edit queued message");
});
