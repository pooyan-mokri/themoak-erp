// Brings the database up to this code before the server serves: the deploy SQL, prisma db push and the
// backfills, the same steps, in the same order, as `npm run db:sync` (package.json), under a Postgres advisory
// lock. Vercel runs db:sync from its build until the move. On Liara the build cannot be relied on to reach the
// database (it runs on Liara's builders, outside the app's private network), so the server runs this script when
// it starts (src/instrumentation.ts → src/lib/live-server.ts), and refuses to serve when it fails. By hand:
//
//   DATABASE_URL="<database url>" node scripts/db-deploy.mjs        (npm run db:deploy)
//
// Liara's runtime holds only Next's standalone output, without npm, npx or node_modules/.bin, so the Prisma CLI
// is run with node directly; next.config.js copies it, its engines and these files into that output.
//
// Two instances starting together (a deploy while the old one runs, a restart) take turns: the second waits for
// the lock, then runs the same steps, which change nothing the second time (they already run on every Vercel
// build). Any failing step ends this script non-zero. The lock is a session lock on a connection of its own: it
// ends with this process, even if the process is killed.
//
// Except when the database drops out while it is held: the process ends, but the database never hears its
// connection close and keeps the session, and its lock, for up to two hours (TCP keepalive), while every new
// instance waits for it and serves nothing (2026-12-07: a step lost the database for a moment, and the restart
// waited on the dead session). So the holder runs a query on its lock connection every few seconds, and a
// waiter ends a holder whose connection has been silent for STALE_MS: a live holder never is. A step that
// fails is run again a few times first, as the steps are safe to repeat: a moment without the database is not
// a reason to stop the server.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';

/** Unique to this script; prisma/sql/pre-push-unique-columns.sql takes its own, 7202609120001, inside. */
const LOCK = 7202610010002;
const WAIT_MS = Number(process.env.DB_DEPLOY_LOCK_WAIT_MS) || 15 * 60_000;
/** How often the holder shows it is alive, and how long a silent holder is taken for dead. */
const HEARTBEAT_MS = 5_000;
const STALE_MS = Number(process.env.DB_DEPLOY_STALE_LOCK_MS) || 90_000;
/** How many times a step is run before it counts as failed, and the pause between. */
const ATTEMPTS = Number(process.env.DB_DEPLOY_STEP_ATTEMPTS) || 3;
const RETRY_PAUSE_MS = Number(process.env.DB_DEPLOY_RETRY_PAUSE_MS) || 5_000;
const SCHEMA = ['--schema', './prisma/schema.prisma'];
const sql = (file) => ['db', 'execute', ...SCHEMA, '--file', `./prisma/sql/${file}`];

/** db:sync's steps. A step marked `mayFail` is `|| true` there. */
export const STEPS = [
  { args: ['migrate', 'resolve', '--applied', '20260625000000_heal_missing_columns'], mayFail: true },
  { args: sql('pre-push-unique-columns.sql') },
  { args: ['db', 'push', '--skip-generate'] },
  { args: sql('backfill-purchase-payments.sql'), mayFail: true },
  { args: sql('backfill-order-money.sql') },
  { args: sql('backfill-consignment-channels.sql') },
  { args: sql('backfill-order-exchange-items.sql'), mayFail: true },
];

const log = (message) => console.log(`[db:deploy] ${message}`);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The sessions holding LOCK and how long each has been silent. A bigint advisory lock shows in pg_locks as its
 * high and low 32 bits (classid, objid) with objsubid 1.
 */
async function lockHolders(prisma) {
  const high = Math.floor(LOCK / 2 ** 32);
  const low = LOCK % 2 ** 32;
  return prisma.$queryRawUnsafe(
    `SELECT l.pid, EXTRACT(EPOCH FROM (now() - COALESCE(a.state_change, a.backend_start))) * 1000 AS silent_ms
       FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.granted AND l.classid = ${high} AND l.objid = ${low} AND l.objsubid = 1
        AND l.pid <> pg_backend_pid()`,
  );
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('[db:deploy] DATABASE_URL is not set: there is no database to bring up to date.');
    return 1;
  }
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  // One connection, so the lock and its release are on the same session.
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set('connection_limit', '1');
  const prisma = new PrismaClient({ datasourceUrl: url.toString() });
  try {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      const [{ locked }] = await prisma.$queryRawUnsafe(`SELECT pg_try_advisory_lock(${LOCK}) AS locked`);
      if (locked) break;
      // A holder silent this long is a session whose process is gone (above): end it, and try again.
      for (const holder of await lockHolders(prisma)) {
        if (Number(holder.silent_ms) > STALE_MS) {
          log(`the lock is held by a session silent for ${Math.round(Number(holder.silent_ms) / 1000)}s, whose instance is gone; ending it`);
          await prisma.$queryRawUnsafe(`SELECT pg_terminate_backend(${Number(holder.pid)})`);
        }
      }
      if (Date.now() - started > WAIT_MS) throw new Error(`another instance held the schema lock for ${WAIT_MS / 1000}s`);
      if (attempt === 0) log('another instance is bringing the database up to date; waiting for it');
      await pause(2_000);
    }
    log('lock taken');
    // Shows waiters this holder is alive (above). A lost beat is no matter: the next one, or the steps, will tell.
    const heartbeat = setInterval(() => prisma.$queryRawUnsafe('SELECT 1').catch(() => undefined), HEARTBEAT_MS);
    try {
      for (const step of STEPS) {
        for (let attempt = 1; ; attempt++) {
          log(`prisma ${step.args.join(' ')}${attempt > 1 ? ` (attempt ${attempt} of ${ATTEMPTS})` : ''}`);
          // Asynchronous, so the heartbeat keeps beating while the step runs.
          const status = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [prismaCli, ...step.args], {
              stdio: 'inherit',
              // No update check or telemetry call to prisma.io from the server.
              env: { ...process.env, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' },
            });
            child.on('error', reject);
            child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
          });
          if (status === 0 || step.mayFail) break;
          if (attempt >= ATTEMPTS) {
            log(`failed (exit ${status}); the steps after it were not run`);
            return status || 1;
          }
          log(`failed (exit ${status}); trying again in ${RETRY_PAUSE_MS / 1000}s`);
          await pause(RETRY_PAUSE_MS);
        }
      }
    } finally {
      clearInterval(heartbeat);
    }
    await prisma.$queryRawUnsafe(`SELECT pg_advisory_unlock(${LOCK})`);
    log(`done in ${Math.round((Date.now() - started) / 1000)}s`);
    return 0;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error('[db:deploy] failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
