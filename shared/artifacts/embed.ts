const ARTIFACT_TAG_PATTERN = /<artifact\b([^<>]*?)(?:\/>|>\s*<\/artifact\s*>)/gi;
const ID_ATTR_PATTERN = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const VERSION_ATTR_PATTERN = /(?:^|\s)version\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+))/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function prefixPattern(literal: string): string {
  return [...literal].reduceRight(
    (acc, ch) => `${ch.replace(/[/]/g, "\\/")}${acc === "" ? "" : `(?:${acc})?`}`,
    ""
  );
}

/** Matches a trailing incomplete `<artifact ...` tag while assistant text is still streaming. */
const TRAILING_PARTIAL_TAG = new RegExp(
  `(?:${prefixPattern("<artifact")}|<artifact\\b[^<>]*(?:>\\s*(?:${prefixPattern("</artifact")}\\s*)?)?)$`,
  "i"
);

export function parseArtifactEmbedId(value: string): string | undefined {
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export function parseArtifactEmbedVersion(value: string): number | undefined {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function readAttr(pattern: RegExp, attrs: string): string {
  const match = pattern.exec(attrs);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

/**
 * Finds character ranges belonging to Markdown fenced code blocks or inline code spans
 * so `<artifact ...>` inside code examples is never converted into a live embed.
 */
function findCodeRanges(markdown: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const len = markdown.length;
  let i = 0;

  while (i < len) {
    // Fenced code block at line start (up to 3 spaces indent, 3+ backticks or tildes)
    const atLineStart = i === 0 || markdown[i - 1] === "\n";
    if (atLineStart) {
      let indent = i;
      while (indent < len && indent - i < 3 && markdown[indent] === " ") indent++;
      const ch = markdown[indent];
      if (ch === "`" || ch === "~") {
        let count = 0;
        while (indent + count < len && markdown[indent + count] === ch) count++;
        if (count >= 3) {
          const lineEnd = markdown.indexOf("\n", indent + count);
          const info =
            lineEnd === -1
              ? markdown.slice(indent + count)
              : markdown.slice(indent + count, lineEnd);
          // Backtick info strings cannot contain backticks in CommonMark
          if (ch === "~" || !info.includes("`")) {
            const start = i;
            let cursor = lineEnd === -1 ? len : lineEnd + 1;
            const closeFence = new RegExp(`^ {0,3}${ch}{${count},}[ \\t]*$`);
            while (cursor < len) {
              const nextNl = markdown.indexOf("\n", cursor);
              const endOfLine = nextNl === -1 ? len : nextNl;
              const line = markdown.slice(cursor, endOfLine).replace(/\r$/, "");
              cursor = nextNl === -1 ? len : nextNl + 1;
              if (closeFence.test(line)) break;
            }
            ranges.push({ start, end: cursor });
            i = cursor;
            continue;
          }
        }
      }
    }

    // Inline code span (n backticks matched by exact n backticks)
    if (markdown[i] === "`") {
      const start = i;
      let ticks = 0;
      while (i + ticks < len && markdown[i + ticks] === "`") ticks++;
      let j = i + ticks;
      let found = -1;
      while (j < len) {
        if (markdown[j] === "`") {
          let closeTicks = 0;
          while (j + closeTicks < len && markdown[j + closeTicks] === "`") closeTicks++;
          if (closeTicks === ticks) {
            found = j + closeTicks;
            break;
          }
          j += closeTicks;
          continue;
        }
        j++;
      }
      if (found !== -1) {
        ranges.push({ start, end: found });
        i = found;
        continue;
      }
      i += ticks;
      continue;
    }

    i++;
  }

  return ranges;
}

export type MarkdownArtifactSegment =
  | { kind: "markdown"; text: string }
  | { kind: "artifact"; id: string; version?: number };

/**
 * Splits a Markdown string into alternating Markdown prose chunks and `<artifact>` embeds:
 * - Ignores `<artifact>` inside fenced code blocks and inline code spans.
 * - Suppresses incomplete trailing `<artifact...` tags while streaming so raw XML never flashes.
 */
export function splitMarkdownArtifactEmbeds(
  markdown: string,
  options?: { streaming?: boolean }
): MarkdownArtifactSegment[] {
  if (!markdown) return [];
  const matches = [...markdown.matchAll(ARTIFACT_TAG_PATTERN)];
  const partialCheck = options?.streaming !== false && TRAILING_PARTIAL_TAG.test(markdown);
  if (matches.length === 0 && !partialCheck) {
    return [{ kind: "markdown", text: markdown }];
  }

  const codeRanges = findCodeRanges(markdown);
  const inCode = (offset: number) =>
    codeRanges.some(({ start, end }) => offset >= start && offset < end);

  const segments: MarkdownArtifactSegment[] = [];
  let cursor = 0;

  for (const match of matches) {
    const index = match.index ?? 0;
    if (inCode(index)) continue;
    const attrs = match[1] ?? "";
    const id = parseArtifactEmbedId(readAttr(ID_ATTR_PATTERN, attrs));
    if (!id) continue;
    if (index > cursor) {
      const before = markdown.slice(cursor, index);
      if (before.trim()) segments.push({ kind: "markdown", text: before });
    }
    const version = parseArtifactEmbedVersion(readAttr(VERSION_ATTR_PATTERN, attrs));
    segments.push({ kind: "artifact", id, version });
    cursor = index + match[0].length;
  }

  let tail = markdown.slice(cursor);
  if (options?.streaming !== false) {
    const partial = TRAILING_PARTIAL_TAG.exec(tail);
    if (partial !== null && !inCode(cursor + partial.index)) {
      tail = tail.slice(0, partial.index);
    }
  }
  if (tail.trim()) {
    segments.push({ kind: "markdown", text: tail });
  }
  return segments;
}

/** True when the markdown contains at least one valid non-code `<artifact id="...">` embed. */
export function hasArtifactEmbeds(markdown: string): boolean {
  if (!markdown || !/<artifact\b/i.test(markdown)) return false;
  return splitMarkdownArtifactEmbeds(markdown, { streaming: false }).some(
    (seg) => seg.kind === "artifact"
  );
}
