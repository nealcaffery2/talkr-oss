/**
 * Server-Sent Events stream for realtime call state (docs/architecture.md §7).
 * Fan-out of the Postgres NOTIFY bus; reps see their own calls, managers the org.
 */

import type { FastifyInstance } from 'fastify';
import { subscribeBus, type BusEvent, type BusSubscription } from '@talkr/db';
import type { AppDeps } from '../app.js';
import { hasPermission } from '../auth.js';

interface SseClient {
  orgId: string;
  userId: string;
  seeOrg: boolean;
  write: (chunk: string) => void;
  end: () => void;
}

/**
 * Where the bus listens. LISTEN needs a session that stays open, and
 * Supabase's pooler only gives one on port 5432: on 6543 (transaction mode,
 * what the request pool uses) the LISTEN is accepted and then dropped with the
 * transaction, so no event ever arrives and nothing says so. That was every
 * text pop-up and live call update on Cloudflare until 2026-11-25.
 * EVENT_BUS_DATABASE_URL overrides.
 */
export function busConnectionString(databaseUrl: string): string {
  if (process.env.EVENT_BUS_DATABASE_URL) return process.env.EVENT_BUS_DATABASE_URL;
  try {
    const u = new URL(databaseUrl);
    if (u.hostname.endsWith('.pooler.supabase.com') && u.port === '6543') {
      u.port = '5432';
      return u.toString();
    }
  } catch {
    /* not a URL we can read: use it as given */
  }
  return databaseUrl;
}

/** What the bus is doing, for /health/deep: silence here used to look exactly like a quiet floor. */
export const busStatus = { listening: false, port: '', since: null as string | null, events: 0, lastEventAt: null as string | null, lastError: null as string | null, clients: 0 };

export function registerSseRoutes(app: FastifyInstance, deps: AppDeps): void {
  const clients = new Set<SseClient>();
  let subscription: BusSubscription | null = null;
  let subscribing: Promise<void> | null = null;

  async function ensureSubscribed(): Promise<void> {
    if (subscription) return;
    const url = busConnectionString(deps.config.DATABASE_URL);
    try { busStatus.port = new URL(url).port; } catch { busStatus.port = '?'; }
    subscribing ??= subscribeBus(
      url,
      (event: BusEvent) => {
        busStatus.events += 1;
        busStatus.lastEventAt = new Date().toISOString();
        const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
        for (const client of clients) {
          if (client.orgId !== event.orgId) continue;
          if (!client.seeOrg && event.userId && event.userId !== client.userId) continue;
          client.write(payload);
        }
      },
      (err) => {
        deps.logger.warn({ err: err.message }, 'sse bus error');
        // The connection is gone: the next stream that opens listens afresh.
        busStatus.listening = false;
        busStatus.lastError = err.message.slice(0, 200);
        void subscription?.close();
        subscription = null;
        subscribing = null;
      },
    ).then(
      (sub) => {
        subscription = sub;
        busStatus.listening = true;
        busStatus.since = new Date().toISOString();
      },
      (err: Error) => {
        // A failed connect must not be remembered, or every later stream fails with it.
        subscribing = null;
        busStatus.lastError = `connect: ${err.message}`.slice(0, 200);
        throw err;
      },
    );
    await subscribing;
  }

  app.get('/v1/events/stream', async (req, reply) => {
    const ctx = req.authCtx;
    if (!ctx) return reply.code(401).send({ error: 'unauthenticated' });
    await ensureSubscribed();

    // Written straight to the socket, so the CORS plugin's onSend hook never
    // runs for this response: without these two headers a browser on the web
    // app's origin refuses the stream and live call updates silently never
    // arrive. The token travels in the query, so no credentials header.
    // Same allowlist as the CORS plugin: the web app's origins and every
    // trusted partner's (CLOZR embeds the inbox and opens this stream too).
    const requestOrigin = req.headers.origin;
    const allowed = deps.partners
      ? await deps.partners.originAllowed(requestOrigin)
      : !!requestOrigin && deps.config.WEB_ORIGIN.includes(requestOrigin);
    const allowedOrigin = allowed && requestOrigin ? requestOrigin : deps.config.WEB_ORIGIN[0];
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': allowedOrigin,
      vary: 'origin',
    });
    // The platform ends this response about every 30s and the browser comes
    // back after `retry`. Nothing is replayed, so the gap is kept short.
    reply.raw.write('retry: 1000\n\n');

    const client: SseClient = {
      orgId: ctx.orgId,
      userId: ctx.userId,
      seeOrg: hasPermission(ctx, 'calls.read.org'),
      write: (chunk) => reply.raw.write(chunk),
      end: () => reply.raw.end(),
    };
    clients.add(client);
    busStatus.clients = clients.size;
    const heartbeat = setInterval(() => reply.raw.write(': hb\n\n'), 25_000);

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(client);
      busStatus.clients = clients.size;
    });
    return reply;
  });

  app.addHook('onClose', async () => {
    for (const client of clients) client.end();
    clients.clear();
    await subscription?.close();
    subscription = null;
  });
}
