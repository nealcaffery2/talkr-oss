/**
 * The rep's parked leg (services/dial-sessions.ts AgentLeg): rung with the
 * batch when the client asks, so the first seller to answer joins a room the
 * rep is already in.
 *   leg up, seller answers     → seller in the call's room, leg redirected in
 *   seller answers first       → seller waits in the room, leg follows when up
 *   leg never comes up         → the waiting seller hears the recording, abandoned
 *   client did not ask         → the browser is rung at the answer, as before
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '@talkr/db';
import { eq, sql } from 'drizzle-orm';
import { createTestContext, webhookPost, type TestContext, repAddress } from './helpers.js';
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

type Leg = { batchId: string; sid: string | null; state: string; pendingCallId?: string | null };

function answerParams(sid: string): Record<string, string> {
  return {
    AccountSid: 'ACtest00000000000000000000000000',
    CallSid: sid,
    CallStatus: 'in-progress',
    Direction: 'outbound-api',
    ApiVersion: '2010-04-01',
  };
}

/** Next, then the browser asking for its parked leg; returns the batch's one line and the leg's dial. */
async function nextWithLeg() {
  const result = await nextApi(ctx, rep, sessionId);
  expect(result.idle).toBe(false);
  const batchId = (result as unknown as { batch_id: string }).batch_id;
  const call = await getCall(ctx, result.lines![0]!.call.id);
  const asked = await askForLeg(batchId);
  expect(asked).toEqual({ agent_leg: true });
  const agentDial = ctx.providerDials.at(-1)!;
  return { call, sid: call.providerCallId!, batchId, agentDial };
}

async function askForLeg(batchId: string) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: `/v1/dial-sessions/${sessionId}/agent-leg`,
    headers: rep,
    payload: { batch_id: batchId },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as { agent_leg: boolean };
}

/** organizations.settings.dialerHotLine: true, or the user ids it is on for. */
async function hotLine(on: true | string[]) {
  await ctx.dbh.db.execute(sql`
    UPDATE organizations SET settings = settings || jsonb_build_object('dialerHotLine', ${JSON.stringify(on)}::jsonb)`);
}

async function legOf(): Promise<Leg> {
  return ((await getSession(ctx, sessionId)).meta as { agentLeg: Leg }).agentLeg;
}

async function legStatus(batchId: string, sid: string, status: string) {
  return webhookPost(ctx, `/webhooks/telnyx/agent-leg?session=${sessionId}&batch=${batchId}`, {
    AccountSid: 'ACtest00000000000000000000000000',
    CallSid: sid,
    CallStatus: status,
  });
}

async function finish(callId: string, sid: string, phone: string) {
  const path = `/webhooks/telnyx/voice-status?call=${callId}&leg=pstn`;
  await webhookPost(ctx, path, voiceStatus({ callSid: sid, status: 'in-progress', sequence: 1, to: phone }));
  await webhookPost(ctx, path, voiceStatus({ callSid: sid, status: 'completed', sequence: 2, duration: 9, to: phone }));
  await ctx.runner.drain();
}

beforeAll(async () => {
  ctx = await createTestContext();
  admin = await adminAuth();
  rep = await repAuth();
  for (let i = 0; i < 5; i++) leads.push(await makeLead(ctx, { name: `Hot Line Seller ${i + 1}` }));
  const campaignId = await createDialCampaign(ctx, admin, {
    name: 'Hot Line Drill',
    mode: 'parallel',
    settings: { callingWindowStart: '00:00', callingWindowEnd: '23:59', parallelLines: 1, maxAttemptsPerDay: 6 },
  });
  await attachByIds(ctx, admin, campaignId, leads.map((l) => l.leadId));
  await setPresence(ctx, ctx.seed.repId, 'available');
  await hotLine(true);
  sessionId = (await startSessionApi(ctx, rep, campaignId)).session!.id;
});
afterAll(async () => {
  await ctx.close();
});

describe('the parked rep leg', () => {
  it('is rung with the batch, and a seller who answers joins the room the rep is moved into', async () => {
    const { call, sid, batchId, agentDial } = await nextWithLeg();
    // The last dial of the batch is the rep's browser, held open and silent.
    expect(agentDial.to).toBe(await repAddress(ctx, ctx.seed.repId));
    expect(agentDial.from).toBe(call.fromNumber);
    expect(agentDial.answerTexml).toContain('<Pause');
    expect(agentDial.statusCallbackUrl).toContain(`/webhooks/telnyx/agent-leg?session=${sessionId}&batch=${batchId}`);
    expect(await legOf()).toMatchObject({ batchId, state: 'ringing', sid: agentDial.providerCallId });

    // The browser asking again (a retry) does not ring a second leg.
    const dials = ctx.providerDials.length;
    expect(await askForLeg(batchId)).toEqual({ agent_leg: true });
    expect(ctx.providerDials.length).toBe(dials);
    expect(await legOf()).toMatchObject({ batchId, sid: agentDial.providerCallId });

    await legStatus(batchId, agentDial.providerCallId, 'in-progress');
    expect(await legOf()).toMatchObject({ state: 'up', sid: agentDial.providerCallId });

    const before = ctx.redirectedCalls.length;
    const answer = await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(sid));
    expect(answer.body).toContain('<Conference');
    expect(answer.body).toContain(`talkr-${call.id}`);
    expect(answer.body).not.toContain('<Sip');
    expect(ctx.redirectedCalls.slice(before)).toEqual([
      { providerCallId: agentDial.providerCallId, url: expect.stringContaining(`/twiml/join-room?call=${call.id}&as=agent`) },
    ]);
    expect(await legOf()).toMatchObject({ state: 'bridged' });

    // On the books like any call in a room: transfer and monitoring read these rows.
    const fresh = await getCall(ctx, call.id);
    expect((fresh.raw as { promotedRoom?: string }).promotedRoom).toBe(`talkr-${call.id}`);
    const parties = await ctx.dbh.db
      .select()
      .from(schema.callParticipants)
      .where(eq(schema.callParticipants.callId, call.id));
    expect(parties.map((p) => p.role).sort()).toEqual(['agent', 'customer']);

    // The answer webhook delivered twice gives the same room, and moves the rep once.
    const again = await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(sid));
    expect(again.body).toContain(`talkr-${call.id}`);
    expect(ctx.redirectedCalls.length).toBe(before + 1);

    await legStatus(batchId, agentDial.providerCallId, 'completed');
    expect(await legOf()).toMatchObject({ state: 'gone' });
    await finish(call.id, sid, call.toNumber);
  });

  it('a seller who answers before the browser does waits in the room, and the leg follows', async () => {
    const { call, sid, batchId, agentDial } = await nextWithLeg();
    const before = ctx.redirectedCalls.length;
    const answer = await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(sid));
    expect(answer.body).toContain(`talkr-${call.id}`);
    expect(ctx.redirectedCalls.length).toBe(before); // nothing to move yet
    expect(await legOf()).toMatchObject({ state: 'ringing', pendingCallId: call.id });

    await legStatus(batchId, agentDial.providerCallId, 'in-progress');
    expect(ctx.redirectedCalls.slice(before)).toEqual([
      { providerCallId: agentDial.providerCallId, url: expect.stringContaining(`/twiml/join-room?call=${call.id}&as=agent`) },
    ]);
    expect(await legOf()).toMatchObject({ state: 'bridged', pendingCallId: null });

    await legStatus(batchId, agentDial.providerCallId, 'completed');
    await finish(call.id, sid, call.toNumber);
  });

  it('a seller left waiting for a browser that never answers hears the recording and counts as abandoned', async () => {
    const { call, sid, batchId, agentDial } = await nextWithLeg();
    await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(sid));
    const before = ctx.redirectedCalls.length;
    await legStatus(batchId, agentDial.providerCallId, 'no-answer');
    expect(ctx.redirectedCalls.slice(before)).toEqual([
      { providerCallId: sid, url: expect.stringContaining(`/twiml/campaign-vm-drop?call=${call.id}`) },
    ]);
    expect(((await getCall(ctx, call.id)).raw as { abandoned?: boolean }).abandoned).toBe(true);
    expect(await legOf()).toMatchObject({ state: 'gone', pendingCallId: null });
    await finish(call.id, sid, call.toNumber);
  });

  it('a client that does not ask is rung at the answer, as before', async () => {
    const dials = ctx.providerDials.length;
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    expect(ctx.providerDials.length).toBe(dials + 1); // the seller only
    const call = await getCall(ctx, result.lines![0]!.call.id);
    const answer = await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(call.providerCallId!));
    expect(answer.body).toContain('<Sip');
    expect(answer.body).not.toContain('<Conference');

    // Asking once the batch has its winner rings nothing: that call already rang the browser.
    const batchId = (result as unknown as { batch_id: string }).batch_id;
    expect(await askForLeg(batchId)).toEqual({ agent_leg: false });
    expect(ctx.providerDials.length).toBe(dials + 1);
    await finish(call.id, call.providerCallId!, call.toNumber);
  });

  it('is only for the reps the org has it on for', async () => {
    await hotLine(['00000000-0000-4000-8000-000000000000']);
    const dials = ctx.providerDials.length;
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    const batchId = (result as unknown as { batch_id: string }).batch_id;
    expect(await askForLeg(batchId)).toEqual({ agent_leg: false });
    expect(ctx.providerDials.length).toBe(dials + 1);
    const call = await getCall(ctx, result.lines![0]!.call.id);
    await finish(call.id, call.providerCallId!, call.toNumber);
  });
});
