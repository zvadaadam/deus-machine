import { useEffect, useRef, useState } from "react";
import {
  Copy,
  Download,
  History,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { ArtifactTemplateSummary } from "@shared/artifacts";
import { getErrorMessage } from "@shared/lib/errors";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/shared/lib/utils";
import {
  useArtifactTemplateDetail,
  useArtifactTemplates,
  useDeleteArtifactTemplate,
  useDuplicateArtifactTemplate,
  useResetArtifactTemplate,
  useRestoreArtifactTemplateVersion,
  useSaveArtifactTemplate,
  useSetArtifactTemplateEnabled,
} from "../api/artifacts.queries";
import { downloadBakedArtifactHtml, useArtifactTheme } from "../lib/themeSnapshot";
import { ArtifactFrame } from "./ArtifactFrame";

const NEW_TEMPLATE_STARTER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="deus-embed-aspect" content="16:9" />
    <title>Custom Artifact</title>
    <style>
      body {
        margin: 0;
        padding: 28px;
        background: var(--background);
        color: var(--foreground);
        font-family: var(--font-sans);
      }
      .card {
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 12px;
        padding: 20px;
      }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>Custom Artifact</h1>
      <p style="color: var(--muted-foreground)">Replace this with your layout and interactive controls.</p>
    </main>
  </body>
</html>
`;

function TemplateCard({
  template,
  onEdit,
  onDuplicate,
  onReset,
  onDelete,
  onToggleEnabled,
}: {
  template: ArtifactTemplateSummary;
  onEdit: (id: string) => void;
  onDuplicate: (template: ArtifactTemplateSummary) => void;
  onReset: (id: string) => void;
  onDelete: (id: string) => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    if (!el || visible || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "160px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  const { data: detail } = useArtifactTemplateDetail(visible ? template.id : null);

  return (
    <div
      ref={cardRef}
      className={cn(
        "border-border bg-bg-surface flex flex-col overflow-hidden rounded-xl border transition-opacity",
        !template.enabled && "opacity-70"
      )}
    >
      {/* Live edge-to-edge 2x scaled preview */}
      <button
        type="button"
        onClick={() => onEdit(template.id)}
        aria-label={`Edit @${template.id} template`}
        className="bg-background border-border/60 relative aspect-[16/10] w-full overflow-hidden border-b text-left"
      >
        {detail?.html ? (
          <ArtifactFrame
            html={detail.html}
            title={template.name}
            pageKey={`tpl-${template.id}`}
            version={template.version}
            thumbnail
            scaled
            interactive={false}
            className="h-full w-full"
          />
        ) : (
          <div className="text-muted-foreground/40 flex h-full w-full items-center justify-center">
            <Sparkles className="h-5 w-5" />
          </div>
        )}
      </button>

      {/* Details & controls */}
      <div className="flex flex-1 flex-col gap-2.5 p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-foreground truncate font-mono text-xs font-medium">
              @{template.id}
            </div>
            <div className="mt-1 flex items-center gap-1.5">
              <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">
                {template.source === "builtin" ? "Built-in" : "Custom"}
              </Badge>
              <span className="text-muted-foreground font-mono text-[10px]">
                v{template.version}
              </span>
            </div>
          </div>
          <Switch
            checked={template.enabled}
            onCheckedChange={(checked) => onToggleEnabled(template.id, checked)}
            aria-label={`Enable ${template.id} template`}
          />
        </div>
        <p className="text-muted-foreground line-clamp-2 text-xs leading-relaxed">
          {template.description}
        </p>

        <div className="mt-auto flex items-center gap-1 pt-1">
          <Button
            variant="secondary"
            size="xs"
            className="gap-1 text-xs"
            onClick={() => onEdit(template.id)}
          >
            <Pencil className="h-3 w-3" />
            <span>Edit</span>
          </Button>
          <Button
            variant="ghost"
            size="xs"
            className="text-muted-foreground hover:text-foreground gap-1 text-xs"
            onClick={() => onDuplicate(template)}
          >
            <Copy className="h-3 w-3" />
            <span>Duplicate</span>
          </Button>
          {template.source === "builtin" && template.hasHistory && (
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-foreground gap-1 text-xs"
              onClick={() => onReset(template.id)}
              title="Reset to built-in default"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Reset</span>
            </Button>
          )}
          {template.source === "custom" &&
            (confirmDelete ? (
              <div className="ml-auto flex items-center gap-0.5">
                <Button
                  variant="destructive"
                  size="xs"
                  className="h-6 px-1.5 text-[11px]"
                  onClick={() => {
                    setConfirmDelete(false);
                    onDelete(template.id);
                  }}
                >
                  Delete
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-6 px-1.5 text-[11px]"
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-destructive ml-auto"
                onClick={() => setConfirmDelete(true)}
                title="Delete custom template"
                aria-label={`Delete ${template.id}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            ))}
        </div>
      </div>
    </div>
  );
}

function TemplateEditorDialog({
  templateId,
  isNew,
  open,
  onOpenChange,
}: {
  templateId: string | null;
  isNew: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const theme = useArtifactTheme();
  const { data: detail, isLoading } = useArtifactTemplateDetail(isNew ? null : templateId);
  const saveMutation = useSaveArtifactTemplate();
  const restoreMutation = useRestoreArtifactTemplateVersion();

  const [newId, setNewId] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [html, setHtml] = useState(NEW_TEMPLATE_STARTER_HTML);
  const [syncedKey, setSyncedKey] = useState<string | null>(null);
  const [lastTemplateId, setLastTemplateId] = useState<string | null>(templateId);
  const [showPreview, setShowPreview] = useState(true);

  if (templateId && templateId !== lastTemplateId) {
    setLastTemplateId(templateId);
  }
  const displayTemplateId = templateId ?? lastTemplateId;

  if (!open && syncedKey !== null) {
    setSyncedKey(null);
  }
  const incomingKey = !open
    ? null
    : isNew
      ? "__new__"
      : detail
        ? `${detail.id}:${detail.version}`
        : null;
  if (incomingKey && incomingKey !== syncedKey) {
    setSyncedKey(incomingKey);
    if (isNew) {
      setNewId("");
      setDescription("");
      setInstructions("Describe when agents should use this template and what data to fill in.");
      setHtml(NEW_TEMPLATE_STARTER_HTML);
    } else if (detail) {
      setDescription(detail.description);
      setInstructions(detail.instructions);
      setHtml(detail.html);
    }
  }

  const handleSave = async () => {
    const id = isNew
      ? newId
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-")
          .replace(/^-+|-+$/g, "")
      : templateId;
    if (!id) {
      toast.error("Please enter a valid kebab-case template name.");
      return;
    }
    try {
      await saveMutation.mutateAsync({
        id,
        description: description.trim(),
        instructions: instructions.trim(),
        html,
      });
      toast.success(isNew ? `Template "@${id}" created` : `Template "@${id}" saved`);
      onOpenChange(false);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(90dvh,56rem)] w-[min(94vw,76rem)] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
        <DialogHeader className="border-border flex flex-row items-center justify-between border-b px-5 py-3.5">
          <DialogTitle className="flex items-center gap-2 text-sm font-medium">
            <span>
              {isNew ? "New artifact template" : `Edit @${displayTemplateId ?? "template"}`}
            </span>
            {detail && (
              <span className="text-muted-foreground font-mono text-xs">v{detail.version}</span>
            )}
          </DialogTitle>
          <div className="flex items-center gap-1.5 pr-6">
            {detail && detail.versions.length > 1 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="xs" className="gap-1.5 text-xs">
                    <History className="h-3.5 w-3.5" />
                    <span>History</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {detail.versions.map((v) => (
                    <DropdownMenuItem
                      key={v.version}
                      onClick={async () => {
                        try {
                          await restoreMutation.mutateAsync({
                            id: detail.id,
                            version: v.version,
                          });
                          toast.success(`Restored v${v.version}`);
                        } catch (error) {
                          toast.error(getErrorMessage(error));
                        }
                      }}
                      className="text-xs"
                    >
                      Restore v{v.version} — {new Date(v.createdAtMs).toLocaleDateString()}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button
              variant="ghost"
              size="xs"
              className="gap-1.5 text-xs"
              onClick={() =>
                downloadBakedArtifactHtml({
                  title: isNew ? newId || "template" : (templateId ?? "template"),
                  html,
                  theme,
                })
              }
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export HTML</span>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              className="text-xs"
              onClick={() => setShowPreview((s) => !s)}
            >
              {showPreview ? "Hide preview" : "Show preview"}
            </Button>
          </div>
        </DialogHeader>

        {!isNew && isLoading ? (
          <div className="text-muted-foreground flex flex-1 items-center justify-center gap-2 text-xs">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Loading template…</span>
          </div>
        ) : (
          <div
            className={cn(
              "grid min-h-0 flex-1 grid-cols-1 divide-y",
              showPreview && "md:grid-cols-2 md:divide-x md:divide-y-0"
            )}
          >
            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-5">
              {isNew && (
                <div className="space-y-1.5">
                  <Label htmlFor="tpl-id" className="text-xs">
                    Template ID (used as @name in chat)
                  </Label>
                  <Input
                    id="tpl-id"
                    placeholder="e.g. release-notes"
                    value={newId}
                    onChange={(e) => setNewId(e.target.value)}
                    className="font-mono text-xs"
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="tpl-desc" className="text-xs">
                  Description
                </Label>
                <Input
                  id="tpl-desc"
                  placeholder="Short one-line summary shown in @-mentions and agent prompts"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="text-xs"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="tpl-inst" className="text-xs">
                  Agent instructions
                </Label>
                <Textarea
                  id="tpl-inst"
                  rows={5}
                  value={instructions}
                  onChange={(e) => setInstructions(e.target.value)}
                  className="font-mono text-xs leading-relaxed"
                />
              </div>

              <div className="flex min-h-0 flex-1 flex-col space-y-1.5">
                <Label htmlFor="tpl-html" className="text-xs">
                  Example HTML
                </Label>
                <Textarea
                  id="tpl-html"
                  value={html}
                  onChange={(e) => setHtml(e.target.value)}
                  className="min-h-[240px] flex-1 resize-none font-mono text-[11px] leading-relaxed"
                />
              </div>
            </div>

            {showPreview && (
              <div className="bg-background relative min-h-[280px]">
                <ArtifactFrame
                  html={html}
                  title={isNew ? newId || "Preview" : (templateId ?? "Preview")}
                  pageKey={`tpl-edit-${templateId ?? "new"}`}
                  version={1}
                  interactive={false}
                  className="h-full w-full"
                />
              </div>
            )}
          </div>
        )}

        <div className="border-border bg-bg-surface/60 flex items-center justify-end gap-2 border-t px-5 py-3">
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button size="sm" disabled={saveMutation.isPending} onClick={() => void handleSave()}>
            {saveMutation.isPending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            <span>{isNew ? "Create template" : "Save version"}</span>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ArtifactsSettingsSection() {
  const { data: templates = [], isLoading } = useArtifactTemplates(false);
  const toggleEnabled = useSetArtifactTemplateEnabled();
  const duplicateMutation = useDuplicateArtifactTemplate();
  const resetMutation = useResetArtifactTemplate();
  const deleteMutation = useDeleteArtifactTemplate();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [creatingNew, setCreatingNew] = useState(false);

  const handleDuplicate = async (tpl: ArtifactTemplateSummary) => {
    const base = `${tpl.id}-copy`;
    let candidate = base;
    let idx = 2;
    const existing = new Set(templates.map((t) => t.id));
    while (existing.has(candidate)) {
      candidate = `${base}-${idx}`;
      idx += 1;
    }
    try {
      await duplicateMutation.mutateAsync({ id: tpl.id, newId: candidate });
      toast.success(`Duplicated as @${candidate}`);
      setEditingId(candidate);
      setCreatingNew(false);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  };

  const handleReset = async (id: string) => {
    try {
      await resetMutation.mutateAsync({ id });
      toast.success(`Reset @${id} to built-in default`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteMutation.mutateAsync({ id });
      toast.success(`Deleted @${id}`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-foreground text-base font-medium">Artifacts &amp; Templates</h2>
          <p className="text-muted-foreground max-w-2xl text-xs leading-relaxed">
            Reusable HTML templates agents can follow when creating interactive diagrams, product
            mockups, dashboards, audits, or slide decks. Reference any enabled template in chat with{" "}
            <span className="text-foreground font-mono">@template-name</span>.
          </p>
        </div>
        <Button
          size="sm"
          className="gap-1.5"
          onClick={() => {
            setEditingId(null);
            setCreatingNew(true);
          }}
        >
          <Plus className="h-3.5 w-3.5" />
          <span>New template</span>
        </Button>
      </div>

      {isLoading ? (
        <div className="text-muted-foreground flex h-40 items-center justify-center gap-2 text-xs">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Loading templates…</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {templates.map((tpl) => (
            <TemplateCard
              key={tpl.id}
              template={tpl}
              onEdit={(id) => {
                setCreatingNew(false);
                setEditingId(id);
              }}
              onDuplicate={(item) => void handleDuplicate(item)}
              onReset={(id) => void handleReset(id)}
              onDelete={(id) => void handleDelete(id)}
              onToggleEnabled={(id, enabled) => {
                void toggleEnabled.mutateAsync({ id, enabled }).catch((err) => {
                  toast.error(getErrorMessage(err));
                });
              }}
            />
          ))}
        </div>
      )}

      <TemplateEditorDialog
        templateId={editingId}
        isNew={creatingNew}
        open={creatingNew || Boolean(editingId)}
        onOpenChange={(open) => {
          if (!open) {
            setCreatingNew(false);
            setEditingId(null);
          }
        }}
      />
    </div>
  );
}
