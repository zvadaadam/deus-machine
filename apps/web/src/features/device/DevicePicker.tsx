import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, ChevronDown, Plus, Smartphone, Tablet } from "lucide-react";
import { simulatorModels } from "@shared/api/device-hub";
import { getErrorMessage } from "@shared/lib/errors";
import type {
  HubDevice,
  HubInventory,
  SimulatorModel,
  SimulatorModelGroup,
} from "@shared/types/device-hub";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { call } from "@/platform/ws";
import { DeviceSetupLink } from "./DeviceSetupLink";
import { deviceKey, deviceSetup } from "./devices";

const mine = "This workspace";
const running = "Running now";
const others = "In other workspaces · choose one to get your own";

const groupOf = ({ owner, booted, version }: HubDevice) =>
  owner?.kind === "workspace"
    ? mine
    : owner?.kind === "other"
      ? others
      : booted
        ? running
        : version;

/** This workspace’s devices, then what runs, then the rest from the newest system down. */
export function deviceGroups({ devices, available }: HubInventory) {
  const groups = new Map<string, HubDevice[]>([
    [mine, []],
    [running, []],
  ]);
  const shown = devices
    .filter((d) => d.platform === "ios" || available.android)
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  for (const device of shown) {
    const group = groupOf(device);
    if (group === others) continue;
    groups.set(group, [...(groups.get(group) ?? []), device]);
  }
  groups.set(
    others,
    shown.filter((device) => groupOf(device) === others)
  );
  return [...groups];
}

/** An emulator is named like a file, Pixel_10_API_36. */
export const deviceName = ({ platform, name }: HubDevice) =>
  platform === "android" ? name.replaceAll("_", " ") : name;

const alike = (a: HubDevice, b: HubDevice) =>
  a.platform === "ios" && b.platform === "ios" && a.name === b.name && a.version === b.version;

export function deviceLabel(device: HubDevice, devices: HubDevice[] = []) {
  const twins = devices.filter((d) => d.owner?.kind === device.owner?.kind && alike(d, device));
  return twins.length > 1 ? `${device.name} · ${device.id.slice(-6)}` : deviceName(device);
}

const iconOf = (name: string) => (/ipad|tablet/i.test(name) ? Tablet : Smartphone);

/** Each system’s iPhones, then its iPads, otherwise in Xcode’s order. */
export const modelGroups = (groups: SimulatorModelGroup[]) =>
  groups.map(({ version, models }) => ({
    version,
    models: [
      ...models.filter(({ family }) => family === "iPhone"),
      ...models.filter(({ family }) => family === "iPad"),
    ],
  }));

// Let the native button handle Enter before cmdk can choose the highlighted row.
function buttonKey(e: React.KeyboardEvent<HTMLButtonElement>) {
  if (e.key === "Enter") e.stopPropagation();
}

const list = "max-h-80 min-h-0 overscroll-contain";

/** What Xcode can make a simulator of. */
function Models({
  onBack,
  onCreate,
}: {
  onBack: () => void;
  onCreate: (model: SimulatorModel) => void;
}) {
  const { data, error, refetch } = useQuery({
    queryKey: [simulatorModels.name],
    queryFn: () => call(simulatorModels),
    // Xcode can have got another system since.
    refetchOnMount: "always",
    retry: false,
  });
  return (
    <Command
      label="Search models"
      vimBindings={false}
      loop
      className="min-h-0 rounded-none"
      onKeyDown={(e) => {
        const typed = e.target instanceof HTMLInputElement && e.target.value;
        if (e.key !== "Backspace" || typed || e.repeat || e.nativeEvent.isComposing) return;
        e.preventDefault();
        onBack();
      }}
    >
      <div className="border-border/30 flex items-center border-b [&>[data-slot=command-input-wrapper]]:flex-1 [&>[data-slot=command-input-wrapper]]:border-0 [&>[data-slot=command-input-wrapper]]:pl-1">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Back to devices"
          onKeyDown={buttonKey}
          onClick={onBack}
          className="text-text-muted ml-2 pointer-coarse:size-11"
        >
          <ArrowLeft className="size-3.5" />
        </Button>
        <CommandInput
          autoFocus
          placeholder="Search models…"
          className="h-10 pointer-coarse:text-[16px]"
        />
      </div>
      <CommandList label="Models" className={list}>
        {data ? (
          <CommandEmpty>
            {data.length ? "No matching models." : "Xcode has no iOS to make one with."}
          </CommandEmpty>
        ) : (
          <div
            role={error ? "alert" : "status"}
            className="text-muted-foreground px-3 py-6 text-center text-sm text-balance"
          >
            {error ? getErrorMessage(error) : "Asking Xcode…"}
            {error && (
              <Button size="xs" variant="link" onKeyDown={buttonKey} onClick={() => void refetch()}>
                Retry
              </Button>
            )}
          </div>
        )}
        {modelGroups(data ?? []).map(({ version, models }) => (
          <CommandGroup key={version} heading={version}>
            {models.map((model) => {
              const Icon = iconOf(model.name);
              // Two systems can have one version, and a search looks through this too.
              const value = `${model.name} ${model.runtime.split(".").at(-1)}`;
              return (
                <CommandItem
                  key={value}
                  value={value}
                  keywords={[model.name, version]}
                  onSelect={() => onCreate(model)}
                  className="pointer-coarse:min-h-11"
                >
                  <Icon className="text-muted-foreground size-3.5!" />
                  <span className="truncate">{model.name}</span>
                </CommandItem>
              );
            })}
          </CommandGroup>
        ))}
      </CommandList>
    </Command>
  );
}

/** The devices there are, or the models to make a new one of. */
export type PickerPage = "devices" | "models";

export function DevicePicker({
  device,
  inventory,
  selected,
  disabled,
  refreshFailed,
  showVersion,
  page,
  onPage,
  onRefresh,
  onSelect,
  onCopy,
}: {
  /** What the pane shows. It can be known before the list is. */
  device?: HubDevice;
  inventory?: HubInventory;
  selected?: HubDevice;
  disabled: boolean;
  refreshFailed: boolean;
  showVersion: boolean;
  /** Null while it is closed. */
  page: PickerPage | null;
  onPage: (page: PickerPage | null) => void;
  onRefresh: () => void;
  onSelect: (key: string) => void;
  /** Makes this workspace one of its own, like a device or of a model. */
  onCopy: (source: HubDevice | SimulatorModel) => void;
}) {
  const label = device
    ? inventory
      ? deviceLabel(device, inventory.devices)
      : deviceName(device)
    : inventory
      ? "Choose a device"
      : "Devices";
  const canCopy =
    selected?.owner?.kind === "personal" &&
    !inventory?.devices.some((d) => d.owner?.kind === "workspace" && alike(d, selected));
  const act = (run: () => void) => () => {
    onPage(null);
    run();
  };
  return (
    <Popover
      open={!!page && !!inventory}
      onOpenChange={(next) => {
        onPage(next ? "devices" : null);
        if (next) onRefresh();
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          aria-label="Choose device"
          aria-description={device && `${label} · ${device.version}`}
          disabled={disabled || !inventory}
          className="min-w-0 shrink justify-start gap-1.5 px-2 disabled:opacity-100 pointer-coarse:min-h-11"
        >
          <span className="truncate font-medium">{label}</span>
          {device && showVersion && (
            <span className="text-muted-foreground shrink-0 tabular-nums">{device.version}</span>
          )}
          <ChevronDown className="text-muted-foreground size-3.5" />
        </Button>
      </PopoverTrigger>
      {inventory && (
        <PopoverContent
          align="start"
          aria-label="Devices"
          collisionPadding={8}
          onEscapeKeyDown={(e) => {
            if (page !== "models") return;
            e.preventDefault();
            onPage("devices");
          }}
          className="flex max-h-(--radix-popover-content-available-height) w-80 max-w-[95vw] flex-col overflow-hidden p-0 [animation-duration:var(--tempo-fast)]! data-[state=closed]:[animation-duration:var(--tempo-fast-exit)]!"
        >
          {page === "models" ? (
            <Models
              onBack={() => onPage("devices")}
              onCreate={(model) => act(() => onCopy(model))()}
            />
          ) : (
            <>
              <Command
                label="Search devices"
                defaultValue={selected && deviceKey(selected)}
                vimBindings={false}
                loop
                className="min-h-0 rounded-none"
              >
                <CommandInput
                  autoFocus
                  placeholder="Search devices…"
                  className="h-10 pointer-coarse:text-[16px]"
                />
                {refreshFailed && (
                  <div
                    role="alert"
                    className="text-muted-foreground flex items-center justify-between pr-1 pl-3 text-xs"
                  >
                    Couldn’t refresh devices.
                    <Button size="xs" variant="link" onKeyDown={buttonKey} onClick={onRefresh}>
                      Retry
                    </Button>
                  </div>
                )}
                <CommandList label="Devices" className={list}>
                  <CommandEmpty>No matching devices.</CommandEmpty>
                  {deviceGroups(inventory).map(([group, devices]) => {
                    const offer = group === mine && canCopy;
                    if (!devices.length && !offer) return null;
                    return (
                      <CommandGroup
                        key={group}
                        heading={
                          group === running ? (
                            <span className="flex items-center gap-1.5">
                              <span className="bg-success size-1.5 rounded-full" />
                              {group}
                            </span>
                          ) : (
                            group
                          )
                        }
                      >
                        {devices.map((d) => {
                          const key = deviceKey(d);
                          const current = d === selected;
                          const Icon = iconOf(d.name);
                          const other = d.owner?.kind === "other" ? d.owner.name : null;
                          return (
                            <CommandItem
                              key={key}
                              value={key}
                              keywords={[d.name, d.version, group, d.booted ? running : ""]}
                              aria-current={current || undefined}
                              onSelect={act(() => (other ? onCopy(d) : onSelect(key)))}
                              className="pointer-coarse:min-h-11"
                            >
                              <Icon className="text-muted-foreground size-3.5!" />
                              <span className="truncate">{deviceLabel(d, inventory.devices)}</span>
                              {group === mine && d.booted && (
                                <span
                                  role="img"
                                  aria-label="Running"
                                  className="bg-success size-1.5 shrink-0 rounded-full"
                                />
                              )}
                              <span className="text-muted-foreground ml-auto flex max-w-1/2 shrink-0 items-center gap-1.5 text-xs tabular-nums">
                                {other ? (
                                  <span className="truncate">in {other}</span>
                                ) : (
                                  group !== d.version && d.version
                                )}
                                <span className="size-3.5 shrink-0">
                                  {current && <Check className="text-foreground size-3.5!" />}
                                </span>
                              </span>
                            </CommandItem>
                          );
                        })}
                        {offer && (
                          <CommandItem
                            value="own"
                            keywords={["own", "new", "clean", "copy"]}
                            onSelect={act(() => onCopy(selected))}
                            className="pointer-coarse:min-h-11"
                          >
                            <Plus className="text-muted-foreground size-3.5!" />
                            <span className="truncate">Give it its own {selected.name}</span>
                          </CommandItem>
                        )}
                      </CommandGroup>
                    );
                  })}
                  {inventory.available.ios && (
                    <CommandGroup forceMount>
                      {/* It stays whatever is typed: what is not in the list can be made. */}
                      <CommandItem
                        forceMount
                        value="new"
                        onSelect={() => onPage("models")}
                        className="pointer-coarse:min-h-11"
                      >
                        <Plus className="text-muted-foreground size-3.5!" />
                        New simulator…
                      </CommandItem>
                    </CommandGroup>
                  )}
                </CommandList>
              </Command>
              <div className="border-border-subtle text-muted-foreground space-y-1.5 border-t px-3 py-2 text-xs">
                <p>Agents here use the device you choose.</p>
                {!inventory.available.ios && (
                  <p>
                    <DeviceSetupLink platform="ios" />
                  </p>
                )}
                {!(
                  inventory.available.android &&
                  inventory.devices.some((d) => d.platform === "android")
                ) && (
                  <p>
                    {inventory.available.android ? (
                      deviceSetup.android.create
                    ) : (
                      <DeviceSetupLink platform="android" />
                    )}
                  </p>
                )}
              </div>
            </>
          )}
        </PopoverContent>
      )}
    </Popover>
  );
}
