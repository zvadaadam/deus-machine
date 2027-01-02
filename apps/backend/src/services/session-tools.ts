import type { HostToolSource } from "@zvada/agent-server/core";
import { PERSON_STEP } from "@shared/person-step";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import { operatorTools } from "./operator";
import { boardInstructions } from "./boards/team";
import { boardSource } from "./boards/tools";
import { botTools } from "./bots";

const STEP_INSTRUCTION =
  'For a GitHub sign-in, a missing app tool or an agent needing sign-in or installation, call `PersonStep` ({"step":"github"}, {"step":"app","app":"linear"} or {"step":"agent","agent":"codex-app-server"}). Do not run a login or give directions. If shown, end your turn. Sub-agents report the need to their parent instead.\n';

export function sessionTools(sessionId: string) {
  const bots = botTools(sessionId);
  const board = boardSource(sessionId);
  const operator = operatorTools(joinSources(board, bots.source), bots.botChat);
  return {
    instructions: (bots.botChat ? "" : STEP_INSTRUCTION) + (operator.instructions ?? ""),
    namesItself: !!board,
    botInstructions: bots.instructions,
    boardInstructions: board && boardInstructions(sessionId),
    ...(bots.directories && { directories: bots.directories }),
    compose(base: HostToolSource): HostToolSource {
      // The operator's words reach the agent through the turn's instructions, not the server's.
      const own = bots.botChat
        ? { ...base, tools: base.tools.filter((tool) => tool.name !== PERSON_STEP) }
        : base;
      const { tools, call } = joinSources(operator, own)!;
      return { ...base, name: DEUS_TOOLS_SERVER, tools, call };
    },
  };
}

/** Sources as one: their tools and words together, each call to its own; a name twice is refused. */
export function joinSources(...given: (HostToolSource | undefined)[]): HostToolSource | undefined {
  const sources = given.filter((source): source is HostToolSource => !!source);
  if (sources.length < 2) return sources[0];
  const owner = new Map<string, HostToolSource>();
  for (const source of sources)
    for (const { name } of source.tools) {
      if (owner.has(name)) throw new Error(`Duplicate chat tool: ${name}`);
      owner.set(name, source);
    }
  const instructions = sources
    .map((source) => source.instructions)
    .filter(Boolean)
    .join("\n\n");
  return {
    name: sources[0]!.name,
    tools: sources.flatMap((source) => source.tools),
    ...(instructions && { instructions }),
    call(name, args, caller, signal) {
      return (owner.get(name) ?? sources[0]!).call(name, args, caller, signal);
    },
  };
}
