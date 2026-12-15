import { useEffect, useState } from "react";
import {
  bakeStaticArtifactHtml,
  fallbackArtifactTheme,
  type ArtifactColorScheme,
  type ArtifactThemeSnapshot,
  type ArtifactThemeVarName,
} from "@shared/artifacts";
import { useTheme } from "@/shared/theme/ThemeProvider";

function sanitizeCssValue(value: string): string | null {
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed || /[<>;{}\r\n]/.test(trimmed)) return null;
  return trimmed;
}

const DEUS_CSS_VAR_SOURCES: Array<{ name: ArtifactThemeVarName; candidates: string[] }> = [
  { name: "background", candidates: ["--background", "--bg-base"] },
  { name: "foreground", candidates: ["--foreground"] },
  { name: "card", candidates: ["--card", "--bg-surface"] },
  { name: "card-foreground", candidates: ["--card-foreground", "--foreground"] },
  { name: "popover", candidates: ["--popover", "--bg-elevated", "--card"] },
  { name: "popover-foreground", candidates: ["--popover-foreground", "--foreground"] },
  { name: "primary", candidates: ["--primary", "--accent-blue"] },
  { name: "primary-foreground", candidates: ["--primary-foreground"] },
  { name: "secondary", candidates: ["--secondary", "--bg-elevated"] },
  { name: "secondary-foreground", candidates: ["--secondary-foreground", "--foreground"] },
  { name: "muted", candidates: ["--muted", "--bg-muted"] },
  { name: "muted-foreground", candidates: ["--muted-foreground", "--text-muted"] },
  { name: "text-secondary", candidates: ["--text-secondary", "--secondary-foreground"] },
  { name: "border-subtle", candidates: ["--border-subtle", "--border"] },
  { name: "faint", candidates: ["--text-subtle"] },
  { name: "accent", candidates: ["--accent", "--bg-raised"] },
  { name: "accent-foreground", candidates: ["--accent-foreground", "--foreground"] },
  { name: "destructive", candidates: ["--destructive"] },
  { name: "destructive-foreground", candidates: ["--destructive-foreground"] },
  { name: "success", candidates: ["--success", "--status-done"] },
  { name: "success-foreground", candidates: ["--success-foreground"] },
  { name: "warning", candidates: ["--warning"] },
  { name: "warning-foreground", candidates: ["--warning-foreground"] },
  { name: "info", candidates: ["--info"] },
  { name: "info-foreground", candidates: ["--info-foreground"] },
  { name: "border", candidates: ["--border", "--border-subtle"] },
  { name: "input", candidates: ["--input", "--border"] },
  { name: "ring", candidates: ["--ring", "--primary"] },
  { name: "tempo-fast", candidates: ["--tempo-fast"] },
  { name: "tempo-moderate", candidates: ["--tempo-moderate"] },
  { name: "tempo-ease", candidates: ["--tempo-ease"] },
  { name: "font-sans", candidates: ["--font-sans"] },
  { name: "font-mono", candidates: ["--font-mono"] },
  { name: "radius", candidates: ["--radius", "--radius-lg-base"] },
  { name: "git-green", candidates: ["--status-done", "--success"] },
  { name: "git-red", candidates: ["--destructive"] },
  { name: "git-yellow", candidates: ["--warning"] },
];

/**
 * Reads the live Deus CSS variables from `document.documentElement` and fills
 * every artifact theme token (with crisp fallbacks for any unset variable).
 */
export function readArtifactThemeSnapshot(colorScheme: ArtifactColorScheme): ArtifactThemeSnapshot {
  const base = fallbackArtifactTheme(colorScheme);
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return base;
  }

  const computed = getComputedStyle(document.documentElement);
  const map = new Map<string, string>(
    base.variables.map((entry) => [entry.name, entry.value] as const)
  );

  for (const { name, candidates } of DEUS_CSS_VAR_SOURCES) {
    for (const candidate of candidates) {
      const value = sanitizeCssValue(computed.getPropertyValue(candidate));
      if (value) {
        map.set(name, value);
        break;
      }
    }
  }

  // Keep legacy Deus board tokens synchronized as well.
  const bg = map.get("background");
  const card = map.get("card");
  const border = map.get("border");
  const fg = map.get("foreground");
  const mutedFg = map.get("muted-foreground");
  const primary = map.get("primary");
  if (bg) map.set("deus-bg", bg);
  if (card) map.set("deus-surface", card);
  if (border) map.set("deus-border", border);
  if (fg) map.set("deus-text", fg);
  if (mutedFg) map.set("deus-text-muted", mutedFg);
  if (primary) map.set("deus-accent", primary);

  return {
    colorScheme,
    variables: Array.from(map, ([name, value]) => ({ name, value })),
  };
}

export function useArtifactTheme(): ArtifactThemeSnapshot {
  const { actualTheme } = useTheme();
  const [snapshot, setSnapshot] = useState<ArtifactThemeSnapshot>(() =>
    readArtifactThemeSnapshot(actualTheme)
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    // Defer one frame so ThemeProvider's class/attribute mutation has committed
    // before reading getComputedStyle(document.documentElement).
    const rafId = requestAnimationFrame(() => {
      setSnapshot(readArtifactThemeSnapshot(actualTheme));
    });
    if (typeof MutationObserver === "undefined") {
      return () => cancelAnimationFrame(rafId);
    }
    const observer = new MutationObserver(() => {
      setSnapshot(readArtifactThemeSnapshot(actualTheme));
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [actualTheme]);

  return snapshot;
}

function safeFileSlug(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "artifact";
}

/** Downloads the page as one standalone HTML file: the theme baked in, none of Deus's scripts. */
export function downloadBakedArtifactHtml(input: {
  title: string;
  version?: number;
  html: string;
  theme: ArtifactThemeSnapshot;
}): void {
  const baked = bakeStaticArtifactHtml({ html: input.html, theme: input.theme });
  const blob = new Blob([baked], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const versionSuffix = input.version ? `-v${input.version}` : "";
  link.href = url;
  link.download = `${safeFileSlug(input.title)}${versionSuffix}.html`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
