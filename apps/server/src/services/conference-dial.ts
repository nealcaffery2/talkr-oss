/**
 * Ringing the customer into a call's conference room
 * (docs/telephony-events.md §9.1).
 *
 * This is the one place that dials the far end, called from two:
 *
 *   1. inline on `POST /twiml/outbound-dial`, so the seller's phone starts
 *      ringing while the rep's browser leg is still connecting; and
 *   2. from the queued `conference-dial-customer` job, which recovers the
 *      call if that inline attempt failed.
 *
 * Why inline at all, when §1 says call-control paths make no provider REST
 * calls? Because the alternative was worse. The queue is drained by a cron
 * tick — once a minute on the serverless deployment (apps/server/vercel.json)
 * — so "one hop later" meant the rep sat listening to hold music for up to a
 * minute before the seller's phone even rang. The participant-add is a single
 * few-hundred-millisecond REST call against a ~15s TwiML budget, and it is
 * non-fatal: the caller logs a failure and still returns TwiML, so a provider
 * hiccup costs a fallback hop instead of a dead call.
 *
 * Exactly-once is the interesting part, because there are now two racers. The
 * customer-participant row cannot be the guard on its own — it only exists
 * *after* the provider call returns, so two attempts that start together
 * would both see an empty roster and both ring the seller. So the dial is
 * claimed first, with the journal-insert gate that cancel-sibling-dials
 * already uses: `call_events.dedupe_token` is uniquely indexed per call, so
 * exactly one attempt wins the insert and the loser stands down. A claim is
 * released only when the provider call itself failed, which is precisely the
 * case where the fallback must be free to try again.
 */

import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  callIdFromRoomName,
  customerParticipantParams,
  wantsAmd,
  conferenceRoomName,
  shouldDialCustomer,
  type VoiceProvider,
} from '@talkr/core';
import { schema, type DbHandle } from '@talkr/db';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import { clientAddressFor } from './client-address.js';

/**
 * How long after the inline attempt the fallback job becomes due. The inline
 * dial has finished long before this; the delay only stops a long-running
 * worker from racing it for no reason. On the serverless deployment the cron
 * tick is the real lower bound anyway.
 */
export const CONFERENCE_DIAL_FALLBACK_DELAY_MS = 5_000;

/** The journal entry that claims the dial. One per call, ever. */
const CLAIM_EVENT_TYPE = 'call.customer_dial_claimed';

/** Unique per call via the `call_events_dedupe_uq` partial index. */
export function customerDialClaimToken(callId: string): string {
  return `${callId}:conference-dial:x`;
}

export type CustomerDialOutcome =
  | { dialed: true; providerParticipantId: string }
  /** The rep hung up, or the call failed, before the dial happened. */
  | { dialed: false; reason: 'call_over' }
  /** The customer is already in the room — a retry of work already done. */
  | { dialed: false; reason: 'already_present' }
  /** The other path holds the claim: it is dialing now, or already did. */
  | { dialed: false; reason: 'claimed_elsewhere' };

export interface CustomerDialDeps {
  dbh: DbHandle;
  provider: VoiceProvider;
  config: Config;
  logger: Logger;
}

type CallRow = typeof schema.calls.$inferSelect;

/**
 * Dial the far end into the room the rep's browser just joined.
 *
 * Idempotent: safe to call from both paths, in either order, concurrently.
 * Throws only when the *provider* refused the dial — the caller decides
 * whether that is fatal (the job retries; the TwiML route does not).
 */
export async function dialCustomerIntoConference(
  deps: CustomerDialDeps,
  call: CallRow,
): Promise<CustomerDialOutcome> {
  const { dbh, provider, config, logger } = deps;

  if (!shouldDialCustomer({ status: call.status, endedAt: call.endedAt })) {
    return { dialed: false, reason: 'call_over' };
  }

  // Cheap short-circuit for the common fallback case: the inline dial already
  // ran a moment ago and the roster proves it.
  const existing = (
    await dbh.db
      .select({ id: schema.callParticipants.id })
      .from(schema.callParticipants)
      .where(
        and(
          eq(schema.callParticipants.callId, call.id),
          eq(schema.callParticipants.role, 'customer'),
        ),
      )
      .limit(1)
  )[0];
  if (existing) return { dialed: false, reason: 'already_present' };

  if (!(await claimDial(dbh, call))) return { dialed: false, reason: 'claimed_elsewhere' };

  const room = conferenceRoomName(call.id);
  let added;
  try {
    added = await provider.addParticipant(
      customerParticipantParams({
        callId: call.id,
        fromNumber: call.fromNumber,
        toNumber: call.toNumber,
        publicBaseUrl: config.PUBLIC_BASE_URL,
        amd: wantsAmd(call.raw),
      }),
    );
  } catch (err) {
    // The seller was never rung, so the claim is worthless — hand it back so
    // the fallback job (or its retry) can try again.
    await releaseDial(dbh, call).catch(() => undefined);
    throw err;
  }

  // Past this point the seller's phone is ringing. A failure here loses a
  // roster row, not the call: the conference participant-join callback
  // reconciles it, exactly as it does for parties we never inserted.
  await dbh.db
    .insert(schema.callParticipants)
    .values({
      orgId: call.orgId,
      callId: call.id,
      roomName: room,
      providerParticipantId: added.providerParticipantId,
      role: 'customer',
      state: 'ringing',
      address: call.toNumber,
      label: call.toNumber,
      raw: added.raw,
    })
    .onConflictDoNothing({ target: schema.callParticipants.providerParticipantId });

  logger.info(
    { callId: call.id, participant: added.providerParticipantId },
    'customer dialed into conference',
  );
  return { dialed: true, providerParticipantId: added.providerParticipantId };
}

/**
 * EARLY_CUSTOMER_DIAL: ring the far end while the rep's browser leg is still
 * connecting, instead of after it has joined the room. `1` is everyone; a
 * comma-separated list of user ids is those reps only (to try it on one line
 * before the floor gets it). Unset or `0`, nothing here runs.
 */
export const earlyCustomerDialEnabled = (userId?: string | null): boolean => {
  const v = (process.env.EARLY_CUSTOMER_DIAL ?? '').trim();
  return v === '1' || (!!userId && v.split(',').map((s) => s.trim()).includes(userId));
};

/** Marks the status callbacks of a call dialed this way (`&dial=early`). */
export const EARLY_DIAL_QUERY = 'dial=early';

/** The room TeXML the far end runs when they pick up: the same room the rep's leg joins, by name. */
export function customerJoinTexml(provider: VoiceProvider, publicBaseUrl: string, callId: string): { contentType: string; body: string } {
  return provider.buildConferenceResponse({
    roomName: conferenceRoomName(callId),
    // Whoever is first starts the room. The rep is nearly always first; a
    // seller who beats them waits in silence for the second or two it takes.
    startConferenceOnEnter: true,
    endConferenceOnExit: true,
    statusCallbackUrl: `${publicBaseUrl}/webhooks/telnyx/conference-status`,
    // A room takes its recording from the party that creates it, so both carry it.
    record: true,
    recordingStatusCallbackUrl: `${publicBaseUrl}/webhooks/telnyx/recording-status?call=${encodeURIComponent(callId)}`,
  });
}

/**
 * Ring the far end as a call of its own that joins the room by name when they
 * answer, started when the rep's browser reports it is ringing (the softphone
 * is alive and about to answer). The participant-add in
 * `dialCustomerIntoConference` cannot run this early: Telnyx addresses a room
 * by an id that exists only once a leg is in it, which is three to four
 * seconds later. Same claim, so the join hook and the fallback job stand down;
 * a dial the carrier refused releases the claim and they ring the seller the
 * old way. Throws only when the carrier refused.
 */
export async function dialCustomerEarly(deps: CustomerDialDeps, callId: string): Promise<CustomerDialOutcome> {
  const { dbh, provider, config, logger } = deps;
  const call = (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1))[0];
  if (!call || call.direction !== 'outbound' || !shouldDialCustomer({ status: call.status, endedAt: call.endedAt })) {
    return { dialed: false, reason: 'call_over' };
  }
  if (!(await claimDial(dbh, call, true))) return { dialed: false, reason: 'claimed_elsewhere' };

  const base = config.PUBLIC_BASE_URL;
  const q = `call=${encodeURIComponent(call.id)}`;
  let dial;
  try {
    dial = await provider.createCall({
      from: call.fromNumber,
      to: call.toNumber,
      answerUrl: `${base}/twiml/customer-join?${q}`,
      answerUrlMethod: 'POST',
      answerTexml: customerJoinTexml(provider, base, call.id).body,
      statusCallbackUrl: `${base}/webhooks/telnyx/voice-status?${q}&leg=pstn&${EARLY_DIAL_QUERY}`,
      timeoutSeconds: 30,
    });
  } catch (err) {
    await releaseDial(dbh, call).catch(() => undefined);
    throw err;
  }
  // The carrier may not name the leg here; its first status callback does (noteEarlyCustomerLeg).
  if (dial.providerCallId) await rosterCustomer(dbh, call, dial.providerCallId);
  logger.info({ callId: call.id, participant: dial.providerCallId || null }, 'customer dialed early');
  return { dialed: true, providerParticipantId: dial.providerCallId };
}

/**
 * The rep's own leg just answered on a call whose seller was dialed early.
 *
 * The browser tells "the seller picked up" from a `call.answered` journaled
 * after the dial claim (Clozr lib/ring-guard.ts `sellerState`): true while the
 * claim came after the rep's leg answered, and false now that it comes before.
 * Read as written, the rep's own answer stopped their ringback four seconds in
 * and they sat in silence while the seller's phone rang (2026-11-25, minutes
 * after early dialing went live). So the claim is re-timed to the rep's
 * answer: every later `call.answered` is the seller's again. Not when an
 * answer is already on the journal: that one is the seller's (they picked up
 * before the rep's leg was in), and the claim must stay behind it.
 */
export async function markEarlyDialRepAnswered(dbh: DbHandle, callId: string): Promise<void> {
  await dbh.db.execute(sql`
    UPDATE call_events SET occurred_at = now()
    WHERE call_id = ${callId} AND dedupe_token = ${customerDialClaimToken(callId)}
      AND NOT EXISTS (SELECT 1 FROM call_events a WHERE a.call_id = ${callId} AND a.event_type = 'call.answered')`);
}

/** The far end's row on the call's roster, once. */
async function rosterCustomer(dbh: DbHandle, call: CallRow, legSid: string): Promise<void> {
  await dbh.db
    .insert(schema.callParticipants)
    .values({
      orgId: call.orgId,
      callId: call.id,
      roomName: conferenceRoomName(call.id),
      providerParticipantId: legSid,
      role: 'customer',
      state: 'ringing',
      address: call.toNumber,
      label: call.toNumber,
    })
    .onConflictDoNothing({ target: schema.callParticipants.providerParticipantId });
}

/**
 * A status callback of an early-dialed far end. Puts the leg on the roster
 * the first time it is seen (the dial may have returned no id), and if the
 * call is already over (the rep hung up, or their browser leg failed, before
 * this leg had an id to cancel) stops it ringing now.
 */
export async function noteEarlyCustomerLeg(deps: CustomerDialDeps, callId: string, legSid: string): Promise<void> {
  const { dbh, provider, logger } = deps;
  const call = (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1))[0];
  if (!call) return;
  await rosterCustomer(dbh, call, legSid);
  if (shouldDialCustomer({ status: call.status, endedAt: call.endedAt })) return;
  await provider.cancelCall(legSid).catch(() => provider.hangupCall(legSid));
  await dbh.db
    .update(schema.callParticipants)
    .set({ state: 'left', leftAt: new Date() })
    .where(eq(schema.callParticipants.providerParticipantId, legSid));
  logger.info({ callId, participant: legSid }, 'early-dialed party stopped: the call was already over');
}

/**
 * The rep's browser leg ended without ever entering the room (they hung up
 * while connecting, the microphone was refused, the softphone never
 * answered). No room means no conference-end to cancel the far end
 * (`cancelRingingOnRoomEnd`), so whoever was dialed early is stopped here:
 * cancelled if still ringing, hung up if they had already answered into a
 * room nobody else will join. A rep who did join is left alone; their leaving
 * is the room's business (and a transfer hands the caller on). Returns how
 * many were stopped.
 */
export async function dropEarlyCustomerIfRepNeverJoined(deps: CustomerDialDeps, callId: string): Promise<number> {
  const { dbh, provider, logger } = deps;
  const roster = await dbh.db
    .select({
      id: schema.callParticipants.id,
      sid: schema.callParticipants.providerParticipantId,
      role: schema.callParticipants.role,
      state: schema.callParticipants.state,
      joinedAt: schema.callParticipants.joinedAt,
    })
    .from(schema.callParticipants)
    .where(eq(schema.callParticipants.callId, callId));
  if (roster.some((p) => p.role === 'agent' && p.joinedAt)) return 0;
  let stopped = 0;
  for (const p of roster) {
    if (p.role === 'agent' || p.state === 'left' || !p.sid) continue;
    try {
      await provider.cancelCall(p.sid).catch(() => provider.hangupCall(p.sid!));
    } catch (err) {
      logger.warn({ callId, participant: p.sid, err: (err as Error).message }, 'early-dialed party not stopped');
      continue;
    }
    await dbh.db.update(schema.callParticipants).set({ state: 'left', leftAt: new Date() }).where(eq(schema.callParticipants.id, p.id));
    stopped += 1;
  }
  if (stopped) logger.info({ callId, stopped }, 'early-dialed parties stopped: the rep never joined');
  return stopped;
}

/** Win the right to dial, or discover somebody else already has it. */
async function claimDial(dbh: DbHandle, call: CallRow, early = false): Promise<boolean> {
  const claimed = await dbh.db
    .insert(schema.callEvents)
    .values({
      orgId: call.orgId,
      callId: call.id,
      eventType: CLAIM_EVENT_TYPE,
      occurredAt: new Date(),
      source: 'system',
      dedupeToken: customerDialClaimToken(call.id),
      payload: { to: call.toNumber, ...(early ? { early: true } : {}) },
    })
    .onConflictDoNothing()
    .returning({ id: schema.callEvents.id });
  return claimed.length > 0;
}

/** Give the claim back after a dial that never reached the carrier. */
async function releaseDial(dbh: DbHandle, call: CallRow): Promise<void> {
  await dbh.db
    .delete(schema.callEvents)
    .where(
      and(
        eq(schema.callEvents.callId, call.id),
        eq(schema.callEvents.dedupeToken, customerDialClaimToken(call.id)),
      ),
    );
}

/** Why the participant-join hook stood down, beyond what the dial itself reports. */
export type AgentJoinDialOutcome =
  | CustomerDialOutcome
  | { dialed: false; reason: 'not_a_room_of_ours' | 'not_outbound' | 'not_the_agent' | 'bridge_mode' };

/**
 * The conference-status `participant-join` hook.
 *
 * On Telnyx the browser leg joins the room from TeXML shipped inline on the
 * dial, so nothing of ours runs between the rep answering and the room
 * existing — except this callback. It is also the first moment the room has
 * an id, which is the only thing Telnyx's participant REST accepts. When the
 * joiner is the rep on an outbound call, bind the leg, record the agent, and
 * ring the seller. The claim inside `dialCustomerIntoConference` makes a
 * second attempt a no-op. Throws only when the provider refused the dial — the
 * queued fallback retries then.
 */
export async function dialCustomerOnAgentJoin(
  deps: CustomerDialDeps,
  params: Record<string, string>,
): Promise<AgentJoinDialOutcome> {
  const { dbh, provider, config } = deps;
  if (config.CALL_CONTROL_MODE !== 'conference') return { dialed: false, reason: 'bridge_mode' };
  const friendlyName = params.FriendlyName ?? '';
  const callId = callIdFromRoomName(friendlyName);
  if (!callId) return { dialed: false, reason: 'not_a_room_of_ours' };
  const call = (
    await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1)
  )[0];
  if (!call) return { dialed: false, reason: 'not_a_room_of_ours' };

  // Whatever else happens, the provider now knows this room's id.
  if (params.ConferenceSid) provider.rememberConferenceSid?.(friendlyName, params.ConferenceSid);
  if (call.direction !== 'outbound') return { dialed: false, reason: 'not_outbound' };
  // A dialer bridge moved into a room for a transfer: both parties are already there.
  if ((call.raw as { promotedRoom?: unknown } | null)?.promotedRoom) return { dialed: false, reason: 'not_the_agent' };

  const legSid = params.CallSid;
  if (!legSid) return { dialed: false, reason: 'not_the_agent' };
  // The seller's leg carries the seller's number; the rep's carries a SIP address.
  if (params.To && sameNumber(params.To, call.toNumber)) return { dialed: false, reason: 'not_the_agent' };
  if (call.providerCallId && call.providerCallId !== legSid) return { dialed: false, reason: 'not_the_agent' };

  if (!call.providerCallId) {
    // The carrier returned no id at dial time. On an outbound call the first
    // leg into the room is the rep's — the same adoption outbound-dial does.
    await dbh.db
      .update(schema.calls)
      .set({ providerCallId: legSid })
      .where(and(eq(schema.calls.id, call.id), isNull(schema.calls.providerCallId)));
  }
  await dbh.db
    .insert(schema.callParticipants)
    .values({
      orgId: call.orgId,
      callId: call.id,
      roomName: conferenceRoomName(call.id),
      providerConferenceId: params.ConferenceSid ?? null,
      providerParticipantId: legSid,
      role: 'agent',
      state: 'joined',
      joinedAt: new Date(),
      userId: call.userId,
      address: call.userId ? await clientAddressFor(dbh, provider, call.userId).catch(() => '') : '',
      label: 'You',
    })
    .onConflictDoNothing({ target: schema.callParticipants.providerParticipantId });

  return dialCustomerIntoConference(deps, { ...call, providerCallId: call.providerCallId ?? legSid });
}

/** Same national number, however either side formatted it. */
function sameNumber(a: string, b: string): boolean {
  const tail = (s: string) => s.replace(/\D/g, '').slice(-10);
  const x = tail(a);
  return x.length >= 7 && x === tail(b);
}

/**
 * The conference-status `conference-end` hook.
 *
 * The seller is rung as a call of its own that joins the room only when they
 * pick up. If the rep's leg leaves first (they hang up, or the browser drops
 * it) while the seller is still ringing, the room ends without them, and the
 * seller answered into dead air that stayed open until they hung up. Once the
 * room is over, anyone still ringing into it is cancelled. Returns how many
 * were. Non-fatal per party: one failed cancel does not stop the rest.
 */
export async function cancelRingingOnRoomEnd(
  deps: CustomerDialDeps,
  params: Record<string, string>,
): Promise<number> {
  const { dbh, provider, logger } = deps;
  const callId = callIdFromRoomName(params.FriendlyName ?? '');
  if (!callId) return 0;
  const ringing = await dbh.db
    .select({ id: schema.callParticipants.id, sid: schema.callParticipants.providerParticipantId })
    .from(schema.callParticipants)
    .where(
      and(
        eq(schema.callParticipants.callId, callId),
        eq(schema.callParticipants.state, 'ringing'),
        ne(schema.callParticipants.role, 'agent'),
      ),
    );
  let cancelled = 0;
  for (const p of ringing) {
    if (!p.sid) continue;
    try {
      // Cancel is the verb for a ringing call; one that answered in the
      // meantime refuses it and is hung up instead.
      await provider.cancelCall(p.sid).catch(() => provider.hangupCall(p.sid!));
      cancelled += 1;
    } catch (err) {
      logger.warn({ callId, participant: p.sid, err: (err as Error).message }, 'ringing party not cancelled at room end');
      continue;
    }
    await dbh.db
      .update(schema.callParticipants)
      .set({ state: 'left', leftAt: new Date() })
      .where(eq(schema.callParticipants.id, p.id));
  }
  if (cancelled) logger.info({ callId, cancelled }, 'ringing parties cancelled at room end');
  return cancelled;
}
