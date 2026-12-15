import { hasArtifactThemeOptOut, insertAtHeadStart, sanitizeArtifactHtml } from "./html";
import { withArtifactLibrary } from "./library";

export type ArtifactColorScheme = "dark" | "light";

export interface ArtifactThemeVariable {
  name: string;
  value: string;
}

export interface ArtifactThemeSnapshot {
  colorScheme: ArtifactColorScheme;
  variables: ArtifactThemeVariable[];
}

export const ARTIFACT_THEME_STYLE_ID = "deus-theme";

/**
 * Full semantic CSS variable contract exposed to every artifact:
 * matches Deus's `:root` / `.dark` design tokens plus standard shadcn/Conductor
 * aliases (`--faint`, `--highlight`, `--git-*`, `--chart-*`) and legacy
 * `--deus-*` board artifact variables.
 */
export const ARTIFACT_THEME_VAR_NAMES = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "text-secondary",
  "border-subtle",
  "accent",
  "accent-foreground",
  "faint",
  "border",
  "input",
  "ring",
  "highlight",
  "highlight-foreground",
  "destructive",
  "destructive-foreground",
  "success",
  "success-foreground",
  "warning",
  "warning-foreground",
  "info",
  "info-foreground",
  "git-green",
  "git-red",
  "git-yellow",
  "git-new-line-bg",
  "git-removed-line-bg",
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "tempo-fast",
  "tempo-moderate",
  "tempo-ease",
  "font-sans",
  "font-mono",
  "radius",
  // Legacy board artifact variables kept working seamlessly
  "deus-bg",
  "deus-surface",
  "deus-border",
  "deus-text",
  "deus-text-muted",
  "deus-accent",
] as const;

export type ArtifactThemeVarName = (typeof ARTIFACT_THEME_VAR_NAMES)[number];

export const ARTIFACT_THEME_VAR_SET = new Set<string>(ARTIFACT_THEME_VAR_NAMES);

const DEFAULT_FONTS = {
  sans: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif`,
  mono: `ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace`,
};

const DEFAULT_TEMPO = {
  "tempo-fast": "80ms",
  "tempo-moderate": "160ms",
  "tempo-ease": "cubic-bezier(0.165, 0.84, 0.44, 1)",
};

const FALLBACK_THEME_VARS: Record<ArtifactColorScheme, Record<ArtifactThemeVarName, string>> = {
  dark: {
    background: "#0d0d0f",
    foreground: "#f3f4f6",
    card: "#141417",
    "card-foreground": "#f3f4f6",
    popover: "#18181c",
    "popover-foreground": "#f3f4f6",
    primary: "#d884a7",
    "primary-foreground": "#111114",
    secondary: "#1e1e23",
    "secondary-foreground": "#e4e4e7",
    muted: "#1a1a1f",
    "muted-foreground": "#9ca3af",
    "text-secondary": "var(--secondary-foreground)",
    "border-subtle": "var(--border)",
    accent: "#222228",
    "accent-foreground": "#f3f4f6",
    faint: "#52525b",
    border: "#27272e",
    input: "#27272e",
    ring: "#d884a7",
    highlight: "rgba(216, 132, 167, 0.14)",
    "highlight-foreground": "#f3d5e3",
    destructive: "#ef6b6b",
    "destructive-foreground": "#ffffff",
    success: "#4ade80",
    "success-foreground": "#052e16",
    warning: "#fbbf24",
    "warning-foreground": "#422006",
    info: "#60a5fa",
    "info-foreground": "#0c1f3f",
    "git-green": "#4ade80",
    "git-red": "#f87171",
    "git-yellow": "#fbbf24",
    "git-new-line-bg": "rgba(74, 222, 128, 0.12)",
    "git-removed-line-bg": "rgba(248, 113, 113, 0.12)",
    "chart-1": "#60a5fa",
    "chart-2": "#34d399",
    "chart-3": "#fbbf24",
    "chart-4": "#c084fc",
    "chart-5": "#f472b6",
    ...DEFAULT_TEMPO,
    "font-sans": DEFAULT_FONTS.sans,
    "font-mono": DEFAULT_FONTS.mono,
    radius: "8px",
    "deus-bg": "#0d0d0f",
    "deus-surface": "#141417",
    "deus-border": "#27272e",
    "deus-text": "#f3f4f6",
    "deus-text-muted": "#9ca3af",
    "deus-accent": "#5b8cff",
  },
  light: {
    background: "#f5f5f4",
    foreground: "#18181b",
    card: "#ffffff",
    "card-foreground": "#18181b",
    popover: "#ffffff",
    "popover-foreground": "#18181b",
    primary: "#b85c85",
    "primary-foreground": "#ffffff",
    secondary: "#efefed",
    "secondary-foreground": "#3f3f46",
    muted: "#e8e8e6",
    "muted-foreground": "#71717a",
    "text-secondary": "var(--secondary-foreground)",
    "border-subtle": "var(--border)",
    accent: "#efefed",
    "accent-foreground": "#18181b",
    faint: "#a1a1aa",
    border: "#e4e4e7",
    input: "#e4e4e7",
    ring: "#b85c85",
    highlight: "rgba(184, 92, 133, 0.12)",
    "highlight-foreground": "#7c2d54",
    destructive: "#dc2626",
    "destructive-foreground": "#ffffff",
    success: "#16a34a",
    "success-foreground": "#ffffff",
    warning: "#d97706",
    "warning-foreground": "#ffffff",
    info: "#2563eb",
    "info-foreground": "#ffffff",
    "git-green": "#16a34a",
    "git-red": "#dc2626",
    "git-yellow": "#ca8a04",
    "git-new-line-bg": "rgba(22, 163, 74, 0.1)",
    "git-removed-line-bg": "rgba(220, 38, 38, 0.1)",
    "chart-1": "#2563eb",
    "chart-2": "#059669",
    "chart-3": "#d97706",
    "chart-4": "#9333ea",
    "chart-5": "#e11d48",
    ...DEFAULT_TEMPO,
    "font-sans": DEFAULT_FONTS.sans,
    "font-mono": DEFAULT_FONTS.mono,
    radius: "8px",
    "deus-bg": "#f5f5f4",
    "deus-surface": "#ffffff",
    "deus-border": "#e4e4e7",
    "deus-text": "#18181b",
    "deus-text-muted": "#71717a",
    "deus-accent": "#2563eb",
  },
};

function sanitizeCssValue(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[<>;{}\r\n]/.test(trimmed)) return fallback;
  return trimmed;
}

export function fallbackArtifactTheme(colorScheme: ArtifactColorScheme): ArtifactThemeSnapshot {
  const table = FALLBACK_THEME_VARS[colorScheme];
  return {
    colorScheme,
    variables: ARTIFACT_THEME_VAR_NAMES.map((name) => ({ name, value: table[name] })),
  };
}

function escapeStyleContent(css: string): string {
  return css.replaceAll("<", "\\3c ");
}

function buildRootRule(theme: ArtifactThemeSnapshot): string {
  const defaults = FALLBACK_THEME_VARS[theme.colorScheme];
  const entries = new Map<string, string>(Object.entries(defaults));
  for (const { name, value } of theme.variables) {
    const fallback = (defaults as Record<string, string>)[name] ?? "";
    const safe = sanitizeCssValue(value, fallback);
    if (safe) entries.set(name, safe);
  }
  const decls = Array.from(entries, ([k, v]) => `--${k}: ${v};`).join(" ");
  return `:root { color-scheme: ${theme.colorScheme}; ${decls} }`;
}

/**
 * Zero-specificity `:where()` typography & semantic element defaults so even bare
 * HTML looks crisp and editorial while ANY author selector beats it cleanly.
 */
const BASE_ARTIFACT_STYLES = [
  `:where(*, *::before, *::after) { box-sizing: border-box; }`,
  `:where(html) { background: var(--background); color: var(--foreground); font-family: var(--font-sans); -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }`,
  `:where(body) { margin: 0; background: var(--background); color: var(--foreground); font-size: 13px; line-height: 1.5; letter-spacing: -0.011em; font-optical-sizing: auto; }`,
  `:where(h1, h2, h3) { margin: 0; font-weight: 600; text-wrap: balance; }`,
  `:where(h1) { font-size: 24px; line-height: 1.15; letter-spacing: -0.022em; }`,
  `:where(h2) { font-size: 18px; line-height: 1.25; letter-spacing: -0.018em; }`,
  `:where(h3) { font-size: 15px; line-height: 1.35; letter-spacing: -0.014em; }`,
  `:where(p) { text-wrap: pretty; }`,
  `:where(:focus-visible) { outline: 2px solid var(--ring); outline-offset: 2px; }`,
  `:where(code, kbd, pre, samp) { font-family: var(--font-mono); letter-spacing: normal; }`,
  `:where(a) { color: var(--primary); text-underline-offset: 2px; }`,
  `:where(img, svg, video, canvas) { max-width: 100%; }`,
  `:where(table) { border-collapse: collapse; font-variant-numeric: tabular-nums; }`,
  `:where(button, input, select, textarea) { font: inherit; color: inherit; }`,
  `:where(::selection) { background: color-mix(in oklab, var(--primary) 26%, transparent); }`,
].join("\n");

export function buildArtifactThemeSnippet(
  theme: ArtifactThemeSnapshot,
  options?: { thumbnail?: boolean }
): string {
  const thumbnailCss = options?.thumbnail
    ? "\nhtml, body { overflow: hidden !important; pointer-events: none !important; user-select: none !important; }"
    : "";
  const css = `${buildRootRule(theme)}\n${BASE_ARTIFACT_STYLES}${thumbnailCss}`;
  return `<style id="${ARTIFACT_THEME_STYLE_ID}">${escapeStyleContent(css)}</style>`;
}

/** Injects Deus's theme variables and base styles unless `<meta name="deus-theme" content="none">`. */
export function withArtifactTheme({
  html,
  theme,
  thumbnail = false,
}: {
  html: string;
  theme: ArtifactThemeSnapshot;
  thumbnail?: boolean;
}): string {
  const sanitized = sanitizeArtifactHtml(html, theme.colorScheme);
  if (hasArtifactThemeOptOut(sanitized)) {
    if (!thumbnail) return sanitized;
    return insertAtHeadStart({
      html: sanitized,
      snippet: `<style id="${ARTIFACT_THEME_STYLE_ID}-thumb">html,body{overflow:hidden!important;pointer-events:none!important;user-select:none!important;}</style>`,
    });
  }
  return insertAtHeadStart({
    html: sanitized,
    snippet: buildArtifactThemeSnippet(theme, { thumbnail }),
  });
}

/**
 * Single static baker shared by:
 * - Download `.html`
 * - Local preview base (before desktop keyboard & annotation bridges)
 *
 * Produces a 100% standalone HTML file that works identically in any browser
 * with zero dependency on the Deus app.
 */
export function bakeStaticArtifactHtml({
  html,
  theme,
}: {
  html: string;
  theme: ArtifactThemeSnapshot;
}): string {
  return withArtifactLibrary(withArtifactTheme({ html, theme }));
}
