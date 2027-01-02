import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBoardModels } from "@/features/board/BoardModels";
import { makeBoard } from "./fixtures";

const { call, refused } = vi.hoisted(() => ({ call: vi.fn(), refused: vi.fn() }));
vi.mock("@/platform/ws/useRuntimeClient", () => ({ useRuntimeClient: () => ({ call }) }));
vi.mock("sonner", () => ({ toast: { error: refused } }));
vi.mock("@/assets/agents", () => ({ getAgentLogo: () => null }));

let root: Root;
let client: QueryClient;
let models: ReturnType<typeof useBoardModels>;
let answers: { resolve: () => void; reject: (error: Error) => void }[];

const board = makeBoard({ id: "b", coordinator_model: "c1", worker_models: ["w1", "w2"] });
function Models() {
  models = useBoardModels(board);
  return null;
}
const render = () =>
  act(async () =>
    root.render(createElement(QueryClientProvider, { client }, createElement(Models)))
  );
/** TanStack tells its readers on a timer of its own, so look again until they have heard. */
const step = async (change: () => void, settled: () => void) => {
  await act(async () => change());
  await vi.waitFor(async () => {
    await act(() => new Promise<void>((done) => setTimeout(done)));
    settled();
  });
};
const shown = () => [models.coordinatorModel, ...models.workerModels];

beforeEach(async () => {
  answers = [];
  refused.mockReset();
  call
    .mockReset()
    .mockImplementation(
      () => new Promise<void>((resolve, reject) => answers.push({ resolve, reject }))
    );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
  client = new QueryClient();
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  await render();
});

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  vi.unstubAllGlobals();
});

it("shows each change at once, and puts back only the one the host refused", async () => {
  await step(
    () => models.save({ workerModels: ["w2"] }),
    () => expect(shown()).toEqual(["c1", "w2"])
  );
  await step(
    () => models.save({ coordinatorModel: "c2" }),
    () => expect(shown()).toEqual(["c2", "w2"])
  );
  // Each says only what it changes, so it undoes nothing another window did.
  expect(call.mock.calls.map(([, change]) => change)).toEqual([
    { boardId: "b", workerModels: ["w2"] },
    { boardId: "b", coordinatorModel: "c2" },
  ]);
  await step(
    () => answers[0]!.reject(new Error("The board is read-only.")),
    () => expect(shown()).toEqual(["c2", "w1", "w2"])
  );
  expect(refused).toHaveBeenCalledOnce();
  expect(refused.mock.lastCall![0]).toBe("The board is read-only.");
});
