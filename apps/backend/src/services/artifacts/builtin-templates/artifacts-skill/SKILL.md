---
name: deus-artifacts
description: Create or revise an interactive HTML page in Deus chat or on a board. Use when someone asks for an artifact, mentions a template with @, wants to save a design for reuse, or would benefit from exploring the work visually.
---

# Deus artifacts

An artifact is a snapshot of your work. The person sees a preview in chat or on a board. Opening it gives them the interactive page, version history, comments and a standalone HTML download.

## Choose a format

Use an explicitly mentioned template. Otherwise choose the smallest page that answers the question. A short text answer is enough for a single fact.

| What the reader needs                | Template                                                                                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| See what changed in the same view    | `before-after` with two aligned screenshots or mockups                                    |
| Follow a task from start to finish   | `walkthrough` for guided steps, `ui-prototype` for free exploration                       |
| Compare options and make a choice    | `comparison` with trade-offs and a recommendation                                         |
| Find something in a collection       | `catalog` for a searchable reference, `audit` for findings by severity                    |
| Understand a system                  | `diagram` for connections, `sequence-diagram` for the order of messages                   |
| Understand a run                     | `timeline` for overlaps and handoffs, `performance` for measured differences between runs |
| Review results or present a proposal | `dashboard` for key numbers, `slideshow` for a presentation                               |

## Workflow

1. **Check the available templates.** The list in the prompt or `ListArtifactTemplates` includes the person's own templates and respects their settings. For a match, call `GetArtifactTemplate` and copy the example at `htmlPath` into the workspace. Follow its instructions. Keep the visual language and change the layout to fit the content. Start from a blank page if needed.
2. **Write `.context/artifacts/<name>/index.html`**, `<name>` in lowercase letters, digits and hyphens, the page at most 8 MB. Beside it, if you want:
   - `data.json` (at most 1 MB): the page's data.
   - `theme.css` (at most 256 KB): the page's own styles.
   - `tokens.css` (at most 256 KB): the page's own custom properties. Don't redefine Deus's theme variables there.
3. **Check the page.** Replace every sample name and number. Check the inline card at a narrow phone width and the full page in both themes. Keep the main result visible, let long labels wrap and put wide tables in their own scrolling region. Test the controls with touch and keyboard, including empty results.
4. **Call `PublishArtifact`** with `directory: "<name>"`, and `template` and `templateVersion` when you started from a template. Fix every warning it returns and publish again. Publishing unchanged files makes no new version.
5. **Put the `embed` it returns on its own line** in your reply or in `post_to_board`'s `body`:
   ```html
   <artifact id="01960000-0000-7000-8000-000000000000" version="1"></artifact>
   ```
   Keep the words around it short: the page does the explaining.

For board posts, put the outcome and any question in the post itself. Keep `@you` and the numbered choices together outside the artifact so the person can answer on a phone. Use the artifact for the evidence behind the decision.

For a revision, edit the original files and publish the same directory again. If feedback names a version, check which version the person saw. Use their excerpt, selector or sketch to locate the change. Earlier published versions stay available in the viewer.

## Data: `data.json` and the `deus` module

Gather facts from the source before publishing. Label estimates and proposed screens. Small examples can live in the HTML. For computed views, put the inputs in `data.json` and read them with the `deus` module. `artifact.data()` returns an object whose `data` is the parsed file, or `null` when there is none:

```html
<script type="module">
  import { artifact } from "deus";

  const { data } = await artifact.data();
  // render with data
</script>
```

`PublishArtifact` puts `data.json` into the published page, so the data stays with the page when it is downloaded.

## Libraries: `esm.sh` and React 19

Every page gets an import map with React 19 (`react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`) and `deus`. Import anything else from `https://esm.sh/<package>@<version>` (for example `mermaid@11`, `d3@7`, `recharts`), with its version pinned. Use `?external=react,react-dom` on React libraries so they share that React instance. Stylesheets can come from `esm.sh` and Google Fonts. For an offline page, keep all scripts, styles and media inline.

## Theme

Deus sets its theme's CSS variables on `:root` and `data-theme="dark"` or `"light"` on `<html>`, and updates both when the person switches theme. Use them so the page matches the app:

- Surfaces: `--background`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--secondary`, `--muted`, `--accent`, `--highlight`, `--highlight-foreground`
- Text and borders: `--foreground`, `--text-secondary`, `--border-subtle`, `--muted-foreground`, `--secondary-foreground`, `--accent-foreground`, `--faint`, `--border`, `--input`, `--ring`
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
- **Outside files**: use inline SVG or embed images and video as `data:` URLs. The reader cannot load a relative path from your checkout.

`PublishArtifact` warns about most of these. When the page throws an error while the person views it, Fix puts the errors in their current draft. They decide whether to send it.

## Details that matter

- **A clear `<title>`**: the card, the viewer, the Artifacts tab and boards show it.
- **Mermaid** can't read CSS `color-mix()` colours in `themeVariables`. Resolve the colours first (the `diagram` template does it with a 1×1 `<canvas>`) and give the SVG explicit `width` and `height` from its `viewBox`.

## Save a reusable template

When asked to keep a design, use `SaveArtifactTemplate`. Choose a short lowercase id with hyphens, a one-sentence description, instructions on what to gather and change, and an `htmlPath` inside this workspace. Make a separate sample page with fictional data, inline styles and working controls. The tool saves just the HTML, so include any example data and CSS in that file. Leave the original artifact intact.

Check existing ids first, including disabled ones. Reuse an id for an intentional update, choose a fresh one for a variant. Use `DeleteArtifactTemplate` only for a custom template the person asks you to remove. Built-ins can be disabled in Settings → Artifacts.
