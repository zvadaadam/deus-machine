import { isValidElement, useCallback, type ComponentProps, type ReactNode } from "react";
import { MessageSquare } from "lucide-react";
import { isHttpUrl, isLoopbackHttpUrl } from "@shared/browser";
import { toast } from "sonner";
import { getErrorMessage } from "@shared/lib/errors";
import {
  isBoardThreadHref,
  openBoard,
  parseBoardThreadLink,
  useBoardAddress,
  type BoardThreadLink,
} from "./address";
import { useBoardWorkspace } from "./workspaces";
import type { Workspace } from "@/features/workspace/types";
import { localFolder } from "@/features/workspace/lib/reach";
import { openAddressFromChat } from "@/features/session/lib/openFromChat";
import { showWorkspace } from "@/features/workspace/lib/openWorkspace";
import { isMobileViewport } from "@/shared/hooks/use-mobile";
import { isExperimentalFeatureEnabledNow } from "@/shared/hooks/useExperimentalFeature";
import { hasRemoteLocalPreview } from "@/features/workspace-tabs/registry";
import { isRelayMode } from "@/shared/config/backend.config";
import { native } from "@/platform/native";
import { ChatMarkdown } from "@/components/markdown";
import type { MarkdownFileLink } from "@/components/markdown/MarkdownRenderer";
import { LabelPill } from "@/components/ui/label-pill";
import { PierreFileIcon } from "@/features/file-browser/lib/pierreIcons";
import { cn } from "@/shared/lib/utils";
import { useWorkspaceLinks } from "@/features/workspace/lib/useWorkspaceLinks";

import type { usePostFiles } from "./postFiles";

export function BoardMarkdown({
  boardId,
  workspaceId,
  files,
  openMedia,
  className,
  ...props
}: Pick<ComponentProps<typeof ChatMarkdown>, "children" | "className" | "transformText"> & {
  boardId?: string;
  workspaceId: string;
  files: ReturnType<typeof usePostFiles>;
  openMedia(index: number): void;
}) {
  const routeBoardId = useBoardAddress()?.boardId;
  const currentBoardId = boardId ?? routeBoardId;
  const workspace = useBoardWorkspace(workspaceId);
  const { resolveFileLink, onFileLinkOpen } = useWorkspaceLinks(workspaceId);
  const renderLink = useCallback(
    (href: string, children: ReactNode) => {
      if (/^(localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#]|$)/i.test(href)) href = "http://" + href;
      const thread = parseBoardThreadLink(href, currentBoardId);
      if (thread) {
        return (
          <BoardThreadChip link={thread} href={href}>
            {children}
          </BoardThreadChip>
        );
      }
      if (isBoardThreadHref(href)) return <span>{children}</span>;
      const file = resolveFileLink(href);
      const index = file && files.mediaIndex.get(file.path);
      return file ? (
        <BoardFileChip
          link={file}
          parent={files.parents.get(file.path)}
          onOpen={index != null ? () => openMedia(index) : onFileLinkOpen}
        />
      ) : (
        <a
          onClick={(event) => {
            if (isHttpUrl(href) && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
              event.preventDefault();
              void openBoardAddress(href, workspace).catch((error) =>
                toast.error(getErrorMessage(error))
              );
            }
          }}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {children}
        </a>
      );
    },
    [currentBoardId, resolveFileLink, onFileLinkOpen, workspace, files, openMedia]
  );
  const renderImage = useCallback(
    (src: string, alt: string) => {
      if (!src) return <img alt={alt} />;
      const file = resolveFileLink(src);
      if (file && files.mediaIndex.has(file.path)) return null;
      if (file)
        return (
          <BoardFileChip
            link={file}
            parent={files.parents.get(file.path)}
            description={alt}
            onOpen={onFileLinkOpen}
          />
        );
      return /^https?:\/\//i.test(src) ? (
        <img
          loading="lazy"
          src={src}
          alt={alt}
          className="max-h-72 max-w-full rounded-lg object-contain"
        />
      ) : (
        alt
      );
    },
    [files, onFileLinkOpen, resolveFileLink]
  );
  return (
    <ChatMarkdown
      className={cn(className, "[&_p:empty]:hidden")}
      {...props}
      renderLink={renderLink}
      renderImage={renderImage}
    />
  );
}

async function openBoardAddress(url: string, workspace: Workspace | undefined) {
  if (!isLoopbackHttpUrl(url)) return native.window.openExternal(url);
  if (
    isRelayMode() &&
    workspace?.kind !== "cloud" &&
    !hasRemoteLocalPreview(isExperimentalFeatureEnabledNow("remote_preview"))
  ) {
    toast("Open this preview on the computer running the workspace.");
    return;
  }
  if (!workspace) {
    if (isRelayMode()) {
      toast("Open this preview from a workspace on the computer running it.");
      return;
    }
    return native.window.openExternal(url);
  }
  const to = await openAddressFromChat(
    workspace.id,
    url,
    {
      cloud: workspace.kind === "cloud",
      folder: localFolder(workspace),
    },
    { external: workspace.kind === "cloud" && isMobileViewport() }
  );
  if (to === "browser-tab" || to === "cloud-preview" || to === "local-preview") {
    showWorkspace(workspace.id);
  }
}

function linkText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(linkText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return linkText(node.props.children);
  return "";
}

function includesThreadNumber(label: string, thread: number) {
  return new RegExp(`(?:^|[^\\d.])${thread}(?![\\d.])`).test(label);
}

function BoardThreadChip({
  link,
  href,
  children,
}: {
  link: BoardThreadLink;
  href: string;
  children: ReactNode;
}) {
  const rawLabel = linkText(children).trim();
  const isBareHref = !rawLabel || rawLabel === href.trim();
  const displayLabel = isBareHref ? `Thread #${link.thread}` : children;
  const showSeq = !isBareHref && !includesThreadNumber(rawLabel, link.thread);
  const title = isBareHref
    ? `Open thread #${link.thread}`
    : showSeq
      ? `${rawLabel} · Open thread #${link.thread}`
      : `Open thread #${link.thread}`;
  return (
    <LabelPill asChild>
      <button
        type="button"
        title={title}
        className="relative align-middle pointer-coarse:after:absolute pointer-coarse:after:-inset-y-2"
        onClick={() => openBoard(link.boardId, link.thread)}
      >
        <MessageSquare aria-hidden />
        <span>{displayLabel}</span>
        {showSeq && (
          <span className="text-text-muted shrink-0 text-xs font-normal! tabular-nums">
            #{link.thread}
          </span>
        )}
      </button>
    </LabelPill>
  );
}

function BoardFileChip({
  link,
  parent,
  description,
  onOpen,
}: {
  link: MarkdownFileLink;
  parent?: string;
  description?: string;
  onOpen: (path: string) => void;
}) {
  const slash = link.path.lastIndexOf("/");
  const name = link.path.slice(slash + 1) || link.path;
  return (
    <LabelPill asChild>
      <button
        type="button"
        disabled={link.disabled}
        title={link.disabled ? link.path + " · " + link.title : link.path}
        aria-description={description || undefined}
        className="relative align-middle disabled:opacity-60 pointer-coarse:after:absolute pointer-coarse:after:-inset-y-2"
        onClick={() => onOpen(link.path)}
      >
        <PierreFileIcon fileName={name} />
        <span>{name}</span>
        {parent && <span className="text-text-muted text-xs">{parent}</span>}
      </button>
    </LabelPill>
  );
}
