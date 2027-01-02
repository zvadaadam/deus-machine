import Database from "better-sqlite3";
import { SCHEMA_SQL } from "@shared/schema";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  applyPrStatusSideEffects,
  fetchAndApplyPrStatus,
  schedulePrRefresh,
} from "../../../src/services/pr-snapshot.service";

const { getDatabase, invalidate, getPrStatus } = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  invalidate: vi.fn(),
  getPrStatus: vi.fn(),
}));
vi.mock("../../../src/lib/database", () => ({ getDatabase }));
vi.mock("../../../src/services/query-engine", () => ({ invalidate }));
vi.mock("../../../src/services/gh.service", async (original) => ({
  ...(await original<typeof import("../../../src/services/gh.service")>()),
  getPrStatus,
}));

it("stamps and publishes the first conclusive no-PR result once", () => {
  const db = new Database(":memory:");
  onTestFinished(() => {
    db.close();
  });
  getDatabase.mockReturnValue(db);
  db.exec(SCHEMA_SQL);
  db.exec(
    "INSERT INTO repositories (id, name) VALUES ('r', 'repo'); INSERT INTO workspaces (id, repository_id, slug) VALUES ('w', 'r', 'workspace')"
  );
  const checkedAt = () =>
    db.prepare("SELECT pr_checked_at FROM workspaces WHERE id = 'w'").pluck().get();
  applyPrStatusSideEffects("w", { has_pr: false, conclusive: false, error: null });
  expect(checkedAt()).toBeNull();
  expect(invalidate).not.toHaveBeenCalled();
  const noPr = { has_pr: false, conclusive: true, error: null };
  applyPrStatusSideEffects("w", noPr);
  expect(checkedAt()).toEqual(expect.any(String));
  db.prepare("UPDATE workspaces SET pr_checked_at = 'earlier' WHERE id = 'w'").run();
  applyPrStatusSideEffects("w", noPr);
  expect(checkedAt()).toBe("earlier");
  expect(invalidate).toHaveBeenCalledOnce();
});

it("runs three lookups at a time, whoever asks, and reads each workspace when its place comes", async () => {
  const db = new Database(":memory:");
  onTestFinished(() => {
    db.close();
  });
  getDatabase.mockReturnValue(db);
  db.exec(SCHEMA_SQL);
  db.exec("INSERT INTO repositories (id, name, root_path) VALUES ('r', 'repo', '/repo')");
  const ids = ["a", "b", "c", "put-away", "d", "later"];
  const add = db.prepare("INSERT INTO workspaces (id, repository_id, slug) VALUES (?, 'r', ?)");
  for (const id of ids) add.run(id, id);
  const answers = new Map<string, ReturnType<typeof Promise.withResolvers<object>>>();
  getPrStatus.mockImplementation((folder: string) => {
    const answer = Promise.withResolvers<object>();
    answers.set(folder.replace("/repo/.deus/", ""), answer);
    return answer.promise;
  });
  const noPr = { has_pr: false, conclusive: true, error: null };
  const [a, b, c, putAway, d] = ids.slice(0, 5).map(fetchAndApplyPrStatus);
  schedulePrRefresh("later");
  const asking = (...folders: string[]) =>
    vi.waitFor(() => expect([...answers.keys()]).toEqual(folders));
  await asking("a", "b", "c");
  db.exec("UPDATE workspaces SET state = 'archived' WHERE id = 'put-away'");
  // A failed lookup hands its place on too. The one archived meanwhile is passed over.
  answers.get("b")!.reject(new Error("gh"));
  await expect(b).rejects.toThrow("gh");
  await expect(putAway).resolves.toMatchObject({ has_pr: false, conclusive: false });
  await asking("a", "b", "c", "d");
  for (const id of ["a", "c", "d"]) answers.get(id)!.resolve(noPr);
  await Promise.all([a, c, d]);
  await asking("a", "b", "c", "d", "later");
  answers.get("later")!.resolve(noPr);
});
