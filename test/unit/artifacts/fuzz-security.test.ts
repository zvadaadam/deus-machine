import { describe, expect, it } from "vitest";
import {
  buildPreparedArtifactHtml,
  fallbackArtifactTheme,
  formatArtifactEmbed,
  hasArtifactEmbeds,
  sanitizeArtifactHtml,
  splitMarkdownArtifactEmbeds,
} from "@shared/artifacts";
import { serializeArtifactCommentReference } from "@/features/session/lib/parseArtifactCommentTags";
import { parseUserMessageReferences } from "@/features/session/lib/parseUserMessageReferences";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

function decodeHtmlAttr(raw: string): string {
  return raw.replaceAll("&lt;", "<").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
}

function extractInnerSrcDoc(hostHtml: string): string {
  const match = /srcdoc="([^"]*)"/.exec(hostHtml);
  expect(match).not.toBeNull();
  return decodeHtmlAttr(match![1]!);
}

describe("property & fuzz tests for artifact security and parsers", () => {
  it("fuzzes sanitizeArtifactHtml & buildPreparedArtifactHtml across 150 adversarial HTML payloads", () => {
    const rand = mulberry32(0x1337c0de);
    const prefixes = [
      "",
      "\uFEFF",
      "<!-- <head> -->",
      "<!-- <html><head></head> -->",
      "<!DOCTYPE html>",
      "<!doctype html><!-- <head> -->",
      "<!-- unclosed comment <head>",
    ];
    const headPayloads = [
      "",
      '<base href="https://evil.example/">',
      '<BASE TARGET="_top" href="https://evil.example/a">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
      "<meta http-equiv='REFRESH' content='0;url=https://evil.example/'>",
      '<meta http-equiv=refresh content="1;url=https://evil.example/">',
      '<p title="<script>"></p><meta http-equiv="refresh" content="0;url=https://evil.example/">',
      '<title>Safe</title><base href="https://evil.example/">',
    ];
    const bodyPayloads = [
      "<p>Hello world</p>",
      '<script>const x = "<base href=x>"; fetch("https://evil.example/");</script>',
      "<style>body::after{content:'<head>'}</style><div>Styled</div>",
      '<script>const m = \'<meta http-equiv="refresh" content="0">\';</script>',
      "<!-- </head> --><div>Commented</div>",
    ];

    const dark = fallbackArtifactTheme("dark");
    const light = fallbackArtifactTheme("light");

    for (let i = 0; i < 150; i += 1) {
      const prefix = pick(rand, prefixes);
      const head1 = pick(rand, headPayloads);
      const head2 = pick(rand, headPayloads);
      const body = pick(rand, bodyPayloads);
      const wrapShell = rand() < 0.7;
      const html = wrapShell
        ? `${prefix}<html><head>${head1}${head2}</head><body>${body}</body></html>`
        : `${prefix}${head1}${body}`;

      const theme = rand() < 0.5 ? dark : light;
      const disableScripts = rand() < 0.35;
      const offlineOnly = rand() < 0.4;

      const cleaned = sanitizeArtifactHtml(html, theme.colorScheme);
      // Strip raw-text blocks before asserting no forbidden tags remain in markup
      const markupOnly = cleaned.replaceAll(
        /<!--[\s\S]*?(?:-->|$)|<(script|style|template|textarea)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
        ""
      );
      expect(markupOnly).not.toMatch(/<base\b/i);
      expect(markupOnly).not.toMatch(/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?\s*refresh\b/i);

      const host = buildPreparedArtifactHtml({
        html,
        title: `Fuzz #${i}`,
        theme,
        interactive: !disableScripts,
        thumbnail: disableScripts,
        disableScripts,
        offlineOnly,
        forSrcDoc: true,
      });

      // Outer shell security invariants
      expect(host).toContain("frame-src 'none'");
      expect(host).toContain("connect-src 'none'");
      if (offlineOnly) {
        expect(host).not.toContain("https://esm.sh");
        expect(host).not.toContain("https://fonts.googleapis.com");
      }
      if (disableScripts) {
        expect(host).toContain('sandbox=""');
        expect(host).not.toContain("<script>");
      }

      // Inner document CSP invariant: stripping all HTML comments must still leave our CSP meta intact
      const inner = extractInnerSrcDoc(host);
      const innerWithoutComments = inner.replaceAll(/<!--[\s\S]*?(?:-->|$)/g, "");
      expect(innerWithoutComments).toContain('http-equiv="Content-Security-Policy"');
    }
  });

  it("fuzzes splitMarkdownArtifactEmbeds & hasArtifactEmbeds across 150 mixed markdown inputs", () => {
    const rand = mulberry32(0x5eedface);
    const validIds = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "abcdef12-3456-4789-9abc-def012345678",
    ];
    const invalidIds = ["not-a-uuid", "", "123", "../etc/passwd"];

    for (let i = 0; i < 150; i += 1) {
      const chunks: string[] = [];
      const expectedRealEmbeds: Array<{ id: string; version?: number }> = [];
      const count = 1 + Math.floor(rand() * 6);

      for (let j = 0; j < count; j += 1) {
        const kind = Math.floor(rand() * 6);
        if (kind === 0) {
          chunks.push(`Paragraph ${j} with **bold** and <span>html</span>.`);
        } else if (kind === 1) {
          const id = pick(rand, validIds);
          const version = rand() < 0.7 ? 1 + Math.floor(rand() * 5) : undefined;
          chunks.push(formatArtifactEmbed(id, version));
          expectedRealEmbeds.push(version !== undefined ? { id, version } : { id });
        } else if (kind === 2) {
          // Fenced code block containing a valid artifact tag — must NEVER parse as an embed
          const id = pick(rand, validIds);
          const fence = rand() < 0.5 ? "```" : "~~~";
          chunks.push(`${fence}html\n${formatArtifactEmbed(id, 1)}\n${fence}`);
        } else if (kind === 3) {
          // Inline backtick code span — must NEVER parse as an embed
          const id = pick(rand, validIds);
          chunks.push(`Use \`${formatArtifactEmbed(id, 2)}\` in markdown.`);
        } else if (kind === 4) {
          // Malformed / non-UUID artifact tag — must be ignored
          const bad = pick(rand, invalidIds);
          chunks.push(`<artifact id="${bad}" version="1"></artifact>`);
        } else {
          chunks.push(`- item ${j}\n- item ${j + 1}`);
        }
      }

      const md = chunks.join("\n\n");
      const segments = splitMarkdownArtifactEmbeds(md, { streaming: false });
      const actualEmbeds = segments
        .filter((s) => s.kind === "artifact")
        .map((s) => (s.version !== undefined ? { id: s.id, version: s.version } : { id: s.id }));

      expect(actualEmbeds).toEqual(expectedRealEmbeds);
      expect(hasArtifactEmbeds(md)).toBe(expectedRealEmbeds.length > 0);

      // Streaming mode on any random markdown + trailing incomplete `<artifact` must strip the trailing partial tag
      const streamInput = `${md}\n\n<artifact id="${validIds[0]}" version="1"></art`;
      const streamSegs = splitMarkdownArtifactEmbeds(streamInput, { streaming: true });
      const last = streamSegs[streamSegs.length - 1];
      if (last?.kind === "markdown") {
        expect(last.text.trimEnd().endsWith("</art")).toBe(false);
      }
    }
  });

  it("round-trips serializeArtifactCommentReference / parseUserMessageReferences losslessly across special chars", () => {
    const rand = mulberry32(0x42424242);
    const alphabet = [
      "Header",
      "Quote \"double\" & 'single'",
      "Compare <a & b>",
      "Multi\nline\tcomment",
      "Unicode 🎨 café 日本語",
      "button.cta > span:nth-child(2)",
    ];

    for (let i = 0; i < 60; i += 1) {
      const rawElementText = rand() < 0.6 ? pick(rand, alphabet) : undefined;
      const expectedExcerpt =
        rawElementText?.trim().replace(/\s+/g, " ").slice(0, 140) || undefined;
      const item = {
        artifactId: "11111111-1111-4111-8111-111111111111",
        directory: `demo-${i}`,
        title: pick(rand, alphabet),
        version: 1 + (i % 7),
        number: 1 + (i % 9),
        kind: (rand() < 0.5 ? "element" : "stroke") as "element" | "stroke",
        selectors: rand() < 0.5 ? [pick(rand, alphabet), pick(rand, alphabet)] : [],
        elementText: rawElementText,
        text: `${pick(rand, alphabet)} — ${pick(rand, alphabet)}`,
      };

      const serialized = serializeArtifactCommentReference(item);
      const segments = parseUserMessageReferences(`Before\n${serialized}\nAfter`);
      const commentSegments = segments.filter((s) => s.type === "artifact-comment");
      expect(commentSegments).toHaveLength(1);
      expect(commentSegments[0]!.comment).toEqual({
        artifactId: item.artifactId,
        directory: item.directory,
        title: item.title,
        version: item.version,
        number: item.number,
        kind: item.kind,
        selectors: item.selectors,
        elementText: expectedExcerpt,
        text: item.text,
      });
      const joinedText = segments
        .filter((s) => s.type === "text")
        .map((s) => s.text)
        .join("");
      expect(joinedText).toContain("Before");
      expect(joinedText).toContain("After");
    }
  });
});
