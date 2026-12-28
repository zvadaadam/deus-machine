import { Smartphone } from "lucide-react";
import { openedDeviceLabel } from "@shared/types/device-hub";
import { OutputBlock } from "@/components/ui/output-block";
import { BaseToolRenderer } from "../components";
import { extractText, ICON_CLS } from "./shared";
import type { ToolRendererProps } from "../../chat-types";

/** `DeviceOpen`: the device the tool returned to the agent. */
export function DeviceOpenToolRenderer(props: ToolRendererProps) {
  const text = extractText(props.toolResult?.content);
  const opened = props.toolResult && !props.toolResult.is_error;
  const device = opened ? openedDeviceLabel(text ?? "") : props.toolUse.input.model;
  return (
    <BaseToolRenderer
      toolName="Open device"
      icon={<Smartphone className={ICON_CLS} />}
      {...props}
      renderSummary={() =>
        typeof device === "string" ? (
          <span className="text-muted-foreground truncate">{device}</span>
        ) : null
      }
      renderContent={() => (text ? <OutputBlock>{text}</OutputBlock> : null)}
    />
  );
}
