/**
 * UI Store
 * Global state management for UI-related state (modals, panels, views)
 */

import { create } from "zustand";
import { devtools } from "zustand/middleware";
import type { SettingsSection } from "@shared/types/settings";

export type NewWorkspaceRequest = { repoId?: string } & (
  | { draft?: string; returnedMessage?: never }
  | { returnedMessage: string; draft?: never }
);

export type AISettingsScope = "local" | "cloud";

export interface EnvironmentSetupRequest {
  repoId: string;
  location: "local" | "cloud";
  model: string;
  /** A cloud setup workspace starts in this organization; null names none. */
  organizationId: string | null;
}

export interface PendingCloneRequest {
  url: string;
  targetPath?: string;
}

interface UIState {
  /**
   * A workspace is only ever created from Home. Anything that wants one
   * (the sidebar, a project's "+", a starter prompt) asks Home to show up
   * with this in its composer; Home takes it once and clears it.
   */
  newWorkspaceRequest: NewWorkspaceRequest | null;

  // Command palette
  commandPaletteOpen: boolean;

  // Settings view (full-page, not a modal)
  settingsOpen: boolean;
  activeSettingsSection: SettingsSection;
  aiSettingsScope: AISettingsScope;
  environmentSettingsTarget: { repoId: string; location: "local" | "cloud" } | null;

  // Automations view (full-page, keeps the app sidebar)
  automationsOpen: boolean;
  /** Deep-link: open straight onto this automation's detail (consumed once). */
  automationsFocusId: string | null;

  // Customize view: Apps, Recommended Plugins and Skills (full-page, keeps the app sidebar)
  customizeOpen: boolean | { app: string };

  /** MainLayout creates a workspace and sends the setup instructions as turn one. */
  pendingEnvSetup: EnvironmentSetupRequest | null;

  /** MainLayout hands a requested repository clone to the shared sidebar clone flow. */
  pendingClone: PendingCloneRequest | null;

  /** Leave whatever full page is open and hand Home what to start with. */
  requestNewWorkspace: (request?: NewWorkspaceRequest) => void;
  clearNewWorkspaceRequest: () => void;

  requestClone: (request: PendingCloneRequest) => void;
  clearCloneRequest: () => void;

  // Actions - Command palette
  openCommandPalette: () => void;
  closeCommandPalette: () => void;
  toggleCommandPalette: () => void;

  // Actions - Settings view
  openSettings: () => void;
  openEnvironmentSettings: (repoId: string, location: "local" | "cloud") => void;
  closeSettings: () => void;
  setActiveSettingsSection: (section: SettingsSection) => void;
  setAISettingsScope: (scope: AISettingsScope) => void;
  showAISettings: (scope: AISettingsScope) => void;
  requestEnvSetup: (request: EnvironmentSetupRequest) => void;
  clearEnvSetupRequest: () => void;

  // Actions - Automations view
  openAutomations: (automationId?: string) => void;
  closeAutomations: () => void;
  clearAutomationsFocus: () => void;

  // Actions - Customize view
  openCustomize: (app?: string) => void;
  closeCustomize: () => void;

  closeAllModals: () => void;
}

export const useUIStore = create<UIState>()(
  devtools(
    (set) => ({
      // Initial state
      newWorkspaceRequest: null,
      commandPaletteOpen: false,
      settingsOpen: false,
      activeSettingsSection: "general" as SettingsSection,
      aiSettingsScope: "local" as AISettingsScope,
      environmentSettingsTarget: null,
      automationsOpen: false,
      automationsFocusId: null,
      customizeOpen: false,
      pendingEnvSetup: null,
      pendingClone: null,

      requestNewWorkspace: (request) =>
        set(
          {
            newWorkspaceRequest: { ...request },
            settingsOpen: false,
            environmentSettingsTarget: null,
            automationsOpen: false,
            customizeOpen: false,
          },
          false,
          "ui/requestNewWorkspace"
        ),

      clearNewWorkspaceRequest: () =>
        set({ newWorkspaceRequest: null }, false, "ui/clearNewWorkspaceRequest"),

      requestClone: (request) => set({ pendingClone: { ...request } }, false, "ui/requestClone"),

      clearCloneRequest: () => set({ pendingClone: null }, false, "ui/clearCloneRequest"),

      // Command palette actions
      openCommandPalette: () => set({ commandPaletteOpen: true }, false, "ui/openCommandPalette"),

      closeCommandPalette: () =>
        set({ commandPaletteOpen: false }, false, "ui/closeCommandPalette"),

      toggleCommandPalette: () =>
        set(
          (state) => ({ commandPaletteOpen: !state.commandPaletteOpen }),
          false,
          "ui/toggleCommandPalette"
        ),

      // Settings view actions — settings, automations and Customize are all
      // full-page takeovers, so opening one closes the others.
      openSettings: () =>
        set(
          { settingsOpen: true, automationsOpen: false, customizeOpen: false },
          false,
          "ui/openSettings"
        ),

      openEnvironmentSettings: (repoId, location) =>
        set(
          {
            settingsOpen: true,
            automationsOpen: false,
            customizeOpen: false,
            activeSettingsSection: "environment",
            environmentSettingsTarget: { repoId, location },
          },
          false,
          "ui/openEnvironmentSettings"
        ),

      closeSettings: () =>
        set({ settingsOpen: false, environmentSettingsTarget: null }, false, "ui/closeSettings"),

      // Automations view actions
      openAutomations: (automationId) =>
        set(
          {
            automationsOpen: true,
            settingsOpen: false,
            customizeOpen: false,
            automationsFocusId: automationId ?? null,
          },
          false,
          "ui/openAutomations"
        ),

      closeAutomations: () => set({ automationsOpen: false }, false, "ui/closeAutomations"),

      clearAutomationsFocus: () =>
        set({ automationsFocusId: null }, false, "ui/clearAutomationsFocus"),

      // Customize view actions
      openCustomize: (app) =>
        set(
          { customizeOpen: app ? { app } : true, settingsOpen: false, automationsOpen: false },
          false,
          "ui/openCustomize"
        ),

      closeCustomize: () => set({ customizeOpen: false }, false, "ui/closeCustomize"),

      setActiveSettingsSection: (section) =>
        set({ activeSettingsSection: section }, false, "ui/setActiveSettingsSection"),

      setAISettingsScope: (scope) =>
        set({ aiSettingsScope: scope }, false, "ui/setAISettingsScope"),

      showAISettings: (scope) =>
        set(
          {
            settingsOpen: true,
            automationsOpen: false,
            customizeOpen: false,
            activeSettingsSection: "ai",
            aiSettingsScope: scope,
          },
          false,
          "ui/showAISettings"
        ),

      requestEnvSetup: (request) =>
        set(
          { pendingEnvSetup: request, settingsOpen: false, environmentSettingsTarget: null },
          false,
          "ui/requestEnvSetup"
        ),

      clearEnvSetupRequest: () => set({ pendingEnvSetup: null }, false, "ui/clearEnvSetupRequest"),

      closeAllModals: () =>
        set(
          {
            commandPaletteOpen: false,
            settingsOpen: false,
            environmentSettingsTarget: null,
            automationsOpen: false,
            customizeOpen: false,
          },
          false,
          "ui/closeAllModals"
        ),
    }),
    {
      name: "ui-store",
      enabled: import.meta.env.DEV,
    }
  )
);

/**
 * Stable Actions - Call from anywhere without causing re-renders
 *
 * Use these when:
 * - Calling from event handlers or callbacks
 * - Calling from IPC event listeners
 * - Calling from keyboard shortcuts
 * - You don't need to subscribe to state changes
 */
export const uiActions = {
  requestNewWorkspace: (request?: NewWorkspaceRequest) =>
    useUIStore.getState().requestNewWorkspace(request),
  clearNewWorkspaceRequest: () => useUIStore.getState().clearNewWorkspaceRequest(),
  requestClone: (request: PendingCloneRequest) => useUIStore.getState().requestClone(request),
  clearCloneRequest: () => useUIStore.getState().clearCloneRequest(),
  openSettings: () => useUIStore.getState().openSettings(),
  showAISettings: (scope: AISettingsScope) => useUIStore.getState().showAISettings(scope),
  openEnvironmentSettings: (repoId: string, location: "local" | "cloud") =>
    useUIStore.getState().openEnvironmentSettings(repoId, location),
  closeSettings: () => useUIStore.getState().closeSettings(),
  openAutomations: (automationId?: string) => useUIStore.getState().openAutomations(automationId),
  closeAutomations: () => useUIStore.getState().closeAutomations(),
  openCustomize: (app?: string) => useUIStore.getState().openCustomize(app),
  closeCustomize: () => useUIStore.getState().closeCustomize(),
  openCommandPalette: () => useUIStore.getState().openCommandPalette(),
  closeCommandPalette: () => useUIStore.getState().closeCommandPalette(),
  toggleCommandPalette: () => useUIStore.getState().toggleCommandPalette(),
  setActiveSettingsSection: (section: SettingsSection) =>
    useUIStore.getState().setActiveSettingsSection(section),
  closeAllModals: () => useUIStore.getState().closeAllModals(),
};
