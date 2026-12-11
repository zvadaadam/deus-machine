import type { ComponentType, SVGAttributes } from "react";
import {
  Bot,
  Box,
  Chrome,
  Cloud,
  FlaskConical,
  Globe,
  Settings2,
  Smartphone,
  Sparkles,
  UserCircle,
} from "lucide-react";
import { GitHubIcon } from "@/shared/components/icons/GitHubIcon";
import { SlackIcon } from "@/shared/components/icons/SlackIcon";
import { capabilities } from "@/platform/capabilities";
import { isRelayMode } from "@/shared/config/backend.config";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { EXPERIMENTAL_FEATURES } from "@shared/experimental";
import { HARNESSES } from "@shared/harnesses";
import type { SettingsSection } from "@shared/types/settings";

interface SettingsNavigationItem {
  id: SettingsSection;
  label: string;
  icon: ComponentType<SVGAttributes<SVGSVGElement>>;
  keywords: string[];
  cloudDirect?: boolean;
  /** Needs the person's own Deus Cloud session: the desktop app or the hosted web app. */
  ownCloudSession?: boolean;
  capability?: keyof typeof capabilities;
  badge?: string;
}

/** Shared by the sidebar, page heading, and command palette. */
export const settingsNavigation: SettingsNavigationItem[] = [
  {
    id: "account",
    label: "Account",
    icon: UserCircle,
    cloudDirect: true,
    keywords: ["organization", "usage", "login", "sign in"],
  },
  {
    id: "general",
    label: "General",
    icon: Settings2,
    cloudDirect: true,
    keywords: ["theme", "appearance", "preferences", "chat", "view"],
  },
  {
    id: "github",
    label: "GitHub",
    icon: GitHubIcon,
    keywords: ["git", "repository", "auth", "login"],
  },
  {
    id: "browser",
    label: "Browser",
    icon: Chrome,
    capability: "browserProfileImport",
    keywords: ["profile", "import", "cookies"],
  },
  {
    id: "devices",
    label: "Devices",
    icon: Smartphone,
    keywords: ["simulator", "emulator", "ios", "android", "iphone", "agent-device"],
  },
  {
    id: "artifacts",
    label: "Artifacts",
    icon: Sparkles,
    keywords: ["templates", "html", "diagram", "slides", "mockup", "dashboard"],
  },
  {
    id: "ai",
    label: "AI Providers",
    icon: Bot,
    cloudDirect: true,
    keywords: [
      "model",
      "api",
      "key",
      "subscription",
      ...Object.values(HARNESSES).flatMap(({ label, vendor }) => [label, vendor]),
    ],
  },
  { id: "cloud", label: "Cloud", icon: Cloud, keywords: ["connection", "setup", "sandbox"] },
  {
    id: "environment",
    label: "Environment",
    icon: Box,
    cloudDirect: true,
    keywords: ["repository", "setup", "run", "script", "secrets", "variables"],
  },
  {
    id: "slack",
    label: "Slack",
    icon: SlackIcon,
    cloudDirect: true,
    ownCloudSession: true,
    keywords: ["chat", "integration", "mention", "thread", "bot", "channel"],
  },
  {
    id: "experimental",
    label: "Experimental",
    icon: FlaskConical,
    keywords: Array.from(
      new Set([
        "features",
        "preview",
        ...Object.values(EXPERIMENTAL_FEATURES).flatMap(({ label, keywords }) => [
          label,
          ...keywords,
        ]),
      ])
    ),
  },
  {
    id: "access",
    label: "Remote Access",
    icon: Globe,
    badge: "Experimental",
    keywords: ["pair", "mobile", "device"],
  },
];

export function isSettingsSectionAvailable(item: SettingsNavigationItem): boolean {
  return (
    (!isCloudDirectWebMode() || item.cloudDirect === true) &&
    (!item.capability || capabilities[item.capability]) &&
    (!item.ownCloudSession ||
      capabilities.deusCloudSignIn ||
      isCloudDirectWebMode() ||
      isRelayMode())
  );
}

export function resolveSettingsSection(section: SettingsSection): SettingsNavigationItem {
  return (
    settingsNavigation.find((item) => item.id === section && isSettingsSectionAvailable(item)) ??
    settingsNavigation[0]!
  );
}
