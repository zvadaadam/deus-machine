import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CoordinatorModelField, inPickerOrder, WorkerModels } from "@/features/board/BoardModels";
import { fewWorkers } from "@/features/board/sidebar";

vi.mock("@/assets/agents", () => ({ getAgentLogo: () => null }));
// Renders the open list. The board journey opens it for real.
vi.mock("@/components/ui/popover", async (original) => ({
  ...(await original<typeof import("@/components/ui/popover")>()),
  PopoverContent: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
}));

const model = (id: string, label: string) => ({
  id,
  harness: "claude-code",
  label,
  isDefault: id === "sonnet",
  thinking: { levels: [] },
});
const lists = [
  { harness: "claude-code", models: [model("opus", "Opus"), model("sonnet", "Sonnet")] },
];
const workers = (selected: string[], { keepOne = false, unanswered = "" } = {}) => {
  const html = renderToStaticMarkup(
    createElement(WorkerModels, {
      labelledBy: "workers",
      lists: lists.map((list) => ({
        ...list,
        ...(unanswered && { unanswered: unanswered as "pending" }),
      })),
      selected,
      keepOne,
      onChange: () => {},
    })
  );
  const buttons = [...html.matchAll(/<button[^>]*aria-label="Remove ([^"]*)"[^>]*>/g)];
  return {
    html,
    rows: buttons.map(([, label]) => label),
    removable: buttons.filter(([tag]) => !/\binvisible\b/.test(tag)).length,
    offered: [...html.matchAll(/role="option"[^>]*><span[^>]*>([^<]*)/g)].map(([, label]) => label),
    canAdd: html.includes("Add model"),
  };
};

it("gives each pick a row, in the picker's order, and offers only the others", () => {
  const { rows, offered, html } = workers(["claude-code:sonnet"]);
  expect(rows).toEqual(["Sonnet"]);
  expect(offered).toEqual(["Opus"]);
  expect(html).not.toContain("No longer available");
  expect(workers(["claude-code:sonnet", "claude-code:opus"]).rows).toEqual(["Opus", "Sonnet"]);
});

it("keeps the row of a picked model its list dropped, and says so", () => {
  const { rows, html } = workers([
    "codex-app-server:gone",
    "claude-code:retired",
    "claude-code:sonnet",
  ]);
  // One whose CLI is missing altogether goes by its raw value.
  expect(rows).toEqual(["Sonnet", "codex-app-server:gone", "retired"]);
  expect(html.match(/No longer available/g)).toHaveLength(2);
});

it("says it on the coordinator's pick too, but not before the lists have answered", () => {
  const field = (value: string, unanswered?: "pending") =>
    renderToStaticMarkup(
      createElement(CoordinatorModelField, {
        id: "model",
        lists: lists.map((list) => ({ ...list, unanswered })),
        value,
        onChange: () => {},
      })
    );
  expect(field("claude-code:retired")).toContain("No longer available");
  // One whose CLI is missing altogether goes by its raw value here as well.
  expect(field("codex-app-server:gone")).toMatch(/>codex-app-server:gone<.*No longer available/);
  expect(field("claude-code:retired", "pending")).not.toContain("No longer available");
  expect(field("claude-code:sonnet")).not.toContain("No longer available");
});

it("keeps the last worker only where one must stay", () => {
  expect(workers(["claude-code:sonnet"], { keepOne: true }).removable).toBe(0);
  expect(workers(["claude-code:sonnet"]).removable).toBe(1);
  expect(workers(["claude-code:sonnet", "claude-code:retired"], { keepOne: true }).removable).toBe(
    2
  );
});

it("keeps the workspace on screen and the waiting ones among the sidebar's three, in place", () => {
  const few = (...pinned: string[]) =>
    fewWorkers([..."abcdef"], (id) => pinned.includes(id)).join("");
  expect(few()).toBe("abc");
  expect(few("b")).toBe("abc");
  expect(few("f")).toBe("abf");
  expect(few("c", "d", "e", "f")).toBe("cdef");
});

it("sends the workers in the picker's order, one it no longer lists last", () => {
  expect(
    inPickerOrder(lists, ["claude-code:retired", "claude-code:sonnet", "claude-code:opus"])
  ).toEqual(["claude-code:opus", "claude-code:sonnet", "claude-code:retired"]);
});

it("offers nothing before the lists answer, and has no Add row once every model is picked", () => {
  const reading = workers(["claude-code:sonnet"], { unanswered: "pending" });
  expect(reading.html).toContain("Reading models…");
  expect(reading.offered).toEqual([]);
  // A saved pick is still named meanwhile.
  expect(reading.rows).toEqual(["Sonnet"]);
  const both = ["claude-code:opus", "claude-code:sonnet"];
  expect(workers(both, { unanswered: "pending" }).canAdd).toBe(true);
  expect(workers(both).canAdd).toBe(false);
  expect(workers([]).offered).toEqual(["Opus", "Sonnet"]);
});
