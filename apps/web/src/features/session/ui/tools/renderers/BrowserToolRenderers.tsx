/**
 * Browser MCP Tool Renderer
 *
 * Specialized renderer for `BrowserShow`, the thin MCP handoff tool that
 * opens a URL in Deus's in-app Browser tab (auto-opening loopback origins
 * and offering an explicit Open action for any HTTP(S) page).
 */

import { ArrowUpRight, Globe } from "lucide-react";
import { BaseToolRenderer } from "../components";
import { OutputBlock } from "@/components/ui/output-block";
import { useSession } from "@/features/session/context";
import {
  formatBrowserDomain,
  isHttpUrl,
  isLoopbackHttpUrl,
  readBrowserShow,
} from "@/features/session/lib/browserShow";
import { openAddressFromChat } from "@/features/session/lib/openFromChat";
import { extractText, ICON_CLS } from "./shared";
import type { ToolRendererProps } from "../../chat-types";

/** Trailing Open action that hands the URL to rule 2 (Browser tab, cloud preview, or external). */
function BrowserOpenButton({ url }: { url: string | undefined }) {
  const { sessionId, workspaceId, workspacePath, cloud } = useSession();
  if (!workspaceId || !isHttpUrl(url)) return null;

  return (
    <button
      type="button"
      onClick={() =>
        void openAddressFromChat(
          workspaceId,
          url,
          { cloud, folder: workspacePath },
          { agentOf: sessionId }
        )
      }
      className="control-interaction text-muted-foreground hover:text-foreground hover:bg-control-hover active:bg-control-pressed inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium"
      aria-label={`Open ${formatBrowserDomain(url)}`}
    >
      <span>Open</span>
      <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
    </button>
  );
}

export function BrowserShowToolRenderer(props: ToolRendererProps) {
  const text = extractText(props.toolResult?.content);
  const page = props.toolResult && !props.toolResult.is_error ? readBrowserShow(text) : undefined;
  const label = page && (page.title || formatBrowserDomain(page.url));

  return (
    <BaseToolRenderer
      toolName={
        !page ? "BrowserShow" : isLoopbackHttpUrl(page.url) ? "Shown in Browser" : "Browser link"
      }
      icon={<Globe className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        label ? <span className="text-muted-foreground truncate font-mono">{label}</span> : null
      }
      renderTrailing={() => <BrowserOpenButton url={page?.url} />}
      renderContent={() => (text ? <OutputBlock>{page?.url ?? text}</OutputBlock> : null)}
    />
  );
}
