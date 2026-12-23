import { OperatorError, type SessionCaller, type StartInput } from "@zvada/agent-server/operator";
import { harnessNamed, parseModelValue } from "@shared/models";
import { coordinatorState } from "./coordinator";
import { boardsForChat, deliverySource } from "./store";

/** A delivery identifies its exact board. In a direct chat or a wake, never guess between boards. */
export function coordinatorTeam({ sessionId, turnId }: SessionCaller) {
  if (coordinatorState(sessionId) !== "ready") return;
  const boards = boardsForChat(sessionId, deliverySource(sessionId, turnId)?.board);
  const board = boards.length === 1 ? boards[0] : undefined;
  const models = board?.worker_models ? (JSON.parse(board.worker_models) as string[]) : [];
  return {
    board,
    model: board?.model ? parseModelValue(board.model)?.model : undefined,
    several: boards.length > 1,
    workers: models.map((value) => parseModelValue(value)!),
  };
}

type Team = NonNullable<ReturnType<typeof coordinatorTeam>>;

function choices(team: Team) {
  return team.workers
    .map(({ harness, model }) => JSON.stringify({ agent: harness, model }))
    .join(", ");
}

export function coordinatorNote(caller: SessionCaller) {
  const team = coordinatorTeam(caller);
  if (!team) return;
  if (!team.board)
    return team.several
      ? "You coordinate several boards. Outside a board delivery, pass board to the board tools; a worker you start there is on no board."
      : "This coordinator workspace has no board, so report in this chat. The person makes a board with New board.";
  const name = JSON.stringify(team.board.name);
  const models = team.workers.length
    ? " For each start_session choose one pair from " + choices(team) + "."
    : "";
  return `You coordinate board ${name} (id ${team.board.id}).${models}`;
}

/** An omitted choice uses the first matching pair. Never substitute for an explicit choice. */
export function workerModel(team: Team | undefined, input: StartInput) {
  if (!team?.workers.length) return;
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
