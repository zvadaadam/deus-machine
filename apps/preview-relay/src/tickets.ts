// Host admission verification for apps/preview-relay.
// Reuses Deus Cloud's existing ES256 host ticket keys (same JWKS as apps/cloud-relay)
// so no extra Deus Cloud endpoint is required.

import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { z } from "zod";
import { PREVIEW_PROTOCOL } from "../../../shared/types/preview-tunnel";

export { PREVIEW_PROTOCOL };
const TICKET_ISSUER = "deus-cloud";
const TICKET_AUDIENCE = "deus-relay";
const TICKET_TYPE = "deus-relay-ticket+jwt";
const MAX_TICKET_LIFETIME_S = 300;
const MAX_CLOCK_SKEW_S = 30;
const MAX_TICKET_LENGTH = 4096;

export const MACHINE_ID = /^[0-9a-f]{16}$/;

export const admissionSchema = z
  .object({
    accountId: z.string().min(1).max(256),
    machineId: z.string().regex(MACHINE_ID),
    role: z.literal("host"),
    ticketId: z.string().min(1).max(128),
    expiresAt: z.number().int(),
  })
  .strict();

export type HostAdmission = z.infer<typeof admissionSchema>;

const claimsSchema = z.object({
  sub: z.string().min(1).max(256),
  mid: z.string().regex(MACHINE_ID),
  role: z.literal("host"),
  jti: z.string().min(1).max(128),
  iat: z.number().int(),
  exp: z.number().int(),
});

export class TicketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TicketError";
  }
}

/** `Sec-WebSocket-Protocol: deus.preview.v1, <token>` → the token, or null. */
export function tokenFromProtocols(header: string | null | undefined): string | null {
  const offered = header?.split(",").map((part) => part.trim()) ?? [];
  if (offered.length !== 2 || offered[0] !== PREVIEW_PROTOCOL) return null;
  return offered[1] || null;
}

let cached: { source: string; keys: ReturnType<typeof createLocalJWKSet> } | null = null;

function keySet(source: string): ReturnType<typeof createLocalJWKSet> {
  if (cached?.source !== source) {
    cached = { source, keys: createLocalJWKSet(JSON.parse(source) as JSONWebKeySet) };
  }
  return cached.keys;
}

export async function verifyHostTicket(
  jwks: string | undefined,
  ticket: string,
  now = Date.now()
): Promise<HostAdmission> {
  if (!jwks) throw new TicketError("Preview relay ticket keys are not configured");
  if (ticket.length > MAX_TICKET_LENGTH) throw new TicketError("Ticket is too large");
  let keys: ReturnType<typeof createLocalJWKSet>;
  try {
    keys = keySet(jwks);
  } catch {
    throw new TicketError("Preview relay ticket keys are misconfigured");
  }
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(ticket, keys, {
      algorithms: ["ES256"],
      issuer: TICKET_ISSUER,
      audience: TICKET_AUDIENCE,
      typ: TICKET_TYPE,
      requiredClaims: ["sub", "jti", "iat", "exp"],
      currentDate: new Date(now),
    }));
  } catch {
    throw new TicketError("Ticket is invalid or expired");
  }
  const claims = claimsSchema.safeParse(payload);
  if (!claims.success) throw new TicketError("Ticket claims are invalid");
  const { sub, mid, role, jti, iat, exp } = claims.data;
  if (iat > Math.floor(now / 1000) + MAX_CLOCK_SKEW_S || exp - iat > MAX_TICKET_LIFETIME_S) {
    throw new TicketError("Ticket lifetime is invalid");
  }
  return { accountId: sub, machineId: mid, role, ticketId: jti, expiresAt: exp * 1000 };
}

/** Constant-time equality for ASCII capability keys and dial secrets. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
