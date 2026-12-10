import { useCallback, useState } from "react";
import { Check, Copy, ExternalLink, Globe, Loader2, Trash2, UploadCloud } from "lucide-react";
import { toast } from "sonner";
import { bakeStaticArtifactHtml, type ArtifactThemeSnapshot } from "@shared/artifacts";
import { getErrorMessage } from "@shared/lib/errors";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/shared/lib/utils";
import {
  useArtifactShare,
  useShareArtifactVersion,
  useUnpublishArtifactShare,
} from "../api/artifacts.queries";

interface ArtifactSharePopoverProps {
  artifactId: string;
  version: number;
  title: string;
  html: string | undefined;
  theme: ArtifactThemeSnapshot;
  compact?: boolean;
}

function pinnedVersionUrl(baseUrl: string, version: number): string {
  try {
    const parsed = new URL(baseUrl);
    parsed.searchParams.set("v", String(version));
    return parsed.toString();
  } catch {
    return `${baseUrl}?v=${version}`;
  }
}

export function ArtifactSharePopover({
  artifactId,
  version,
  title,
  html,
  theme,
  compact = false,
}: ArtifactSharePopoverProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<"latest" | "pinned" | null>(null);
  const [confirmUnpublish, setConfirmUnpublish] = useState(false);

  const { data: share } = useArtifactShare(artifactId);
  const shareMutation = useShareArtifactVersion();
  const unpublishMutation = useUnpublishArtifactShare();

  const shareUrl = share?.shareUrl;
  const isPublished = Boolean(shareUrl);
  const latestPublished = share?.latestPublishedVersion;
  const isVersionPublished = Boolean(share?.publishedVersions.includes(version));
  const isNewerThanPublished = latestPublished === undefined || version > latestPublished;
  const isOlderPublished =
    isPublished && isVersionPublished && latestPublished !== undefined && version < latestPublished;

  const handlePublish = useCallback(async () => {
    if (!html) {
      toast.error("Artifact HTML is still loading.");
      return;
    }
    try {
      const baked = bakeStaticArtifactHtml({ html, theme });
      const record = await shareMutation.mutateAsync({
        artifactId,
        version,
        title,
        html: baked,
      });
      await navigator.clipboard?.writeText(record.shareUrl).catch(() => {});
      setCopied("latest");
      setTimeout(() => setCopied(null), 2000);
      toast.success(
        isPublished
          ? `Published v${version} — link updated and copied`
          : "Artifact published — link copied"
      );
    } catch (error) {
      toast.error(`Failed to publish artifact: ${getErrorMessage(error)}`);
    }
  }, [artifactId, html, isPublished, shareMutation, theme, title, version]);

  const handleCopyLink = useCallback(
    async (kind: "latest" | "pinned" = "latest") => {
      if (!shareUrl) return;
      const targetUrl = kind === "pinned" ? pinnedVersionUrl(shareUrl, version) : shareUrl;
      try {
        await navigator.clipboard.writeText(targetUrl);
        setCopied(kind);
        setTimeout(() => setCopied(null), 1800);
        toast.success(kind === "pinned" ? `v${version} link copied` : "Link copied to clipboard");
      } catch {
        toast.error("Could not copy link");
      }
    },
    [shareUrl, version]
  );

  const handleOpenLink = useCallback(() => {
    if (!shareUrl) return;
    const targetUrl = isOlderPublished ? pinnedVersionUrl(shareUrl, version) : shareUrl;
    window.open(targetUrl, "_blank", "noopener,noreferrer");
  }, [isOlderPublished, shareUrl, version]);

  const handleUnpublish = useCallback(async () => {
    try {
      await unpublishMutation.mutateAsync({ artifactId });
      setConfirmUnpublish(false);
      toast.success("Artifact unpublished");
    } catch (error) {
      toast.error(`Failed to unpublish: ${getErrorMessage(error)}`);
    }
  }, [artifactId, unpublishMutation]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setConfirmUnpublish(false);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant={isPublished ? "secondary" : "ghost"}
          size={compact ? "icon-xs" : "xs"}
          className={cn(
            "gap-1.5 text-xs",
            isPublished && "text-foreground",
            !isPublished && "text-muted-foreground hover:text-foreground"
          )}
          title={isPublished ? "Shared link settings" : "Share as static web page"}
          aria-label="Share artifact"
        >
          <Globe className={cn("h-3.5 w-3.5", isPublished && "text-primary")} />
          {!compact && <span>{isPublished ? "Shared" : "Share"}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-84 p-3.5">
        {!isPublished ? (
          <div className="space-y-3">
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-sm font-medium">
                <UploadCloud className="text-muted-foreground h-4 w-4" />
                <span>Publish static web page</span>
              </div>
              <p className="text-muted-foreground text-xs leading-relaxed">
                Creates a standalone static snapshot of{" "}
                <span className="text-foreground font-mono">v{version}</span> in a strict sandbox.
                Anyone with the link can open it.
              </p>
            </div>
            <Button
              size="sm"
              className="w-full gap-1.5"
              disabled={shareMutation.isPending || !html}
              onClick={handlePublish}
            >
              {shareMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Globe className="h-3.5 w-3.5" />
              )}
              <span>Publish v{version}</span>
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm font-medium">
                <span className="bg-primary inline-block h-2 w-2 rounded-full" />
                <span>Published</span>
              </div>
              <span className="text-muted-foreground font-mono text-[11px]">
                v{latestPublished} live
              </span>
            </div>

            {!isVersionPublished && (
              <div className="border-warning/30 bg-warning/10 space-y-2 rounded-md border p-2.5">
                <p className="text-foreground text-xs leading-snug">
                  {isNewerThanPublished
                    ? `Version ${version} isn't published yet. Publishing it updates the link to show version ${version}.`
                    : `Version ${version} isn't published. The link will keep showing version ${latestPublished}.`}
                </p>
                <Button
                  size="xs"
                  variant="secondary"
                  className="w-full gap-1.5"
                  disabled={shareMutation.isPending || !html}
                  onClick={handlePublish}
                >
                  {shareMutation.isPending && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>Publish version {version}</span>
                </Button>
              </div>
            )}

            <div className="border-border bg-muted/40 flex items-center gap-1.5 rounded-md border px-2 py-1.5">
              <button
                type="button"
                onClick={handleOpenLink}
                className="text-foreground hover:text-primary min-w-0 flex-1 truncate text-left font-mono text-xs underline-offset-2 hover:underline"
                title={shareUrl}
              >
                {shareUrl}
              </button>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={handleOpenLink}
                title="Open in browser"
                aria-label="Open shared link"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                className="flex-1 gap-1.5"
                onClick={() => void handleCopyLink("latest")}
              >
                {copied === "latest" ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copied === "latest" ? "Copied" : "Copy link"}</span>
              </Button>
              {isOlderPublished && (
                <Button
                  size="xs"
                  variant="secondary"
                  className="gap-1"
                  onClick={() => void handleCopyLink("pinned")}
                  title={`Copy link pinned to v${version}`}
                >
                  {copied === "pinned" ? (
                    <Check className="h-3 w-3" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span className="font-mono">v{version}</span>
                </Button>
              )}
              {!confirmUnpublish ? (
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-muted-foreground hover:text-destructive gap-1"
                  onClick={() => setConfirmUnpublish(true)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Unpublish</span>
                </Button>
              ) : (
                <div className="flex items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setConfirmUnpublish(false)}
                    disabled={unpublishMutation.isPending}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive"
                    onClick={handleUnpublish}
                    disabled={unpublishMutation.isPending}
                  >
                    {unpublishMutation.isPending ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      "Confirm"
                    )}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
