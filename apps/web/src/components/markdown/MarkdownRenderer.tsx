/**
 * MarkdownRenderer - Fast, secure markdown component for chat
 *
 * Features:
 * - INSTANT rendering (synchronous, no async plugins)
 * - Security: Sanitizes HTML (rehype-sanitize)
 * - Copy button on code blocks
 * - Progressive Shiki syntax highlighting (renders plain first, upgrades after)
 * - Configurable typography
 * - GFM support (tables, task lists, strikethrough)
 *
 * Performance Philosophy:
 * - Uses synchronous Markdown (not MarkdownHooks/Async)
 * - Code blocks render instantly as plain text (CSS-only)
 * - Shiki highlights asynchronously AFTER initial render (no blocking)
 * - Zero layout shift: same <code> element, inner content swapped
 *
 * Usage:
 * ```tsx
 * <MarkdownRenderer>{markdownString}</MarkdownRenderer>
 * <MarkdownRenderer allowHtml>{unsafeMarkdown}</MarkdownRenderer>
 * ```
 */

import { isValidElement, useMemo, useRef, type ComponentProps, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { cn } from "@/shared/lib/utils";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { CopyIcon } from "@/components/ui/copy-icon";
import { splitMarkdownArtifactEmbeds } from "@shared/artifacts";
import { ArtifactEmbedCard } from "@/features/artifacts/ui/ArtifactEmbedCard";
import { ShikiCodeBlock } from "./ShikiCodeBlock";
import { LazyMermaidDiagram } from "./LazyMermaidDiagram";
import { ArrowUpRight, FileText, Globe } from "lucide-react";

export interface MarkdownFileLink {
  path: string;
  disabled?: boolean;
  title?: string;
  target?: "browser" | "file" | "external";
}

export type MarkdownFileLinkResolution = string | MarkdownFileLink | null;

interface MarkdownRendererProps {
  children: string;
  className?: string;
  /** Allow raw HTML (with sanitization) - use with caution */
  allowHtml?: boolean;
  /** Custom prose classes (default: chat-optimized) */
  proseClassName?: string;
  /** A single newline is a line break, as in a chat or a GitHub comment; documents keep CommonMark's soft breaks. */
  breaks?: boolean;
  transformText?: NonNullable<React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>[number];
  resolveFileLink?: (href: string, label: string) => MarkdownFileLinkResolution;
  /** Owns every link, including which raw destinations may become an href. */
  renderImage?: (src: string, alt: string) => ReactNode;
  renderLink?: (href: string, children: ReactNode) => ReactNode;
  /** True while content is still streaming (hides incomplete trailing `<artifact` tags). */
  streaming?: boolean;
  onFileLinkOpen?: (path: string) => void | Promise<void>;
  onLinkOpen?: (href: string) => void | Promise<void>;
}

/**
 * Copy button for code blocks - Icon-only, subtle, Jony Ive style
 */
function CopyButton({ getText }: { getText: () => string }) {
  const { copy, copied } = useCopyToClipboard({ resetDelay: 1200 });

  return (
    <button
      type="button"
      onClick={() => {
        const text = getText();
        if (text) void copy(text);
      }}
      className={cn(
        // Proper alignment: pre has 8px top + 12px right padding
        // Button positioned at: 12px top (8+4 breathing), 16px right (12+4 breathing)
        "control-interaction absolute top-3 right-4",
        "rounded-lg p-1.5",
        "text-muted-foreground hover:text-foreground",
        "hover:bg-control-hover active:bg-control-pressed",
        "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
        copied && "text-success"
      )}
      aria-label={copied ? "Copied" : "Copy code"}
    >
      <CopyIcon copied={copied} className="size-3.5" />
    </button>
  );
}

// Stable component for code blocks — module-level to avoid remounts on parent re-render
function MarkdownCode({
  className,
  children,
  ...props
}: ComponentProps<"code"> & { node?: unknown }) {
  const { node: _node, ...rest } = props;
  const match = /language-([\w-]+)/.exec(className || "");
  const lang = match?.[1];

  if (lang === "mermaid") {
    const chart = String(children).replace(/\n$/, "");
    return <LazyMermaidDiagram chart={chart} />;
  }

  // Fenced code block — progressive Shiki highlighting
  if (lang) {
    const code = String(children).replace(/\n$/, "");
    return <ShikiCodeBlock language={lang} code={code} className={className} />;
  }

  // Inline code — render as-is
  return (
    <code className={className} {...rest}>
      {children}
    </code>
  );
}

// Stable component for pre blocks — useRef called unconditionally to satisfy Rules of Hooks
function MarkdownPre({ children, ...props }: ComponentProps<"pre"> & { node?: unknown }) {
  const { node: _node, ...rest } = props;
  const ref = useRef<HTMLPreElement>(null);

  // react-markdown passes <code> as a React element (type=MarkdownCode), not its
  // rendered output. For mermaid blocks, MarkdownCode returns a custom
  // component — detect it here via className and skip the <pre> wrapper.
  const childClassName =
    isValidElement<{ className?: unknown }>(children) &&
    typeof children.props.className === "string"
      ? children.props.className
      : "";
  if (/language-mermaid/.test(childClassName)) {
    return <>{children}</>;
  }

  return (
    <div className="group relative">
      <pre ref={ref} {...rest}>
        {children}
      </pre>
      <CopyButton getText={() => ref.current?.innerText ?? ""} />
    </div>
  );
}

// Stable component map — never recreated, prevents react-markdown from remounting elements
const markdownComponents: Components = {
  code: MarkdownCode,
  pre: MarkdownPre,
};

// Stable plugin arrays — module-level so ReactMarkdown never sees a new reference.
// Same pattern as markdownComponents above: avoids re-processing the pipeline on every render.
type RehypePlugins = NonNullable<ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>;
const REMARK_PLUGINS = [remarkGfm];
const REMARK_PLUGINS_BREAKS = [remarkGfm, remarkBreaks];
const REHYPE_PLUGINS_PLAIN: RehypePlugins = [];
const REHYPE_PLUGINS_HTML: RehypePlugins = [
  rehypeRaw,
  [
    rehypeSanitize,
    {
      ...defaultSchema,
      attributes: {
        ...defaultSchema.attributes,
        pre: [["className"]],
        code: [["className"]],
      },
    },
  ],
];

export function MarkdownRenderer({
  children,
  className = "",
  allowHtml = false,
  proseClassName,
  breaks = false,
  transformText,
  resolveFileLink,
  onFileLinkOpen,
  renderLink,
  renderImage,
  onLinkOpen,
  streaming = false,
}: MarkdownRendererProps) {
  const plugins = useMemo(() => {
    const base = breaks ? REMARK_PLUGINS_BREAKS : REMARK_PLUGINS;
    return transformText ? [...base, transformText] : base;
  }, [breaks, transformText]);
  const components = useMemo(() => {
    if (!renderImage && !renderLink && !resolveFileLink && !onLinkOpen) return markdownComponents;

    return {
      ...markdownComponents,
      ...(renderImage && {
        img: ({ src, alt }: { src?: string | Blob; alt?: string }) =>
          renderImage(typeof src === "string" ? src : "", alt ?? ""),
      }),
      a({ href, children, ...props }: ComponentProps<"a"> & { node?: unknown }) {
        const { node: _node, ...anchorProps } = props;
        if (renderLink) return renderLink(href ?? "", children);
        const label = getLinkLabel(children);
        const resolvedLink =
          href && resolveFileLink && onFileLinkOpen ? resolveFileLink(href, label) : null;
        const fileLink =
          typeof resolvedLink === "string"
            ? ({ path: resolvedLink, target: "file" } satisfies MarkdownFileLink)
            : resolvedLink;
        if (!fileLink) {
          if (href && onLinkOpen && shouldHandleMarkdownHref(href)) {
            return (
              <a
                href={href}
                {...anchorProps}
                className={cn(
                  "text-primary inline-flex max-w-full items-baseline gap-1 rounded-sm border-0 bg-transparent p-0 text-left font-medium underline underline-offset-2",
                  "hover:text-primary/80 focus-visible:ring-ring/60 focus-visible:ring-2 focus-visible:outline-none"
                )}
                title={`Open ${href}`}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void onLinkOpen(href);
                }}
              >
                <span className="truncate">{children}</span>
                <Globe className="relative top-0.5 h-3 w-3 shrink-0" />
              </a>
            );
          }

          return (
            <a href={href} {...anchorProps}>
              {children}
            </a>
          );
        }

        if (fileLink.disabled) {
          return (
            <span
              className="text-muted-foreground inline-flex max-w-full cursor-not-allowed items-baseline gap-1 rounded-sm font-medium underline decoration-dotted underline-offset-2 opacity-70"
              title={fileLink.title ?? `File not found: ${fileLink.path}`}
              aria-disabled="true"
            >
              <span className="truncate">{children}</span>
              <MarkdownLinkIcon target={fileLink.target ?? "file"} />
            </span>
          );
        }

        const fileLinkTitle = fileLink.title ?? `Open ${fileLink.path}`;
        return (
          <button
            type="button"
            className={cn(
              "text-primary decoration-primary/40 hover:decoration-primary inline-flex max-w-full cursor-pointer items-baseline gap-1 rounded-sm border-0 bg-transparent p-0 text-left font-medium underline underline-offset-2",
              "hover:text-primary/80 focus-visible:ring-ring/60 focus-visible:ring-2 focus-visible:outline-none"
            )}
            title={fileLinkTitle}
            aria-label={label.trim() ? undefined : fileLinkTitle}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void onFileLinkOpen?.(fileLink.path);
            }}
          >
            <span className="truncate">{children}</span>
            <MarkdownLinkIcon target={fileLink.target ?? "file"} />
          </button>
        );
      },
    };
  }, [renderImage, renderLink, onFileLinkOpen, onLinkOpen, resolveFileLink]);

  const segments = useMemo(
    () => splitMarkdownArtifactEmbeds(children, { streaming }),
    [children, streaming]
  );

  const urlTransform = renderLink
    ? (url: string, key: string, node: { tagName?: string }) =>
        node.tagName === "a" && key === "href" ? url : defaultUrlTransform(url)
    : undefined;

  return (
    <article className={cn(proseClassName, className)}>
      {segments.map((segment, idx) =>
        segment.kind === "artifact" && segment.id ? (
          <ArtifactEmbedCard
            key={`artifact:${segment.id}:${segment.version ?? "latest"}:${idx}`}
            artifactId={segment.id}
            version={segment.version}
          />
        ) : segment.kind === "markdown" ? (
          <ReactMarkdown
            key={`md:${idx}`}
            urlTransform={urlTransform}
            remarkPlugins={plugins}
            rehypePlugins={allowHtml ? REHYPE_PLUGINS_HTML : REHYPE_PLUGINS_PLAIN}
            components={components}
          >
            {segment.text}
          </ReactMarkdown>
        ) : null
      )}
    </article>
  );
}

function shouldHandleMarkdownHref(href: string): boolean {
  const trimmed = href.trim();
  if (/^(?:#|mailto:|tel:)/iu.test(trimmed)) return false;
  if (/^\/\//u.test(trimmed)) return true;
  if (/^www\./iu.test(trimmed)) return true;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]):\d+/iu.test(trimmed)) return true;
  const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):/iu)?.[1]?.toLowerCase();
  return scheme === "http" || scheme === "https";
}

function MarkdownLinkIcon({ target }: { target: MarkdownFileLink["target"] }) {
  const className = "relative top-0.5 h-3 w-3 shrink-0";
  if (target === "browser") return <Globe aria-hidden="true" className={className} />;
  if (target === "file") return <FileText aria-hidden="true" className={className} />;
  return <ArrowUpRight aria-hidden="true" className={className} />;
}

function getLinkLabel(children: unknown): string {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(getLinkLabel).join("");
  if (isValidElement(children))
    return getLinkLabel((children.props as { children?: unknown }).children);
  return "";
}
