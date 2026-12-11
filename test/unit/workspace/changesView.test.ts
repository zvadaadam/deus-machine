import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { preloadFileTree } from "@pierre/trees";
import { useFileTree } from "@pierre/trees/react";
import { FileDiff } from "@pierre/diffs/react";
import type { FileChange, Workspace } from "@/shared/types";
import { ChangesView } from "@/features/workspace/ui/ChangesView";
import { ChangesDiffSection } from "@/features/workspace/ui/ChangesDiffSection";
import { FilesView } from "@/features/workspace/ui/FilesView";
import { workspaceLayoutActions } from "@/features/workspace/store/workspaceLayoutStore";
import { canExpandDiff, parseFileDiff } from "@/features/workspace/lib/parseFileDiff";
import { DiffViewer } from "@/features/workspace/ui/DiffViewer";

function createFakeWindow() {
  return Object.assign(new EventTarget(), {
    HTMLIFrameElement: class {},
    innerWidth: 1280,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

/** Minimal DOM container for mounting components with react-dom/client in Node unit tests. */
function createFakeDom() {
  class FakeNode extends EventTarget {
    nodeType = 1;
    tagName: string;
    nodeName: string;
    childNodes: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    textContent = "";
    ownerDocument: FakeDocument;
    constructor(tag: string, ownerDocument: FakeDocument, nodeType = 1) {
      super();
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.ownerDocument = ownerDocument;
      this.nodeType = nodeType;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    appendChild(child: FakeNode) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: FakeNode, ref: FakeNode | null) {
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
      return child;
    }
    removeChild(child: FakeNode) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    setAttribute(k: string, v: string) {
      this.attributes.set(k, v);
    }
    removeAttribute(k: string) {
      this.attributes.delete(k);
    }
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    }
  }
  class FakeDocument extends EventTarget {
    nodeType = 9;
    createElement(tag: string) {
      return new FakeNode(tag, this, 1);
    }
    createElementNS(_ns: string, tag: string) {
      return new FakeNode(tag, this, 1);
    }
    createTextNode(text: string) {
      const node = new FakeNode("#text", this, 3);
      node.textContent = text;
      return node;
    }
  }
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  return { doc, container };
}

const rename = {
  file: "東京 notes.md",
  previous_path: "old/café.md",
  status: "renamed",
  additions: 1,
  deletions: 0,
} as const;
const expectedOrigin = `renamed from ${rename.previous_path}`;
const changes: FileChange[] = [
  { file: "empty", status: "added", additions: 0, deletions: 0 },
  { file: "appended", status: "modified", additions: 1, deletions: 0 },
  { file: "staged-deletion.txt", status: "deleted", additions: 0, deletions: 0 },
  { file: "unstaged-deletion.txt", status: "deleted", additions: 0, deletions: 1 },
  rename,
];
const workspace = { id: "w", kind: "worktree", state: "ready" } as Workspace;
vi.mock("@/features/file-browser/api/useFiles", () => ({
  useFiles: () => ({
    data: {
      files: ["appended", "empty", "unstaged-deletion.txt", "untouched.md", "東京 notes.md"].map(
        (name) => ({
          type: "file",
          path: name,
          name,
        })
      ),
    },
  }),
}));
vi.mock("@pierre/trees/react", async (importOriginal) => {
  const real = await importOriginal<typeof import("@pierre/trees/react")>();
  return { ...real, useFileTree: vi.fn(real.useFileTree) };
});
vi.mock("@pierre/diffs/react", () => ({ FileDiff: vi.fn(() => null) }));
vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));
vi.mock("@/shared/lib/diffOptions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/shared/lib/diffOptions")>();
  return { ...real, useDiffOptions: () => ({}) };
});
vi.mock("@/features/workspace/lib/parseFileDiff", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/features/workspace/lib/parseFileDiff")>();
  return { ...real, parseFileDiff: vi.fn(real.parseFileDiff) };
});

const readChanges = vi.hoisted(() => vi.fn());
const readFileDiff = vi.hoisted(() => vi.fn(() => ({})));
vi.mock("@/features/workspace/api/workspace.queries", () => ({
  useFileChanges: readChanges,
  useFileDiff: readFileDiff,
}));
vi.mock("@/features/workspace/ui/CloudSandboxGate", () => ({ CloudSandboxGate: () => null }));
vi.mock("@/features/workspace/ui/ChangesMinimap", () => ({ ChangesMinimap: () => null }));

it("shows a failed read in the Changes tab and reserves the empty state for a successful read", () => {
  const render = () => renderToStaticMarkup(createElement(ChangesView, { workspace }));
  const error = new Error("Could not read the changes: git timed out.");
  readChanges.mockReturnValueOnce({ error });
  const failed = render();
  expect(failed).toContain(error.message);
  expect(failed).not.toContain("No file changes yet");
  readChanges.mockReturnValueOnce({ data: { files: [] } });
  expect(render()).toContain("No file changes yet");
});

it("retains review notes while an unavailable diff reports an empty list", async () => {
  const { doc, container } = createFakeDom();
  vi.stubGlobal("window", createFakeWindow());
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container as unknown as Element);
  const draft = { lineNumber: 1, side: "additions" as const, text: "Check this line" };
  const comment = { ...draft, id: "comment-1", createdAt: "2026-11-28T00:00:00.000Z" };
  const path = "appended";
  workspaceLayoutActions.setDiffCommentDraft(workspace.id, path, draft);
  workspaceLayoutActions.addDiffComment(workspace.id, path, comment);
  try {
    // Cloud summary failures can resolve successfully with an empty files array.
    readChanges.mockReturnValue({
      data: { files: [] },
      error: null,
      fetchStatus: "idle",
      isSuccess: true,
    });
    await act(async () =>
      root.render(
        createElement(ChangesView, { workspace: { ...workspace, kind: "cloud" }, compact: true })
      )
    );
    expect(workspaceLayoutActions.getLayout(workspace.id)).toMatchObject({
      diffCommentDrafts: { [path]: draft },
      diffComments: { [path]: [comment] },
    });
  } finally {
    await act(async () => root.unmount());
    readChanges.mockReset();
    workspaceLayoutActions.resetAll();
    vi.unstubAllGlobals();
  }
});

it("shows the four statuses from git in Changes", () => {
  readFileDiff.mockClear();
  workspaceLayoutActions.setExpandedDiffFiles(workspace.id, []);
  readChanges.mockReturnValueOnce({ data: { files: changes } });
  const list = renderToStaticMarkup(createElement(ChangesView, { workspace }));
  for (const { file, status } of changes) {
    const description = status === "renamed" ? expectedOrigin : status;
    expect(list).toContain(`aria-label="${file} (${description})"`);
  }
  expect(list).toContain(`> (${expectedOrigin})</span>`);
  // Every diff section starts collapsed and right sidebar starts hidden
  const diffSectionExpanded = [
    ...list.matchAll(/data-diff-path="[^"]+"[\s\S]*?aria-expanded="(true|false)"/g),
  ].map((m) => m[1]);
  expect(diffSectionExpanded).toHaveLength(changes.length);
  expect(diffSectionExpanded.every((v) => v === "false")).toBe(true);
  expect(list).toContain('aria-label="Expand all files"');
  expect(list).toContain('aria-label="Show file tree sidebar"');
  // Query key stays fixed while fetching is gated off via enabled: false
  expect(readFileDiff).toHaveBeenCalledTimes(changes.length);
  for (const [wsId, path, options] of readFileDiff.mock.calls) {
    expect(wsId).toBe(workspace.id);
    expect(changes.some((c) => c.file === path)).toBe(true);
    expect(options).toEqual({ enabled: false });
  }
});

it("keeps useFileDiff gated off when expanded but not yet near the viewport", () => {
  readFileDiff.mockClear();
  const html = renderToStaticMarkup(
    createElement(ChangesDiffSection, {
      workspaceId: workspace.id,
      fileChange: changes[0],
      collapsed: false,
      isActive: false,
      scrollRoot: null,
      onToggle: () => {},
      sectionRef: () => {},
    })
  );
  expect(html).toContain('aria-expanded="true"');
  expect(readFileDiff).toHaveBeenCalledExactlyOnceWith(workspace.id, changes[0].file, {
    enabled: false,
  });
});

it("observes the scroll container with a 600px vertical margin and tracks both enter and exit", async () => {
  readFileDiff.mockClear();
  const { doc, container } = createFakeDom();
  const scrollRoot = doc.createElement("div") as unknown as HTMLDivElement;
  let observerCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
  let observedOptions: IntersectionObserverInit | undefined;
  let disconnected = false;
  class MockIntersectionObserver {
    constructor(
      cb: (entries: Array<{ isIntersecting: boolean }>) => void,
      options?: IntersectionObserverInit
    ) {
      observerCallback = cb;
      observedOptions = options;
    }
    observe() {}
    disconnect() {
      disconnected = true;
    }
  }
  vi.stubGlobal("window", createFakeWindow());
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(
        createElement(ChangesDiffSection, {
          workspaceId: workspace.id,
          fileChange: changes[1],
          collapsed: false,
          isActive: false,
          scrollRoot,
          onToggle: () => {},
          sectionRef: () => {},
        })
      );
    });
    expect(observedOptions).toEqual({ root: scrollRoot, rootMargin: "600px 0px" });
    expect(readFileDiff.mock.lastCall).toEqual([workspace.id, changes[1].file, { enabled: false }]);

    await act(async () => {
      observerCallback?.([{ isIntersecting: true }]);
    });
    expect(disconnected).toBe(false);
    expect(readFileDiff.mock.lastCall).toEqual([workspace.id, changes[1].file, { enabled: true }]);

    await act(async () => {
      observerCallback?.([{ isIntersecting: false }]);
    });
    expect(readFileDiff.mock.lastCall).toEqual([workspace.id, changes[1].file, { enabled: false }]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("preserves saved diff comments and open drafts across collapse and reopen", async () => {
  workspaceLayoutActions.resetAll();
  vi.mocked(FileDiff).mockClear();
  const { doc, container } = createFakeDom();
  vi.stubGlobal("window", createFakeWindow());
  vi.stubGlobal("document", doc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fileChange: FileChange = {
    file: "src/app.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
  };
  const data = {
    file: fileChange.file,
    diff: `diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,3 @@\n const a = 1;\n const b = 2;\n+const c = 3;\n`,
    old_content: "const a = 1;\nconst b = 2;\n",
    new_content: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
  };
  const savedComment = {
    id: "comment-1",
    lineNumber: 3,
    side: "additions" as const,
    text: "Extract constant",
    createdAt: "2026-11-28T00:00:00.000Z",
  };
  const activeDraft = {
    lineNumber: 2,
    side: "additions" as const,
    text: "Unfinished review note",
  };

  const root = createRoot(container as unknown as Element);
  try {
    await act(async () => {
      root.render(
        createElement(DiffViewer, {
          workspaceId: workspace.id,
          fileChange,
          data,
          expandUnchanged: false,
        })
      );
    });

    await act(async () => {
      workspaceLayoutActions.addDiffComment(workspace.id, fileChange.file, savedComment);
      workspaceLayoutActions.setDiffCommentDraft(workspace.id, fileChange.file, activeDraft);
    });

    // Simulate collapse / Collapse all unmounting DiffViewer
    await act(async () => {
      workspaceLayoutActions.setExpandedDiffFiles(workspace.id, []);
      root.render(null);
    });

    // Simulate reopening the file
    vi.mocked(FileDiff).mockClear();
    await act(async () => {
      workspaceLayoutActions.expandDiffFile(workspace.id, fileChange.file);
      root.render(
        createElement(DiffViewer, {
          workspaceId: workspace.id,
          fileChange,
          data,
          expandUnchanged: false,
        })
      );
    });

    const props = vi.mocked(FileDiff).mock.lastCall![0];
    expect(props.lineAnnotations).toEqual([
      {
        side: "additions",
        lineNumber: 3,
        metadata: {
          id: "comment-1",
          text: "Extract constant",
          createdAt: "2026-11-28T00:00:00.000Z",
        },
      },
      {
        side: "additions",
        lineNumber: 2,
        metadata: {
          id: "draft",
          text: "Unfinished review note",
          isDraft: true,
        },
      },
    ]);
  } finally {
    await act(async () => root.unmount());
    workspaceLayoutActions.resetAll();
    vi.unstubAllGlobals();
  }
});

it("shows the rename origin in the phone's Changes header", () => {
  readChanges.mockReturnValueOnce({ data: { files: [rename] } });
  const phone = renderToStaticMarkup(createElement(ChangesView, { workspace, compact: true }));
  expect(phone).toContain(`title="${rename.file} (${expectedOrigin})"`);
  expect(phone).toContain(`> (${expectedOrigin})</span>`);
});

it("decorates the files in the Files tab and opens a rename at its current path", () => {
  readChanges.mockReturnValueOnce({ data: { files: changes } });
  renderToStaticMarkup(createElement(FilesView, { workspace }));
  const tree = vi.mocked(useFileTree);
  const options = tree.mock.lastCall![0];
  expect(options.gitStatus).toEqual([
    { path: "appended", status: "modified" },
    { path: "empty", status: "added" },
    { path: "unstaged-deletion.txt", status: "deleted" },
    { path: rename.file, status: "renamed" },
  ]);
  const { shadowHtml } = preloadFileTree(options);
  for (const status of ["added", "modified", "deleted", "renamed"]) {
    expect(shadowHtml).toContain(`title="Git status: ${status}">${status[0].toUpperCase()}</span>`);
  }
  expect(shadowHtml).toContain(`title="${expectedOrigin}"`);
  expect(shadowHtml).toContain(`>${expectedOrigin} +1<`);
  const model = tree.mock.results.at(-1)!.value.model;
  expect(model.getItem("untouched.md")).not.toBeNull();
  expect(model.getItem("staged-deletion.txt")).toBeNull();
  const select = vi
    .spyOn(workspaceLayoutActions, "setSelectedFilePath")
    .mockImplementation(() => {});
  try {
    model.getItem(rename.file)!.select();
    expect(select).toHaveBeenCalledExactlyOnceWith(workspace.id, rename.file);
  } finally {
    select.mockRestore();
  }
});

it.each([true, false])("renders git's quoted rename with edits (full contents: %s)", (full) => {
  const fileChange = { ...rename, file: '東京 "notes".md' };
  const before = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";
  const diff = `diff --git a/old/café.md "b/東京 \\"notes\\".md"
index b00a0f1..30a44a5 100644
--- a/old/café.md
+++ "b/東京 \\"notes\\".md"\t
@@ -6,3 +6,4 @@ five
 six
 seven
 eight
+nine
`;
  const data = {
    file: fileChange.file,
    diff,
    old_content: full ? before : null,
    new_content: full ? before + "nine\n" : null,
  };
  renderToStaticMarkup(
    createElement(DiffViewer, {
      workspaceId: workspace.id,
      fileChange,
      data,
      expandUnchanged: false,
    })
  );
  const rendered = vi.mocked(FileDiff).mock.lastCall![0].fileDiff;
  expect(rendered).toMatchObject({
    name: fileChange.file,
    prevName: fileChange.previous_path,
    type: "rename-changed",
    isPartial: !full,
  });
  expect(rendered.hunks).toHaveLength(1);
  if (full) expect(rendered.hunks[0].collapsedBefore).toBeGreaterThan(0);
  // 8-line file + 1 appended line has only 5 lines before the hunk (<= threshold 6), so Pierre shows all lines
  expect(canExpandDiff(parseFileDiff(fileChange, data))).toBe(false);
});

it("matches Pierre's hunk boundary and threshold rules for canExpandDiff", () => {
  // 1-line added file (zero-count deletion side)
  const addedChange: FileChange = { file: "new.ts", status: "added", additions: 1, deletions: 0 };
  const addedData = {
    file: addedChange.file,
    diff: `diff --git a/new.ts b/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+hello\n`,
    old_content: "",
    new_content: "hello\n",
  };
  expect(canExpandDiff(parseFileDiff(addedChange, addedData))).toBe(false);

  // 1-line deleted file (zero-count addition side)
  const deletedChange: FileChange = {
    file: "gone.ts",
    status: "deleted",
    additions: 0,
    deletions: 1,
  };
  const deletedData = {
    file: deletedChange.file,
    diff: `diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-hello\n`,
    old_content: "hello\n",
    new_content: "",
  };
  expect(canExpandDiff(parseFileDiff(deletedChange, deletedData))).toBe(false);

  // 8-line file + 1 appended line (5 hidden leading lines <= 6 threshold -> already complete)
  const eightBefore = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const eightChange: FileChange = {
    file: "eight.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
  };
  const eightData = {
    file: eightChange.file,
    diff: `diff --git a/eight.ts b/eight.ts\n--- a/eight.ts\n+++ b/eight.ts\n@@ -6,3 +6,4 @@\n line 6\n line 7\n line 8\n+line 9\n`,
    old_content: eightBefore,
    new_content: eightBefore + "line 9\n",
  };
  expect(canExpandDiff(parseFileDiff(eightChange, eightData))).toBe(false);

  // 12-line file + 1 appended line (9 hidden leading lines > 6 threshold -> expandable)
  const longBefore = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const longLeadingChange: FileChange = {
    file: "long-lead.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
  };
  const longLeadingData = {
    file: longLeadingChange.file,
    diff: `diff --git a/long-lead.ts b/long-lead.ts\n--- a/long-lead.ts\n+++ b/long-lead.ts\n@@ -10,3 +10,4 @@\n line 10\n line 11\n line 12\n+line 13\n`,
    old_content: longBefore,
    new_content: longBefore + "line 13\n",
  };
  expect(canExpandDiff(parseFileDiff(longLeadingChange, longLeadingData))).toBe(true);

  // 12-line file + 1 prepended line (9 hidden trailing lines > 6 threshold -> expandable)
  const longTrailingChange: FileChange = {
    file: "long-trail.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
  };
  const longTrailingData = {
    file: longTrailingChange.file,
    diff: `diff --git a/long-trail.ts b/long-trail.ts\n--- a/long-trail.ts\n+++ b/long-trail.ts\n@@ -1,3 +1,4 @@\n+line 0\n line 1\n line 2\n line 3\n`,
    old_content: longBefore,
    new_content: "line 0\n" + longBefore,
  };
  expect(canExpandDiff(parseFileDiff(longTrailingChange, longTrailingData))).toBe(true);
});

it("handles root-level files named like Object.prototype keys without crashing", () => {
  const fileChange: FileChange = {
    file: "constructor",
    status: "modified",
    additions: 1,
    deletions: 0,
  };
  const data = {
    file: "constructor",
    diff: `diff --git a/constructor b/constructor\n--- a/constructor\n+++ b/constructor\n@@ -1 +1,2 @@\n a\n+b\n`,
    old_content: "a\n",
    new_content: "a\nb\n",
  };
  expect(() =>
    renderToStaticMarkup(
      createElement(DiffViewer, {
        workspaceId: workspace.id,
        fileChange,
        data,
        expandUnchanged: false,
      })
    )
  ).not.toThrow();
});

it("defers parseFileDiff while a section is mounted collapsed with cached diff data", () => {
  const parseSpy = vi.mocked(parseFileDiff);
  parseSpy.mockClear();
  const cachedData = {
    file: changes[1].file,
    diff: `diff --git a/appended b/appended\n--- a/appended\n+++ b/appended\n@@ -1 +1,2 @@\n a\n+b\n`,
    old_content: "a\n",
    new_content: "a\nb\n",
  };
  readFileDiff.mockReturnValueOnce({ data: cachedData, isLoading: false, error: null });
  renderToStaticMarkup(
    createElement(ChangesDiffSection, {
      workspaceId: workspace.id,
      fileChange: changes[1],
      collapsed: true,
      isActive: false,
      scrollRoot: null,
      onToggle: () => {},
      sectionRef: () => {},
    })
  );
  expect(parseSpy).not.toHaveBeenCalled();
});

it("describes unchanged contents when git returns an empty patch for a pure rename", () => {
  const fileChange = { ...rename, file: "new/café.md", additions: 0 };
  const data = { file: fileChange.file, diff: "", old_content: "same", new_content: "same" };
  const html = renderToStaticMarkup(
    createElement(DiffViewer, {
      workspaceId: workspace.id,
      fileChange,
      data,
      expandUnchanged: false,
    })
  );
  expect(html).toContain("The contents are unchanged.");
  expect(canExpandDiff(parseFileDiff(fileChange, data))).toBe(false);
});
