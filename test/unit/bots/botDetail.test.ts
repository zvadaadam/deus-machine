// Customize → Bots: one folder's page, for a bot, a bot that needs a model, and a skipped folder.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { BotDetail as Detail } from "@shared/api/bots";
import type { Bot } from "@shared/bots";
import { BotDetail } from "@/features/customize/ui/BotDetail";
import { queryKeys } from "@/shared/api/queryKeys";

vi.mock("@/platform/ws", () => ({ call: vi.fn() }));
vi.mock("@/shared/hooks/useQuerySubscription", () => ({ useQuerySubscription: vi.fn() }));

const client = new QueryClient();
afterEach(() => client.clear());

const reviewer: Bot = {
  slug: "reviewer",
  name: "Reviewer",
  role: "Second opinions.",
  mark: "eye:green",
  harness: "claude-code",
  model: "claude-sonnet-4-6",
};
const made = "---\nname: Reviewer\nagent: claude-code\n---\nRead the changes before you judge.\n";
const detail: Detail = {
  folder: "/Users/me/Library/Application Support/com.deus.app/bots/reviewer",
  file: { text: made, size: made.length, cut: false },
  notes: [{ path: "style.md", text: "Cents, not floats.\n", size: 19, cut: false }],
  moreNotes: false,
  history: [
    {
      hash: "a".repeat(40),
      at: Date.now() - 2 * 3600_000,
      message: "Reviewer in checkout",
      files: ["memory/style.md"],
      added: 1,
      removed: 0,
    },
  ],
};

/** The page as the bots read and the folder's read stand in the cache. */
function render(props: { slug: string; bot?: Bot; skipped?: string }, read: Detail = detail) {
  client.setQueryData(queryKeys.settings.all, { bots: true });
  client.setQueryData(queryKeys.bots, { folder: "/bots", bots: [], skipped: [] });
  const arrived = client.getQueryState(queryKeys.bots)!.dataUpdatedAt;
  client.setQueryData(queryKeys.botDetail(props.slug, arrived), read);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(BotDetail, { ...props, trail: [{ label: "Customize" }], onBack: vi.fn() })
    )
  );
}
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

it("shows who a bot is, its brief without the frontmatter, its notes and its history", () => {
  const page = text(render({ slug: "reviewer", bot: reviewer }));
  expect(page).toContain("Reviewer");
  expect(page).toContain("Ready");
  expect(page).toContain("Claude Code");
  expect(page).toContain("Read the changes before you judge.");
  expect(page).not.toContain("agent: claude-code");
  expect(page).toContain("style.md");
  expect(page).toContain("19 B");
  expect(page).toContain("Reviewer in checkout");
  expect(page).toContain("memory/style.md");
  expect(page).toContain("2h ago");
  expect(page).toContain("~/Library/Application Support/com.deus.app/bots/reviewer");
  expect(page).not.toContain("Deus skips this folder");
});

it("says what a bot whose agent has no default model needs", () => {
  const page = text(
    render({ slug: "reviewer", bot: { ...reviewer, harness: "gemini", model: undefined } })
  );
  expect(page).toContain("Needs a model");
  expect(page).toContain("It needs a model line in its BOT.md: Gemini has no default one.");
});

it("shows a skipped folder's BOT.md as written, and why Deus skips it", () => {
  const broken = "---\nname: [Reviewer\n---\nBrief.\n";
  const page = text(
    render(
      { slug: "broken", skipped: "its frontmatter is not valid YAML" },
      { ...detail, file: { text: broken, size: broken.length, cut: false }, notes: [], history: [] }
    )
  );
  expect(page).toContain("broken");
  expect(page).toContain("Skipped");
  expect(page).toContain("Deus skips this folder: its frontmatter is not valid YAML.");
  expect(page).toContain("name: [Reviewer");
  expect(page).toContain("No notes yet.");
  expect(page).toContain("No changes yet.");
});
