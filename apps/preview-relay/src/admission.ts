// Atomic host tunnel admission for PreviewDO: pins machineId ownership to the first
// verified Deus Cloud account and guards single-use host tickets against replay.

import { admissionSchema, type HostAdmission } from "./tickets";

const TICKET_PREFIX = "ticket:";

export type HostAdmissionResult =
  | { ok: true; admission: HostAdmission }
  | { ok: false; status: 401 | 403; message: string };

export async function admitHostTunnel(
  ctx: DurableObjectState,
  rawHeader: string | null
): Promise<HostAdmissionResult> {
  if (!rawHeader) return { ok: false, status: 401, message: "Missing admission" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawHeader);
  } catch {
    return { ok: false, status: 401, message: "Invalid admission" };
  }
  const check = admissionSchema.safeParse(parsed);
  if (!check.success) return { ok: false, status: 401, message: "Invalid admission" };
  const admission = check.data;

  const outcome = await ctx.blockConcurrencyWhile(async () => {
    const now = Date.now();
    // Opportunistically clean expired tickets (bounded by recent host dials).
    const stored = await ctx.storage.list<number>({ prefix: TICKET_PREFIX });
    const expired: string[] = [];
    for (const [key, exp] of stored) {
      if (exp <= now) expired.push(key);
    }
    if (expired.length) await ctx.storage.delete(expired);

    const owner = await ctx.storage.get<string>("owner");
    if (owner && owner !== admission.accountId) {
      return {
        ok: false as const,
        status: 403 as const,
        message: "Machine belongs to another account",
      };
    }

    const ticketKey = `${TICKET_PREFIX}${admission.ticketId}`;
    if ((await ctx.storage.get<number>(ticketKey)) !== undefined) {
      return { ok: false as const, status: 401 as const, message: "Ticket already used" };
    }
    await ctx.storage.put(ticketKey, admission.expiresAt);
    if (!owner) await ctx.storage.put("owner", admission.accountId);
    return { ok: true as const };
  });

  if (!outcome.ok) return outcome;
  return { ok: true, admission };
}
