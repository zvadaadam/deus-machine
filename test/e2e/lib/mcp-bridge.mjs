// Minimal local Streamable HTTP MCP bridge over a running backend's socket.
// Calls arrive as this computer (window), not as a remote assistant.
import { once } from "node:events";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { connectBackend } from "./operations.mjs";

export async function startMcpBridge(backendUrl, { timeoutMs = 120_000 } = {}) {
  const backend = await connectBackend(backendUrl, { timeoutMs });
  const server = createServer(async (req, res) => {
    const reply = (status, body, headers = {}) => {
      res.writeHead(
        status,
        body === undefined ? headers : { "content-type": "application/json", ...headers }
      );
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname !== "/mcp") return reply(404);
    if (req.method !== "POST") return reply(405, undefined, { allow: "POST" });

    let message;
    try {
      message = JSON.parse((await buffer(req)).toString("utf8"));
    } catch {
      return reply(400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }
    try {
      const answer = await backend.write("agentMcp", { message });
      return answer === null ? reply(202) : reply(200, answer);
    } catch {
      return reply(502);
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    backend.close();
    throw error;
  }
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    async close() {
      backend.close();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}
