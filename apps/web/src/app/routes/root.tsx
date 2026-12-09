/**
 * RootLayout -- outermost web route layout.
 *
 * Wraps the matched child route in the same ErrorFallback + Sentry boundary as
 * App.tsx while keeping RouterProvider and its Transitioner mounted so Browser
 * Back loads the previous route before the boundary resets.
 */

import { ErrorBoundary } from "react-error-boundary";
import { useQueryErrorResetBoundary } from "@tanstack/react-query";
import { Outlet, useRouterState } from "@tanstack/react-router";
import { ErrorFallback } from "@/shared/components";
import { createBoundaryErrorHandler } from "@/shared/utils/errorReporting";

export function RootLayout() {
  const { reset } = useQueryErrorResetBoundary();
  // Reset only after TanStack Router finishes loading/committing the next route match
  // (same signal as TanStack's MatchesInner), so Browser Back doesn't re-render a broken route.
  const loadedAt = useRouterState({ select: (state) => state.loadedAt });

  return (
    <ErrorBoundary
      FallbackComponent={ErrorFallback}
      onReset={reset}
      resetKeys={[loadedAt]}
      onError={createBoundaryErrorHandler("react.error-boundary")}
    >
      <Outlet />
    </ErrorBoundary>
  );
}
