// The sidebar's Bots list, above the projects: a row per bot that opens its home, the bot's own
// folder where the person talks to it. Nothing while there are no bots (so nothing while off).
import { AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { Collapse } from "@/components/ui/collapse";
import { Glide } from "@/components/ui/glide";
import { useSidebar } from "@/components/ui/sidebar";
import { SidebarRow, SidebarRowMain } from "@/features/sidebar/ui/SidebarRow";
import { useWorkspacesByRepo } from "@/features/workspace/api/workspace.queries";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";
import { useWorkspaceStore } from "@/features/workspace/store";
import { call } from "@/platform/ws";
import { useBots } from "./api";
import { BotTile } from "./BotTile";

// Not built: a screen that makes, edits or removes a bot or its home.
export function BotsSection() {
  const bots = useBots();
  const { data: groups } = useWorkspacesByRepo();
  const selected = useWorkspaceStore((state) => state.selectedWorkspaceId);
  const { isMobile, setOpenMobile } = useSidebar();
  const homes = groups?.find((group) => group.bots)?.workspaces ?? [];

  async function open(slug: string) {
    try {
      const { workspaceId } = await call(api.openBotHome, { slug });
      showWorkspace(workspaceId);
      if (isMobile) setOpenMobile(false);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  }

  return (
    <AnimatePresence initial={false}>
      {bots.length > 0 && (
        <Collapse key="bots" className="shrink-0">
          <section aria-label="Bots" className="shrink-0 px-1.5 py-2">
            <h2 className="text-text-muted px-3 pb-1 text-xs font-medium">Bots</h2>
            <div className="relative isolate">
              <Glide
                rows="[data-sidebar-row]"
                selected="[data-active]"
                className="bg-foreground/[0.04] rounded-lg"
              />
              {bots.map((bot) => {
                const isActive = homes.some(
                  (home) => home.slug === bot.slug && home.id === selected
                );
                return (
                  <SidebarRow key={bot.slug} isActive={isActive} variant="action" asChild>
                    <button
                      type="button"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => void open(bot.slug)}
                    >
                      <SidebarRowMain>
                        <BotTile mark={bot.mark} className="size-4" />
                        <span className="shrink-0 text-sm">{bot.name}</span>
                        <span className="text-text-muted min-w-0 truncate text-xs">{bot.role}</span>
                      </SidebarRowMain>
                    </button>
                  </SidebarRow>
                );
              })}
            </div>
          </section>
        </Collapse>
      )}
    </AnimatePresence>
  );
}
