import type { HostToolSource } from "@zvada/agent-server/core";
import { DEUS_TOOLS_SERVER } from "@shared/mcp-servers";
import { operatorTools } from "./operator";
import { boardSource } from "./boards/tools";
import { botTools } from "./bots";

export function sessionTools(sessionId: string) {
  const bots = botTools(sessionId);
  const board = boardSource(sessionId);
  const operator = operatorTools(joinSources(board, bots.source), bots.botChat);
  return {
    instructions: operator.instructions ?? "",
    namesItself: !!board,
    botInstructions: bots.instructions,
    ...(bots.directories && { directories: bots.directories }),
    compose(base: HostToolSource): HostToolSource {
      // The operator's words reach the agent through the turn's instructions, not the server's.
      const { tools, call } = joinSources(operator, base)!;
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
