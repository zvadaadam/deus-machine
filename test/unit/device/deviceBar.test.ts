// What the menu over the phone offers on an iPhone and on an Android phone.
import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DeviceBar } from "@/features/device/DeviceBar";
import type { PhoneClient } from "@/features/device/usePhoneClient";

const { row } = vi.hoisted(() => ({
  row: vi.fn(({ children }: { children?: ReactNode }) => children),
}));
vi.mock("@/platform/ws", () => ({ call: vi.fn() }));
// The open menu, inline: a static render has no portal.
vi.mock("@/components/ui/dropdown-menu", async (original) => {
  const inline = ({ children }: { children?: ReactNode }) =>
    createElement(Fragment, null, children);
  const all = await original<typeof import("@/components/ui/dropdown-menu")>();
  const names = Object.keys(all).map((name) => [name, inline]);
  return { ...Object.fromEntries(names), DropdownMenuSeparator: () => null, DropdownMenuItem: row };
});

function menu(platform: "ios" | "android", { on = true, own = false } = {}) {
  row.mockClear();
  const device = { platform, id: "PHONE", name: "Phone", version: "1", booted: on };
  const bar = createElement(DeviceBar, {
    workspaceId: "shop",
    onFailure: vi.fn(),
    width: 400,
    picker: null,
    device: on ? device : undefined,
    erasable: own ? device : undefined,
    live: true,
    client: { capabilities: {} } as PhoneClient,
    pointing: false,
    onSwitchApps: vi.fn(),
    onShutDown: vi.fn(),
    onErase: vi.fn(),
    onMenu: vi.fn(),
  });
  const html = renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(TooltipProvider, null, bar)
    )
  );
  // What the button does not open is not offered.
  if (/<button[^>]*aria-label="More"[^>]* disabled=""/.test(html)) return [];
  return row.mock.calls.map(([{ children }]) =>
    renderToStaticMarkup(createElement(Fragment, null, children))
      .replace(/<svg.*<\/svg>/, "")
      .trim()
  );
}

it("offers only the buttons that can be pressed", () => {
  expect(menu("ios")).toEqual(["Switch apps", "Open in Simulator", "Shut down"]);
  expect(menu("android")).toEqual(["Back", "Switch apps", "Lock or wake", "Shut down"]);
});

it("offers Erase only for the workspace’s own simulator, on or off", () => {
  expect(menu("ios", { own: true }).at(-1)).toBe("Erase…");
  expect(menu("ios", { own: true, on: false })).toEqual(["Erase…"]);
});
