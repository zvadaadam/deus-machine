/**
 * TanStack Router definition for web (non-Electron) mode.
 *
 * Route tree:
 *   / (RootLayout)
 *   +-- web-direct product, AT THE ROOT (deusmachine.ai IS the app):
 *   |   +-- /               -> WorkspaceRoute (web-direct; else redirects)
 *   |   +-- /w/$workspaceId -> WorkspaceRoute
 *   |   +-- /settings       -> SettingsRoute
 *   +-- relay (Mac remote control), under its own URLs:
 *       +-- /connect            -> ConnectPage (the account's computers)
 *       +-- /connect/$serverId  -> redirect to /s/$serverId (older shared links)
 *       +-- /s/$serverId        -> ServerLayout (wraps nested routes)
 *           +-- /               -> Home
 *           +-- /w/$workspaceId -> WorkspaceRoute
 *           +-- /settings       -> SettingsRoute
 *
 * One deployed build serves both audiences; `getDeploymentMode()` is
 * entry-path-scoped, so a relay URL keeps relay behavior on a web-direct build.
 *
 * Shared components (MainLayout, SettingsPage, etc.) NEVER import from
 * @tanstack/react-router. Route components are thin wrappers that extract
 * params and pass them as props.
 */

import {
  createRouter,
  createRootRoute,
  createRoute,
  redirect,
  type HistoryLocation,
} from "@tanstack/react-router";
import { appHistory } from "@/shared/lib/appHistory";
import { boardSearch } from "@/features/board/address";
import { RootLayout } from "./routes/root";
import { ConnectPage } from "./routes/connect";
import { LoginRedirectRoute } from "./routes/login";
import { ServerLayout } from "./shells/ServerLayout";
import { WorkspaceRoute } from "./routes/workspace";
import { workspaceSearch } from "@/features/workspace/lib/workspaceAddress";
import { SettingsRoute } from "./routes/settings";
import { readRelayAccount } from "@/platform/ws/cloud-session";
import { getDeploymentMode } from "@/shared/config/backend.config";

// --- Root route ---
const rootRoute = createRootRoute({
  component: RootLayout,
  // Keep the history visit with the params and search of the match that actually renders.
  beforeLoad: (): { visit: HistoryLocation } => ({ visit: webRouter.history.location }),
});

// --- /connect (the signed-in account's computers) ---
const connectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/connect",
  component: ConnectPage,
});

// --- /connect/$serverId (direct link — go straight to server context) ---
const connectServerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/connect/$serverId",
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/s/$serverId", params: { serverId: params.serverId }, search: true });
  },
});

// --- /s/$serverId (server layout with nested routes) ---
const serverRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$serverId",
  component: ServerLayout,
});

// --- /s/$serverId/ (Home) ---
const serverIndexRoute = createRoute({
  getParentRoute: () => serverRoute,
  path: "/",
  component: WorkspaceRoute,
});

// --- /s/$serverId/w/$workspaceId ---
const workspaceRoute = createRoute({
  getParentRoute: () => serverRoute,
  path: "/w/$workspaceId",
  validateSearch: workspaceSearch,
  component: WorkspaceRoute,
});

// --- /s/$serverId/b/$boardId ---
const boardRoute = createRoute({
  getParentRoute: () => serverRoute,
  path: "/b/$boardId",
  validateSearch: boardSearch,
  component: WorkspaceRoute,
});

// --- /s/$serverId/settings ---
const settingsRoute = createRoute({
  getParentRoute: () => serverRoute,
  path: "/settings",
  component: SettingsRoute,
});

// --- Web-direct product at the ROOT (deusmachine.ai IS the app) ---
// A pathless layout so `/`, `/w/:id` and `/settings` render inside the same
// ServerLayout shell the /s tree uses (settings gate, q: protocol wiring — in
// web-direct the request interceptor answers instead of a socket). Guarded per
// route: on a non-web-direct build these paths bounce to the relay flows.

/** Redirect a product-root path to where this deployment actually serves the app. */
function guardWebDirect(pathname?: string): void {
  const mode = getDeploymentMode(pathname);
  if (mode === "web-direct") return;
  // web-dev serves the app under its synthetic server path.
  if (mode === "web-dev") {
    throw redirect({ to: "/s/$serverId", params: { serverId: "local" } });
  }
  throw redirect({ to: "/connect" });
}

const directLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "webDirect",
  component: ServerLayout,
});

const directIndexRoute = createRoute({
  getParentRoute: () => directLayoutRoute,
  path: "/",
  beforeLoad: ({ location }) => guardWebDirect(location.pathname),
  component: WorkspaceRoute,
});

const directWorkspaceRoute = createRoute({
  getParentRoute: () => directLayoutRoute,
  path: "/w/$workspaceId",
  beforeLoad: ({ location }) => guardWebDirect(location.pathname),
  validateSearch: workspaceSearch,
  component: WorkspaceRoute,
});

const directBoardRoute = createRoute({
  getParentRoute: () => directLayoutRoute,
  path: "/b/$boardId",
  validateSearch: boardSearch,
  beforeLoad: ({ params, search, location }) => {
    const mode = getDeploymentMode(location.pathname);
    if (mode === "web-dev")
      throw redirect({
        to: "/s/$serverId/b/$boardId",
        params: { serverId: "local", boardId: params.boardId },
        search,
      });
    if (mode === "web-direct") throw redirect({ to: "/connect" });
  },
  component: WorkspaceRoute,
});

const directSettingsRoute = createRoute({
  getParentRoute: () => directLayoutRoute,
  path: "/settings",
  beforeLoad: ({ location }) => guardWebDirect(location.pathname),
  component: SettingsRoute,
});

// The product ENTRY for a browser the edge router doesn't know yet: `/` serves
// the landing until the `deus_user` marker cookie exists (set on sign-in /
// first product mount), so the landing's "Open App" links and root login
// callbacks target `/login`, which always reaches the app. Keep `/login` in
// the address bar while signed out so refreshing the sign-in screen never
// bounces back to the landing; once signed in (including right after fragment
// capture on boot), redirect cleanly to `/`.
const directLoginRoute = createRoute({
  getParentRoute: () => directLayoutRoute,
  path: "/login",
  beforeLoad: ({ location }) => {
    guardWebDirect(location.pathname);
    if (readRelayAccount()) {
      throw redirect({ to: "/", search: true, replace: true });
    }
  },
  component: LoginRedirectRoute,
});

// --- Route tree ---
const routeTree = rootRoute.addChildren([
  directLayoutRoute.addChildren([
    directIndexRoute,
    directWorkspaceRoute,
    directBoardRoute,
    directSettingsRoute,
    directLoginRoute,
  ]),
  connectRoute,
  connectServerRoute,
  serverRoute.addChildren([serverIndexRoute, workspaceRoute, boardRoute, settingsRoute]),
]);

// --- Router instance ---
export const webRouter = createRouter({
  routeTree,
  ...(typeof window !== "undefined" && { history: appHistory() }),
  defaultPreload: "intent",
  // Let route render errors reach App.tsx's ErrorBoundary (ErrorFallback + Sentry)
  // instead of TanStack Router's unstyled built-in CatchBoundary.
  disableGlobalCatchBoundary: true,
});

// Register router types for type-safe navigation
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof webRouter;
  }
}
