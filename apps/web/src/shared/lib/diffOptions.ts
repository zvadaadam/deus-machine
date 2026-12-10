import { useMemo } from "react";
import { useTheme } from "@/shared/theme/ThemeProvider";
import { useSettings } from "@/features/settings/api/settings.queries";
import type { PatchDiffProps } from "@pierre/diffs/react";

type DiffOptions<LAnnotation = undefined> = NonNullable<
  PatchDiffProps<LAnnotation, undefined>["options"]
>;

const DIFF_LIMITS = {
  maxLineDiffLength: 1000, // Process longer lines for word-level diffs
  tokenizeMaxLineLength: 1000,
} as const;

export const DIFF_COLLAPSED_CONTEXT_THRESHOLD = 6;

const DIFF_CONTEXT = {
  collapsedContextThreshold: DIFF_COLLAPSED_CONTEXT_THRESHOLD,
  expansionLineCount: 100, // Load context in smaller chunks
} as const;

/**
 * Injected into the @pierre/diffs Shadow DOM via the `unsafeCSS` option (@layer unsafe).
 *
 * @pierre/diffs@1.7.2 emits `@layer rendered` `:host` defaults (#24292e / #fff) inside
 * Shadow DOM, so base --diffs-bg/--diffs-fg overrides must live here in `@layer unsafe`
 * to win the cascade while other tokens inherit from `.diffs-theme` in global.css.
 */
const DIFF_UNSAFE_CSS = `
  :host,
  [data-diffs] {
    --diffs-bg: var(--background);
    --diffs-dark-bg: var(--background);
    --diffs-light-bg: var(--background);
    --diffs-fg: var(--foreground);
    --diffs-dark: var(--foreground);
    --diffs-light: var(--foreground);
  }
  [data-line],
  [data-column-number],
  [data-column-content] {
    transition: none;
  }

  :host,
  pre,
  [data-diff],
  [data-file] {
    inline-size: 100%;
    max-inline-size: 100%;
    min-inline-size: 0;
  }

  [data-code] {
    inline-size: 100%;
    min-inline-size: 100%;
    max-inline-size: 100%;
    justify-self: stretch;
    align-self: stretch;
  }

  [data-content] {
    inline-size: 100%;
    max-inline-size: 100%;
    min-inline-size: 0;
  }

  /* Hunk separator: subtle hover — only boost text opacity, no background.
     A full-row background highlight is too harsh across the wide gutter. */
  [data-separator-wrapper] { cursor: pointer; }
  [data-separator-wrapper]:hover [data-separator-content] { opacity: 1; }
`;

export function useDiffOptions<LAnnotation = undefined>(): DiffOptions<LAnnotation> {
  const { actualTheme } = useTheme();
  const { data: settings } = useSettings();

  const diffStyle = settings?.diff_view_mode === "split" ? "split" : "unified";
  const themeType = actualTheme === "dark" ? ("dark" as const) : ("light" as const);

  return useMemo(
    () => ({
      diffStyle,
      lineDiffType: "word-alt" as const,
      diffIndicators: "bars" as const,
      themeType,
      theme: { dark: "github-dark" as const, light: "github-light" as const },
      hunkSeparators: "line-info" as const,
      maxLineDiffLength: DIFF_LIMITS.maxLineDiffLength,
      tokenizeMaxLineLength: DIFF_LIMITS.tokenizeMaxLineLength,
      collapsedContextThreshold: DIFF_CONTEXT.collapsedContextThreshold,
      expansionLineCount: DIFF_CONTEXT.expansionLineCount,
      unsafeCSS: DIFF_UNSAFE_CSS,
    }),
    [diffStyle, themeType]
  );
}
