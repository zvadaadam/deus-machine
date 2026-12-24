import { LOCAL_HARNESSES } from "./harnesses";
import { defaultModelId, modelValue, pickerModels, type HarnessModels } from "./models";

/** A new board's coordinator, where this computer lists it. The alias follows the newest Fable. */
const COORDINATOR_MODEL = { harness: "claude-code", model: "fable" } as const;

/** What New board starts with: the preferred coordinator when listed, and Codex's first two as workers. */
export function defaultBoardModels(available: readonly HarnessModels[]) {
  const live = available.filter((list) => list.source === "live" && list.models.length);
  const lists = live.length ? live : available;
  const defaults = LOCAL_HARNESSES.flatMap((harness) => {
    const model = defaultModelId(lists, harness);
    return model ? [modelValue(harness, model)] : [];
  });
  const { harness, model } = COORDINATOR_MODEL;
  const preferred = pickerModels(lists, harness).some((row) => row.id === model);
  const codex = pickerModels(lists, "codex-app-server");
  return {
    coordinatorModel: preferred ? modelValue(harness, model) : defaults[0],
    workerModels: codex.length
      ? codex.slice(0, 2).map(({ id }) => modelValue("codex-app-server", id))
      : defaults.slice(0, 1),
  };
}
