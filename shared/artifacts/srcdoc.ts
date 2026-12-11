import {
  ARTIFACT_ANNOTATION_REPLY,
  ARTIFACT_ANNOTATION_REQUEST,
  ARTIFACT_ERROR_EVENT,
  ARTIFACT_KEY_EVENT,
  ARTIFACT_READY_EVENT,
  ARTIFACT_THEME_EVENT,
  withArtifactPreviewBridges,
} from "./bridge-scripts";
import { insertAtHeadStart } from "./html";
import { withArtifactLibrary } from "./library";
import {
  ARTIFACT_FRAME_SANDBOX,
  ARTIFACT_SANDBOX_POLICY,
  OFFLINE_ARTIFACT_SANDBOX_POLICY,
  artifactContentSecurityPolicy,
} from "./sandbox-policy";
import { withArtifactTheme, type ArtifactThemeSnapshot } from "./theme";

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

const SRC_DOC_HOST_BRIDGE_SCRIPT =
  `<script>(function(){` +
  `var frame=document.getElementById("deus-artifact");` +
  `var pendingTheme=null;` +
  `var pendingLegacyTheme=null;` +
  `function flush(){` +
  `if(!frame||!frame.contentWindow)return;` +
  `if(pendingTheme)frame.contentWindow.postMessage(pendingTheme,"*");` +
  `if(pendingLegacyTheme)frame.contentWindow.postMessage(pendingLegacyTheme,"*");` +
  `}` +
  `if(frame)frame.addEventListener("load",flush);` +
  `window.addEventListener("focus",function(){if(frame&&frame.contentWindow){try{frame.focus();}catch{}}});` +
  `window.addEventListener("keydown",function(e){` +
  `window.parent.postMessage({type:${JSON.stringify(ARTIFACT_KEY_EVENT)},key:e.key,code:e.code,shiftKey:e.shiftKey,metaKey:e.metaKey,ctrlKey:e.ctrlKey,altKey:e.altKey,repeat:e.repeat},"*");` +
  `},true);` +
  `window.addEventListener("message",function(e){` +
  `var d=e&&e.data;` +
  `if(!d||typeof d!=="object")return;` +
  `if(e.source===window.parent){` +
  `if(d.type===${JSON.stringify(ARTIFACT_THEME_EVENT)}){pendingTheme=d;if(frame&&frame.contentWindow)frame.contentWindow.postMessage(d,"*");}` +
  `else if(d.type==="deus:theme"){pendingLegacyTheme=d;if(frame&&frame.contentWindow)frame.contentWindow.postMessage(d,"*");}` +
  `else if(d.type===${JSON.stringify(ARTIFACT_ANNOTATION_REQUEST)}){if(frame&&frame.contentWindow)frame.contentWindow.postMessage(d,"*");}` +
  `}else if(frame&&e.source===frame.contentWindow){` +
  `if(d.type===${JSON.stringify(ARTIFACT_KEY_EVENT)}||d.type===${JSON.stringify(ARTIFACT_ANNOTATION_REPLY)}||d.type===${JSON.stringify(ARTIFACT_ERROR_EVENT)}||d.type===${JSON.stringify(ARTIFACT_READY_EVENT)}){window.parent.postMessage(d,"*");}` +
  `}` +
  `});` +
  `})();</script>`;

/**
 * Wraps a `srcDoc` artifact in an outer `frame-src 'none'` srcDoc shell so
 * self-navigation (`location.replace`, links) is blocked at the browser CSP
 * boundary on Hosted Web / Mobile while relaying theme, keyboard, and
 * annotation `postMessage` frames transparently.
 */
export function buildArtifactSrcDocHost(input: {
  innerHtml: string;
  title: string;
  disableScripts: boolean;
  csp: string;
}): string {
  const sandboxAttr = input.disableScripts ? "" : ARTIFACT_FRAME_SANDBOX;
  return (
    `<!DOCTYPE html><html><head>` +
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(input.csp)}">` +
    `<style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;display:block;}</style>` +
    `</head><body>` +
    `<iframe id="deus-artifact" title="${escapeHtmlAttr(input.title)}" sandbox="${sandboxAttr}" referrerpolicy="no-referrer" srcdoc="${escapeHtmlAttr(input.innerHtml)}"></iframe>` +
    (input.disableScripts ? "" : SRC_DOC_HOST_BRIDGE_SCRIPT) +
    `</body></html>`
  );
}

/**
 * Prepares HTML for either:
 * - Electron's OS-process-isolated `deus-artifact://` protocol (`forSrcDoc: false`), or
 * - Double-sandboxed `srcDoc` rendering (`forSrcDoc: true`) used on Hosted Web, Mobile,
 *   scriptless board thumbnails (`disableScripts: true`), and strictly offline file
 *   previews (`offlineOnly: true`).
 */
export function buildPreparedArtifactHtml(input: {
  html: string;
  title: string;
  theme: ArtifactThemeSnapshot;
  interactive: boolean;
  thumbnail: boolean;
  disableScripts: boolean;
  offlineOnly?: boolean;
  forSrcDoc: boolean;
}): string {
  const offlineOnly = Boolean(input.offlineOnly);
  const themed = withArtifactTheme({
    html: input.html,
    theme: input.theme,
    includeFonts: !input.disableScripts && !offlineOnly,
    thumbnail: input.thumbnail,
  });

  if (!input.forSrcDoc) {
    // Electron `deus-artifact://` protocol adds `withArtifactLibrary` and HTTP CSP headers.
    return withArtifactPreviewBridges(themed, {
      interactive: input.interactive && !input.thumbnail,
    });
  }

  const policy = offlineOnly ? OFFLINE_ARTIFACT_SANDBOX_POLICY : ARTIFACT_SANDBOX_POLICY;
  const csp = artifactContentSecurityPolicy(policy, { forMetaTag: true });
  const metaCsp = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`;

  const innerBody = input.disableScripts
    ? themed
    : offlineOnly
      ? withArtifactPreviewBridges(themed, {
          interactive: input.interactive && !input.thumbnail,
        })
      : withArtifactLibrary(
          withArtifactPreviewBridges(themed, {
            interactive: input.interactive && !input.thumbnail,
          })
        );
  const innerHtml = insertAtHeadStart({ html: innerBody, snippet: metaCsp });
  return buildArtifactSrcDocHost({
    innerHtml,
    title: input.title,
    disableScripts: input.disableScripts,
    csp,
  });
}
