import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { BotAskRow } from "@shared/api/bots";
import { queryKeys } from "@/shared/api/queryKeys";
import { useComposerBots } from "@/features/bots/useComposerBots";
import { AskBotToolRenderer } from "@/features/session/ui/tools/renderers/AskBotToolRenderer";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionProvider } from "@/features/session/context";

vi.mock("@/shared/hooks/useQuerySubscription", () => ({ useQuerySubscription: vi.fn() }));
vi.mock("@/platform/ws", () => ({ call: vi.fn() }));

const client = new QueryClient();
afterEach(() => client.clear());

const render = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null, node))
  );

it("shows no tray of asks once Bots is off, though their read is cached", () => {
  const ask = {
    bot: { slug: "reviewer", name: "Reviewer", mark: "eye:green" },
    seat: { sessionId: "seat", workspaceId: "w", workspace: "checkout" },
    turnId: "t",
    askerTurnId: "a",
    answersTurnId: null,
    state: "working",
    startedAt: null,
  } satisfies BotAskRow;
  client.setQueryData(queryKeys.sessions.chatBots("chat"), { canAsk: true, asks: [ask] });
  function Composer() {
    const bots = useComposerBots({ sessionId: "chat", local: true, chat: null, atHome: false });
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
