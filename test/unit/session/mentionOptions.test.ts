import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { mentionValue, type MentionOption } from "@/features/session/hooks/useFileMention";
import { FileMentionPopover } from "@/features/session/ui/FileMentionPopover";

const bot: MentionOption = {
  kind: "bot",
  bot: {
    slug: "reviewer",
    name: "Reviewer",
    role: "Reads.",
    mark: "eye:green",
    harness: "claude-code",
  },
};
const file: MentionOption = {
  kind: "file",
  file: { path: "src/app.ts", name: "app.ts", score: 1 },
};

it("lists one set of options, bots first, with one selection and one id per option", () => {
  expect([bot, file].map(mentionValue)).toEqual(["bot:reviewer", "src/app.ts"]);
  const html = renderToStaticMarkup(
    createElement(FileMentionPopover, {
      listId: "list",
      optionId: (option) => `list-${mentionValue(option)}`,
      options: [bot, file],
      selected: file,
      loading: false,
      query: "",
      onSelect: () => {},
      modelLists: [],
    })
  );
  expect(html.indexOf("Reviewer")).toBeLessThan(html.indexOf("app.ts"));
  expect(html).toMatch(/id="list-bot:reviewer" aria-selected="false"/);
  expect(html).toMatch(/id="list-src\/app.ts" aria-selected="true"/);
  expect(html).toContain("Claude Code");
});
