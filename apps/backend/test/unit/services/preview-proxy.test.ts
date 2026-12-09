import { afterEach, describe, expect, it } from "vitest";
import { rewriteRequestHeaders, rewriteResponseHeaders } from "../../../src/services/preview-proxy";
import {
  _setPreviewTunnelTransportForTest,
  closeAllLocalPreviews,
  openLocalPreview,
  setPreviewBlockedBackendPort,
} from "../../../src/services/preview-tunnel.service";

afterEach(() => {
  closeAllLocalPreviews();
  setPreviewBlockedBackendPort(null);
  _setPreviewTunnelTransportForTest(null);
});

describe("preview header rewriting", () => {
  it("rewrites Host, same-origin Origin/Referer, and strips hop-by-hop headers", () => {
    const previewOrigin =
      "https://5173-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const rewritten = rewriteRequestHeaders(
      [
        ["Host", "evil.example"],
        ["Origin", previewOrigin],
        ["Referer", `${previewOrigin}/settings?tab=1`],
        ["Connection", "keep-alive"],
        ["Cookie", "sid=abc"],
        ["X-App-Token", "secret"],
      ],
      5173,
      previewOrigin
    );

    expect(rewritten.host).toBe("localhost:5173");
    expect(rewritten.origin).toBe("http://localhost:5173");
    expect(rewritten.referer).toBe("http://localhost:5173/settings?tab=1");
    expect(rewritten.connection).toBeUndefined();
    expect(rewritten.cookie).toBe("sid=abc");
    expect(rewritten["x-app-token"]).toBe("secret");
  });

  it("preserves foreign Origin/Referer untouched", () => {
    const previewOrigin =
      "https://3000-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const rewritten = rewriteRequestHeaders(
      [
        ["Origin", "https://external.example.com"],
        ["Referer", "https://external.example.com/page"],
      ],
      3000,
      previewOrigin
    );

    expect(rewritten.origin).toBe("https://external.example.com");
    expect(rewritten.referer).toBe("https://external.example.com/page");
  });

  it("rewrites multiple Set-Cookie headers and loopback Location redirects", () => {
    const previewOrigin =
      "https://3000-0123456789abcdef-a1b2c3d4e5f60718293a4b5c6d7e8f90.deuspreview.dev";
    const out = rewriteResponseHeaders(
      [
        "Set-Cookie",
        "a=1; Domain=localhost; Path=/; HttpOnly",
        "Set-Cookie",
        "b=2; Path=/; SameSite=Lax; Secure",
        "Location",
        "http://127.0.0.1:3000/login?next=/dashboard",
        "Transfer-Encoding",
        "chunked",
        "Content-Encoding",
        "gzip",
      ],
      3000,
      previewOrigin
    );

    expect(out).toEqual([
      ["Set-Cookie", "a=1; Path=/; HttpOnly; Secure"],
      ["Set-Cookie", "b=2; Path=/; SameSite=Lax; Secure"],
      ["Location", `${previewOrigin}/login?next=/dashboard`],
      ["Content-Encoding", "gzip"],
    ]);
  });
});

describe("preview port SSRF guards", () => {
  it("refuses Deus backend's own port, SSH port 22, and out-of-range ports", async () => {
    setPreviewBlockedBackendPort(14201);
    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => true,
      currentAccountSession: () => ({
        accountId: "user_a",
        cloudUrl: "https://cloud.test",
        sessionToken: "tok",
      }),
    });

    await expect(openLocalPreview(14201)).rejects.toThrow(/Cannot forward Deus's own backend port/);
    await expect(openLocalPreview(22)).rejects.toThrow(/cannot be forwarded/);
    await expect(openLocalPreview(0)).rejects.toThrow(/between 1 and 65535/);
    await expect(openLocalPreview(70000)).rejects.toThrow(/between 1 and 65535/);
  });

  it("refuses when remote access is disabled or signed out", async () => {
    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => false,
      currentAccountSession: () => ({
        accountId: "user_a",
        cloudUrl: "https://cloud.test",
        sessionToken: "tok",
      }),
    });
    await expect(openLocalPreview(3000)).rejects.toThrow(/Turn on Remote access/);

    _setPreviewTunnelTransportForTest({
      getRemoteAccessEnabled: () => true,
      currentAccountSession: () => null,
    });
    await expect(openLocalPreview(3000)).rejects.toThrow(/Sign in to Deus Cloud/);
  });
});
