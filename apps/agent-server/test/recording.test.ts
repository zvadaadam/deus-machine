import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getRender, readManifest } from "@deus/screen-studio";
import { afterEach, expect, it, vi } from "vitest";
import { deusTools } from "../agents/deus-tools";
import {
  browserFor,
  closeAllBrowserSessions,
  closeBrowserSession,
  setBrowserLink,
} from "../agents/deus-tools/agent-browser-client";
import { closeAllRecordingSessions, closeRecordingSession } from "../agents/deus-tools/recording";
import { HostRpc } from "../host-link";

// Rebuild the tool list for each call as a fresh turn can. Use the same host
// calls the engine gives Claude, Codex and Gemini, including schema validation.
async function call(sessionId: string, name: string, args: Record<string, unknown> = {}) {
  const result = await deusTools(sessionId).call(
    name,
    args,
    { sessionId, harness: "codex-app-server", turnId: "turn", permissionMode: "default" },
    new AbortController().signal
  );
  const first = result.content[0];
  if (first?.type !== "text") throw new Error("Missing recorder reply");
  if (result.isError) throw new Error(first.text);
  return JSON.parse(first.text);
}

afterEach(async () => {
  setBrowserLink(null);
  await closeAllRecordingSessions();
  await closeAllBrowserSessions();
  vi.unstubAllEnvs();
});

it("limits status to bundles from this chat", async () => {
  await expect(call(randomUUID(), "recording_status", { bundle: tmpdir() })).rejects.toThrow(
    "this chat"
  );
});

it("refuses browser recording for a chat using Deus's Browser tabs", async () => {
  const sessionId = randomUUID();
  setBrowserLink((id) => (id === sessionId ? "ws://127.0.0.1:45123/w1/c1/sig" : null));
  await expect(call(sessionId, "recording_start")).rejects.toThrow(
    "Recording is not available for a tab in Deus's Browser yet."
  );
});

it.skipIf(process.env.DEUS_RECORDING_SMOKE !== "1")(
  "uses the workspace device session and recovers a detached MP4 after reconnect",
  async () => {
    const sessionId = randomUUID();
    const dir = mkdtempSync(join(tmpdir(), "deus-device-test-"));
    const bin = join(dir, "agent-device");
    vi.spyOn(HostRpc, "requestAgentDevice").mockResolvedValue({
      session: "workspace-1",
      udid: "SIM-B",
    });
    vi.stubEnv("AGENT_DEVICE_BIN", bin);
    // Stand in for Xcode only. Capture finalization, the worker and FFmpeg are real.
    writeFileSync(
      bin,
      `#!/bin/sh
set -eu
[ "$AGENT_DEVICE_SESSION" = "workspace-1" ]
echo "$*" >> "$0.log"
case "$1 $2" in
  "devices --platform") echo '{"success":true,"data":{"devices":[{"id":"SIM-A","name":"Other","kind":"simulator","booted":true},{"id":"SIM-B","name":"Selected","kind":"simulator","booted":true}]}}' ;;
  "record start") ffmpeg -v error -f lavfi -i testsrc2=size=128x240:rate=15 -t 2 -pix_fmt yuv420p -y "$3"
    echo '{"success":true,"data":{}}' ;;
  "record stop") echo '{"success":true,"data":{}}' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 }
    );
    let bundle: string | undefined;
    try {
      const start = await call(sessionId, "recording_start", { target: "simulator" });
      expect(start.status).toBe("recording");
      bundle = start.bundlePath;
      expect(HostRpc.requestAgentDevice).toHaveBeenCalledWith({ sessionId });
      await call(sessionId, "recording_chapter", { title: "Open settings" });
      await sleep(350);
      const stop = await call(sessionId, "recording_stop", { waitSeconds: 0 });
      expect(stop).toMatchObject({
        status: "rendering",
        nextCall: { name: "recording_status", arguments: { bundle, waitSeconds: 40 } },
      });
      expect(readFileSync(bin + ".log", "utf8")).toContain("--udid SIM-B");
      await closeRecordingSession(sessionId);
      await expect(call(randomUUID(), "recording_status", { bundle })).rejects.toThrow("this chat");
      const link = join(dirname(start.bundlePath), "rec_alias");
      symlinkSync(dir, link);
      await expect(call(sessionId, "recording_status", { bundle: link })).rejects.toThrow(
        "this chat"
      );
      const video = await call(sessionId, stop.nextCall.name, stop.nextCall.arguments);
      expect(video.video).toMatchObject({
        status: "done",
        chapters: [expect.objectContaining({ title: "Open settings" })],
      });
      expect(video.outputPath).toBe(video.video.outputPath);
      expect(statSync(video.thumbnailPath).size).toBeGreaterThan(0);
      expect((await getRender(start.bundlePath))?.worker?.inline).toBe(false);
      const probe = execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=codec_name",
          "-of",
          "json",
          video.outputPath,
        ],
        { encoding: "utf8" }
      );
      expect(JSON.parse(probe).streams[0].codec_name).toBe("h264");
    } finally {
      await closeRecordingSession(sessionId);
      if (bundle) rmSync(dirname(bundle), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000
);

it.skipIf(process.env.DEUS_AGENT_BROWSER_SMOKE !== "1")(
  "records the active one of two equal URLs and captures its click in a playable video",
  async () => {
    const sessionId = randomUUID();
    const browser = browserFor(sessionId);
    const url =
      "data:text/html," +
      encodeURIComponent("<button onclick=\"this.textContent='Saved'\">Save</button>");
    let bundle: string | undefined;
    try {
      expect((await browser.run(["open", url, "--json"])).success).toBe(true);
      expect((await browser.run(["tab", "new", url, "--json"])).success).toBe(true);
      expect(
        (
          await browser.run([
            "eval",
            'document.querySelector("button").textContent="Save draft"',
            "--json",
          ])
        ).success
      ).toBe(true);
      const tab = await browser.getRecordingTarget();
      expect(tab?.targetId).toBeTruthy();
      const start = await call(sessionId, "recording_start");
      bundle = start.bundlePath;
      expect((await readManifest(start.bundlePath)).source.details?.targetId).toBe(tab?.targetId);
      await call(sessionId, "recording_chapter", { title: "Save" });
      await sleep(400);
      expect((await browser.run(["click", "button", "--json"])).success).toBe(true);
      await sleep(500);
      const result = await call(sessionId, "recording_stop");
      expect(result.status).toBe("done");
      expect(result.events).toContainEqual(
        expect.objectContaining({ type: "click", text: "Save draft" })
      );
      expect(statSync(result.outputPath).size).toBeGreaterThan(0);
      expect(result.warnings ?? []).toEqual([]);
    } finally {
      await closeRecordingSession(sessionId);
      await closeBrowserSession(sessionId);
      if (bundle) rmSync(dirname(bundle), { recursive: true, force: true });
    }
  },
  60_000
);
