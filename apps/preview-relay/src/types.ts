import type { PreviewDO } from "./preview-do";

export interface Bindings {
  PREVIEW: DurableObjectNamespace<PreviewDO>;
  ENVIRONMENT?: string;
  /** Wildcard preview base domain, e.g. `deuspreview.dev` or `localhost`. */
  PREVIEW_HOST_SUFFIX?: string;
  /** Deus Cloud ES256 public JWKS for verifying host admission tickets. */
  RELAY_TICKET_JWKS?: string;
}
