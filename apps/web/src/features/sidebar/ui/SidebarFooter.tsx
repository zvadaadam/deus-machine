import { SidebarFooter as SidebarFooterUI } from "@/components/ui/sidebar";
import { AIStatusIndicator } from "@/features/ai-status/ui/AIStatusIndicator";
import { ConnectionOrb } from "@/features/connection";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";

/** The connection and AI provider status. The latter renders nothing when all providers are healthy. */
export function SidebarFooter() {
  return (
    <SidebarFooterUI className="flex-row items-center justify-end px-3.5 py-3.5">
      {!isCloudDirectWebMode() && <ConnectionOrb />}
      <AIStatusIndicator />
    </SidebarFooterUI>
  );
}
