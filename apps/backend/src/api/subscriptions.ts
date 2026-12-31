import * as api from "@shared/api/subscriptions";
import { getSubscriptions, isConnected } from "../services/agent/service";
import { continueOnSubscription } from "../services/agent/queue";
import { handle } from "./registry";

export default [
  handle(api.subscriptions, () => (isConnected() ? getSubscriptions().snapshot() : [])),
  handle(api.addSubscription, ({ harness }) => getSubscriptions().add(harness)),
  handle(api.reconnectSubscription, ({ id }) => getSubscriptions().reconnect(id)),
  handle(api.updateSubscription, (input) => getSubscriptions().update(input)),
  handle(api.removeSubscription, ({ id }) => getSubscriptions().remove(id)),
  handle(api.refreshSubscriptions, () => getSubscriptions().refresh()),
  handle(api.continueOnSubscription, ({ sessionId, id, turnId }) =>
    continueOnSubscription(sessionId, id, turnId)
  ),
];
