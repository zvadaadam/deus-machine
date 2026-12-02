import type { ListItem, Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

const PERSON_MENTION = /(?<![\p{L}\p{N}_@./-])@you(?![\p{L}\p{N}_-])/iu;

function lastMentionLine(tree: Root): number | null {
  let last: number | null = null;
  function walk(node: Nodes) {
    if (
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "link" ||
      node.type === "linkReference"
    )
      return;
    if (node.type === "text") {
      if (PERSON_MENTION.test(node.value) && node.position) {
        const line = node.position.end.line;
        if (last === null || line > last) last = line;
      }
      return;
    }
    if ("children" in node) {
      for (const child of node.children) walk(child);
    }
  }
  walk(tree);
  return last;
}

interface OptionRun {
  startLine: number;
  options: { number: string; text: string }[];
}

function parseOptionRun(run: ListItem[], lines: string[]): OptionRun | null {
  if (run.length < 2) return null;
  const options: { number: string; text: string }[] = [];
  for (const item of run) {
    const { start, end } = item.position!;
    if (start.line !== end.line) return null;
    const match = /^ {0,3}(\d+)[.)][ \t]+(\S.*)$/.exec(lines[start.line - 1]!);
    if (!match) return null;
    options.push({ number: match[1]!, text: match[2]!.trimEnd() });
  }
  return { startLine: run[0]!.position!.start.line, options };
}

/**
 * Picks the actionable consecutive single-line ordered list in a board post.
 * Skips invalid/multi-line numbered lists (e.g., summary lists above options),
 * prefers the first valid run following the last `@you` mention when present,
 * and otherwise scans valid runs from last to first.
 */
export function boardOptions(body: string) {
  const lines = body.split(/\r\n?|\n/);
  const tree = fromMarkdown(body);
  const items: ListItem[] = [];
  const definitions: string[] = [];
  for (const block of tree.children) {
    if (block.type === "definition") {
      definitions.push(body.slice(block.position!.start.offset, block.position!.end.offset));
    } else if (block.type === "list" && block.ordered) {
      for (const item of block.children) {
        if (item.children.length) items.push(item);
      }
    }
  }

  const runs: ListItem[][] = [];
  for (const item of items) {
    const current = runs.at(-1);
    const previous = current?.at(-1);
    if (previous && item.position!.start.line === previous.position!.end.line + 1) {
      current!.push(item);
    } else {
      runs.push([item]);
    }
  }

  const validRuns: OptionRun[] = [];
  for (const run of runs) {
    const parsed = parseOptionRun(run, lines);
    if (parsed) validRuns.push(parsed);
  }
  if (!validRuns.length) return null;

  const mentionLine = lastMentionLine(tree);
  const afterMention =
    mentionLine !== null ? validRuns.find((run) => run.startLine > mentionLine) : undefined;
  const chosen = afterMention ?? validRuns.at(-1)!;

  const start = chosen.startLine - 1;
  // Each piece is rendered on its own. Keep reference links defined elsewhere in the post.
  const references = definitions.length ? definitions.join("\n") + "\n\n" : "";
  return {
    references,
    before: lines.slice(0, start).join("\n"),
    options: chosen.options,
    after: lines.slice(start + chosen.options.length).join("\n"),
  };
}
