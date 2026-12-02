import { SANDBOXED_HTML_CSP } from "@shared/boards";

export { SANDBOXED_HTML_CSP };

export type DeusThemeMode = "dark" | "light";

export interface DeusThemeTokens {
  bg: string;
  surface: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
}

const FALLBACK_TOKENS: Record<DeusThemeMode, DeusThemeTokens> = {
  dark: {
    bg: "#0d0d0f",
    surface: "#141417",
    border: "#24242a",
    text: "#f3f4f6",
    textMuted: "#9ca3af",
    accent: "#5b8cff",
  },
  light: {
    bg: "#ffffff",
    surface: "#f7f7f8",
    border: "#e4e4e7",
    text: "#18181b",
    textMuted: "#71717a",
    accent: "#2563eb",
  },
};

const CSS_TOKEN_MAP: Record<keyof DeusThemeTokens, string> = {
  bg: "--bg-base",
  surface: "--bg-surface",
  border: "--border-subtle",
  text: "--foreground",
  textMuted: "--text-muted",
  accent: "--accent-blue",
};

function sanitizeCssValue(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[<>;{}\r\n]/.test(trimmed)) return fallback;
  return trimmed;
}

/** Read current Deus theme tokens from document CSS variables with safe fallbacks. */
export function readDeusThemeTokens(
  theme: DeusThemeMode,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined
): DeusThemeTokens {
  const fallback = FALLBACK_TOKENS[theme];
  if (!doc || typeof getComputedStyle !== "function") return { ...fallback };
  const styles = getComputedStyle(doc.documentElement);
  return {
    bg: sanitizeCssValue(styles.getPropertyValue(CSS_TOKEN_MAP.bg), fallback.bg),
    surface: sanitizeCssValue(styles.getPropertyValue(CSS_TOKEN_MAP.surface), fallback.surface),
    border: sanitizeCssValue(styles.getPropertyValue(CSS_TOKEN_MAP.border), fallback.border),
    text: sanitizeCssValue(styles.getPropertyValue(CSS_TOKEN_MAP.text), fallback.text),
    textMuted: sanitizeCssValue(
      styles.getPropertyValue(CSS_TOKEN_MAP.textMuted),
      fallback.textMuted
    ),
    accent: sanitizeCssValue(styles.getPropertyValue(CSS_TOKEN_MAP.accent), fallback.accent),
  };
}

function buildThemeCss(theme: DeusThemeMode, tokens: DeusThemeTokens, thumbnail = false): string {
  const fallback = FALLBACK_TOKENS[theme];
  const bg = sanitizeCssValue(tokens.bg, fallback.bg);
  const surface = sanitizeCssValue(tokens.surface, fallback.surface);
  const border = sanitizeCssValue(tokens.border, fallback.border);
  const text = sanitizeCssValue(tokens.text, fallback.text);
  const textMuted = sanitizeCssValue(tokens.textMuted, fallback.textMuted);
  const accent = sanitizeCssValue(tokens.accent, fallback.accent);
  const thumbnailCss = thumbnail
    ? "html,body{overflow:hidden!important;pointer-events:none!important;user-select:none!important;}"
    : "";
  return (
    `:root{color-scheme:${theme};` +
    `--deus-bg:${bg};--deus-surface:${surface};--deus-border:${border};` +
    `--deus-text:${text};--deus-text-muted:${textMuted};--deus-accent:${accent};}` +
    `:where(html,body){background:var(--deus-bg);color:var(--deus-text);}` +
    thumbnailCss
  );
}

const THEME_BRIDGE_SCRIPT =
  `<script>(function(){` +
  `window.addEventListener("message",function(e){` +
  `if(e.source!==window.parent)return;` +
  `var d=e&&e.data;if(!d||d.type!=="deus:theme")return;` +
  `var r=document.documentElement;if(d.theme==="dark"||d.theme==="light"){` +
  `r.setAttribute("data-theme",d.theme);r.style.colorScheme=d.theme;}` +
  `var t=d.tokens;if(!t||typeof t!=="object")return;` +
  `var map={bg:"--deus-bg",surface:"--deus-surface",border:"--deus-border",text:"--deus-text",textMuted:"--deus-text-muted",accent:"--deus-accent"};` +
  `for(var k in map){if(typeof t[k]==="string")r.style.setProperty(map[k],t[k]);}` +
  `});` +
  `window.addEventListener("keydown",function(e){` +
  `if(e.key==="Escape"&&!e.defaultPrevented&&window.parent){window.parent.postMessage({type:"deus:escape"},"*");}` +
  `});` +
  `})();</script>`;

const META_REFRESH_TAG =
  /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)[^>]*\/?>/gi;
const RAW_TEXT_ELEMENT = /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;

function stripBlockedTagsOutsideRawText(html: string): string {
  let out = "";
  let lastIndex = 0;
  for (const match of html.matchAll(RAW_TEXT_ELEMENT)) {
    const index = match.index ?? 0;
    out += html
      .slice(lastIndex, index)
      .replace(/<base\b[^>]*\/?>/gi, "")
      .replace(META_REFRESH_TAG, "");
    out += match[0];
    lastIndex = index + match[0].length;
  }
  out += html
    .slice(lastIndex)
    .replace(/<base\b[^>]*\/?>/gi, "")
    .replace(META_REFRESH_TAG, "");
  return out;
}

/**
 * Prepends our strict offline CSP, Deus theme tokens, and theme/Escape bridge at byte 0
 * BEFORE any untrusted HTML bytes so comments (e.g. `<!-- <head> -->`) can never bypass CSP.
 */
export function buildSandboxedHtml(
  rawHtml: string,
  theme: DeusThemeMode,
  tokens: DeusThemeTokens = FALLBACK_TOKENS[theme],
  options?: { thumbnail?: boolean }
): string {
  // Strip BOM, leading whitespace/DOCTYPE, and blocked <base>/<meta http-equiv="refresh"> tags
  // outside <script>/<style> raw-text blocks so inline JS/CSS string literals are never altered.
  const cleaned = stripBlockedTagsOutsideRawText(
    rawHtml.replace(/^\uFEFF/, "").replace(/^\s*(?:<!doctype\b[^>]*>\s*)?/i, "")
  );

  const preamble =
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOXED_HTML_CSP}">` +
    `<style id="deus-theme">${buildThemeCss(theme, tokens, options?.thumbnail)}</style>` +
    THEME_BRIDGE_SCRIPT;

  // Byte-0 prefix: HTML5 tree construction parses our <head> CSP first, merges any
  // non-conflicting attributes from a subsequent <html> tag without overriding data-theme,
  // and applies subsequent <style>/<title>/<body> elements cleanly.
  return `<!DOCTYPE html><html data-theme="${theme}"><head>${preamble}</head>${cleaned}`;
}
