import type { PreviewRelayFrame } from "../../../shared/types/preview-tunnel";

export type Bindings = {
  PREVIEW: DurableObjectNamespace;
  ENVIRONMENT: string;
  PREVIEW_HOST_SUFFIX?: string;
  RELAY_TICKET_JWKS: string;
};

export interface HostConnection {
  ws: WebSocket;
  accountId: string;
  serverName: string | null;
  registered: boolean;
  retired: boolean;
  grants: Map<number, string>;
}

export interface HostSender {
  sendJson: (host: HostConnection, frame: PreviewRelayFrame) => boolean;
  sendBinary: (host: HostConnection, data: Uint8Array) => boolean;
  isCurrentHost: (host: HostConnection) => boolean;
  hasGrant: (host: HostConnection, port: number, key: string) => boolean;
}
