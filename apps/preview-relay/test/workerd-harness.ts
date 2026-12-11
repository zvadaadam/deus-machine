// Shared local Cloudflare `workerd` (wrangler dev) test & CLI harness for apps/preview-relay.
// Used by scripts/preview-cli.ts, apps/preview-relay/test/workerd-preview-stress.manual.mjs,
// and test/e2e/remote-local-preview.browser.mjs so ES256 JWKS setup and wrangler lifecycle
// live in one place.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

/** Allocate an available loopback TCP port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** Poll an HTTP endpoint until it returns a non-5xx response or timeout elapses. */
export async function waitForHttp(
  url: string,
  timeoutMs: number,
  getLogs?: () => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.status < 500) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const extra = getLogs ? `\n${getLogs()}` : "";
  throw new Error(`Timed out waiting for ${url}${extra}`);
}

export interface WorkerdPreviewRelayHandle {
  port: number;
  workDir: string;
  signHostTicket: (overrides?: { machineId?: string; accountId?: string }) => Promise<string>;
  stop: () => Promise<void>;
}

/** Boot a real local Cloudflare `workerd` instance of apps/preview-relay with ephemeral ES256 keys. */
export async function startWorkerdPreviewRelay(options: {
  machineId: string;
  accountId: string;
  name?: string;
  environment?: string;
}): Promise<WorkerdPreviewRelayHandle> {
  const name = options.name ?? "deus-preview-relay-local";
  const workDir = await mkdtemp(path.join(tmpdir(), `${name}-`));
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const pubJwk = { ...(await exportJWK(publicKey)), kid: "local-k1", alg: "ES256", use: "sig" };
  const jwks = JSON.stringify({ keys: [pubJwk] });

  const signHostTicket = async (overrides?: { machineId?: string; accountId?: string }) =>
    new SignJWT({ mid: overrides?.machineId ?? options.machineId, role: "host" })
      .setProtectedHeader({ alg: "ES256", typ: "deus-relay-ticket+jwt", kid: "local-k1" })
      .setIssuer("deus-cloud")
      .setAudience("deus-relay")
      .setSubject(overrides?.accountId ?? options.accountId)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime("2m")
      .sign(privateKey);

  const port = await freePort();
  const wranglerConfig = path.join(workDir, "wrangler.json");
  await writeFile(
    wranglerConfig,
    JSON.stringify({
      name,
      main: path.join(REPO_ROOT, "apps/preview-relay/src/index.ts"),
      compatibility_date: "2025-01-01",
      compatibility_flags: ["nodejs_compat", "enable_request_signal"],
      vars: {
        ENVIRONMENT: options.environment ?? "development",
        PREVIEW_HOST_SUFFIX: "localhost",
        RELAY_TICKET_JWKS: jwks,
      },
      durable_objects: {
        bindings: [{ name: "PREVIEW", class_name: "PreviewDO" }],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["PreviewDO"] }],
    })
  );

  const wranglerBin = path.join(REPO_ROOT, "apps/preview-relay/node_modules/.bin/wrangler");
  const logs: string[] = [];
  const proc = spawn(
    wranglerBin,
    [
      "dev",
      "--config",
      wranglerConfig,
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      path.join(workDir, "state"),
      "--log-level",
      "error",
    ],
    {
      cwd: path.join(REPO_ROOT, "apps/preview-relay"),
      env: { ...process.env, CLOUDFLARE_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  proc.stdout.on("data", (d) => logs.push(d.toString()));
  proc.stderr.on("data", (d) => logs.push(d.toString()));

  const stop = async () => {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 3_000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    await waitForHttp(`http://127.0.0.1:${port}/health`, 25_000, () => logs.join(""));
  } catch (err) {
    await stop();
    throw err;
  }

  return { port, workDir, signHostTicket, stop };
}
