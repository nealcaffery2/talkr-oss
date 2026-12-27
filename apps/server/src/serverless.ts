/**
 * The API as one serverless function, for a deployment that has no
 * long-running host yet (docs/deploy.md).
 *
 * Everything the real server does, arranged for a host that starts and stops
 * instances at will:
 *
 * - Boot once per instance: settings, migrations, the Fastify app. Later
 *   requests reuse it.
 * - The worker runs as a *tick* instead of a loop: GET /internal/tick drains
 *   the job queue for up to 45 seconds and the host's cron calls it every
 *   minute, with `Authorization: Bearer <CRON_SECRET>` (tick-auth.ts). Calls
 *   still complete; they just settle within a minute.
 * - Settings can be baked in a file next to the bundle (config/talkr.env.json)
 *   for a host where environment variables cannot be set. Real environment
 *   variables win over the file.
 *
 * Realtime (SSE over Postgres LISTEN) does not work through a transaction
 * pooler; clients that lose the stream fall back to re-reading.
 */

import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { createDb, enqueueJob, migrate, type DbHandle } from '@talkr/db';
import { buildApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { NullPodioClient, RealPodioClient, type PodioClient } from './services/podio.js';
import { createProvider } from './services/provider-factory.js';
import { provisionBrowserCredentials } from './services/provision.js';
import { applyRuntimeSettings, runtimeSettingsVersion } from './services/runtime-settings.js';
import { bootstrapTelnyxIfNeeded } from './services/telnyx-bootstrap.js';
import { JobRunner } from './worker/runner.js';
import { setJobKicker } from './services/job-kick.js';
import { HANDLERS } from './worker/handlers.js';
import { seedWebhookFanout } from './worker/webhook-fanout.js';
import { tickAuthorized } from './tick-auth.js';
import { seedWorkflowFanout } from './worker/workflow-fanout.js';
import { seedDialerWatch } from './worker/dialer-handlers.js';
import { scheduleContactTemperatureSweep } from './worker/contact-temperature-sweep.js';
import { scheduleTranscriptRetrySweep } from './worker/transcribe-handlers.js';
import { scheduleStuckCallSweep } from './worker/stuck-call-sweep.js';
import { scheduleRecordingSweep } from './worker/recording-sweep.js';
import { scheduleSmsStatusSweep } from './worker/sms-status-sweep.js';
import { makeRecordingMediaFetcher } from './services/recording-media.js';

/** How long one tick may spend draining the queue; the function limit is 60s. */
const TICK_BUDGET_MS = 45_000;

interface Booted {
  app: FastifyInstance;
  runner: JobRunner;
  dbh: DbHandle;
  config: Config;
  logger: Logger;
}

/** Settings baked next to the bundle, applied under any real environment. */
function applyBakedConfig(): void {
  // No import.meta.url on a bundled host with no files (Cloudflare Workers): nothing is baked there.
  if (!process.env.TALKR_CONFIG_FILE && !import.meta.url) return;
  const candidate =
    process.env.TALKR_CONFIG_FILE ?? fileURLToPath(new URL('../config/deployment.json', import.meta.url));
  if (!existsSync(candidate)) return;
  const baked = JSON.parse(readFileSync(candidate, 'utf8')) as Record<string, string>;
  for (const [key, value] of Object.entries(baked)) process.env[key] ??= value;
  // With sign-in off there is nothing to verify; the verifier still needs a
  // key to exist. The real one belongs in the host's environment.
  if (process.env.AUTH_BYPASS_USER_EMAIL) process.env.AUTH_JWT_SECRET ??= 'sign-in-is-off-on-this-server';
}

let booting: Promise<Booted> | null = null;

export function boot(): Promise<Booted> {
  // A boot that fails (the database was unreachable for a moment) must not
  // be remembered, or every later request on this instance fails with it.
  booting ??= bootOnce().catch((err: unknown) => {
    booting = null;
    throw err;
  });
  return booting;
}

async function bootOnce(): Promise<Booted> {
  return (async () => {
    applyBakedConfig();
    let config = loadConfig();
    const logger = createLogger(config.LOG_LEVEL);
    // Serverless instances come and go; a small pool per instance keeps the
    // pooler's connection budget for the instances that are actually busy.
    // A host that runs as ONE long-lived instance (Cloudflare, src/cloudflare.ts)
    // carries every request on this pool and sets DB_POOL_MAX higher.
    const poolMax = Number(process.env.DB_POOL_MAX) || 3;
    let dbh = createDb(config.DATABASE_URL, { max: poolMax });
    let applied: string[];
    // A host with no files beside the bundle (Cloudflare Workers, src/cloudflare.ts)
    // cannot read the SQL; there migrations are applied from a machine that can.
    const runMigrations = async (pool: DbHandle['pool']): Promise<string[]> =>
      process.env.TALKR_SKIP_MIGRATE === '1' ? [] : migrate(pool);
    try {
      applied = await runMigrations(dbh.pool);
    } catch (err) {
      // A managed Postgres can sit behind one of several pooler hosts; when
      // the operator is not sure which, DATABASE_URL_FALLBACK names the other.
      const fallback = process.env.DATABASE_URL_FALLBACK;
      if (!fallback) throw err;
      logger.warn({ err: (err as Error).message }, 'primary DATABASE_URL failed; trying DATABASE_URL_FALLBACK');
      await dbh.close().catch(() => undefined);
      process.env.DATABASE_URL = fallback;
      config = loadConfig();
      dbh = createDb(config.DATABASE_URL, { max: poolMax });
      applied = await runMigrations(dbh.pool);
    }
    if (applied.length > 0) logger.info({ applied }, 'migrations applied');

    // Rows in runtime_settings fill what the host's environment leaves unset
    // (services/runtime-settings.ts): the carrier swap without a redeploy.
    const settings = await applyRuntimeSettings(dbh);
    config = settings.config;
    if (settings.applied.length > 0) logger.info({ keys: settings.applied }, 'runtime settings applied from database');
    if (settings.shadowed.length > 0) logger.warn({ keys: settings.shadowed }, 'runtime_settings rows ignored: the environment sets them');
    // `VOICE_PROVIDER = telnyx` plus an API key is enough: the TeXML app, SIP
    // connection and messaging profile are created here on the first boot.
    config = await bootstrapTelnyxIfNeeded(dbh, config, logger);
    const settingsVersion = await runtimeSettingsVersion(dbh);

    const provider = createProvider(config, dbh);
    // Every rep gets a browser credential with this carrier without pressing
    // anything; bounded, and never allowed to fail the boot.
    void provisionBrowserCredentials(dbh, provider)
      .then((r) => {
        if (r.minted.length > 0 || r.failed.length > 0) logger.info(r, 'browser credentials provisioned');
      })
      .catch((err: unknown) => logger.warn({ err: (err as Error).message }, 'credential provisioning failed'));
    const podio: PodioClient =
      config.PODIO_CLIENT_ID && config.PODIO_CLIENT_SECRET && config.PODIO_APP_ID && config.PODIO_APP_TOKEN
        ? new RealPodioClient({
            clientId: config.PODIO_CLIENT_ID,
            clientSecret: config.PODIO_CLIENT_SECRET,
            appId: config.PODIO_APP_ID,
            appToken: config.PODIO_APP_TOKEN,
          })
        : new NullPodioClient(logger);

    const app = buildApp({ config, dbh, provider, podio, logger });
    // With DB_JOB_POOL_MAX set, the queue (texts, webhook processing, sweeps)
    // has its own connections, so a burst of sends never holds the ones a
    // dial is waiting on. Unset, jobs share the request pool as before.
    const jobPoolMax = Number(process.env.DB_JOB_POOL_MAX) || 0;
    const jobDbh = jobPoolMax > 0 ? createDb(config.DATABASE_URL, { max: jobPoolMax }) : dbh;
    const runner = new JobRunner(
      { dbh: jobDbh, provider, podio, config, logger, fetchRecordingMedia: makeRecordingMediaFetcher(config, provider, jobDbh) },
      HANDLERS,
      { backoffBaseMs: config.JOB_BACKOFF_BASE_MS },
    );

    // A text runs the moment it is queued (services/job-kick.ts), not on the next tick.
    setJobKicker((dedupeKey) => runner.runOnce({ dedupeKey }));

    // The worker, one minute at a time. Sweeps are deduplicated by the queue,
    // so seeding them on every tick costs nothing when they already exist.
    app.get('/internal/tick', async (req, reply) => {
      const auth = tickAuthorized(req.headers.authorization, config.CRON_SECRET);
      if (!auth.ok) {
        if (auth.status === 503) logger.error('CRON_SECRET is not set; the worker tick refuses every caller');
        return reply.code(auth.status).send({ error: auth.error });
      }
      const started = Date.now();
      // A settings row changed since this instance booted: the next request
      // boots afresh and picks it up. This tick still runs on the old config.
      if ((await runtimeSettingsVersion(dbh)) !== settingsVersion) {
        logger.info('runtime_settings changed; re-booting on the next request');
        booting = null;
      }
      const hour = new Date().toISOString().slice(0, 13);
      await Promise.all([
        seedWebhookFanout(jobDbh.db, config.WEBHOOK_FANOUT_INTERVAL_MS),
        seedDialerWatch(jobDbh.db, config.DIALER_WATCH_INTERVAL_MS),
        seedWorkflowFanout(jobDbh.db, config.WORKFLOW_FANOUT_INTERVAL_MS),
        enqueueJob(jobDbh.db, { jobType: 'extract-provider-costs', payload: {}, dedupeKey: `extract-provider-costs:${hour}` }),
        enqueueJob(jobDbh.db, { jobType: 'workflow-time-sweep', payload: {}, dedupeKey: `workflow-time-sweep:${hour}` }),
        scheduleContactTemperatureSweep(jobDbh.db),
        // Transcripts that failed on carrier media, re-queued within minutes
        // (docs/transcription.md §1).
        scheduleTranscriptRetrySweep(jobDbh.db),
        // Outbound calls no carrier status ever ended (worker/stuck-call-sweep).
        scheduleStuckCallSweep(jobDbh.db),
        // Answered calls whose recording webhook never arrived (worker/recording-sweep).
        scheduleRecordingSweep(jobDbh.db),
        // Texts whose delivery receipt never arrived (worker/sms-status-sweep).
        scheduleSmsStatusSweep(jobDbh.db),
      ]);
      let processed = 0;
      while (Date.now() - started < TICK_BUDGET_MS) {
        const n = await runner.runOnce();
        processed += n;
        if (n === 0) break;
      }
      return { ok: true, processed, ms: Date.now() - started };
    });

    await app.ready();
    logger.info({ provider: provider.name }, 'talkr platform api booted (serverless)');
    return { app, runner, dbh, config, logger };
  })();
}

/** The function the host calls; Fastify answers on the Node request. */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { app } = await boot();
  app.server.emit('request', req, res);
}
