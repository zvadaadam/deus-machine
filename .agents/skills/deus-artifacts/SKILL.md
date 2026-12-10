---
name: deus-artifacts
description: Author rich, interactive HTML artifacts (UI prototypes, website mockups, Mermaid diagrams, performance reports, dashboards, comparisons, audits, slide decks) for Deus Machine chats and boards. Covers `.context/artifacts/<dir>/`, `PublishArtifact`, `data.json` + `import { artifact } from "deus"`, `esm.sh` ES modules, Deus theme tokens, aspect ratios, templates, and sandbox constraints.
---

# Deus Interactive Artifacts

An artifact is an interactive HTML page you write inside `.context/artifacts/<name>/index.html`, publish with `PublishArtifact`, and embed inline in chat replies or board posts via the returned `<artifact id="..." version="..."></artifact>` tag. Users can interact with it inline, open it in a full-window viewer with version history, visually annotate elements or sketch feedback directly back into chat, download a standalone `.html` file, or publish it as a shareable static web page.

## Workflow

1. **Check templates first** if the request matches a `diagram`, `sequence-diagram`, `performance` report, `ui-prototype`, `dashboard`, `comparison`, `audit`, `slideshow`, or a user-created template (`ListArtifactTemplates` / `GetArtifactTemplate`). Start by reading or copying the template's `htmlPath` into `.context/artifacts/<name>/index.html` and adapting it.
2. **Author `.context/artifacts/<name>/index.html`** (kebab-case directory name, max 8 MB).
   - Optional sibling `data.json` (max 1 MB) for structured datasets.
   - Optional sibling `theme.css` (max 256 KB) for page-specific styling.
   - Optional sibling `tokens.css` (max 256 KB) for page-specific custom properties (do NOT override Deus's own theme variables inside `tokens.css`).
3. **Publish with `PublishArtifact`** (`directory: "<name>"`, plus `template` and `templateVersion` when derived from a template).
   - Inspect `warnings` in the response. Fix any warnings and re-run `PublishArtifact` (identical bytes deduplicate automatically without bumping the version).
4. **Embed in chat or board posts:** place the exact `embed` string returned by `PublishArtifact` on its own line in your Markdown reply or `post_to_board(body=...)`:
   ```html
   <artifact id="01960000-0000-7000-8000-000000000000" version="1"></artifact>
   ```
   Keep surrounding prose concise — let the interactive artifact do the heavy lifting.

## Reading `data.json` with the `deus` library

Keep raw data in `data.json` next to `index.html` and read it via the built-in `deus` ES module (never call `window.parent.postMessage` or `fetch("./data.json")`):

```html
<script type="module">
  import { artifact } from "deus";

  const data = await artifact.data();
  // render with data...
</script>
```

Because `PublishArtifact` embeds `data.json` into the immutable HTML snapshot, reading `artifact.data()` continues to work identically when the user downloads the `.html` file or shares it as a static web page.

## Dependencies (`esm.sh` + React 19)

Artifacts run inside a strict sandbox with network `fetch()` blocked (`connect-src 'none'`), while ES module scripts and stylesheets from `https://esm.sh` (and Google Fonts stylesheets/fonts) are allowed. Deus automatically merges a pinned React 19 importmap into every page:

- `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`, `deus`
- Any other library can be imported directly from `https://esm.sh/<pkg>@<version>` (e.g. `mermaid@11`, `lucide-react`, `recharts`, `d3`).
- Prefer pinning major/exact versions (`https://esm.sh/mermaid@11`) for stability across versions and shared links.

## Theme Tokens & Light/Dark Support

Deus injects `:root` CSS variables and `<html data-theme="dark" | "light">` and updates them live when the user toggles theme:

- Surfaces: `--background`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--secondary`, `--muted`, `--accent`, `--highlight`, `--highlight-foreground`
- Text & borders: `--foreground`, `--muted-foreground`, `--secondary-foreground`, `--accent-foreground`, `--faint`, `--border`, `--input`, `--ring`
- Brand & status: `--primary`, `--primary-foreground`, `--destructive`, `--destructive-foreground`, `--success`, `--warning`, `--info`, `--chart-1` .. `--chart-5`, `--git-green`, `--git-red`, `--git-yellow`
- Typography & radii: `--font-sans`, `--font-mono`, `--radius`

Opt out only when building a bespoke brand/marketing website mockup that defines its own complete palette:

```html
<meta name="deus-theme" content="none" />
```

## Inline Embed Aspect Ratio

Set `<meta name="deus-embed-aspect" content="...">` in `<head>` to choose how tall the inline card should be:

- `16:9` (default) — dashboards, interactive app prototypes, performance reports, slide decks, product mockups
- `2:1` — compact timelines, KPI strips, wide horizontal architecture diagrams
- `4:3` — detailed tables, audits, comparison matrices
- `1:1` — square visualizations or compact interactive widgets

## Quality & Sandbox Rules

- **No network calls (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`)** — blocked by CSP. Embed data in `data.json` or inline JSON.
- **No external `http(s)` `<img src>`** — blocked by CSP (`img-src data: blob:`). Use inline `<svg>` or `data:` URIs.
- **No external scripts outside `https://esm.sh`** — blocked by CSP.
- **Clear `<title>`** — shown in the inline card footer, viewer modal, Artifacts tab, boards, and shared web page.
- **Mermaid Canvas Tip** — Mermaid cannot parse CSS `color-mix()` strings in `themeVariables`; flatten computed colors via a 1x1 `<canvas>` helper and set explicit `width`/`height` attributes from `svg.viewBox.baseVal` (see the built-in `diagram` template).
- **Iterating on an artifact** — edit `.context/artifacts/<name>/index.html` and call `PublishArtifact` again with the same `directory`. Deus increments the version automatically (`v1 → v2 → ...`) so the user can compare revisions in the version picker.
