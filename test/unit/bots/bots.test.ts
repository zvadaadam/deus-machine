import { expect, it } from "vitest";
import type { BotAskRow } from "@shared/api/bots";
import { whoAnswered, type BotAskState } from "@shared/bots";
import { asksBy } from "@/features/bots/api";
import { mentionSegments } from "@/features/bots/mentions";
import { createPendingTab, reconcileLive } from "@/app/layouts/chatTabsSync";
import { filterByPlace } from "@/features/sidebar/lib/location";
import { isTabVisible, tabsFor } from "@/features/workspace-tabs/registry";

const reviewer = { slug: "reviewer", name: "Reviewer", mark: "eye:green" };
const tester = { slug: "tester", name: "Tester", mark: "flask:amber" };

it("matches whole tags of the person's bots only", () => {
  const bots = [reviewer, tester];
  expect(mentionSegments("@reviewer, and @Tester!", bots)).toEqual([
    reviewer,
    ", and ",
    tester,
    "!",
  ]);
  expect(mentionSegments("Ask @Reviewer", bots)).toEqual(["Ask ", reviewer]);
  for (const text of ["@Reviewer's view", "ops@Reviewer.com", "@Reviewers", "no tags"])
    expect(mentionSegments(text, bots)).toEqual([text]);
  expect(mentionSegments("@Reviewer", [])).toEqual(["@Reviewer"]);
  // A tag the pattern's case folding matches but no bot's name answers to stays text.
  const sigma = { slug: "sigma", name: "Σ", mark: "eye:green" };
  expect(mentionSegments("Ask @ς", [sigma])).toEqual(["Ask @ς"]);
  // A longer name wins over its own start.
  const pro = { slug: "pro", name: "Reviewer Pro", mark: "eye:green" };
  expect(mentionSegments("@Reviewer Pro, then @Reviewer", [reviewer, pro])).toEqual([
    pro,
    ", then ",
    reviewer,
  ]);
});

it("says who answered, one wording per state", () => {
  const one = (state: BotAskState) => whoAnswered([{ name: "Reviewer", state }]);
  const two = (state: BotAskState) =>
    whoAnswered([
      { name: "Reviewer", state },
      { name: "Tester", state },
    ]);
  expect(
    (["answered", "failed", "stopped", "limited", "interrupted", "working"] as const).map(
      (state) => [one(state), two(state)]
    )
  ).toEqual([
    ["Reviewer answered.", "Reviewer and Tester answered."],
    ["Reviewer failed.", "Reviewer and Tester failed."],
    ["Reviewer was stopped.", "Reviewer and Tester were stopped."],
    ["Reviewer is at its usage limit.", "Reviewer and Tester are at their usage limit."],
    ["Reviewer did not answer.", "Reviewer and Tester did not answer."],
    ["Reviewer is still working.", "Reviewer and Tester are still working."],
  ]);
  expect(one("waiting")).toBe(one("working"));
  expect(
    whoAnswered([
      { name: "Reviewer", state: "answered" },
      { name: "Docs", state: "stopped" },
      { name: "Tester", state: "answered" },
    ])
  ).toBe("Reviewer and Tester answered. Docs was stopped.");
});

it("groups a chat's asks by the turn that asked or carried them", () => {
  const ask = (turnId: string, askerTurnId: string, answersTurnId: string | null) =>
    ({ turnId, askerTurnId, answersTurnId }) as BotAskRow;
  const asks = [ask("a", "t1", "x"), ask("b", "t1", null), ask("c", "t2", "x")];
  expect(asksBy(undefined, "askerTurnId")).toBeUndefined();
  expect(asksBy(asks, "askerTurnId")).toEqual(
    new Map([
      ["t1", [asks[0], asks[1]]],
      ["t2", [asks[2]]],
    ])
  );
  expect(asksBy(asks, "answersTurnId")).toEqual(new Map([["x", [asks[0], asks[2]]]]));
});

it("opens a home's chat as a tab, never a seat's, and lists no home as a project", () => {
  const chat = (id: string, workspace_kind: "home" | "worktree", bot_id: string | null) =>
    ({
      id,
      workspace_id: "w",
      agent_harness: "claude-code",
      message_count: 1,
      status: "idle",
      bot_id,
      workspace_kind,
    }) as never;
  const opened = reconcileLive(
    { tabs: [createPendingTab()], closed: [] },
    [chat("home", "home", "reviewer"), chat("seat", "worktree", "reviewer")],
    new Set()
  );
  expect(opened.tabs.map((tab) => ("sessionId" in tab ? tab.sessionId : tab.kind))).toEqual([
    "home",
  ]);
  const group = (repo_id: string, bots?: true) =>
    ({
      repo_id,
      repo_name: repo_id,
      sort_order: 0,
      has_folder: true,
      workspaces: [],
      bots,
    }) as never;
  expect(
    filterByPlace(
      [group("repo"), group("Bots", true)],
      { location: "local" } as never,
      undefined
    ).map((g) => g.repo_id)
  ).toEqual(["repo"]);
});

it("gives a bot's home Files and Terminal only", () => {
  const home = tabsFor({ kind: "home" });
  expect(
    ["files", "terminal", "changes", "browser", "device", "config"].map((tab) =>
      isTabVisible(tab as never, home)
    )
  ).toEqual([true, true, false, false, false, false]);
  expect(isTabVisible("changes", tabsFor({ kind: "worktree" }))).toBe(true);
});
