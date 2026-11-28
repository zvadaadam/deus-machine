import { useRef, useState, type ReactElement } from "react";
import { Ellipsis } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/shared/lib/utils";
import type { ProviderAccount, ProviderDefinition } from "@shared/types/provider-account";
import { MetaPill, StatusDot } from "./ProviderRow";

function formatPlanType(planType: string | null): string | undefined {
  const trimmed = planType?.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : undefined;
}

export function ProviderAccountRow({
  provider,
  account,
  isDefault,
  disabled,
  onReconnect,
  onDefault,
  onRename,
  onDisconnect,
}: {
  provider: ProviderDefinition;
  account: ProviderAccount;
  isDefault: boolean;
  disabled: boolean;
  onReconnect: (account: ProviderAccount, ...focusTargets: Array<HTMLButtonElement | null>) => void;
  onDefault: (id: string) => void;
  onRename: (id: string, label: string) => Promise<void>;
  onDisconnect: (id: string) => void;
}): ReactElement {
  const [editingName, setEditingName] = useState<string>();
  const optionsButtonRef = useRef<HTMLButtonElement | null>(null);
  const isApiKey = account.authMethod === "api_key";
  const connected = account.status === "connected";
  const replacesToken = !isApiKey && Boolean(provider.subscriptionTokenSetup);
  const canReconnect = isApiKey || provider.authMethods.includes("subscription");

  let reconnectLabel = "Reconnect";
  if (isApiKey) reconnectLabel = "Replace key";
  if (replacesToken) reconnectLabel = "Replace token";

  const planBadge = formatPlanType(account.planType);
  const authLabel = isApiKey
    ? "API key"
    : planBadge
      ? `${provider.subscriptionName ?? provider.name} ${planBadge}`
      : `${provider.subscriptionName ?? provider.name} subscription`;
  const subtitle = [
    authLabel,
    account.email && account.email !== account.label ? account.email : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const canSelectDefault = connected && !isDefault;

  return (
    <div
      role="group"
      aria-label={`${provider.name} account ${account.label}`}
      className="flex flex-wrap items-center gap-3 px-4 py-3.5"
    >
      <span
        title={isDefault ? "Default account" : canSelectDefault ? "Use by default" : undefined}
        className="relative flex size-4 shrink-0 items-center justify-center"
      >
        <input
          type="radio"
          name={`default-account-${provider.id}`}
          checked={isDefault}
          disabled={!connected}
          aria-disabled={disabled || undefined}
          aria-label={
            isDefault
              ? `${account.label} is default`
              : connected
                ? `Use ${account.label} by default`
                : `${account.label} requires reconnection`
          }
          onChange={() => {
            if (!disabled && canSelectDefault) onDefault(account.id);
          }}
          className={cn(
            "peer absolute inset-0 m-0 size-full opacity-0",
            !disabled && canSelectDefault ? "cursor-pointer" : "cursor-default"
          )}
        />
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none flex size-4 items-center justify-center rounded-full border transition-colors",
            "peer-focus-visible:ring-ring peer-focus-visible:ring-offset-background peer-focus-visible:ring-2 peer-focus-visible:ring-offset-1",
            isDefault && connected && "border-foreground",
            isDefault && !connected && "border-destructive",
            !isDefault && canSelectDefault && "border-border-strong peer-hover:border-foreground",
            !isDefault && !canSelectDefault && "border-border-subtle opacity-50"
          )}
        >
          {isDefault && (
            <span
              className={cn("size-2 rounded-full", connected ? "bg-foreground" : "bg-destructive")}
            />
          )}
        </span>
      </span>

      <div className="min-w-0 flex-1">
        {editingName === undefined ? (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-text-primary truncate text-sm font-medium">
                {account.label}
              </span>
              {isDefault && <MetaPill tone={connected ? "ready" : "error"}>Default</MetaPill>}
            </div>
            <p className="text-text-secondary mt-0.5 truncate text-xs">{subtitle}</p>
          </>
        ) : (
          <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (disabled || !editingName.trim()) return;
              void onRename(account.id, editingName.trim()).then(
                () => setEditingName(undefined),
                () => {} // The parent reports the error; keep the name available to retry.
              );
            }}
          >
            <Input
              aria-label="Account name"
              autoFocus
              maxLength={80}
              value={editingName}
              onChange={(event) => setEditingName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !disabled) setEditingName(undefined);
              }}
              disabled={disabled}
              className="h-7 max-w-56 text-xs"
            />
            <Button size="xs" disabled={disabled || !editingName.trim()}>
              Save
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={() => setEditingName(undefined)}
            >
              Cancel
            </Button>
          </form>
        )}
      </div>

      {editingName === undefined && (
        <div className="flex shrink-0 items-center gap-2.5">
          <StatusDot tone={connected ? "ready" : "error"}>
            {connected ? "Connected" : "Reconnect required"}
          </StatusDot>
          {!connected && canReconnect && (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={(event) =>
                onReconnect(account, event.currentTarget, optionsButtonRef.current)
              }
            >
              {reconnectLabel}
            </Button>
          )}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                ref={optionsButtonRef}
                size="icon"
                variant="ghost"
                disabled={disabled}
                aria-label={`${account.label} options`}
                className="size-8 pointer-coarse:size-11"
              >
                <Ellipsis className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setEditingName(account.label)}>
                Rename account
              </DropdownMenuItem>
              {canReconnect && (
                <DropdownMenuItem onSelect={() => onReconnect(account, optionsButtonRef.current)}>
                  {reconnectLabel}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onSelect={() => onDisconnect(account.id)}
              >
                Disconnect
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
}
