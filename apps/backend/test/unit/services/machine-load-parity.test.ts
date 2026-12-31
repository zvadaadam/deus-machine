// Exercise the real OS bindings on Node and on the desktop's Bun runtime.
// The pressure can change at any time. Check the signals, never a particular grade.
import { expect, it } from "vitest";
import { readMachineLoad } from "../../../src/services/machine-load";

it("reads CPU time, macOS pressure and free space on the home volume", async () => {
  const load = await readMachineLoad({ includeDisk: true });
  if (process.platform !== "darwin") {
    expect(load).toEqual({});
    return;
  }
  expect(load.cpu?.perCore).toBeGreaterThanOrEqual(0);
  expect(load.cpu?.idle).toBeGreaterThanOrEqual(0);
  expect(load.cpu?.idle).toBeLessThanOrEqual(1);
  expect([1, 2, 4]).toContain(load.memory?.level);
  expect(load.disk?.total).toBeGreaterThan(0);
  expect(load.disk?.free).toBeGreaterThanOrEqual(0);
});
