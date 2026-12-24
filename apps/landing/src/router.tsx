import { createRouter as createTanStackRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  let started = typeof window === "undefined";
  const router = createTanStackRouter({
    routeTree,

    // A visitor who scrolled before the page started stays where they are.
    scrollRestoration: () => {
      const keep = !started && window.scrollY > 0;
      started = true;
      return !keep;
    },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
  });

  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
