import path from "node:path";
import type Database from "better-sqlite3";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ADDITIVE_COLUMNS, BACKFILL_SQL, SCHEMA_SQL } from "@shared/schema";
import { openSqliteDatabase } from "../../../src/lib/sqlite";

const backendRoot = path.resolve(__dirname, "../../..");

/**
 * Only files that intentionally open external third-party SQLite databases
 * (Chrome/Arc Cookies DB, VS Code/Cursor state.vscdb) or own the generic
 * SQLite adapter / schema bootstrap DDL.
 */
const EXTERNAL_DB_FILES = new Set([
  "src/services/browser-import.service.ts",
  "src/services/recent-projects.service.ts",
  "src/lib/sqlite.ts",
]);

/** DDL / transaction-control statements in database.ts verified separately. */
const BOOTSTRAP_DB_FILE = "src/lib/database.ts";

const ROW_INTERFACE_TABLES: Record<string, string> = {
  RepositoryRow: "repositories",
  WorkspaceRow: "workspaces",
  SessionRow: "sessions",
  MessageRow: "messages",
  PartRow: "parts",
  CompactionRow: "compactions",
  AutomationRow: "automations",
  AutomationRunRow: "automation_runs",
};

type Env = ReadonlyMap<string, string[]>;

function createBackendProgram() {
  const tsconfigPath = path.join(backendRoot, "tsconfig.json");
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, backendRoot);
  const rootNames = parsed.fileNames.filter((file) => {
    const rel = path.relative(backendRoot, file);
    return !rel.startsWith("test" + path.sep) && rel !== "test";
  });
  return ts.createProgram(rootNames, { ...parsed.options, noEmit: true });
}

function followAlias(
  symbol: ts.Symbol | undefined,
  checker: ts.TypeChecker
): ts.Symbol | undefined {
  if (!symbol) return undefined;
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function cartesian(lists: string[][], limit = 16): string[] {
  let acc = [""];
  for (const list of lists) {
    const next: string[] = [];
    for (const prefix of acc) {
      for (const item of list) {
        next.push(prefix + item);
        if (next.length >= limit) break;
      }
      if (next.length >= limit) break;
    }
    acc = next;
  }
  return acc;
}

function isPlaceholderGenerator(node: ts.Expression): boolean {
  const text = node.getText();
  return (
    /\bplaceholders\b/i.test(text) ||
    /\.map\(\s*\([^)]*\)\s*=>\s*["']\?["']\s*\)\.join\(/.test(text)
  );
}

/** Collect every call expression in a scope targeting a given symbol. */
function findCallsToSymbol(
  root: ts.Node,
  target: ts.Symbol,
  checker: ts.TypeChecker
): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  function visit(n: ts.Node): void {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const sym = followAlias(checker.getSymbolAtLocation(n.expression), checker);
      if (sym === target) calls.push(n);
    }
    ts.forEachChild(n, visit);
  }
  visit(root);
  return calls;
}

/** Resolve an array literal or tuple-filtered/mapped array into concrete string elements. */
function resolveArrayElements(
  node: ts.Expression,
  checker: ts.TypeChecker,
  env: Env,
  seen: Set<ts.Node>
): string[] | null {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return resolveArrayElements(node.expression, checker, env, seen);
  }

  // Literal array (supports spread of mapped tuple arrays like `["kind", "item_id", ...given.map(...)]`)
  if (ts.isArrayLiteralExpression(node)) {
    const out: string[] = [];
    for (const el of node.elements) {
      if (ts.isSpreadElement(el)) {
        const spread = resolveArrayElements(el.expression, checker, env, seen);
        if (!spread) return null;
        out.push(...spread);
      } else {
        const vals = resolveExpr(el, checker, env, seen);
        if (!vals || vals.length === 0) return null;
        out.push(vals[0]!);
      }
    }
    return out;
  }

  // `arr.map(([, column]) => ...)` or `arr.map(() => "?")`
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "map" &&
    node.arguments[0] &&
    ts.isArrowFunction(node.arguments[0])
  ) {
    const fn = node.arguments[0];
    if (ts.isStringLiteralLike(fn.body) && fn.body.text === "?") {
      const source = resolveArrayElements(node.expression.expression, checker, env, seen);
      return source ? source.map(() => "?") : ["?"];
    }
    const tuples = resolveTupleArray(node.expression.expression, checker, seen);
    if (tuples && ts.isExpression(fn.body)) {
      const param = fn.parameters[0]?.name;
      if (param && ts.isArrayBindingPattern(param)) {
        const mapped: string[] = [];
        for (const tuple of tuples) {
          const nextEnv = new Map(env);
          param.elements.forEach((binding, idx) => {
            if (ts.isBindingElement(binding) && ts.isIdentifier(binding.name)) {
              const val = tuple[idx];
              if (val !== undefined) nextEnv.set(binding.name.text, [val]);
            }
          });
          const res = resolveExpr(fn.body, checker, nextEnv, seen);
          if (!res || res.length === 0) return null;
          mapped.push(res[0]!);
        }
        return mapped;
      }
    }
  }

  // Local array variable mutated with `.push(...)` (directly or via a local helper)
  if (ts.isIdentifier(node)) {
    const sym = followAlias(checker.getSymbolAtLocation(node), checker);
    const decl = sym?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
      if (!ts.isArrayLiteralExpression(decl.initializer)) {
        return resolveArrayElements(decl.initializer, checker, env, seen);
      }
      const scope = findEnclosingBlock(decl) ?? decl.getSourceFile();
      const entries: string[] = [];
      for (const el of decl.initializer.elements) {
        if (ts.isSpreadElement(el)) {
          const spread = resolveArrayElements(el.expression, checker, env, seen);
          if (!spread) return null;
          entries.push(...spread);
        } else {
          const vals = resolveExpr(el, checker, env, seen);
          if (!vals || vals.length === 0) return null;
          entries.push(vals[0]!);
        }
      }

      // Collect direct `arr.push(...)` and pushes inside local helper functions called in scope.
      // Fail closed if any pushed expression cannot be resolved so dynamic SQL isn't silently skipped.
      let hasUnresolvedPush = false;
      const helperPushes: Array<{
        helperSym: ts.Symbol;
        fn: ts.FunctionLikeDeclaration;
        arg: ts.Expression;
      }> = [];
      function collectPushes(
        n: ts.Node,
        enclosingFn?: { sym: ts.Symbol; fn: ts.FunctionLikeDeclaration }
      ) {
        let nextFn = enclosingFn;
        if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          n.initializer &&
          (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
        ) {
          const hSym = checker.getSymbolAtLocation(n.name);
          if (hSym) nextFn = { sym: hSym, fn: n.initializer };
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "push" &&
          ts.isIdentifier(n.expression.expression) &&
          followAlias(checker.getSymbolAtLocation(n.expression.expression), checker) === sym
        ) {
          for (const arg of n.arguments) {
            if (nextFn) {
              helperPushes.push({ helperSym: nextFn.sym, fn: nextFn.fn, arg });
            } else {
              const vals = resolveExpr(arg, checker, env, seen);
              if (!vals || vals.length === 0) {
                hasUnresolvedPush = true;
              } else {
                entries.push(vals[0]!);
              }
            }
          }
        }
        ts.forEachChild(n, (child) => collectPushes(child, nextFn));
      }
      collectPushes(scope);
      if (hasUnresolvedPush) return null;

      for (const { helperSym, fn, arg } of helperPushes) {
        for (const call of findCallsToSymbol(scope, helperSym, checker)) {
          const callEnv = new Map(env);
          fn.parameters.forEach((param, idx) => {
            if (ts.isIdentifier(param.name) && call.arguments[idx]) {
              const vals = resolveExpr(call.arguments[idx]!, checker, env, seen);
              if (vals) callEnv.set(param.name.text, vals);
            }
          });
          const vals = resolveExpr(arg, checker, callEnv, seen);
          if (!vals || vals.length === 0) return null;
          entries.push(vals[0]!);
        }
      }
      return entries.length > 0 ? entries : null;
    }
  }

  return null;
}

/** Resolve a const array of tuples (like `WRITE_COLUMNS`) or `.filter(...)` over it. */
function resolveTupleArray(
  node: ts.Expression,
  checker: ts.TypeChecker,
  seen: Set<ts.Node>
): Array<Array<string | undefined>> | null {
  if (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "filter"
  ) {
    return resolveTupleArray(node.expression.expression, checker, seen);
  }
  if (ts.isIdentifier(node)) {
    const sym = followAlias(checker.getSymbolAtLocation(node), checker);
    const decl = sym?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
      return resolveTupleArray(decl.initializer, checker, seen);
    }
  }
  if (ts.isArrayLiteralExpression(node)) {
    const tuples: Array<Array<string | undefined>> = [];
    for (const el of node.elements) {
      if (!ts.isArrayLiteralExpression(el)) return null;
      tuples.push(
        el.elements.map((item) => (ts.isStringLiteralLike(item) ? item.text : undefined))
      );
    }
    return tuples;
  }
  return null;
}

function findEnclosingBlock(node: ts.Node): ts.Node | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur) || ts.isBlock(cur)) return cur;
    cur = cur.parent;
  }
  return undefined;
}

function resolveExpr(
  node: ts.Expression,
  checker: ts.TypeChecker,
  env: Env,
  seen = new Set<ts.Node>()
): string[] | null {
  if (seen.has(node)) return null;
  const nextSeen = new Set(seen);
  nextSeen.add(node);

  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
    return [node.text];
  }
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    return resolveExpr(node.expression, checker, env, nextSeen);
  }
  if (ts.isConditionalExpression(node)) {
    const left = resolveExpr(node.whenTrue, checker, env, nextSeen);
    const right = resolveExpr(node.whenFalse, checker, env, nextSeen);
    if (!left && !right) return null;
    return [...new Set([...(left ?? []), ...(right ?? [])])];
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveExpr(node.left, checker, env, nextSeen);
    const right = resolveExpr(node.right, checker, env, nextSeen);
    if (!left || !right) return null;
    return cartesian([left, right]);
  }
  if (ts.isTemplateExpression(node)) {
    const parts: string[][] = [[node.head.text]];
    for (const span of node.templateSpans) {
      const exprVals = resolveExpr(span.expression, checker, env, nextSeen);
      if (!exprVals) return null;
      parts.push(exprVals, [span.literal.text]);
    }
    return cartesian(parts);
  }
  if (ts.isIdentifier(node)) {
    if (env.has(node.text)) return env.get(node.text)!;
    if (isPlaceholderGenerator(node)) return ["?"];

    const sym = followAlias(checker.getSymbolAtLocation(node), checker);
    const decl = sym?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
      const isConst = Boolean(decl.parent.flags & ts.NodeFlags.Const);
      const initVals = resolveExpr(decl.initializer, checker, env, nextSeen);
      if (isConst) return initVals;
      // Mutable local `let` (e.g., `let stateFilter = ""; if (...) stateFilter = "WHERE ...";`)
      const scope = findEnclosingBlock(decl) ?? decl.getSourceFile();
      const variants = new Set<string>(initVals ?? []);
      function collectAssignments(n: ts.Node) {
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(n.left) &&
          followAlias(checker.getSymbolAtLocation(n.left), checker) === sym
        ) {
          const rhs = resolveExpr(n.right, checker, env, nextSeen);
          if (rhs) for (const v of rhs) variants.add(v);
        }
        ts.forEachChild(n, collectAssignments);
      }
      collectAssignments(scope);
      return variants.size > 0 ? [...variants] : null;
    }
    return null;
  }
  if (ts.isCallExpression(node)) {
    // `arr.join(sep)` — resolve exact element count when possible (needed for `INSERT ... VALUES (...)`)
    if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join") {
      const sepVals = node.arguments[0]
        ? resolveExpr(node.arguments[0], checker, env, nextSeen)
        : [","];
      const elems = resolveArrayElements(node.expression.expression, checker, env, nextSeen);
      if (sepVals && elems) return [elems.join(sepVals[0]!)];
      if (isPlaceholderGenerator(node)) return ["?"];
      return null;
    }

    if (isPlaceholderGenerator(node)) return ["?"];

    // Pure SQL fragment builder function (e.g. `START_RECOVERABLE("workspaces")`, `turnRanAs("?", "?")`, `questionCandidates(...)`)
    if (ts.isIdentifier(node.expression)) {
      const sym = followAlias(checker.getSymbolAtLocation(node.expression), checker);
      const decl = sym?.valueDeclaration;
      let fn: ts.FunctionLikeDeclaration | undefined;
      if (decl && ts.isFunctionDeclaration(decl)) {
        fn = decl;
      } else if (
        decl &&
        ts.isVariableDeclaration(decl) &&
        decl.initializer &&
        (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
      ) {
        fn = decl.initializer;
      }
      if (fn && fn.body) {
        const callEnv = new Map<string, string[]>();
        for (let i = 0; i < fn.parameters.length; i++) {
          const param = fn.parameters[i]!;
          if (!ts.isIdentifier(param.name)) return null;
          const arg = node.arguments[i];
          if (arg) {
            const vals = resolveExpr(arg, checker, env, nextSeen);
            if (!vals) return null;
            callEnv.set(param.name.text, vals);
          } else if (param.initializer) {
            const vals = resolveExpr(param.initializer, checker, env, nextSeen);
            if (!vals) return null;
            callEnv.set(param.name.text, vals);
          } else {
            return null;
          }
        }
        if (ts.isExpression(fn.body)) {
          return resolveExpr(fn.body, checker, callEnv, nextSeen);
        }
        if (ts.isBlock(fn.body)) {
          const returns: string[] = [];
          for (const stmt of fn.body.statements) {
            if (ts.isReturnStatement(stmt) && stmt.expression) {
              const vals = resolveExpr(stmt.expression, checker, callEnv, nextSeen);
              if (vals) returns.push(...vals);
            }
          }
          if (returns.length > 0) return [...new Set(returns)];
        }
      }
    }
  }
  return null;
}

/**
 * If a `.prepare(...)` sits inside a helper function whose string parameter is
 * spliced into the query (like `askRows(where)` or `rows(where = "")`), find
 * every call site of that helper across the program and resolve each caller's
 * concrete argument value so every caller's SQL clause is schema-checked too.
 */
function resolveParameterizedHelperSql(
  callNode: ts.CallExpression,
  arg: ts.Expression,
  program: ts.Program,
  checker: ts.TypeChecker
): string[] | null {
  let fn: ts.FunctionLikeDeclaration | undefined;
  let cur: ts.Node | undefined = callNode.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) || ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      if (cur.parameters.length > 0) {
        fn = cur;
        break;
      }
    }
    cur = cur.parent;
  }
  if (!fn) return null;

  let fnSym: ts.Symbol | undefined;
  if (ts.isFunctionDeclaration(fn) && fn.name) {
    fnSym = checker.getSymbolAtLocation(fn.name);
  } else if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    fnSym = checker.getSymbolAtLocation(fn.parent.name);
  }
  if (!fnSym) return null;

  const variants = new Set<string>();
  const defaultEnv = new Map<string, string[]>();
  let allHaveDefaults = true;
  for (const param of fn.parameters) {
    if (param.dotDotDotToken) continue;
    if (ts.isIdentifier(param.name) && param.initializer) {
      const vals = resolveExpr(param.initializer, checker, new Map());
      if (vals) defaultEnv.set(param.name.text, vals);
      else allHaveDefaults = false;
    } else {
      allHaveDefaults = false;
    }
  }
  if (allHaveDefaults && defaultEnv.size > 0) {
    const defSql = resolveExpr(arg, checker, defaultEnv);
    if (defSql) for (const s of defSql) variants.add(s);
  }

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    for (const call of findCallsToSymbol(sf, fnSym, checker)) {
      const callEnv = new Map<string, string[]>();
      let ok = true;
      for (let i = 0; i < fn.parameters.length; i++) {
        const param = fn.parameters[i]!;
        if (param.dotDotDotToken) break;
        if (!ts.isIdentifier(param.name)) {
          ok = false;
          break;
        }
        const callArg = call.arguments[i];
        if (callArg) {
          const vals = resolveExpr(callArg, checker, new Map());
          if (!vals) {
            ok = false;
            break;
          }
          callEnv.set(param.name.text, vals);
        } else if (param.initializer) {
          const vals = resolveExpr(param.initializer, checker, new Map());
          if (!vals) {
            ok = false;
            break;
          }
          callEnv.set(param.name.text, vals);
        } else {
          ok = false;
          break;
        }
      }
      if (!ok) return null;
      const resolved = resolveExpr(arg, checker, callEnv);
      if (!resolved) return null;
      for (const s of resolved) variants.add(s);
    }
  }
  return variants.size > 0 ? [...variants] : null;
}

function splitSqlStatements(sql: string): string[] {
  const pieces =
    sql.match(
      /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|;|[^;'"`[/-]+|./gs
    ) ?? [];
  const out: string[] = [];
  let current = "";
  for (const piece of [...pieces, ";"]) {
    if (piece !== ";") {
      current += /^(?:--|\/\*)/.test(piece) ? " " : piece;
      continue;
    }
    const trimmed = current.trim();
    current = "";
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function isNonSchemaControlSql(stmt: string): boolean {
  return /^(?:PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|VACUUM)\b/i.test(stmt);
}

interface SqlCheckReport {
  checkedStatements: number;
  failures: string[];
}

function checkSourceFileSql(
  sf: ts.SourceFile,
  program: ts.Program,
  checker: ts.TypeChecker,
  db: Database.Database,
  relativePath: string
): SqlCheckReport {
  let checkedStatements = 0;
  const failures: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const callee = node.expression;
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
          ? callee.argumentExpression.text
          : "";
      const receiver =
        ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
          ? callee.expression
          : undefined;

      if (method === "prepare" || method === "exec" || method === "query") {
        // Ignore RegExp.exec(), child_process.exec(), and Hono req.query()
        const receiverType = receiver
          ? checker.typeToString(checker.getTypeAtLocation(receiver))
          : "";
        const receiverText = receiver ? receiver.getText(sf) : "";
        const isDbReceiver =
          /\bDatabase\b/.test(receiverType) ||
          /db|database|sqlite|conn|fresh|owner/i.test(receiverText);
        const isNonDbCall =
          (method === "exec" && (receiverType === "RegExp" || !isDbReceiver)) ||
          (method === "query" && !isDbReceiver) ||
          (method === "prepare" && !isDbReceiver);
        if (!isNonDbCall) {
          const arg = node.arguments[0]!;
          const line = sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1;
          const variants =
            resolveExpr(arg, checker, new Map()) ??
            resolveParameterizedHelperSql(node, arg, program, checker);

          if (!variants || variants.length === 0) {
            failures.push(
              `${relativePath}:${line} unresolved dynamic SQL: ${arg.getText(sf).replace(/\s+/g, " ").slice(0, 140)}`
            );
          } else {
            for (const variant of variants) {
              for (const stmt of splitSqlStatements(variant)) {
                if (isNonSchemaControlSql(stmt)) continue;
                checkedStatements++;
                try {
                  db.prepare(`EXPLAIN ${stmt}`);
                } catch (err) {
                  const message = err instanceof Error ? err.message : String(err);
                  failures.push(
                    `${relativePath}:${line} SQLite rejected query (${message}): ${stmt.replace(/\s+/g, " ").slice(0, 180)}`
                  );
                }
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { checkedStatements, failures };
}

describe("SQL schema and row-type verification", () => {
  const program = createBackendProgram();

  it("validates SCHEMA_SQL, BACKFILL_SQL, and ADDITIVE_COLUMNS consistency", () => {
    const db = openSqliteDatabase(":memory:");
    try {
      db.exec(SCHEMA_SQL);
      db.exec(BACKFILL_SQL);
      db.exec(SCHEMA_SQL);

      const missingAdditive: string[] = [];
      for (const [table, columns] of Object.entries(ADDITIVE_COLUMNS)) {
        const schemaCols = new Set(
          (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name)
        );
        for (const col of Object.keys(columns)) {
          if (!schemaCols.has(col)) missingAdditive.push(`${table}.${col}`);
        }
      }
      expect(missingAdditive).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("verifies every backend SQL query against shared/schema.ts via SQLite EXPLAIN", () => {
    const db = openSqliteDatabase(":memory:");
    db.exec(SCHEMA_SQL);
    try {
      const checker = program.getTypeChecker();

      let totalChecked = 0;
      const allFailures: string[] = [];

      for (const sf of program.getSourceFiles()) {
        if (sf.isDeclarationFile) continue;
        const rel = path.relative(backendRoot, sf.fileName);
        if (rel.startsWith("..")) continue;
        if (EXTERNAL_DB_FILES.has(rel) || rel === BOOTSTRAP_DB_FILE) continue;

        const report = checkSourceFileSql(sf, program, checker, db, rel);
        totalChecked += report.checkedStatements;
        allFailures.push(...report.failures);
      }

      // Guard against a silent broken scan that inspects 0 statements.
      expect(totalChecked).toBeGreaterThan(200);
      expect(allFailures).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps apps/backend/src/db/types.ts row interfaces in sync with SCHEMA_SQL columns", () => {
    const db = openSqliteDatabase(":memory:");
    db.exec(SCHEMA_SQL);
    try {
      const typesFile = program.getSourceFile(path.join(backendRoot, "src/db/types.ts"));
      expect(typesFile).toBeDefined();

      const drift: string[] = [];
      for (const stmt of typesFile!.statements) {
        if (!ts.isInterfaceDeclaration(stmt)) continue;
        const table = ROW_INTERFACE_TABLES[stmt.name.text];
        if (!table) continue;

        const schemaCols = new Set(
          (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name)
        );
        const interfaceProps = new Set(
          stmt.members.filter(ts.isPropertySignature).map((m) => m.name.getText(typesFile!))
        );

        for (const prop of interfaceProps) {
          if (!schemaCols.has(prop)) {
            drift.push(`${stmt.name.text}.${prop} does not exist on table ${table}`);
          }
        }
        for (const col of schemaCols) {
          if (!interfaceProps.has(col)) {
            drift.push(`table ${table}.${col} is missing from ${stmt.name.text}`);
          }
        }
      }
      expect(drift).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("catches bad columns, bad tables, and opaque dynamic SQL in synthetic examples", () => {
    const db = openSqliteDatabase(":memory:");
    db.exec(SCHEMA_SQL);
    try {
      const virtualPath = path.join(backendRoot, "src/__synthetic_sql_check__.ts");
      const source = [
        "declare const db: { prepare(sql: string): unknown };",
        "declare const builder: { prepare(sql: string): unknown };",
        'builder.prepare("not sql at all"); // non-DB prepare receiver ignored',
        'db.prepare("SELECT id, slug FROM workspaces WHERE id = ?");',
        'db.prepare("SELECT id, workspace_path FROM workspaces"); // bad column',
        'db.prepare("SELECT id FROM nonexistent_table"); // bad table',
        'const cols = ["title = ?"];',
        'cols.push("bogus_col = ?");',
        'db.prepare(`UPDATE workspaces SET ${cols.join(", ")} WHERE id = ?`); // bad dynamic column',
        "declare const opaque: string;",
        "db.prepare(`SELECT * FROM workspaces WHERE ${opaque}`); // opaque sql",
        'const dynamicCols = ["title = ?"];',
        "dynamicCols.push(opaque);",
        'db.prepare(`UPDATE workspaces SET ${dynamicCols.join(", ")} WHERE id = ?`); // unresolved push',
      ].join("\n");

      const host = ts.createCompilerHost({});
      const ast = ts.createSourceFile(virtualPath, source, ts.ScriptTarget.Latest, true);
      const program = ts.createProgram(
        [virtualPath],
        { noLib: true, types: [] },
        {
          ...host,
          getSourceFile: (name) => (name === virtualPath ? ast : undefined),
        }
      );

      const report = checkSourceFileSql(ast, program, program.getTypeChecker(), db, "synthetic.ts");
      expect(report.checkedStatements).toBe(4);
      expect(report.failures).toHaveLength(5);
      expect(report.failures[0]).toContain("no such column: workspace_path");
      expect(report.failures[1]).toContain("no such table: nonexistent_table");
      expect(report.failures[2]).toContain("no such column: bogus_col");
      expect(report.failures[3]).toContain("unresolved dynamic SQL");
      expect(report.failures[4]).toContain("unresolved dynamic SQL");
    } finally {
      db.close();
    }
  });
});
