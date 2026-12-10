import { useEffect } from "react";
import { match } from "ts-pattern";
import { toast } from "sonner";
import { Loader2, PanelLeft } from "lucide-react";
import { getErrorMessage } from "@shared/lib/errors";
import { SidebarInset, useSidebar } from "@/components/ui/sidebar";
import { ScrollArea } from "@/components/ui/scroll-area";
import { isTextFieldFocused } from "@/shared/lib/keyboard";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { useTheme } from "@/shared/theme/ThemeProvider";
import { useUIStore } from "@/shared/stores/uiStore";
import { useEditableSettings, useUpdateSettings } from "../api/settings.queries";
import type { Settings } from "../types";
import { resolveSettingsSection } from "../settings-navigation";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import {
  AccountSection,
  GeneralSection,
  GitHubSection,
  BrowserSection,
  DevicesSection,
  ArtifactsSettingsSection,
  AISection,
  CloudSection,
  EnvironmentSection,
  SlackSection,
  ExperimentalSection,
  AccessSection,
} from "./sections";

export function SettingsPage() {
  const storedSection = useUIStore((s) => s.activeSettingsSection);
  const cloudOnly = isCloudDirectWebMode();
  const section = resolveSettingsSection(storedSection);
  const activeSection = section.id;
  const closeSettings = useUIStore((s) => s.closeSettings);
  const { theme, setTheme } = useTheme();
  const { toggleSidebar } = useSidebar();
  const isMobile = useIsMobile();

  const { settings, isLoading } = useEditableSettings();
  const updateSettingsMutation = useUpdateSettings();

  const loading =
    activeSection === "ai" ||
    activeSection === "environment" ||
    activeSection === "slack" ||
    activeSection === "artifacts"
      ? false // These sections manage their own loading state.
      : isLoading;
  const saving = updateSettingsMutation.isPending;

  // ESC closes settings
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      // A dialog, select or menu already took this Escape: Radix prevents the
      // default when it dismisses a layer, and that must not close Settings too.
      if (e.defaultPrevented) return;
      if (isTextFieldFocused()) return;
      closeSettings();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeSettings]);

  async function saveSetting(key: keyof Settings, value: unknown): Promise<boolean> {
    try {
      await updateSettingsMutation.mutateAsync({ key, value });
      return true;
    } catch (error) {
      console.error("Failed to save setting:", error);
      toast.error(`Failed to save setting: ${getErrorMessage(error)}`);
      return false;
    }
  }

  function renderContent() {
    if (loading) {
      return (
        <div className="flex h-80 items-center justify-center">
          <Loader2 className="text-muted-foreground size-5 animate-spin" />
        </div>
      );
    }

    const sectionProps = { settings, saveSetting };

    return match(activeSection)
      .with("account", () => <AccountSection />)
      .with("general", () => <GeneralSection {...sectionProps} theme={theme} setTheme={setTheme} />)
      .with("github", () => <GitHubSection />)
      .with("browser", () => <BrowserSection />)
      .with("devices", () => <DevicesSection />)
      .with("artifacts", () => <ArtifactsSettingsSection />)
      .with("ai", () => (
        <AISection {...sectionProps} cloudOnly={cloudOnly} loadingDefaults={isLoading} />
      ))
      .with("cloud", () => <CloudSection />)
      .with("environment", () => <EnvironmentSection />)
      .with("slack", () => <SlackSection />)
      .with("experimental", () => <ExperimentalSection {...sectionProps} />)
      .with("access", () => <AccessSection {...sectionProps} />)
      .exhaustive();
  }

  return (
    <SidebarInset className="min-w-0">
      <div className="bg-bg-surface border-border-subtle flex h-full min-w-0 flex-1 flex-col overflow-hidden rounded-xl border">
        <div className="border-border-subtle flex h-11 flex-shrink-0 items-center gap-2 border-b px-4">
          {isMobile && (
            <button
              type="button"
              aria-label="Open settings menu"
              onClick={toggleSidebar}
              className="control-interaction text-text-muted hover:text-text-secondary hover:bg-control-hover active:bg-control-pressed -ml-1 flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg"
            >
              <PanelLeft className="h-4 w-4" />
            </button>
          )}
          <span className="text-text-secondary text-sm font-medium">
            <span className="text-text-muted">Settings / </span>
            {section.label}
          </span>
        </div>
        {/* min-h-0: without it the flex item refuses to shrink below its
            content, the viewport never overflows, and the page can't scroll. */}
        <ScrollArea className="min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]>div]:w-full [&>[data-slot=scroll-area-viewport]>div]:table-fixed">
          <div className="mx-auto max-w-4xl px-4 py-6 sm:px-8">
            {/* Saving indicator */}
            {saving && (
              <div className="text-muted-foreground mb-4 flex items-center gap-2 text-sm">
                <Loader2 className="size-3.5 animate-spin" />
                <span>Saving...</span>
              </div>
            )}

            {renderContent()}
          </div>
        </ScrollArea>
      </div>
    </SidebarInset>
  );
}
