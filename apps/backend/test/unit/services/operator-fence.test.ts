// Only features built on session tools may import them through their entry point. The host reads
// rows and calls services. This checks literal relative imports and SQL in direct database calls.
// Aliases, computed paths, assembled SQL and writes behind wrappers can escape this check.

import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const src = path.resolve(__dirname, "../../../src");
const feature = "services/operator";
/** The transport that carries MCP, a chat's own tools, and the two features built from them. */
const mayUse = /^(api\/assistants|services\/(session-tools|boards\/[\w-]+|bots\/[\w-]+))\.ts$/;
/** Where connections live. The tools get their caller and its signal handed to them. */
const transport =
  /^(app|server|routes\/.+|services\/(ws\.service|streams|session-tools|relay[\w.-]*|remote-auth\.service))$/;

const inside = (module: string) => module === feature || module.startsWith(`${feature}/`);

function method(call: ts.Expression) {
  if (ts.isPropertyAccessExpression(call)) return call.name.text;
  if (ts.isElementAccessExpression(call) && ts.isStringLiteralLike(call.argumentExpression))
    return call.argumentExpression.text;
  return "";
}

function faults(file: string, source: string): string[] {
  // A backslash can hide part of a specifier, including a line continuation.
  const host = inside(file);
  if (!host && !source.includes("operator") && !source.includes("\\")) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (node: ts.Node, why: string) =>
    found.push(
      `${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1} ${why}`
    );
  function imported(node: ts.Node, specifier: string) {
    if (!specifier.startsWith(".")) return;
    const module = path.posix
      .normalize(path.posix.join(path.posix.dirname(file), specifier))
      .replace(/(\/index)?(\.[jt]s)?$/, "");
    if (host) {
      if (transport.test(module)) report(node, `takes from the transport (${module})`);
    } else if (inside(module)) {
      if (!mayUse.test(file)) report(node, "stands on the session tools");
      else if (module !== feature) report(node, `goes past the door (${module})`);
    }
  }
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node)) {
      const { parent } = node;
      if (
        ts.isImportDeclaration(parent) ||
        ts.isExportDeclaration(parent) ||
        ts.isExternalModuleReference(parent) ||
        (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) ||
        (ts.isCallExpression(parent) &&
          parent.arguments[0] === node &&
          (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(parent.expression) && parent.expression.text === "require")))
      )
        imported(node, node.text);
    }
    // Like workspace-lifecycle-fence, inspect SQL arguments, not prose or bound values.
    if (host && ts.isCallExpression(node) && node.arguments[0]) {
      const call = node.expression;
      const arg = node.arguments[0];
      const receiver =
        ts.isPropertyAccessExpression(call) || ts.isElementAccessExpression(call)
          ? call.expression
          : undefined;
      const prepared =
        receiver &&
        ts.isCallExpression(receiver) &&
        ["prepare", "query"].includes(method(receiver.expression));
      const name = method(call);
      if (["prepare", "query", "exec"].includes(name) || (name === "run" && !prepared)) {
        const sql = ts.isStringLiteralLike(arg)
          ? arg.text
          : ts.isTemplateExpression(arg)
            ? arg.head.text + arg.templateSpans.map((span) => "?" + span.literal.text).join("")
            : "";
        if (
          /\b(insert\s+(or\s+\w+\s+)?into|replace\s+into|delete\s+from|update\s+(or\s+\w+\s+)?\S+\s+set)\b/i.test(
            sql
          )
        )
          report(arg, "changes a row itself");
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return found;
}

it("names each way across the line", () => {
  const host = `${feature}/host.ts`;
  expect([
    ...faults("services/agent/turns.ts", 'import { limitNote } from "../operator";'),
    ...faults("api/sessions.ts", 'const o = await import("../services/operator/index");'),
    ...faults("services/bots/asks.ts", 'import type { Who } from "../operator/host";'),
    ...faults("services/bots/asks.ts", 'import { clip } from "../operator";'),
    ...faults(host, 'import { getConnection } from "../ws.service";\nimport "../agent/turns";'),
    ...faults(host, "db.prepare(`UPDATE sessions SET is_hidden = 1 WHERE id = ${id}`);"),
    ...faults(host, 'say("delete from the list"); db.prepare("SELECT ?").run("delete from");'),
    ...faults(host, 'db.exec(`UPDATE "sessions" SET title = NULL`);'),
    ...faults("api/repos.ts", 'require("../services/oper\\u0061tor");'),
    ...faults("api/files.ts", "import(`../services/operator`);"),
  ]).toEqual([
    "services/agent/turns.ts:1 stands on the session tools",
    "api/sessions.ts:1 stands on the session tools",
    "services/bots/asks.ts:1 goes past the door (services/operator/host)",
    "services/operator/host.ts:1 takes from the transport (services/ws.service)",
    "services/operator/host.ts:1 changes a row itself",
    "services/operator/host.ts:1 changes a row itself",
    "api/repos.ts:1 stands on the session tools",
    "api/files.ts:1 stands on the session tools",
  ]);
});

it("keeps the session tools standing on the app, never the app on them", { timeout: 30000 }, () => {
  const files = globSync("**/*.ts", { cwd: src }).map((file) => file.split(path.sep).join("/"));
  expect(files).toContain(`${feature}/host.ts`);
  expect(files.flatMap((file) => faults(file, readFileSync(path.join(src, file), "utf8")))).toEqual(
    []
  );
});
