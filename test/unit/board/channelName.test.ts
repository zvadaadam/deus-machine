import { expect, it } from "vitest";
import { boardDeliveryText, channelName, isBoardDeliveryText } from "@shared/boards";

it.each([
  ["alpha + beta files", "alpha-beta-files"],
  ["#  Release 0.3.29", "release-0-3-29"],
  ["Remote release", "remote-release"],
  ["snake_case stays", "snake_case-stays"],
  ["  --Ship it!--  ", "ship-it"],
  ["Résumé Überblick", "résumé-überblick"],
  ["リリース 準備", "リリース-準備"],
  ["रिलीज़ नोट्स", "रिलीज़-नोट्स"],
  ["🚀 Launch", "launch"],
  ["  🚀🎉  ", "🚀🎉"],
  ["❤️", "❤️"],
  ["❤️ Release", "release"],
])("channel of %j is %j", (name, channel) => {
  expect(channelName(name)).toBe(channel);
});

it("recognises the text a board delivery sends, and not the person's own words", () => {
  const delivered = boardDeliveryText(
    "release",
    "thread 3 “Ready”",
    "Notes: [r.md](.context/r.md)"
  );
  expect(delivered).toMatch(/^From #release · thread 3 “Ready”\n/);
  expect(delivered.endsWith("\n\nNotes: [r.md](.context/r.md)")).toBe(true);
  expect(isBoardDeliveryText(delivered)).toBe(true);
  expect(isBoardDeliveryText(boardDeliveryText("🚀🎉", "thread 1", "Go"))).toBe(true);
  // A post of pictures alone has an empty body; its pictures travel as image parts beside this text.
  expect(isBoardDeliveryText(boardDeliveryText("release", "thread 4", ""))).toBe(true);
  // A suffix after the thread (board tags adds " · about workspace <ref>") is still a delivery.
  expect(isBoardDeliveryText("From #release · thread 3 · about workspace mars\n\nShip")).toBe(true);
  expect(isBoardDeliveryText("From #release, thread 3: ship it")).toBe(false);
  expect(isBoardDeliveryText("[r.md](.context/r.md)")).toBe(false);
  expect(isBoardDeliveryText("Quote:\nFrom #release · thread 3\n\nShip")).toBe(false);
});
