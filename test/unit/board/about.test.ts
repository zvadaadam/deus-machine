import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { BoardDetail } from "@shared/boards";
import { BoardAbout } from "@/features/board/BoardAbout";

vi.mock("@/platform/ws/useRuntimeClient", () => ({ useRuntimeClient: () => ({}) }));
vi.mock("@/assets/agents", () => ({ getAgentLogo: () => null }));
vi.stubGlobal("window", { location: new URL("http://localhost:1420/s/local/b/board-1") });

const board: BoardDetail = {
  id: "board-1",
  name: "Release desk",
  workspace_id: "lead",
  coordinator_name: "Lead",
  project_name: "Studio",
  last_seq: 4,
  waiting: 0,
  delivery_session_id: "chat-1",
  delivery_title: "Release room",
  delivery_chat: 3,
  delivery_harness: "claude-code",
  read_only: null,
  workspaces: {
    mobile: { name: "Mobile verification", archived: false },
    old: { name: "Old branch", archived: true },
  },
};

function about(changes: Partial<BoardDetail> = {}) {
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(BoardAbout, {
        board: { ...board, ...changes },
        overThread: false,
        mobile: false,
        onClose: () => {},
      })
    )
  );
  const text = html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
  return { html, text };
}

it("names the coordinator, the chat your messages go to by its tab name, and each workspace", () => {
  const { html, text } = about();
  expect(text).toContain("|# release-desk|Studio|Rename|");
  expect(text).toContain("|Coordinator|Lead|");
  expect(text).toContain("|Your messages go to|Release room|");
  expect(html).toContain('href="http://localhost:1420/s/local/w/lead?session=chat-1"');
  expect(text).toContain("|Workspaces|2|Mobile verification|");
  expect(text).toContain("|Old branch|Archived|");
  expect(html).toMatch(/<button type="button" disabled=""[^>]*>.*Old branch/);
  expect(about({ workspaces: {} }).text).not.toContain("Workspaces");
});

it("names an untitled chat by its agent and number, and leaves the row out without a chat", () => {
  expect(about({ delivery_title: null }).text).toContain("|Your messages go to|Claude Code #3|");
  expect(about({ delivery_session_id: null, delivery_title: null }).text).not.toContain(
    "Your messages go to"
  );
});

it("gives a read-only board's reason, with nothing to rename, write to or answer", () => {
  const question = { thread: 1, seq: 1, title: "Which build?", created_at: "2026-03-01" };
  const { html, text } = about({
    read_only: "archived",
    coordinator_model: "claude-code:sonnet",
    worker_models: ["claude-code:sonnet"],
    questions: [{ ...question, about_workspace_id: "mobile" }],
  });
  expect(text).toContain("The coordinator workspace is archived.");
  expect(text).not.toMatch(/Your messages go to|Rename|your next message|for each new worker/);
  expect(html).not.toMatch(/href=|question/);
  // Its models can be read and not changed: every control sits in a disabled fieldset.
  const models = html.match(/<fieldset disabled="".*?<\/fieldset>/g)!;
  expect(models[0]).toContain('aria-label="Coordinator model, Sonnet');
  expect(models[1]).toMatch(/role="group".*>Sonnet[^<]*<.*Add model/);
  expect(html).not.toContain("inert");
  expect(about({ coordinator_model: "claude-code:sonnet" }).html).not.toContain(
    "<fieldset disabled"
  );
});

it("keeps up to six workspaces in view, and past that the first few and those with a question", () => {
  const named = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`w${i}`, { name: `Work ${i}`, archived: false }])
    );
  const question = { thread: 1, title: "Which build?", created_at: "2026-03-01" };
  const questions = [
    { ...question, seq: 1, about_workspace_id: "w6" },
    { ...question, seq: 2, about_workspace_id: "w6" },
    { ...question, seq: 3, about_workspace_id: null },
  ];
  const listed = (html: string) => [...html.matchAll(/>Work (\d)</g)].map(([, i]) => i).join("");
  const six = about({ workspaces: named(6), questions });
  expect(listed(six.html)).toBe("012345");
  expect(six.text).not.toContain("Show all");
  const seven = about({ workspaces: named(7), questions });
  expect(listed(seven.html)).toBe("016");
  expect(seven.html).toContain('aria-label="2 questions waiting"');
  expect(seven.html).toMatch(/aria-expanded="false"[^>]*>Show all 7</);
});
