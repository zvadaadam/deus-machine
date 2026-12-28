/**
 * BrowserToolbar — single-row navigation and developer controls for BrowserHost.
 */

import type { ChangeEvent, KeyboardEvent, ReactNode, RefObject } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  ArrowUpRight,
  Camera,
  ChevronLeft,
  ChevronRight,
  Cookie,
  Monitor,
  MousePointer2,
  RotateCw,
  Smartphone,
  Terminal,
  Trash2,
} from "lucide-react";
import { isBlankUrl, type BrowserTabState } from "../types";

const TOOLBAR_BUTTON_CLASS =
  "text-text-muted hover:text-text-secondary aria-pressed:bg-primary/10 aria-pressed:text-primary aria-pressed:hover:text-primary";

const INSPECT_SHORTCUT =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
    ? "⌘⇧D"
    : "Ctrl⇧D";

function IconTooltip({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

interface BrowserToolbarProps {
  activeTab: BrowserTabState | null;
  urlInputRef: RefObject<HTMLInputElement>;
  onGoBack: () => void;
  onGoForward: () => void;
  onReload: () => void;
  onUrlChange: (e: ChangeEvent<HTMLInputElement>) => void;
  onUrlKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onOpenExternal: () => void;
  onToggleSelector: () => void;
  onScreenshot: () => void;
  onToggleMobileView: () => void;
  onClearCookies: () => void;
  onToggleDevtools: () => void;
}

export function BrowserToolbar({
  activeTab,
  urlInputRef,
  onGoBack,
  onGoForward,
  onReload,
  onUrlChange,
  onUrlKeyDown,
  onOpenExternal,
  onToggleSelector,
  onScreenshot,
  onToggleMobileView,
  onClearCookies,
  onToggleDevtools,
}: BrowserToolbarProps) {
  // The agent's link holds the page's debugger, which a device size and DevTools would take.
  const isAgentTab = !!activeTab?.ownerSessionId;
  let cookieDropdownHostname: string | null = null;
  if (activeTab?.currentUrl) {
    try {
      cookieDropdownHostname = new URL(activeTab.currentUrl).hostname;
    } catch {
      cookieDropdownHostname = null;
    }
  }

  return (
    <TooltipProvider delayDuration={400}>
      <div className="border-border-subtle flex h-9 flex-shrink-0 items-center gap-1.5 border-b px-2">
        <IconTooltip label="Go back">
          <Button
            variant="ghost"
            size="icon-xs"
            className={TOOLBAR_BUTTON_CLASS}
            onClick={onGoBack}
            disabled={!activeTab || activeTab.loading || !activeTab.canGoBack}
            aria-label="Go back"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
        </IconTooltip>

        <IconTooltip label="Go forward">
          <Button
            variant="ghost"
            size="icon-xs"
            className={TOOLBAR_BUTTON_CLASS}
            onClick={onGoForward}
            disabled={!activeTab || activeTab.loading || !activeTab.canGoForward}
            aria-label="Go forward"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </IconTooltip>

        <IconTooltip label="Reload">
          <Button
            variant="ghost"
            size="icon-xs"
            className={TOOLBAR_BUTTON_CLASS}
            onClick={onReload}
            disabled={!activeTab || activeTab.loading || !activeTab.currentUrl}
            aria-label="Reload"
          >
            <RotateCw className={`h-3 w-3 ${activeTab?.loading ? "animate-spin" : ""}`} />
          </Button>
        </IconTooltip>

        <div className="group relative flex min-w-0 flex-1 items-center">
          <Input
            ref={urlInputRef}
            type="text"
            value={isBlankUrl(activeTab?.url) ? "" : (activeTab?.url ?? "")}
            onChange={onUrlChange}
            onKeyDown={onUrlKeyDown}
            onFocus={(e) => e.target.select()}
            placeholder="Enter URL"
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            className="hover:bg-muted/60 focus-visible:bg-muted/80 focus-visible:ring-primary/40 h-7 w-full min-w-0 border-0 bg-transparent pr-7 text-sm shadow-none transition-colors focus-visible:ring-2"
            disabled={!activeTab}
          />
          {activeTab?.currentUrl && !isBlankUrl(activeTab.currentUrl) && (
            <IconTooltip label="Open in external browser">
              <button
                type="button"
                onClick={onOpenExternal}
                className="control-interaction text-text-muted hover:text-text-secondary absolute right-1 flex h-5 w-5 items-center justify-center rounded-lg opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                aria-label="Open in external browser"
              >
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </IconTooltip>
          )}
        </div>

        {activeTab?.inspectScriptFailed && (
          <>
            <span
              className="bg-destructive h-2 w-2 shrink-0 rounded-full"
              title="Inspector could not start on this page"
              aria-hidden="true"
            />
            <span className="sr-only">Inspector could not start on this page</span>
          </>
        )}

        <IconTooltip
          label={
            <div className="flex items-center gap-3">
              <span>{activeTab?.selectorActive ? "Exit inspect mode" : "Inspect an element"}</span>
              <span className="text-muted-foreground text-xs tracking-widest">
                {activeTab?.selectorActive ? "Esc" : INSPECT_SHORTCUT}
              </span>
            </div>
          }
        >
          <Button
            variant="ghost"
            size="icon-xs"
            className={TOOLBAR_BUTTON_CLASS}
            onClick={onToggleSelector}
            disabled={!activeTab?.currentUrl}
            aria-pressed={activeTab?.selectorActive}
            aria-label={activeTab?.selectorActive ? "Exit inspect mode" : "Inspect an element"}
          >
            <MousePointer2 className="h-3.5 w-3.5" />
          </Button>
        </IconTooltip>

        <IconTooltip label="Screenshot to chat">
          <Button
            variant="ghost"
            size="icon-xs"
            className={TOOLBAR_BUTTON_CLASS}
            onClick={onScreenshot}
            disabled={!activeTab?.currentUrl}
            aria-label="Screenshot to chat"
          >
            <Camera className="h-3.5 w-3.5" />
          </Button>
        </IconTooltip>

        {!isAgentTab && (
          <IconTooltip
            label={activeTab?.isMobileView ? "Switch to desktop view" : "Switch to mobile view"}
          >
            <Button
              variant="ghost"
              size="icon-xs"
              className={TOOLBAR_BUTTON_CLASS}
              onClick={onToggleMobileView}
              disabled={!activeTab?.currentUrl}
              aria-pressed={!!activeTab?.isMobileView}
              aria-label={
                activeTab?.isMobileView ? "Switch to desktop view" : "Switch to mobile view"
              }
            >
              {activeTab?.isMobileView ? (
                <Smartphone className="h-3.5 w-3.5" />
              ) : (
                <Monitor className="h-3.5 w-3.5" />
              )}
            </Button>
          </IconTooltip>
        )}

        <DropdownMenu>
          <IconTooltip label="Site data">
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className={TOOLBAR_BUTTON_CLASS}
                disabled={!activeTab?.currentUrl}
                aria-label="Site data"
              >
                <Cookie className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
          </IconTooltip>
          <DropdownMenuContent align="end" className="w-56">
            {cookieDropdownHostname && (
              <DropdownMenuLabel className="text-muted-foreground text-2xs truncate font-normal">
                {cookieDropdownHostname}
              </DropdownMenuLabel>
            )}
            {activeTab?.currentUrl && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="text-destructive text-xs" onClick={onClearCookies}>
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Clear Site Data</span>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {!isAgentTab && (
          <IconTooltip label={activeTab?.devtoolsOpen ? "Close DevTools" : "Open DevTools"}>
            <Button
              variant="ghost"
              size="icon-xs"
              className={TOOLBAR_BUTTON_CLASS}
              onClick={onToggleDevtools}
              disabled={!activeTab?.currentUrl}
              aria-pressed={activeTab?.devtoolsOpen}
              aria-label={activeTab?.devtoolsOpen ? "Close DevTools" : "Open DevTools"}
            >
              <Terminal className="h-3.5 w-3.5" />
            </Button>
          </IconTooltip>
        )}
      </div>
    </TooltipProvider>
  );
}
