import { getHostRuntimeKey } from "../../shared/lib/cli-path";
import { prepareAgentClis } from "./agent-clis";

const runtimeKey = getHostRuntimeKey();
if (!runtimeKey) {
  console.warn(
    `[dev] Unsupported platform for bundled agent CLI staging: ${process.platform}-${process.arch}`
  );
  process.exit(0);
}

await prepareAgentClis({ runtimeKeys: [runtimeKey] });
