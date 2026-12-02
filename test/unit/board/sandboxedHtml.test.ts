import { describe, expect, it } from "vitest";
import { extractHtmlTitle } from "@shared/boards";
import {
  buildSandboxedHtml,
  readDeusThemeTokens,
  SANDBOXED_HTML_CSP,
} from "@/features/file-browser/lib/sandboxedHtml";

describe("buildSandboxedHtml", () => {
  it("injects strict offline CSP as the first tag inside <head> and strips <base> tags", () => {
    const raw = [
      "<!DOCTYPE html>",
      "<html>",
      "<head>",
      '<base href="https://evil.example/">',
      "<title>Audit Dashboard</title>",
      '<base target="_top" />',
      "</head>",
      "<body><h1>Hello</h1></body>",
      "</html>",
    ].join("");

    const wrapped = buildSandboxedHtml(raw, "dark");
    expect(wrapped).toContain(
      `<head><meta http-equiv="Content-Security-Policy" content="${SANDBOXED_HTML_CSP}">`
    );
    expect(wrapped).not.toMatch(/<base\b/i);
    expect(wrapped).toContain('<html data-theme="dark">');
    expect(wrapped).toContain('id="deus-theme"');
    expect(wrapped).toContain("--deus-bg:");
    expect(wrapped).toContain("--deus-accent:");
    expect(wrapped).toContain('d.type!=="deus:theme"');
  });

  it("synthesizes <head> when <html> exists without a <head>", () => {
    const raw = '<html lang="en"><body><p>Body only</p></body></html>';
    const wrapped = buildSandboxedHtml(raw, "light");

    expect(wrapped).toMatch(
      /^<html lang="en" data-theme="light"><head><meta http-equiv="Content-Security-Policy"/
    );
    expect(wrapped).toContain("color-scheme:light;");
    expect(wrapped).toContain("<body><p>Body only</p></body>");
  });

  it("wraps bare HTML fragments in a complete themed document", () => {
    const wrapped = buildSandboxedHtml('<div id="app">Fragment</div>', "dark");
    expect(wrapped).toMatch(
      /^<!DOCTYPE html><html lang="en" data-theme="dark"><head><meta http-equiv="Content-Security-Policy"/
    );
    expect(wrapped).toContain('<body><div id="app">Fragment</div></body></html>');
  });

  it("replaces an existing data-theme attribute and sanitizes unsafe CSS token values", () => {
    const raw = '<html data-theme="light"><head></head><body>Hi</body></html>';
    const wrapped = buildSandboxedHtml(raw, "dark", {
      bg: "#111; } </style><script>alert(1)</script>",
      surface: "#141417",
      border: "#24242a",
      text: "#ffffff",
      textMuted: "#999999",
      accent: "#5b8cff",
    });

    expect(wrapped).toContain('<html data-theme="dark">');
    expect(wrapped).not.toContain("alert(1)");
    expect(wrapped).toContain("--deus-bg:#0d0d0f;");
    expect(wrapped).toContain("--deus-surface:#141417;");
  });

  it("injects non-interactive overflow-hidden rules in thumbnail mode", () => {
    const wrapped = buildSandboxedHtml("<div>Preview</div>", "dark", undefined, {
      thumbnail: true,
    });
    expect(wrapped).toContain(
      "html,body{overflow:hidden!important;pointer-events:none!important;user-select:none!important;}"
    );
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
