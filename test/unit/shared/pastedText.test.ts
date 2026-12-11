import { describe, expect, it } from "vitest";
import {
  PASTE_CHAR_THRESHOLD,
  PASTE_LINE_THRESHOLD,
  buildPastedTextPreview,
  classifyPastedText,
  countLines,
  extractPastedTextsFromTexts,
  formatByteSize,
  formatMarkdownCodeBlock,
  formatPastedTextForCopy,
  parsePastedTextTags,
  safePasteFilename,
  serializePastedTextTag,
  shouldCollapsePastedText,
  summarizeQueuedPastedText,
  utf8ByteLength,
} from "@shared/pasted-text";

describe("shared/pasted-text", () => {
  describe("collapse thresholds", () => {
    it("passes short single-line and < 15 line text through natively", () => {
      expect(shouldCollapsePastedText("")).toBe(false);
      expect(shouldCollapsePastedText("   \n\n\n".repeat(10))).toBe(false);
      expect(shouldCollapsePastedText("short note")).toBe(false);
      expect(shouldCollapsePastedText("a".repeat(PASTE_CHAR_THRESHOLD - 1))).toBe(false);
      const fourteenLines = Array.from(
        { length: PASTE_LINE_THRESHOLD - 1 },
        (_, i) => `L${i + 1}`
      ).join("\n");
      expect(countLines(fourteenLines)).toBe(14);
      expect(shouldCollapsePastedText(fourteenLines)).toBe(false);
    });

    it("collapses >= 15 lines (LF or CRLF) and >= 1,200 single-line chars", () => {
      const fifteenLines = Array.from({ length: PASTE_LINE_THRESHOLD }, (_, i) => `L${i + 1}`).join(
        "\n"
      );
      expect(shouldCollapsePastedText(fifteenLines)).toBe(true);

      const fifteenCrlf = Array.from({ length: PASTE_LINE_THRESHOLD }, (_, i) => `L${i + 1}`).join(
        "\r\n"
      );
      expect(countLines(fifteenCrlf)).toBe(15);
      expect(shouldCollapsePastedText(fifteenCrlf)).toBe(true);

      const minifiedJson = JSON.stringify({
        service: "payments",
        records: Array.from({ length: 60 }, (_, i) => ({ id: i, ok: true })),
      });
      expect(minifiedJson.length).toBeGreaterThanOrEqual(PASTE_CHAR_THRESHOLD);
      expect(countLines(minifiedJson)).toBe(1);
      expect(shouldCollapsePastedText(minifiedJson)).toBe(true);
    });
  });

  describe("classification, titles, sizing, and preview bounds", () => {
    it("classifies JSON, DIFF, LOG, MD, and TXT accurately", () => {
      const json = JSON.stringify({ ok: true, items: [1, 2, 3] });
      expect(classifyPastedText(json)).toMatchObject({ kind: "JSON", lines: 1 });

      const diff = [
        "diff --git a/apps/web/src/App.tsx b/apps/web/src/App.tsx",
        "index 111..222 100644",
        "--- a/apps/web/src/App.tsx",
        "+++ b/apps/web/src/App.tsx",
        "@@ -1,3 +1,3 @@",
        "-old",
        "+new",
      ].join("\n");
      expect(classifyPastedText(diff)).toMatchObject({
        kind: "DIFF",
        title: "apps/web/src/App.tsx",
        lines: 7,
      });

      const log = [
        "TypeError: Cannot read properties of undefined (reading 'id')",
        "    at renderRow (apps/web/src/BoardMessage.tsx:42:11)",
        "    at Array.map (<anonymous>)",
        "    at BoardRows (apps/web/src/BoardMessage.tsx:88:5)",
      ].join("\n");
      expect(classifyPastedText(log)).toMatchObject({
        kind: "LOG",
        lines: 4,
      });
      expect(classifyPastedText(log).title).toMatch(/^TypeError: Cannot read properties/);

      const md = [
        "# Release Verification",
        "",
        "- [x] Board attachments",
        "- [x] Workspace chat chips",
        "",
        "See [design doc](.context/pasted-text-design.md).",
      ].join("\n");
      expect(classifyPastedText(md)).toMatchObject({
        kind: "MD",
        title: "Release Verification",
      });

      const txt = "A line of the oversized paste\n".repeat(20).trimEnd();
      expect(classifyPastedText(txt)).toMatchObject({
        kind: "TXT",
        title: "A line of the oversized paste",
        lines: 20,
      });
    });

    it("computes UTF-8 byte lengths accurately for ASCII and multibyte text", () => {
      expect(utf8ByteLength("hello")).toBe(5);
      expect(utf8ByteLength("é")).toBe(2);
      expect(utf8ByteLength("🔥")).toBe(4);
      // Unpaired high surrogate must count 3 bytes without skipping the following code unit
      expect(utf8ByteLength("\uD800\u0800")).toBe(6);
      expect(utf8ByteLength("\uD800a")).toBe(4);
      expect(formatByteSize(512)).toBe("512 B");
      expect(formatByteSize(2048)).toBe("2 KB");
      expect(formatByteSize(1536)).toBe("1.5 KB");
      expect(formatByteSize(2 * 1024 * 1024)).toBe("2 MB");
    });

    it("caps preview by BOTH lines and chars so single-line minified JSON stays small", () => {
      const hugeSingleLine = `{"payload":"${"x".repeat(5000)}"}`;
      const singlePreview = buildPastedTextPreview(hugeSingleLine);
      expect(singlePreview.truncated).toBe(true);
      expect(singlePreview.preview.length).toBeLessThanOrEqual(1500);

      const thirtyLines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n");
      const linePreview = buildPastedTextPreview(thirtyLines);
      expect(linePreview.truncated).toBe(true);
      expect(countLines(linePreview.preview)).toBe(15);
    });

    it("generates safe collision-resistant paste filenames and backtick-safe fences", () => {
      expect(safePasteFilename("../../etc/passwd", "TXT", "abcdef123456")).toBe(
        "etc-passwd-abcdef12.txt"
      );
      const nested = "before\n```\ncode\n```\nafter";
      const fenced = formatMarkdownCodeBlock(nested, "markdown");
      expect(fenced.startsWith("````markdown\n")).toBe(true);
      expect(fenced.endsWith("\n````")).toBe(true);
    });
  });

  describe("<pasted-text> bijective tag codec, Copy, and Queue summary", () => {
    it("round-trips quotes, XML, and embedded </pasted-text> chains losslessly", () => {
      const tricky = [
        '{"a": "b", "tag": "<Button onClick={fn}>Click</Button>"}',
        "literal </pasted-text> inside content",
        "escaped &lt;/pasted-text> and &amp;lt;/pasted-text> too",
      ].join("\n");
      const meta = classifyPastedText(tricky);
      const serialized = serializePastedTextTag({ ...meta, content: tricky });
      // JSON quotes and TSX tags remain readable (not HTML-entity bloated)
      expect(serialized).toContain('{"a": "b"');
      expect(serialized).toContain("<Button onClick={fn}>");

      const parsed = parsePastedTextTags(`Before\n\n${serialized}\n\nAfter`);
      expect(parsed).toHaveLength(3);
      expect(parsed[0]).toEqual({ type: "text", text: "Before\n\n" });
      expect(parsed[1]).toEqual({
        type: "pasted-text",
        paste: {
          title: meta.title,
          kind: meta.kind,
          lines: meta.lines,
          bytes: meta.bytes,
          content: tricky,
        },
      });
      expect(parsed[2]).toEqual({ type: "text", text: "\n\nAfter" });
    });

    it("extracts chips, formats Copy cleanly without XML, and summarizes queued rows", () => {
      const log = "ERROR: Boom\n" + "    at fn (a.ts:1)\n".repeat(16);
      const meta = classifyPastedText(log);
      const wire = `${serializePastedTextTag({ ...meta, content: log })}\n\nPlease fix this crash`;

      const { pastedTexts, remainingTexts } = extractPastedTextsFromTexts([wire]);
      expect(pastedTexts).toHaveLength(1);
      expect(pastedTexts[0]!.kind).toBe("LOG");
      expect(pastedTexts[0]!.content).toBe(log);
      expect(remainingTexts).toEqual(["Please fix this crash"]);

      const copied = formatPastedTextForCopy([wire]);
      expect(copied).not.toContain("<pasted-text");
      expect(copied).toContain("ERROR: Boom");
      expect(copied).toContain("Please fix this crash");

      const queued = summarizeQueuedPastedText(wire);
      expect(queued).toEqual({
        text: "Please fix this crash",
        pasteCount: 1,
        firstPasteTitle: `LOG: ${meta.title}`,
      });
    });

    it("resolves materialized paste files when formatting a message for Copy", () => {
      const fullLog = "ERROR: Full payload\n" + "line-body\n".repeat(300);
      const meta = classifyPastedText(fullLog);
      const wire = `${serializePastedTextTag({
        ...meta,
        path: ".context/pastes/error-full-12345678.txt",
        truncated: true,
        content: "Saved to .context/pastes/error-full-12345678.txt. Preview:\nERROR: Full payload",
      })}\n\nInvestigate please`;

      const resolved = new Map([[".context/pastes/error-full-12345678.txt", fullLog]]);
      const copied = formatPastedTextForCopy([wire], resolved);
      expect(copied).toBe(`${fullLog}\n\nInvestigate please`);
      expect(copied).not.toContain("Saved to .context/pastes/");

      // Falls back gracefully to stored preview when file resolution is unavailable
      const fallback = formatPastedTextForCopy([wire]);
      expect(fallback).toContain("Saved to .context/pastes/");
      expect(fallback).toContain("Investigate please");
    });
  });
});
