import {
  ARTIFACT_ANNOTATION_REPLY,
  ARTIFACT_ANNOTATION_REQUEST,
  type ArtifactCommentMark,
} from "@shared/artifacts";

export interface AnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SnapshotElement {
  id: number;
  tag: string;
  text: string;
  bounds: AnnotationRect;
  visibleBounds: AnnotationRect;
  paintOrder: number;
  parentId?: number;
  role?: string;
  name?: string;
}

export interface AnnotationSnapshot {
  viewport: { width: number; height: number; scrollX: number; scrollY: number };
  elements: SnapshotElement[];
}

export interface DescribedElement {
  id: number;
  selector: string;
  html: string;
}

export interface ObservedPosition {
  id: number;
  bounds: AnnotationRect;
  visibleBounds: AnnotationRect;
}

export interface ObservedPositionsUpdate {
  viewport: { width: number; height: number; scrollX: number; scrollY: number };
  elements: ObservedPosition[];
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Typed postMessage RPC client speaking the exact Conductor-grade protocol of
 * `ANNOTATION_INSPECTOR_SCRIPT` in `shared/artifacts/bridge-scripts.ts`.
 */
export class ArtifactAnnotationBridge {
  private readonly pending = new Map<number, PendingRpc>();
  private readonly observers = new Map<number, (update: ObservedPositionsUpdate) => void>();
  private readonly iframe: HTMLIFrameElement;
  private nextRequestId = 1;

  constructor(iframe: HTMLIFrameElement) {
    this.iframe = iframe;
    window.addEventListener("message", this.handleMessage);
  }

  dispose(): void {
    for (const id of this.observers.keys()) {
      this.unobserve(id);
    }
    this.observers.clear();
    window.removeEventListener("message", this.handleMessage);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Annotation bridge disposed"));
    }
    this.pending.clear();
  }

  private handleMessage = (event: MessageEvent): void => {
    if (event.source !== this.iframe.contentWindow) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || data.type !== ARTIFACT_ANNOTATION_REPLY) return;
    const requestId = typeof data.requestId === "number" ? data.requestId : -1;

    if (data.kind === "positions") {
      const listener = this.observers.get(requestId);
      if (listener) {
        listener({
          viewport: data.viewport as ObservedPositionsUpdate["viewport"],
          elements: (data.elements as ObservedPosition[]) ?? [],
        });
      }
      return;
    }

    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(data);
  };

  private send<T>(payload: Record<string, unknown>, timeoutMs = 3000): Promise<T> {
    const targetWindow = this.iframe.contentWindow;
    if (!targetWindow) {
      return Promise.reject(new Error("Artifact iframe not ready"));
    }
    const requestId = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Annotation request "${String(payload.kind)}" timed out`));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      targetWindow.postMessage(
        {
          type: ARTIFACT_ANNOTATION_REQUEST,
          requestId,
          ...payload,
        },
        "*"
      );
    });
  }

  async snapshot(): Promise<AnnotationSnapshot> {
    const res = await this.send<{
      viewport: AnnotationSnapshot["viewport"];
      elements: SnapshotElement[];
    }>({ kind: "snapshot" });
    return { viewport: res.viewport, elements: res.elements ?? [] };
  }

  async describe(elementIds: number[]): Promise<DescribedElement[]> {
    if (elementIds.length === 0) return [];
    const res = await this.send<{ elements?: DescribedElement[] }>({
      kind: "describe",
      elementIds,
    });
    return res.elements ?? [];
  }

  async resolve(selectors: string[]): Promise<Array<{ element?: SnapshotElement }>> {
    if (selectors.length === 0) return [];
    const res = await this.send<{ matches?: Array<{ element?: SnapshotElement }> }>(
      { kind: "resolve", selectors },
      4000
    );
    return res.matches ?? [];
  }

  observe(elementIds: number[], onUpdate: (update: ObservedPositionsUpdate) => void): number {
    const targetWindow = this.iframe.contentWindow;
    const requestId = this.nextRequestId++;
    if (!targetWindow) return requestId;
    this.observers.set(requestId, onUpdate);
    targetWindow.postMessage(
      {
        type: ARTIFACT_ANNOTATION_REQUEST,
        requestId,
        kind: "observe",
        elementIds,
      },
      "*"
    );
    return requestId;
  }

  unobserve(requestId: number): void {
    this.observers.delete(requestId);
    const targetWindow = this.iframe.contentWindow;
    if (!targetWindow) return;
    targetWindow.postMessage(
      {
        type: ARTIFACT_ANNOTATION_REQUEST,
        requestId,
        kind: "unobserve",
      },
      "*"
    );
  }

  async scrollTo(target: {
    elementId?: number;
    pagePoint?: { x: number; y: number };
  }): Promise<void> {
    await this.send({ kind: "scrollTo", target });
  }
}

/**
 * Crops the captured window region around an annotated element or freehand
 * stroke, draws the crisp visual mark + number badge onto the crop, and
 * returns a PNG `File` ready to attach straight to the chat composer.
 */
export async function buildAnnotatedScreenshotFile(input: {
  captureDataUrl: string;
  viewportWidth: number;
  viewportHeight: number;
  mark: ArtifactCommentMark;
  targetRects?: AnnotationRect[];
  pinNumber: number;
  artifactTitle: string;
}): Promise<File | null> {
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode captured frame"));
      el.src = input.captureDataUrl;
    });

    const scaleX = img.naturalWidth / Math.max(1, input.viewportWidth);
    const scaleY = img.naturalHeight / Math.max(1, input.viewportHeight);
    const rects = input.targetRects ?? [];

    let minX = 0;
    let minY = 0;
    let maxX = input.viewportWidth;
    let maxY = input.viewportHeight;

    if (input.mark.kind === "element" && rects.length > 0) {
      minX = Math.min(...rects.map((r) => r.x));
      minY = Math.min(...rects.map((r) => r.y));
      maxX = Math.max(...rects.map((r) => r.x + r.width));
      maxY = Math.max(...rects.map((r) => r.y + r.height));
    } else if (input.mark.kind === "stroke" && input.mark.pagePoints.length > 0) {
      minX = Math.min(...input.mark.pagePoints.map((p) => p.x));
      minY = Math.min(...input.mark.pagePoints.map((p) => p.y));
      maxX = Math.max(...input.mark.pagePoints.map((p) => p.x));
      maxY = Math.max(...input.mark.pagePoints.map((p) => p.y));
    }

    const pad = 72;
    const cropX = Math.max(0, Math.floor(minX - pad));
    const cropY = Math.max(0, Math.floor(minY - pad));
    const cropRight = Math.min(input.viewportWidth, Math.ceil(maxX + pad));
    const cropBottom = Math.min(input.viewportHeight, Math.ceil(maxY + pad));
    const cropW = Math.max(120, cropRight - cropX);
    const cropH = Math.max(90, cropBottom - cropY);

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(cropW * scaleX);
    canvas.height = Math.round(cropH * scaleY);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.drawImage(
      img,
      cropX * scaleX,
      cropY * scaleY,
      cropW * scaleX,
      cropH * scaleY,
      0,
      0,
      canvas.width,
      canvas.height
    );

    ctx.save();
    ctx.scale(scaleX, scaleY);
    ctx.translate(-cropX, -cropY);

    const theme = getComputedStyle(document.documentElement);
    const accent = theme.getPropertyValue("--primary").trim();
    if (input.mark.kind === "element" && rects.length > 0) {
      ctx.fillStyle = `color-mix(in oklab, ${accent} 14%, transparent)`;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.5;
      for (const r of rects) {
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.width, r.height, 6);
        ctx.fill();
        ctx.stroke();
      }

      const primary = rects[0];
      drawPinBadge(ctx, primary.x + primary.width - 2, primary.y + 2, input.pinNumber, theme);
    } else if (input.mark.kind === "stroke" && input.mark.pagePoints.length > 1) {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 3.5;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      const first = input.mark.pagePoints[0];
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < input.mark.pagePoints.length; i += 1) {
        ctx.lineTo(input.mark.pagePoints[i].x, input.mark.pagePoints[i].y);
      }
      ctx.stroke();

      drawPinBadge(ctx, first.x, first.y, input.pinNumber, theme);
    }

    ctx.restore();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/png")
    );
    if (!blob) return null;

    const slug = input.artifactTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    return new File([blob], `artifact-${slug || "note"}-pin-${input.pinNumber}.png`, {
      type: "image/png",
    });
  } catch {
    return null;
  }
}

function drawPinBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  num: number,
  theme: CSSStyleDeclaration
): void {
  const radius = 11;
  ctx.fillStyle = theme.getPropertyValue("--primary").trim();
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = theme.getPropertyValue("--background").trim();
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = theme.getPropertyValue("--primary-foreground").trim();
  ctx.font = `600 11px ${theme.fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(num), x, y + 0.5);
}
