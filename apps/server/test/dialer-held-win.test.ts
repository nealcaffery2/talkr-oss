/**
 * A voicemail that answers first must not end the batch (2026-11-24: three
 * lines out, a phone that was off went to voicemail two seconds in, won the
 * batch, and the two people still ringing were cancelled).
 *
 * With the rep's parked leg and a detector that names a machine early, the
 * first answer's win is held: the other lines keep ringing until detection
 * says a person is on it.
 *   machine            → the win is released, the rep's leg goes back to
 *                        waiting, the next line to answer is theirs
 *   person             → the other lines are cancelled then
 *   no verdict in 6 s  → the same, when the browser next asks about the batch
 *   client cannot hold → cancelled at the answer, as before
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '@talkr/db';
import { and, eq, sql } from 'drizzle-orm';
import { createTestContext, webhookPost, type TestContext } from './helpers.js';
import { voiceStatus } from './fixtures/texml.js';
import {
  adminAuth,
  attachByIds,
  createDialCampaign,
  getCall,
  getSession,
  makeLead,
  nextApi,
  repAuth,
  setPresence,
  startSessionApi,
  type MadeLead,
} from './dialer-helpers.js';

let ctx: TestContext;
let admin: Record<string, string>;
let rep: Record<string, string>;
let sessionId: string;
const leads: MadeLead[] = [];

type Leg = { batchId: string; sid: string | null; state: string; pendingCallId?: string | null; hold?: boolean };
type Raw = { parallelWinner?: boolean; winHeld?: boolean; amdResult?: string; abandoned?: boolean };

function answerParams(sid: string, answeredBy?: string): Record<string, string> {
  const p: Record<string, string> = {
    AccountSid: 'ACtest00000000000000000000000000',
    CallSid: sid,
    CallStatus: 'in-progress',
    Direction: 'outbound-api',
    ApiVersion: '2010-04-01',
  };
  if (answeredBy) p.AnsweredBy = answeredBy;
  return p;
}

const rawOf = async (id: string) => (await getCall(ctx, id)).raw as Raw;
const legOf = async (): Promise<Leg> => ((await getSession(ctx, sessionId)).meta as { agentLeg: Leg }).agentLeg;

/** Next (three lines), the browser asking for its leg, and the leg up. */
async function batch(opts: { hold: boolean }) {
  const result = await nextApi(ctx, rep, sessionId);
  expect(result.idle).toBe(false);
  expect(result.lines).toHaveLength(3);
  const batchId = (result as unknown as { batch_id: string }).batch_id;
  const calls = await Promise.all(result.lines!.map((l) => getCall(ctx, l.call.id)));
  const res = await ctx.app.inject({
    method: 'POST',
    url: `/v1/dial-sessions/${sessionId}/agent-leg`,
    headers: rep,
    payload: { batch_id: batchId, ...(opts.hold ? { hold: true } : {}) },
  });
  expect(res.json()).toEqual({ agent_leg: true });
  const agentSid = ctx.providerDials.at(-1)!.providerCallId;
  await webhookPost(ctx, `/webhooks/telnyx/agent-leg?session=${sessionId}&batch=${batchId}`, {
    AccountSid: 'ACtest00000000000000000000000000',
    CallSid: agentSid,
    CallStatus: 'in-progress',
  });
  return { batchId, calls, agentSid };
}

const answer = (callId: string, sid: string) => webhookPost(ctx, `/twiml/campaign-answer?call=${callId}`, answerParams(sid));
const verdict = (callId: string, sid: string, answeredBy: string) =>
  webhookPost(ctx, `/twiml/campaign-amd?call=${callId}&p=1`, answerParams(sid, answeredBy));

async function detail() {
  const res = await ctx.app.inject({ method: 'GET', url: `/v1/dial-sessions/${sessionId}`, headers: rep });
  expect(res.statusCode).toBe(200);
  return res.json() as { lines: Array<{ id: string; winner: boolean; answered_by: string | null }>; agent_leg: string | null };
}

/** Close out every line of a batch so the next one can dial. */
async function finishAll(calls: Array<{ id: string; providerCallId: string | null; toNumber: string }>, agentSid: string, batchId: string) {
  await webhookPost(ctx, `/webhooks/telnyx/agent-leg?session=${sessionId}&batch=${batchId}`, {
    AccountSid: 'ACtest00000000000000000000000000',
    CallSid: agentSid,
    CallStatus: 'completed',
  });
  for (const c of calls) {
    const path = `/webhooks/telnyx/voice-status?call=${c.id}&leg=pstn`;
    await webhookPost(ctx, path, voiceStatus({ callSid: c.providerCallId!, status: 'completed', sequence: 9, duration: 5, to: c.toNumber }));
  }
  await ctx.runner.drain();
}

beforeAll(async () => {
  ctx = await createTestContext();
  admin = await adminAuth();
  rep = await repAuth();
  for (let i = 0; i < 18; i++) leads.push(await makeLead(ctx, { name: `Held Win Seller ${i + 1}` }));
  const campaignId = await createDialCampaign(ctx, admin, {
    name: 'Held Win Drill',
    mode: 'parallel',
    settings: {
      callingWindowStart: '00:00', callingWindowEnd: '23:59', parallelLines: 3, maxAttemptsPerDay: 6,
      amdEnabled: true, amdAction: 'voicemail_drop', amdVoicemailText: 'Sorry I missed you.', amdDetection: 'premium',
    },
  });
  await attachByIds(ctx, admin, campaignId, leads.map((l) => l.leadId));
  await setPresence(ctx, ctx.seed.repId, 'available');
  await ctx.dbh.db.execute(sql`UPDATE organizations SET settings = settings || '{"dialerHotLine": true}'::jsonb`);
  sessionId = (await startSessionApi(ctx, rep, campaignId)).session!.id;
});
afterAll(async () => {
  await ctx.close();
});

describe('a win held until detection says who answered', () => {
  it('a voicemail that answers first is let go: the other lines ring on and the next answer is the rep\'s', async () => {
    const { batchId, calls, agentSid } = await batch({ hold: true });
    const [a, b, c] = calls as [typeof calls[number], typeof calls[number], typeof calls[number]];
    expect(await legOf()).toMatchObject({ state: 'up', hold: true });
    const canceled = ctx.canceledCalls.length;

    // First answer: the rep is put on it at once, and nobody else is cancelled yet.
    const first = await answer(a.id, a.providerCallId!);
    expect(first.body).toContain(`talkr-${a.id}`);
    await ctx.runner.drain();
    expect(ctx.canceledCalls.length).toBe(canceled);
    expect(await rawOf(a.id)).toMatchObject({ parallelWinner: true, winHeld: true });

    // It was a voicemail. The seller leg goes to the recording, the rep's leg back to waiting.
    const before = ctx.redirectedCalls.length;
    await verdict(a.id, a.providerCallId!, 'machine_start');
    const moved = ctx.redirectedCalls.slice(before);
    expect(moved).toContainEqual({ providerCallId: a.providerCallId, url: expect.stringContaining(`/twiml/campaign-vm-drop?call=${a.id}&wait=1`) });
    expect(moved).toContainEqual({ providerCallId: agentSid, url: expect.stringContaining('/twiml/agent-park') });
    const released = await rawOf(a.id);
    expect(released.amdResult).toBe('machine_start');
    expect(released.parallelWinner).not.toBe(true);
    expect(released.winHeld).not.toBe(true);
    expect(await legOf()).toMatchObject({ state: 'up', sid: agentSid, pendingCallId: null });
    await ctx.runner.drain();
    expect(ctx.canceledCalls.length).toBe(canceled);
    // What the browser reads when the stream dropped the event: its line is waiting again.
    const waiting = await detail();
    expect(waiting.agent_leg).toBe('up');
    expect(waiting.lines.find((l) => l.id === a.id)).toMatchObject({ winner: false, answered_by: 'machine_start' });

    // The second line answers: it wins, and the same leg is moved into its room.
    const again = ctx.redirectedCalls.length;
    const second = await answer(b.id, b.providerCallId!);
    expect(second.body).toContain(`talkr-${b.id}`);
    expect(ctx.redirectedCalls.slice(again)).toContainEqual({
      providerCallId: agentSid, url: expect.stringContaining(`/twiml/join-room?call=${b.id}&as=agent`),
    });
    expect(await rawOf(b.id)).toMatchObject({ parallelWinner: true, winHeld: true });
    expect(await legOf()).toMatchObject({ state: 'bridged' });
    // The rep's leg is on the second call's books, not left on the voicemail's.
    const repLeg = await ctx.dbh.db.select().from(schema.callLegs)
      .where(and(eq(schema.callLegs.providerCallId, agentSid), eq(schema.callLegs.legRole, 'client')));
    expect(repLeg.map((l) => l.callId)).toEqual([b.id]);
    const seat = await ctx.dbh.db.select().from(schema.callParticipants).where(eq(schema.callParticipants.providerParticipantId, agentSid));
    expect(seat.map((p) => [p.callId, p.state])).toEqual([[b.id, 'joined']]);

    // A person: now the last line is cancelled.
    await verdict(b.id, b.providerCallId!, 'human');
    await ctx.runner.drain();
    expect(ctx.canceledCalls.slice(canceled)).toEqual([c.providerCallId]);
    expect((await rawOf(b.id)).winHeld).not.toBe(true);
    expect((await detail()).lines.find((l) => l.id === b.id)).toMatchObject({ winner: true });

    await finishAll(calls, agentSid, batchId);
  });

  it('a fax hearing the recording is not cut off when another line wins', async () => {
    const { batchId, calls, agentSid } = await batch({ hold: true });
    const [a, b, c] = calls as [typeof calls[number], typeof calls[number], typeof calls[number]];
    await answer(a.id, a.providerCallId!);
    await verdict(a.id, a.providerCallId!, 'fax');
    const canceled = ctx.canceledCalls.length;
    await answer(b.id, b.providerCallId!);
    await verdict(b.id, b.providerCallId!, 'human');
    await ctx.runner.drain();
    expect(ctx.canceledCalls.slice(canceled)).toEqual([c.providerCallId]);
    await finishAll(calls, agentSid, batchId);
  });

  it('no verdict in six seconds is a person: the other lines are cancelled when the browser next asks', async () => {
    const { batchId, calls, agentSid } = await batch({ hold: true });
    const [a, b, c] = calls as [typeof calls[number], typeof calls[number], typeof calls[number]];
    const canceled = ctx.canceledCalls.length;
    await answer(a.id, a.providerCallId!);
    await detail();
    await ctx.runner.drain();
    expect(ctx.canceledCalls.length).toBe(canceled); // still inside the wait

    await ctx.dbh.db.execute(sql`
      UPDATE calls SET raw = raw || jsonb_build_object('winAt', ${Date.now() - 7_000}::bigint) WHERE id = ${a.id}`);
    await detail();
    await ctx.runner.drain();
    expect(ctx.canceledCalls.slice(canceled).sort()).toEqual([b.providerCallId, c.providerCallId].sort());
    expect(await rawOf(a.id)).toMatchObject({ parallelWinner: true });
    expect((await rawOf(a.id)).winHeld).not.toBe(true);
    await finishAll(calls, agentSid, batchId);
  });

  it('the rep calling it a voicemail gives the batch back the same way, and tells the browser to keep its line', async () => {
    const { batchId, calls, agentSid } = await batch({ hold: true });
    const a = calls[0]!;
    await answer(a.id, a.providerCallId!);
    const before = ctx.redirectedCalls.length;
    const res = await ctx.app.inject({ method: 'POST', url: `/v1/calls/${a.id}/vm-drop`, headers: rep, payload: {} });
    expect(res.json()).toEqual({ ok: true, moved: true, parked: true });
    expect(ctx.redirectedCalls.slice(before)).toContainEqual({ providerCallId: agentSid, url: expect.stringContaining('/twiml/agent-park') });
    expect((await rawOf(a.id)).parallelWinner).not.toBe(true);
    expect(await legOf()).toMatchObject({ state: 'up' });
    await finishAll(calls, agentSid, batchId);
  });

  it('a machine with nobody else still ringing ends the rep\'s leg, as before', async () => {
    const { batchId, calls, agentSid } = await batch({ hold: true });
    const [a, b, c] = calls as [typeof calls[number], typeof calls[number], typeof calls[number]];
    for (const x of [b, c]) {
      await webhookPost(ctx, `/webhooks/telnyx/voice-status?call=${x.id}&leg=pstn`,
        voiceStatus({ callSid: x.providerCallId!, status: 'no-answer', sequence: 3, to: x.toNumber }));
    }
    await ctx.runner.drain();
    await answer(a.id, a.providerCallId!);
    const before = ctx.redirectedCalls.length;
    await verdict(a.id, a.providerCallId!, 'machine_start');
    const moved = ctx.redirectedCalls.slice(before);
    expect(moved).toEqual([{ providerCallId: a.providerCallId, url: expect.stringContaining(`/twiml/campaign-vm-drop?call=${a.id}&wait=1`) }]);
    await finishAll(calls, agentSid, batchId);
  });

  it('a browser that cannot keep its line through a machine gets the old rule: cancelled at the answer', async () => {
    const { batchId, calls, agentSid } = await batch({ hold: false });
    const [a, b, c] = calls as [typeof calls[number], typeof calls[number], typeof calls[number]];
    const canceled = ctx.canceledCalls.length;
    await answer(a.id, a.providerCallId!);
    await ctx.runner.drain();
    expect(ctx.canceledCalls.slice(canceled).sort()).toEqual([b.providerCallId, c.providerCallId].sort());
    expect((await rawOf(a.id)).winHeld).not.toBe(true);
    // And its machine keeps the win on the books, which is how that browser knows not to open a wrap-up.
    await verdict(a.id, a.providerCallId!, 'machine_start');
    expect(await rawOf(a.id)).toMatchObject({ parallelWinner: true, amdResult: 'machine_start' });
    await finishAll(calls, agentSid, batchId);
  });
});
