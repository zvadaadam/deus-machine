import { z } from "zod";

interface ExperimentalFeatureDefinition {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly keywords: readonly string[];
}

/**
 * Single source of truth for early-access feature flags stored in PublicSettings.
 * Adding or graduating a feature is a single-entry edit here.
 */
export const EXPERIMENTAL_FEATURES = {
  coordinator_workspaces: {
    id: "coordinator-workspaces",
    label: "Coordinator workspaces",
    description: "A coordinator hands work to other workspaces and reports to you on a board.",
    keywords: ["coordinator", "board", "workspaces"],
  },
  experimental_automations: {
    id: "experimental-automations",
    label: "Automations",
    description: "Run scheduled agent prompts in cloud sandboxes.",
    keywords: ["automations", "scheduled", "cron", "recurring"],
  },
  experimental_customize: {
    id: "experimental-customize",
    label: "Customize",
    description: "Browse and manage apps, plugins, and skills.",
    keywords: ["customize", "apps", "plugins", "skills", "mcp", "connectors"],
  },
  bots: {
    id: "bots",
    label: "Bots",
    description:
      "Tag a bot in a chat. The chat’s agent asks it and tells you what it said. Chats already running get bots after Deus restarts; new chats have them at once.",
    keywords: ["bots", "reviewer", "mention", "ask"],
  },
  remote_preview: {
    id: "remote-preview",
    label: "Remote localhost preview",
    description:
      "Preview local dev servers running on this computer from remote web and mobile browsers over an on-demand tunnel.",
    keywords: ["preview", "remote", "localhost", "tunnel", "mobile", "browser"],
  },
} as const satisfies Record<string, ExperimentalFeatureDefinition>;

export type ExperimentalFeatureKey = keyof typeof EXPERIMENTAL_FEATURES;

export const EXPERIMENTAL_FEATURE_KEYS = Object.keys(
  EXPERIMENTAL_FEATURES
) as ExperimentalFeatureKey[];

export const experimentalSettingsShape = Object.fromEntries(
  EXPERIMENTAL_FEATURE_KEYS.map((key) => [key, z.boolean()])
) as { [K in ExperimentalFeatureKey]: z.ZodBoolean };

export function isExperimentalFeatureEnabled(
  settings: Partial<Record<ExperimentalFeatureKey, boolean | undefined>> | null | undefined,
  key: ExperimentalFeatureKey
): boolean {
  return settings?.[key] === true;
}
