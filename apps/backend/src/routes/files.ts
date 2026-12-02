import { Hono, type Context } from "hono";
import fs from "fs";
import path from "node:path";
import { Readable } from "node:stream";
import { SANDBOXED_HTML_HTTP_CSP } from "@shared/boards";
import { ValidationError } from "../lib/errors";
import { fileRange, resolveBrowserFile } from "../services/browser-files";

const app = new Hono();

function fileResponse(method: string, init: ResponseInit, open: () => fs.ReadStream): Response {
  if (method === "HEAD") return new Response(null, init);
  return new Response(Readable.toWeb(open()) as unknown as BodyInit, init);
}

app.get("/workspaces/:id/file-preview", async (c) =>
  serveFile(c, {
    kind: "preview",
    workspaceId: c.req.param("id"),
    path: c.req.query("path") ?? "",
  })
);

app.get("/files/stream", (c) =>
  serveFile(c, { kind: "recording", path: c.req.query("path") ?? "" })
);
app.get("/files/board-attachment", (c) =>
  serveFile(c, { kind: "boardAttachment", path: c.req.query("path") ?? "" })
);

async function serveFile(c: Context, input: Parameters<typeof resolveBrowserFile>[0]) {
  if (input.kind !== "preview" && !input.path)
    throw new ValidationError("path parameter is required");
  const { realPath, type, stat } = await resolveBrowserFile(input);
  const isHtml = type.startsWith("text/html");
  const contentType = isHtml ? "text/html; charset=utf-8" : type;
  if (input.kind === "preview" && !type.startsWith("video/")) {
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(stat.size),
      "Content-Disposition": `inline; filename="${path.basename(realPath).replace(/[^ -~]|["\\]/g, "_")}"`,
      "Cache-Control": "private, max-age=60",
    };
    if (isHtml) headers["Content-Security-Policy"] = SANDBOXED_HTML_HTTP_CSP;
    return fileResponse(c.req.method, { headers }, () => fs.createReadStream(realPath));
  }
  const range = fileRange(stat.size, c.req.method === "GET" ? c.req.header("range") : undefined);
  if (range.status === 416) return new Response(null, { status: 416, headers: range.headers });
  const init = {
    status: range.status,
    headers: {
      ...range.headers,
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
      ...(isHtml && { "Content-Security-Policy": SANDBOXED_HTML_HTTP_CSP }),
    },
  };
  return fileResponse(c.req.method, init, () =>
    range.status === 206
      ? fs.createReadStream(realPath, { start: range.start, end: range.start + range.length - 1 })
      : fs.createReadStream(realPath)
  );
}

export default app;
