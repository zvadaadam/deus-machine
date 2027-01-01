import { z } from "zod";
import type { HostTool, HostToolResult } from "@zvada/agent-server/core";

/** A Deus tool: what the engine shows the agent, and how it runs. */
export interface DeusTool<Context extends unknown[] = []> extends HostTool {
  run(args: Record<string, unknown>, ...context: Context): Promise<HostToolResult>;
}

export function toolInputSchema(schema: z.ZodObject) {
  const { $schema: _draft, ...input } = z.toJSONSchema(schema, { io: "input" });
  return input;
}

/**
 * A tool from its arguments' zod shape: the agent is shown its JSON Schema,
 * and a call's arguments are checked against it before the handler runs.
 */
export function tool<Shape extends z.ZodRawShape, Context extends unknown[] = []>(
  name: string,
  description: string,
  shape: Shape,
  // An MCP result's shape, which the tool modules build loosely: one cast, here.
  handler: (args: z.infer<z.ZodObject<Shape>>, ...context: Context) => Promise<unknown>,
  annotations?: HostTool["annotations"]
): DeusTool<Context> {
  const schema = z.object(shape);
  return {
    name,
    description,
    inputSchema: toolInputSchema(schema),
    annotations,
    run: async (args, ...context) =>
      (await handler(schema.parse(args), ...context)) as HostToolResult,
  };
}
