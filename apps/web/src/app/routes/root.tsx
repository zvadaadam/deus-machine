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
  const locationHref = useRouterState({ select: (state) => state.location.href });

  return (
    <ErrorBoundary
      FallbackComponent={ErrorFallback}
      onReset={reset}
      resetKeys={[locationHref]}
      onError={createBoundaryErrorHandler("react.error-boundary")}
    >
      <Outlet />
    </ErrorBoundary>
  );
}
