import { useEffect, useRef, useState } from "react";
import { useInView } from "framer-motion";
import {
  Copy,
  Download,
  History,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Layers,
  Search,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { ArtifactTemplateSummary } from "@shared/artifacts";
import { getErrorMessage } from "@shared/lib/errors";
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
import { formatArtifactDate } from "../lib/formatArtifactDate";
import { ArtifactFrame } from "./ArtifactFrame";

const NEW_TEMPLATE_STARTER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="deus-embed-aspect" content="16:9" />
    <title>Project update</title>
    <style>
      main { max-width: 65ch; margin-inline: auto; padding: clamp(20px, 5vw, 48px); }
      p { color: var(--text-secondary); }
    </style>
  </head>
  <body>
    <main>
      <h1>Project update</h1>
      <p>Summarize what changed and what needs attention.</p>
    </main>
  </body>
</html>
`;

// Mount with the selected version immediately. Only typing waits for a pause.
function TemplatePreview({
  html,
  title,
  onEscape,
}: {
  html: string;
  title: string;
  onEscape: () => void;
}) {
  const [preview, setPreview] = useState(html);
  useEffect(() => {
    if (html === preview) return;
    const timeout = window.setTimeout(() => setPreview(html), 250);
    return () => window.clearTimeout(timeout);
  }, [html, preview]);
  return (
    <ArtifactFrame
      html={preview}
      title={title}
      pageKey="tpl-edit"
      version={1}
      interactive
      onShortcutKey={({ key }) => {
        if (key === "Escape") onEscape();
      }}
      className="h-full w-full"
    />
  );
}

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
  const visible = useInView(cardRef, {
    once: true,
    margin: "160px",
    initial: typeof IntersectionObserver === "undefined",
  });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const { data: detail } = useArtifactTemplateDetail(visible ? template.id : null);

  return (
    <div
      ref={cardRef}
      className={cn(
        "border-border-default bg-bg-surface hover:border-border-strong @container flex min-w-0 flex-col overflow-hidden rounded-xl border shadow-xs transition-[border-color,opacity]",
        !template.enabled && "opacity-70"
      )}
    >
      {/* Live edge-to-edge 2x scaled preview */}
      <button
        type="button"
        onClick={() => onEdit(template.id)}
        aria-label={`Edit @${template.id} template`}
        className="control-interaction bg-background border-border-subtle relative aspect-[4/3] w-full overflow-hidden border-b text-left focus-visible:ring-inset @min-[300px]:aspect-video"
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
            <Layers className="h-5 w-5" />
          </div>
        )}
      </button>

      {/* Details & controls */}
      <div className="flex flex-1 flex-col gap-2.5 p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div
              title={`@${template.id}`}
              className="text-foreground truncate text-base font-medium"
            >
              @{template.id}
            </div>
            <span className="text-text-tertiary text-xs tabular-nums">
              {template.source === "builtin" ? "Built-in" : "Custom"} · v{template.version}
              {template.hasBuiltinUpdate && " · Update available"}
            </span>
          </div>
          <Switch
            checked={template.enabled}
            onCheckedChange={(checked) => onToggleEnabled(template.id, checked)}
            aria-label={`Enable ${template.id} template`}
          />
        </div>
        <p
          title={template.description}
          className="text-text-secondary line-clamp-3 text-sm text-pretty"
        >
          {template.description}
        </p>

        <div className="mt-auto flex flex-wrap items-center gap-1 pt-1">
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
  const htmlEditor = useRef<HTMLTextAreaElement>(null);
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
        <DialogHeader className="border-border-subtle flex flex-row flex-wrap items-center justify-between gap-y-2 border-b py-3 pr-11 pl-4">
          <DialogTitle className="flex min-w-0 items-center gap-2 text-base font-medium">
            <span className="truncate">
              {isNew ? "New artifact template" : `Edit @${displayTemplateId ?? "template"}`}
            </span>
            {detail && (
              <span className="text-muted-foreground font-mono text-xs">v{detail.version}</span>
            )}
          </DialogTitle>
          <div className="flex flex-wrap items-center gap-1.5">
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
                      Restore v{v.version} · {formatArtifactDate(v.createdAtMs)}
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
              "grid min-h-0 flex-1 grid-cols-1 divide-y overflow-y-auto",
              showPreview && "md:grid-cols-2 md:divide-x md:divide-y-0"
            )}
          >
            <div className="flex min-h-fit min-w-0 flex-col gap-3 p-5 md:min-h-0 md:overflow-y-auto">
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
                  ref={htmlEditor}
                  value={html}
                  onChange={(e) => setHtml(e.target.value)}
                  className="min-h-[240px] flex-1 resize-none font-mono text-[11px] leading-relaxed"
                />
              </div>
            </div>

            {showPreview && (
              <div className="bg-background relative min-h-[280px]">
                <TemplatePreview
                  key={syncedKey}
                  html={html}
                  title={isNew ? newId || "Preview" : (templateId ?? "Preview")}
                  onEscape={() => htmlEditor.current?.focus()}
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
  const [search, setSearch] = useState("");
  const query = search.trim().replace(/^@/, "").toLowerCase();
  const matches = templates.filter(
    (template) => template.id.includes(query) || template.description.toLowerCase().includes(query)
  );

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
      <div className="space-y-1">
        <h2 className="text-foreground text-lg font-medium">Artifact templates</h2>
        <p className="text-text-secondary max-w-[60ch] text-base text-pretty">
          Type <span className="text-foreground font-medium">@</span> in chat to start from an
          enabled template.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-40 flex-1">
          <Search
            aria-hidden
            className="text-text-muted pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2"
          />
          <Input
            type="search"
            aria-label="Search templates"
            placeholder="Search templates…"
            className="h-8 pl-8 pointer-coarse:h-11 pointer-coarse:text-[16px]"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Button
          size="sm"
          className="gap-1.5 pointer-coarse:h-11"
          onClick={() => {
            setSearch("");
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
      ) : matches.length === 0 && query ? (
        <div
          role="status"
          className="text-text-secondary flex h-40 flex-col items-center justify-center gap-2"
        >
          No matching templates
          <Button size="sm" variant="ghost" onClick={() => setSearch("")}>
            Clear search
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,242px),1fr))] gap-4">
          {matches.map((tpl) => (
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
