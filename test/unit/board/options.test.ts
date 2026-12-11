import { expect, it } from "vitest";
import { boardOptions } from "@/features/board/options";

it.each([
  ["1. One\n2. Two", ["One", "Two"]],
  ["1) One\n2) Two\n3) Three\n4) Four\n5) Five", ["One", "Two", "Three", "Four", "Five"]],
  ["1. One", []],
  ["```md\n1. One\n2. Two\n```", []],
  ["~~~~\n1. One\n2. Two\n~~~\n3. Still code", []],
  ["1. Lone\n\n1. **One**\n2. `Two`", ["**One**", "`Two`"]],
] as const)("recognizes consecutive options in %j", (body, choices) => {
  expect(boardOptions(body)?.options.map((o) => o.text) ?? []).toEqual(choices);
});

it.each([
  "1. Deploy now\n2. Wait\n   until the checks pass",
  "1. Review the changes\n   - Check the logs\n2. Deploy now\n3. Stop",
  "1. Approve\n2. Wait\n3. Run this\n   ```sh\n   check\n   ```",
  "1. Approve\n2. Wait\nuntil the checks pass",
])("keeps the whole run as Markdown when an option spans multiple lines in %j", (body) => {
  expect(boardOptions(body)).toBeNull();
});

it("keeps the text on either side and picks the last valid numbered run after @you", () => {
  const before = "@you Summary:\n1. Check the logs\n2. File the report\n\nChoose a shipment.";
  const after = "\nEverything else continues.";
  expect(boardOptions([before, "1) Retail", "2) Bulk", after].join("\n"))).toEqual({
    before,
    references: "",
    after,
    options: [
      { number: "1", text: "Retail" },
      { number: "2", text: "Bulk" },
    ],
  });
});

it("keeps reference definitions available to the question text and the option labels", () => {
  const definition = "[report]: .context/report.md";
  const choices = boardOptions(
    `@you Read [the report][report].\n1. Keep **[it][report]**\n2. Drop it\n\n${definition}`
  );
  expect(choices?.references).toContain(definition);
});

it("skips an earlier multi-line numbered summary list and picks the valid decision list below", () => {
  const body = [
    "Completed work:",
    "1. **PR #514 (`jupiter`):**",
    "   - 4-step onboarding & inline clone",
    "2. **PR #515 (`phobos`):**",
    "   - Reliability & playtest fixes",
    "",
    "@you Pick next step:",
    "1. **(Recommended)** Squash-merge both PRs",
    "2. Hold PR #514 open for review",
  ].join("\n");

  const parsed = boardOptions(body);
  expect(parsed?.options).toEqual([
    { number: "1", text: "**(Recommended)** Squash-merge both PRs" },
    { number: "2", text: "Hold PR #514 open for review" },
  ]);
  expect(parsed?.before).toContain("PR #514");
  expect(parsed?.before).toContain("@you Pick next step:");
  expect(parsed?.after).toBe("");
});

it("prefers the valid single-line list appearing after @you when an earlier valid numbered list precedes @you", () => {
  const body = [
    "Done:",
    "1. Built artifact storage",
    "2. Added sandboxed modal",
    "",
    "@you Ready to ship?",
    "1. Merge now",
    "2. Polish mobile sheet first",
  ].join("\n");

  expect(boardOptions(body)?.options).toEqual([
    { number: "1", text: "Merge now" },
    { number: "2", text: "Polish mobile sheet first" },
  ]);
});

it("ignores @you inside code blocks and still picks the last valid list", () => {
  const body = [
    "1. Summary A",
    "2. Summary B",
    "",
    "```md",
    "@you example mention",
    "```",
    "",
    "1. Option A",
    "2. Option B",
  ].join("\n");

  expect(boardOptions(body)?.options).toEqual([
    { number: "1", text: "Option A" },
    { number: "2", text: "Option B" },
  ]);
});

it("still returns null when all numbered lists in a decision post are multi-line", () => {
  const body = [
    "@you Choose an approach:",
    "1. **(Recommended)** Full migration",
    "   - Rewrites schema and adapters",
    "2. Keep legacy compatibility layer",
    "   - Leaves dual write paths",
  ].join("\n");

  expect(boardOptions(body)).toBeNull();
});

it("does not flatten adjacent delimiter-switched lists (1. followed by 1))", () => {
  const body = ["1. Summary note", "1) Ship now", "2) Hold"].join("\n");
  expect(boardOptions(body)?.options).toEqual([
    { number: "1", text: "Ship now" },
    { number: "2", text: "Hold" },
  ]);
});

it("ignores @you inside a list item when locating the prose mention line", () => {
  const body = [
    "@you Choose next step:",
    "1. Wait for @you to confirm",
    "2. Merge immediately",
  ].join("\n");
  expect(boardOptions(body)?.options).toEqual([
    { number: "1", text: "Wait for @you to confirm" },
    { number: "2", text: "Merge immediately" },
  ]);
});
