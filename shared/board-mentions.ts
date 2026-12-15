import type { Nodes, Root, Text } from "mdast";
import { findAndReplace } from "mdast-util-find-and-replace";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** Only prose mentions the person. Markdown keeps code, image text and link destinations literal. */
export function visitPersonMentions(tree: Root, replace?: () => Text): boolean {
  let found = false;
  findAndReplace(
    tree,
    [
      /(?<![\p{L}\p{N}_@./-])@you(?![\p{L}\p{N}_-])/giu,
      () => {
        found = true;
        return replace?.() ?? false;
      },
    ],
    { ignore: ["link", "linkReference"] }
  );
  return found;
}

const boardMarkdown = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

function plainText(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "break") return "\n";
  if (!("children" in node)) return "";
  return node.children.map(plainText).join(node.type === "list" ? "\n" : "");
}

/** Show the line that asks, without the mention, Markdown syntax or a list of choices. */
export function boardQuestionTitle(body: string): string | undefined {
  const tree = fromMarkdown(body, boardMarkdown);
  // Markdown replaces literal NULs, so this marks only prose mentions, even beside code.
  if (!visitPersonMentions(tree, () => ({ type: "text", value: "\0" }))) return;
  const lines = tree.children.map(plainText).join("\n").split(/\r?\n/);
  const index = lines.findIndex((line) => line.includes("\0"));
  const clean = (line: string) =>
    line
      .replaceAll("\0", "")
      .trim()
      .replace(/^[:,—–-]\s*/u, "");
  const title = clean(lines[index]!) || clean(lines[index + 1] ?? lines[0]!);
  return title.slice(0, 160);
}
