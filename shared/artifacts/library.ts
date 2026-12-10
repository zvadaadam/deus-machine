import { insertAtHeadStart } from "./html";
import { ARTIFACT_SNAPSHOT_ELEMENT_ID } from "./types";

const ARTIFACT_LIBRARY_SPECIFIER = "deus";
const REACT_VERSION = "19.3.1";

const REACT_IMPORTS: Record<string, string> = {
  react: `https://esm.sh/react@${REACT_VERSION}`,
  "react/": `https://esm.sh/react@${REACT_VERSION}/`,
  "react-dom": `https://esm.sh/react-dom@${REACT_VERSION}`,
  "react-dom/": `https://esm.sh/react-dom@${REACT_VERSION}/`,
};

const WITHOUT_SNAPSHOT = {
  artifact_data: { data: null },
};

/**
 * Virtual ES module injected via `<script type="importmap">`:
 *
 * ```js
 * import { artifact } from "deus";
 * const { data } = await artifact.data();
 * ```
 *
 * Reads the static snapshot embedded at publish time inside
 * `<script type="application/json" id="deus-artifact-snapshot">`.
 */
export const ARTIFACT_LIBRARY_SOURCE = `const WITHOUT_SNAPSHOT = ${JSON.stringify(WITHOUT_SNAPSHOT)};

function snapshot() {
  const element = document.getElementById(${JSON.stringify(ARTIFACT_SNAPSHOT_ELEMENT_ID)});
  if (!element || !element.textContent) return {};
  try {
    return JSON.parse(element.textContent);
  } catch {
    return {};
  }
}

async function call(name) {
  const saved = snapshot();
  return Object.hasOwn(saved, name) ? saved[name] : WITHOUT_SNAPSHOT[name];
}

export const artifact = {
  data: () => call("artifact_data"),
};
`;

const LIBRARY_DATA_URL = `data:text/javascript;charset=utf-8,${encodeURIComponent(ARTIFACT_LIBRARY_SOURCE)}`;

const LIBRARY_IMPORTS: Record<string, string> = {
  [ARTIFACT_LIBRARY_SPECIFIER]: LIBRARY_DATA_URL,
  // Compatibility alias for templates or pages authored with Conductor's import specifier.
  conductor: LIBRARY_DATA_URL,
};

const IMPORT_MAP_PATTERN =
  /<script\b[^>]*\btype\s*=\s*(["']?)importmap\1(?=[\s>/])[^>]*>([\s\S]*?)<\/script\s*>/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseImportMap(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function importMapScript(importMap: Record<string, unknown>): string {
  const json = JSON.stringify(importMap).replaceAll("<", "\\u003c");
  return `<script type="importmap">${json}</script>`;
}

/**
 * Browsers only honor the first `<script type="importmap">` in a document, so
 * we merge Deus's pinned React + `"deus"` virtual module entries into the page's
 * own import map if it already has one, or prepend a fresh one at `<head>` start.
 */
export function withArtifactLibrary(html: string): string {
  const existing = IMPORT_MAP_PATTERN.exec(html);
  if (existing === null) {
    return insertAtHeadStart({
      html,
      snippet: importMapScript({
        imports: { ...REACT_IMPORTS, ...LIBRARY_IMPORTS },
      }),
    });
  }
  const theirs = parseImportMap(existing[2] ?? "");
  const theirImports = isRecord(theirs.imports) ? theirs.imports : {};
  const mapsReact = Object.keys(REACT_IMPORTS).some((specifier) => specifier in theirImports);
  return (
    html.slice(0, existing.index) +
    importMapScript({
      ...theirs,
      imports: {
        ...(mapsReact ? {} : REACT_IMPORTS),
        ...theirImports,
        ...LIBRARY_IMPORTS,
      },
    }) +
    html.slice(existing.index + existing[0].length)
  );
}
