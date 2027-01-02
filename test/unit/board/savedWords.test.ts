import { act, createElement, type ChangeEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSavedWords } from "@/features/board/savedWords";

const { told } = vi.hoisted(() => ({ told: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: told } }));

let root: Root;
let id = 0;
/** What the board has. */
let saved: string;
let field: ReturnType<typeof useSavedWords>;
let writes: { words: string; accept: () => void; refuse: (error: Error) => void }[];

/** Its functions are new on every render, as a caller's may be. */
function Field() {
  field = useSavedWords({
    id: String(id),
    saved,
    issue: (words) => (words.trim() ? undefined : "Say something"),
    write: (words) => new Promise<void>((accept, refuse) => writes.push({ words, accept, refuse })),
  });
  return null;
}
const client = new QueryClient();
const render = (shown: boolean) =>
  root.render(createElement(QueryClientProvider, { client }, shown && createElement(Field)));

const show = (words = saved) => act(async () => render(!!(saved = words)));
const goAway = () => act(async () => render(false));
const type = (words: string) =>
  act(async () => field.onChange({ target: { value: words } } as ChangeEvent<HTMLInputElement>));
const leave = () => act(async () => field.onBlur());
const edit = async (words: string) => {
  await type(words);
  await leave();
};
/** The host answers write `n`. What it took is on the board before its answer is. */
const answer = (n: number, refusal?: string) =>
  act(async () => {
    if (!refusal) render(!!(saved = writes[n]!.words));
    if (refusal) writes[n]!.refuse(new Error(refusal));
    else writes[n]!.accept();
    await new Promise((done) => setTimeout(done));
  });
const sent = () => writes.map(({ words }) => words);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }));
  told.mockReset();
  writes = [];
  id++;
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 9 }) as Document);
  await show("First");
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("writes once when the person leaves it, and holds the words until the board has them", async () => {
  await leave();
  await type("Second ");
  expect(sent()).toEqual([]);
  await leave();
  await goAway();
  await show();
  expect(sent()).toEqual(["Second"]);
  expect(field).toMatchObject({ value: "Second", problem: undefined });
  await answer(0);
  await show("From another device");
  expect(field.value).toBe("From another device");
});

it("keeps words that cannot be saved, wherever the person goes meanwhile", async () => {
  await edit(" ");
  await goAway();
  await show();
  expect(field).toMatchObject({ value: " ", problem: "Say something" });
  expect(sent()).toEqual([]);
});

it("writes when it is left without a blur, and says on the way back that the words were refused", async () => {
  await type("Second");
  await goAway();
  await answer(0, "The board is busy.");
  expect(told.mock.calls.map(([words]) => words)).toEqual(["The board is busy."]);
  await show();
  await leave();
  expect(field).toMatchObject({ value: "Second", problem: "Not saved." });
  expect(sent()).toEqual(["Second"]);
  await act(async () => field.onFocus());
  expect(field.problem).toBeUndefined();
  await leave();
  expect(sent()).toEqual(["Second", "Second"]);
});

it("goes by how the last of several edits ended", async () => {
  for (const words of ["Second", "Third", "Fourth"]) await edit(words);
  expect(sent()).toEqual(["Second", "Third", "Fourth"]);
  await answer(0);
  await answer(1, "The board is busy.");
  expect(field).toMatchObject({ value: "Fourth", problem: undefined });
  expect(told).not.toHaveBeenCalled();
  await answer(2, "The board is busy.");
  expect(field).toMatchObject({ value: "Fourth", problem: "Not saved." });
});

it("drops a refusal for good once the board has the words", async () => {
  await edit("Second");
  await answer(0, "The answer was lost.");
  await show("Second");
  expect(field).toMatchObject({ value: "Second", problem: undefined });
  await show("Third");
  expect(field).toMatchObject({ value: "Third", problem: undefined });
  // The person can also put back what the board has.
  await edit("Fourth");
  await answer(1, "The board is busy.");
  await edit("Third");
  await answer(2, "The board is busy.");
  expect(field).toMatchObject({ value: "Third", problem: undefined });
});
