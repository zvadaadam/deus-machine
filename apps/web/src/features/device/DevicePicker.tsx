import { Check, ChevronDown, Plus, Smartphone, Tablet } from "lucide-react";
import type { HubDevice, HubInventory } from "@shared/types/device-hub";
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

function nameOf(device: HubDevice, { devices }: HubInventory) {
  const twins = devices.filter((d) => d.owner?.kind === device.owner?.kind && alike(d, device));
  return twins.length > 1 ? `${device.name} · ${device.id.slice(-6)}` : deviceName(device);
}

export function DevicePicker({
  device,
  inventory,
  selected,
  disabled,
  refreshFailed,
  showVersion,
  open,
  onOpenChange,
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
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRefresh: () => void;
  onSelect: (key: string) => void;
  onCopy: (device: HubDevice) => void;
}) {
  const label = device
    ? inventory
      ? nameOf(device, inventory)
      : deviceName(device)
    : inventory
      ? "Choose a device"
      : "Devices";
  const canCopy =
    selected?.owner?.kind === "personal" &&
    !inventory?.devices.some((d) => d.owner?.kind === "workspace" && alike(d, selected));
  const act = (run: () => void) => () => {
    onOpenChange(false);
    run();
  };
  return (
    <Popover
      open={open && !!inventory}
      onOpenChange={(next) => {
        onOpenChange(next);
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
          className="flex max-h-(--radix-popover-content-available-height) w-80 max-w-[95vw] flex-col overflow-hidden p-0 [animation-duration:var(--tempo-fast)]! data-[state=closed]:[animation-duration:var(--tempo-fast-exit)]!"
        >
          <Command
            label="Search devices"
            defaultValue={selected && deviceKey(selected)}
            vimBindings={false}
            loop
            className="min-h-0 rounded-none"
          >
            <CommandInput
              placeholder="Search devices…"
              className="h-10 pointer-coarse:text-[16px]"
            />
            {refreshFailed && (
              <div
                role="alert"
                className="text-muted-foreground flex items-center justify-between pr-1 pl-3 text-xs"
              >
                Couldn’t refresh devices.
                <Button size="xs" variant="link" onClick={onRefresh}>
                  Retry
                </Button>
              </div>
            )}
            <CommandList label="Devices" className="max-h-80 min-h-0 overscroll-contain">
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
                      const Icon = /ipad|tablet/i.test(d.name) ? Tablet : Smartphone;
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
                          <span className="truncate">{nameOf(d, inventory)}</span>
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
                            {current && <Check className="text-foreground size-3.5!" />}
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
            </CommandList>
          </Command>
          <div className="border-border-subtle text-muted-foreground space-y-1.5 border-t px-3 py-2 text-xs">
            <p>Agents here use the device you choose.</p>
            {(["ios", "android"] as const).map((platform) =>
              inventory.devices.some((d) => d.platform === platform) &&
              (inventory.available[platform] || platform === "ios") ? null : (
                <p key={platform}>
                  {inventory.available[platform] ? (
                    deviceSetup[platform].create
                  ) : (
                    <DeviceSetupLink platform={platform} />
                  )}
                </p>
              )
            )}
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
}
