import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { workspaceSimulatorBytes, workspaceSimulators } from "@shared/api/device-hub";
import type { DeviceSupport } from "@shared/types/device-hub";
import { DevicesSection } from "@/features/settings/ui/sections/DevicesSection";
import * as config from "@/shared/config/backend.config";

afterEach(() => vi.restoreAllMocks());

it("keeps disk usage and cleanup on this Mac, including after a failed deletion", () => {
  vi.spyOn(config, "getDeploymentMode").mockReturnValue("web-dev");
  const client = new QueryClient();
  const render = () =>
    renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(DevicesSection))
    );
  const udids = ["one", "two"];
  client.setQueryData(["deviceSupport"], {
    liveView: "available",
    xcode: { available: true, version: "27" },
    android: false,
    hubVersion: "1",
    agentDeviceVersion: "1",
  });
  client.setQueryData([workspaceSimulatorBytes.name, udids], 5_200_000_000);
  const status = (deleting: boolean, pending: number) =>
    client.setQueryData([workspaceSimulators.name], { udids, deleting, pending });
  client.setQueryData([workspaceSimulators.name], { udids: [], deleting: false, pending: 0 });
  expect(render()).not.toMatch(/made by Deus|Delete Deus simulators|shuts down/);
  status(false, 0);
  expect(render()).toMatch(
    /2 simulators made by Deus · <span class="[^"]*min-w-\[.*?">5.2 GB<\/span>/
  );
  client.removeQueries({ queryKey: [workspaceSimulatorBytes.name] });
  expect(render()).toMatch(/<span class="[^"]*min-w-\[.*?">Measuring…<\/span>/);
  expect(render()).toContain(
    "Deus shuts down its simulators after 30 minutes without use. It normally runs up to 3 at a time. Apps and data stay."
  );
  expect(render()).toContain("Delete Deus simulators…");
  status(true, 2);
  expect(render()).toMatch(/Deleting….*<button[^>]*disabled/);
  status(false, 1);
  expect(render()).toContain("Deus will try again");
  client.setQueryData(["deviceSupport"], { liveView: "remote" });
  expect(render()).not.toContain("Delete Deus simulators");
});

it.each(["available", "unsupported", "no-runtime"] as const)(
  "shows where to open Device only when the local tab exists (%s)",
  (liveView) => {
    vi.spyOn(config, "getDeploymentMode").mockReturnValue("web-dev");
    const client = new QueryClient();
    client.setQueryData<DeviceSupport>(["deviceSupport"], {
      liveView,
      xcode: { available: false, version: null },
      android: false,
      hubVersion: "1",
      agentDeviceVersion: "1",
    });
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(DevicesSection))
    );
    expect(html.includes("Open it from New Tab → Device.")).toBe(liveView === "available");
  }
);
