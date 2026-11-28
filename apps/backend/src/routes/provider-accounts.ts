import { Hono, type Context } from "hono";
import { z } from "zod";
import { toCamelCaseKeys, toSnakeCaseKeys } from "@deus-hq/api";
import { AppError } from "../lib/errors";
import { parseBody } from "../lib/schemas";
import { getCloudIdentitySignal, getDeusCloudSessionConfig } from "../services/agent/cloud/config";

const app = new Hono();
const accountPath = "/me/provider-accounts";
const label = z.string().trim().min(1).max(80).optional();
const connectionFields = {
  provider: z.enum(["claude", "codex"]),
  label,
  replaceAccountId: z.string().min(1).optional(),
};
const loginBody = z.object(connectionFields).strict();
const secretBody = z
  .object({
    ...connectionFields,
    authMethod: z.enum(["api_key", "subscription"]),
    secret: z.string().trim().min(1).max(32768),
  })
  .strict();
const updateBody = z.object({ label, isDefault: z.literal(true).optional() }).strict();

interface BufferedUpstreamResponse {
  ok: boolean;
  status: number;
  contentType: string;
  body: string;
}

async function readLoginStartResponse(
  originBaseUrl: string,
  originToken: string,
  path: string,
  body: unknown
): Promise<BufferedUpstreamResponse> {
  const response = await fetch(`${originBaseUrl}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${originToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(toSnakeCaseKeys(body)),
    signal: AbortSignal.timeout(15_000),
    redirect: "manual",
  });
  return {
    ok: response.ok,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "application/json",
    body: await response.text(),
  };
}

async function cancelOrphanedLogin(
  response: BufferedUpstreamResponse,
  originBaseUrl: string,
  originToken: string
): Promise<void> {
  if (!response.ok) return;
  let payload: { login_id?: unknown; loginId?: unknown } | null = null;
  try {
    payload = JSON.parse(response.body) as { login_id?: unknown; loginId?: unknown } | null;
  } catch {
    return;
  }
  const loginId =
    typeof payload?.login_id === "string"
      ? payload.login_id
      : typeof payload?.loginId === "string"
        ? payload.loginId
        : null;
  if (!loginId) return;
  try {
    const cancelResponse = await fetch(
      `${originBaseUrl}${accountPath}/logins/${encodeURIComponent(loginId)}`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${originToken}` },
        signal: AbortSignal.timeout(15_000),
        redirect: "manual",
      }
    );
    await cancelResponse.body?.cancel().catch(() => {});
  } catch {
    // Best-effort cleanup of an orphaned upstream login.
  }
}

/** Fixed cloud routes only. The renderer never receives the desktop's WorkOS bearer. */
async function forward(c: Context, path: string, body?: unknown): Promise<Response> {
  const config = getDeusCloudSessionConfig();
  if (!config?.deusCloudSessionToken || !config.deusCloudUrl) {
    throw new AppError(401, "Sign in to Deus Cloud to manage your provider accounts.");
  }
  const identitySignal = getCloudIdentitySignal();
  const originBaseUrl = config.deusCloudUrl.replace(/\/$/, "");
  const originToken = config.deusCloudSessionToken;

  if (c.req.method === "POST" && path === `${accountPath}/logins`) {
    // Keep the upstream POST and full body read running past a caller abort or account
    // switch so we can still parse login_id and best-effort DELETE it with the originating token.
    const upstream = readLoginStartResponse(originBaseUrl, originToken, path, body);
    let onAbort: (() => void) | undefined;
    const cancelSignal = AbortSignal.any([c.req.raw.signal, identitySignal]);
    let buffered: BufferedUpstreamResponse;
    try {
      buffered = await Promise.race([
        upstream,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(cancelSignal.reason ?? new DOMException("Aborted", "AbortError"));
          if (cancelSignal.aborted) onAbort();
          else cancelSignal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } catch (error) {
      if (cancelSignal.aborted) {
        void upstream.then(
          (res) => cancelOrphanedLogin(res, originBaseUrl, originToken),
          () => {}
        );
        if (c.req.raw.signal.aborted) throw error;
        throw new AppError(409, "Your Deus account changed. Try again.");
      }
      throw new AppError(502, "Couldn't reach Deus Cloud. Try again.");
    } finally {
      if (onAbort) cancelSignal.removeEventListener("abort", onAbort);
    }
    if (identitySignal.aborted || c.req.raw.signal.aborted) {
      await cancelOrphanedLogin(buffered, originBaseUrl, originToken);
      if (c.req.raw.signal.aborted) {
        throw c.req.raw.signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      throw new AppError(409, "Your Deus account changed. Try again.");
    }
    return new Response(buffered.body, {
      status: buffered.status,
      headers: {
        "content-type": buffered.contentType,
        "cache-control": "no-store",
      },
    });
  }

  const signals = [c.req.raw.signal, identitySignal];
  if (!(c.req.method === "GET" && path.endsWith("/events"))) {
    signals.push(AbortSignal.timeout(15_000));
  }
  let response: Response;
  try {
    response = await fetch(`${originBaseUrl}${path}`, {
      method: c.req.method,
      headers: {
        authorization: `Bearer ${originToken}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(toSnakeCaseKeys(body)),
      signal: AbortSignal.any(signals),
      redirect: "manual",
    });
  } catch (error) {
    if (c.req.raw.signal.aborted) throw error;
    if (identitySignal.aborted) throw new AppError(409, "Your Deus account changed. Try again.");
    throw new AppError(502, "Couldn't reach Deus Cloud. Try again.");
  }
  if (identitySignal.aborted) {
    await response.body?.cancel().catch(() => {});
    throw new AppError(409, "Your Deus account changed. Try again.");
  }
  // Forward the body as a stream. Buffering it would hide the device-login result,
  // and forwarding arbitrary upstream headers could expose cookies or redirects.
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    },
  });
}

app.get("/settings/provider-accounts", (c) => forward(c, accountPath));
app.post("/settings/provider-accounts", async (c) =>
  forward(c, accountPath, parseBody(secretBody, toCamelCaseKeys(await c.req.json())))
);
app.post("/settings/provider-accounts/logins", async (c) =>
  forward(c, `${accountPath}/logins`, parseBody(loginBody, toCamelCaseKeys(await c.req.json())))
);
app.get("/settings/provider-accounts/logins/:loginId/events", (c) =>
  forward(c, `${accountPath}/logins/${encodeURIComponent(c.req.param("loginId"))}/events`)
);
app.delete("/settings/provider-accounts/logins/:loginId", (c) =>
  forward(c, `${accountPath}/logins/${encodeURIComponent(c.req.param("loginId"))}`)
);
app.patch("/settings/provider-accounts/:id", async (c) =>
  forward(
    c,
    `${accountPath}/${encodeURIComponent(c.req.param("id"))}`,
    parseBody(updateBody, toCamelCaseKeys(await c.req.json()))
  )
);
app.delete("/settings/provider-accounts/:id", (c) =>
  forward(c, `${accountPath}/${encodeURIComponent(c.req.param("id"))}`)
);

export default app;
