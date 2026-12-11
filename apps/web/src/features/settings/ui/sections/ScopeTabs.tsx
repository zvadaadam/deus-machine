import { Cloud, Laptop } from "lucide-react";
import type { AISettingsScope } from "@/shared/stores/uiStore";
import { MetaPill } from "./ProviderRow";
import { SegmentedControl } from "./SegmentedControl";

function countLabel(count: number) {
  return `${count} ${count === 1 ? "issue" : "issues"}`;
}

export function ScopeTabs({
  scope,
  localReadyCount,
  localIssueCount,
  cloudReadyCount,
  cloudIssueCount,
  cloudSignedIn,
}: {
  scope: AISettingsScope;
  localReadyCount: number;
  localIssueCount: number;
  cloudReadyCount: number;
  cloudIssueCount: number;
  cloudSignedIn: boolean;
}) {
  const localBadge =
    localIssueCount > 0 ? (
      <MetaPill tone="error" dot pill>
        {countLabel(localIssueCount)}
      </MetaPill>
    ) : localReadyCount > 0 ? (
      <MetaPill tone="ready" dot pill>
        {localReadyCount}
      </MetaPill>
    ) : null;

  const cloudBadge =
    cloudIssueCount > 0 ? (
      <MetaPill tone="error" dot pill>
        {countLabel(cloudIssueCount)}
      </MetaPill>
    ) : cloudReadyCount > 0 ? (
      <MetaPill tone="ready" dot pill>
        {cloudReadyCount}
      </MetaPill>
    ) : !cloudSignedIn ? (
      <MetaPill tone="neutral" pill>
        Sign in
      </MetaPill>
    ) : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <SegmentedControl
        mode="tabs"
        label="Provider environment"
        value={scope}
        options={[
          {
            value: "local",
            label: (
              <>
                <Laptop aria-hidden className="size-3.5" />
                <span>This computer</span>
                {localBadge}
              </>
            ),
          },
          {
            value: "cloud",
            label: (
              <>
                <Cloud aria-hidden className="size-3.5" />
                <span>Deus Cloud</span>
                {cloudBadge}
              </>
            ),
          },
        ]}
      />
      <span className="text-text-muted text-xs">
        {scope === "local"
          ? "Synced with local CLI logins"
          : "Private to your Deus login · separate from local CLI"}
      </span>
    </div>
  );
}
