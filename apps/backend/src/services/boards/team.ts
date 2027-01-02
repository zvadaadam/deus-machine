import { OperatorError, type SessionCaller, type StartInput } from "@zvada/agent-server/operator";
import { harnessNamed, parseModelValue } from "@shared/models";
import { coordinatorState } from "./coordinator";
import { boardForChat } from "./store";

/** The board this chat coordinates, its model while the chat runs that agent, and its worker choices. */
export function coordinatorTeam({ sessionId }: SessionCaller) {
  const board = coordinatorState(sessionId) === "ready" ? boardForChat(sessionId) : undefined;
  if (!board) return;
  return {
    board,
    model: board.model ? parseModelValue(board.model)?.model : undefined,
    workers: (JSON.parse(board.worker_models) as string[]).map((value) => parseModelValue(value)!),
  };
}

type Team = NonNullable<ReturnType<typeof coordinatorTeam>>;

function choices(team: Team) {
  return team.workers
    .map(({ harness, model }) => JSON.stringify({ agent: harness, model }))
    .join(", ");
}

export function coordinatorNote(caller: SessionCaller) {
  if (coordinatorState(caller.sessionId) !== "ready") return;
  const team = coordinatorTeam(caller);
  if (!team)
    return "This coordinator workspace has no board, so report in this chat. The person makes a board with New board.";
  return `You coordinate board ${JSON.stringify(team.board.name)}. For each start_session choose one pair from ${choices(team)}.`;
}

/** What the person wants of this chat's coordinator, for its turn's note. Undefined without a board. */
export function boardInstructions(sessionId: string) {
  const words = boardForChat(sessionId)?.instructions;
  return (
    words &&
    `The person's instructions for your board. Follow them on every task, over your coordinator rules where the two differ.\n${words}`
  );
}

/** An omitted choice uses the first matching pair. Never substitute for an explicit choice. */
export function workerModel(team: Team | undefined, input: StartInput) {
  if (!team) return;
  const selected = team.workers.find(
    ({ harness, model }) =>
      (!input.harness || harnessNamed(input.harness) === harness) &&
      (!input.model || input.model === model)
  );
  if (!selected)
    throw new OperatorError(
      "invalid_input",
      "start_session: choose a worker from this board: " + choices(team) + ". Nothing was started."
    );
  return selected;
}
