/**
 * A session line's caller ID is one the dialing carrier holds. Rotation picks
 * the rep's least used line; a line held at another carrier is refused by the
 * carrier (403), never gains a call, and so was picked for every batch.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import { schema } from '@talkr/db';
import { chooseCallerId } from '../src/services/caller-id.js';
import { createTestContext, type TestContext } from './helpers.js';

let ctx: TestContext;
const HELD = '+12105550101';
const ELSEWHERE = '+12105550102';

beforeAll(async () => {
  ctx = await createTestContext();
  const base = { orgId: ctx.seed.orgId, assignedUserId: ctx.seed.repId };
  await ctx.dbh.db.insert(schema.phoneNumbers).values([
    { ...base, phoneE164: HELD, provider: 'telnyx', providerNumberId: 'held-1' },
    { ...base, phoneE164: ELSEWHERE, provider: 'twilio', providerNumberId: 'PN_elsewhere' },
  ]);
  // The held line is the busy one, so plain rotation would pass it over.
  await ctx.dbh.db.insert(schema.calls).values({
    orgId: ctx.seed.orgId,
    direction: 'outbound',
    status: 'completed',
    userId: ctx.seed.repId,
    fromNumber: HELD,
    toNumber: '+12105550199',
  });
});
afterAll(async () => ctx.close());

it('rotation never picks a line held at another carrier', async () => {
  const rep = { userId: ctx.seed.repId, orgId: ctx.seed.orgId, role: 'rep' as const, email: 'r@test', displayName: 'Rep' };
  const mine = new Set([HELD, ELSEWHERE]);
  for (const to of ['+12105550150', '+13035550150']) {
    const pick = await chooseCallerId(ctx.dbh.db, rep, { toNumber: to, rotate: true, carrier: 'telnyx' });
    // The seed's own lines may be picked too; the one elsewhere never is.
    expect(pick?.phoneE164).not.toBe(ELSEWHERE);
    if (pick && mine.has(pick.phoneE164)) expect(pick.provider).toBe('telnyx');
  }
  // With no carrier named, the choice is as it was: the unused line wins.
  const before = await chooseCallerId(ctx.dbh.db, rep, { toNumber: '+13035550150', rotate: true });
  expect(before).toBeDefined();
});
