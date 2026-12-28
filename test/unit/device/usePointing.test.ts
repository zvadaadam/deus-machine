import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Attachment } from "@/features/device/deviceQueries";
import type { PhoneClient } from "@/features/device/usePhoneClient";
import { usePointing } from "@/features/device/usePointing";

vi.mock("@/features/browser/hooks/useBrowserInspection", () => ({
  isInspectShortcut: () => false,
}));

async function mountPhone() {
  vi.stubGlobal("window", {
    HTMLIFrameElement: class {},
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  const client = new QueryClient();
  onTestFinished(() => {
    act(() => root.unmount());
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const requests: { signal: AbortSignal; answer: (app: string, top?: number) => void }[] = [];
  vi.stubGlobal("fetch", (url: string, { signal }: RequestInit) => {
    expect(url).toBe("/sim/helper/A/ax");
    const pending = Promise.withResolvers<Response>();
    const frame = { x: 0, y: 0, width: 400, height: 800 };
    requests.push({
      signal: signal!,
      answer(app, top = 0) {
        const child = { AXLabel: app + " button", frame: { ...frame, y: top, height: 80 } };
        pending.resolve(Response.json([{ AXLabel: app, frame, children: [child] }]));
      },
    });
    return pending.promise;
  });
  const screenshot = vi.fn(async () => ({ blob: new Blob(["frame"]) }));
  let pointing!: ReturnType<typeof usePointing>;
  function Phone({ app, label }: { app: string; label?: string }) {
    pointing = usePointing({
      client: {
        screenshot,
        foregroundApp: { id: app, label, pid: 1 },
      } as unknown as PhoneClient,
      viewing: { baseUrl: "/sim", device: { platform: "ios", id: "A" } } as Attachment,
      glass: { width: 400, height: 800 },
      pane: { current: null },
      lit: true,
      allowed: true,
    });
    return null;
  }
  const render = (app: string, label: string | null = app) =>
    act(async () => {
      now++;
      const phone = createElement(Phone, { app, label: label ?? undefined });
      root.render(createElement(QueryClientProvider, { client }, phone));
    });
  await render("Notes");
  expect(requests).toHaveLength(0);
  await act(async () => pointing.toggle());
  return {
    requests,
    screenshot,
    render,
    get current() {
      return pointing;
    },
    advance(ms: number) {
      now += ms;
    },
    async answer(app: string, top = 0, click?: () => void) {
      await act(async () => {
        await new Promise<void>((done) => {
          const off = client.getQueryCache().subscribe((event) => {
            if (event.type !== "updated" || event.action.type !== "success") return;
            off();
            // Finish after the hook's notification in this same query batch.
            notifyManager.schedule(done);
          });
          click?.();
          requests.at(-1)!.answer(app, top);
        });
      });
    },
    visible: (visible: boolean) =>
      act(async () => {
        Object.assign(document, { visibilityState: visible ? "visible" : "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      }),
  };
}

it("keeps a click waiting when a new reading still names the previous app", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  expect(phone.current.things?.[0].name).toBe("Notes button");
  await phone.render("Settings");
  expect(phone.requests).toHaveLength(2);
  await act(async () => phone.current.pick({ x: 0.1, y: 0.05 }));
  await phone.answer("Notes");
  expect(phone.current.things).toBeNull();
  expect(phone.current.picked).toBeNull();
  expect(phone.requests).toHaveLength(3);
  await phone.answer("Settings");
  expect(phone.current.picked?.name).toBe("Settings button");
});

it("reads on demand, coalesces movement and cancels while hidden or finished", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  phone.advance(1000);
  phone.current.stir();
  expect(phone.requests).toHaveLength(1);
  phone.advance(600);
  await act(async () => {
    phone.current.stir();
    phone.current.stir();
  });
  expect(phone.requests).toHaveLength(2);
  await phone.visible(false);
  expect(phone.requests[1].signal.aborted).toBe(true);
  await phone.render("Settings");
  phone.current.stir();
  expect(phone.requests).toHaveLength(2);
  await phone.visible(true);
  expect(phone.requests).toHaveLength(3);
  await phone.answer("Settings");
  await phone.visible(false);
  await phone.visible(true);
  expect(phone.requests).toHaveLength(3);
  phone.advance(1);
  await act(async () => phone.current.pick({ x: 0.5, y: 0.5 }));
  expect(phone.requests).toHaveLength(4);
  await act(async () => phone.current.stop());
  expect(phone.requests[3].signal.aborted).toBe(true);
  await phone.render("Notes");
  phone.current.stir();
  expect(phone.requests).toHaveLength(4);
});

it("accepts a returning app's late label without asking for another reading", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  await phone.render("Settings");
  await phone.answer("Settings");
  await phone.render("Notes", null);
  await phone.answer("Notes");
  expect(phone.current.things).toBeNull();
  await phone.render("Notes");
  expect(phone.current.things?.[0].name).toBe("Notes button");
  expect(phone.requests).toHaveLength(3);
});

it("remembers Notes through two switches before the first reply", async () => {
  const phone = await mountPhone();
  await phone.render("Settings");
  await phone.render("Maps");
  await phone.answer("Notes");
  await phone.answer("Notes");
  expect(phone.current.things).toBeNull();
  expect(phone.requests).toHaveLength(2);
});

it("keeps a waiting click on its captured screen when a different app comes forward", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  await phone.render("Settings");
  await phone.answer("Notes");
  phone.screenshot.mockResolvedValueOnce({ blob: new Blob(["Settings"]) });
  await act(async () => phone.current.pick({ x: 0.1, y: 0.05 }));
  expect(phone.current.waiting).toBeTruthy();
  await phone.render("Maps");
  expect(phone.current.picked?.name).toBe("This spot");
  await phone.answer("Notes");
  await phone.answer("Maps");
  expect(phone.current.picked?.name).toBe("This spot");
  expect(phone.current.capture?.app).toBe("Settings");
  expect(await (await phone.current.capture?.picture)?.text()).toBe("Settings");
});

it("drops both older names through two switches, without reading again at rest", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  await phone.render("Settings");
  await phone.render("Maps");
  expect(phone.requests).toHaveLength(2);
  await phone.answer("Settings");
  expect(phone.requests).toHaveLength(3);
  await phone.answer("Settings");
  expect(phone.current.things).toBeNull();
  expect(phone.requests).toHaveLength(3);
  expect(phone.current.reading).toBe(false);
  await act(async () => phone.current.stir());
  expect(phone.requests).toHaveLength(4);
  await phone.answer("Notes");
  expect(phone.current.things).toBeNull();
  expect(phone.requests).toHaveLength(4);
  await act(async () => phone.current.stir());
  await phone.answer("Maps");
  expect(phone.current.things?.[0].name).toBe("Maps button");
});

it("asks once per switch, then only on new input, and believes a label after 20 seconds", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  await phone.render("Settings");
  await phone.answer("Notes");
  expect(phone.requests).toHaveLength(2);
  await act(async () => phone.current.stir());
  expect(phone.requests).toHaveLength(3);
  await phone.answer("Notes");
  expect(phone.requests).toHaveLength(3);
  expect(phone.current.things).toBeNull();
  phone.advance(20_000);
  await act(async () => phone.current.stir());
  await phone.answer("Notes");
  expect(phone.current.things?.[0].name).toBe("Notes button");
});
it.each([true, false])(
  "picks what was highlighted or waits for a new request even in one batch (named %s)",
  async (named) => {
    const phone = await mountPhone();
    await phone.answer("Notes");
    phone.advance(1600);
    const at = { x: 0.5, y: named ? 0.05 : 0.5 };
    // No clock tick or render between issuing a read, clicking and receiving its reply.
    await phone.answer("Notes", 380, () => {
      phone.current.stir();
      phone.current.pick(at);
    });
    if (named) {
      expect(phone.current.picked?.name).toBe("Notes button");
      expect(phone.requests).toHaveLength(2);
    } else {
      expect(phone.current.picked).toBeNull();
      expect(phone.requests).toHaveLength(3);
      await phone.answer("Notes");
      expect(phone.current.picked?.name).toBe("This spot");
    }
  }
);

it("takes the picture and app at each pick and keeps them through a later switch", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  const [button] = phone.current.things!;
  await act(async () => phone.current.pick(button));
  expect(phone.screenshot).toHaveBeenCalledOnce();
  await phone.render("Maps");
  await phone.answer("Maps");
  expect(phone.current.capture?.app).toBe("Notes");
  expect(await (await phone.current.capture?.picture)?.text()).toBe("frame");
  phone.screenshot.mockRejectedValueOnce(new Error("No picture"));
  await act(async () => phone.current.pick({ x: 0.2, y: 0.05 }));
  expect(phone.screenshot).toHaveBeenCalledTimes(2);
  expect(phone.current.capture?.app).toBe("Maps");
  expect(await phone.current.capture?.picture).toBeNull();
});

it("resolves an unnamed click as a spot when the requested label is still stale", async () => {
  const phone = await mountPhone();
  await phone.answer("Notes");
  await phone.render("Settings");
  await phone.answer("Notes");
  await act(async () => phone.current.pick({ x: 0.1, y: 0.05 }));
  await phone.answer("Notes");
  expect(phone.current.picked?.name).toBe("This spot");
  expect(phone.requests).toHaveLength(3);
});
