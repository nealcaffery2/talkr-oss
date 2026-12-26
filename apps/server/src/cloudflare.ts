/**
 * The API on Cloudflare Workers.
 *
 * The whole Fastify app runs inside ONE Durable Object, not in the stateless
 * Worker in front of it. A Worker may not reuse a socket across requests, so
 * the Postgres pool, the LISTEN connection behind the event stream and the
 * booted app would all have to be rebuilt per request. A Durable Object is a
 * single long-lived instance where they live on between requests, which is
 * what src/serverless.ts already assumes of its host ("boot once per
 * instance").
 *
 * - fetch: every request is handed to the object, which serves it through the
 *   same Node http server Fastify listens on (cloudflare:node).
 * - scheduled: the cron trigger in wrangler.jsonc calls GET /internal/tick
 *   each minute, the tick Vercel's cron used to call.
 * - Migrations are not run here (no files beside the bundle): TALKR_SKIP_MIGRATE=1
 *   in wrangler.jsonc. Apply them with `npm run start` / the migrate script
 *   from a machine before deploying code that needs them.
 */

import { DurableObject } from 'cloudflare:workers';
import { handleAsNodeRequest } from 'cloudflare:node';
import { boot } from './serverless.js';

/** Any free port; it only names the server inside this isolate. */
const PORT = 8080;
let firstBootError: string | null = null;

interface Env {
  API: DurableObjectNamespace<TalkrApi>;
  /** Bearer for GET /internal/tick (tick-auth.ts). Without it the tick is refused and no job runs. */
  CRON_SECRET?: string;
  /** Set per deploy (`--var BUILD_ID:<stamp>`). A new name starts a fresh object on the new code; the app keeps nothing in the object itself. */
  BUILD_ID?: string;
  /** A Durable Object location hint (wnam, enam, ...); defaults to enam, on the US east coast. */
  DO_LOCATION_HINT?: string;
}
/**
 * Where the object is created. Left to itself Cloudflare puts the object near
 * whoever called first, which can be far from the database, and a dial is dozens
 * of queries. Set DO_LOCATION_HINT to the region closest to your Postgres.
 */
const instance = (env: Env) =>
  env.API.get(env.API.idFromName(`api-${env.BUILD_ID ?? '0'}`), { locationHint: (env.DO_LOCATION_HINT ?? 'enam') as DurableObjectLocationHint });

export class TalkrApi extends DurableObject<Env> {
  private listening: Promise<void> | null = null;

  /** Boot the app and bind it once; a failed boot is not remembered. */
  private ready(): Promise<void> {
    this.listening ??= (async () => {
      const { app } = await boot();
      // boot() is remembered per isolate, and a fresh object can land in an
      // isolate whose app is already bound; listening twice throws.
      if (!app.server.listening) await app.listen({ port: PORT, host: '127.0.0.1' });
    })().catch((err: unknown) => {
      this.listening = null;
      // A module that throws while loading leaves a half-built copy behind, so later
      // failures name a symptom. The first one is the cause.
      firstBootError ??= `${(err as Error)?.message ?? err} | ${String((err as Error)?.stack ?? '').split('\n').slice(1, 5).join(' <- ')}`;
      throw err;
    });
    return this.listening;
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      await this.ready();
    } catch (err) {
      console.error('talkr boot failed', (err as Error)?.message, '| first:', firstBootError);
      return Response.json({ error: 'starting', detail: 'The API is starting. Try again in a moment.' }, { status: 503, headers: { 'retry-after': '5', 'x-talkr-host': 'cloudflare-do' } });
    }
    return handleAsNodeRequest(PORT, request);
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return instance(env).fetch(request);
  },
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const tick = instance(env).fetch('https://talkr.internal/internal/tick', { headers: { authorization: `Bearer ${env.CRON_SECRET ?? ''}` } });
    ctx.waitUntil(tick.then(async (r) => { if (!r.ok) console.error('tick refused', r.status, await r.text()); else await r.text(); }).catch((err: unknown) => console.error('tick failed', (err as Error)?.message)));
  },
} satisfies ExportedHandler<Env>;
