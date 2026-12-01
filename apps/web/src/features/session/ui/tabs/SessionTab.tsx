import { useRef, type KeyboardEvent, type RefCallback, type SyntheticEvent } from "react";
import { Link, MessageSquare, Pencil, X } from "lucide-react";
import { getAgentLogo } from "@/assets/agents";
import { ContextMenu, ContextMenuItem } from "@/components/ui/context-menu";
import { TabPill } from "@/components/ui/tab-pill";
import { copyWorkspaceLink } from "@/features/workspace/lib/workspaceAddress";
import { isCloudDirectWebMode } from "@/shared/config/webDirectMode";
import { cn } from "@/shared/lib/utils";
import { CircularPixelGrid } from "../CircularPixelGrid";
import { useBots } from "@/features/bots/api";
import { BotTile } from "@/features/bots/BotTile";
import { chatTabLabel, getChatTabSessionId, type ChatTab } from "./types";

const AGENT_ICON_SIZE = "h-3.5 w-3.5";

function keepTouchForDrag(event: SyntheticEvent) {
  if ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
    event.preventDefault();
}

interface SessionTabProps {
  workspaceId: string;
  tab: ChatTab;
  isActive: boolean;
  isWorking: boolean;
  isUnread: boolean;
  canClose: boolean;
  onSelect: () => void;
  onRename?: () => void;
  onClose?: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  tabRef?: RefCallback<HTMLButtonElement>;
}

function renderStatusIcon(tab: ChatTab, isWorking: boolean, isUnread: boolean, botMark?: string) {
  if (isWorking) {
    return <CircularPixelGrid variant="generating" size={14} resolution={8} />;
  }

  if (isUnread) {
    return <span className="bg-accent-gold h-2 w-2 rounded-full" />;
  }

  if (botMark) return <BotTile mark={botMark} className={AGENT_ICON_SIZE} />;
  const LogoComponent = getAgentLogo(tab.agentHarness);
  if (!LogoComponent) return null;
  return <LogoComponent className={cn(AGENT_ICON_SIZE, "shrink-0")} />;
}

export function SessionTab({
  workspaceId,
  tab,
  isActive,
  isWorking,
  isUnread,
  canClose,
  onSelect,
  onRename,
  onClose,
  onKeyDown,
  tabRef,
}: SessionTabProps) {
  const openingDialogRef = useRef(false);
  const botMark = useBots().find((bot) => bot.slug === tab.botId)?.mark;
  const sessionId = getChatTabSessionId(tab);
  const label = chatTabLabel(tab);
  const canRename = !isCloudDirectWebMode() && !!onRename;
  const closeProps = canClose && onClose ? { onClose, closeAriaLabel: `Close ${label} tab` } : {};

  const pill = (
    <TabPill
      active={isActive}
      icon={renderStatusIcon(tab, isWorking, isUnread, botMark)}
      onSelect={onSelect}
      titleKey={tab.id}
      onTitleKeyDown={onKeyDown}
      titleTabIndex={isActive ? 0 : -1}
      titleRef={tabRef}
      className={cn(
        "max-w-[200px] min-w-[80px] text-sm",
        !isActive && isUnread && "text-text-secondary hover:text-text-secondary"
      )}
      {...closeProps}
    >
      {label}
    </TabPill>
  );
  if (!sessionId) return pill;
  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) openingDialogRef.current = false;
      }}
      onCloseAutoFocus={(event) => {
        if (openingDialogRef.current) {
          openingDialogRef.current = false;
          event.preventDefault();
        }
      }}
      trigger={
        <div onPointerDown={keepTouchForDrag} onContextMenu={keepTouchForDrag}>
          {pill}
        </div>
      }
    >
      {!isActive && (
        <ContextMenuItem onSelect={onSelect}>
          <MessageSquare />
          Open chat
        </ContextMenuItem>
      )}
      {canRename && (
        <ContextMenuItem
          onSelect={() => {
            openingDialogRef.current = true;
            onRename();
          }}
        >
          <Pencil />
          Rename
        </ContextMenuItem>
      )}
      <ContextMenuItem onSelect={() => copyWorkspaceLink({ workspaceId, sessionId })}>
        <Link />
        Copy link
      </ContextMenuItem>
      {canClose && onClose && (
        <ContextMenuItem onSelect={onClose}>
          <X />
          Close tab
        </ContextMenuItem>
      )}
    </ContextMenu>
  );
}
