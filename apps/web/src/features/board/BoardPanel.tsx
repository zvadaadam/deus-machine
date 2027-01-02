import * as Tabs from "@radix-ui/react-tabs";
import type { BoardDetail } from "@shared/boards";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { cn } from "@/shared/lib/utils";
import { BackToChannel } from "./BoardHeader";
import { BoardModels } from "./BoardModels";
import { BoardSettings } from "./BoardSettings";
import { BoardWorkspaceList } from "./BoardWorkspaceList";

const parts = [
  { value: "workspaces", label: "Workspaces", Part: BoardWorkspaceList },
  { value: "models", label: "Models", Part: BoardModels },
  { value: "settings", label: "Settings", Part: BoardSettings },
];

// In a column the person made wider than this, the tabs and what they show stay in the middle.
const middle = "mx-auto w-full max-w-2xl";

/** What stands beside the board: its workspaces, and what the person sets for it. */
export function BoardPanel({ board, onBack }: { board: BoardDetail; onBack?: () => void }) {
  return (
    <aside
      aria-label="Board panel"
      className={cn("bg-bg-surface h-full min-w-0", !onBack && "border-border-subtle border-l")}
    >
      <Tabs.Root defaultValue="workspaces" className="flex h-full flex-col">
        <header className="border-border-subtle h-11 shrink-0 border-b">
          <div className={cn(middle, "flex h-full items-center gap-2 px-2")}>
            {onBack && <BackToChannel onClick={onBack} />}
            <SegmentedControl mode="tabs" label="Board panel" options={parts} />
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto pb-[max(1rem,env(safe-area-inset-bottom))]">
          {parts.map(({ value, Part }) => (
            <Tabs.Content key={value} value={value} className={cn(middle, "outline-none")}>
              <Part board={board} />
            </Tabs.Content>
          ))}
        </div>
      </Tabs.Root>
    </aside>
  );
}
