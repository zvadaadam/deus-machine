import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@shared/api";
import { call } from "@/platform/ws";
import { useBots } from "@/features/bots/api";
import { AskLine } from "@/features/bots/BotLines";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import type { ToolPart } from "@shared/protocol-types";
import { afterEach, expect, it, vi } from "vitest";
import type { BotAskRow } from "@shared/api/bots";
import { queryKeys } from "@/shared/api/queryKeys";
import { useComposerBots } from "@/features/bots/useComposerBots";
import { BotAsksTray } from "@/features/bots/BotAsksTray";
import { AskBotToolRenderer } from "@/features/session/ui/tools/renderers/AskBotToolRenderer";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionProvider } from "@/features/session/context";

const focus = vi.hoisted(() => new Set<() => void>());
vi.mock("@/shared/hooks/useQuerySubscription", () => ({ useQuerySubscription: vi.fn() }));
vi.mock("@/platform/ws", () => ({ call: vi.fn() }));
// The window coming back, as the platform says it: a desktop window's focus, a tab's visibility.
vi.mock("@/platform/native/window", async (original) => ({
  ...(await original<typeof import("@/platform/native/window")>()),
  onFocus: (listener: () => void) => {
    focus.add(listener);
    return () => focus.delete(listener);
  },
}));

const client = new QueryClient();
afterEach(() => client.clear());

const render = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null, node))
  );

it("reads the bots again when the window comes back: BOT.md is edited in another app", async () => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  const read = vi
    .mocked(call)
    .mockResolvedValue({ folder: "/bots", bots: [], skipped: [] } as never);
  client.setQueryData(queryKeys.settings.all, { bots: true });
  function Bots() {
    useBots();
    return null;
  }
  try {
    await act(async () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(Bots)))
    );
    const reads = () => read.mock.calls.filter(([op]) => op === api.bots).length;
    const before = reads();
    await act(async () => {
      for (const listener of focus) listener();
    });
    expect(reads()).toBe(before + 1);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows no tray of asks once Bots is off, though their read is cached", () => {
  const ask = {
    bot: { slug: "reviewer", name: "Reviewer", mark: "eye:green" },
    chat: { sessionId: "bot-chat", workspaceId: "w", workspace: "checkout" },
    botTurnId: "t",
    askerTurnId: "a",
    answersTurnId: null,
    state: "working",
    startedAt: null,
  } satisfies BotAskRow;
  client.setQueryData(queryKeys.sessions.chatBots("chat"), { canAsk: true, asks: [ask] });
  function Composer() {
    const bots = useComposerBots({ sessionId: "chat", local: true, chat: null });
    return createElement("div", null, bots.waiting ? "waiting" : "none", bots.tray);
  }
  client.setQueryData(queryKeys.settings.all, { bots: true });
  expect(render(createElement(Composer))).toContain("Reviewer");
  client.setQueryData(queryKeys.settings.all, { bots: false });
  const off = render(createElement(Composer));
  expect(off).toContain("none");
  expect(off).not.toContain("Reviewer");
});

it("says why a refused ask_bot call was refused while its card is closed", () => {
  const html = render(
    createElement(SessionProvider, {
      sessionId: "chat",
      sessionStatus: "idle",
      subagentMessages: new Map(),
      children: createElement(AskBotToolRenderer, {
        toolUse: { id: "ask", name: "ask_bot", input: { query: "select:ask_bot" } },
        toolResult: {
          tool_use_id: "ask",
          is_error: true,
          content: "ask_bot takes bot and message. Its schema follows.",
        },
        isLoading: false,
      } as never),
    })
  );
  expect(html).toContain("ask_bot takes bot and message.");
  expect(html).not.toContain("Its schema follows.");
});

it("names the bot of Codex's calls, whose input is under `arguments`", () => {
  const codex = (tool: string, args: Record<string, string>) =>
    ({
      type: "tool",
      id: `call-${tool}`,
      sessionId: "chat",
      messageId: "m",
      toolCallId: `call-${tool}`,
      kind: "other",
      toolName: `${DEUS_TOOLS_SERVER}.${tool}`,
      mcp: { server: DEUS_TOOLS_SERVER, tool },
      state: {
        status: "completed",
        input: { arguments: args },
        output: "",
        time: { start: 1, end: 2 },
      },
    }) as ToolPart;
  const asked = render(
    createElement(AskLine, { parts: [codex("ask_bot", { bot: "Reviewer", message: "Look." })] })
  );
  expect(asked).toContain(">Reviewer<");
});

it("heads a tray with no bot working by how many are done, however they ended", () => {
  const ask = (botTurnId: string, state: BotAskRow["state"]) =>
    ({
      bot: { slug: "reviewer", name: "Reviewer", mark: "eye:green" },
      chat: { sessionId: "bot-chat", workspaceId: "w", workspace: "checkout" },
      botTurnId,
      askerTurnId: "a",
      answersTurnId: null,
      state,
      startedAt: null,
    }) satisfies BotAskRow;
  expect(render(createElement(BotAsksTray, { asks: [ask("t", "stopped")] }))).toContain(
    "1 bot done"
  );
  expect(
    render(createElement(BotAsksTray, { asks: [ask("t", "answered"), ask("u", "failed")] }))
  ).toContain("2 bots done");
});
