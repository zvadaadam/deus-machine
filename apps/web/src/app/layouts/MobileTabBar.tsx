/**
 * MobileTabBar -- bottom navigation for mobile web layout.
 *
 * Chat, Code and Artifacts share the bar with Preview (relayed local workspaces) and
 * Device on supported local and cloud workspaces.
 * Code shows the number of changed files. Preview lights a dot when a dev server
 * runs in this workspace (green) or the agent showed a page (primary).
 * Fixed at the bottom of the mobile flex column (not position:fixed).
 * Safe-area aware for notched iOS devices.
 */

import { useRef, type KeyboardEvent } from "react";
import { MessageSquare, GitBranch, Globe, Layers, Smartphone } from "lucide-react";
import { cn } from "@/shared/lib/utils";

export type MobileTab = "chat" | "code" | "artifacts" | "preview" | "device";

interface MobileTabBarProps {
  activeTab: MobileTab;
  onTabChange: (tab: MobileTab) => void;
  fileChangesCount: number;
  showPreview?: boolean;
  /** A dev server is detected running in this workspace — shown as a green dot. */
  previewLive?: boolean;
  /** The agent sent a live BrowserShow the user hasn't opened yet — shown as a primary dot. */
  previewUnseen?: boolean;
  showDevice: boolean;
  /** The hosted device is running (and billing) — shown as a dot. */
  deviceLive?: boolean;
}

const BASE_TABS: Array<{ id: MobileTab; label: string; icon: typeof MessageSquare }> = [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "code", label: "Code", icon: GitBranch },
  { id: "artifacts", label: "Artifacts", icon: Layers },
];
const PREVIEW_TAB = { id: "preview" as const, label: "Preview", icon: Globe };
const DEVICE_TAB = { id: "device" as const, label: "Device", icon: Smartphone };

export function MobileTabBar({
  activeTab,
  onTabChange,
  fileChangesCount,
  showPreview = false,
  previewLive = false,
  previewUnseen = false,
  showDevice,
  deviceLive = false,
}: MobileTabBarProps) {
  const tabs = [
    ...BASE_TABS,
    ...(showPreview ? [PREVIEW_TAB] : []),
    ...(showDevice ? [DEVICE_TAB] : []),
  ];
  const buttonRefs = useRef<Partial<Record<MobileTab, HTMLButtonElement | null>>>({});

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = tabs.findIndex((t) => t.id === activeTab);
    if (currentIndex === -1 || tabs.length <= 1) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex]!.id;
    onTabChange(nextTab);
    buttonRefs.current[nextTab]?.focus();
  };

  return (
    <div
      data-slot="mobile-tab-bar"
      role="tablist"
      aria-label="View"
      onKeyDown={handleKeyDown}
      className="border-border-subtle bg-bg-surface flex min-h-12 flex-shrink-0 items-start border-t pt-2 pb-[env(safe-area-inset-bottom)]"
    >
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const isActive = activeTab === tab.id;
        const showBadge = tab.id === "code" && fileChangesCount > 0;

        return (
          <button
            key={tab.id}
            ref={(el) => {
              buttonRefs.current[tab.id] = el;
            }}
            id={`mobile-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={`mobile-panel-${tab.id}`}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onTabChange(tab.id)}
            className={cn(
              "relative flex min-h-11 flex-1 touch-manipulation flex-col items-center justify-center gap-0.5 transition-colors",
              isActive ? "text-foreground" : "text-text-muted"
            )}
          >
            <div className="relative">
              <Icon className="h-[18px] w-[18px]" />
              {showBadge && (
                <span className="bg-primary text-primary-foreground absolute -top-1.5 -right-2.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] leading-none font-bold">
                  {fileChangesCount > 99 ? "99+" : fileChangesCount}
                </span>
              )}
              {tab.id === "preview" && !isActive && previewUnseen && (
                <span
                  aria-label="New preview from agent"
                  className="bg-primary absolute -top-0.5 -right-1.5 h-2 w-2 rounded-full"
                />
              )}
              {tab.id === "preview" && !previewUnseen && previewLive && (
                <span
                  aria-label="Local server running"
                  className="bg-success absolute -top-0.5 -right-1.5 h-2 w-2 rounded-full"
                />
              )}
              {tab.id === "device" && deviceLive && (
                <span
                  aria-label="Device live"
                  className="bg-success absolute -top-0.5 -right-1.5 h-2 w-2 rounded-full"
                />
              )}
            </div>
            <span className="text-xs font-medium">{tab.label}</span>
          </button>
        );
      })}
    </div>
  );
}
