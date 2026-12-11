/**
 * Shared large pasted-text detection, classification, formatting, and
 * structured tag serialization/parsing for Board and Workspace Chat.
 */

export const PASTE_LINE_THRESHOLD = 15;
export const PASTE_CHAR_THRESHOLD = 1200;

/** Pastes up to 4 KiB are inlined for local agents; larger pastes are materialized to `.context/pastes/`. */
export const PASTE_INLINE_MAX_BYTES = 4 * 1024;
export const PASTE_PREVIEW_MAX_LINES = 15;
export const PASTE_PREVIEW_MAX_CHARS = 1500;

export const PASTED_TEXT_KINDS = ["JSON", "LOG", "DIFF", "MD", "TXT"] as const;
export type PastedTextKind = (typeof PASTED_TEXT_KINDS)[number];

export interface PastedTextMeta {
  kind: PastedTextKind;
  title: string;
  lines: number;
  bytes: number;
}

export interface PastedTextTagInput {
  title: string;
  kind: PastedTextKind;
  lines: number;
  bytes: number;
  content: string;
  path?: string;
  truncated?: boolean;
}

export interface ParsedPastedText {
  title: string;
  kind: PastedTextKind;
  lines: number;
  bytes: number;
  content: string;
  path?: string;
  truncated?: boolean;
}

export type PastedTextSegment =
  | { type: "text"; text: string }
  | { type: "pasted-text"; paste: ParsedPastedText };

const CLASSIFY_SAMPLE_CHARS = 8192;
const JSON_PARSE_MAX_CHARS = 256 * 1024;
const TITLE_MAX_CHARS = 48;

export function isPastedTextKind(value: string | undefined | null): value is PastedTextKind {
  return (
    value !== null &&
    value !== undefined &&
    (PASTED_TEXT_KINDS as readonly string[]).includes(value)
  );
}

/** Zero-allocation line counter supporting LF, CRLF, and lone CR. */
export function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines++;
    } else if (code === 13) {
      lines++;
      if (text.charCodeAt(i + 1) === 10) i++;
    }
  }
  return lines;
}

/** Zero-allocation UTF-8 byte length calculation (works identically in browser and Node). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // Surrogate pair → 4 UTF-8 bytes
        bytes += 4;
        i++;
      } else {
        // Unpaired high surrogate encodes as U+FFFD (3 UTF-8 bytes)
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Human-readable byte size: "842 B", "2.4 KB", "1.5 MB". */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, "")} KB`;
  const mb = kb / 1024;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Concise line & byte summary: "42 lines · 2.4 KB" or "1 line · 1.6 KB". */
export function formatPastedTextStats(lines?: number, bytes?: number): string {
  const parts: string[] = [];
  if (typeof lines === "number" && lines > 0) {
    parts.push(`${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`);
  }
  if (typeof bytes === "number" && bytes >= 0) {
    parts.push(formatByteSize(bytes));
  }
  return parts.join(" · ");
}

/** True when pasted clipboard text should collapse into a chip instead of dumping into the textarea. */
export function shouldCollapsePastedText(text: string): boolean {
  if (!text || text.trim().length === 0) return false;
  if (text.length >= PASTE_CHAR_THRESHOLD) return true;
  return countLines(text) >= PASTE_LINE_THRESHOLD;
}

function sampleNonEmptyLines(text: string, maxLines = 40): string[] {
  const sample = text.slice(0, CLASSIFY_SAMPLE_CHARS);
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i <= sample.length && lines.length < maxLines; i++) {
    const end = i === sample.length || sample.charCodeAt(i) === 10 || sample.charCodeAt(i) === 13;
    if (!end) continue;
    const line = sample.slice(start, i);
    if (line.trim().length > 0) lines.push(line);
    if (sample.charCodeAt(i) === 13 && sample.charCodeAt(i + 1) === 10) i++;
    start = i + 1;
  }
  return lines;
}

function looksLikeJson(text: string): boolean {
  const lead = text.slice(0, 64).trimStart();
  if (!lead) return false;
  const first = lead[0];
  if (first !== "{" && first !== "[") return false;
  const tail = text.slice(Math.max(0, text.length - 64)).trimEnd();
  const last = tail[tail.length - 1];
  if ((first === "{" && last !== "}") || (first === "[" && last !== "]")) return false;
  if (text.length <= JSON_PARSE_MAX_CHARS) {
    try {
      const parsed = JSON.parse(text);
      return typeof parsed === "object" && parsed !== null;
    } catch {
      return false;
    }
  }
  // Oversized payload: avoid blocking JSON.parse, verify structural JSON prefix.
  return /^(?:\{\s*"|\[\s*(?:\{|"|\[|-?\d|true|false|null))/.test(lead);
}

function looksLikeDiff(sample: string): boolean {
  if (/^diff --git \S+ \S+/m.test(sample)) return true;
  if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(sample)) return true;
  if (/^--- \S+/m.test(sample) && /^\+\+\+ \S+/m.test(sample)) return true;
  return false;
}

const LOG_TIMESTAMP_RE =
  /^(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\[\d{2}:\d{2}:\d{2}|[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})/;
const LOG_LEVEL_RE =
  /(?:^\[|\b)(?:ERROR|WARN|WARNING|INFO|DEBUG|TRACE|FATAL|PANIC|CRITICAL)(?:\]|:|\s)|\blevel=(?:error|warn|info|debug|fatal)\b/i;
const STACK_FRAME_RE =
  /^\s+(?:at\s+\S+|File ".*", line \d+|from\s+\S+:\d+)|^Caused by:|^goroutine \d+/;
const ERROR_HEADER_RE =
  /^(?:Traceback \(most recent call last\):|(?:Uncaught\s+)?[A-Z][A-Za-z0-9_]*(?:Error|Exception|Panic):|panic:\s|ERR!\s)/;

function looksLikeLog(lines: string[]): boolean {
  if (lines.length === 0) return false;
  let score = 0;
  let hasErrorHeader = false;
  let hasStackFrame = false;
  for (const line of lines) {
    if (ERROR_HEADER_RE.test(line)) {
      hasErrorHeader = true;
      score += 2;
      continue;
    }
    if (STACK_FRAME_RE.test(line)) {
      hasStackFrame = true;
      score += 2;
      continue;
    }
    if (LOG_TIMESTAMP_RE.test(line)) {
      score += 2;
      continue;
    }
    if (LOG_LEVEL_RE.test(line)) {
      score += 1;
    }
  }
  if (hasErrorHeader && hasStackFrame) return true;
  return score >= 4;
}

function looksLikeMarkdown(lines: string[]): boolean {
  let heading = 0;
  let fence = 0;
  let table = 0;
  let link = 0;
  let taskOrList = 0;
  for (const line of lines) {
    if (/^#{1,6}\s+\S/.test(line)) heading++;
    else if (/^```/.test(line.trimStart())) fence++;
    else if (/^\|.+\|$/.test(line.trim())) table++;
    else if (/^\s*[-*]\s+\[[ xX]\]\s+/.test(line)) taskOrList++;
    if (/\[[^\]]+\]\([^)]+\)/.test(line)) link++;
  }
  const signals =
    (heading > 0 ? 1 : 0) +
    (fence >= 2 ? 1 : 0) +
    (table >= 2 ? 1 : 0) +
    (taskOrList > 0 ? 1 : 0) +
    (link > 0 ? 1 : 0);
  return signals >= 2 || heading >= 2;
}

export function classifyPastedTextKind(content: string): PastedTextKind {
  if (looksLikeJson(content)) return "JSON";
  const sample = content.slice(0, CLASSIFY_SAMPLE_CHARS);
  if (looksLikeDiff(sample)) return "DIFF";
  const lines = sampleNonEmptyLines(content);
  if (looksLikeLog(lines)) return "LOG";
  if (looksLikeMarkdown(lines)) return "MD";
  return "TXT";
}

function clampTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "Pasted text";
  if (collapsed.length <= TITLE_MAX_CHARS) return collapsed;
  return collapsed.slice(0, TITLE_MAX_CHARS - 1).trimEnd() + "…";
}

export function derivePastedTextTitle(content: string, kind: PastedTextKind): string {
  const lines = sampleNonEmptyLines(content, 5);
  const first = lines[0]?.trim() ?? "";
  if (!first) return "Pasted text";
  if (kind === "DIFF") {
    const gitMatch = /^diff --git a\/(\S+) b\/(\S+)/.exec(first);
    if (gitMatch) return clampTitle(gitMatch[2]!);
    const minusMatch = /^---\s+(?:a\/)?(\S+)/.exec(first);
    if (minusMatch) return clampTitle(minusMatch[1]!);
  }
  if (kind === "MD") {
    const stripped = first.replace(/^#{1,6}\s+/, "");
    if (stripped) return clampTitle(stripped);
  }
  return clampTitle(first);
}

export function classifyPastedText(content: string): PastedTextMeta {
  const kind = classifyPastedTextKind(content);
  return {
    kind,
    title: derivePastedTextTitle(content, kind),
    lines: countLines(content),
    bytes: utf8ByteLength(content),
  };
}

/** Bounded preview capped by BOTH lines and chars so single-line minified JSON stays compact. */
export function buildPastedTextPreview(
  content: string,
  maxLines = PASTE_PREVIEW_MAX_LINES,
  maxChars = PASTE_PREVIEW_MAX_CHARS
): { preview: string; truncated: boolean } {
  const hardSlice = content.slice(0, maxChars + 1);
  let lineCount = 1;
  let cutIndex = hardSlice.length;
  for (let i = 0; i < hardSlice.length; i++) {
    const code = hardSlice.charCodeAt(i);
    if (code === 10 || code === 13) {
      if (lineCount >= maxLines) {
        cutIndex = i;
        break;
      }
      lineCount++;
      if (code === 13 && hardSlice.charCodeAt(i + 1) === 10) i++;
    }
  }
  const truncated = cutIndex < content.length || hardSlice.length > maxChars;
  const end = Math.min(cutIndex, maxChars);
  return {
    preview: content.slice(0, end),
    truncated,
  };
}

const KIND_SLUG: Record<PastedTextKind, string> = {
  JSON: "json",
  LOG: "log",
  DIFF: "diff",
  MD: "md",
  TXT: "txt",
};

/** Safe, collision-resistant filename for `.context/pastes/<name>.txt`. */
export function safePasteFilename(title: string, kind: PastedTextKind, hashHex: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const slug = base || `pasted-${KIND_SLUG[kind]}`;
  const shortHash = hashHex.replace(/[^a-f0-9]/gi, "").slice(0, 8) || "00000000";
  return `${slug}-${shortHash}.txt`;
}

/** Build a fenced Markdown code block whose delimiter is strictly longer than any backtick run in `content`. */
export function formatMarkdownCodeBlock(content: string, lang = ""): string {
  let longest = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const run of matches) {
      if (run.length > longest) longest = run.length;
    }
  }
  const fence = "`".repeat(longest + 1);
  const suffix = content.endsWith("\n") ? "" : "\n";
  return `${fence}${lang}\n${content}${suffix}${fence}`;
}

export function markdownLangForKind(kind: PastedTextKind): string {
  switch (kind) {
    case "JSON":
      return "json";
    case "DIFF":
      return "diff";
    case "MD":
      return "markdown";
    case "LOG":
    case "TXT":
      return "text";
  }
}

// ---- Structured <pasted-text> tag codec (bijective, zero quote bloat) ----

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeAttr(value: string): string {
  return value
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function parseAttrs(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z][\w-]*)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrString)) !== null) {
    attrs[match[1]!] = unescapeAttr(match[2]!);
  }
  return attrs;
}

/** Escape only `</pasted-text` sequences (and existing `&lt;/pasted-text` chains) so JSON/code stays clean for LLMs. */
function escapePastedBody(body: string): string {
  return body
    .replace(/&((?:amp;)*lt;\/pasted-text)/gi, "&amp;$1")
    .replace(/<(\/pasted-text)/gi, "&lt;$1");
}

function unescapePastedBody(encoded: string): string {
  return encoded
    .replace(/&lt;(\/pasted-text)/gi, "<$1")
    .replace(/&amp;((?:amp;)*lt;\/pasted-text)/gi, "&$1");
}

export function serializePastedTextTag(paste: PastedTextTagInput): string {
  const attrs = [
    `title="${escapeAttr(paste.title)}"`,
    `kind="${paste.kind}"`,
    `lines="${paste.lines}"`,
    `bytes="${paste.bytes}"`,
  ];
  if (paste.path) attrs.push(`path="${escapeAttr(paste.path)}"`);
  if (paste.truncated) attrs.push(`truncated="true"`);
  return `<pasted-text ${attrs.join(" ")}>${escapePastedBody(paste.content)}</pasted-text>`;
}

const PASTED_TEXT_TAG_RE = /<pasted-text\s+((?:[^"'>]|"[^"]*")*)>([\s\S]*?)<\/pasted-text>/g;

export function hasPastedTextTag(text: string): boolean {
  return text.includes("<pasted-text ");
}

export function parsePastedTextTags(text: string): PastedTextSegment[] {
  if (!hasPastedTextTag(text)) return [{ type: "text", text }];
  const segments: PastedTextSegment[] = [];
  let lastIndex = 0;
  PASTED_TEXT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PASTED_TEXT_TAG_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: "text", text: text.slice(lastIndex, match.index) });
    }
    const attrs = parseAttrs(match[1]!);
    const content = unescapePastedBody(match[2]!);
    const parsedKind = isPastedTextKind(attrs.kind) ? attrs.kind : classifyPastedTextKind(content);
    const parsedLines = Number.parseInt(attrs.lines ?? "", 10);
    const parsedBytes = Number.parseInt(attrs.bytes ?? "", 10);
    const title = attrs.title?.trim() || derivePastedTextTitle(content, parsedKind);
    segments.push({
      type: "pasted-text",
      paste: {
        title,
        kind: parsedKind,
        lines: Number.isFinite(parsedLines) && parsedLines > 0 ? parsedLines : countLines(content),
        bytes:
          Number.isFinite(parsedBytes) && parsedBytes >= 0 ? parsedBytes : utf8ByteLength(content),
        content,
        ...(attrs.path ? { path: attrs.path } : {}),
        ...(attrs.truncated === "true" ? { truncated: true } : {}),
      },
    });
    lastIndex = match.index + match[0].length;
  }
  if (segments.length === 0) return [{ type: "text", text }];
  if (lastIndex < text.length) {
    segments.push({ type: "text", text: text.slice(lastIndex) });
  }
  return segments;
}

/** Extract all `<pasted-text>` chips and the remaining non-empty text runs from a user message. */
export function extractPastedTextsFromTexts(texts: readonly string[]): {
  pastedTexts: ParsedPastedText[];
  remainingTexts: string[];
} {
  const pastedTexts: ParsedPastedText[] = [];
  const remainingTexts: string[] = [];
  for (const block of texts) {
    if (!hasPastedTextTag(block)) {
      if (block.trim().length > 0) remainingTexts.push(block);
      continue;
    }
    const textChunks: string[] = [];
    for (const seg of parsePastedTextTags(block)) {
      if (seg.type === "pasted-text") {
        pastedTexts.push(seg.paste);
      } else {
        textChunks.push(seg.text);
      }
    }
    const joined = textChunks
      .join("")
      .replace(/^\n+|\n+$/g, "")
      .replace(/\n{3,}/g, "\n\n");
    if (joined.trim().length > 0) remainingTexts.push(joined);
  }
  return { pastedTexts, remainingTexts };
}

/** Unwrap `<pasted-text>` tags into clean plain text when the user clicks Copy on a chat bubble. */
export function formatPastedTextForCopy(
  texts: readonly string[],
  resolvedByPath?: ReadonlyMap<string, string>
): string {
  return texts
    .map((block) => {
      if (!hasPastedTextTag(block)) return block;
      return parsePastedTextTags(block)
        .map((seg) => {
          if (seg.type === "text") return seg.text;
          if (seg.paste.truncated && seg.paste.path) {
            const resolved = resolvedByPath?.get(seg.paste.path);
            if (resolved !== undefined) return resolved;
          }
          return seg.paste.content;
        })
        .join("");
    })
    .join("\n");
}

/** Summarize a queued message's text so `<pasted-text>` XML never leaks into `QueuedMessageList`. */
export function summarizeQueuedPastedText(text: string): {
  text: string;
  pasteCount: number;
  firstPasteTitle?: string;
} {
  if (!hasPastedTextTag(text)) return { text, pasteCount: 0 };
  const { pastedTexts, remainingTexts } = extractPastedTextsFromTexts([text]);
  const cleanText = remainingTexts.join(" ").replace(/\s+/g, " ").trim();
  const first = pastedTexts[0];
  return {
    text: cleanText,
    pasteCount: pastedTexts.length,
    firstPasteTitle: first ? `${first.kind}: ${first.title}` : undefined,
  };
}
