import { mediaKind } from "../api/fileUrl";
import { useFileUrl } from "../api/useFileUrl";
import { FileMediaElement } from "./FileMedia";
import { getErrorMessage } from "@shared/lib/errors";
import { WORKSPACE_FILES_GONE } from "@shared/types/files";
import { useRef, useState, type ComponentProps } from "react";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { PierreFileIcon } from "../lib/pierreIcons";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { FileViewer } from "./FileViewer";

interface SheetFile {
  workspaceId: string;
  name: string;
  path: string;
  archived?: boolean;
  onWorkspaceAction?: () => void;
  restoring?: boolean;
}

export function FileViewerSheet({ file, close }: { file?: SheetFile; close: () => void }) {
  const mobile = useIsMobile();
  const Container = mobile ? Sheet : Dialog;
  const Content = mobile ? SheetContent : DialogContent;
  const Title = mobile ? SheetTitle : DialogTitle;
  const trigger = useRef<HTMLElement | null>(null);
  // Radix keeps the sheet mounted through its exit. Keep the same file on screen until then.
  const [last, setLast] = useState(file);
  if (file && file !== last) setLast(file);
  const shown = file ?? last;
  if (!shown) return null;
  const { workspaceId, name, path, archived, onWorkspaceAction, restoring } = shown;
  const header: NonNullable<ComponentProps<typeof FileViewer>["header"]> = (
    hasCheckout,
    recheckCheckout,
    tools
  ) => (
    <div className="border-border-subtle flex h-14 shrink-0 items-center gap-2 border-b pr-14 pl-4">
      <PierreFileIcon fileName={path} size={18} className="text-text-muted shrink-0" />
      <div className="min-w-0 flex-1">
        <Title className="truncate text-sm">{path.split("/").at(-1)}</Title>
        <p className="text-text-muted truncate text-xs" title={path}>
          {path}
          {archived && " · archived"}
        </p>
      </div>
      {tools}
      {hasCheckout && onWorkspaceAction && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="ml-auto shrink-0"
          disabled={restoring}
          onClick={async () => {
            if (!archived || (await recheckCheckout())) onWorkspaceAction();
          }}
        >
          {archived ? "Restore workspace" : "Open in workspace"}
        </Button>
      )}
    </div>
  );
  const kind = mediaKind(path);
  return (
    <Container
      open={!!file}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Content
        aria-describedby={undefined}
        onOpenAutoFocus={() => {
          trigger.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }}
        className={
          mobile
            ? "w-full gap-0 border-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:max-w-none [&>button]:top-[env(safe-area-inset-top)] [&>button]:right-1 [&>button]:size-11"
            : "border-border-subtle flex h-[min(86dvh,56rem)] w-[min(92vw,64rem)] max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 shadow-2xl sm:max-w-none"
        }
      >
        {kind ? (
          <SheetMedia key={workspaceId + ":" + path} file={shown} kind={kind} header={header} />
        ) : (
          <FileViewer
            key={workspaceId + ":" + path}
            workspaceId={workspaceId}
            filePath={path}
            workspaceName={name}
            header={header}
            onEscape={close}
          />
        )}
      </Content>
    </Container>
  );
}

function SheetMedia({
  file,
  kind,
  header,
}: {
  file: SheetFile;
  kind: "image" | "video";
  header: NonNullable<ComponentProps<typeof FileViewer>["header"]>;
}) {
  const media = useFileUrl("preview", file.path, file.workspaceId);
  const gone = getErrorMessage(media.error) === WORKSPACE_FILES_GONE;
  return (
    <>
      {header(!!media.url && !gone, async () => !(await media.refetch()).error)}
      <div className="flex min-h-0 flex-1 items-center justify-center">
        {gone ? (
          <p className="text-text-muted text-sm">{file.name}'s files are gone.</p>
        ) : (
          <FileMediaElement
            media={media}
            kind={kind}
            name={file.path.split("/").at(-1)!}
            className="max-h-full max-w-full object-contain"
          />
        )}
      </div>
    </>
  );
}
