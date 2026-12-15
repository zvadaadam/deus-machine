import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import Database from "better-sqlite3";
import { afterAll, expect, it } from "vitest";
import { boardQuestionTitle } from "@shared/board-mentions";
import { mentionCandidateSql } from "@shared/schema";
import { boardMentions } from "../../../apps/web/src/features/board/mentions";

const db = new Database(":memory:");
const prefilter = db.prepare<[string], { candidate: number }>(
  `SELECT ${mentionCandidateSql("q.body")} AS candidate FROM (SELECT ? AS body) q`
);
afterAll(() => db.close());

// Body, rendered mention, SQL candidate (the prefilter may admit ordinary prose).
it.each([
  ["Can @you check?", true, true],
  ["First line\n@you", true, true],
  ["Hi, (@you)!", true, true],
  ["**@You**", true, true],
  ["&#64;you", true, true],
  ["&#x40;you", true, true],
  ["&commat;you", true, true],
  ["@&#121;ou", true, true],
  ["\\@you", true, true],
  ["Blue &amp; green", false, false],
  ["All checks passed", false, false],
  ["@your call", false, true],
  ["a@you.org", false, true],
  ["Keep `@you` literal", false, true],
  ["~~~md\n@you\n~~~", false, true],
  ["```js\na && b;\n```", false, false],
  ["[@you](report.md)", false, true],
  ["[report](@you)", false, true],
  ["![@you](image.png)", false, true],
  ["[@you][report]\n\n[report]: report.md", false, true],
  ["https://example.org/?q=@you", false, true],
] as const)("agrees on whether %j mentions the person", (body, expected, candidate) => {
  const html = renderToStaticMarkup(
    createElement(Markdown, { remarkPlugins: [remarkGfm, boardMentions("Ada")] }, body)
  );
  expect(Boolean(prefilter.get(body)?.candidate)).toBe(candidate);
  expect(html.includes("@Ada")).toBe(expected);
  expect(boardQuestionTitle(body) !== undefined).toBe(expected);
});

it.each([
  ["**Draft ready**\n@You, use **blue** or [red](theme.md)?\n1. Blue\n2. Red", "use blue or red?"],
  ["Keep `@you` literal\n\n&#64;you — ship `v2`?", "ship v2?"],
  ["@you\n\nWhich cover?", "Which cover?"],
  ["@you", ""],
])("labels a question with the line asking it in %j", (body, title) => {
  expect(boardQuestionTitle(body)).toBe(title);
});
