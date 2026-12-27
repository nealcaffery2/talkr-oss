/**
 * Every finished call gets its disposition from what happened on it; no rep
 * picks one (2026-11-24). Rang out, busy, failed, a machine, a dropped
 * voicemail, a hang-up in seconds: known at the end of the call. A real
 * conversation: the call notes model's verdict once the recording is
 * transcribed (worker/transcribe-handlers.ts), or `other` if no verdict comes.
 *
 * Never overwrites a disposition that is already set: a CRM (CLOZR) that
 * logged the outcome itself, or a rep on an older client, keeps theirs.
 */

import { eq } from 'drizzle-orm';
import { autoDispositionSlug, type AiCallOutcome } from '@talkr/core';
import { schema, type DbHandle } from '@talkr/db';
import { CallServiceError, setDisposition } from './calls.js';

/** How long after the call ends a conversation waits for its transcript before it is filed as `other`. */
export const AUTO_DISPOSITION_FINAL_DELAY_MS = 20 * 60_000;

export type AutoDispositionResult = { slug: string | null; applied: boolean };

/**
 * `final`: the last look, so a conversation with no verdict is filed as
 * `other` rather than waiting on a transcript that is not coming.
 */
export async function applyAutoDisposition(
  dbh: DbHandle,
  callId: string,
  opts: { ai?: AiCallOutcome | null; final?: boolean } = {},
): Promise<AutoDispositionResult> {
  const call = (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1))[0];
  if (!call || call.dispositionId) return { slug: null, applied: false };
  // Still live: the end of the call decides.
  if (!call.endedAt && !['completed', 'no_answer', 'busy', 'failed', 'canceled'].includes(call.status)) {
    return { slug: null, applied: false };
  }
  const slug =
    autoDispositionSlug({
      status: call.status,
      answeredAt: call.answeredAt,
      durationSeconds: call.durationSeconds,
      raw: call.raw as Record<string, unknown> | null,
      ai: opts.ai ?? null,
    }) ?? (opts.final ? 'other' : null);
  if (!slug) return { slug: null, applied: false };
  try {
    await setDisposition(dbh, { orgId: call.orgId, userId: call.userId, system: true }, call.id, { dispositionSlug: slug });
    return { slug, applied: true };
  } catch (err) {
    // The org turned that disposition off: leave the call for a person, never fail the queue over it.
    // A rep got there first: theirs stands.
    if (err instanceof CallServiceError && ['invalid_disposition', 'already_disposed'].includes(err.code)) return { slug, applied: false };
    throw err;
  }
}
