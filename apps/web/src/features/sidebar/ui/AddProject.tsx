import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { AddProjectAction } from "@/features/repository/lib/addProject";
import { ADD_PROJECT, type AddProjectHandlers } from "@/features/repository/ui/AddProjectCards";
import { SidebarAddRow, SidebarHeadingAdd } from "./SidebarRow";

/** The Projects section's "Add project": a row where the first one will be, then the heading's plus. */
export function AddProject({
  first,
  actions,
  handlers,
}: {
  first: boolean;
  actions: AddProjectAction[];
  handlers: AddProjectHandlers;
}) {
  const Control = first ? SidebarAddRow : SidebarHeadingAdd;
  // One way to add a project here (a cloud organization): no menu of one.
  if (actions.length === 1) return <Control label="Add project" onClick={handlers[actions[0]]} />;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Control label="Add project" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align={first ? "start" : "end"} className="w-56">
        {actions.map((action) => {
          const { icon: Icon, link } = ADD_PROJECT[action];
          return (
            <DropdownMenuItem
              key={action}
              onSelect={handlers[action]}
              className="pointer-coarse:min-h-10"
            >
              <Icon />
              {link}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
