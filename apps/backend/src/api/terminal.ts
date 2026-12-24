/** Answers the operations in `shared/api/terminal.ts`. */

import * as api from "@shared/api/terminal";
import {
  closeTerminal,
  listTerminals,
  openTerminal,
  showTerminal,
  writeTerminal,
} from "../services/terminals.service";
import { handle } from "./registry";

export default [
  handle(api.terminals, ({ workspaceId }) => listTerminals(workspaceId)),
  handle(api.openTerminal, openTerminal),
  handle(api.showTerminal, showTerminal),
  handle(api.writeTerminal, writeTerminal),
  handle(api.closeTerminal, ({ id }) => closeTerminal(id)),
];
