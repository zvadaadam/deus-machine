// Deus exposes the recorder through its existing per-chat MCP server. The
// package owns the tools, capture and editing. Deus owns the target and files.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentTools,
  DEFAULT_RENDER_WAIT_SECONDS,
  type RenderWorker,
} from "@deus/screen-studio";
import { type DeusTool, tool } from "@shared/host-tool";
import { HostRpc } from "../../host-link";
import { browserFor, browserSessionName, usesWindowBrowserLink } from "./agent-browser-client";
import { ensureRecordingMedia } from "./recording-media";

type AgentTools = ReturnType<typeof createAgentTools>;
const sessions = new Map<string, AgentTools>();

// The packaged desktop and Node CLI each reuse their own executable/bundle.
// Only a source checkout has the package's CLI on disk.
function renderWorker(): RenderWorker {
  if (process.env.DEUS_PACKAGED === "1" && process.env.DEUS_RUNTIME_EXECUTABLE) {
    return { runtime: process.env.DEUS_RUNTIME_EXECUTABLE, entry: "recorder" };
  }
  const modulePath = fileURLToPath(import.meta.url);
  if (modulePath.endsWith(".cjs")) return { entry: modulePath };
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("@deus/screen-studio/package.json");
  return { entry: join(dirname(manifest), require(manifest).bin["screen-studio"]) };
}

// /files/stream serves temporary media. Reuse the chat's instance-scoped
// directory across restarts so recording_status can collect a detached job.
const recordingsRoot = join(realpathSync(tmpdir()), "deus-recordings");

function toolsFor(sessionId: string, dir: string): AgentTools {
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  const tools = createAgentTools(
    {
      async resolveSource({ target, destination }) {
        if (target === "simulator") {
          const device = await HostRpc.requestAgentDevice({ sessionId });
          await ensureRecordingMedia();
          return {
            kind: "ios-simulator",
            udid: destination ?? device.udid ?? "booted",
            session: device.session,
          };
        }
        if (usesWindowBrowserLink(sessionId)) {
          throw new Error("Recording is not available for a tab in Deus's Browser yet.");
        }
        const page = await browserFor(sessionId).getRecordingTarget();
        if (!page) {
          throw new Error(
            "No active browser tab to record. Open one with `agent-browser open <url>`, then call recording_start."
          );
        }
        await ensureRecordingMedia();
        return { kind: "browser", ...page };
      },
      bundleDir() {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return mkdtempSync(join(dir, "rec_"));
      },
      resolveRef: (ref) => browserFor(sessionId).getElementBox(ref),
    },
    { renderWaitSeconds: DEFAULT_RENDER_WAIT_SECONDS, renderWorker: renderWorker() }
  );
  sessions.set(sessionId, tools);
  return tools;
}

async function ownsBundle(dir: string, path: string): Promise<boolean> {
  return (
    dirname(path) === dir &&
    basename(path).startsWith("rec_") &&
    (await realpath(path).catch(() => null)) === path
  );
}

export function createRecordingTools(sessionId: string): DeusTool<[signal?: AbortSignal]>[] {
  const dir = join(recordingsRoot, browserSessionName(sessionId));
  return toolsFor(sessionId, dir).tools.map((definition) =>
    tool(
      definition.name,
      definition.description,
      definition.inputSchema,
      async (args, signal?: AbortSignal) => {
        if (typeof args.bundle === "string" && !(await ownsBundle(dir, args.bundle))) {
          return {
            isError: true,
            content: [{ type: "text", text: "Use a bundlePath from this chat." }],
          };
        }
        return definition.handler(args, { signal });
      }
    )
  );
}

export async function closeRecordingSession(sessionId: string): Promise<void> {
  const tools = sessions.get(sessionId);
  sessions.delete(sessionId);
  await tools?.dispose();
}

export async function closeAllRecordingSessions(): Promise<void> {
  await Promise.allSettled([...sessions.keys()].map(closeRecordingSession));
}
