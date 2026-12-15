---
name: deus-artifacts
description: Make an artifact, an HTML page Deus shows inline in chats and on boards (a diagram, report, prototype, dashboard, comparison or slide deck). Covers the files in `.context/artifacts/<name>/`, `PublishArtifact`, `data.json` through `import { artifact } from "deus"`, `esm.sh` modules, Deus's theme tokens, the card's shape, templates, and what the sandbox blocks.
---

# Deus artifacts

An artifact is an HTML page you write in `.context/artifacts/<name>/index.html` and publish with `PublishArtifact`. The `embed` tag it returns, put in a reply or a board post, shows the page inline. The person can use it there, open it full size and switch between its versions, mark parts of it to add feedback to their chat or board draft, and download it as one standalone `.html` file.

## Workflow

1. **Start from a template** when one fits: `diagram`, `sequence-diagram`, `performance`, `ui-prototype`, `dashboard`, `comparison`, `audit`, `slideshow`, or one the person made (`ListArtifactTemplates`). `GetArtifactTemplate` returns its instructions and the `htmlPath` of its example page: copy that file to `.context/artifacts/<name>/index.html` and adapt it.
2. **Write `.context/artifacts/<name>/index.html`**, `<name>` in lowercase letters, digits and hyphens, the page at most 8 MB. Beside it, if you want:
   - `data.json` (at most 1 MB): the page's data.
   - `theme.css` (at most 256 KB): the page's own styles.
   - `tokens.css` (at most 256 KB): the page's own custom properties. Don't redefine Deus's theme variables there.
3. **Call `PublishArtifact`** with `directory: "<name>"`, and `template` and `templateVersion` when you started from a template. Fix every warning it returns and publish again. Publishing unchanged files makes no new version.
4. **Put the `embed` it returns on its own line** in your reply or in `post_to_board`'s `body`:
   ```html
   <artifact id="01960000-0000-7000-8000-000000000000" version="1"></artifact>
   ```
   Keep the words around it short: the page does the explaining.

To change an artifact, edit its files and publish the same `directory` again. Each publish is a new version (`v1`, `v2`, …) the person can switch between.

## Data: `data.json` and the `deus` module

Keep the data in `data.json` and read it with the `deus` module. `artifact.data()` returns an object whose `data` is the parsed file, or `null` when there is none:

```html
<script type="module">
  import { artifact } from "deus";

  const { data } = await artifact.data();
  // render with data
</script>
```

`PublishArtifact` puts `data.json` into the published page, so the data stays with the page when it is downloaded.

## Libraries: `esm.sh` and React 19

Every page gets an import map with React 19 (`react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`) and `deus`. Import anything else from `https://esm.sh/<package>@<version>` (for example `mermaid@11`, `d3@7`, `recharts`), with its version pinned. Stylesheets can come from `esm.sh` and Google Fonts.

## Theme

Deus sets its theme's CSS variables on `:root` and `data-theme="dark"` or `"light"` on `<html>`, and updates both when the person switches theme. Use them so the page matches the app:

- Surfaces: `--background`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--secondary`, `--muted`, `--accent`, `--highlight`, `--highlight-foreground`
- Text and borders: `--foreground`, `--muted-foreground`, `--secondary-foreground`, `--accent-foreground`, `--faint`, `--border`, `--input`, `--ring`
- Brand and status: `--primary`, `--primary-foreground`, `--destructive`, `--destructive-foreground`, `--success`, `--warning`, `--info`, `--chart-1` to `--chart-5`, `--git-green`, `--git-red`, `--git-yellow`
- Type and radius: `--font-sans`, `--font-mono`, `--radius`
- Motion: `--tempo-fast` for controls, `--tempo-moderate` for panels and `--tempo-ease` for easing. Honor `prefers-reduced-motion`.

A mockup with its own complete palette, such as a brand's website, can opt out:

```html
<meta name="deus-theme" content="none" />
```

### Make it feel like Deus

Start with the outcome in a short sentence-case heading. Use the native type the page already inherits. Deus sets body text at 13px, with 24, 18 and 15px headings. Keep prose near 65 characters per line. Use 12px for supporting detail and tabular digits for changing numbers. Save monospace for code and paths.
Group related values with spacing and thin `--border-subtle` dividers. Use `--text-secondary` for descriptions, `--primary` for a selected control or the key data series and status colors for outcomes. Avoid nested cards and decorative badges.
Make the first view meaningful in the chat preview. Let controls wrap and columns stack on a phone. Keep the whole page within the viewport width, with horizontal scrolling inside wide tables or diagrams only.

## The card's shape

`<meta name="deus-embed-aspect" content="…">` in `<head>` sets the inline card's aspect ratio:

- `16:9` (the default): dashboards, prototypes, reports, slide decks
- `2:1`: timelines, rows of numbers, wide diagrams
- `4:3`: tables, audits, comparisons
- `1:1`: square charts and small widgets

## What the sandbox blocks

The page runs in a sandbox with no origin of its own. These fail there, so don't use them:

- **Network**: `fetch`, `XMLHttpRequest`, `WebSocket` and `EventSource`. Put the data in `data.json`.
- **Storage**: `localStorage`, `sessionStorage`, `indexedDB` and `document.cookie` throw a `SecurityError`. Keep state in memory.
- **Forms**: a `<form>` never submits and its `submit` event never fires, so React's `onSubmit` never runs. Handle a button's `click`, and Enter in the input.
- **Dialogs**: `alert`, `confirm` and `prompt` do nothing. Show the message in the page.
- **Leaving the page**: links and `window.open` open nothing, and the page can't embed another (`<iframe>`). Write an address as text.
- **The clipboard**: a Copy button can't write to it.
- **Outside files**: scripts only from `esm.sh`; images only inline `<svg>` or `data:` URLs.

`PublishArtifact` warns about most of these. When the page throws an error while the person views it, the card shows it with a Fix button that brings it to you.

## Details that matter

- **A clear `<title>`**: the card, the viewer, the Artifacts tab and boards show it.
- **Mermaid** can't read CSS `color-mix()` colours in `themeVariables`. Resolve the colours first (the `diagram` template does it with a 1×1 `<canvas>`) and give the SVG explicit `width` and `height` from its `viewBox`.
