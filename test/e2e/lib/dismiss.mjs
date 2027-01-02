/* global document, requestAnimationFrame */
import assert from "node:assert/strict";

/**
 * Closes the open `layer` with one Escape.
 *
 * Radix ranks its layers in a render after one opens or has left. An Escape that falls in between
 * closes nothing, and a script often hits those few milliseconds. So the press waits until every
 * layer has finished opening or leaving and React has rendered.
 */
export async function dismiss(page, layer) {
  await layer.waitFor();
  // `evaluate` would wait without a timeout.
  await page.waitForFunction(async () => {
    // An endless or a scroll-driven animation never finishes.
    const ends = ({ playState, effect }) =>
      playState === "running" && Number.isFinite(effect.getComputedTiming().endTime);
    const moving = document.getAnimations().filter(ends);
    await Promise.allSettled(moving.map((animation) => animation.finished));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return true;
  });
  assert(await layer.isVisible(), "The layer closed before the Escape");
  await page.keyboard.press("Escape");
  await layer.waitFor({ state: "detached" });
}
