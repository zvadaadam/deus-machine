import { beforeEach, describe, expect, it, vi } from "vitest";
import { WEBVIEW_PARTITION } from "../../../shared/browser";

type Handler = (event: unknown, args: unknown) => Promise<unknown>;

const mocks = vi.hoisted(() => {
  const clearStorageData = vi.fn(async () => {});
  const clearCache = vi.fn(async () => {});
  const cookiesGet = vi.fn(async () => [] as Array<Record<string, unknown>>);
  const cookiesRemove = vi.fn(async () => {});
  const cookiesSet = vi.fn(async () => {});
  const cookiesFlushStore = vi.fn(async () => {});
  const partitionSession = {
    clearStorageData,
    clearCache,
    cookies: {
      get: cookiesGet,
      remove: cookiesRemove,
      set: cookiesSet,
      flushStore: cookiesFlushStore,
    },
  };
  return {
    handlers: new Map<string, Handler>(),
    fromPartition: vi.fn(() => partitionSession),
    allWebContents: [] as Array<{
      isDestroyed: () => boolean;
      session: unknown;
      reload: ReturnType<typeof vi.fn>;
    }>,
    partitionSession,
    clearStorageData,
    clearCache,
    cookiesGet,
    cookiesRemove,
    cookiesFlushStore,
  };
});

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler),
  },
  session: {
    fromPartition: mocks.fromPartition,
  },
  webContents: {
    getAllWebContents: () => mocks.allWebContents,
  },
}));

import { registerBrowserCookieHandlers } from "../../../apps/desktop/main/browser-cookies";

const call = (channel: string, args?: unknown) => mocks.handlers.get(channel)!({}, args);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handlers.clear();
  mocks.allWebContents.length = 0;
  mocks.cookiesGet.mockResolvedValue([]);
  registerBrowserCookieHandlers();
});

describe("browser_clear_origin_data", () => {
  it("clears storage and matching host + path-scoped domain cookies while preserving other hosts", async () => {
    const order: string[] = [];
    mocks.cookiesGet.mockImplementation(async () => {
      order.push("cookies.get");
      return [
        { name: "session", domain: "app.example.com", path: "/", secure: true },
        { name: "prefs", domain: ".example.com", path: "/api", secure: false },
        { name: "other", domain: "other.com", path: "/", secure: true },
        { name: "suffix", domain: "notexample.com", path: "/", secure: true },
      ];
    });
    mocks.clearStorageData.mockImplementation(async () => {
      order.push("clearStorageData");
    });

    const result = await call("browser_clear_origin_data", {
      origin: "https://app.example.com/some/path?x=1",
    });

    expect(result).toEqual({ success: true, clearedCookies: 2 });
    expect(order).toEqual(["cookies.get", "clearStorageData"]);
    expect(mocks.fromPartition).toHaveBeenCalledWith(WEBVIEW_PARTITION);
    expect(mocks.cookiesGet).toHaveBeenCalledWith({});
    expect(mocks.clearStorageData).toHaveBeenCalledWith({ origin: "https://app.example.com" });
    expect(mocks.cookiesRemove).toHaveBeenCalledTimes(2);
    expect(mocks.cookiesRemove).toHaveBeenNthCalledWith(1, "https://app.example.com/", "session");
    expect(mocks.cookiesRemove).toHaveBeenNthCalledWith(2, "https://example.com/api", "prefs");
    expect(mocks.cookiesFlushStore).toHaveBeenCalledTimes(1);
    expect(mocks.clearCache).not.toHaveBeenCalled();
  });

  it("supports localhost http origins with ports", async () => {
    mocks.cookiesGet.mockResolvedValue([
      { name: "sid", domain: "localhost", path: "/api", secure: false },
      { name: "unrelated", domain: "127.0.0.1", path: "/", secure: false },
    ]);

    const result = await call("browser_clear_origin_data", {
      origin: "http://localhost:3000/login",
    });

    expect(result).toEqual({ success: true, clearedCookies: 1 });
    expect(mocks.cookiesGet).toHaveBeenCalledWith({});
    expect(mocks.clearStorageData).toHaveBeenCalledWith({ origin: "http://localhost:3000" });
    expect(mocks.cookiesRemove).toHaveBeenCalledTimes(1);
    expect(mocks.cookiesRemove).toHaveBeenCalledWith("http://localhost/api", "sid");
  });

  it.each([
    ["about:blank", "about:blank"],
    ["file URL", "file:///Users/test/index.html"],
    ["javascript URL", "javascript:alert(1)"],
    ["empty string", "   "],
    ["malformed URL", "not a url"],
    ["non-string", 123],
  ])("rejects invalid origin (%s) without clearing storage or cookies", async (_label, origin) => {
    const result = await call("browser_clear_origin_data", { origin });
    expect(result).toEqual({
      success: false,
      error: "Open an HTTP or HTTPS page before clearing its site data.",
    });
    expect(mocks.clearStorageData).not.toHaveBeenCalled();
    expect(mocks.cookiesGet).not.toHaveBeenCalled();
    expect(mocks.cookiesRemove).not.toHaveBeenCalled();
  });

  it("keeps browser_clear_session intact for full-partition disconnect", async () => {
    const reload = vi.fn();
    mocks.allWebContents.push({
      isDestroyed: () => false,
      session: mocks.partitionSession,
      reload,
    });

    const result = await call("browser_clear_session");

    expect(result).toEqual({ success: true });
    expect(mocks.clearStorageData).toHaveBeenCalledWith();
    expect(mocks.clearCache).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
