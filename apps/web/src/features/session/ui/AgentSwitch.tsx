import { ArrowRight } from "lucide-react";
import { getAgentLabel, type AgentHarness } from "@/shared/agents";
import { PickerMark } from "./model-picker/PickerTabs";

export function AgentSwitch({
  from,
  to,
  divider,
}: {
  from: AgentHarness;
  to: AgentHarness;
  divider?: boolean;
}) {
  const marks = (
    <span className="inline-flex items-center gap-1.5 [&>svg]:size-3.5">
      <PickerMark value={from} />
      {divider && getAgentLabel(from)}
      <ArrowRight className="text-text-muted size-3!" aria-hidden />
      <PickerMark value={to} />
      {divider && getAgentLabel(to)}
    </span>
  );
  if (!divider) return marks;
  return (
    <div
      className="text-text-muted mb-5 flex items-center gap-3 text-xs"
      role="separator"
      aria-label={`Switched from ${getAgentLabel(from)} to ${getAgentLabel(to)}`}
    >
      <span className="bg-border-subtle h-px flex-1" />
      {marks}
      <span className="bg-border-subtle h-px flex-1" />
    </div>
  );
}
