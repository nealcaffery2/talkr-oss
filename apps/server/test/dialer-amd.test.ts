/**
 * Phase 5 AMD (docs/dialers.md §8), all via fixture payloads with genuine
 * signed webhooks — live AMD accuracy is untested until real Twilio exists:
 *   machine + action=hangup         → <Hangup/>, journaled, retry-scheduled
 *   machine + action=voicemail_drop → <Say>org text</Say><Hangup/>, outcome
 *                                     voicemail_dropped, retry-scheduled
 *   human                           → normal bridge
 * Machine-answered calls are excluded from connected counts.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { schema } from '@talkr/db';
import { createTestContext, webhookPost, type TestContext, repAddress } from './helpers.js';
import { voiceStatus } from './fixtures/texml.js';
import {
  adminAuth,
  attachByIds,
  campaignLeadRow,
  createDialCampaign,
  getCall,
  getSession,
  makeLead,
  nextApi,
  repAuth,
  runDialerWatch,
  setPresence,
  startSessionApi,
  type MadeLead,
} from './dialer-helpers.js';

let ctx: TestContext;
let admin: Record<string, string>;
let rep: Record<string, string>;
let campaignId: string;
let sessionId: string;
let leads: MadeLead[] = [];

const AMD_BASE = {
  callingWindowStart: '00:00',
  callingWindowEnd: '23:59',
  parallelLines: 1,
  amdEnabled: true,
  maxAttemptsPerDay: 6,
};
const DROP_TEXT = 'Hi, this is Your Company about your property. We will try you again. Goodbye.';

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

async function finishRestCall(callId: string, sid: string, phone: string) {
  const path = `/webhooks/telnyx/voice-status?call=${callId}&leg=pstn`;
  await webhookPost(ctx, path, voiceStatus({ callSid: sid, status: 'in-progress', sequence: 1, to: phone }));
  await webhookPost(ctx, path, voiceStatus({ callSid: sid, status: 'completed', sequence: 2, duration: 12, to: phone }));
  await ctx.runner.drain();
}

beforeAll(async () => {
  ctx = await createTestContext();
  admin = await adminAuth();
  rep = await repAuth();
  for (let i = 0; i < 7; i++) leads.push(await makeLead(ctx, { name: `AMD Seller ${i + 1}` }));
  campaignId = await createDialCampaign(ctx, admin, {
    name: 'AMD Drill',
    mode: 'parallel',
    settings: { ...AMD_BASE, amdAction: 'hangup' },
  });
  await attachByIds(ctx, admin, campaignId, leads.map((l) => l.leadId));
  await setPresence(ctx, ctx.seed.repId, 'available');
  const started = await startSessionApi(ctx, rep, campaignId);
  sessionId = started.session!.id;
});
afterAll(async () => {
  await ctx.close();
});

describe('AMD machine handling', () => {
  it('hangup action: machine_start hangs up, journals, and retry-schedules the lead', async () => {
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    const dial = ctx.providerDials.at(-1)!;
    expect(dial.machineDetection).toBe('enable'); // report-at-answer variant
    const call = await getCall(ctx, result.lines![0]!.call.id);
    const lead = leads.find((l) => l.phone === call.toNumber)!;

    const res = await webhookPost(
      ctx,
      `/twiml/campaign-answer?call=${call.id}`,
      answerParams(call.providerCallId!, 'machine_start'),
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Hangup/>');
    expect(res.body).not.toContain('<Say>');
    expect(res.body).not.toContain('<Dial');

    const fresh = await getCall(ctx, call.id);
    expect((fresh.raw as { amdResult?: string }).amdResult).toBe('machine_start');
    const events = await ctx.dbh.db
      .select()
      .from(schema.callEvents)
      .where(eq(schema.callEvents.callId, call.id));
    const amd = events.find((e) => e.eventType === 'call.amd');
    expect(amd).toBeTruthy();
    expect(amd!.payload).toMatchObject({ answeredBy: 'machine_start', action: 'hangup' });

    const cl = await campaignLeadRow(ctx, campaignId, lead.leadId);
    expect(cl.status).toBe('pending');
    expect(cl.lastOutcome).toBe('machine_hangup');
    expect(cl.nextAttemptAt).not.toBeNull();
    expect(cl.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

    // A duplicate delivery of the same answer webhook changes nothing.
    const scheduled = cl.nextAttemptAt!.getTime();
    await webhookPost(
      ctx,
      `/twiml/campaign-answer?call=${call.id}`,
      answerParams(call.providerCallId!, 'machine_start'),
    );
    const again = await campaignLeadRow(ctx, campaignId, lead.leadId);
    expect(again.nextAttemptAt!.getTime()).toBe(scheduled);

    // The call still ends through the normal pipeline; machine pickups are
    // excluded from connected counts.
    await finishRestCall(call.id, call.providerCallId!, call.toNumber);
    expect((await getCall(ctx, call.id)).status).toBe('completed');
    const session = await getSession(ctx, sessionId);
    expect(session.connectedCount).toBe(0);
  });

  it('voicemail_drop action: says the org-configured text, outcome voicemail_dropped', async () => {
    await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/campaigns/${campaignId}`,
      headers: admin,
      payload: { settings: { ...AMD_BASE, amdAction: 'voicemail_drop', amdVoicemailText: DROP_TEXT } },
    });
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    const dial = ctx.providerDials.at(-1)!;
    expect(dial.machineDetection).toBe('detect_message_end'); // drop lands after the greeting
    // Detection runs behind the call: nobody who answers waits on the verdict.
    expect(dial.asyncAmdStatusCallbackUrl).toContain(`/twiml/campaign-amd?call=${result.lines![0]!.call.id}`);
    const call = await getCall(ctx, result.lines![0]!.call.id);
    const lead = leads.find((l) => l.phone === call.toNumber)!;

    const res = await webhookPost(
      ctx,
      `/twiml/campaign-answer?call=${call.id}`,
      answerParams(call.providerCallId!, 'machine_end_beep'),
    );
    expect(res.body).toContain(`<Say>${DROP_TEXT}</Say>`);
    expect(res.body).toContain('<Hangup/>');

    const cl = await campaignLeadRow(ctx, campaignId, lead.leadId);
    expect(cl.status).toBe('pending');
    expect(cl.lastOutcome).toBe('voicemail_dropped');
    expect(cl.nextAttemptAt).not.toBeNull();

    await finishRestCall(call.id, call.providerCallId!, call.toNumber);
  });

  it('a human answer proceeds to the normal bridge', async () => {
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    const call = await getCall(ctx, result.lines![0]!.call.id);

    const res = await webhookPost(
      ctx,
      `/twiml/campaign-answer?call=${call.id}`,
      answerParams(call.providerCallId!, 'human'),
    );
    expect(res.body).toContain('<Dial');
    expect(res.body).toContain(await repAddress(ctx, ctx.seed.repId));
    expect(res.body).not.toContain('<Say>');

    await finishRestCall(call.id, call.providerCallId!, call.toNumber);
    await runDialerWatch(ctx); // counters recompute rides the watcher
    const session = await getSession(ctx, sessionId);
    expect(session.connectedCount).toBe(1); // the human call counts
    expect(session.dialedCount).toBe(3); // machine pickups still dialed, never connected
  });

  // 2026-11-24: detection held the answer, so the seller who picked up heard
  // dead air until the carrier decided and was gone before the rep was on.
  it('the answer is bridged with no verdict; a machine verdict behind the call takes the seller to the drop', async () => {
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    const call = await getCall(ctx, result.lines![0]!.call.id);
    const lead = leads.find((l) => l.phone === call.toNumber)!;
    const sid = call.providerCallId!;

    // Answered: no AnsweredBy on the request, and the rep is rung at once.
    const answer = await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(sid));
    expect(answer.body).toContain('<Dial');
    expect(answer.body).toContain(await repAddress(ctx, ctx.seed.repId));

    const before = ctx.redirectedCalls.length;
    const verdict = await webhookPost(ctx, `/twiml/campaign-amd?call=${call.id}`, answerParams(sid, 'machine_end_beep'));
    expect(verdict.statusCode).toBe(200);
    expect(ctx.redirectedCalls.slice(before)).toEqual([
      { providerCallId: sid, url: expect.stringContaining(`/twiml/campaign-vm-drop?call=${call.id}`) },
    ]);
    const drop = await webhookPost(ctx, `/twiml/campaign-vm-drop?call=${call.id}`, answerParams(sid));
    expect(drop.body).toContain(`<Say>${DROP_TEXT}</Say>`);
    expect(drop.body).toContain('<Hangup/>');

    expect(((await getCall(ctx, call.id)).raw as { amdResult?: string }).amdResult).toBe('machine_end_beep');
    const cl = await campaignLeadRow(ctx, campaignId, lead.leadId);
    expect(cl.lastOutcome).toBe('voicemail_dropped');
    expect(cl.status).toBe('pending');

    // The carrier repeating the verdict moves nothing twice.
    await webhookPost(ctx, `/twiml/campaign-amd?call=${call.id}`, answerParams(sid, 'machine_end_beep'));
    expect(ctx.redirectedCalls.length).toBe(before + 1);

    await finishRestCall(call.id, sid, call.toNumber);
    await runDialerWatch(ctx);
    expect((await getSession(ctx, sessionId)).connectedCount).toBe(1); // still only the earlier human
  });

  it('a human verdict, or a machine guessed from timing, leaves the conversation alone', async () => {
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    const call = await getCall(ctx, result.lines![0]!.call.id);
    const sid = call.providerCallId!;
    await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(sid));

    const before = ctx.redirectedCalls.length;
    // No beep: the rep is talking to whoever this is, and a quiet seller looks the same to the carrier.
    for (const answeredBy of ['human', 'unknown', 'machine_start', 'machine_end_silence', 'machine_end_other']) {
      const res = await webhookPost(ctx, `/twiml/campaign-amd?call=${call.id}`, answerParams(sid, answeredBy));
      expect(res.statusCode).toBe(200);
    }
    expect(ctx.redirectedCalls.length).toBe(before);
    expect(((await getCall(ctx, call.id)).raw as { amdResult?: string }).amdResult).toBeUndefined();

    await finishRestCall(call.id, sid, call.toNumber);
    await runDialerWatch(ctx);
    expect((await getSession(ctx, sessionId)).connectedCount).toBe(2);
  });

  it('the rep calls it a machine: the seller leg goes to the picked recording and the rep is free', async () => {
    await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/campaigns/${campaignId}`,
      headers: admin,
      payload: { settings: { ...AMD_BASE, amdAction: 'voicemail_drop', amdVoicemailText: DROP_TEXT, amdDetection: 'premium' } },
    });
    const result = await nextApi(ctx, rep, sessionId);
    expect(result.idle).toBe(false);
    const premiumDial = ctx.providerDials.at(-1)!;
    expect(premiumDial.machineDetectionMode).toBe('premium');
    // Premium names the machine early, so the verdict is asked for at detection, not at the tone.
    expect(premiumDial.machineDetection).toBe('enable');
    expect(premiumDial.asyncAmdStatusCallbackUrl).toContain('&p=1');
    const call = await getCall(ctx, result.lines![0]!.call.id);
    const lead = leads.find((l) => l.phone === call.toNumber)!;
    const sid = call.providerCallId!;
    await webhookPost(ctx, `/twiml/campaign-answer?call=${call.id}`, answerParams(sid));

    const before = ctx.redirectedCalls.length;
    const clip = 'https://files.example.test/clip.wav?token=abc';
    const press = await ctx.app.inject({
      method: 'POST',
      url: `/v1/calls/${call.id}/vm-drop`,
      headers: rep,
      payload: { audio_url: clip },
    });
    expect(press.statusCode).toBe(200);
    expect(press.json()).toMatchObject({ ok: true, moved: true });
    // Pressed mid-greeting: the leg waits for the greeting to go quiet before anything plays.
    expect(ctx.redirectedCalls.slice(before)).toEqual([
      { providerCallId: sid, url: expect.stringContaining(`/twiml/campaign-vm-drop?call=${call.id}&wait=1`) },
    ]);
    const wait = await webhookPost(ctx, `/twiml/campaign-vm-drop?call=${call.id}&wait=1`, answerParams(sid));
    expect(wait.body).toContain('<Record');
    expect(wait.body).toContain('playBeep="false"'); // no tone of ours on anybody's voicemail
    expect(wait.body).not.toContain('<Play>');
    expect(wait.body).toContain(`/twiml/campaign-vm-drop?call=${call.id}"`);
    const drop = await webhookPost(ctx, `/twiml/campaign-vm-drop?call=${call.id}`, answerParams(sid));
    expect(drop.body).toContain('<Play>https://files.example.test/clip.wav?token=abc</Play>');
    expect(drop.body).toContain('<Hangup/>');

    expect(((await getCall(ctx, call.id)).raw as { amdResult?: string }).amdResult).toBe('machine_rep');
    expect((await campaignLeadRow(ctx, campaignId, lead.leadId)).lastOutcome).toBe('voicemail_dropped');

    // A second press, and the carrier's own beep verdict after it, move nothing again.
    const again = await ctx.app.inject({ method: 'POST', url: `/v1/calls/${call.id}/vm-drop`, headers: rep, payload: {} });
    expect(again.json()).toMatchObject({ moved: false });
    await webhookPost(ctx, `/twiml/campaign-amd?call=${call.id}`, answerParams(sid, 'machine_end_beep'));
    expect(ctx.redirectedCalls.length).toBe(before + 1);

    // The org can put every session on premium without touching the campaign.
    await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/campaigns/${campaignId}`,
      headers: admin,
      payload: { settings: { ...AMD_BASE, amdAction: 'voicemail_drop', amdVoicemailText: DROP_TEXT } },
    });
    await ctx.dbh.db.execute(
      sql`UPDATE organizations SET settings = settings || '{"dialerAmdDetection": "premium"}'::jsonb`,
    );
    await finishRestCall(call.id, sid, call.toNumber);
    const viaOrg = await nextApi(ctx, rep, sessionId);
    expect(viaOrg.idle).toBe(false);
    expect(ctx.providerDials.at(-1)!.machineDetectionMode).toBe('premium');
    const orgCall = await getCall(ctx, viaOrg.lines![0]!.call.id);
    const orgSid = orgCall.providerCallId!;

    // Premium calls it a machine a few seconds in: the rep is off the line
    // before the voicemail's tone, and the leg waits out the greeting.
    await webhookPost(ctx, `/twiml/campaign-answer?call=${orgCall.id}`, answerParams(orgSid));
    const beforeEarly = ctx.redirectedCalls.length;
    await webhookPost(ctx, `/twiml/campaign-amd?call=${orgCall.id}&p=1`, answerParams(orgSid, 'machine_start'));
    expect(ctx.redirectedCalls.slice(beforeEarly)).toEqual([
      { providerCallId: orgSid, url: expect.stringContaining(`/twiml/campaign-vm-drop?call=${orgCall.id}&wait=1`) },
    ]);
    expect(((await getCall(ctx, orgCall.id)).raw as { amdResult?: string }).amdResult).toBe('machine_start');

    // The machine's leg is still up while the recording plays. That is not the rep's call: Next is theirs again.
    expect((await getCall(ctx, orgCall.id)).endedAt).toBeNull();
    const whileItPlays = await nextApi(ctx, rep, sessionId);
    expect(whileItPlays.statusCode).toBe(200);

    // The browser can ask what happened to each line: its event stream drops what fires while it reconnects.
    expect((viaOrg.lines![0]!.call as { direction?: string }).direction).toBe('outbound');
    const detail = await ctx.app.inject({ method: 'GET', url: `/v1/dial-sessions/${sessionId}`, headers: rep });
    expect((detail.json() as { lines: unknown[] }).lines).toEqual([
      { id: orgCall.id, status: expect.any(String), answered_by: 'machine_start', abandoned: false, winner: true },
    ]);
    const one = await ctx.app.inject({ method: 'GET', url: `/v1/calls/${orgCall.id}`, headers: rep });
    expect((one.json() as { call: { answered_by: string | null; abandoned: boolean } }).call).toMatchObject({
      answered_by: 'machine_start',
      abandoned: false,
    });
    await finishRestCall(orgCall.id, orgSid, orgCall.toNumber);

    // Somebody else's call is not theirs to drop.
    const other = await ctx.app.inject({ method: 'POST', url: `/v1/calls/${call.id}/vm-drop`, headers: admin, payload: {} });
    expect(other.statusCode).toBe(404);

    await finishRestCall(call.id, sid, call.toNumber);
  });
});
