import { describe, expect, it } from "vitest";
import { extractHtmlTitle } from "@shared/boards";
import {
  buildSandboxedFrameHost,
  buildSandboxedHtml,
  readDeusThemeTokens,
  SANDBOXED_HTML_CSP,
} from "@/features/file-browser/lib/sandboxedHtml";

describe("buildSandboxedHtml", () => {
  it("prepends strict offline CSP at byte 0 before untrusted bytes and strips <base> and meta refresh", () => {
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

    const wrapped = buildSandboxedHtml(raw, "dark");
    expect(
      wrapped.startsWith(
        `<!DOCTYPE html><html data-theme="dark"><head><meta http-equiv="Content-Security-Policy" content="${SANDBOXED_HTML_CSP}">`
      )
    ).toBe(true);
    expect(wrapped).not.toMatch(/<base\b/i);
    expect(wrapped).not.toMatch(/http-equiv\s*=\s*["']?refresh/i);
    expect(wrapped).toContain('id="deus-theme"');
    expect(wrapped).toContain("--deus-bg:");
    expect(wrapped).toContain("--deus-accent:");
    expect(wrapped).toContain("if(e.source!==window.parent)return;");
    expect(wrapped).toContain('type:"deus:escape"');
  });

  it("preserves <base and <meta string literals inside inline <script> blocks", () => {
    const raw =
      '<html><head><base href="https://evil.example/"></head><body><script>const a = "<base"; const b = ">"; document.title = a + b;</script></body></html>';
    const wrapped = buildSandboxedHtml(raw, "dark");

    expect(wrapped).not.toContain('href="https://evil.example/"');
    expect(wrapped).toContain('const a = "<base"; const b = ">"; document.title = a + b;');
  });

  it("cannot be bypassed by a leading <!-- <head> --> comment", () => {
    const malicious =
      '<!-- <head> --><html><head><title>Trick</title></head><body><script>fetch("https://evil.example")</script></body></html>';
    const wrapped = buildSandboxedHtml(malicious, "dark");

    const cspIndex = wrapped.indexOf(`content="${SANDBOXED_HTML_CSP}"`);
    const commentIndex = wrapped.indexOf("<!-- <head> -->");
    expect(cspIndex).toBeGreaterThan(0);
    expect(commentIndex).toBeGreaterThan(cspIndex);
  });

  it("wraps bare HTML fragments with the same byte-0 CSP header", () => {
    const wrapped = buildSandboxedHtml('<div id="app">Fragment</div>', "light");
    expect(wrapped).toMatch(
      /^<!DOCTYPE html><html data-theme="light"><head><meta http-equiv="Content-Security-Policy"/
    );
    expect(wrapped).toContain("color-scheme:light;");
    expect(wrapped.endsWith('<div id="app">Fragment</div>')).toBe(true);
  });

  it("sanitizes unsafe CSS token values", () => {
    const raw = '<html data-theme="light"><head></head><body>Hi</body></html>';
    const wrapped = buildSandboxedHtml(raw, "dark", {
      bg: "#111; } </style><script>alert(1)</script>",
      surface: "#141417",
      border: "#24242a",
      text: "#ffffff",
      textMuted: "#999999",
      accent: "#5b8cff",
    });

    expect(wrapped).toMatch(/^<!DOCTYPE html><html data-theme="dark">/);
    expect(wrapped).not.toContain("alert(1)");
    expect(wrapped).toContain("--deus-bg:#0d0d0f;");
    expect(wrapped).toContain("--deus-surface:#141417;");
  });

  it("injects non-interactive overflow-hidden rules and omits bridge script in thumbnail mode", () => {
    const wrapped = buildSandboxedHtml("<div>Preview</div>", "dark", undefined, {
      thumbnail: true,
    });
    expect(wrapped).toContain(
      "html,body{overflow:hidden!important;pointer-events:none!important;user-select:none!important;}"
    );
    expect(wrapped).not.toContain("<script>");
  });

  it("wraps interactive artifacts in an outer host carrying SANDBOXED_HTML_CSP (frame-src 'none' + offline data/blob assets)", () => {
    const inner = buildSandboxedHtml('<h1>"Quoted" & <Report></h1>', "dark");
    const host = buildSandboxedFrameHost(inner, 'Audit "Q4"');
    expect(host).toContain(`content="${SANDBOXED_HTML_CSP}"`);
    expect(host).toContain("frame-src 'none'");
    expect(host).toContain("img-src data: blob:");
    expect(host).toContain("font-src data:");
    expect(host).toContain('<iframe id="deus-artifact" title="Audit &quot;Q4&quot;"');
    expect(host).toContain('sandbox="allow-scripts"');
    expect(host).toContain('e.source===window.parent&&e.data&&e.data.type==="deus:theme"');
    expect(host).toContain('e.source===frame.contentWindow&&e.data&&e.data.type==="deus:escape"');

    const thumbHost = buildSandboxedFrameHost(inner, "Thumb", { thumbnail: true });
    expect(thumbHost).toContain(`content="${SANDBOXED_HTML_CSP}"`);
    expect(thumbHost).toContain('sandbox=""');
    expect(thumbHost).not.toContain("<script>");
  });

  it("returns safe dark and light fallback tokens when no DOM is present", () => {
    const dark = readDeusThemeTokens("dark", undefined);
    const light = readDeusThemeTokens("light", undefined);
    expect(dark.bg).not.toBe(light.bg);
    expect(dark.text).not.toBe(light.text);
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
