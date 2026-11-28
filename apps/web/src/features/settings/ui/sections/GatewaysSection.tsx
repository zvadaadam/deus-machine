import { useRef, useState, type SyntheticEvent } from "react";
import { Ellipsis, Plus } from "lucide-react";
import { api } from "@shared/api";
import {
  GATEWAY_PRESETS,
  GATEWAY_PRESET_IDS,
  gatewayLabel,
  type GatewayPreset,
  type GatewayStatus,
} from "@shared/gateways";
import { getErrorMessage } from "@shared/lib/errors";
import { GatewayLogo } from "@/shared/agents/GatewayLogo";
import { Button } from "@/components/ui/button";
import { Glide } from "@/components/ui/glide";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { call } from "@/platform/ws";
import { GatewayDisclosure } from "./GatewayDisclosure";
import { useGateways } from "@/shared/hooks/useGateways";
import { GatewayForm, ProviderRules } from "./GatewayForm";
import { MetaPill, StatusDot } from "./ProviderRow";

function GatewayRow({
  gateway,
  allGateways,
  local,
  checking,
  triggerEvents,
  onRecheck,
  onEdit,
  onProblem,
}: {
  gateway: GatewayStatus;
  allGateways: readonly GatewayStatus[];
  local: boolean;
  checking: boolean;
  triggerEvents: {
    onFocus: (event: SyntheticEvent<HTMLButtonElement>) => void;
    onPointerDown: (event: SyntheticEvent<HTMLButtonElement>) => void;
  };
  onRecheck: (gateway: GatewayStatus) => Promise<void>;
  onEdit: (preset: GatewayPreset, gateway: GatewayStatus) => void;
  onProblem: (message: string) => void;
}) {
  const preset = GATEWAY_PRESETS[gateway.preset];
  const name = gatewayLabel(gateway, allGateways);
  const offline = gateway.problem?.kind === "unreachable";
  const retry = () => void onRecheck(gateway).catch((e) => onProblem(getErrorMessage(e)));

  const action = local && (
    <div className="flex items-center gap-1">
      {offline && (
        <Button variant="outline" size="xs" onClick={retry} disabled={checking}>
          Retry
        </Button>
      )}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={name + " options"}
            className="data-[state=open]:bg-control-pressed size-8 pointer-coarse:size-11"
            {...triggerEvents}
          >
            <Ellipsis className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {!offline && (
            <DropdownMenuItem disabled={checking} onSelect={retry}>
              {gateway.problem ? "Retry" : "Refresh models"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => onEdit(gateway.preset, gateway)}>
            Edit connection
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() =>
              void call(api.disconnectGateway, { revision: gateway.revision }).catch((e) =>
                onProblem(getErrorMessage(e))
              )
            }
          >
            Disconnect
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  return (
    <div className="border-border-subtle border-t px-1.5 pb-1.5 first-of-type:border-t-0">
      <GatewayDisclosure
        key={gateway.revision}
        connection={gateway}
        row={{
          icon: <GatewayLogo preset={gateway.preset} className="size-[18px]" />,
          name: (
            <>
              {name}
              {gateway.baseUrl && name === preset.label && (
                <span className="text-text-secondary font-normal">
                  {" "}
                  · {new URL(gateway.baseUrl).host}
                </span>
              )}
            </>
          ),
          badges: preset.transport === "loopback" ? <MetaPill>Local only</MetaPill> : undefined,
          status: (
            <StatusDot tone={gateway.problem ? "warn" : "ready"}>
              {gateway.problem ? (offline ? "Not reachable" : "Needs attention") : "Connected"}
            </StatusDot>
          ),
          action,
        }}
      />
      {preset.rules && (
        <div className="px-2.5 pb-1.5">
          <ProviderRules rules={preset.rules} />
        </div>
      )}
    </div>
  );
}

export function GatewaysSection({
  local,
  recheck,
  checking,
}: {
  local: boolean;
  recheck: (gateway: GatewayStatus) => Promise<void>;
  checking: boolean;
}) {
  const { data: gateways, error } = useGateways();
  const [editing, setEditing] = useState<{ preset: GatewayPreset; gateway?: GatewayStatus }>();
  const [problem, setProblem] = useState("");
  const dialogTrigger = useRef<HTMLButtonElement | null>(null);
  function rememberTrigger(event: SyntheticEvent<HTMLButtonElement>) {
    dialogTrigger.current = event.currentTarget;
  }
  const triggerEvents = { onFocus: rememberTrigger, onPointerDown: rememberTrigger };
  function edit(preset: GatewayPreset, gateway?: GatewayStatus) {
    setProblem("");
    setEditing({ preset, gateway });
  }
  const list = gateways ?? [];
  const hasGateways = list.length > 0;

  const addGatewayButton = local ? (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="xs" {...triggerEvents}>
          <Plus aria-hidden className="size-3.5" />
          Add gateway
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {GATEWAY_PRESET_IDS.map((preset) => (
          <DropdownMenuItem key={preset} onSelect={() => edit(preset)}>
            <GatewayLogo preset={preset} className="size-4" />
            {GATEWAY_PRESETS[preset].label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  return (
    <section aria-label="Gateways" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-muted-foreground text-xs font-medium">Gateways</h4>
        {hasGateways && addGatewayButton}
      </div>
      <div className="border-border-subtle bg-bg-surface overflow-hidden rounded-xl border">
        {hasGateways ? (
          <div className="relative isolate">
            {/* The details selector clears the hover fill when the pointer leaves the rows. */}
            <Glide
              rows="[data-provider-row],[data-gateway-details]"
              selected="[data-gateway-details]"
              className="bg-accent rounded-[calc(var(--radius-xl)-var(--spacing))]"
            />
            {list.map((g) => (
              <GatewayRow
                key={g.ref}
                gateway={g}
                allGateways={list}
                local={local}
                checking={checking}
                triggerEvents={triggerEvents}
                onRecheck={recheck}
                onEdit={edit}
                onProblem={setProblem}
              />
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-1.5 px-5 py-6 text-center">
            <p className="text-text-primary text-sm font-medium">
              {error?.message || (gateways ? "No gateways connected" : "Reading gateways…")}
            </p>
            {gateways && !error && (
              <p className="text-text-muted max-w-sm text-xs">
                Route Claude Code or Codex through OpenRouter, CLIProxyAPI, or a custom endpoint.
              </p>
            )}
            {addGatewayButton && <div className="mt-2">{addGatewayButton}</div>}
          </div>
        )}
      </div>
      {!local && <p className="text-text-muted text-xs">Manage gateways on this computer.</p>}
      {!editing && problem && (
        <p role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      )}
      {editing && (
        <GatewayForm
          {...editing}
          local={local}
          returnFocus={() => dialogTrigger.current?.focus()}
          onClose={() => setEditing(undefined)}
        />
      )}
    </section>
  );
}
