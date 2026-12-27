/**
 * `call.answered {callId, leg}` on the event stream: the browser has to tell
 * the seller's answer from the rep's own leg without polling the call
 * (docs/telephony-events.md §10).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { subscribeBus, type BusEvent, type BusSubscription } from '@talkr/db';
import { TEST_BASE_URL, TEST_DATABASE_URL, authHeader, createTestContext, webhookPost, type TestContext } from './helpers.js';
import { voiceStatus } from './fixtures/texml.js';

describe('which side answered, on the stream', () => {
  let t: TestContext;
  let rep: Record<string, string>;
  let bus: BusSubscription;
  const events: BusEvent[] = [];
  beforeAll(async () => {
    t = await createTestContext();
    rep = await authHeader('auth-rep-test-org');
    bus = await subscribeBus(TEST_DATABASE_URL, (e) => events.push(e));
  });
  afterAll(async () => {
    await bus.close();
    await t.close();
  });

  /** Everything published so far has been delivered once a marker sent after it comes back. */
  let markers = 0;
  async function answeredFor(callId: string): Promise<BusEvent[]> {
    const marker = `marker-${(markers += 1)}`;
    await t.dbh.pool.query(`SELECT pg_notify('talkr_events', $1)`, [JSON.stringify({ type: 'test.marker', orgId: 'x', callId: marker })]);
    await expect.poll(() => events.some((e) => e.type === 'test.marker' && e.callId === marker)).toBe(true);
    return events.filter((e) => e.type === 'call.answered' && e.callId === callId);
  }

  it('names the rep leg and the seller leg, once each, and leaves call.updated alone', async () => {
    const created = await t.app.inject({ method: 'POST', url: '/v1/calls', headers: rep, payload: { to_number: '+12165550301' } });
    expect(created.statusCode).toBe(201);
    const callId = created.json().call.id as string;
    const rung = await t.app.inject({ method: 'POST', url: `/v1/calls/${callId}/browser-leg`, headers: rep });
    expect(rung.statusCode).toBe(202);
    const repLeg = t.providerDials.at(-1)!;
    const repPath = repLeg.statusCallbackUrl.replace(TEST_BASE_URL, '');
    const sellerPath = `/webhooks/telnyx/voice-status?call=${callId}&leg=pstn`;

    // Ringing is not an answer.
    await webhookPost(t, repPath, voiceStatus({ callSid: repLeg.providerCallId, status: 'ringing', sequence: 1 }));
    expect(await answeredFor(callId)).toEqual([]);

    const repAnswer = voiceStatus({ callSid: repLeg.providerCallId, status: 'in-progress', sequence: 2 });
    await webhookPost(t, repPath, repAnswer);
    expect((await answeredFor(callId)).map((e) => e.leg)).toEqual(['agent']);

    await webhookPost(t, sellerPath, voiceStatus({ callSid: 'CAseller301', status: 'in-progress', sequence: 1 }));
    const answered = await answeredFor(callId);
    expect(answered.map((e) => e.leg)).toEqual(['agent', 'customer']);
    expect(answered[1]).toMatchObject({ type: 'call.answered', orgId: t.seed.orgId, userId: t.seed.repId, callId, leg: 'customer' });

    // A redelivered callback, and a third party's answer, announce nothing.
    await webhookPost(t, repPath, repAnswer);
    await webhookPost(t, `/webhooks/telnyx/voice-status?call=${callId}&leg=party`, voiceStatus({ callSid: 'CAparty301', status: 'in-progress', sequence: 1 }));
    expect(await answeredFor(callId)).toHaveLength(2);

    // Old clients: call.updated still carries the status and no leg.
    await t.runner.drain();
    const updates = () => events.filter((e) => e.type === 'call.updated' && e.callId === callId);
    await expect.poll(() => updates().some((e) => e.status === 'in_progress')).toBe(true);
    expect(updates().every((e) => e.leg === undefined)).toBe(true);
  });
});
