import { useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { Loader2, RefreshCw } from "lucide-react";
import type { GatewayStatus } from "@shared/gateways";
import { api } from "@shared/api";
import { LOCAL_HARNESSES } from "@shared/harnesses";
import { readThinkingLevel } from "@shared/protocol";
import { defaultProviderAccount, providerNeedsAttention } from "@shared/types/provider-account";
import { call } from "@/platform/ws";
import { needsRemoteAuth } from "@/platform/ws/device-auth";
import { DEFAULT_THINKING_LEVEL } from "@/shared/agents";
import { useGateways } from "@/shared/hooks/useGateways";
import { useUIStore, type AISettingsScope } from "@/shared/stores/uiStore";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription } from "@/components/ui/field";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useProviderAccounts } from "../../api/provider-accounts.queries";
import { useAgentAuth } from "../../api/settings.queries";
import { readLocalAgent } from "../../lib/local-agent-login";
import { AgentSubscriptions } from "@/features/subscriptions/AgentSubscriptions";
import { useSubscriptions } from "@/features/subscriptions/api";
import { useNow } from "@/shared/hooks/useNow";
import { GatewaysSection } from "./GatewaysSection";
import { LocalAgentRow } from "./LocalAgentRow";
import { ProviderAccounts } from "./ProviderAccounts";
import { ScopeTabs } from "./ScopeTabs";
import type { SettingsSectionProps } from "./types";

export function AISection({
  settings,
  saveSetting,
  cloudOnly = false,
  loadingDefaults = false,
}: SettingsSectionProps & {
  cloudOnly?: boolean;
  loadingDefaults?: boolean;
}) {
  const local = !cloudOnly && !needsRemoteAuth();
  const storedScope = useUIStore((s) => s.aiSettingsScope);
  const setScope = useUIStore((s) => s.setAISettingsScope);
  const effectiveScope: AISettingsScope = cloudOnly ? "cloud" : storedScope;
  const [checking, setChecking] = useState(0);

  const recheck = async (connection: GatewayStatus) => {
    setChecking((n) => n + 1);
    try {
      await call(api.refreshGateway, { revision: connection.revision });
    } finally {
      setChecking((n) => n - 1);
    }
  };

  const agentAuthQuery = useAgentAuth(!cloudOnly);
  const gatewaysQuery = useGateways(!cloudOnly);
  const providerAccountsQuery = useProviderAccounts();
  const subscriptions = useSubscriptions(!cloudOnly);
  const now = useNow(60_000);

  const localEntries = LOCAL_HARNESSES.map((harness) => ({
    harness,
    state: readLocalAgent(agentAuthQuery, harness),
  }));
  const localReadyCount = localEntries.filter(({ state }) => state.status === "signed-in").length;
  const localIssueCount =
    localEntries.filter(
      ({ state }) => state.status === "failed" || state.status === "install-failed"
    ).length + (gatewaysQuery.data?.filter((g) => Boolean(g.problem)).length ?? 0);

  const cloudData = providerAccountsQuery.data;
  const cloudReadyCount = cloudData
    ? cloudData.providers.filter(
        (p) => defaultProviderAccount(cloudData, p.id)?.status === "connected"
      ).length
    : 0;
  const cloudIssueCount = cloudData
    ? cloudData.providers.filter((p) => providerNeedsAttention(cloudData, p.id)).length
    : 0;

  const refreshing =
    effectiveScope === "local"
      ? agentAuthQuery.isFetching || checking > 0
      : providerAccountsQuery.isFetching;
  const showRefresh = effectiveScope === "local" || Boolean(providerAccountsQuery.accountId);

  const handleRefresh = () => {
    if (effectiveScope === "cloud") {
      void providerAccountsQuery.refetch();
      return;
    }
    void agentAuthQuery.refetch();
    void call(api.refreshSubscriptions).catch(() => {});
    if (local) {
      void Promise.allSettled((gatewaysQuery.data ?? []).map(recheck));
    }
  };

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">AI Providers</h3>
          <p className="text-muted-foreground mt-1 text-sm">
            {cloudOnly
              ? "Connect the accounts you use for cloud agents."
              : "Subscriptions, gateways, and cloud accounts your agents run on."}
          </p>
        </div>
        {showRefresh && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={
              effectiveScope === "local"
                ? "Refresh local provider status"
                : "Refresh cloud provider accounts"
            }
            className="size-8 pointer-coarse:size-11"
            disabled={refreshing}
            onClick={handleRefresh}
          >
            {refreshing ? (
              <Loader2 aria-hidden className="size-4 animate-spin" />
            ) : (
              <RefreshCw aria-hidden className="size-4" />
            )}
          </Button>
        )}
      </header>

      {cloudOnly ? (
        <ProviderAccounts embedded />
      ) : (
        <>
          <Tabs.Root
            value={effectiveScope}
            onValueChange={(value) => setScope(value === "cloud" ? "cloud" : "local")}
            className="space-y-5"
          >
            <ScopeTabs
              scope={effectiveScope}
              localReadyCount={localReadyCount}
              localIssueCount={localIssueCount}
              cloudReadyCount={cloudReadyCount}
              cloudIssueCount={cloudIssueCount}
              cloudSignedIn={Boolean(providerAccountsQuery.accountId)}
            />

            <Tabs.Content value="local" className="space-y-6 outline-none">
              <section aria-label="Agents" className="space-y-2">
                <h4 className="text-muted-foreground text-xs font-medium">Subscriptions</h4>
                <div className="border-border-subtle bg-bg-surface divide-border-subtle divide-y overflow-hidden rounded-xl border">
                  {localEntries.map(({ harness, state }) => {
                    const own = subscriptions.filter((entry) => entry.harness === harness);
                    return (
                      <LocalAgentRow
                        key={harness}
                        harness={harness}
                        state={state}
                        accountBelow={own.length > 1}
                      >
                        <AgentSubscriptions
                          harness={harness}
                          subscriptions={own}
                          ready={state.status === "signed-in" || state.status === "signed-out"}
                          now={now}
                        />
                      </LocalAgentRow>
                    );
                  })}
                </div>
              </section>
              <GatewaysSection local={local} recheck={recheck} checking={checking > 0} />
            </Tabs.Content>

            <Tabs.Content value="cloud" className="space-y-5 outline-none">
              <ProviderAccounts embedded />
            </Tabs.Content>
          </Tabs.Root>

          <section aria-label="Defaults" className="space-y-2 pt-1">
            <h4 className="text-muted-foreground text-xs font-medium">Agent defaults</h4>
            <div className="border-border-subtle bg-bg-surface divide-border-subtle divide-y rounded-xl border px-4">
              <Field orientation="horizontal" className="items-center justify-between py-3">
                <Label htmlFor="thinking-level">Default thinking</Label>
                <Select
                  disabled={loadingDefaults}
                  value={
                    readThinkingLevel(settings.default_thinking_level) ?? DEFAULT_THINKING_LEVEL
                  }
                  onValueChange={(v) => saveSetting("default_thinking_level", v)}
                >
                  <SelectTrigger id="thinking-level" className="w-24">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {["low", "medium", "high"].map((v) => (
                      <SelectItem key={v} value={v}>
                        {v[0]?.toUpperCase() + v.slice(1)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field orientation="horizontal" className="items-center justify-between py-3">
                <Label htmlFor="continue-after-limit">Continue after a usage limit</Label>
                <Switch
                  disabled={loadingDefaults}
                  id="continue-after-limit"
                  checked={settings.continue_after_usage_limit === true}
                  onCheckedChange={(on) => saveSetting("continue_after_usage_limit", on)}
                />
              </Field>
              <Field orientation="horizontal" className="items-center justify-between py-3">
                <FieldContent>
                  <Label htmlFor="agent-messages">Agent messages</Label>
                  <FieldDescription id="agent-messages-description">
                    Agents send you updates while they work.
                  </FieldDescription>
                </FieldContent>
                <Switch
                  disabled={loadingDefaults}
                  id="agent-messages"
                  aria-describedby="agent-messages-description"
                  checked={settings.agent_messages !== false}
                  onCheckedChange={(on) => saveSetting("agent_messages", on)}
                />
              </Field>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
