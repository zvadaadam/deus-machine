/**
 * Hook for reading a file's text from the working tree.
 * Works in both desktop and relay mode through the WebSocket connection.
 */

import { useQuery } from "@tanstack/react-query";
import { api } from "@shared/api";
import { getErrorMessage } from "@shared/lib/errors";
import { WORKSPACE_FILES_GONE } from "@shared/types/files";
import { call } from "@/platform/ws";

function isTerminalFileError(error: unknown): boolean {
  const message = getErrorMessage(error);
  return (
    message === "File not found" || message === "binary_file" || message === WORKSPACE_FILES_GONE
  );
}

/** Full-screen visits recheck the checkout on open. Desktop tabs can reuse a recent read. */
export function useFileContent(
  workspaceId: string | null,
  relativePath: string | null,
  refreshOnOpen = false
) {
  return useQuery({
    queryKey: ["file-content", workspaceId, relativePath],
    queryFn: async () => {
      if (!workspaceId || !relativePath) return null;
      const { content } = await call(api.fileContent, { workspaceId, path: relativePath });
      return content;
    },
    enabled: !!workspaceId && !!relativePath,
    staleTime: refreshOnOpen ? 0 : 5000,
    retry: (failureCount, error) => !isTerminalFileError(error) && failureCount < 2,
    refetchOnWindowFocus: false,
  });
}
