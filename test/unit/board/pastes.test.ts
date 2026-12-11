import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { BoardPastes } from "@/features/board/BoardPastes";
import { usePostFiles, type BoardPaste } from "@/features/board/postFiles";
import type { BoardPost } from "@shared/boards";

const mocks = vi.hoisted(() => ({
  runtimeCall: vi.fn(),
}));

vi.mock("@/platform/ws/useRuntimeClient", () => ({
  useRuntimeClient: () => ({ call: mocks.runtimeCall }),
}));

vi.mock("@/shared/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("@/features/workspace/lib/useWorkspaceLinks", () => ({
  useWorkspaceLinks: () => ({ resolveFileLink: () => null }),
}));

const samplePaste: BoardPaste = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "TypeError: Cannot read properties of undefined",
  mimeType: "text/plain",
  sizeBytes: 2450,
  lineCount: 42,
  textKind: "LOG",
};

describe("Board pasted-text attachments", () => {
  it("partitions text/plain attachments into files.pastes separate from media and HTML artifacts", () => {
    let result: ReturnType<typeof usePostFiles> | undefined;
    const post: Pick<BoardPost, "body" | "attachments"> = {
      body: "",
      attachments: [
        samplePaste,
        { id: "33333333-3333-4333-8333-333333333333", name: "report.html", mimeType: "text/html" },
        { id: "44444444-4444-4444-8444-444444444444", name: "shot.png", mimeType: "image/png" },
      ],
    };
    function Probe() {
      result = usePostFiles(post, "ws-1");
      return null;
    }
    renderToStaticMarkup(createElement(Probe));
    expect(result?.pastes).toEqual([samplePaste]);
    expect(result?.artifacts).toHaveLength(1);
    expect(result?.media).toHaveLength(1);
  });

  it("renders compact clickable chips with metadata and data-no-thread-open without eagerly fetching content", () => {
    mocks.runtimeCall.mockReset();
    const queryClient = new QueryClient();
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(BoardPastes, { boardId: "board-1", pastes: [samplePaste] })
      )
    );

    expect(html).toContain('data-no-thread-open="true"');
    expect(html).toContain(">LOG<");
    expect(html).toContain("TypeError: Cannot read properties of undefined");
    expect(html).toContain("42 lines · 2.4 KB");
    expect(mocks.runtimeCall).not.toHaveBeenCalled();
  });
});
