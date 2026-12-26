/**
 * Parallel-dial call control (docs/dialers.md §4, §8):
 *   /twiml/campaign-answer          REST-dialed seller answered: first-answer-
 *                                   wins bridge, or abandon. Nothing waits on
 *                                   machine detection.
 *   /twiml/campaign-amd             the machine verdict, behind the call: a
 *                                   machine leaves the rep's line for the drop
 *   /twiml/campaign-vm-drop         what the redirected machine leg hears
 *   POST /v1/calls/:id/vm-drop      the rep calls it a machine: same move
 *   /twiml/campaign-bridge-complete winner's <Dial> finished — hangup
 *   /twiml/agent-park, /webhooks/telnyx/agent-leg
 *                                   the rep's leg, rung with the batch and
 *                                   parked until a seller answers
 * Fast-ack discipline: indexed lookups + small writes only; sibling cancels
 * go through a job (provider REST calls never run on this path).
 *
 * A held win (services/dial-sessions.ts confirmHeldWin, releaseHeldWin): with
 * the rep's parked leg and a detector that names a machine early, the first
 * answer does not cancel the other lines. A machine gives the batch back and
 * the rep's leg waits on; a person, or six seconds of nothing, cancels them.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  computeRetrySchedule,
  conferenceRoomName,
  isMachineAnsweredBy,
  resolveCampaignSettings,
  type CampaignSettings,
} from '@talkr/core';
import { enqueueJob, schema } from '@talkr/db';
import type { TelnyxVoiceProvider } from '@talkr/provider-telnyx';
import type { AppDeps } from '../app.js';
import { clientTargetsFor } from '../services/client-address.js';
import { kickJob } from '../services/job-kick.js';
import { receiveTwilioWebhook } from './webhooks.js';
import { joinsRoom, roomJoinTexml } from '../services/room-join.js';
import { joinRoomUrl, promotedRoom } from '../services/conference.js';
import {
  AGENT_PARK_SECONDS,
  agentLegOf,
  type AgentLeg,
  confirmHeldWin,
  releaseHeldWin,
  settleAgentLeg,
  evaluateAbandonmentCap,
  loadSessionById,
  publishSessionEvent,
  recomputeSessionCounters,
} from '../services/dial-sessions.js';

/** Quiet this long after a greeting means the machine is recording. */
const GREETING_QUIET_SECONDS = 2;
/**
 * The silence timer only starts once speech is heard, so a greeting that had
 * already finished would wait forever. ponytail: one cap for every machine;
 * a greeting longer than this gets the recording started over its tail.
 */
const GREETING_MAX_SECONDS = 20;

function sendTwiml(reply: FastifyReply, response: { contentType: string; body: string }): void {
  void reply.header('content-type', response.contentType).send(response.body);
}

type CallRow = typeof schema.calls.$inferSelect;

export function registerDialerTwimlRoutes(app: FastifyInstance, deps: AppDeps): void {
  const { config, dbh, logger } = deps;
  const provider = deps.provider as TelnyxVoiceProvider;

  async function journal(call: CallRow, eventType: string, dedupe: string, payload: unknown) {
    return dbh.db
      .insert(schema.callEvents)
      .values({
        orgId: call.orgId,
        callId: call.id,
        eventType,
        occurredAt: new Date(),
        source: 'system',
        dedupeToken: dedupe,
        payload: payload as Record<string, unknown>,
      })
      .onConflictDoNothing()
      .returning({ id: schema.callEvents.id });
  }

  /** Retry-schedule a campaign_lead still in_progress (guarded — idempotent). */
  async function retryScheduleLead(call: CallRow, outcome: string): Promise<void> {
    const raw = call.raw as Record<string, unknown>;
    const campaignLeadId = raw.campaignLeadId as string | undefined;
    const campaignId = raw.campaignId as string | undefined;
    if (!campaignLeadId || !campaignId) return;
    const [cl, campaign] = await Promise.all([
      dbh.db
        .select()
        .from(schema.campaignLeads)
        .where(eq(schema.campaignLeads.id, campaignLeadId))
        .limit(1)
        .then((r) => r[0]),
      dbh.db
        .select()
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, campaignId))
        .limit(1)
        .then((r) => r[0]),
    ]);
    if (!cl || cl.status !== 'in_progress' || !campaign) return;
    const settings = resolveCampaignSettings(campaign.settings as CampaignSettings);
    const retry = computeRetrySchedule(cl.attempts, settings, new Date());
    await dbh.db
      .update(schema.campaignLeads)
      .set({
        status: retry.status,
        nextAttemptAt: retry.nextAttemptAt,
        lastOutcome: retry.status === 'completed' ? 'max_attempts' : outcome,
      })
      .where(and(eq(schema.campaignLeads.id, cl.id), eq(schema.campaignLeads.status, 'in_progress')));
  }

  /**
   * A machine is on a line the rep may already be talking on: journal it once,
   * give the lead its machine outcome, then move the seller leg to the drop
   * (or hang it up) and release the rep's leg. `answeredBy` is the carrier's
   * verdict, or `machine_rep` when the rep called it. False when this call's
   * machine was already handled; `parked` when the rep's leg was kept up for
   * the lines still ringing instead of released.
   */
  async function takeOffRep(
    call: CallRow,
    session: NonNullable<Awaited<ReturnType<typeof loadSessionById>>>,
    settings: ReturnType<typeof resolveCampaignSettings>,
    answeredBy: string,
    sid: string | null,
    /** The greeting is still playing (an early verdict, or the rep's press): wait it out before the recording. */
    midGreeting = false,
  ): Promise<false | { parked: boolean }> {
    const raw = call.raw as Record<string, unknown>;
    const inserted = await journal(call, 'call.amd', `${sid ?? call.id}:amd:x`, {
      answeredBy,
      action: settings.amdAction,
    });
    if (inserted.length === 0) return false;
    await dbh.db.execute(sql`
      UPDATE calls SET raw = raw || jsonb_build_object('amdResult', ${answeredBy}::text)
      WHERE id = ${call.id}`);
    await retryScheduleLead(
      call,
      settings.amdAction === 'voicemail_drop' ? 'voicemail_dropped' : 'machine_hangup',
    );
    await recomputeSessionCounters(dbh.db, session.id);
    // A held win is given back: the other lines are still ringing, and the
    // rep's leg goes back to waiting for the next one to answer.
    const kept = await releaseHeldWin(dbh, call);
    const fresh = await loadSessionById(dbh.db, session.id);
    // Before the legs move, so the browser knows the hang-up it is about to
    // see is a machine, or (`parked`) that its line stays up for the batch.
    if (fresh) await publishSessionEvent(dbh, fresh, { event: 'amd', callId: call.id, answeredBy, ...(kept ? { parked: true } : {}) });

    // A second answer that lost the batch is already hearing the recording.
    const moveSeller = !(call.endedAt || raw.abandoned === true || !sid);
    if (!moveSeller && !kept?.park) return { parked: !!kept };
    try {
      if (moveSeller && settings.amdAction === 'voicemail_drop') {
        await provider.redirectCall(
          sid!,
          `${config.PUBLIC_BASE_URL}/twiml/campaign-vm-drop?call=${call.id}${midGreeting ? '&wait=1' : ''}`,
        );
      } else if (moveSeller) {
        await provider.hangupCall(sid!);
      }
      if (kept) {
        // After the seller has left the room, so the room ending does not take their leg with it.
        if (kept.park) {
          await provider.redirectCall(
            kept.park,
            `${config.PUBLIC_BASE_URL}/twiml/agent-park?session=${session.id}&batch=${String(raw.dialBatchId)}`,
          );
        }
        return { parked: true };
      }
      // A redirected seller leg can leave the rep's dialed leg up and silent.
      const repLegs = await dbh.db
        .select({ sid: schema.callLegs.providerCallId })
        .from(schema.callLegs)
        .where(
          and(
            eq(schema.callLegs.callId, call.id),
            eq(schema.callLegs.legRole, 'client'),
            isNull(schema.callLegs.endedAt),
          ),
        );
      await Promise.allSettled(repLegs.map((leg) => provider.hangupCall(leg.sid)));
    } catch (err) {
      logger.warn({ callId: call.id, err: (err as Error).message }, 'machine leg could not be moved off the rep');
    }
    return { parked: !!kept };
  }

  /** One side of a winner's room on the books, the way ensureRoom (services/conference.ts) writes it. */
  async function seatInRoom(call: CallRow, role: 'agent' | 'customer', sid: string | null): Promise<void> {
    if (!sid) return;
    await dbh.db
      .insert(schema.callParticipants)
      .values({
        orgId: call.orgId,
        callId: call.id,
        roomName: conferenceRoomName(call.id),
        providerParticipantId: sid,
        role,
        state: 'joined',
        joinedAt: new Date(),
        userId: role === 'agent' ? call.userId : null,
        address: role === 'agent' ? '' : call.toNumber,
        label: role === 'agent' ? 'You' : call.toNumber,
      })
      // The rep's parked leg is one leg for the whole batch: let go by a
      // machine, it sits in the next winner's room, and its rows go with it.
      .onConflictDoUpdate({
        target: schema.callParticipants.providerParticipantId,
        set: { callId: call.id, roomName: conferenceRoomName(call.id), state: 'joined', joinedAt: new Date(), leftAt: null },
        setWhere: role === 'agent' ? sql`${schema.callParticipants.callId} <> ${call.id}` : sql`false`,
      });
    if (role !== 'agent') return;
    // The rep's leg belongs to this call from here on (a machine verdict hangs it up by this row).
    await dbh.db
      .insert(schema.callLegs)
      .values({
        orgId: call.orgId,
        callId: call.id,
        legRole: 'client',
        provider: provider.name,
        providerCallId: sid,
        fromNumber: call.fromNumber,
        startedAt: new Date(),
        answeredAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.callLegs.providerCallId,
        set: { callId: call.id, fromNumber: call.fromNumber, answeredAt: new Date() },
        setWhere: sql`${schema.callLegs.callId} <> ${call.id}`,
      });
  }

  // -------------------------------------------------------------------------
  // /twiml/agent-park + /webhooks/telnyx/agent-leg — the rep's parked leg
  // -------------------------------------------------------------------------
  app.post('/twiml/agent-park', async (req, reply) => {
    const handled = await receiveTwilioWebhook(deps, req, 'ivr-select', { enqueueProcessing: false });
    if (!handled.valid) return reply.code(403).send('invalid signature');
    sendTwiml(reply, provider.buildParkResponse(AGENT_PARK_SECONDS));
    return reply;
  });

  app.post('/webhooks/telnyx/agent-leg', async (req, reply) => {
    const handled = await receiveTwilioWebhook(deps, req, 'agent-leg', { enqueueProcessing: false });
    if (!handled.valid) return reply.code(403).send('invalid signature');
    const { session: sessionId, batch } = handled.merged;
    const sid = handled.params.CallSid;
    const status = handled.params.CallStatus ?? '';
    const up = status === 'in-progress';
    const gone = ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(status);
    if (handled.duplicate || !sessionId || !sid || (!up && !gone)) return reply.code(200).send('ok');

    const waiting = await settleAgentLeg(dbh, sessionId, batch, sid, up ? 'up' : 'gone');
    if (gone) {
      await dbh.db.execute(sql`
        UPDATE call_legs SET status = 'completed', ended_at = now()
        WHERE provider_call_id = ${sid} AND ended_at IS NULL`);
    }
    const call = waiting
      ? (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, waiting)).limit(1))[0]
      : undefined;
    if (!call || call.endedAt) return reply.code(200).send('ok');

    if (up) {
      await seatInRoom(call, 'agent', sid);
      await provider
        .redirectCall(sid, joinRoomUrl(config, call.id, 'agent'))
        .catch((err: Error) => logger.warn({ callId: call.id, err: err.message }, 'parked rep leg did not move'));
      return reply.code(200).send('ok');
    }
    // The rep's browser never picked up and a seller is alone in the room:
    // the same end as a second answer, never a hold with nobody coming.
    const inserted = await journal(call, 'call.abandoned', `${call.providerCallId ?? call.id}:abandoned:x`, {
      reason: 'rep_unreachable',
      batchId: batch ?? null,
    });
    if (inserted.length > 0) {
      await dbh.db.execute(sql`
        UPDATE calls SET raw = raw || '{"abandoned": true}'::jsonb WHERE id = ${call.id}`);
      await retryScheduleLead(call, 'abandoned');
      await recomputeSessionCounters(dbh.db, sessionId);
      const fresh = await loadSessionById(dbh.db, sessionId);
      if (fresh) await publishSessionEvent(dbh, fresh, { event: 'abandoned', callId: call.id });
    }
    if (call.providerCallId) {
      await provider
        .redirectCall(call.providerCallId, `${config.PUBLIC_BASE_URL}/twiml/campaign-vm-drop?call=${call.id}`)
        .catch((err: Error) => logger.warn({ callId: call.id, err: err.message }, 'waiting seller not released'));
    }
    return reply.code(200).send('ok');
  });

  // -------------------------------------------------------------------------
  // /twiml/campaign-answer — the REST-dialed seller picked up
  // -------------------------------------------------------------------------
  app.post('/twiml/campaign-answer', async (req, reply) => {
    const handled = await receiveTwilioWebhook(deps, req, 'campaign-answer', {
      enqueueProcessing: false,
    });
    if (!handled.valid) return reply.code(403).send('invalid signature');

    const callId = handled.merged.call;
    const callSid = handled.params.CallSid;
    const call = callId
      ? (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1))[0]
      : undefined;
    const raw = (call?.raw ?? {}) as Record<string, unknown>;
    const sessionId = raw.dialSessionId as string | undefined;
    if (!call || !sessionId) {
      logger.warn({ callId, callSid }, 'campaign-answer for unknown session call');
      sendTwiml(reply, provider.buildHangupResponse());
      return reply;
    }
    const session = await loadSessionById(dbh.db, sessionId);
    const campaign = session
      ? (
          await dbh.db
            .select()
            .from(schema.campaigns)
            .where(eq(schema.campaigns.id, session.campaignId))
            .limit(1)
        )[0]
      : undefined;
    if (!session || !campaign) {
      sendTwiml(reply, provider.buildHangupResponse());
      return reply;
    }
    const settings = resolveCampaignSettings(campaign.settings as CampaignSettings);
    const q = `call=${call.id}`;

    // AMD (docs/dialers.md §8): a machine answered — configured action, never
    // a bridge. Journaled; lead retry-scheduled; excluded from connected and
    // from the abandonment denominator via raw.amdResult.
    const answeredBy = handled.params.AnsweredBy;
    if (settings.amdEnabled && isMachineAnsweredBy(answeredBy)) {
      const inserted = await journal(call, 'call.amd', `${callSid}:amd:x`, {
        answeredBy,
        action: settings.amdAction,
      });
      if (inserted.length > 0) {
        await dbh.db.execute(sql`
          UPDATE calls SET raw = raw || jsonb_build_object('amdResult', ${answeredBy}::text)
          WHERE id = ${call.id}`);
        await retryScheduleLead(
          call,
          settings.amdAction === 'voicemail_drop' ? 'voicemail_dropped' : 'machine_hangup',
        );
        await recomputeSessionCounters(dbh.db, session.id);
        const fresh = await loadSessionById(dbh.db, session.id);
        if (fresh) await publishSessionEvent(dbh, fresh, { event: 'amd', callId: call.id });
      }
      sendTwiml(
        reply,
        settings.amdAction === 'voicemail_drop'
          ? provider.buildVoicemailDropResponse(settings.amdVoicemailText, settings.amdVoicemailUrl)
          : provider.buildHangupResponse(),
      );
      return reply;
    }

    // A machine already let go (a held win given back) whose answer webhook
    // comes round again: it is with the recording, not a new answer.
    if (typeof raw.amdResult === 'string' && isMachineAnsweredBy(raw.amdResult) && raw.parallelWinner !== true) {
      sendTwiml(
        reply,
        settings.amdAction === 'voicemail_drop'
          ? provider.buildVoicemailDropResponse(settings.amdVoicemailText, settings.amdVoicemailUrl)
          : provider.buildHangupResponse(),
      );
      return reply;
    }

    // First answer wins: claim under the session row lock so two legs
    // answering in the same instant cannot both bridge.
    const batchId = raw.dialBatchId as string | undefined;
    const claim = await dbh.db.transaction(async (tx) => {
      const locked = await tx.execute(sql`SELECT meta FROM dial_sessions WHERE id = ${session.id} FOR UPDATE`);
      if (session.state === 'ended') return { won: false as const, reason: 'session_ended' };
      const alreadyMarked = (call.raw as Record<string, unknown>).parallelWinner === true;
      if (alreadyMarked) return { won: true as const, alreadyWon: true, room: null, held: false };
      if (batchId) {
        const winner = await tx.execute(sql`
          SELECT id FROM calls
          WHERE raw->>'dialBatchId' = ${batchId} AND raw->>'parallelWinner' = 'true'
          LIMIT 1`);
        if (winner.rows.length > 0) return { won: false as const, reason: 'rep_busy' };
      }
      // A rep's leg parked for this batch, or still picking up (AgentLeg):
      // the seller goes into the call's room and the rep's leg is moved in
      // beside them, so nobody waits for a browser to ring and answer.
      const leg = agentLegOf((locked.rows[0] as { meta?: unknown } | undefined)?.meta);
      const room =
        batchId && leg && leg.batchId === batchId && (leg.state === 'up' || leg.state === 'ringing') ? leg : null;
      // Held: the rep is put on this answer at once, but the other lines ring
      // on until the detector says a person is on it (a phone that is off
      // goes to voicemail two seconds in, and used to win the batch).
      const held = !!room && room.hold === true && raw.amdEarly === true && settings.amdEnabled;
      const stamp = room
        ? { parallelWinner: true, promotedRoom: conferenceRoomName(call.id), ...(held ? { winHeld: true, winAt: Date.now() } : {}) }
        : { parallelWinner: true };
      await tx.execute(sql`
        UPDATE calls SET raw = raw || ${JSON.stringify(stamp)}::jsonb WHERE id = ${call.id}`);
      if (room) {
        const next: AgentLeg =
          room.state === 'up'
            ? { ...room, state: 'bridged', pendingCallId: null }
            : { ...room, pendingCallId: call.id };
        await tx.execute(sql`
          UPDATE dial_sessions SET meta = meta || jsonb_build_object('agentLeg', ${JSON.stringify(next)}::jsonb)
          WHERE id = ${session.id}`);
      }
      return { won: true as const, alreadyWon: false, room, held };
    });

    if (claim.won) {
      // Cancel the losing legs through the queue (durable, exactly one job
      // per batch), and run that job now rather than on the worker's next
      // tick: on the serverless deployment the tick is a once-a-minute cron,
      // and a sibling that answered 26s after the winner (2026-10-29) was
      // abandoned, which tripped the cap and pinned the session to one line.
      // Capped so the winner's bridge TwiML is not held long.
      // It runs beside the rest of this request, not in front of it: the
      // person who just said hello is waiting on this response.
      let cancels: Promise<void> | undefined;
      if (batchId && !claim.alreadyWon && !claim.held) {
        await enqueueJob(dbh.db, {
          jobType: 'cancel-sibling-dials',
          payload: { dialBatchId: batchId, winnerCallId: call.id },
          dedupeKey: `cancel-siblings:${batchId}`,
          correlationId: call.correlationId,
        });
        cancels = kickJob(`cancel-siblings:${batchId}`, 1_500);
      }
      // The browser hears this before the invite: it arms its softphone to
      // take the bridge and shows the winner's card. The same callId tells it
      // which of the batch's lines the rep is now on.
      await publishSessionEvent(dbh, session, { event: 'bridged', callId: call.id });
      if (claim.room || promotedRoom(call)) {
        const room = claim.room;
        let move: Promise<unknown> | undefined;
        if (room) {
          await seatInRoom(call, 'customer', callSid ?? call.providerCallId);
          if (room.state === 'up' && room.sid) {
            await seatInRoom(call, 'agent', room.sid);
            move = provider
              .redirectCall(room.sid, joinRoomUrl(config, call.id, 'agent'))
              .catch((err: Error) => logger.warn({ callId: call.id, err: err.message }, 'parked rep leg did not move'));
          }
        }
        const texml = await roomJoinTexml(
          { dbh, provider, config },
          { ...call, raw: { ...raw, promotedRoom: conferenceRoomName(call.id) } },
          'customer',
        );
        await Promise.all([cancels, move]);
        sendTwiml(reply, texml);
        logger.info({ callId: call.id, sessionId: session.id }, 'parallel winner joined the rep in a room');
        return reply;
      }
      // The rep's browser is a SIP endpoint: ring the address their credential names.
      const { targets } = await clientTargetsFor(dbh, provider, [session.userId]);
      await cancels;
      sendTwiml(
        reply,
        provider.buildCampaignBridgeResponse({
          callerId: call.fromNumber,
          client: targets[0] ?? { userId: session.userId, sipUsername: null },
          talkrCallId: call.id,
          dialActionUrl: `${config.PUBLIC_BASE_URL}/twiml/campaign-bridge-complete?${q}`,
          statusCallbackUrl: `${config.PUBLIC_BASE_URL}/webhooks/telnyx/voice-status?${q}&leg=client`,
          recordingStatusCallbackUrl: `${config.PUBLIC_BASE_URL}/webhooks/telnyx/recording-status?${q}`,
        }),
      );
      logger.info({ callId: call.id, sessionId: session.id }, 'parallel winner bridged');
      return reply;
    }

    // ABANDONED (docs/dialers.md §7 C6): a human answered and no rep can
    // bridge. Journaled, counted, retry-scheduled, cap evaluated — and the
    // caller hears the rep's own recording (the campaign's voicemail clip,
    // "sorry I missed you, call me back") or, without one, an identification
    // message. Never silent dead air.
    const inserted = await journal(call, 'call.abandoned', `${callSid}:abandoned:x`, {
      reason: claim.reason,
      batchId: batchId ?? null,
    });
    if (inserted.length > 0) {
      await dbh.db.execute(sql`
        UPDATE calls SET raw = raw || '{"abandoned": true}'::jsonb WHERE id = ${call.id}`);
      await retryScheduleLead(call, 'abandoned');
      await recomputeSessionCounters(dbh.db, session.id);
      const fresh = await loadSessionById(dbh.db, session.id);
      if (fresh) {
        await publishSessionEvent(dbh, fresh, { event: 'abandoned', callId: call.id });
        await evaluateAbandonmentCap(dbh, fresh, settings);
      }
    }
    const org = (
      await dbh.db
        .select()
        .from(schema.organizations)
        .where(eq(schema.organizations.id, call.orgId))
        .limit(1)
    )[0];
    const orgSettings = (org?.settings ?? {}) as { dialerAbandonMessage?: string };
    const message =
      orgSettings.dialerAbandonMessage ??
      `You were called by ${org?.name ?? 'our office'} at ${call.fromNumber}. We are sorry we missed you and will try to reach you again. Goodbye.`;
    sendTwiml(reply, provider.buildRejectResponse(message, settings.amdVoicemailUrl));
    return reply;
  });

  // -------------------------------------------------------------------------
  // /twiml/campaign-amd — the carrier's machine verdict, behind the call
  // -------------------------------------------------------------------------
  // Detection does not hold the answer (dial-sessions.ts placeRestDial), so
  // whoever picked up is already on the rep's line when this lands. A machine
  // is taken off it: the seller leg goes to the drop (or is hung up) and the
  // rep's leg is released for the next batch. Same journal, lead outcome and
  // counters as a machine caught at the answer.
  app.post('/twiml/campaign-amd', async (req, reply) => {
    const handled = await receiveTwilioWebhook(deps, req, 'amd-status', { enqueueProcessing: false });
    if (!handled.valid) return reply.code(403).send('invalid signature');
    const callId = handled.merged.call;
    const answeredBy = handled.params.AnsweredBy;
    if (handled.duplicate || !callId) return reply.code(200).send('ok');
    // The rep is already talking on this line. Only a beep (or a fax tone) is
    // sure enough to take it away: the other verdicts come from timing rules
    // (3.5s of silence, a long first sentence), and a seller who lets the rep
    // talk first fits them. Those stay with the rep, who can hear what it is.
    // `machine_start` is taken from the premium detector (`p=1` on this URL):
    // it listens to the audio, files a quiet pickup under `unknown`, and
    // names a machine early enough that the rep is gone before its tone.
    // `hangup` campaigns run `Enable`, where `machine_start` is all there is.
    const sure = answeredBy === 'machine_end_beep' || answeredBy === 'fax';
    const early = answeredBy === 'machine_start';
    const premium = handled.merged.p === '1';
    const call = (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1))[0];
    const raw = (call?.raw ?? {}) as Record<string, unknown>;
    const sessionId = raw.dialSessionId as string | undefined;
    const session = call && sessionId ? await loadSessionById(dbh.db, sessionId) : undefined;
    const campaign = session
      ? (await dbh.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, session.campaignId)).limit(1))[0]
      : undefined;
    if (!call || !session || !campaign) return reply.code(200).send('ok');
    const settings = resolveCampaignSettings(campaign.settings as CampaignSettings);
    if (!isMachineAnsweredBy(answeredBy) || (!sure && !(early && (premium || settings.amdAction === 'hangup')))) {
      // Whoever answered stays with the rep. If the win was being held for
      // this verdict, it stands now and the other lines stop ringing.
      if (raw.winHeld === true) await confirmHeldWin(dbh, call);
      return reply.code(200).send('ok');
    }
    await takeOffRep(call, session, settings, answeredBy!, handled.params.CallSid || call.providerCallId, early);
    return reply.code(200).send('ok');
  });

  // -------------------------------------------------------------------------
  // POST /v1/calls/:id/vm-drop — the rep says it is a machine
  // -------------------------------------------------------------------------
  // The rep hears the greeting the moment a line answers. One press hands the
  // seller leg to the recording and frees the rep now, instead of holding
  // their line for as long as the recording plays (the browser-side drop).
  // `audio_url`: a recording other than the one the session is armed with.
  app.post('/v1/calls/:id/vm-drop', async (req, reply) => {
    const ctx = req.authCtx;
    if (!ctx) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const call = (
      await dbh.db
        .select()
        .from(schema.calls)
        .where(and(eq(schema.calls.id, id), eq(schema.calls.orgId, ctx.orgId)))
        .limit(1)
    )[0];
    if (!call || call.userId !== ctx.userId) return reply.code(404).send({ error: 'not_found' });
    const raw = call.raw as Record<string, unknown>;
    const sessionId = raw.dialSessionId as string | undefined;
    const session = sessionId && raw.dialMode === 'parallel' ? await loadSessionById(dbh.db, sessionId) : undefined;
    const campaign = session
      ? (await dbh.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, session.campaignId)).limit(1))[0]
      : undefined;
    // Not a line Talkr dialed for a session: the browser plays the recording itself.
    if (!session || !campaign) return reply.code(409).send({ error: 'not_a_session_line' });
    if (call.endedAt || !call.providerCallId) return reply.code(409).send({ error: 'call_not_active' });
    const audioUrl = (req.body as { audio_url?: unknown } | null)?.audio_url;
    if (typeof audioUrl === 'string' && /^https:\/\//.test(audioUrl) && audioUrl.length <= 2000) {
      await dbh.db.execute(sql`
        UPDATE calls SET raw = raw || jsonb_build_object('vmDropUrl', ${audioUrl}::text) WHERE id = ${call.id}`);
    }
    const settings = resolveCampaignSettings(campaign.settings as CampaignSettings);
    // The rep presses when they recognise the greeting, usually partway through it.
    const moved = await takeOffRep(call, session, { ...settings, amdAction: 'voicemail_drop' }, 'machine_rep', call.providerCallId, true);
    // `parked`: the rep's line was kept up for the lines still ringing, so the browser must not hang it up.
    return { ok: true, moved: !!moved, parked: moved ? moved.parked : false };
  });

  // -------------------------------------------------------------------------
  // /twiml/campaign-vm-drop — the machine leg, after the greeting
  // -------------------------------------------------------------------------
  app.post('/twiml/campaign-vm-drop', async (req, reply) => {
    const handled = await receiveTwilioWebhook(deps, req, 'campaign-vm-drop', { enqueueProcessing: false });
    if (!handled.valid) return reply.code(403).send('invalid signature');
    const callId = handled.merged.call;
    const call = callId
      ? (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1))[0]
      : undefined;
    const campaignId = (call?.raw as Record<string, unknown> | undefined)?.campaignId as string | undefined;
    const campaign = campaignId
      ? (await dbh.db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId)).limit(1))[0]
      : undefined;
    if (!campaign) {
      sendTwiml(reply, provider.buildHangupResponse());
      return reply;
    }
    // Still mid-greeting: listen until it goes quiet, then come back here
    // without `wait` for the recording. Nothing of ours is played meanwhile.
    if (handled.merged.wait === '1' && call) {
      sendTwiml(
        reply,
        provider.buildGreetingWaitResponse({
          actionUrl: `${config.PUBLIC_BASE_URL}/twiml/campaign-vm-drop?call=${call.id}`,
          silenceSeconds: GREETING_QUIET_SECONDS,
          maxSeconds: GREETING_MAX_SECONDS,
        }),
      );
      return reply;
    }
    const settings = resolveCampaignSettings(campaign.settings as CampaignSettings);
    const picked = (call?.raw as { vmDropUrl?: unknown } | undefined)?.vmDropUrl;
    sendTwiml(
      reply,
      provider.buildVoicemailDropResponse(
        settings.amdVoicemailText,
        typeof picked === 'string' ? picked : settings.amdVoicemailUrl,
      ),
    );
    return reply;
  });

  // -------------------------------------------------------------------------
  // /twiml/campaign-bridge-complete — winner's <Dial> finished
  // -------------------------------------------------------------------------
  app.post('/twiml/campaign-bridge-complete', async (req, reply) => {
    const handled = await receiveTwilioWebhook(deps, req, 'campaign-bridge-complete', {
      enqueueProcessing: false,
    });
    if (!handled.valid) return reply.code(403).send('invalid signature');
    const callId = handled.merged.call;
    const call = callId ? (await dbh.db.select().from(schema.calls).where(eq(schema.calls.id, callId)).limit(1))[0] : undefined;
    // The rep's leg was moved into a room (transfer, monitoring): the seller follows.
    if (joinsRoom(call)) {
      sendTwiml(reply, await roomJoinTexml({ dbh, provider, config }, call, 'customer'));
      return reply;
    }
    // The parent (seller) leg's terminal status callback carries the truth;
    // nothing to decide here — close the call politely.
    sendTwiml(reply, provider.buildHangupResponse());
    return reply;
  });
}
