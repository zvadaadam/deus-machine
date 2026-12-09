import { describe, expect, it, vi } from "vitest";

// Inspect the production router configuration without mounting the application or its sockets.
vi.mock("@/app/routes/root", () => ({ RootLayout: () => null }));
vi.mock("@/app/routes/connect", () => ({ ConnectPage: () => null }));
vi.mock("@/app/shells/ServerLayout", () => ({ ServerLayout: () => null }));
vi.mock("@/app/routes/workspace", () => ({ WorkspaceRoute: () => null }));
vi.mock("@/app/routes/settings", () => ({ SettingsRoute: () => null }));
vi.mock("@/shared/config/backend.config", () => ({ getDeploymentMode: () => "relay" }));

import { webRouter } from "@/app/router";

describe("webRouter error boundary delegation", () => {
  it("disables TanStack's global CatchBoundary so uncaught route errors reach App.tsx's ErrorBoundary", () => {
    expect(webRouter.options.disableGlobalCatchBoundary).toBe(true);
    expect(webRouter.options.defaultErrorComponent).toBeUndefined();
  });
});
