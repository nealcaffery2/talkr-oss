/**
 * A rep's own line rings them while they are on a call (call waiting), a
 * callback hangs up the rep's dial still open to that caller, and a bridged
 * inbound call moves into a room so it can be transferred (2026-11-13).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@talkr/db';
import { authHeader, createTestContext, repAddress, rungUsers, webhookPost, type TestContext } from './helpers.js';
import { voiceStatus } from './fixtures/texml.js';

let ctx: TestContext;
let rep: Record<string, string>;
let admin: Record<string, string>;
let numberId: string;
const REP_LINE = '+15005550031';
const SELLER = '+15005550009';
const SELLER_OTHER = '+16145550188';
const hungUp: string[] = [];
/** Who the carrier says is in the room. */
let inRoom = ['CA_bridge_rep', 'CA_bridge_parent'];

beforeAll(async () => {
  ctx = await createTestContext({
    telnyxOverrides: {
      hangupCall: async (sid) => { hungUp.push(sid); },
      // The bridged call's two legs are in the room once redirected.
      listParticipants: async () => inRoom.map((providerParticipantId) => ({ providerParticipantId, hold: false, muted: false, raw: {} })),
    },
  });
  rep = await authHeader('auth-rep-test-org');
  admin = await authHeader('auth-admin-test-org');
  const { db } = ctx.dbh;
  numberId = (
    await db.insert(schema.phoneNumbers).values({
      orgId: ctx.seed.orgId,
      phoneE164: REP_LINE,
      providerNumberId: 'PN_rep_line',
      capabilities: { voice: true, sms: true, mms: false },
      assignedUserId: ctx.seed.repId,
    }).returning()
  )[0]!.id;
  for (const userId of [ctx.seed.repId, ctx.seed.adminId]) {
    await db.insert(schema.agentPresence).values({ userId, orgId: ctx.seed.orgId, status: 'available', lastSeenAt: new Date() })
      .onConflictDoUpdate({ target: schema.agentPresence.userId, set: { status: 'available', lastSeenAt: new Date() } });
  }
  const flow = {
    version: 2,
    start: 'owner',
    nodes: {
      owner: { type: 'ring', strategy: 'all', targets: [{ kind: 'user', user_id: ctx.seed.repId }], timeout_seconds: 20, no_answer: 'team' },
      team: { type: 'ring', strategy: 'all', targets: [{ kind: 'everyone' }], timeout_seconds: 20, no_answer: null },
    },
  };
  const saved = await ctx.app.inject({ method: 'PUT', url: `/v1/numbers/${numberId}/routing`, headers: admin, payload: { flow } });
  expect(saved.statusCode).toBe(200);
});
afterAll(async () => ctx.close());

function inbound(sid: string, from: string) {
  return { AccountSid: 'ACtest00000000000000000000000000', CallSid: sid, CallStatus: 'ringing', From: from, To: REP_LINE, Direction: 'inbound', ApiVersion: '2010-04-01' };
}

/** The rep on a live outbound call to `to` (answered, not ended). */
async function repOnCallTo(to: string, sid: string) {
  return (
    await ctx.dbh.db.insert(schema.calls).values({
      orgId: ctx.seed.orgId,
      direction: 'outbound',
      status: 'in_progress',
      userId: ctx.seed.repId,
      fromNumber: REP_LINE,
      toNumber: to,
      provider: 'telnyx',
      providerCallId: sid,
      answeredAt: new Date(),
    }).returning()
  )[0]!;
}

async function endCall(id: string) {
  await ctx.dbh.db.update(schema.calls).set({ status: 'completed', endedAt: new Date() }).where(eq(schema.calls.id, id));
}

describe('calls to a rep on a live call', () => {
  it('rings the line\'s own rep anyway (call waiting), not straight to the team', async () => {
    const busy = await repOnCallTo('+15125550100', 'CA_busy_other');
    const res = await webhookPost(ctx, '/twiml/inbound', inbound('CA_cw_1', SELLER_OTHER));
    expect(await rungUsers(ctx, res.body)).toEqual([ctx.seed.repId]);
    expect(hungUp).not.toContain('CA_busy_other');
    await endCall(busy.id);
  });

  it('hangs up the rep\'s dial still open to the caller who is calling back', async () => {
    const dangling = await repOnCallTo(SELLER, 'CA_dangling_dial');
    const res = await webhookPost(ctx, '/twiml/inbound', inbound('CA_cb_1', SELLER));
    expect(hungUp).toContain('CA_dangling_dial');
    expect(await rungUsers(ctx, res.body)).toContain(ctx.seed.repId);
    const events = await ctx.dbh.db.select().from(schema.callEvents).where(eq(schema.callEvents.callId, dangling.id));
    expect(events.map((e) => e.eventType)).toContain('call.ended_for_callback');
    await endCall(dangling.id);
  });
});

describe('transfer on a bridged inbound call', () => {
  it('moves the call into a room, keeps it alive while the teammate rings, and hands it over', async () => {
    const res = await webhookPost(ctx, '/twiml/inbound', inbound('CA_bridge_parent', SELLER_OTHER));
    expect(res.statusCode).toBe(200);
    const call = (await ctx.dbh.db.select().from(schema.calls).where(eq(schema.calls.providerCallId, 'CA_bridge_parent')))[0]!;
    // The rep's browser leg answers the ring.
    await webhookPost(
      ctx,
      `/webhooks/telnyx/voice-status?call=${call.id}&leg=client`,
      voiceStatus({ callSid: 'CA_bridge_rep', status: 'in-progress', sequence: 1, parentCallSid: 'CA_bridge_parent', to: await repAddress(ctx, ctx.seed.repId) }),
    );
    await ctx.runner.drain();

    const transfer = await ctx.app.inject({
      method: 'POST',
      url: `/v1/calls/${call.id}/transfer`,
      headers: rep,
      payload: { mode: 'warm', user_id: ctx.seed.adminId },
    });
    expect(transfer.statusCode).toBe(201);
    // Both legs are sent into the room, the caller's first: Telnyx hangs the caller up if only the rep's leg moves.
    const moved = ctx.redirectedCalls.filter((r) => r.url.includes('/twiml/join-room')).map((r) => `${r.providerCallId} ${r.url.split('as=')[1]}`);
    expect(moved).toEqual(['CA_bridge_parent customer', 'CA_bridge_rep agent']);
    const action = await webhookPost(ctx, `/twiml/flow?call=${call.id}&num=${numberId}&hops=0&node=owner`, {
      AccountSid: 'ACtest00000000000000000000000000', CallSid: 'CA_bridge_parent', CallStatus: 'in-progress', DialCallStatus: 'completed', From: SELLER_OTHER, To: REP_LINE,
    });
    expect(action.body).toContain(`talkr-${call.id}</Conference>`);

    // The teammate's browser is offered the call, and their leg ringing out is not the call ending.
    const offered = await ctx.app.inject({ method: 'GET', url: '/v1/calls/offered', headers: admin });
    expect(offered.statusCode).toBe(200);
    expect(offered.json().call.id).toBe(call.id);
    const teammate = (await ctx.dbh.db.select().from(schema.callParticipants).where(eq(schema.callParticipants.callId, call.id))).find((p) => p.role === 'teammate')!;
    await webhookPost(
      ctx,
      `/webhooks/telnyx/voice-status?call=${call.id}&leg=party`,
      voiceStatus({ callSid: teammate.providerParticipantId, status: 'ringing', sequence: 1 }),
    );
    await ctx.runner.drain();
    expect((await ctx.dbh.db.select().from(schema.calls).where(eq(schema.calls.id, call.id)))[0]!.endedAt).toBeNull();

    const done = await ctx.app.inject({ method: 'POST', url: `/v1/calls/${call.id}/transfer/complete`, headers: rep });
    expect(done.statusCode).toBe(200);
    expect((await ctx.dbh.db.select().from(schema.calls).where(eq(schema.calls.id, call.id)))[0]!.userId).toBe(ctx.seed.adminId);
    // A second Complete from the rep who handed it over is a no-op.
    const again = await ctx.app.inject({ method: 'POST', url: `/v1/calls/${call.id}/transfer/complete`, headers: rep });
    expect(again.statusCode).toBe(200);
  });

  it('rings the rep back into the room when their leg does not make it, and never drops the caller', async () => {
    await webhookPost(ctx, '/twiml/inbound', inbound('CA_lost_parent', '+16145550177'));
    const call = (await ctx.dbh.db.select().from(schema.calls).where(eq(schema.calls.providerCallId, 'CA_lost_parent')))[0]!;
    await webhookPost(
      ctx,
      `/webhooks/telnyx/voice-status?call=${call.id}&leg=client`,
      voiceStatus({ callSid: 'CA_lost_rep', status: 'in-progress', sequence: 1, parentCallSid: 'CA_lost_parent', to: await repAddress(ctx, ctx.seed.repId) }),
    );
    await ctx.runner.drain();
    inRoom = ['CA_lost_parent'];
    const added = ctx.conferenceOps.added.length;

    const first = await ctx.app.inject({ method: 'POST', url: `/v1/calls/${call.id}/transfer`, headers: rep, payload: { mode: 'warm', user_id: ctx.seed.adminId } });
    expect(first.statusCode).toBe(409);
    expect(ctx.redirectedCalls.find((r) => r.providerCallId === 'CA_lost_parent')!.url).toContain('as=customer');
    expect(ctx.conferenceOps.added.length).toBe(added + 1);
    expect(ctx.conferenceOps.added.at(-1)!.to).toBe(await repAddress(ctx, ctx.seed.repId));
    expect((await ctx.dbh.db.select().from(schema.calls).where(eq(schema.calls.id, call.id)))[0]!.endedAt).toBeNull();
    // Their browser is told the ring is this call coming back.
    const offered = await ctx.app.inject({ method: 'GET', url: '/v1/calls/offered', headers: rep });
    expect(offered.json().call.id).toBe(call.id);

    // Back in the room, the same transfer goes through.
    inRoom = ['CA_lost_parent', ctx.conferenceOps.added.at(-1)!.providerParticipantId];
    const second = await ctx.app.inject({ method: 'POST', url: `/v1/calls/${call.id}/transfer`, headers: rep, payload: { mode: 'warm', user_id: ctx.seed.adminId } });
    expect(second.statusCode).toBe(201);
  }, 20_000);
});
