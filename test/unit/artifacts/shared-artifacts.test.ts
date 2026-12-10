import { describe, expect, it } from "vitest";
import {
  ARTIFACT_SANDBOX_POLICY,
  ARTIFACT_SNAPSHOT_ELEMENT_ID,
  artifactContentSecurityPolicy,
  artifactPermissionsPolicy,
  bakeStaticArtifactHtml,
  compileArtifactSource,
  fallbackArtifactTheme,
  hasArtifactEmbeds,
  sanitizeArtifactHtml,
  splitMarkdownArtifactEmbeds,
  withArtifactLibrary,
  withArtifactPreviewBridges,
} from "@shared/artifacts";

describe("shared/artifacts", () => {
  it("compiles HTML + data.json + theme.css + tokens.css and emits actionable warnings", () => {
    const html = `<!doctype html>
<html>
  <head>
    <meta name="deus-embed-aspect" content="99:1" />
    <title>Test &amp; Demo</title>
    <script src="https://cdn.example.com/lib.js"></script>
  </head>
  <body>
    <img src="https://example.com/pic.png" />
    <script>
      window.parent.postMessage({ type: "x" }, "*");
      fetch("https://api.example.com/data");
    </script>
  </body>
</html>`;

    const compiled = compileArtifactSource({
      directory: "test-demo",
      html,
      dataJson: JSON.stringify({ score: 42 }),
      themeCss: ".box { color: red; }",
      tokensCss: ":root { --background: #000; --custom-gap: 12px; }",
    });

    expect(compiled.title).toBe("Test & Demo");
    expect(compiled.embedAspect).toBe("16:9"); // falls back on invalid aspect
    expect(compiled.html).toContain(`id="${ARTIFACT_SNAPSHOT_ELEMENT_ID}"`);
    expect(compiled.html).toContain('"score":42');
    expect(compiled.html).toContain(".box { color: red; }");
    expect(compiled.html).toContain("--custom-gap: 12px;");

    // Actionable static linter warnings
    expect(compiled.warnings.some((w) => w.includes("99:1"))).toBe(true);
    expect(compiled.warnings.some((w) => w.includes("postMessage"))).toBe(true);
    expect(compiled.warnings.some((w) => w.includes("cdn.example.com"))).toBe(true);
    expect(compiled.warnings.some((w) => w.includes("example.com/pic.png"))).toBe(true);
    expect(compiled.warnings.some((w) => w.includes("fetch"))).toBe(true);
    expect(compiled.warnings.some((w) => w.includes("--background"))).toBe(true);
  });

  it("merges React 19 + deus SDK into an existing importmap without clobbering author mappings", () => {
    const html = `<!doctype html><html><head>
      <script type="importmap">{"imports":{"custom-pkg":"https://esm.sh/custom@1"}}</script>
    </head><body></body></html>`;

    const out = withArtifactLibrary(html);
    expect(out).toContain('"custom-pkg":"https://esm.sh/custom@1"');
    expect(out).toContain('"react":"https://esm.sh/react@');
    expect(out).toContain('"deus":"data:text/javascript;charset=utf-8,');
    expect(out).toContain('"conductor":"data:text/javascript;charset=utf-8,');
  });

  it("bakes standalone static HTML without desktop bridges and honors theme opt-out", () => {
    const theme = fallbackArtifactTheme("dark");
    const normal = bakeStaticArtifactHtml({
      html: "<!doctype html><html><head><title>A</title></head><body>Hi</body></html>",
      theme,
    });
    expect(normal).toContain("--background:");
    expect(normal).toContain('"deus":"data:text/javascript;charset=utf-8,');
    expect(normal).not.toContain("deus:artifact-annotation");
    expect(normal).not.toContain("deus:artifact-key");

    const optOut = bakeStaticArtifactHtml({
      html: '<!doctype html><html><head><meta name="deus-theme" content="none"></head><body>Brand</body></html>',
      theme,
    });
    expect(optOut).not.toContain("--deus-bg:");
    expect(optOut).toContain('"deus":"data:text/javascript;charset=utf-8,');

    const withBridges = withArtifactPreviewBridges(normal, { interactive: true });
    expect(withBridges).toContain("deus:artifact-annotation");
    expect(withBridges).toContain("deus:artifact-key");
    expect(withBridges).toContain("deus:artifact-theme");
  });

  it("splits markdown <artifact> embeds cleanly while ignoring code spans/fences and partial streams", () => {
    const id = "12345678-1234-4234-8234-1234567890ab";
    const md = [
      "Here is the flow:",
      "",
      "```html",
      `<artifact id="${id}" version="1"></artifact>`,
      "```",
      "",
      `Inline example: \`<artifact id="${id}" version="2"></artifact>\``,
      "",
      `<artifact id="${id}" version="3"></artifact>`,
      "",
      "And a summary.",
    ].join("\n");

    expect(hasArtifactEmbeds(md)).toBe(true);
    const segments = splitMarkdownArtifactEmbeds(md, { streaming: false });
    const artifactSegs = segments.filter((s) => s.kind === "artifact");
    expect(artifactSegs).toEqual([{ kind: "artifact", id, version: 3 }]);

    // Streaming suppression strips partial trailing <artifact... tag
    const streamingSegments = splitMarkdownArtifactEmbeds(
      `Done!\n\n<artifact id="${id}" version="1"></artifa`,
      { streaming: true }
    );
    expect(streamingSegments).toEqual([{ kind: "markdown", text: "Done!\n\n" }]);

    // Prefixed attributes like data-id / data-version must never shadow real id / version
    const prefixed = splitMarkdownArtifactEmbeds(
      `<artifact data-id="00000000-0000-4000-8000-000000000000" id="${id}" data-version="99" version="4"></artifact>`,
      { streaming: false }
    );
    expect(prefixed).toEqual([{ kind: "artifact", id, version: 4 }]);
  });

  it("strips <base> and <meta http-equiv=refresh> while setting initial data-theme", () => {
    const hostile = [
      "<!doctype html>",
      "<html><head>",
      '<base href="https://evil.example/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
      "<title>Safe</title></head><body>",
      `<script>const s = '<meta http-equiv="refresh" content="0">';</script>`,
      "</body></html>",
    ].join("");
    const cleaned = sanitizeArtifactHtml(hostile, "dark");
    expect(cleaned).not.toContain("https://evil.example/");
    expect(cleaned).not.toContain("<base");
    expect(cleaned).toContain('data-theme="dark"');
    // Preserves script literal string contents untouched
    expect(cleaned).toContain(`const s = '<meta http-equiv="refresh" content="0">';`);
  });

  it("enforces strict CSP and Permissions-Policy headers", () => {
    const headerCsp = artifactContentSecurityPolicy(ARTIFACT_SANDBOX_POLICY);
    expect(headerCsp).toContain("connect-src 'none'");
    expect(headerCsp).toContain("https://esm.sh");
    expect(headerCsp).toContain("sandbox allow-scripts");

    const metaCsp = artifactContentSecurityPolicy(ARTIFACT_SANDBOX_POLICY, { forMetaTag: true });
    expect(metaCsp).not.toContain("sandbox allow-scripts");

    const perm = artifactPermissionsPolicy(ARTIFACT_SANDBOX_POLICY);
    expect(perm).toContain("camera=()");
    expect(perm).toContain("microphone=()");
    expect(perm).toContain("geolocation=()");
  });
});
