/** The controls over the phone, in the order of the Browser’s. */
import type { ComponentProps, ComponentType, ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Camera,
  Ellipsis,
  Eraser,
  ExternalLink,
  House,
  Layers2,
  Lock,
  MousePointer2,
  Power,
  RotateCwSquare,
} from "lucide-react";
import * as api from "@shared/api/device-controls";
import { deviceIdentity, type HubDevice } from "@shared/types/device-hub";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { call } from "@/platform/ws";
import { cn } from "@/shared/lib/utils";
import type { PhoneClient } from "./usePhoneClient";

const tool =
  "text-text-muted hover:text-text-secondary aria-pressed:bg-primary/10 aria-pressed:text-primary aria-pressed:hover:text-primary pointer-coarse:size-11";

function Tool({
  icon: Icon,
  label,
  keys,
  ...props
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  keys?: string;
} & ComponentProps<typeof Button>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" aria-label={label} {...props} className={tool}>
          <Icon className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <span className="flex items-center gap-3">
          {label}
          {keys && <span className="text-muted-foreground tracking-widest">{keys}</span>}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

const sizes = { standard: "Standard", large: "Large", largest: "Largest" } as const;
type Report = (title: string, error: unknown) => void;

/** Dark mode and text size, to see the app as other people have it. */
function Look({
  workspaceId,
  device,
  onFailure,
}: {
  workspaceId: string;
  device: HubDevice;
  onFailure: Report;
}) {
  const client = useQueryClient();
  const target = { workspaceId, platform: device.platform, identity: deviceIdentity(device) };
  const queryKey = [api.deviceLook.name, target];
  const { data: look } = useQuery({
    queryKey,
    queryFn: () => call(api.deviceLook, target),
    refetchOnMount: "always",
    retry: false,
  });
  const { mutate: set } = useMutation({
    mutationFn: (next: Partial<api.DeviceLook>) =>
      call(api.setDeviceLook, { ...target, dark: next.dark, text: next.text ?? undefined }),
    async onMutate(next) {
      await client.cancelQueries({ queryKey });
      client.setQueryData<api.DeviceLook>(queryKey, (was) => was && { ...was, ...next });
    },
    onError(error) {
      onFailure("Couldn’t change the appearance", error);
      void client.invalidateQueries({ queryKey });
    },
  });
  // The menu stays open, so that both can be tried in one visit.
  const stay = (e: Event) => e.preventDefault();
  return (
    <>
      <DropdownMenuCheckboxItem
        checked={look?.dark ?? false}
        disabled={!look}
        onSelect={stay}
        onCheckedChange={(dark) => set({ dark })}
      >
        Dark mode
      </DropdownMenuCheckboxItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger inset disabled={!look}>
          Text size
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuRadioGroup
            value={look?.text ?? ""}
            onValueChange={(text) => set({ text: text as keyof typeof sizes })}
          >
            {Object.entries(sizes).map(([size, label]) => (
              <DropdownMenuRadioItem key={size} value={size} onSelect={stay}>
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </>
  );
}

export function DeviceBar({
  workspaceId,
  onFailure,
  width,
  picker,
  device,
  erasable,
  live,
  client,
  pointing,
  onPoint,
  onShoot,
  onSwitchApps,
  onShutDown,
  onErase,
  onMenu,
}: {
  workspaceId: string;
  onFailure: Report;
  /** Of the pane. What does not fit goes into the menu. */
  width: number;
  picker: ReactNode;
  /** The device that is running and free, if one is. */
  device?: HubDevice;
  /** This workspace’s own simulator, on or off. */
  erasable?: HubDevice;
  live: boolean;
  client: PhoneClient;
  pointing: boolean;
  /** Absent while there is no chat to put things in. */
  onPoint?: () => void;
  onShoot?: () => void;
  onSwitchApps: () => void;
  onShutDown: (device: HubDevice) => void;
  onErase: (device: HubDevice) => void;
  onMenu: () => void;
}) {
  const { pressButton, orientation, screen, capabilities, setOrientation, rotate } = client;
  const usable = live && !client.inputError;
  const canTurn = usable && !client.orientationUnavailable;
  const turn = () => {
    const sideways = (orientation ?? screen?.orientation)?.startsWith("landscape");
    if (capabilities.orientation) setOrientation(sideways ? "portrait" : "landscape_right");
    else rotate();
  };
  const android = device?.platform === "android";
  const homeFits = width >= 280;
  const turnFits = width >= 300;
  const show = useMutation({
    mutationFn: (deviceId: string) => call(api.openSimulator, { workspaceId, deviceId }),
  });
  return (
    <div
      role="toolbar"
      aria-label="Device controls"
      // As on a Mac, a tool that is pressed leaves the keyboard where it was.
      onMouseDown={(e) => {
        if (e.currentTarget.contains(e.target as Node)) e.preventDefault();
      }}
      className={cn(
        "border-border-subtle flex h-9 min-w-0 shrink-0 items-center border-b pointer-coarse:h-12",
        width < 260 ? "px-1" : "gap-1 px-2"
      )}
    >
      {homeFits && (
        <Tool icon={House} label="Home" disabled={!usable} onClick={() => pressButton("home")} />
      )}
      {picker}
      <span className="flex-1" />
      <Tool
        icon={MousePointer2}
        label={pointing ? "Stop pointing" : "Point at something"}
        keys={pointing ? "Esc" : "⌘⇧D"}
        aria-pressed={pointing}
        disabled={!live || !onPoint}
        onClick={onPoint}
      />
      <Tool
        icon={Camera}
        label="Screenshot to chat"
        disabled={!live || !onShoot}
        onClick={onShoot}
      />
      {turnFits && <Tool icon={RotateCwSquare} label="Rotate" disabled={!canTurn} onClick={turn} />}
      <DropdownMenu onOpenChange={(open) => open && onMenu()}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="More"
            disabled={!device && !erasable}
            className={tool}
          >
            <Ellipsis className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-52 pointer-coarse:[&_[role^=menuitem]]:min-h-11"
        >
          {device && (
            <>
              {!homeFits && (
                <DropdownMenuItem disabled={!usable} onSelect={() => pressButton("home")}>
                  <House /> Home
                </DropdownMenuItem>
              )}
              {!turnFits && (
                <DropdownMenuItem disabled={!canTurn} onSelect={turn}>
                  <RotateCwSquare /> Rotate
                </DropdownMenuItem>
              )}
              {android && (
                <DropdownMenuItem disabled={!usable} onSelect={() => pressButton("back")}>
                  <ArrowLeft /> Back
                </DropdownMenuItem>
              )}
              <DropdownMenuItem disabled={!usable} onSelect={onSwitchApps}>
                <Layers2 /> Switch apps
              </DropdownMenuItem>
              {/* The device service cannot press an iPhone’s side button on iOS 27. */}
              {android && (
                <DropdownMenuItem disabled={!usable} onSelect={() => pressButton("power")}>
                  <Lock /> Lock or wake
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <Look
                key={device.id}
                workspaceId={workspaceId}
                device={device}
                onFailure={onFailure}
              />
              <DropdownMenuSeparator />
              {device.platform === "ios" && (
                <DropdownMenuItem
                  onSelect={() =>
                    show.mutate(device.id, {
                      onError: (error) => onFailure("Couldn’t open Simulator", error),
                    })
                  }
                >
                  <ExternalLink /> Open in Simulator
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => onShutDown(device)}>
                <Power /> Shut down
              </DropdownMenuItem>
            </>
          )}
          {erasable && (
            <DropdownMenuItem variant="destructive" onSelect={() => onErase(erasable)}>
              <Eraser /> Erase…
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
