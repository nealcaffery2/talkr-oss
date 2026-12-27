/**
 * EARLY_CUSTOMER_DIAL: the seller is rung when the rep's browser leg reports
 * ringing, as a call of its own that joins the room by name on answer, instead
 * of after the rep's leg has joined (services/conference-dial.ts).
 *
 * What has to hold: the seller is rung exactly once whichever path gets there,
 * a seller dialed early never rings into a call the rep never joined, and with
 * the switch off nothing changes.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@talkr/db';
import { TEST_BASE_URL, authHeader, createTestContext, webhookPost, type TestContext } from './helpers.js';
import { conferenceStatus, voiceStatus } from './fixtures/texml.js';

describe('seller dialed while the rep is still connecting', () => {
  let t: TestContext;
  let rep: Record<string, string>;
  beforeAll(async () => {
    t = await createTestContext({ provisionCredentials: false });
    rep = await authHeader('auth-rep-test-org');
    await t.dbh.db.insert(schema.telephonyCredentials).values({
      orgId: t.seed.orgId,
      userId: t.seed.repId,
      provider: 'telnyx',
      providerCredentialId: 'cred-rep-early',
      sipUsername: 'gencredrepearly',
    });
  });
  afterAll(async () => t.close());
  afterEach(() => { delete process.env.EARLY_CUSTOMER_DIAL; });

  /** A hand dial up to the point the server has rung the rep's browser. */
  async function ringRep(to: string, amd = false) {
    const created = await t.app.inject({ method: 'POST', url: '/v1/calls', headers: rep, payload: { to_number: to, ...(amd ? { amd: true } : {}) } });
    expect(created.statusCode).toBe(201);
    const call = created.json().call as { id: string; from_number: string };
    const rung = await t.app.inject({ method: 'POST', url: `/v1/calls/${call.id}/browser-leg`, headers: rep });
    expect(rung.statusCode).toBe(202);
    const repLeg = t.providerDials.at(-1)!;
    return { call, repLeg, statusPath: repLeg.statusCallbackUrl.replace(TEST_BASE_URL, '') };
  }
  const customers = async (callId: string) =>
    (await t.dbh.db.select().from(schema.callParticipants).where(eq(schema.callParticipants.callId, callId))).filter((p) => p.role === 'customer');

  it('off: the rep leg carries no marker and its ringing dials nobody', async () => {
    const { call, repLeg, statusPath } = await ringRep('+12165550201');
    expect(repLeg.statusCallbackUrl).toBe(`${TEST_BASE_URL}/webhooks/telnyx/voice-status?call=${call.id}&leg=client`);
    const dials = t.providerDials.length;
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    expect(t.providerDials).toHaveLength(dials);
  });

  it('on: the seller rings once, when the rep leg rings, and the join hook stands down', async () => {
    process.env.EARLY_CUSTOMER_DIAL = '1';
    const { call, repLeg, statusPath } = await ringRep('+12165550202');
    expect(statusPath).toBe(`/webhooks/telnyx/voice-status?call=${call.id}&leg=client&dial=early`);

    const added = t.conferenceOps.added.length;
    const res = await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    expect(res.statusCode).toBe(200);

    const seller = t.providerDials.at(-1)!;
    expect(seller.to).toBe('+12165550202');
    expect(seller.from).toBe(call.from_number);
    expect(seller.answerTexml).toContain(`talkr-${call.id}`);
    expect(seller.answerTexml).toContain('Conference');
    expect(seller.statusCallbackUrl).toBe(`${TEST_BASE_URL}/webhooks/telnyx/voice-status?call=${call.id}&leg=pstn&dial=early`);
    expect((await customers(call.id)).map((p) => `${p.providerParticipantId}:${p.state}`)).toEqual([`${seller.providerCallId}:ringing`]);

    // Ringing redelivered, the rep joining the room, and the fallback job: nobody rings the seller again.
    const dials = t.providerDials.length;
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 2 }));
    await webhookPost(t, '/webhooks/telnyx/conference-status',
      conferenceStatus({ event: 'participant-join', conferenceSid: 'CF_early_1', friendlyName: `talkr-${call.id}`, callSid: repLeg.providerCallId, sequence: 1 }));
    await t.runner.drain();
    expect(t.providerDials).toHaveLength(dials);
    expect(t.conferenceOps.added).toHaveLength(added);
    expect(await customers(call.id)).toHaveLength(1);
  });

  it("on: the rep's own answer is never read as the seller's, and the seller's still is", async () => {
    process.env.EARLY_CUSTOMER_DIAL = '1';
    const { call, repLeg, statusPath } = await ringRep('+12165550207');
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    const seller = t.providerDials.at(-1)!;
    // What the browser asks (Clozr lib/ring-guard.ts sellerState): an answer journaled after the dial claim.
    const sellerAnswered = async () => {
      const events = await t.dbh.db.select().from(schema.callEvents).where(eq(schema.callEvents.callId, call.id));
      const claim = events.find((e) => e.eventType === 'call.customer_dial_claimed')!;
      return events.some((e) => e.eventType === 'call.answered' && e.occurredAt.getTime() > claim.occurredAt.getTime());
    };

    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'in-progress', sequence: 2, timestamp: new Date(Date.now() - 800) }));
    await t.runner.drain();
    expect(await sellerAnswered()).toBe(false);

    await new Promise((r) => setTimeout(r, 30));
    await webhookPost(t, seller.statusCallbackUrl.replace(TEST_BASE_URL, ''),
      voiceStatus({ callSid: seller.providerCallId, status: 'in-progress', sequence: 1, to: '+12165550207', timestamp: new Date(Date.now() + 1500) }));
    await t.runner.drain();
    expect(await sellerAnswered()).toBe(true);
  });

  it('on: a seller who answers before the rep is in stays answered', async () => {
    process.env.EARLY_CUSTOMER_DIAL = '1';
    const { call, repLeg, statusPath } = await ringRep('+12165550208');
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    const seller = t.providerDials.at(-1)!;
    await webhookPost(t, seller.statusCallbackUrl.replace(TEST_BASE_URL, ''),
      voiceStatus({ callSid: seller.providerCallId, status: 'in-progress', sequence: 1, to: '+12165550208', timestamp: new Date(Date.now() + 1500) }));
    await t.runner.drain();
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'in-progress', sequence: 2, timestamp: new Date(Date.now() + 2500) }));
    await t.runner.drain();
    const events = await t.dbh.db.select().from(schema.callEvents).where(eq(schema.callEvents.callId, call.id));
    const claim = events.find((e) => e.eventType === 'call.customer_dial_claimed')!;
    expect(events.some((e) => e.eventType === 'call.answered' && e.occurredAt.getTime() > claim.occurredAt.getTime())).toBe(true);
  });

  it('on: a rep leg that ends without joining the room stops the seller ringing', async () => {
    process.env.EARLY_CUSTOMER_DIAL = '1';
    const { call, repLeg, statusPath } = await ringRep('+12165550203');
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    const seller = t.providerDials.at(-1)!;
    const before = t.canceledCalls.length;

    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'no-answer', sequence: 2 }));
    expect(t.canceledCalls.slice(before)).toEqual([seller.providerCallId]);
    expect((await customers(call.id)).map((p) => p.state)).toEqual(['left']);
  });

  it('on: a rep who joined and then hangs up is the room\'s business, not this hook\'s', async () => {
    process.env.EARLY_CUSTOMER_DIAL = '1';
    const { call, repLeg, statusPath } = await ringRep('+12165550204');
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    await webhookPost(t, '/webhooks/telnyx/conference-status',
      conferenceStatus({ event: 'participant-join', conferenceSid: 'CF_early_2', friendlyName: `talkr-${call.id}`, callSid: repLeg.providerCallId, sequence: 1 }));
    const before = t.canceledCalls.length;
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'completed', sequence: 3 }));
    expect(t.canceledCalls.slice(before)).toEqual([]);
  });

  it('on: a seller leg first heard of after the call ended is stopped then', async () => {
    process.env.EARLY_CUSTOMER_DIAL = '1';
    const { call, repLeg, statusPath } = await ringRep('+12165550205');
    await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    const seller = t.providerDials.at(-1)!;
    // The carrier named no leg at dial time, and the call ended before its first callback.
    await t.dbh.db.delete(schema.callParticipants).where(eq(schema.callParticipants.providerParticipantId, seller.providerCallId));
    await t.dbh.db.update(schema.calls).set({ status: 'canceled', endedAt: new Date() }).where(eq(schema.calls.id, call.id));
    const before = t.canceledCalls.length;

    await webhookPost(t, seller.statusCallbackUrl.replace(TEST_BASE_URL, ''), voiceStatus({ callSid: 'CA_late_seller_leg', status: 'initiated', sequence: 1, to: '+12165550205' }));
    expect(t.canceledCalls.slice(before)).toEqual(['CA_late_seller_leg']);
  });

  it('on: a refused early dial hands the seller back to the join hook', async () => {
    process.env.EARLY_CUSTOMER_DIAL = '1';
    const { call, repLeg, statusPath } = await ringRep('+12165550206');
    const real = t.provider.createCall.bind(t.provider);
    t.provider.createCall = async () => { throw new Error('carrier said no'); };
    try {
      const res = await webhookPost(t, statusPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
      expect(res.statusCode).toBe(200);
    } finally {
      t.provider.createCall = real;
    }
    expect(await customers(call.id)).toHaveLength(0);

    const added = t.conferenceOps.added.length;
    await webhookPost(t, '/webhooks/telnyx/conference-status',
      conferenceStatus({ event: 'participant-join', conferenceSid: 'CF_early_3', friendlyName: `talkr-${call.id}`, callSid: repLeg.providerCallId, sequence: 1 }));
    expect(t.conferenceOps.added).toHaveLength(added + 1);
    expect(t.conferenceOps.added.at(-1)!.to).toBe('+12165550206');
  });
});
