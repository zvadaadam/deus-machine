// backend/src/services/agent/index.ts
// Barrel — re-exports for external consumers.
//
// External code (server.ts, query-engine.ts) imports from "./agent"
// and gets a unified public API without knowing the internal file layout.

export {
  init,
  prepareUsedClis,
  shutdown,
  startTurn,
  stopSession,
  isConnected,
  getLocalAgents,
} from "./service";

export { closeBrowserSession } from "./client";

export { answer as answerToolRequest } from "./tool-relay";
