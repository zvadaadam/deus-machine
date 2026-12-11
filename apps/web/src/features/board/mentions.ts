import { visitPersonMentions } from "@shared/board-mentions";
import type { Root, Text } from "mdast";
import { findAndReplace } from "mdast-util-find-and-replace";

const pill = (value: string): Text => ({
  type: "text",
  value,
  data: {
    hName: "span",
    hProperties: { className: "rounded-full bg-primary/8 px-1.5 text-primary" },
  },
});

export function boardMentions(person: string) {
  return () => (tree: Root) => {
    visitPersonMentions(tree, () => pill("@" + person));
  };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A person's `@name` of a board workspace, drawn as the coordinator's `@you` is. Presentation only:
 * the longest name wins, a name running on into a letter or mark is not one, code and links stay literal.
 */
export function workspaceMentions(names: readonly string[]) {
  if (!names.length) return undefined;
  const alternatives = [...names].sort((a, b) => b.length - a.length).map(escape);
  const mention = new RegExp(
    `(?<![\\p{L}\\p{M}\\p{N}_@./-])@(?:${alternatives.join("|")})(?![\\p{L}\\p{M}\\p{N}_-])`,
    "giu"
  );
  return () => (tree: Root) => {
    findAndReplace(tree, [mention, (match: string) => pill(match)], {
      ignore: ["link", "linkReference"],
    });
  };
}

export type MentionChoice = { id: string; name: string };

/** Choices whose name holds the query, those starting with it first. */
export function filterChoices<T extends MentionChoice>(choices: readonly T[], query: string) {
  const q = query.toLowerCase();
  return choices
    .filter((choice) => choice.name.toLowerCase().includes(q))
    .sort(
      (a, b) =>
        Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q))
    );
}

type Keys = Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "metaKey" | "ctrlKey">;

/** What a key does while the list is open. Only a plain Enter or Tab picks; anything held passes through. */
export function mentionKey(event: Keys, results: number) {
  if (event.key === "Escape") return "close";
  if (!results) return undefined;
  if (event.key === "ArrowDown") return "down";
  if (event.key === "ArrowUp") return "up";
  const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
  if (plain && (event.key === "Enter" || event.key === "Tab")) return "pick";
  return undefined;
}

/** The draft with `text` in place of start..end, or undefined when it would pass the box's limit. */
export function insertInto(draft: string, start: number, end: number, text: string, max: number) {
  const next = draft.slice(0, start) + text + draft.slice(end);
  return next.length > max ? undefined : next;
}
