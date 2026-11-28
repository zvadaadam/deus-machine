// Opt-in real-CLI smoke test for every Browser* tool against the installed
// agent-browser binary. Run with `bun run test:agent-browser` (or
// `DEUS_AGENT_BROWSER_SMOKE=1`) whenever bumping agent-browser to catch CLI
// flag or output-shape drift immediately.

import { afterAll, describe, expect, it } from "vitest";
import { closeBrowserSession } from "../agents/deus-tools/agent-browser-client";
import { createBrowserTools } from "../agents/deus-tools/browser";

const ENABLED = process.env.DEUS_AGENT_BROWSER_SMOKE === "1";

const FIXTURE_HTML = [
  "<!doctype html>",
  "<html><head><title>Smoke Fixture</title></head><body>",
  '<button id=\'btn\' onclick=\'document.getElementById("out").textContent="clicked"\' ondblclick=\'document.getElementById("out").textContent="dblclicked"\'>Action</button>',
  "<input id='inp' aria-label='Name' />",
  "<select id='sel' aria-label='Color'><option value='red'>Red</option><option value='blue'>Blue</option></select>",
  "<div id='out'>initial</div>",
  "<div id='bottom' style='margin-top:1600px'>Bottom Marker</div>",
  "<script>console.log('smoke-log'); console.warn('smoke-warn'); console.error('smoke-err');</script>",
  "</body></html>",
].join("");

const FIXTURE_URL = `data:text/html,${encodeURIComponent(FIXTURE_HTML)}`;

describe.skipIf(!ENABLED)("agent-browser real CLI smoke", () => {
  const sessionId = `smoke-${Date.now()}`;
  const tools = Object.fromEntries(createBrowserTools(sessionId).map((t) => [t.name, t]));

  const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
    res.content.find((part) => part.type === "text")?.text ?? "";

  afterAll(async () => {
    await closeBrowserSession(sessionId);
  });

  it("exercises navigation, interaction, capture, monitoring, waits, and emulation end-to-end", async () => {
    // 1. Navigate
    const nav = await tools.BrowserNavigate.run({ url: FIXTURE_URL });
    const navText = textOf(nav);
    expect(navText).toContain("Page Title: Smoke Fixture");
    expect(navText).toContain('button "Action"');

    // 2. Snapshot (interactive)
    const snap = await tools.BrowserSnapshot.run({ filter: "interactive" });
    const snapText = textOf(snap);
    expect(snapText).toContain('button "Action"');
    const btnRef = snapText.match(/button "Action" \[[^\]]*ref=(e\d+)\]/)?.[1];
    const inpRef = snapText.match(/textbox "Name" \[[^\]]*ref=(e\d+)\]/)?.[1];
    const selRef = snapText.match(/combobox "Color" \[[^\]]*ref=(e\d+)\]/)?.[1];
    expect(btnRef, snapText).toBeTruthy();
    expect(inpRef, snapText).toBeTruthy();
    expect(selRef, snapText).toBeTruthy();

    // 3. Click + doubleClick
    const click = await tools.BrowserClick.run({ ref: `@${btnRef}` });
    expect(textOf(click)).toContain("clicked");

    const dbl = await tools.BrowserClick.run({ ref: `@${btnRef}`, doubleClick: true });
    expect(textOf(dbl)).toContain("dblclicked");

    // 4. Type (including leading-dash literal text) & Select
    const typedFlag = await tools.BrowserType.run({ ref: `@${inpRef}`, text: "--clear" });
    expect(textOf(typedFlag)).toContain("Characters typed: 7");
    const evalFlag = await tools.BrowserEvaluate.run({
      code: "document.getElementById('inp').value",
    });
    expect(textOf(evalFlag)).toContain("--clear");

    const typed = await tools.BrowserType.run({ ref: `@${inpRef}`, text: "Deus" });
    expect(textOf(typed)).toContain("Characters typed: 4");

    const selected = await tools.BrowserSelectOption.run({
      element: "Color dropdown",
      ref: `@${selRef}`,
      values: ["blue"],
    });
    expect(textOf(selected)).toContain("Selected: blue");

    // 5. Evaluate (including leading-dash JS expression via --stdin)
    const evalRes = await tools.BrowserEvaluate.run({
      code: "document.getElementById('inp').value",
    });
    expect(textOf(evalRes)).toContain("Deus");

    const evalDash = await tools.BrowserEvaluate.run({ code: "-1 + 2" });
    expect(textOf(evalDash)).toContain("1");

    // 6. Scroll (direction + ref)
    const scrollDown = await tools.BrowserScroll.run({ direction: "down", amount: 200 });
    expect(textOf(scrollDown)).toContain("Scrolled down by 200px");

    const scrollRef = await tools.BrowserScroll.run({ ref: "#bottom" });
    expect(textOf(scrollRef)).toContain("Scrolled element into view: #bottom");

    // 7. Screenshot (page + element ref)
    const pageShot = await tools.BrowserScreenshot.run({});
    expect(pageShot.content.some((p) => p.type === "image")).toBe(true);

    const refShot = await tools.BrowserScreenshot.run({ ref: `@${btnRef}` });
    expect(refShot.content.some((p) => p.type === "image")).toBe(true);

    // 8. Console messages + filter + clear
    const warnLogs = await tools.BrowserConsoleMessages.run({ level: "warn" });
    expect(textOf(warnLogs)).toContain("Console messages (1):");
    expect(textOf(warnLogs)).toContain("[warn] smoke-warn");

    const clearedLogs = await tools.BrowserConsoleMessages.run({ clear: true });
    expect(textOf(clearedLogs)).toContain("Console messages (3):");

    const afterClearLogs = await tools.BrowserConsoleMessages.run({});
    expect(textOf(afterClearLogs)).toContain("No console messages captured.");

    // 9. Network requests
    const net = await tools.BrowserNetworkRequests.run({});
    expect(textOf(net)).toMatch(/Network requests \(\d+\):|No network requests captured\./);

    // 10. Wait modes (time, textGone, timeout)
    const waitMs = await tools.BrowserWaitFor.run({ time: 0.05 });
    expect(textOf(waitMs)).toContain("Wait mode: time");

    const waitGone = await tools.BrowserWaitFor.run({ textGone: "nonexistent-marker", timeout: 2 });
    expect(textOf(waitGone)).toContain("Wait mode: textGone");

    const waitTimeout = await tools.BrowserWaitFor.run({
      elementVisible: "#never-exists",
      timeout: 1,
    });
    expect(textOf(waitTimeout)).toContain("Wait failed:");

    // 11. Viewport, Device, Media
    const vp = await tools.BrowserSetViewport.run({ width: 1024, height: 768 });
    expect(textOf(vp)).toContain("Viewport: 1024x768 @1x");

    const dev = await tools.BrowserSetDevice.run({ device: "iPhone 16" });
    expect(textOf(dev)).toContain("Device: iPhone 16");

    const media = await tools.BrowserSetMedia.run({ colorScheme: "dark", reducedMotion: true });
    expect(textOf(media)).toContain("color-scheme=dark");

    // 12. Batch actions
    const batch = await tools.BrowserBatchActions.run({
      actions: [
        ["fill", `@${inpRef}`, "BatchVal"],
        ["press", "Tab"],
      ],
    });
    expect(textOf(batch)).toContain("Actions executed: 2");
  }, 60_000);
});
