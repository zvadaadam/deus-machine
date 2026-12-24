import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "@shared/schema";
import { BOARD_TEXT_MAX_BYTES } from "@shared/boards";
import {
  boardAttachmentText as boardAttachmentTextOp,
  postBoardMessage as postBoardMessageOp,
} from "@shared/api/boards";
import {
  PASTE_INLINE_MAX_BYTES,
  classifyPastedText,
  serializePastedTextTag,
} from "@shared/pasted-text";
import { insertBoard, operations } from "../../helpers";

const mocks = vi.hoisted(() => ({
  sendOrQueue: vi.fn(),
  isSendPending: vi.fn(() => false),
  requireUnusedTurn: vi.fn(),
  continuedSettings: vi.fn(() => ({ agentHarness: "claude-code" as const, model: "sonnet" })),
  continuedPermissionMode: vi.fn(() => undefined),
}));

let db!: Database.Database;
let dbFile = ":memory:";

vi.mock("../../../src/lib/database", () => ({
  getDatabase: () => db,
  canonicalDatabaseFile: () => dbFile,
}));

vi.mock("../../../src/services/agent/queue", () => ({
  sendOrQueue: mocks.sendOrQueue,
  isSendPending: mocks.isSendPending,
}));

vi.mock("../../../src/services/agent/turns", () => ({
  requireUnusedTurn: mocks.requireUnusedTurn,
}));

vi.mock("../../../src/services/agent/turn-settings", () => ({
  continuedSettings: mocks.continuedSettings,
  continuedPermissionMode: mocks.continuedPermissionMode,
}));

import boardsApi from "../../../src/api/boards";
import { ValidationError } from "../../../src/lib/errors";
import {
  attachmentImageParts,
  readBoardAttachmentText,
  withAttachments,
} from "../../../src/services/boards/attachments";
import * as store from "../../../src/services/boards/store";
import { boardSource } from "../../../src/services/boards/tools";
import {
  dryRunMaterializeAgentInput,
  materializeLocalChatPastedTexts,
} from "../../../src/services/pasted-text";

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(SCHEMA_SQL);
  dbFile = ":memory:";
  db.exec(`
    INSERT INTO repositories (id, name, root_path) VALUES ('r', 'Repo', '/tmp/r');
    INSERT INTO workspaces (id, repository_id, slug, title, role, state)
      VALUES ('w', 'r', 'lead', 'Lead', 'coordinator', 'ready');
    INSERT INTO sessions (id, workspace_id, title, board_tools)
      VALUES ('s', 'w', 'Main', 1);
  `);
  mocks.sendOrQueue.mockReset();
  mocks.sendOrQueue.mockResolvedValue({ turnId: "t" });
});

afterEach(() => {
  db.close();
});

describe("Board pasted-text attachments & coordinator delivery", () => {
  it("validates UTF-8 text limits, allows empty body, stores archivally, and delivers small inline vs large materialized", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "board-pasted-text-"));
    dbFile = path.join(dir, "deus.db");
    const checkout = path.join(dir, ".deus", "lead");
    await mkdir(checkout, { recursive: true });
    db.prepare("UPDATE repositories SET root_path = ? WHERE id = 'r'").run(dir);

    const runBoardOp = operations(boardsApi);
    const board = insertBoard(db, "s", "Ops").id;

    try {
      // Reject empty, NUL bytes, and oversized (> 2 MiB) text attachments
      await expect(
        withAttachments({ texts: [{ content: "" }] }, (files) =>
          store.savePost(
            board,
            { body: "bad" },
            { kind: "person", postId: crypto.randomUUID() },
            files
          )
        )
      ).rejects.toThrow(ValidationError);

      await expect(
        withAttachments({ texts: [{ content: "abc\0def" }] }, (files) =>
          store.savePost(
            board,
            { body: "bad" },
            { kind: "person", postId: crypto.randomUUID() },
            files
          )
        )
      ).rejects.toThrow(ValidationError);

      await expect(
        withAttachments({ texts: [{ content: "x".repeat(BOARD_TEXT_MAX_BYTES + 16) }] }, (files) =>
          store.savePost(
            board,
            { body: "bad" },
            { kind: "person", postId: crypto.randomUUID() },
            files
          )
        )
      ).rejects.toThrow(ValidationError);

      // 1. Small paste (<= 4 KB) with EMPTY body — succeeds and delivers inline to coordinator
      const smallLog = [
        "2026-12-11T10:00:00Z ERROR Worker crashed on invoice #42",
        ...Array.from({ length: 18 }, (_, i) => `    at step${i} (src/worker.ts:${i + 10}:3)`),
      ].join("\n");
      expect(Buffer.byteLength(smallLog, "utf8")).toBeLessThanOrEqual(PASTE_INLINE_MAX_BYTES);

      const postId1 = crypto.randomUUID();
      await runBoardOp(postBoardMessageOp, {
        boardId: board,
        postId: postId1,
        body: "",
        texts: [{ content: smallLog }],
      });

      const saved1 = store.getPost(board, 1);
      expect(saved1.body).toBe("");
      expect(saved1.attachments).toHaveLength(1);
      const att1 = saved1.attachments![0]!;
      expect(att1.mimeType).toBe("text/plain");
      expect(att1.textKind).toBe("LOG");
      expect(att1.lineCount).toBe(19);
      expect(att1.sizeBytes).toBe(Buffer.byteLength(smallLog, "utf8"));

      // Image parts helper ignores text/plain attachments
      expect(await attachmentImageParts(saved1.attachments!)).toEqual([]);

      // Lazy retrieval via boardAttachmentText works
      const fetched1 = await runBoardOp(boardAttachmentTextOp, {
        boardId: board,
        attachmentId: att1.id,
      });
      expect(fetched1).toEqual({
        id: att1.id,
        name: att1.name,
        title: att1.name,
        content: smallLog,
        sizeBytes: Buffer.byteLength(smallLog, "utf8"),
      });

      // Wait a tick for async fire-and-forget deliverSavedPost
      await vi.waitFor(() => expect(mocks.sendOrQueue).toHaveBeenCalledTimes(1));
      const delivered1 = mocks.sendOrQueue.mock.calls[0]![0].content as string;
      expect(delivered1).toContain("From #ops · thread 1");
      expect(delivered1).toContain("ERROR Worker crashed on invoice #42");
      expect(delivered1).not.toContain(".context/pastes/");

      // 2. Large single-line minified JSON (> 4 KB) — materialized to <coordinator>/.context/pastes/
      const largeJson = JSON.stringify({
        service: "billing",
        events: Array.from({ length: 220 }, (_, i) => ({
          id: i,
          message: `event-payload-record-${i}-with-extra-data`,
        })),
      });
      expect(Buffer.byteLength(largeJson, "utf8")).toBeGreaterThan(PASTE_INLINE_MAX_BYTES);

      const postId2 = crypto.randomUUID();
      await runBoardOp(postBoardMessageOp, {
        boardId: board,
        postId: postId2,
        body: "Investigate this payload",
        texts: [{ content: largeJson }],
      });

      await vi.waitFor(() => expect(mocks.sendOrQueue).toHaveBeenCalledTimes(2));
      const delivered2 = mocks.sendOrQueue.mock.calls[1]![0].content as string;
      expect(delivered2).toContain("Investigate this payload");
      const match = /`(\.context\/pastes\/[^`]+\.txt)`/.exec(delivered2);
      expect(match).not.toBeNull();
      const relPath = match![1]!;
      // Delivered prompt stays compact (bounded preview, not the full > 10 KB minified line!)
      expect(delivered2.length).toBeLessThan(3500);
      expect(delivered2).toContain("truncated; read full file");

      // Materialized file on disk holds the exact full JSON
      const onDisk = await readFile(path.join(checkout, relPath), "utf8");
      expect(onDisk).toBe(largeJson);

      // Archival-safe: even after removing the materialized worktree copy, boardAttachmentText reads the archival blob
      await rm(path.join(checkout, relPath));
      const saved2 = store.getPost(board, 2);
      const att2 = saved2.attachments![0]!;
      expect(att2.textKind).toBe("JSON");
      const fetched2 = await readBoardAttachmentText(board, att2.id);
      expect(fetched2.content).toBe(largeJson);

      // 3. When no local checkout exists, delivery points the agent to read_board(attachment), which paginates full content
      await rm(checkout, { recursive: true, force: true });
      const postId3 = crypto.randomUUID();
      await runBoardOp(postBoardMessageOp, {
        boardId: board,
        postId: postId3,
        body: "Read via board tool",
        texts: [{ content: largeJson }],
      });

      await vi.waitFor(() => expect(mocks.sendOrQueue).toHaveBeenCalledTimes(3));
      const saved3 = store.getPost(board, 3);
      const att3 = saved3.attachments![0]!;
      const delivered3 = mocks.sendOrQueue.mock.calls[2]![0].content as string;
      expect(delivered3).toContain(`attachment: "${att3.id}"`);
      expect(delivered3).toContain("read_board");

      // Another chat of the board's workspace, which took none of these posts.
      db.exec("INSERT INTO sessions (id, workspace_id, board_tools) VALUES ('reader', 'w', 1)");
      const source = boardSource("reader")!;
      const callBoard = async (args: Record<string, unknown>) => {
        const res = await source.call(
          "read_board",
          args,
          {
            sessionId: "reader",
            turnId: "t-read",
            harness: "claude-code",
            permissionMode: "bypass_permissions",
          },
          new AbortController().signal
        );
        return JSON.parse(res.content[0]!.type === "text" ? res.content[0]!.text : "{}") as Record<
          string,
          unknown
        >;
      };

      // It finds the paste through its thread, then reads it by the ID found there.
      const { messages } = (await callBoard({ board, thread: 1 })) as {
        messages: { attachments: { id: string }[] }[];
      };
      expect(messages).toMatchObject([
        { seq: 1, body: "", attachments: [{ kind: "LOG", lines: 19 }] },
      ]);
      const found = messages[0]!.attachments[0]!.id;
      expect((await callBoard({ board, attachment: found })).content).toBe(smallLog);

      const chunk1 = await callBoard({ board, attachment: att3.id, limit: 4000 });
      expect(chunk1.content).toBe(largeJson.slice(0, 4000));
      expect(chunk1.next_offset).toBe(4000);
      expect(chunk1.total_chars).toBe(largeJson.length);

      const chunk2 = await callBoard({
        board,
        attachment: att3.id,
        offset: chunk1.next_offset,
        limit: 64_000,
      });
      expect(`${chunk1.content as string}${chunk2.content as string}`).toBe(largeJson);
      expect(chunk2.next_offset).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Local workspace chat pasted-text materialization", () => {
  it("keeps <= 4 KB inline and materializes > 4 KB deterministically to .context/pastes/", async () => {
    const workspaceDir = await mkdtemp(path.join(tmpdir(), "chat-paste-materialize-"));
    try {
      const small = "TypeError: Small error\n" + "    at a (f.ts:1)\n".repeat(16);
      const smallTag = serializePastedTextTag({ ...classifyPastedText(small), content: small });
      const smallMsg = `${smallTag}\n\nFix small`;

      expect(await materializeLocalChatPastedTexts(smallMsg, workspaceDir)).toBe(smallMsg);
      expect(dryRunMaterializeAgentInput(smallMsg)).toBe(smallMsg);

      const big = [
        "TypeError: Giant stack failure",
        ...Array.from(
          { length: 300 },
          (_, i) => `    at frame${i} (src/engine/step-${i}.ts:${i}:12)`
        ),
      ].join("\n");
      expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(PASTE_INLINE_MAX_BYTES);
      const bigTag = serializePastedTextTag({ ...classifyPastedText(big), content: big });
      const bigMsg = `${bigTag}\n\nFix big`;

      const materialized = await materializeLocalChatPastedTexts(bigMsg, workspaceDir);
      expect(materialized).not.toBe(bigMsg);
      expect(materialized.length).toBeLessThan(3000);
      expect(materialized).toContain('truncated="true"');
      expect(materialized).toContain('path=".context/pastes/');
      expect(materialized).toContain("Fix big");

      // Deterministic dry-run matches materialized string byte-for-byte (for turns.ts matchesEcho)
      expect(dryRunMaterializeAgentInput(bigMsg)).toBe(materialized);

      const relPathMatch = /path="(\.context\/pastes\/[^"]+)"/.exec(materialized);
      expect(relPathMatch).not.toBeNull();
      const onDisk = await readFile(path.join(workspaceDir, relPathMatch![1]!), "utf8");
      expect(onDisk).toBe(big);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });
});
