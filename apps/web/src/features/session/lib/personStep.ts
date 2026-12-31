// Read the target of a step from its call, even when the harness gives no result text.
// A failed app call names a candidate. Only the app's own account can confirm it.
import { appServerName, DEUS_TOOLS_SERVER, toolCardInput } from "@shared/mcp-servers";
import { LOCAL_HARNESSES, knownHarness } from "@shared/harnesses";
import { PERSON_STEP, PersonStepSchema, type PersonStep } from "@shared/person-step";
import type { Part, ToolPart, UnknownPart } from "@shared/protocol-types";
import type { AppView } from "@shared/integrations/types";

export function requestedStep(part: ToolPart): PersonStep | undefined {
  if (
    part.mcp?.server === DEUS_TOOLS_SERVER &&
    part.mcp.tool === PERSON_STEP &&
    part.state.status === "completed"
  )
    return PersonStepSchema.safeParse(toolCardInput(part)).data;
  return undefined;
}

export function failedServer(part: Part | UnknownPart) {
  if ("raw" in part || part.type !== "tool") return undefined;
  if (
    part.state.status === "failed" &&
    !part.state.closure &&
    part.mcp?.server !== DEUS_TOOLS_SERVER
  )
    return part.mcp?.server;
  return undefined;
}

export function failedApp(apps: AppView[], server: string, harness?: string, answered = false) {
  const agent = knownHarness(harness);
  const candidates = agent ? [agent] : LOCAL_HARNESSES;
  return apps.find(
    ({ app, source, readiness }) =>
      source === "catalog" &&
      (answered || readiness === "needs_connection" || readiness === "needs_reauth") &&
      candidates.some((id) => appServerName(app.id, id) === server)
  );
}
