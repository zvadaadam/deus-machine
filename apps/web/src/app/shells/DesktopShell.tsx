/**
 * DesktopShell -- Electron desktop mode, no routing.
 *
 * Contains ALL of the existing AppContent gate logic (auth, settings,
 * onboarding, backend error). Renders MainLayout directly without a router.
 *
 * This is the Electron-only code path. Web mode uses TanStack Router instead.
 */

import { useEffect } from "react";
import { AnimatePresence } from "framer-motion";
import { ErrorBoundary } from "react-error-boundary";
import { MainLayout } from "../layouts/MainLayout";
import { DashboardError } from "@/shared/components";
import { createBoundaryErrorHandler } from "@/shared/utils/errorReporting";
import { OnboardingOverlay } from "@/features/onboarding";
import { useAgentAuthEvents, useSettings } from "@/features/settings";
import { reportTheme } from "@/platform/analytics";
import { useTheme } from "../providers/ThemeProvider";
import { useAuth, PairGatePage } from "@/features/auth";
import { native } from "@/platform";
import { ServerOfflinePage } from "@/features/connection";
import { initNotifications } from "@/platform/notifications";
import { useGlobalSessionNotifications } from "@/features/session/hooks/useGlobalSessionNotifications";
import { useOpenWorkspaceLink } from "@/features/workspace/hooks/useOpenWorkspaceLink";
import { StepDelivery } from "@/features/session/hooks/StepDelivery";
import { useAgentEvents } from "@/features/session/hooks/useAgentEvents";
import { useQueryProtocol } from "@/shared/hooks/useQueryProtocol";
import { useBackendRestart } from "@/shared/hooks/useBackendRestart";
import { useAutoUpdate, useUpdateToast, UpdateProvider } from "@/features/updates";
export function DesktopShell({ reset }: { reset: () => void }) {
  // First, so the socket is already opening when the queries below fire their
  // first requests (they wait for it rather than fail into a retry).
  useQueryProtocol();

  const auth = useAuth();
  const settingsQuery = useSettings();
  const { preference } = useTheme();
  useEffect(() => reportTheme(preference), [preference]);

  // Request OS notification permission once on mount
  useEffect(() => {
    initNotifications();
  }, []);

  // Global listener: fire OS notifications for ALL session events when backgrounded
  useGlobalSessionNotifications();
  useOpenWorkspaceLink(auth.hasDeviceGrant && !!settingsQuery.data?.onboarding_completed);
  useAgentEvents();
  useAgentAuthEvents();

  // Global listener: backend restart -> update cached port + force WS reconnect
  useBackendRestart();

  // Electron owns the update schedule. Its staged update survives renderer reloads.
  const autoUpdate = useAutoUpdate();
  useUpdateToast(autoUpdate);

  const showOnboarding = !settingsQuery.isError && !settingsQuery.data?.onboarding_completed;

  // Boot diagnostics -- trace the window-show flow so we can see what's blocking
  useEffect(() => {
    if (import.meta.env.DEV) {
      console.log("[DesktopShell] mount -- auth:", {
        hasDeviceGrant: auth.hasDeviceGrant,
      });
      console.log("[DesktopShell] mount -- settings:", {
        isLoading: settingsQuery.isLoading,
        isError: settingsQuery.isError,
        hasData: !!settingsQuery.data,
        onboardingCompleted: settingsQuery.data?.onboarding_completed,
        showOnboarding,
      });
    }
  }, [
    auth.hasDeviceGrant,
    settingsQuery.isLoading,
    settingsQuery.isError,
    settingsQuery.data,
    showOnboarding,
  ]);

  // Onboarding reveals the window itself and restores its chrome when the fade finishes.
  useEffect(() => {
    if (!settingsQuery.isLoading && !showOnboarding && !native.window.hasRevealedWindow()) {
      native.window.show().catch(console.error);
    }
  }, [settingsQuery.isLoading, showOnboarding]);

  // Remote browser auth gate: show pairing page if not authenticated
  if (!auth.hasDeviceGrant) return <PairGatePage onPaired={auth.onPaired} />;

  // While settings load, render nothing -- window is hidden anyway
  if (settingsQuery.isLoading) return null;

  // Backend unreachable -- show error instead of white screen
  if (settingsQuery.isError && !settingsQuery.data) {
    return <ServerOfflinePage onRetry={() => settingsQuery.refetch()} variant="desktop" />;
  }

  return (
    <UpdateProvider value={autoUpdate}>
      <AnimatePresence initial={false}>{showOnboarding && <OnboardingOverlay />}</AnimatePresence>
      {!showOnboarding && (
        <ErrorBoundary
          FallbackComponent={DashboardError}
          onReset={reset}
          onError={createBoundaryErrorHandler("react.error-boundary.root")}
        >
          <StepDelivery />
          <MainLayout />
        </ErrorBoundary>
      )}
    </UpdateProvider>
  );
}
