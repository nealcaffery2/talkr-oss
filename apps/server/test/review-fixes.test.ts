/** The auth cache never outlives a token, and an automatic disposition never replaces a rep's. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema } from '@talkr/db';
import { eq } from 'drizzle-orm';
import { decodeJwt, SignJWT } from 'jose';
import { setDisposition } from '../src/services/calls.js';
import { createTestContext, type TestContext } from './helpers.js';
import { repAuth } from './dialer-helpers.js';

let ctx: TestContext;
const cacheMs = process.env.AUTH_CACHE_MS;

beforeAll(async () => {
  process.env.AUTH_CACHE_MS = '30000';
  ctx = await createTestContext();
});
afterAll(async () => {
  if (cacheMs === undefined) delete process.env.AUTH_CACHE_MS;
  else process.env.AUTH_CACHE_MS = cacheMs;
  await ctx.close();
});

describe('AUTH_CACHE_MS', () => {
  it('stops answering for a token once the token has expired', async () => {
    const claims = decodeJwt((await repAuth()).authorization!.replace('Bearer ', ''));
    const token = await new SignJWT({ ...claims, exp: Math.floor(Date.now() / 1000) + 2 })
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new TextEncoder().encode(ctx.deps.config.AUTH_JWT_SECRET));
    const get = () => ctx.app.inject({ method: 'GET', url: '/v1/calls', headers: { authorization: `Bearer ${token}` } });
    expect((await get()).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 2500));
    expect((await get()).statusCode).toBe(401);
  });
});

describe('an automatic disposition', () => {
  it('loses to one a rep made after it looked', async () => {
    const [call] = await ctx.dbh.db.insert(schema.calls).values({
      orgId: ctx.seed.orgId, userId: ctx.seed.repId, direction: 'outbound', status: 'completed',
      fromNumber: '+15555550100', toNumber: '+15555550101',
    } as typeof schema.calls.$inferInsert).returning();
    const rep = { orgId: ctx.seed.orgId, userId: ctx.seed.repId };
    const { disposition } = await setDisposition(ctx.dbh, rep, call!.id, { dispositionSlug: 'voicemail', note: 'mine' });
    await expect(setDisposition(ctx.dbh, { ...rep, system: true }, call!.id, { dispositionSlug: 'no_answer' }))
      .rejects.toMatchObject({ code: 'already_disposed' });
    const row = (await ctx.dbh.db.select().from(schema.calls).where(eq(schema.calls.id, call!.id)))[0]!;
    expect(row).toMatchObject({ dispositionId: disposition.id, dispositionNote: 'mine' });
  });
});
