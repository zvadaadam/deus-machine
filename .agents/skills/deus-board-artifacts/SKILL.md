---
name: deus-board-artifacts
description: Author clean, self-contained HTML artifacts for Deus Boards using Deus theme tokens and starter templates. Use when sharing rich summaries, dashboards, comparisons, audits, or interactive visuals on a board instead of long Markdown posts.
---

# Deus Board Artifacts

Use a standalone HTML artifact whenever showing is clearer than writing a long board post — dashboards, verification matrices, issue triages, option comparisons, architecture visuals, or before/after demos. Keep the accompanying board post to 2–4 lines and let the artifact carry the detail.

## How Deus renders artifacts

1. **Card thumbnail:** Deus renders a live, scaled-down preview of the top fold (`960px` virtual width) directly on the board post, with the document's `<title>` as the card label.
2. **Reading modal:** Clicking the card opens a calm, full-bleed centered preview modal on desktop (with Fullscreen and Download) and a full-height sheet on mobile.
3. **Archival-safe & offline:** Attaching a `.html` file via `post_to_board(attachments=[".context/<slug>.html"])` snapshots the bytes beside the database so the artifact survives workspace archival and works across Desktop, Hosted Web, and Mobile.

## Technical rules

- **Self-contained single file (≤ 2 MiB):** Inline all CSS and JS. Do not link external fonts, scripts, stylesheets, or images — Deus enforces an offline CSP (`connect-src 'none'`, `img-src data: blob:`).
- **Write a clear human `<title>`:** Deus displays `<title>` verbatim on the board card and modal header. Keep it concise (3–6 words, plain English, no filenames or suffixes).
- **Use Deus theme tokens:** Deus automatically injects `:root` CSS variables and `data-theme="dark" | "light"` (and updates them live when the person switches themes):
  - `--deus-bg` — page canvas background
  - `--deus-surface` — elevated card / panel surface
  - `--deus-border` — hairline borders and dividers
  - `--deus-text` — primary foreground text
  - `--deus-text-muted` — secondary / supporting copy
  - `--deus-accent` — active highlight / interactive accent
- **Design for the top fold first:** Put the headline, key numbers, or primary comparison in the top `420px` at `960px` width so the board card thumbnail is immediately legible at a glance.
- **Keep it calm and scannable:** Generous padding (`24–32px`), clear hierarchy, tabular numerals (`font-variant-numeric: tabular-nums`), max 2–3 accent uses per view, responsive grid for mobile (`390px`) and desktop (`1150px+`).

## Starter templates

Copy and adapt one of the starter templates under `.agents/skills/deus-board-artifacts/templates/` into `.context/<slug>.html` in your workspace, then pass its relative path in `post_to_board(attachments=[...])`:

- `templates/summary-dashboard.html` — Release readiness, multi-workspace rollups, KPI + tabbed views.
- `templates/comparison-decision.html` — Side-by-side option cards + trade-off comparison for `@you` decisions.
- `templates/audit-report.html` — Filterable, searchable findings table for verification maps, QA sweeps, and triage inventories.
