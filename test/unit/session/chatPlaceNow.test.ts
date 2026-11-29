import { beforeEach, describe, expect, it, vi } from "vitest";

// This client: the desktop app or not.
const client = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/platform/capabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/capabilities")>();
  return {
    ...actual,
    capabilities: new Proxy(actual.capabilities, {
      get: (target, key) => (key === "nativeBrowser" ? client.desktop : Reflect.get(target, key)),
    }),
  };
});
vi.mock("@/shared/hooks/use-mobile", () => ({ isMobileViewport: () => false }));

import { chatPlaceNow } from "@/features/session/lib/openFromChat";
import { openAddress } from "@/features/workspace/lib/reach";

const destination = () => {
  const place = chatPlaceNow("ws-1", { cloud: false, folder: "/r/.deus/a" });
  return openAddress("https://example.com", place).to;
};

beforeEach(() => {
  client.desktop = true;
});

describe("a link in a local workspace's chat", () => {
  it("opens the Browser tab where this client has one", () => {
    expect(destination()).toBe("browser-tab");
  });

  it("opens the person's browser where this client has none", () => {
    client.desktop = false;
    expect(destination()).toBe("external");
  });
});
