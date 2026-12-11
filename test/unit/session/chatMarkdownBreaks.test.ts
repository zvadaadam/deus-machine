import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChatMarkdown, MarkdownRenderer } from "@/components/markdown";
import { SessionProvider } from "@/features/session/context";
import { TextBlock } from "@/features/session/ui/blocks/TextBlock";

vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));
// Highlighting reads the theme; the code's text is what this test reads.
vi.mock("@/components/markdown/ShikiCodeBlock", async () => {
  const { createElement } = await import("react");
  return { ShikiCodeBlock: ({ code }: { code: string }) => createElement("code", null, code) };
});

const reply = [
  "1",
  "2",
  "3",
  "",
  "```ts",
  "const a = 1;",
  "const b = 2;",
  "```",
  "",
  "- one",
  "- two",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
].join("\n");

const chat = renderToStaticMarkup(createElement(ChatMarkdown, { children: reply }));

it("chat: a single newline is a line break", () => {
  expect(chat).toContain("<p>1<br/>\n2<br/>\n3</p>");
});

it("chat: no stylesheet rule hides those breaks", () => {
  const css = readFileSync(new URL("../../../apps/web/src/global.css", import.meta.url), "utf8");
  expect(css).not.toMatch(/\.markdown-content[^{,]*\bbr\s*\{[^}]*display:\s*none/);
});

it("chat: code blocks, lists and tables are unchanged", () => {
  const code = chat.match(/<pre[\s\S]*?<\/pre>/)?.[0] ?? "";
  expect(code).toContain("const a = 1;");
  expect(code).not.toContain("<br");
  expect(chat).toMatch(/<ul>\s*<li>one<\/li>\s*<li>two<\/li>\s*<\/ul>/);
  expect(chat).toMatch(/<td>1<\/td>\s*<td>2<\/td>/);
  expect(chat.match(/<br\/>/g)).toHaveLength(2);
});

it("documents keep CommonMark's soft breaks", () => {
  const doc = renderToStaticMarkup(createElement(MarkdownRenderer, { children: "1\n2\n3" }));
  expect(doc).toContain("<p>1\n2\n3</p>");
});

function bubble(text: string) {
  return renderToStaticMarkup(
    createElement(SessionProvider, {
      sessionId: "chat",
      sessionStatus: "idle",
      workspaceId: "worker",
      subagentMessages: new Map(),
      children: createElement(TextBlock, { block: text, role: "user" }),
    })
  );
}

it("a delivered board post renders its Markdown in the person's bubble", () => {
  const html = bubble(
    "From #release · thread 1 “Ready”\n\nThe notes are ready.\n[release-notes.md](.context/report.md)"
  );
  expect(html).toMatch(/<button\b[^>]*type="button"[^>]*title="Open \.context\/report\.md"/);
  expect(html).toContain("release-notes.md");
  expect(html).not.toContain("<a ");
  expect(html).not.toContain('href=".context/report.md"');
  expect(html).not.toContain("[release-notes.md]");
  expect(html).toContain("The notes are ready.<br/>");
});

it("renders resolved chat file links as buttons and keeps external URLs as anchors", () => {
  const html = renderToStaticMarkup(
    createElement(SessionProvider, {
      sessionId: "chat",
      sessionStatus: "idle",
      workspaceId: "worker",
      subagentMessages: new Map(),
      children: createElement(TextBlock, {
        block:
          "Check [index.ts](src/index.ts), [preview.html](preview.html), and [Docs](https://example.com/docs).",
      }),
    })
  );
  expect(html).toMatch(/<button\b[^>]*type="button"[^>]*title="Open src\/index\.ts"[^>]*>/);
  expect(html).toMatch(/<button\b[^>]*type="button"[^>]*title="Open preview preview\.html"[^>]*>/);
  expect(html).not.toContain('href="src/index.ts"');
  expect(html).not.toContain('href="preview.html"');
  expect(html).toMatch(/<a\b[^>]*href="https:\/\/example\.com\/docs"[^>]*>/);
});

it("MarkdownRenderer file link buttons invoke onFileLinkOpen and keep disabled links non-interactive", () => {
  const onFileLinkOpen = vi.fn();
  const disabledHtml = renderToStaticMarkup(
    createElement(MarkdownRenderer, {
      children: "[missing.ts](src/missing.ts)",
      resolveFileLink: () => ({ path: "src/missing.ts", disabled: true, title: "File not found" }),
      onFileLinkOpen,
    })
  );
  expect(disabledHtml).toMatch(/<span\b[^>]*title="File not found"[^>]*aria-disabled="true"/);
  expect(disabledHtml).not.toContain("<a ");
  expect(disabledHtml).not.toContain("<button ");

  const unnamedHtml = renderToStaticMarkup(
    createElement(MarkdownRenderer, {
      children: "[](src/index.ts)",
      resolveFileLink: () => ({ path: "src/index.ts", target: "file", title: "Open src/index.ts" }),
      onFileLinkOpen,
    })
  );
  expect(unnamedHtml).toMatch(
    /<button\b[^>]*type="button"[^>]*title="Open src\/index\.ts"[^>]*aria-label="Open src\/index\.ts"/
  );
});

it("the person's own typed message stays plain text", () => {
  const html = bubble("See [release-notes.md](.context/report.md)\n**not bold**");
  expect(html).toContain("whitespace-pre-wrap");
  expect(html).toContain("[release-notes.md](.context/report.md)");
  expect(html).toContain("**not bold**");
  expect(html).not.toContain("<a ");
});
