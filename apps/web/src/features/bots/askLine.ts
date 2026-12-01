// What an asking line says: a chat asks bots ("Asked"); a bot's home goes into workspaces
// ("Went into", with `work_in`). Read from the calls themselves.
import { toolCardName } from "@shared/mcp-servers";
import type { ToolPart } from "@shared/protocol-types";

/** Whether these calls are a bot's home going into workspaces. */
export const sentFromHome = (parts: readonly ToolPart[]) =>
  parts.some((part) => toolCardName(part) === "work_in");

/** The asking line's word: "Asked" bots from a chat, "Went into" workspaces from a bot's home. */
export const askLineWord = (parts: readonly ToolPart[]) =>
  sentFromHome(parts) ? "Went into" : "Asked";
