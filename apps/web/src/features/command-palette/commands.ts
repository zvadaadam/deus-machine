import type { ComponentType, SVGAttributes } from "react";
import {
  Plus,
  FolderOpen,
  FolderGit2,
  Hash,
  Link2,
  MessagesSquare,
  GitBranch,
  GitPullRequest,
  Settings,
  ArrowUpRight,
  ClockFading,
  Blocks,
} from "lucide-react";
import { isExperimentalFeatureEnabled } from "@shared/experimental";
import type { Settings as AppSettings } from "@shared/types/settings";
import { CHAT_VIEWS } from "@/features/settings/lib/chatView";
import { uiActions } from "@/shared/stores/uiStore";
import { GitHubIcon } from "@/shared/components/icons/GitHubIcon";
import { NEW_BOARD, openBoard } from "@/features/board/address";
import { openNewWorkspace } from "@/features/workspace/lib/newWorkspace";
import { capabilities } from "@/platform/capabilities";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import {
  settingsNavigation,
  isSettingsSectionAvailable,
} from "@/features/settings/settings-navigation";

export type CommandGroup = "workspace" | "project" | "navigation" | "settings";

/** Accepts both lucide icons and our custom SVG components (e.g. GitHubIcon). */
type IconComponent = ComponentType<SVGAttributes<SVGSVGElement>>;

export interface CommandContext {
  settings?: AppSettings;
}

export interface CommandDefinition {
  id: string;
  label: string;
  icon: IconComponent;
  group: CommandGroup;
  shortcut?: string;
  keywords?: string[];
  action: () => void;
  /** Return false to hide this command from the palette */
  when?: (context?: CommandContext) => boolean;
}

export const GROUP_LABELS: Record<CommandGroup, string> = {
  workspace: "Workspace",
  project: "Project",
  navigation: "Navigation",
  settings: "Settings",
};

const macBackendAvailable = () => !isCloudDirectWebMode();

/**
 * Centralized command registry.
 *
 * Commands that need runtime context (native dialogs, mutations, etc.)
 * have placeholder actions here — the palette component overrides them
 * via the `actionOverrides` prop.
 */
export const staticCommands: CommandDefinition[] = [
  // --- Workspace ---
  {
    id: "new-workspace",
    label: "New Workspace",
    icon: Plus,
    group: "workspace",
    keywords: ["create", "add", "workspace", "agent"],
    when: macBackendAvailable,
    action: () => openNewWorkspace(),
  },
  {
    id: "new-board",
    label: "New Board",
    icon: Hash,
    group: "workspace",
    keywords: ["create", "add", "board", "coordinator", "channel"],
    when: macBackendAvailable,
    action: () => openBoard(NEW_BOARD),
  },
  {
    id: "new-workspace-from",
    label: "New Workspace from\u2026",
    icon: GitPullRequest,
    group: "workspace",
    keywords: ["create", "pr", "pull request", "branch", "github", "from"],
    when: macBackendAvailable,
    // Needs a project: the palette's host supplies the one on screen.
    action: () => {},
  },

  {
    id: "open-in-app",
    label: "Open in Last Editor",
    icon: ArrowUpRight,
    group: "workspace",
    shortcut: "\u2318O",
    keywords: ["open", "editor", "vscode", "cursor", "external", "app"],
    when: () => capabilities.openInExternalApp,
    action: () => {},
  },
  {
    id: "copy-workspace-link",
    label: "Copy workspace link",
    icon: Link2,
    group: "workspace",
    action: () => {},
  },
  {
    id: "copy-chat-link",
    label: "Copy chat link",
    icon: Link2,
    group: "workspace",
    action: () => {},
  },

  // --- Project ---
  {
    id: "open-project",
    label: "Open Project",
    icon: FolderOpen,
    group: "project",
    keywords: ["add", "repository", "folder", "directory", "repo"],
    when: () => capabilities.nativeFolderPicker,
    action: () => {},
  },
  {
    id: "clone-repository",
    label: "Clone Repository",
    icon: GitBranch,
    group: "project",
    keywords: ["git", "clone", "github", "repo"],
    when: macBackendAvailable,
    action: () => {},
  },
  {
    id: "add-from-github",
    label: "Add from GitHub",
    icon: GitHubIcon,
    group: "project",
    keywords: ["add", "repository", "github", "cloud", "repo", "project"],
    when: macBackendAvailable,
    action: () => {},
  },
  {
    id: "start-new-project",
    label: "Start New Project",
    icon: FolderGit2,
    group: "project",
    keywords: ["create", "new", "init", "template", "scratch", "blank"],
    when: macBackendAvailable,
    action: () => {},
  },

  // --- Navigation ---
  {
    id: "go-to-settings",
    label: "Go to Settings",
    icon: Settings,
    group: "navigation",
    shortcut: "\u2318,",
    keywords: ["preferences", "config", "options"],
    action: () => uiActions.openSettings(),
  },
  {
    id: "open-automations",
    label: "Go to Automations",
    icon: ClockFading,
    group: "navigation",
    keywords: ["automations", "scheduled", "cron", "recurring", "tasks"],
    when: (context) =>
      macBackendAvailable() &&
      isExperimentalFeatureEnabled(context?.settings, "experimental_automations"),
    action: () => uiActions.openAutomations(),
  },
  {
    id: "open-customize",
    label: "Go to Customize",
    icon: Blocks,
    group: "navigation",
    keywords: ["apps", "plugins", "skills", "mcp", "integrations", "connectors", "tools"],
    when: (context) =>
      macBackendAvailable() &&
      isExperimentalFeatureEnabled(context?.settings, "experimental_customize"),
    action: () => uiActions.openCustomize(),
  },

  ...CHAT_VIEWS.map(
    ({ value, label }): CommandDefinition => ({
      id: `chat-view-${value}`,
      label: `Show ${label.toLowerCase()}`,
      group: "settings",
      icon: MessagesSquare,
      keywords: ["chat", "view", "show", label],
      action: () => {},
    })
  ),
  ...settingsNavigation.map(
    (section): CommandDefinition => ({
      id: `settings-${section.id}`,
      label: `Settings: ${section.label}`,
      icon: section.icon,
      group: "settings",
      keywords: section.keywords,
      when: () => isSettingsSectionAvailable(section),
      action: () => {
        uiActions.openSettings();
        uiActions.setActiveSettingsSection(section.id);
      },
    })
  ),
];
