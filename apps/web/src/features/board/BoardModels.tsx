import { createElement, useRef, useState, type ReactNode } from "react";
import { Check, ChevronsUpDown, Plus, X } from "lucide-react";
import { HARNESSES } from "@shared/harnesses";
import { getAgentLogo } from "@/assets/agents";
import { Button } from "@/components/ui/button";
import * as Cmd from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  emptyModelList,
  filterModel,
  modelPickerView,
  type PickerModelList,
  type PickerOption,
} from "@/shared/agents/picker";
import { useChatModel } from "@/shared/hooks/useModelLists";
import { cn } from "@/shared/lib/utils";

type Lists = readonly PickerModelList[];
type Choice = Pick<PickerOption, "id" | "value" | "label" | "description">;

/** The models this computer's CLIs offer. Boards run only on these. */
export const useBoardModelLists = (workspaceId?: string) =>
  useChatModel({ cloud: false, workspaceId }).lists;

/** A CLI still has to answer, so the lists would change under the pointer. */
export const readingModels = (lists: Lists) => lists.some((list) => list.unanswered === "pending");

/** A picked model, still named when its list no longer has it. */
const boardModel = (lists: Lists, value: string) => modelPickerView(lists, value).selected;

/** A model no list knows goes by its raw value. */
const modelName = (lists: Lists, value: string) => boardModel(lists, value)?.label ?? value;

const GONE = "No longer available";

/** Every model on offer, in the order the picker shows them. */
const offeredValues = (lists: Lists) =>
  modelPickerView(lists, undefined).groups.flatMap((group) => group.options.map((o) => o.value));

/** Whether the lists dropped a picked model. Nobody can tell before they have answered. */
const isGone = (lists: Lists, value: string) =>
  !lists.some((list) => list.unanswered) && !offeredValues(lists).includes(value);

/** The picks in the picker's order, whatever order they were added in: the first is the default worker. */
export function inPickerOrder(lists: Lists, picks: readonly string[]) {
  const offered = offeredValues(lists);
  return [
    ...offered.filter((value) => picks.includes(value)),
    ...picks.filter((value) => !offered.includes(value)),
  ];
}

/** `noted` ends the row with the model's agent, or with why it cannot run. */
function ModelName({ lists, value, noted }: { lists: Lists; value: string; noted?: boolean }) {
  const model = boardModel(lists, value);
  const note = isGone(lists, value) ? GONE : model && HARNESSES[model.agentHarness].label;
  return (
    <>
      {createElement(getAgentLogo(model?.agentHarness) ?? "span", {
        "aria-hidden": true,
        className: "size-3.5 shrink-0",
      })}
      <span className="min-w-0 truncate">{modelName(lists, value)}</span>
      {noted && <span className="text-text-muted ml-auto shrink-0 text-xs">{note}</span>}
    </>
  );
}

/** The searchable list a model is picked from. It opens from `children` and closes on a pick. */
function ModelPopover({
  label,
  lists,
  selected,
  without = [],
  onPick,
  onCloseAutoFocus,
  children,
}: {
  label: string;
  lists: Lists;
  selected?: string;
  /** Models left out of the list. */
  without?: readonly string[];
  onPick: (value: string) => void;
  onCloseAutoFocus?: (event: Event) => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const offered: { label: string; options: Choice[] }[] = readingModels(lists)
    ? []
    : modelPickerView(lists, undefined)
        .groups.map(({ label, options }) => ({
          label,
          options: options.filter((option) => !without.includes(option.value)),
        }))
        .filter((group) => group.options.length);
  if (selected && isGone(lists, selected))
    offered.unshift({
      label: GONE,
      options: [boardModel(lists, selected) ?? { id: selected, value: selected, label: selected }],
    });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        aria-label={label}
        onCloseAutoFocus={onCloseAutoFocus}
        className="h-80 max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) min-w-64 overflow-hidden p-0"
      >
        <Cmd.Command
          label={label}
          vimBindings={false}
          filter={filterModel}
          defaultValue={selected}
          className="bg-transparent"
        >
          <Cmd.CommandInput
            placeholder="Search models…"
            className="h-10 pointer-coarse:text-[16px]"
          />
          <Cmd.CommandList label={label} className="max-h-none min-h-0 flex-1">
            {offered.length ? (
              <Cmd.CommandEmpty>No matching models.</Cmd.CommandEmpty>
            ) : (
              <p className="text-text-muted px-3 py-2 text-xs">
                {emptyModelList(lists[0]).message}
              </p>
            )}
            {offered.map((group) => (
              <Cmd.CommandGroup key={group.label} heading={group.label}>
                {group.options.map((option) => (
                  <Cmd.CommandItem
                    key={option.value}
                    value={option.value}
                    keywords={[option.label, option.id, group.label]}
                    title={option.description}
                    aria-checked={option.value === selected}
                    onSelect={() => {
                      onPick(option.value);
                      setOpen(false);
                    }}
                    className="pointer-coarse:min-h-11"
                  >
                    <span className="mr-auto truncate">{option.label}</span>
                    {option.value === selected && (
                      <Check aria-hidden className="text-foreground size-3!" />
                    )}
                  </Cmd.CommandItem>
                ))}
              </Cmd.CommandGroup>
            ))}
          </Cmd.CommandList>
        </Cmd.Command>
      </PopoverContent>
    </Popover>
  );
}

export function CoordinatorModelField({
  id,
  lists,
  value,
  placeholder,
  onChange,
}: {
  id: string;
  lists: Lists;
  value?: string;
  /** Stands in while there is no pick. */
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <ModelPopover label="Coordinator model" lists={lists} selected={value} onPick={onChange}>
      <Button
        id={id}
        type="button"
        variant="outline"
        aria-label={`Coordinator model, ${value ? modelName(lists, value) : placeholder}`}
        className="border-input bg-input-tint w-full justify-start px-3 pointer-coarse:h-11"
      >
        {value ? (
          <ModelName lists={lists} value={value} noted />
        ) : (
          <span className="text-text-muted mr-auto">{placeholder}</span>
        )}
        <ChevronsUpDown aria-hidden className="text-text-muted size-3.5" />
      </Button>
    </ModelPopover>
  );
}

/** The workers' models: the coordinator's field, repeated, and a row that adds one. */
export function WorkerModels({
  labelledBy,
  lists,
  selected,
  keepOne,
  onChange,
}: {
  labelledBy: string;
  lists: Lists;
  selected: readonly string[];
  /** The only pick left cannot be removed. */
  keepOne?: boolean;
  onChange: (models: string[]) => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const offered = offeredValues(lists);
  const change = (models: string[]) => onChange(inPickerOrder(lists, models));
  const allPicked =
    !readingModels(lists) &&
    offered.length > 0 &&
    offered.every((value) => selected.includes(value));
  return (
    <div
      ref={group}
      role="group"
      aria-labelledby={labelledBy}
      tabIndex={-1}
      className="border-input bg-input-tint divide-input divide-y rounded-lg border text-sm outline-none"
    >
      {inPickerOrder(lists, selected).map((value) => (
        <div
          key={value}
          className="box-content flex h-9 items-center gap-2 px-3 pointer-coarse:h-11"
        >
          <ModelName lists={lists} value={value} noted />
          {/* Its box is wider than the coordinator's chevron and takes only the chevron's room. */}
          <button
            type="button"
            aria-label={`Remove ${modelName(lists, value)}`}
            onClick={() => {
              // This row is about to go, and the focus with it.
              (add.current ?? group.current)?.focus();
              change(selected.filter((model) => model !== value));
            }}
            className={cn(
              "control-interaction text-text-muted hover:bg-control-hover hover:text-foreground relative -mx-1.25 grid size-6 shrink-0 place-items-center rounded-md pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5",
              keepOne && selected.length === 1 && "invisible"
            )}
          >
            <X aria-hidden className="size-3.5" />
          </button>
        </div>
      ))}
      {!allPicked && (
        <ModelPopover
          label="Add model"
          lists={lists}
          without={selected}
          onPick={(value) => change([...selected, value])}
          onCloseAutoFocus={(event) => {
            // The last model on offer takes this row away.
            if (add.current) return;
            event.preventDefault();
            group.current?.focus();
          }}
        >
          <Button
            ref={add}
            type="button"
            variant="ghost"
            className="text-text-secondary w-full justify-start px-3 not-first:rounded-t-none pointer-coarse:h-11"
          >
            <Plus aria-hidden className="size-3.5" />
            Add model
          </Button>
        </ModelPopover>
      )}
    </div>
  );
}
