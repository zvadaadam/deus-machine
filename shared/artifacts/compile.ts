import {
  extractArtifactTitle,
  insertAtHeadEnd,
  insertAtHeadStart,
  isArtifactEmbedAspect,
  readArtifactEmbedAspect,
  readRawArtifactEmbedAspect,
} from "./html";
import { ARTIFACT_THEME_VAR_SET } from "./theme";
import {
  ARTIFACT_ASPECTS,
  ARTIFACT_DATA_MAX_BYTES,
  ARTIFACT_HTML_MAX_BYTES,
  ARTIFACT_SNAPSHOT_ELEMENT_ID,
  ARTIFACT_STYLE_MAX_BYTES,
  type ArtifactEmbedAspect,
} from "./types";

export interface CompileArtifactInput {
  directory: string;
  html: string;
  dataJson?: string | null;
  themeCss?: string | null;
  tokensCss?: string | null;
}

export interface CompiledArtifact {
  html: string;
  title: string;
  embedAspect: ArtifactEmbedAspect;
  sizeBytes: number;
  warnings: string[];
}

const SCRIPT_BODY_PATTERN = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const SCRIPT_SRC_PATTERN = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const IMG_SRC_PATTERN = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const CSS_CUSTOM_PROP_DECL = /--([a-z0-9-]+)\s*:/gi;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function escapeStyleContent(css: string): string {
  return css.replaceAll("<", "\\3c ");
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

function collectWarnings({
  html,
  tokensCss,
}: {
  html: string;
  tokensCss?: string | null;
}): string[] {
  const warnings: string[] = [];

  // 1. Validate embed aspect ratio meta tag
  const rawAspect = readRawArtifactEmbedAspect(html);
  if (rawAspect !== undefined && !isArtifactEmbedAspect(rawAspect)) {
    warnings.push(
      `The page's \`deus-embed-aspect\` is "${rawAspect}", which isn't one of ${ARTIFACT_ASPECTS.join(", ")}. The chat shows it at 16:9.`
    );
  }

  // 2. Inspect <script> tags for blocked patterns or disallowed APIs
  let warnedPostMessage = false;
  let warnedNetwork = false;
  let warnedScriptOrigin = false;
  let warnedStorage = false;
  let warnedDialogs = false;
  for (const match of html.matchAll(SCRIPT_BODY_PATTERN)) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";

    const srcMatch = SCRIPT_SRC_PATTERN.exec(attrs);
    const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").trim();
    if (
      src &&
      /^https?:\/\//i.test(src) &&
      !src.startsWith("https://esm.sh/") &&
      !warnedScriptOrigin
    ) {
      warnedScriptOrigin = true;
      warnings.push(
        `External script "${src}" will be blocked by the sandbox CSP. Load libraries from https://esm.sh or inline the script.`
      );
    }

    if (!warnedPostMessage && /\bpostMessage\s*\(/.test(body)) {
      warnedPostMessage = true;
      warnings.push(
        'The page calls `postMessage` itself. Pages reach Deus only through the `deus` library (`import { artifact } from "deus"`): remove the call.'
      );
    }

    if (
      !warnedNetwork &&
      (/\bfetch\s*\(/.test(body) || /\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource)\b/.test(body))
    ) {
      warnedNetwork = true;
      warnings.push(
        "The page makes network requests (`fetch`/`XHR`/`WebSocket`), which are blocked by `connect-src 'none'`. Put data in `data.json` and read it with `import { artifact } from \"deus\"`."
      );
    }

    if (
      !warnedStorage &&
      /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\.cookie\b/.test(body)
    ) {
      warnedStorage = true;
      warnings.push(
        "The page uses browser storage (`localStorage`, `sessionStorage`, `indexedDB` or cookies), which throws in the sandbox. Keep state in memory."
      );
    }

    if (!warnedDialogs && /(?<![\w$.])(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(body)) {
      warnedDialogs = true;
      warnings.push(
        "The page calls `alert`, `confirm` or `prompt`, which do nothing in the sandbox. Show the message in the page."
      );
    }
  }

  // The sandbox blocks submitting a form before its `submit` event fires, so a
  // form's handler (React's `onSubmit` too) never runs.
  if (/<form\b/i.test(html) || /\bcreateElement\(\s*["']form["']/.test(html)) {
    warnings.push(
      "The page has a `<form>`. The sandbox blocks submitting it and its `submit` event never fires. Handle a button's `click` (and Enter in the input) instead."
    );
  }

  // 3. Warn on external http(s) <img src> (blocked by img-src data: blob:)
  for (const match of html.matchAll(IMG_SRC_PATTERN)) {
    const src = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (/^https?:\/\//i.test(src)) {
      warnings.push(
        `External image "${src.slice(0, 80)}" will be blocked by the sandbox CSP. Embed images as data: URLs.`
      );
      break;
    }
  }

  // 4. Warn if tokens.css overrides Deus's built-in theme variables
  if (tokensCss) {
    const misused = new Set<string>();
    for (const match of tokensCss.matchAll(CSS_CUSTOM_PROP_DECL)) {
      const varName = match[1]!.toLowerCase();
      if (ARTIFACT_THEME_VAR_SET.has(varName)) {
        misused.add(`--${varName}`);
      }
    }
    if (misused.size > 0) {
      const sample = [...misused].slice(0, 5).join(", ");
      warnings.push(
        `tokens.css sets Deus theme variables (${sample}). Override Deus's variables in theme.css and keep tokens.css for your own custom variables.`
      );
    }
  }

  return warnings;
}

/**
 * Validates and compiles an artifact folder (`index.html` + optional `data.json`,
 * `theme.css`, `tokens.css`) into a self-contained HTML snapshot + static warnings.
 */
export function compileArtifactSource(input: CompileArtifactInput): CompiledArtifact {
  const { directory, html: rawHtml, dataJson, themeCss, tokensCss } = input;

  if (!rawHtml || rawHtml.trim().length === 0) {
    throw new Error(`index.html in .context/artifacts/${directory}/ is empty.`);
  }
  if (byteLength(rawHtml) > ARTIFACT_HTML_MAX_BYTES) {
    throw new Error(`index.html must be at most 8 MB.`);
  }
  if (!/<[a-z!/][^>]*>/i.test(rawHtml)) {
    throw new Error(`index.html must contain valid HTML markup.`);
  }

  let parsedData: unknown = undefined;
  if (dataJson !== undefined && dataJson !== null) {
    if (byteLength(dataJson) > ARTIFACT_DATA_MAX_BYTES) {
      throw new Error(`data.json must be at most 1 MB.`);
    }
    try {
      parsedData = JSON.parse(dataJson);
    } catch {
      throw new Error(`data.json isn't valid JSON.`);
    }
  }

  if (themeCss && byteLength(themeCss) > ARTIFACT_STYLE_MAX_BYTES) {
    throw new Error(`theme.css must be at most 256 KB.`);
  }
  if (tokensCss && byteLength(tokensCss) > ARTIFACT_STYLE_MAX_BYTES) {
    throw new Error(`tokens.css must be at most 256 KB.`);
  }

  const warnings = collectWarnings({ html: rawHtml, tokensCss });
  const embedAspect = readArtifactEmbedAspect(rawHtml);
  const title = extractArtifactTitle(rawHtml, directory);

  let compiled = rawHtml.replace(/^\uFEFF/, "");

  // Inject theme.css and tokens.css right at <head> start (after Deus's runtime theme, before page <style>).
  const styleSnippets: string[] = [];
  if (themeCss?.trim()) {
    styleSnippets.push(`<style id="deus-artifact-theme">${escapeStyleContent(themeCss)}</style>`);
  }
  if (tokensCss?.trim()) {
    styleSnippets.push(`<style id="deus-artifact-tokens">${escapeStyleContent(tokensCss)}</style>`);
  }
  if (styleSnippets.length > 0) {
    compiled = insertAtHeadStart({ html: compiled, snippet: styleSnippets.join("") });
  }

  // Embed data.json as a static JSON island read by `import { artifact } from "deus"`.
  if (parsedData !== undefined) {
    const snapshotTag = `<script type="application/json" id="${ARTIFACT_SNAPSHOT_ELEMENT_ID}">${escapeScriptJson(
      {
        artifact_data: { data: parsedData },
      }
    )}</script>`;
    compiled = insertAtHeadEnd({ html: compiled, snippet: snapshotTag });
  }

  const sizeBytes = byteLength(compiled);
  if (
    sizeBytes >
    ARTIFACT_HTML_MAX_BYTES + ARTIFACT_DATA_MAX_BYTES + ARTIFACT_STYLE_MAX_BYTES * 2
  ) {
    throw new Error("Compiled artifact exceeds the maximum allowed size.");
  }

  return {
    html: compiled,
    title,
    embedAspect,
    sizeBytes,
    warnings,
  };
}
