import { create } from "zustand";
import { persist } from "zustand/middleware";

interface BoardView {
  /** One choice for every board. */
  panelHidden: boolean;
  /** Boards whose workspaces are folded away in the sidebar. */
  folded: string[];
}

/** How this device shows boards. */
export const useBoardView = create<BoardView>()(
  persist((): BoardView => ({ panelHidden: false, folded: [] }), { name: "board-view" })
);

export const boardViewActions = {
  setPanelHidden: (panelHidden: boolean) => useBoardView.setState({ panelHidden }),
  toggleFold: (boardId: string) =>
    useBoardView.setState(({ folded }) => ({
      folded: folded.includes(boardId)
        ? folded.filter((id) => id !== boardId)
        : [...folded, boardId],
    })),
};
