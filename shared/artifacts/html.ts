import { ARTIFACT_ASPECTS, DEFAULT_ARTIFACT_ASPECT, type ArtifactEmbedAspect } from "./types";

const META_TAG_PATTERN = /<meta\b[^>]*>/gi;
const META_REFRESH_TAG_PATTERN =
  /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)[^>]*\/?>/gi;
const BASE_TAG_PATTERN = /<base\b[^>]*\/?>/gi;
const NON_MARKUP_PATTERN =
  /<!--[\s\S]*?(?:-->|$)|<(script|style|template|textarea)\b[\s\S]*?(?:<\/\1\s*>|$)/gi;
const RAW_TEXT_PATTERN = /<(script|style|template|textarea)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const HEAD_OPEN_PATTERN = /<head(?=[\s>/])[^>]*>/i;
const HTML_OPEN_PATTERN = /<html(?=[\s>/])[^>]*>/i;
const DOCTYPE_PATTERN = /<!doctype\b[^>]*>/i;

const ASPECT_NAME_PATTERN = /\bname\s*=\s*(["']?)(?:deus|conductor)-embed-aspect\1(?=[\s>/])/i;
const THEME_NAME_PATTERN = /\bname\s*=\s*(["']?)(?:deus|conductor)-theme\1(?=[\s>/])/i;
const CONTENT_ATTR_PATTERN = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>/]+))/i;
const THEME_NONE_PATTERN = /\bcontent\s*=\s*(["']?)none\1(?=[\s>/])/i;

const HTML_TITLE_MAX_CHARS = 120;
const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * Finds the first match of `pattern` in real HTML markup — skipping HTML
 * comments (`<!-- ... -->`) and raw-text blocks (`<script>`, `<style>`,
 * `<template>`, `<textarea>`) so crafted comments like `<!-- <head> -->`
 * or script string literals can never hijack tag insertion.
 */
function findFirstMarkupMatch(
  html: string,
  pattern: RegExp
): { index: number; length: number; text: string } | null {
  let cursor = 0;
  for (const skip of html.matchAll(NON_MARKUP_PATTERN)) {
    const skipStart = skip.index ?? 0;
    const chunk = html.slice(cursor, skipStart);
    const hit = pattern.exec(chunk);
    if (hit !== null) {
      return { index: cursor + hit.index, length: hit[0].length, text: hit[0] };
    }
    cursor = skipStart + skip[0].length;
  }
  const tail = html.slice(cursor);
  const hit = pattern.exec(tail);
  if (hit !== null) {
    return { index: cursor + hit.index, length: hit[0].length, text: hit[0] };
  }
  return null;
}

/**
 * Removes `<base>` and `<meta http-equiv="refresh">` elements (using the browser's
 * HTML5 `DOMParser` when available so comments, character references like `re&#102;resh`,
 * quoted `>` in attributes, and `<script>` literals are handled accurately, with a
 * raw-text-aware regex fallback in Node/SSR) and optionally sets `data-theme` on `<html>`.
 */
export function sanitizeArtifactHtml(rawHtml: string, colorScheme?: "dark" | "light"): string {
  const withoutBom = rawHtml.replace(/^\uFEFF/, "");

  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(withoutBom, "text/html");
      for (const el of Array.from(doc.querySelectorAll("base"))) {
        el.remove();
      }
      for (const el of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
        if (el.getAttribute("http-equiv")?.trim().toLowerCase() === "refresh") {
          el.remove();
        }
      }
      if (colorScheme) {
        doc.documentElement.setAttribute("data-theme", colorScheme);
      }
      return `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
    } catch {
      // Fall through to raw-text-aware regex sanitization.
    }
  }

  let out = "";
  let lastIndex = 0;
  for (const match of withoutBom.matchAll(RAW_TEXT_PATTERN)) {
    const index = match.index ?? 0;
    out += withoutBom
      .slice(lastIndex, index)
      .replace(BASE_TAG_PATTERN, "")
      .replace(META_REFRESH_TAG_PATTERN, "");
    out += match[0];
    lastIndex = index + match[0].length;
  }
  out += withoutBom
    .slice(lastIndex)
    .replace(BASE_TAG_PATTERN, "")
    .replace(META_REFRESH_TAG_PATTERN, "");

  if (!colorScheme) return out;

  const htmlOpen = findFirstMarkupMatch(out, HTML_OPEN_PATTERN);
  if (htmlOpen) {
    const tag = htmlOpen.text;
    const updatedTag = /\bdata-theme\s*=/i.test(tag)
      ? tag.replace(
          /\bdata-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i,
          `data-theme="${colorScheme}"`
        )
      : tag.replace(/^<html/i, `<html data-theme="${colorScheme}"`);
    return out.slice(0, htmlOpen.index) + updatedTag + out.slice(htmlOpen.index + htmlOpen.length);
  }

  const strippedDoctype = out.replace(/^\s*(?:<!doctype\b[^>]*>\s*)?/i, "");
  return `<!DOCTYPE html><html data-theme="${colorScheme}">${strippedDoctype}`;
}

/**
 * Inserts a snippet immediately after the first real `<head>`, `<html>`, or
 * `<!doctype ...>` tag (ignoring comments and raw-text blocks), or right after
 * an optional UTF-8 BOM when none are present.
 */
export function insertAtHeadStart({ html, snippet }: { html: string; snippet: string }): string {
  const anchor =
    findFirstMarkupMatch(html, HEAD_OPEN_PATTERN) ??
    findFirstMarkupMatch(html, HTML_OPEN_PATTERN) ??
    findFirstMarkupMatch(html, DOCTYPE_PATTERN);
  const bomLength = html.startsWith("\uFEFF") ? 1 : 0;
  const at = anchor === null ? bomLength : anchor.index + anchor.length;
  return html.slice(0, at) + snippet + html.slice(at);
}

/** Inserts a snippet right before the first real `</head>`, or falls back to `insertAtHeadStart`. */
export function insertAtHeadEnd({ html, snippet }: { html: string; snippet: string }): string {
  const closeHead = findFirstMarkupMatch(html, /<\/head\s*>/i);
  if (closeHead !== null) {
    return html.slice(0, closeHead.index) + snippet + html.slice(closeHead.index);
  }
  return insertAtHeadStart({ html, snippet });
}

/** Extracts `<meta ...>` tags outside comments and raw-text blocks (`script`/`style`/`template`/`textarea`). */
export function artifactMetaTags(html: string): string[] {
  const markup = html.replaceAll(NON_MARKUP_PATTERN, "");
  return Array.from(markup.matchAll(META_TAG_PATTERN), ([tag]) => tag);
}

/** Returns the raw `content` value of `<meta name="deus-embed-aspect">` if declared. */
export function readRawArtifactEmbedAspect(html: string): string | undefined {
  for (const tag of artifactMetaTags(html)) {
    if (!ASPECT_NAME_PATTERN.test(tag)) continue;
    const match = CONTENT_ATTR_PATTERN.exec(tag);
    return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  }
  return undefined;
}

export function isArtifactEmbedAspect(value: string): value is ArtifactEmbedAspect {
  return (ARTIFACT_ASPECTS as readonly string[]).includes(value);
}

/** Returns a validated embed aspect ratio, defaulting to `16:9`. */
export function readArtifactEmbedAspect(html: string): ArtifactEmbedAspect {
  const raw = readRawArtifactEmbedAspect(html);
  return raw !== undefined && isArtifactEmbedAspect(raw) ? raw : DEFAULT_ARTIFACT_ASPECT;
}

/** True when the page opts out of Deus's injected theme via `<meta name="deus-theme" content="none">`. */
export function hasArtifactThemeOptOut(html: string): boolean {
  return artifactMetaTags(html).some(
    (tag) => THEME_NAME_PATTERN.test(tag) && THEME_NONE_PATTERN.test(tag)
  );
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (Object.hasOwn(NAMED_HTML_ENTITIES, lower)) return NAMED_HTML_ENTITIES[lower]!;
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    return match;
  });
}

/** Turn a kebab/snake directory or filename into a clean readable fallback title. */
export function humanizeArtifactDirectory(name: string): string {
  const base = name
    .replace(/\.html?$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return name;
  return base.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

/** Extract a safe, single-line plain-text `<title>` from HTML, falling back to a humanized name. */
export function extractArtifactTitle(html: string, fallbackName: string): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return humanizeArtifactDirectory(fallbackName);
  const plain = decodeHtmlEntities(match[1]!.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return humanizeArtifactDirectory(fallbackName);
  if (plain.length <= HTML_TITLE_MAX_CHARS) return plain;
  return plain.slice(0, HTML_TITLE_MAX_CHARS - 1).trimEnd() + "…";
}
