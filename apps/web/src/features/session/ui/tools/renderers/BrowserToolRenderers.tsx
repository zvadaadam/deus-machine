/**
 * Browser MCP Tool Renderers
 *
 * Specialized renderers for the 18 Deus browser automation tools.
 * Groups related tools that share similar output patterns (handoff,
 * snapshot-based, action confirmations, data inspection, emulation).
 *
 * Tool categories:
 * - Handoff: BrowserShow
 * - Navigation: BrowserNavigate, BrowserNavigateBack
 * - Interaction: BrowserClick, BrowserType, BrowserHover, BrowserSelectOption, BrowserPressKey, BrowserBatchActions, BrowserScroll
 * - Inspection: BrowserSnapshot, BrowserScreenshot, BrowserEvaluate
 * - Monitoring: BrowserConsoleMessages, BrowserNetworkRequests
 * - Flow: BrowserWaitFor
 * - Emulation: BrowserSetViewport, BrowserSetDevice, BrowserSetMedia
 */

import { screenshotWords } from "@/features/session/lib/screenshotWords";
import {
  MousePointerClick,
  Keyboard,
  Compass,
  Clock,
  Code2,
  Hand,
  ListChecks,
  ArrowLeft,
  MessageSquare,
  Camera,
  Network,
  Eye,
  ArrowDownUp,
  ArrowUpRight,
  Globe,
  Layers,
  Monitor,
  Smartphone,
  SunMoon,
} from "lucide-react";
import { BaseToolRenderer } from "../components";
import { cn } from "@/shared/lib/utils";
import { OutputBlock } from "@/components/ui/output-block";
import { useSession } from "@/features/session/context";
import {
  formatBrowserDomain,
  isHttpUrl,
  parseBrowserPageText,
} from "@/features/session/lib/browserShow";
import { openAddressFromChat } from "@/features/session/lib/openFromChat";
import { extractImage, extractText, ICON_CLS, renderTextResult, renderToolImage } from "./shared";
import type { ToolRendererProps } from "../../chat-types";

/** Trailing Open action that hands the URL to rule 2 (Browser tab, cloud preview, or external). */
function BrowserOpenButton({ url }: { url: string | undefined }) {
  const { workspaceId, workspacePath, cloud } = useSession();
  if (!workspaceId || !isHttpUrl(url)) return null;

  return (
    <button
      type="button"
      onClick={() => void openAddressFromChat(workspaceId, url, { cloud, folder: workspacePath })}
      className="control-interaction text-muted-foreground hover:text-foreground hover:bg-control-hover active:bg-control-pressed inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium"
      aria-label={`Open ${formatBrowserDomain(url)}`}
    >
      <span>Open</span>
      <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
    </button>
  );
}

// ---------------------------------------------------------------------------
// BrowserShow
// ---------------------------------------------------------------------------

export function BrowserShowToolRenderer(props: ToolRendererProps) {
  const inputUrl =
    typeof props.toolUse.input?.url === "string" ? props.toolUse.input.url : undefined;
  const inputTitle =
    typeof props.toolUse.input?.title === "string" ? props.toolUse.input.title : undefined;
  const text = extractText(props.toolResult?.content);
  const meta = parseBrowserPageText(text);
  const resolvedUrl = meta.url ?? (isHttpUrl(inputUrl) ? inputUrl : undefined);
  const label =
    meta.title || inputTitle || (resolvedUrl ? formatBrowserDomain(resolvedUrl) : inputUrl);

  return (
    <BaseToolRenderer
      toolName="Shown in Browser"
      icon={<Globe className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        label ? <span className="text-muted-foreground truncate font-mono">{label}</span> : null
      }
      renderTrailing={() => <BrowserOpenButton url={resolvedUrl} />}
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserSnapshot
// ---------------------------------------------------------------------------

export function BrowserSnapshotToolRenderer(props: ToolRendererProps) {
  const text = extractText(props.toolResult?.content);
  const { url } = parseBrowserPageText(text);

  return (
    <BaseToolRenderer
      toolName="Browser Snapshot"
      icon={<Eye className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        url ? (
          <span className="text-muted-foreground truncate font-mono">
            {formatBrowserDomain(url)}
          </span>
        ) : null
      }
      renderTrailing={() => <BrowserOpenButton url={url} />}
      renderContent={() => renderTextResult(props, "No snapshot captured")}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserNavigate
// ---------------------------------------------------------------------------

export function BrowserNavigateToolRenderer(props: ToolRendererProps) {
  const inputUrl =
    typeof props.toolUse.input?.url === "string" ? props.toolUse.input.url : undefined;
  const text = extractText(props.toolResult?.content);
  const { url: resultUrl } = parseBrowserPageText(text);
  const resolvedUrl = resultUrl ?? (isHttpUrl(inputUrl) ? inputUrl : undefined);
  const displayUrl = resolvedUrl ?? inputUrl;

  return (
    <BaseToolRenderer
      toolName="Browser Navigate"
      icon={<Compass className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        displayUrl ? (
          <span className="text-muted-foreground truncate font-mono">
            {formatBrowserDomain(displayUrl)}
          </span>
        ) : null
      }
      renderTrailing={() => <BrowserOpenButton url={resolvedUrl} />}
      renderContent={() =>
        text ? (
          <OutputBlock>{text}</OutputBlock>
        ) : (
          <div className="text-muted-foreground px-2 pb-2 text-xs italic">Navigating...</div>
        )
      }
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserNavigateBack
// ---------------------------------------------------------------------------

export function BrowserNavigateBackToolRenderer(props: ToolRendererProps) {
  const text = extractText(props.toolResult?.content);
  const { url } = parseBrowserPageText(text);

  return (
    <BaseToolRenderer
      toolName="Browser Back"
      icon={<ArrowLeft className={ICON_CLS} />}
      {...props}
      renderSummary={() => (
        <span className="text-muted-foreground truncate font-mono">
          {url ? formatBrowserDomain(url) : "Go back"}
        </span>
      )}
      renderTrailing={() => <BrowserOpenButton url={url} />}
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserClick
// ---------------------------------------------------------------------------

export function BrowserClickToolRenderer(props: ToolRendererProps) {
  const { ref, x, y, doubleClick } = props.toolUse.input ?? {};
  const text = extractText(props.toolResult?.content);
  const target = ref ? String(ref) : x !== undefined && y !== undefined ? `(${x}, ${y})` : null;

  return (
    <BaseToolRenderer
      toolName={doubleClick ? "Browser Double Click" : "Browser Click"}
      icon={<MousePointerClick className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        target ? <span className="text-muted-foreground truncate font-mono">{target}</span> : null
      }
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserType
// ---------------------------------------------------------------------------

export function BrowserTypeToolRenderer(props: ToolRendererProps) {
  const { ref, text: typedText, submit } = props.toolUse.input ?? {};
  const output = extractText(props.toolResult?.content);
  const preview =
    typeof typedText === "string" && typedText
      ? typedText.length > 30
        ? `"${typedText.slice(0, 30)}..."`
        : `"${typedText}"`
      : "";

  return (
    <BaseToolRenderer
      toolName="Browser Type"
      icon={<Keyboard className={ICON_CLS} />}
      {...props}
      renderSummary={() => (
        <>
          {ref && <span className="text-muted-foreground truncate font-mono">{String(ref)}</span>}
          {preview && (
            <span className="text-muted-foreground truncate">
              {submit ? `${preview} ⏎` : preview}
            </span>
          )}
        </>
      )}
      renderContent={() => (output ? <OutputBlock>{output}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserPressKey
// ---------------------------------------------------------------------------

export function BrowserPressKeyToolRenderer(props: ToolRendererProps) {
  const { key, ctrl, shift, alt, meta } = props.toolUse.input ?? {};
  const modifiers = [meta && "⌘", ctrl && "Ctrl", alt && "Alt", shift && "⇧"]
    .filter(Boolean)
    .join("+");
  const combo = modifiers ? `${modifiers}+${key}` : key;

  return (
    <BaseToolRenderer
      toolName="Browser Press Key"
      icon={<Keyboard className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        combo ? (
          <span className="bg-muted/60 text-muted-foreground rounded-md px-1.5 py-0.5 font-mono">
            {String(combo)}
          </span>
        ) : null
      }
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserHover
// ---------------------------------------------------------------------------

export function BrowserHoverToolRenderer(props: ToolRendererProps) {
  const { element, ref } = props.toolUse.input ?? {};
  const text = extractText(props.toolResult?.content);

  return (
    <BaseToolRenderer
      toolName="Browser Hover"
      icon={<Hand className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        element ? (
          <span className="text-muted-foreground truncate">{String(element)}</span>
        ) : ref ? (
          <span className="text-muted-foreground truncate font-mono">{String(ref)}</span>
        ) : null
      }
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserSelectOption
// ---------------------------------------------------------------------------

export function BrowserSelectOptionToolRenderer(props: ToolRendererProps) {
  const { element, values } = props.toolUse.input ?? {};
  const text = extractText(props.toolResult?.content);
  const valuesPreview = Array.isArray(values) ? values.join(", ") : "";

  return (
    <BaseToolRenderer
      toolName="Browser Select"
      icon={<ListChecks className={ICON_CLS} />}
      {...props}
      renderSummary={() => (
        <>
          {element && <span className="text-muted-foreground truncate">{String(element)}</span>}
          {valuesPreview && (
            <span className="text-muted-foreground truncate font-mono">→ {valuesPreview}</span>
          )}
        </>
      )}
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserWaitFor
// ---------------------------------------------------------------------------

export function BrowserWaitForToolRenderer(props: ToolRendererProps) {
  const {
    text: waitText,
    textGone,
    time,
    networkIdle,
    elementVisible,
    elementGone,
  } = props.toolUse.input ?? {};
  const output = extractText(props.toolResult?.content);
  const condition = waitText
    ? `text: "${waitText}"`
    : textGone
      ? `gone: "${textGone}"`
      : time !== undefined
        ? `${time}s`
        : networkIdle
          ? "network idle"
          : elementVisible
            ? `visible: ${elementVisible}`
            : elementGone
              ? `gone: ${elementGone}`
              : "...";

  return (
    <BaseToolRenderer
      toolName="Browser Wait"
      icon={<Clock className={ICON_CLS} />}
      {...props}
      renderSummary={() => <span className="text-muted-foreground truncate">{condition}</span>}
      renderContent={() => (output ? <OutputBlock>{output}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserBatchActions
// ---------------------------------------------------------------------------

export function BrowserBatchActionsToolRenderer(props: ToolRendererProps) {
  const actions = Array.isArray(props.toolUse.input?.actions) ? props.toolUse.input.actions : [];
  const text = extractText(props.toolResult?.content);
  const { url } = parseBrowserPageText(text);

  return (
    <BaseToolRenderer
      toolName="Browser Batch"
      icon={<Layers className={ICON_CLS} />}
      {...props}
      renderSummary={() => (
        <span className="text-muted-foreground truncate">
          {actions.length === 1 ? "1 action" : `${actions.length} actions`}
        </span>
      )}
      renderTrailing={() => <BrowserOpenButton url={url} />}
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserEvaluate
// ---------------------------------------------------------------------------

export function BrowserEvaluateToolRenderer(props: ToolRendererProps) {
  const { code } = props.toolUse.input ?? {};
  const output = extractText(props.toolResult?.content);
  const codePreview =
    typeof code === "string" ? (code.length > 40 ? code.slice(0, 40) + "..." : code) : "";

  return (
    <BaseToolRenderer
      toolName="Browser Evaluate"
      icon={<Code2 className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        codePreview ? (
          <span className="text-muted-foreground truncate font-mono">{codePreview}</span>
        ) : null
      }
      renderContent={() => (
        <div className="space-y-2">
          {typeof code === "string" && code && (
            <pre
              className={cn(
                "overflow-x-auto rounded-lg p-3 font-mono text-xs whitespace-pre-wrap",
                "chat-scroll-contain max-h-[200px] overflow-y-auto border",
                "bg-muted/50 text-foreground border-border/60"
              )}
            >
              <code>{code}</code>
            </pre>
          )}
          {output && <OutputBlock>{output}</OutputBlock>}
        </div>
      )}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserConsoleMessages
// ---------------------------------------------------------------------------

export function BrowserConsoleMessagesToolRenderer(props: ToolRendererProps) {
  const text = extractText(props.toolResult?.content);
  const countMatch = text.match(/\((\d+)\)/);
  const count = countMatch?.[1];

  return (
    <BaseToolRenderer
      toolName="Browser Console"
      icon={<MessageSquare className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        count ? <span className="text-muted-foreground">{count} messages</span> : null
      }
      renderContent={() => renderTextResult(props, "No console messages")}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserScreenshot
// ---------------------------------------------------------------------------

export function BrowserScreenshotToolRenderer(props: ToolRendererProps) {
  const image = extractImage(props.toolResult?.content);
  const rawText = extractText(props.toolResult?.content);
  const text = extractText(screenshotWords(props.toolResult?.content, !!image));
  const { url } = parseBrowserPageText(rawText);

  return (
    <BaseToolRenderer
      toolName="Browser Screenshot"
      icon={<Camera className={ICON_CLS} />}
      {...props}
      defaultExpanded={!!image}
      renderSummary={() =>
        text ? <span className="text-muted-foreground truncate">{text.slice(0, 60)}</span> : null
      }
      renderTrailing={() => <BrowserOpenButton url={url} />}
      renderContent={() => (
        <div className="space-y-2">
          {image && renderToolImage(image, "Browser screenshot")}
          {text && !image && (
            <div className="text-muted-foreground px-2 pb-2 text-xs italic">{text}</div>
          )}
        </div>
      )}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserNetworkRequests
// ---------------------------------------------------------------------------

export function BrowserNetworkRequestsToolRenderer(props: ToolRendererProps) {
  const text = extractText(props.toolResult?.content);
  const countMatch = text.match(/\((\d+)\)/);
  const count = countMatch?.[1];

  return (
    <BaseToolRenderer
      toolName="Browser Network"
      icon={<Network className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        count ? <span className="text-muted-foreground">{count} requests</span> : null
      }
      renderContent={() => renderTextResult(props, "No network requests")}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserScroll
// ---------------------------------------------------------------------------

export function BrowserScrollToolRenderer(props: ToolRendererProps) {
  const { direction, amount, ref } = props.toolUse.input ?? {};
  const text = extractText(props.toolResult?.content);
  const summary = ref ? `→ ${ref}` : `${direction ?? "down"} ${amount ?? 600}px`;

  return (
    <BaseToolRenderer
      toolName="Browser Scroll"
      icon={<ArrowDownUp className={ICON_CLS} />}
      {...props}
      renderSummary={() => <span className="text-muted-foreground truncate">{summary}</span>}
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

// ---------------------------------------------------------------------------
// BrowserSetViewport / BrowserSetDevice / BrowserSetMedia
// ---------------------------------------------------------------------------

export function BrowserSetViewportToolRenderer(props: ToolRendererProps) {
  const { width, height, deviceScaleFactor } = props.toolUse.input ?? {};
  const text = extractText(props.toolResult?.content);
  const summary =
    width && height
      ? `${width}×${height}${deviceScaleFactor && deviceScaleFactor !== 1 ? ` @${deviceScaleFactor}x` : ""}`
      : null;

  return (
    <BaseToolRenderer
      toolName="Browser Viewport"
      icon={<Monitor className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        summary ? <span className="text-muted-foreground font-mono">{summary}</span> : null
      }
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

export function BrowserSetDeviceToolRenderer(props: ToolRendererProps) {
  const device =
    typeof props.toolUse.input?.device === "string" ? props.toolUse.input.device : null;
  const text = extractText(props.toolResult?.content);

  return (
    <BaseToolRenderer
      toolName="Browser Device"
      icon={<Smartphone className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        device ? <span className="text-muted-foreground truncate">{device}</span> : null
      }
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}

export function BrowserSetMediaToolRenderer(props: ToolRendererProps) {
  const { colorScheme, reducedMotion } = props.toolUse.input ?? {};
  const parts = [
    colorScheme ? String(colorScheme) : null,
    reducedMotion === true ? "reduced-motion" : null,
  ].filter(Boolean);
  const text = extractText(props.toolResult?.content);

  return (
    <BaseToolRenderer
      toolName="Browser Media"
      icon={<SunMoon className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        parts.length > 0 ? (
          <span className="text-muted-foreground truncate">{parts.join(", ")}</span>
        ) : null
      }
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}
