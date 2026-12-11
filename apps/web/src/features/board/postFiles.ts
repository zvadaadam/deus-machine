import { useMemo } from "react";
import {
  isHtmlAttachment,
  isTextAttachment,
  type BoardAttachment,
  type BoardPost,
} from "@shared/boards";
import { mediaKind, type FileLocation } from "@/features/file-browser/api/fileUrl";
import { extractMarkdownLinkDestinations } from "@/features/session/lib/chatResources";
import { useWorkspaceLinks } from "@/features/workspace/lib/useWorkspaceLinks";
import { isBoardThreadHref } from "./address";

export interface BoardPreview {
  name: string;
  kind: "image" | "video";
  file: FileLocation;
}

export type BoardArtifact = BoardAttachment;
export type BoardPaste = BoardAttachment;

/** Turn a kebab/snake `.html` filename into a clean readable fallback title before `<title>` loads. */
export function humanizeArtifactName(filename: string): string {
  const base = filename
    .replace(/\.html?$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return filename;
  return base.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

// Chip labels share the shortest unique suffix of each file's parent directory.
function distinguishingParents(paths: Set<string>) {
  const groups = new Map<string, string[][]>();
  for (const path of paths) {
    const parts = path.split("/");
    const name = parts.pop()!;
    const group = groups.get(name) ?? [];
    group.push(parts);
    groups.set(name, group);
  }
  const labels = new Map<string, string>();
  for (const [name, parents] of groups) {
    if (parents.length < 2) continue;
    for (const parent of parents) {
      let depth = 1;
      while (
        depth < parent.length &&
        parents.some(
          (other) =>
            other !== parent && other.slice(-depth).join("/") === parent.slice(-depth).join("/")
        )
      )
        depth++;
      labels.set([...parent, name].join("/"), parent.slice(-depth).join("/") || ".");
    }
  }
  return labels;
}

export function usePostFiles(post: Pick<BoardPost, "body" | "attachments">, workspaceId: string) {
  const { resolveFileLink } = useWorkspaceLinks(workspaceId);
  return useMemo(() => {
    const media: BoardPreview[] = [];
    const artifacts: BoardArtifact[] = [];
    const pastes: BoardPaste[] = [];
    for (const file of post.attachments ?? []) {
      if (isHtmlAttachment(file)) {
        artifacts.push(file);
      } else if (isTextAttachment(file)) {
        pastes.push(file);
      } else {
        media.push({
          file: ["boardAttachment", file.id],
          name: file.name,
          kind: file.mimeType.startsWith("video/") ? "video" : "image",
        });
      }
    }
    const paths = new Set<string>();
    const mediaIndex = new Map<string, number>();
    for (const href of extractMarkdownLinkDestinations(post.body, true)) {
      if (isBoardThreadHref(href)) continue;
      const link = resolveFileLink(href);
      if (!link || paths.has(link.path)) continue;
      paths.add(link.path);
      const kind = mediaKind(link.path);
      if (!kind || link.disabled) continue;
      mediaIndex.set(link.path, media.length);
      media.push({
        file: ["preview", link.path, workspaceId],
        name: link.path.split("/").at(-1)!,
        kind,
      });
    }
    return { media, artifacts, pastes, mediaIndex, parents: distinguishingParents(paths) };
  }, [post.body, post.attachments, workspaceId, resolveFileLink]);
}
