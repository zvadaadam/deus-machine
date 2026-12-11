// backend/src/lib/clone-address.ts
// Re-exports the shared clone address parser and adds the local default folder helper.

import os from "node:os";
import path from "node:path";

export {
  CLONE_REFUSALS,
  parseCloneAddress,
  repositoryKey,
  type CloneAddress,
  type ParsedCloneAddress,
} from "@shared/clone-address";

/** Where the app's "Clone from GitHub" puts a repository by default: `~/Developer/<name>`. */
export function projectsFolder(): string {
  return path.join(os.homedir(), "Developer");
}
