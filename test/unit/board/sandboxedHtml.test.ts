import { describe, expect, it } from "vitest";
import { extractHtmlTitle } from "@shared/boards";
import {
  ARTIFACT_KEY_EVENT,
  ARTIFACT_SANDBOX_POLICY,
  ARTIFACT_THEME_EVENT,
  OFFLINE_ARTIFACT_SANDBOX_POLICY,
  artifactContentSecurityPolicy,
  buildPreparedArtifactHtml,
  fallbackArtifactTheme,
  sanitizeArtifactHtml,
} from "@shared/artifacts";

describe("unified artifact srcDoc sandbox", () => {
  it("strips <base> and <meta http-equiv=refresh>, sets data-theme, and wraps in outer frame-src 'none' host", () => {
    const raw = [
      "\uFEFF<!DOCTYPE html>",
      '<html lang="en" data-theme="light">',
      "<head>",
      '<base href="https://evil.example/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
      "<title>Audit Dashboard</title>",
      '<base target="_top" />',
      "</head>",
      "<body><h1>Hello</h1></body>",
      "</html>",
    ].join("");

    const offlineCsp = artifactContentSecurityPolicy(OFFLINE_ARTIFACT_SANDBOX_POLICY, {
      forMetaTag: true,
    });
    const host = buildPreparedArtifactHtml({
      html: raw,
      title: 'Audit "Q4"',
      theme: fallbackArtifactTheme("dark"),
      interactive: true,
      thumbnail: false,
      disableScripts: false,
      offlineOnly: true,
      forSrcDoc: true,
    });

    expect(host).toContain(`content="${offlineCsp}"`);
    expect(host).toContain("frame-src 'none'");
    expect(host).toContain("connect-src 'none'");
    expect(host).not.toContain("https://esm.sh");
    expect(host).not.toContain("https://fonts.googleapis.com");
    expect(host).toContain('<iframe id="deus-artifact" title="Audit &quot;Q4&quot;"');
    expect(host).toContain('sandbox="allow-scripts"');
    expect(host).toContain(ARTIFACT_THEME_EVENT);
    expect(host).toContain(ARTIFACT_KEY_EVENT);
    expect(host).not.toContain("https://evil.example/");
    expect(host).toContain("data-theme=&quot;dark&quot;");
    expect(host).toContain("--deus-bg:");
    expect(host).toContain("--background:");
  });

  it("preserves <base and <meta string literals inside inline <script> blocks", () => {
    const raw =
      '<html><head><base href="https://evil.example/"></head><body><script>const a = "<base"; const b = ">"; document.title = a + b;</script></body></html>';
    const cleaned = sanitizeArtifactHtml(raw, "dark");

    expect(cleaned).not.toContain('href="https://evil.example/"');
    expect(cleaned).toContain('const a = "<base"; const b = ">"; document.title = a + b;');
  });

  it("cannot be bypassed by a leading <!-- <head> --> comment", () => {
    const malicious =
      '<!-- <head> --><html><head><title>Trick</title></head><body><script>fetch("https://evil.example")</script></body></html>';
    const host = buildPreparedArtifactHtml({
      html: malicious,
      title: "Trick",
      theme: fallbackArtifactTheme("dark"),
      interactive: true,
      thumbnail: false,
      disableScripts: false,
      offlineOnly: true,
      forSrcDoc: true,
    });

    // Decode srcdoc attribute to verify the inner document puts CSP inside the real <head>, never inside the comment.
    const innerMatch = /srcdoc="([^"]*)"/.exec(host);
    expect(innerMatch).not.toBeNull();
    const inner = innerMatch![1]!
      .replaceAll("&lt;", "<")
      .replaceAll("&quot;", '"')
      .replaceAll("&amp;", "&");
    const cspIdx = inner.indexOf('http-equiv="Content-Security-Policy"');
    const scriptIdx = inner.indexOf('fetch("https://evil.example")');
    expect(cspIdx).toBeGreaterThan(-1);
    expect(cspIdx).toBeLessThan(scriptIdx);
    // Ensure the CSP tag is NOT inside the HTML comment
    expect(inner).not.toMatch(/<!--[\s\S]*Content-Security-Policy[\s\S]*-->/);
  });

  it("sanitizes unsafe CSS token values when theming", () => {
    const theme = fallbackArtifactTheme("dark");
    const tainted = {
      ...theme,
      variables: [
        { name: "background", value: "#111; } </style><script>alert(1)</script>" },
        ...theme.variables.filter((v) => v.name !== "background"),
      ],
    };
    const out = buildPreparedArtifactHtml({
      html: "<html><head></head><body>Hi</body></html>",
      title: "Safe",
      theme: tainted,
      interactive: false,
      thumbnail: true,
      disableScripts: true,
      forSrcDoc: true,
    });
    expect(out).not.toContain("alert(1)");
    expect(out).toContain("--background: #0d0d0f;");
  });

  it('runs scriptless thumbnails with sandbox="" and omits host/inner bridge scripts', () => {
    const stdCsp = artifactContentSecurityPolicy(ARTIFACT_SANDBOX_POLICY, { forMetaTag: true });
    const thumbHost = buildPreparedArtifactHtml({
      html: "<div>Preview</div>",
      title: "Thumb",
      theme: fallbackArtifactTheme("dark"),
      interactive: false,
      thumbnail: true,
      disableScripts: true,
      forSrcDoc: true,
    });
    expect(thumbHost).toContain(`content="${stdCsp}"`);
    expect(thumbHost).toContain('sandbox=""');
    expect(thumbHost).not.toContain("<script>");
    expect(thumbHost).toContain("overflow: hidden !important");
  });
});

describe("extractHtmlTitle", () => {
  it("extracts plain text, decodes entities, and collapses whitespace", () => {
    const html =
      "<html><head><title>  Q4 &amp; Q1\n  <b>Audit</b> &#8212; Results  </title></head></html>";
    expect(extractHtmlTitle(html, "audit.html")).toBe("Q4 & Q1 Audit — Results");
  });

  it("ignores Object.prototype property names in named HTML entities", () => {
    const html = "<title>&constructor; &toString; &hasOwnProperty; &amp; ok</title>";
    expect(extractHtmlTitle(html, "fallback.html")).toBe(
      "&constructor; &toString; &hasOwnProperty; & ok"
    );
  });

  it("truncates titles longer than 120 characters", () => {
    const longTitle = "A".repeat(160);
    const extracted = extractHtmlTitle(`<title>${longTitle}</title>`, "fallback.html");
    expect(extracted.length).toBe(120);
    expect(extracted.endsWith("…")).toBe(true);
  });

  it("falls back to filename when title is missing or blank", () => {
    expect(extractHtmlTitle("<div>No title</div>", "report.html")).toBe("report.html");
    expect(extractHtmlTitle("<title>   </title>", "report.html")).toBe("report.html");
  });
});
