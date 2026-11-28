import { createElement, useEffect, useRef, useState, type ReactElement } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Cloud, Cpu, Loader2, Plus } from "lucide-react";
import { match } from "ts-pattern";
import { toast } from "sonner";
import { getAgentLogo } from "@/assets/agents";
import { Button } from "@/components/ui/button";
import { uiActions } from "@/shared/stores/uiStore";
import { CLOUD_SETTINGS_QUERY_KEY } from "@/shared/hooks/useCloudSettings";
import type { AgentHarness } from "@shared/enums";
import { CLOUD_HARNESSES, HARNESSES } from "@shared/harnesses";
import {
  defaultProviderAccount,
  providerNeedsAttention,
  type ProviderAccounts as ProviderAccountsData,
  type ProviderDefinition,
  type ProviderId,
} from "@shared/types/provider-account";
import {
  PROVIDER_ACCOUNTS_QUERY_KEY,
  useProviderAccounts,
} from "../../api/provider-accounts.queries";
import {
  disconnectProviderAccount,
  updateProviderAccount,
} from "../../api/provider-accounts.service";
import { ProviderAccountDialog, type ProviderAccountModalMode } from "./ProviderAccountDialog";
import { ProviderAccountRow } from "./ProviderAccountRow";

const HARNESS_BY_CLOUD_PROVIDER: Partial<Record<ProviderId, AgentHarness>> = Object.fromEntries(
  CLOUD_HARNESSES.map((harness) => [HARNESSES[harness].cloudProvider!, harness])
);

/** The cloud advertises the providers and connection methods it can actually run. */
export function ProviderAccounts({
  embedded = false,
}: {
  /** Omit the standalone "Deus Cloud" heading when rendered inside the Deus Cloud tab. */
  embedded?: boolean;
}): ReactElement {
  return (
    <section aria-label="Cloud provider accounts" className="space-y-3">
      {!embedded && (
        <div>
          <h4 className="text-text-primary text-sm font-medium">Deus Cloud</h4>
          <p className="text-text-muted mt-1 text-sm">
            Choose the account each cloud agent uses. Saved accounts stay private to your Deus login
            and do not change your local CLI login.
          </p>
        </div>
      )}
      <ProviderAccountsContent />
    </section>
  );
}

function ProviderAccountsContent(): ReactElement | null {
  const query = useProviderAccounts();
  const { accountId, data } = query;
  if (!accountId) {
    return (
      <div className="border-border-subtle bg-bg-surface flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-8 text-center">
        <span className="border-border-subtle bg-bg-muted text-text-secondary mb-3 grid size-9 place-items-center rounded-lg border">
          <Cloud className="size-4" />
        </span>
        <p className="text-text-primary text-sm font-medium">Sign in to Deus Cloud</p>
        <p className="text-text-muted mt-1 max-w-sm text-xs">
          Save private subscriptions or API keys for cloud sandboxes. Your cloud accounts stay
          separate from this computer&apos;s CLI logins.
        </p>
        <Button
          size="sm"
          className="mt-4"
          onClick={() => uiActions.setActiveSettingsSection("account")}
        >
          Sign in to Deus Cloud
        </Button>
      </div>
    );
  }
  if (query.isLoading) {
    return (
      <p role="status" className="text-text-muted flex items-center gap-2 py-4 text-sm">
        <Loader2 className="size-3.5 animate-spin" /> Loading provider accounts…
      </p>
    );
  }
  if (query.error && !data) {
    return (
      <div
        role="alert"
        className="border-destructive/30 bg-destructive-tint space-y-2 rounded-xl border p-4"
      >
        <p className="text-accent-red-muted text-sm">{query.error.message}</p>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  if (!data) return null;
  return (
    <div className="space-y-3">
      {query.error && (
        <p role="alert" className="text-accent-red-muted text-sm">
          Couldn&apos;t refresh saved accounts. {query.error.message}
        </p>
      )}
      {data.providers.map((provider) => (
        <ProviderAccountPanel
          key={`${accountId}:${provider.id}`}
          ownerAccountId={accountId}
          provider={provider}
          data={data}
        />
      ))}
      <p className="text-text-muted text-xs">
        Defaults apply to new cloud turns. Running and queued turns keep the account they started
        with.
      </p>
    </div>
  );
}

function ProviderAccountPanel({
  provider,
  data,
  ownerAccountId,
}: {
  provider: ProviderDefinition;
  data: ProviderAccountsData;
  ownerAccountId: string;
}): ReactElement {
  const queryClient = useQueryClient();
  const [modal, setModal] = useState<ProviderAccountModalMode | null>(null);
  const mounted = useRef(true);
  const returnFocusTargets = useRef<Array<HTMLButtonElement | null>>([]);
  const harness = HARNESS_BY_CLOUD_PROVIDER[provider.id];

  const openModal = (
    next: ProviderAccountModalMode,
    ...targets: Array<HTMLButtonElement | null>
  ) => {
    returnFocusTargets.current = targets;
    setModal(next);
  };

  const restoreFocus = () => {
    const target = returnFocusTargets.current.find((element) => element?.isConnected);
    target?.focus();
  };

  const selected = defaultProviderAccount(data, provider.id);
  const accounts = data.accounts.filter((account) => account.provider === provider.id);
  const tokenSetup = provider.subscriptionTokenSetup;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = async () => {
    await queryClient.invalidateQueries({
      queryKey: [...PROVIDER_ACCOUNTS_QUERY_KEY, ownerAccountId],
    });
    await queryClient.invalidateQueries({ queryKey: CLOUD_SETTINGS_QUERY_KEY });
  };

  const action = useMutation({
    retry: false,
    mutationFn: (
      change:
        | { kind: "default" | "disconnect"; id: string }
        | { kind: "rename"; id: string; label: string }
    ) =>
      match(change)
        .with({ kind: "default" }, ({ id }) => updateProviderAccount(id, { isDefault: true }))
        .with({ kind: "rename" }, ({ id, label }) => updateProviderAccount(id, { label }))
        .with({ kind: "disconnect" }, ({ id }) => disconnectProviderAccount(id))
        .exhaustive(),
    onSuccess: async (_result, change) => {
      if (!mounted.current) return;
      await refresh();
      if (mounted.current) {
        toast.success(
          match(change.kind)
            .with("default", () => `Default ${provider.name} account updated`)
            .with("rename", () => `${provider.name} account renamed`)
            .with("disconnect", () => `${provider.name} account disconnected`)
            .exhaustive()
        );
      }
    },
    onError: (error) => {
      if (mounted.current) toast.error(error.message);
    },
  });

  let defaultWarning = `Choose a default account or add an account to use ${provider.name} in the cloud.`;
  if (selected) {
    let recovery = "Reconnect it";
    if (selected.authMethod === "api_key") recovery = "Replace its API key";
    else if (tokenSetup) recovery = "Replace its token";
    defaultWarning = `Your default ${provider.name} account needs attention. ${recovery} or choose another default.`;
  }

  const showWarning = providerNeedsAttention(data, provider.id);

  return (
    <section
      aria-label={`${provider.name} cloud accounts`}
      className="border-border-subtle bg-bg-surface overflow-hidden rounded-xl border"
    >
      <div className="border-border-subtle bg-bg-muted/30 flex items-center justify-between gap-3 border-b px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="text-text-secondary grid size-5 shrink-0 place-items-center">
            {createElement((harness && getAgentLogo(harness)) || Cpu, { className: "size-4" })}
          </span>
          <div className="flex min-w-0 items-baseline gap-2">
            <h5 className="text-text-primary truncate text-sm font-medium">{provider.name}</h5>
            <span className="text-text-muted text-xs">{provider.vendor}</span>
          </div>
        </div>
        <Button
          size="xs"
          variant={accounts.length === 0 ? "default" : "outline"}
          disabled={action.isPending}
          onClick={(event) => openModal({ kind: "add" }, event.currentTarget)}
        >
          {accounts.length === 0 ? (
            `Connect ${provider.subscriptionName ?? provider.name}`
          ) : (
            <>
              <Plus aria-hidden className="size-3.5" />
              Add account
            </>
          )}
        </Button>
      </div>

      {showWarning && (
        <div
          role="alert"
          className="border-destructive/20 bg-destructive-tint text-accent-red-muted mx-4 mt-3 mb-1 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs"
        >
          <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {defaultWarning} Deus will not switch accounts or billing methods automatically.
          </span>
        </div>
      )}

      {accounts.length > 0 ? (
        <div
          role="radiogroup"
          aria-label={`${provider.name} default account`}
          className="divide-border-subtle divide-y"
        >
          {accounts.map((account) => (
            <ProviderAccountRow
              key={account.id}
              provider={provider}
              account={account}
              isDefault={account.id === data.defaultAccountIds[provider.id]}
              disabled={action.isPending}
              onReconnect={(target, ...focusTargets) =>
                openModal({ kind: "replace", account: target }, ...focusTargets)
              }
              onDefault={(id) => action.mutate({ kind: "default", id })}
              onRename={(id, label) => action.mutateAsync({ kind: "rename", id, label })}
              onDisconnect={(id) => action.mutate({ kind: "disconnect", id })}
            />
          ))}
        </div>
      ) : (
        <p className="text-text-muted px-4 py-3.5 text-xs">No cloud account connected yet.</p>
      )}

      {modal && (
        <ProviderAccountDialog
          key={modal.kind === "replace" ? `replace:${modal.account.id}` : "add"}
          provider={provider}
          mode={modal}
          returnFocus={restoreFocus}
          onClose={() => setModal(null)}
          onConnected={refresh}
        />
      )}
    </section>
  );
}
