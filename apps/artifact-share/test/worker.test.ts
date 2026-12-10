import { describe, expect, it } from "vitest";
import worker, { type Env, type R2BucketLike } from "../src/index";

function createMemoryR2(): { bucket: R2BucketLike; store: Map<string, string> } {
  const store = new Map<string, string>();
  const bucket: R2BucketLike = {
    async get(key) {
      const value = store.get(key);
      if (value === undefined) return null;
      return { text: async () => value };
    },
    async put(key, value) {
      store.set(
        key,
        typeof value === "string" ? value : new TextDecoder().decode(value as ArrayBuffer)
      );
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    },
  };
  return { bucket, store };
}

describe("deus-artifact-share Cloudflare Worker", () => {
  it("uploads, serves latest & pinned versions with strict sandbox headers, and unpublishes cleanly", async () => {
    const { bucket, store } = createMemoryR2();
    const env: Env = {
      ARTIFACTS: bucket,
      UPLOAD_TOKEN: "secret-upload-token",
      PUBLIC_BASE_URL: "https://artifacts.deusmachine.ai",
      WILDCARD_HOST: "artifacts.deusmachine.ai",
    };

    const deleteToken = "my-strong-delete-token-123456";

    // Reject upload when UPLOAD_TOKEN is unset (fail closed)
    const missingTokenRes = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345/v/1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Demo", html: "<h1>v1</h1>", deleteToken }),
      }),
      { ARTIFACTS: bucket }
    );
    expect(missingTokenRes.status).toBe(401);

    // Reject unauthenticated upload
    const unauthRes = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345/v/1", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Demo", html: "<h1>v1</h1>", deleteToken }),
      }),
      env
    );
    expect(unauthRes.status).toBe(401);

    // Upload v1
    const v1Res = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345/v/1", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-upload-token",
        },
        body: JSON.stringify({ title: "Demo", html: "<!doctype html><h1>v1</h1>", deleteToken }),
      }),
      env
    );
    expect(v1Res.status).toBe(200);
    expect(await v1Res.json()).toEqual({
      shareId: "abc12345",
      url: "https://artifacts.deusmachine.ai/abc12345",
      version: 1,
      latestVersion: 1,
      versions: [1],
    });

    // Reject overwrite with wrong deleteToken
    const hijackRes = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345/v/2", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-upload-token",
        },
        body: JSON.stringify({
          title: "Hijack",
          html: "<h1>evil</h1>",
          deleteToken: "wrong-delete-token-999999",
        }),
      }),
      env
    );
    expect(hijackRes.status).toBe(403);

    // Identical retry of existing v1 succeeds idempotently
    const retryV1Res = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345/v/1", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-upload-token",
        },
        body: JSON.stringify({ title: "Demo v1", html: "<!doctype html><h1>v1</h1>", deleteToken }),
      }),
      env
    );
    expect(retryV1Res.status).toBe(200);

    // Reject mutating an already-published immutable version with different HTML
    const overwriteV1Res = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345/v/1", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-upload-token",
        },
        body: JSON.stringify({
          title: "Demo v1 tampered",
          html: "<!doctype html><h1>v1-replaced</h1>",
          deleteToken,
        }),
      }),
      env
    );
    expect(overwriteV1Res.status).toBe(409);

    // Upload v2 with same deleteToken — keeps same URL, advances latest
    const v2Res = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345/v/2", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-upload-token",
        },
        body: JSON.stringify({ title: "Demo v2", html: "<!doctype html><h1>v2</h1>", deleteToken }),
      }),
      env
    );
    expect(v2Res.status).toBe(200);

    // Serve latest via path
    const latestRes = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/abc12345"),
      env
    );
    expect(latestRes.status).toBe(200);
    expect(await latestRes.text()).toContain("<h1>v2</h1>");
    expect(latestRes.headers.get("Content-Security-Policy")).toContain("connect-src 'none'");
    expect(latestRes.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
    expect(latestRes.headers.get("Permissions-Policy")).toContain("camera=()");
    expect(latestRes.headers.get("Origin-Agent-Cluster")).toBe("?1");
    expect(latestRes.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");

    // Serve pinned v1 via path AND via ?v=1 query parameter (Conductor convention)
    const pinnedRes = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/abc12345/v/1"),
      env
    );
    expect(pinnedRes.status).toBe(200);
    expect(await pinnedRes.text()).toContain("<h1>v1</h1>");
    expect(pinnedRes.headers.get("Cache-Control")).toContain("immutable");

    const queryPinnedRes = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/abc12345?v=1"),
      env
    );
    expect(queryPinnedRes.status).toBe(200);
    expect(await queryPinnedRes.text()).toContain("<h1>v1</h1>");
    expect(queryPinnedRes.headers.get("Cache-Control")).toContain("immutable");

    // Serve via per-share subdomain isolation
    const subRes = await worker.fetch(
      new Request("https://abc12345.artifacts.deusmachine.ai/"),
      env
    );
    expect(subRes.status).toBe(200);
    expect(await subRes.text()).toContain("<h1>v2</h1>");

    // Unpublish with X-Deus-Delete-Token
    const delRes = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/api/shares/abc12345", {
        method: "DELETE",
        headers: { "X-Deus-Delete-Token": deleteToken },
      }),
      env
    );
    expect(delRes.status).toBe(200);
    expect(store.size).toBe(0);

    // Now returns 404
    const afterDel = await worker.fetch(
      new Request("https://artifacts.deusmachine.ai/abc12345"),
      env
    );
    expect(afterDel.status).toBe(404);
  });
});
