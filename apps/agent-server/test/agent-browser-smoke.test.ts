// Opt-in real-CLI smoke test for the bundled `agent-browser` binary,
// `BrowserShow`, and recording target resolution. Run with
// `bun run test:agent-browser` (or `DEUS_AGENT_BROWSER_SMOKE=1`) whenever
// bumping agent-browser to catch CLI flag or output-shape drift immediately.

import { afterAll, describe, expect, it } from "vitest";
import { browserFor, closeBrowserSession } from "../agents/deus-tools/agent-browser-client";
import { createBrowserTools } from "../agents/deus-tools/browser";

const ENABLED = process.env.DEUS_AGENT_BROWSER_SMOKE === "1";

const FIXTURE_HTML = [
  "<!doctype html>",
  "<html><head><title>Smoke Fixture</title></head><body>",
  '<button id="btn">Action</button>',
  "</body></html>",
].join("");

const FIXTURE_URL = `data:text/html,${encodeURIComponent(FIXTURE_HTML)}`;

describe.skipIf(!ENABLED)("agent-browser real CLI smoke", () => {
  const sessionId = `smoke-${Date.now()}`;
  const [browserShow] = createBrowserTools(sessionId);

  afterAll(async () => {
    await closeBrowserSession(sessionId);
  });

  it("opens a page, resolves recording target and element box, and formats BrowserShow", async () => {
    const browser = browserFor(sessionId);
    const open = await browser.run(["open", FIXTURE_URL, "--json"]);
    expect(open.success).toBe(true);

    const target = await browser.getRecordingTarget();
    expect(target?.endpoint).toMatch(/^ws:\/\//);

    const box = await browser.getElementBox("#btn");
    expect(box).toMatchObject({
      width: expect.any(Number),
      height: expect.any(Number),
    });

    const explicit = await browserShow.run({ url: "http://localhost:3000/smoke", title: "Smoke" });
    const text = explicit.content[0]?.type === "text" ? explicit.content[0].text : "";
    expect(JSON.parse(text)).toEqual({
      browserShow: { url: "http://localhost:3000/smoke", title: "Smoke" },
    });
  }, 60_000);
});
