import { createElement, isValidElement, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uuidv7 } from "@shared/lib/uuid";
import { boardLink, linkToBoard, parseBoardThreadLink } from "@/features/board/address";
import { BoardMarkdown } from "@/features/board/BoardMarkdown";
import { CopyThreadLinkButton } from "@/features/board/CopyThreadLink";
import { usePostFiles } from "@/features/board/postFiles";

const mocks = vi.hoisted(() => ({
  openBoard: vi.fn(),
  capabilities: { singleWindow: false },
  pillButtons: [] as Array<ComponentProps<"button">>,
  clipboardWrite: vi.fn(),
}));

vi.mock("@/features/file-browser/lib/pierreIcons", () => ({ PierreFileIcon: () => null }));
vi.mock("@/platform/capabilities", () => ({ capabilities: mocks.capabilities }));
vi.mock("@/features/board/address", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/board/address")>();
  return {
    ...actual,
    openBoard: (...args: Parameters<typeof actual.openBoard>) => mocks.openBoard(...args),
  };
});
vi.mock("@/components/ui/label-pill", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/label-pill")>();
  return {
    ...actual,
    LabelPill: (props: ComponentProps<typeof actual.LabelPill>) => {
      if (isValidElement(props.children) && props.children.type === "button") {
        mocks.pillButtons.push((props.children as ReactElement<ComponentProps<"button">>).props);
      }
      return createElement(actual.LabelPill, props);
    },
  };
});

const currentBoardId = uuidv7();
const otherBoardId = uuidv7();

afterEach(() => {
  mocks.openBoard.mockReset();
  mocks.pillButtons.length = 0;
  mocks.capabilities.singleWindow = false;
  mocks.clipboardWrite.mockReset();
  vi.unstubAllGlobals();
});

function renderPost(children: string, boardId: string | undefined = currentBoardId) {
  function Post() {
    const files = usePostFiles({ body: children }, "worker");
    return createElement(BoardMarkdown, {
      boardId,
      workspaceId: "worker",
      files,
      openMedia: vi.fn(),
      children,
    });
  }
  return renderToStaticMarkup(createElement(Post));
}

describe("parseBoardThreadLink", () => {
  it("parses same-board shorthand forms", () => {
    expect(parseBoardThreadLink("thread:81", currentBoardId)).toEqual({
      boardId: currentBoardId,
      thread: 81,
    });
    expect(parseBoardThreadLink("#thread-81", currentBoardId)).toEqual({
      boardId: currentBoardId,
      thread: 81,
    });
    expect(parseBoardThreadLink("THREAD:42", currentBoardId)).toEqual({
      boardId: currentBoardId,
      thread: 42,
    });
  });

  it("parses full board paths, server-prefixed paths, and deus://board URLs", () => {
    expect(parseBoardThreadLink(`/b/${otherBoardId}?thread=81`, currentBoardId)).toEqual({
      boardId: otherBoardId,
      thread: 81,
    });
    expect(parseBoardThreadLink(`/s/mac/b/${otherBoardId}?thread=14`, currentBoardId)).toEqual({
      boardId: otherBoardId,
      thread: 14,
    });
    expect(
      parseBoardThreadLink(`deus://board?id=${otherBoardId}&thread=81`, currentBoardId)
    ).toEqual({
      boardId: otherBoardId,
      thread: 81,
    });
    expect(
      parseBoardThreadLink(`deus://board/?thread=9&id=${otherBoardId}`, currentBoardId)
    ).toEqual({
      boardId: otherBoardId,
      thread: 9,
    });
  });

  it("parses same-origin and deusmachine.ai web URLs while ignoring external origins", () => {
    vi.stubGlobal("window", { location: new URL("http://localhost:1420/b/" + currentBoardId) });
    expect(
      parseBoardThreadLink(`http://localhost:1420/b/${otherBoardId}?thread=17`, currentBoardId)
    ).toEqual({ boardId: otherBoardId, thread: 17 });
    expect(
      parseBoardThreadLink(
        `https://deusmachine.ai/s/mini/b/${otherBoardId}?thread=23`,
        currentBoardId
      )
    ).toEqual({ boardId: otherBoardId, thread: 23 });
    expect(
      parseBoardThreadLink(`https://example.org/b/${otherBoardId}?thread=17`, currentBoardId)
    ).toBeNull();
  });

  it.each([
    "thread:0",
    "thread:-1",
    "thread:abc",
    "thread:01",
    "thread:1.5",
    "#thread-0",
    "#thread-abc",
    `/b/${otherBoardId}`,
    `/b/${otherBoardId}?thread=0`,
    `/b/${otherBoardId}?thread=abc`,
    `/b/${otherBoardId}?thread=1&thread=2`,
    "/b/not-a-uuid?thread=81",
    `deus://board?id=${otherBoardId}&thread=0`,
    `deus://board?id=not-a-uuid&thread=81`,
    `deus://board/extra?id=${otherBoardId}&thread=81`,
    `deus://board?id=${otherBoardId}`,
  ])("rejects invalid thread link %s", (href) => {
    expect(parseBoardThreadLink(href, currentBoardId)).toBeNull();
  });

  it("rejects same-board shorthand when no boardId is available", () => {
    expect(parseBoardThreadLink("thread:81", undefined)).toBeNull();
    expect(parseBoardThreadLink("#thread-81", undefined)).toBeNull();
  });
});

describe("BoardMarkdown thread pills", () => {
  it("renders same-board shorthand as a LabelPill button with #seq hint and calls openBoard on click", () => {
    const html = renderPost("See [Onboarding discussion](thread:81) for context.");
    expect(html).toContain('data-slot="label-pill"');
    expect(html).toContain('type="button"');
    expect(html).toContain("Onboarding discussion");
    expect(html).toContain("#81");
    expect(html).not.toMatch(/<a\b/);

    expect(mocks.pillButtons).toHaveLength(1);
    expect(mocks.pillButtons[0]?.title).toContain("#81");
    mocks.pillButtons[0]?.onClick?.({} as never);
    expect(mocks.openBoard).toHaveBeenCalledWith(currentBoardId, 81);
  });

  it("omits duplicate #seq hint when the label already includes the thread number", () => {
    const html = renderPost("Revisit [Thread #81](thread:81).");
    const visibleText = html.replace(/<[^>]+>/g, "");
    expect(visibleText.match(/#81/g)).toHaveLength(1);
    expect(mocks.pillButtons).toHaveLength(1);
    mocks.pillButtons[0]?.onClick?.({} as never);
    expect(mocks.openBoard).toHaveBeenCalledWith(currentBoardId, 81);
  });

  it("renders /b/<id>?thread=<seq> and deus://board?id=<id>&thread=<seq> pills and jumps to target board", () => {
    renderPost(
      `Check [Release notes](/b/${otherBoardId}?thread=42) and [Deep link](deus://board?id=${otherBoardId}&thread=7).`
    );
    expect(mocks.pillButtons).toHaveLength(2);
    mocks.pillButtons[0]?.onClick?.({} as never);
    mocks.pillButtons[1]?.onClick?.({} as never);
    expect(mocks.openBoard).toHaveBeenNthCalledWith(1, otherBoardId, 42);
    expect(mocks.openBoard).toHaveBeenNthCalledWith(2, otherBoardId, 7);
  });

  it.each([
    "[Bad zero](thread:0)",
    "[Bad text](thread:abc)",
    "[Bad hash](#thread-0)",
    `[Bad path](/b/${otherBoardId}?thread=0)`,
    `[Bad desktop](deus://board?id=bad&thread=1)`,
  ])("does not produce a broken jump pill for %s", (markdown) => {
    const html = renderPost(markdown);
    expect(html).not.toContain('data-slot="label-pill"');
    expect(html).not.toMatch(/<button\b|<a\b/i);
    expect(mocks.pillButtons).toHaveLength(0);
  });
});

describe("Copy thread link", () => {
  it("formats web and desktop thread links like workspace links", () => {
    vi.stubGlobal("window", {
      location: new URL(`https://deusmachine.ai/s/mac/b/${currentBoardId}`),
    });
    expect(linkToBoard({ boardId: currentBoardId, thread: 81 })).toBe(
      `https://deusmachine.ai/s/mac/b/${currentBoardId}?thread=81`
    );
    mocks.capabilities.singleWindow = true;
    expect(linkToBoard({ boardId: currentBoardId, thread: 81 })).toBe(
      boardLink({ boardId: currentBoardId, thread: 81 })
    );
    expect(boardLink({ boardId: currentBoardId, thread: 81 })).toBe(
      `deus://board?id=${currentBoardId}&thread=81`
    );
  });

  it("renders accessible Copy link controls in header and icon variants", () => {
    const headerHtml = renderToStaticMarkup(
      createElement(CopyThreadLinkButton, {
        boardId: currentBoardId,
        thread: 81,
        variant: "header",
      })
    );
    expect(headerHtml).toContain('aria-label="Copy thread link"');
    expect(headerHtml).toContain('title="Copy link to thread #81"');
    expect(headerHtml).toContain("Copy link");

    const iconHtml = renderToStaticMarkup(
      createElement(CopyThreadLinkButton, { boardId: currentBoardId, thread: 81 })
    );
    expect(iconHtml).toContain('aria-label="Copy thread link"');
    expect(iconHtml).not.toContain("Copy link<");
  });
});
