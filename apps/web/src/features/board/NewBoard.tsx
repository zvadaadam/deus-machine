import { useId, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowLeft, Folder, Hash } from "lucide-react";
import { api } from "@shared/api";
import type { InputOf } from "@shared/api/op";
import { defaultBoardModels } from "@shared/board-models";
import { channelName } from "@shared/boards";
import { getErrorMessage } from "@shared/lib/errors";
import { TITLE_MAX_LENGTH } from "@shared/title";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SidebarHeader, SidebarInset } from "@/components/ui/sidebar";
import { useRepos } from "@/features/repository/api";
import { addProjectActions, composerProjects } from "@/features/repository/lib/addProject";
import { getStoredRepoId, setStoredRepoId } from "@/features/repository/lib/lastProject";
import type { Repository } from "@/features/repository/types";
import { AddProjectCards, type AddProjectHandlers } from "@/features/repository/ui/AddProjectCards";
import type { SidebarCloneStatus } from "@/features/sidebar/model/types";
import { SidebarBackgroundClone } from "@/features/sidebar/ui/AppSidebar";
import { capabilities } from "@/platform/capabilities";
import { useRuntimeClient } from "@/platform/ws/useRuntimeClient";
import { appHistory } from "@/shared/lib/appHistory";
import { boardAddress, leaveBoard } from "./address";
import {
  CoordinatorModelField,
  readingModels,
  useBoardModelLists,
  WorkerModels,
} from "./BoardModels";

const labelRow = "mb-2 flex items-baseline justify-between gap-3";
// Shorter than the label beside it, so a note comes and goes in place. The padding keeps descenders.
const note = "text-text-secondary -my-1 min-w-0 truncate py-1 text-xs leading-none";

function goBack() {
  if (appHistory().canGoBack()) appHistory().back();
  else leaveBoard();
}

/** The full-screen form behind the sidebar's "New board". */
export function NewBoard({
  hidden,
  added,
  addHandlers,
  clone,
}: {
  hidden: boolean;
  /** The project last added from this form, which becomes its choice. */
  added: Repository | null;
  addHandlers: AddProjectHandlers;
  /** A clone's progress or failure, which the sidebar would show. */
  clone: SidebarCloneStatus | null;
}) {
  const id = useId();
  const runtime = useRuntimeClient();
  const lists = useBoardModelLists();
  const { data: repos } = useRepos();
  const [name, setName] = useState("");
  const [nameMissing, setNameMissing] = useState(false);
  // A project added from this form is its choice until the person picks another.
  const [opened] = useState(() => ({ id: getStoredRepoId(), added }));
  const [picked, setPicked] = useState(opened);
  const repo = picked.added === added ? picked.id : (added?.id ?? null);
  // Until the person picks, the choices follow the live lists. There are none before those arrive.
  const [coordinator, setCoordinator] = useState<string>();
  const [workers, setWorkers] = useState<string[]>();
  const reading = readingModels(lists);
  const defaults = reading ? undefined : defaultBoardModels(lists);
  const coordinatorModel = coordinator ?? defaults?.coordinatorModel;
  const workerModels = workers ?? defaults?.workerModels ?? [];
  const { listed, selectedId: repoId } = composerProjects(repos ?? [], "local", {
    chosen: null,
    stored: repo,
  });
  const create = useMutation({
    mutationFn: (board: InputOf<typeof api.createBoard>) => runtime.call(api.createBoard, board),
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim()) {
      setNameMissing(true);
      const field = event.currentTarget.elements.namedItem("name");
      if (field instanceof HTMLElement) field.focus();
      return;
    }
    if (!repoId || !coordinatorModel || !workerModels.length || create.isPending) return;
    create.mutate(
      { repoId, name, coordinatorModel, workerModels },
      {
        onSuccess: (board) => {
          setStoredRepoId(repoId);
          appHistory().replace(boardAddress({ boardId: board.id }));
        },
      }
    );
  }

  const channel = channelName(name);
  return (
    <SidebarInset hidden={hidden} className="min-w-0">
      <SidebarHeader className="drag-region shrink-0 px-3.5 py-3">
        <button
          type="button"
          onClick={goBack}
          className="control-interaction text-text-muted hover:text-foreground flex items-center gap-2 self-start rounded-lg py-0.5 text-sm pointer-coarse:min-h-11"
        >
          <ArrowLeft aria-hidden className="size-4" />
          Back
        </button>
      </SidebarHeader>
      <div className="@container min-h-0 flex-1 overflow-y-auto px-6 pb-10">
        <form
          noValidate
          aria-label="New board"
          onSubmit={submit}
          onKeyDownCapture={(event) => {
            // The model lists take a plain Enter as a pick. This one always creates.
            if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.requestSubmit();
          }}
          className="mx-auto max-w-md space-y-6 md:mt-[12dvh] @3xl:max-w-4xl @3xl:space-y-8"
        >
          <div>
            <h1 className="text-foreground text-2xl font-semibold">New board</h1>
            <p className="text-text-secondary mt-2 text-sm">
              For bigger jobs. One agent leads, others do the work, and you follow it all in one
              place.
            </p>
          </div>
          {/* The board, then its team: side by side once the page has the room. */}
          <div className="grid grid-cols-1 gap-6 @3xl:grid-cols-2 @3xl:gap-0">
            <div className="space-y-6 @3xl:pr-14">
              <div>
                <div className={labelRow}>
                  <Label htmlFor={id + "name"} className="shrink-0">
                    Board name
                  </Label>
                  <span id={id + "name-note"} className={note}>
                    {nameMissing ? (
                      <span role="alert" className="text-destructive">
                        Enter a board name.
                      </span>
                    ) : (
                      name.trim() && channel !== name.trim() && `Appears as #${channel}`
                    )}
                  </span>
                </div>
                <InputGroup className="pointer-coarse:h-11">
                  <InputGroupAddon>
                    <Hash aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    id={id + "name"}
                    name="name"
                    value={name}
                    maxLength={TITLE_MAX_LENGTH}
                    placeholder="studio-export"
                    autoFocus={window.matchMedia("(pointer: fine)").matches}
                    autoComplete="off"
                    spellCheck={false}
                    data-1p-ignore
                    aria-invalid={nameMissing}
                    aria-describedby={id + "name-note"}
                    onChange={(event) => {
                      setName(event.target.value);
                      setNameMissing(false);
                    }}
                    className="pointer-coarse:h-full pointer-coarse:text-[16px]"
                  />
                </InputGroup>
              </div>
              {repos && !listed.length ? (
                <div role="group" aria-labelledby={id + "project"}>
                  <p id={id + "project"} className="mb-2 text-sm leading-none font-medium">
                    Project
                  </p>
                  <AddProjectCards
                    actions={addProjectActions("local", capabilities)}
                    handlers={addHandlers}
                  />
                  <p className="text-text-secondary mt-2 text-sm">
                    A board needs a project on this computer.
                  </p>
                </div>
              ) : (
                <div>
                  <Label htmlFor={id + "project"} className="mb-2">
                    Project
                  </Label>
                  <Select
                    value={repoId ?? ""}
                    onValueChange={(id) => setPicked({ id, added })}
                    disabled={!listed.length}
                  >
                    <SelectTrigger id={id + "project"} className="w-full pointer-coarse:h-11">
                      <span className="flex min-w-0 items-center gap-2">
                        <Folder aria-hidden className="size-3.5" />
                        <SelectValue placeholder="Loading projects…" />
                      </span>
                    </SelectTrigger>
                    <SelectContent>
                      {listed.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {clone && <SidebarBackgroundClone status={clone} />}
            </div>
            {/* The line takes its pixel from the middle, so both columns' fields are equally wide. */}
            <div className="border-border-subtle space-y-6 @3xl:-ml-px @3xl:border-l @3xl:pl-14">
              <div>
                <Label htmlFor={id + "coordinator"} className="mb-2">
                  Coordinator model
                </Label>
                <CoordinatorModelField
                  id={id + "coordinator"}
                  lists={lists}
                  value={coordinatorModel}
                  placeholder={reading ? "Reading models…" : "Choose a model"}
                  onChange={setCoordinator}
                />
              </div>
              <div>
                <div className={labelRow}>
                  <p id={id + "workers"} className="shrink-0 text-sm leading-none font-medium">
                    Worker models
                  </p>
                  {!workerModels.length && !reading && (
                    <span className={note}>Choose at least one.</span>
                  )}
                </div>
                <WorkerModels
                  labelledBy={id + "workers"}
                  lists={lists}
                  selected={workerModels}
                  onChange={setWorkers}
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-3">
                {create.error && (
                  <p role="alert" className="text-destructive min-w-0 flex-1 text-xs wrap-anywhere">
                    {getErrorMessage(create.error)}
                  </p>
                )}
                <Button
                  type="submit"
                  disabled={
                    create.isPending || !repoId || !coordinatorModel || workerModels.length === 0
                  }
                  className="self-start pointer-coarse:h-11"
                >
                  {create.isPending ? "Creating…" : "Create board"}
                </Button>
              </div>
            </div>
          </div>
        </form>
      </div>
    </SidebarInset>
  );
}
