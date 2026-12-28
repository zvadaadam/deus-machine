/** Answers the operations in `shared/api/assistants.ts`. */

import * as api from "@shared/api/assistants";
import { NotFoundError } from "../lib/errors";
import { listAssistants, removeAssistant, setAssistantAccess } from "../services/assistants";
import { configureLocalApps, localApps, localAppsAddress } from "../services/assistants/local-apps";
import { answerMcp } from "../services/operator";
import { fromThisComputer, handle } from "./registry";

const windowOnly = fromThisComputer("Manage local apps on this computer.");

export default [
  // The operator tools over MCP: the only operation an assistant may ask for
  // (ASSISTANT_OPERATIONS). Each tool call is checked against its access.
  handle(api.agentMcp, ({ message }, ctx) => answerMcp(message, ctx)),

  // Managing assistants: never reached by one.
  handle(api.assistants, () => listAssistants()),
  handle(api.setAssistantAccess, ({ clientId, access }) => {
    if (!setAssistantAccess(clientId, access)) throw new NotFoundError("Assistant not found");
  }),
  handle(api.removeAssistant, ({ clientId }) => {
    if (!removeAssistant(clientId)) throw new NotFoundError("Assistant not found");
  }),

  handle(api.localApps, windowOnly(localApps)),
  handle(api.localAppsAddress, windowOnly(localAppsAddress)),
  handle(api.setLocalAppsAccess, windowOnly(configureLocalApps)),
  handle(
    api.resetLocalAppsAddress,
    windowOnly(() => configureLocalApps("reset"))
  ),
];
