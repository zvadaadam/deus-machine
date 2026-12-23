import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@shared/api/terminal";
import { TERMINAL_INPUT_MAX, TERMINAL_MAX } from "@shared/terminal";
import { operations } from "../../helpers";

// What a client's frame may ask of the terminals. What each then does is
// terminals.service.test.ts.

const service = vi.hoisted(() => ({
  listTerminals: vi.fn(() => [{ id: "t1", title: "Terminal 1" }]),
  openTerminal: vi.fn(),
  showTerminal: vi.fn(),
  writeTerminal: vi.fn(),
  closeTerminal: vi.fn(),
}));
vi.mock("../../../src/services/terminals.service", () => service);

import terminalHandlers from "../../../src/api/terminal";

const run = operations(terminalHandlers);
const id = "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
const refusal = { statusCode: 400 };
const colors = {
  ansi: Array(16).fill("#010203"),
  foreground: "#aabbcc",
  background: "#112233",
  cursor: "#445566",
};

beforeEach(() => vi.clearAllMocks());

describe("the terminal operations", () => {
  it("reach the service", async () => {
    expect(await run(api.terminals, { workspaceId: "w1" })).toEqual([
      { id: "t1", title: "Terminal 1" },
    ]);
    expect(service.listTerminals).toHaveBeenCalledExactlyOnceWith("w1");
    const opened = { workspaceId: "w1", id, title: "Dev server", command: "bun run dev" };
    await run(api.openTerminal, opened);
    expect(service.openTerminal.mock.lastCall![0]).toEqual(opened);
    const shown = { id, ...TERMINAL_MAX, colors };
    await run(api.showTerminal, shown);
    expect(service.showTerminal.mock.lastCall![0]).toEqual(shown);
    await run(api.closeTerminal, { id });
    expect(service.closeTerminal).toHaveBeenCalledExactlyOnceWith(id);
  });

  it("refuse a terminal with no id or no workspace", async () => {
    await expect(run(api.openTerminal, { workspaceId: "w1" } as never)).rejects.toMatchObject(
      refusal
    );
    await expect(run(api.openTerminal, { id } as never)).rejects.toMatchObject(refusal);
    // An id shares the tab strip with the ids of other tabs.
    await expect(
      run(api.openTerminal, { workspaceId: "w1", id: "default-new-tab" })
    ).rejects.toMatchObject(refusal);
    expect(service.openTerminal).not.toHaveBeenCalled();
  });

  it("refuse a size no terminal has", async () => {
    for (const size of [
      { cols: 1, rows: 24 },
      { cols: 80, rows: 0 },
      { cols: 80.5, rows: 24 },
      { cols: TERMINAL_MAX.cols + 1, rows: 24 },
      { cols: 80, rows: TERMINAL_MAX.rows + 1 },
    ])
      await expect(run(api.showTerminal, { id, ...size, colors })).rejects.toMatchObject(refusal);
    expect(service.showTerminal).not.toHaveBeenCalled();
  });

  it("refuse colours that are not colours, which a program would be told", async () => {
    for (const wrong of [{ ansi: ["#000000"] }, { background: "oklch(1 0 0)" }])
      await expect(
        run(api.showTerminal, { id, cols: 80, rows: 24, colors: { ...colors, ...wrong } })
      ).rejects.toMatchObject(refusal);
    expect(service.showTerminal).not.toHaveBeenCalled();
  });

  it("limit how much is typed at once", async () => {
    const data = "x".repeat(TERMINAL_INPUT_MAX);
    await run(api.writeTerminal, { id, data });
    expect(service.writeTerminal.mock.lastCall![0]).toEqual({ id, data });
    await expect(run(api.writeTerminal, { id, data: `${data}x` })).rejects.toMatchObject(refusal);
    expect(service.writeTerminal).toHaveBeenCalledOnce();
  });
});
