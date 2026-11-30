// db-monthly-wipe.js
import cron from 'node-cron';
import 'dotenv/config';
import { getDbPool } from './src/db.js';
import { ACTIVE_JOB_STATUSES, getMonthlyWipeTables } from './src/scheduler/monthlyWipePolicy.js';

const TABLES_TO_WIPE = [
  'activity_logs',
  'resolution_stats',
  'sessions',
  'campaign_resolution_batches',
  'campaign_resolution_items',
];

const TIMEZONE = process.env.WIPE_TIMEZONE || 'Asia/Kolkata';
const WIPE_ENABLED = String(process.env.DB_WIPE_ENABLED).toLowerCase() === 'true';
const DRY_RUN = String(process.env.WIPE_DRY_RUN).toLowerCase() === 'true';
const FORCE_WIPE = String(process.env.FORCE_WIPE).toLowerCase() === 'true';
// Optional: if set, only wipe this single table (helpful for iterative testing)
const WIPE_ONLY_TABLE = process.env.WIPE_ONLY_TABLE || '';

const DEFAULT_HOUR = 23;
const DEFAULT_MINUTE = 59;

function parseEnvInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw == null) return fallback;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) {
    console.warn(
      `[Monthly Wipe] Invalid ${name}="${raw}". Falling back to ${fallback}. Must be integer between ${min} and ${max}.`
    );
    return fallback;
  }
  return v;
}

const WIPE_HOUR = parseEnvInt('WIPE_HOUR', DEFAULT_HOUR, 0, 23);
const WIPE_MINUTE = parseEnvInt('WIPE_MINUTE', DEFAULT_MINUTE, 0, 59);

function getYMDInTimeZone(tz) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function isLastDayOfMonth() {
  const { year, month, day } = getYMDInTimeZone(TIMEZONE);
  const lastDay = new Date(year, month, 0).getDate();
  return day === lastDay;
}

function zonedMidnightUtc(year, month, day, timeZone) {
  let guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(format.formatToParts(new Date(guess)).map(part => [part.type, part.value]));
    const representedAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    guess += Date.UTC(year, month - 1, day, 0, 0, 0) - representedAsUtc;
  }
  return new Date(guess);
}

function nextMonthStartUtc() {
  const { year, month } = getYMDInTimeZone(TIMEZONE);
  const nextMonth = new Date(Date.UTC(year, month, 1));
  return zonedMidnightUtc(nextMonth.getUTCFullYear(), nextMonth.getUTCMonth() + 1, 1, TIMEZONE);
}

async function listDatabaseTables(pool) {
  const database = process.env.MYSQL_DB;
  if (!database) throw new Error('MYSQL_DB must be set to enumerate database tables safely.');
  const [rows] = await pool.query(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`,
    [database]
  );
  return rows.map((row) => row.TABLE_NAME);
}

function quoteIdentifier(identifier) {
  return `\`${String(identifier).replaceAll('`', '``')}\``;
}

async function wipeAllExceptUsers(pool, tableNames, cutoff) {
  const connection = await pool.getConnection();
  let transactionStarted = false;
  let foreignKeysDisabled = false;
  try {
    await connection.beginTransaction();
    transactionStarted = true;
    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    foreignKeysDisabled = true;

    // Preserve schedule rows at/after next month's start and in-flight jobs.
    // Their result rows are retained with them. Every other non-user table is cleared.
    for (const table of tableNames) {
      if (table === 'users' || table === 'scheduled_jobs' || table === 'scheduled_results') continue;
      await connection.query(`DELETE FROM ${quoteIdentifier(table)}`);
    }

    if (tableNames.includes('scheduled_jobs')) {
      if (tableNames.includes('scheduled_results')) {
        await connection.query(
          `DELETE r FROM scheduled_results r JOIN scheduled_jobs j ON j.id = r.job_id
           WHERE j.scheduled_at < ? AND j.status NOT IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})`,
          [cutoff, ...ACTIVE_JOB_STATUSES]
        );
        // Remove any orphan result rows if a prior cleanup left inconsistent data.
        await connection.query(
          `DELETE r FROM scheduled_results r LEFT JOIN scheduled_jobs j ON j.id = r.job_id WHERE j.id IS NULL`
        );
      }
      const [deleted] = await connection.query(
        `DELETE FROM scheduled_jobs WHERE scheduled_at < ? AND status NOT IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})`,
        [cutoff, ...ACTIVE_JOB_STATUSES]
      );
      console.log(`[Monthly Wipe] Removed ${deleted.affectedRows} old non-active scheduled jobs; next-month and active jobs are retained.`);
    } else if (tableNames.includes('scheduled_results')) {
      await connection.query('DELETE FROM scheduled_results');
    }

    await connection.query('SET FOREIGN_KEY_CHECKS = 1');
    foreignKeysDisabled = false;
    await connection.commit();
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) await connection.rollback();
    throw error;
  } finally {
    if (foreignKeysDisabled) {
      try { await connection.query('SET FOREIGN_KEY_CHECKS = 1'); } catch (error) {
        console.error('[Monthly Wipe] Could not restore FOREIGN_KEY_CHECKS on cleanup connection:', error.message);
      }
    }
    connection.release();
  }
}

/**
 * Exported for manual testing/imports
 */
export async function performMonthlyWipe() {
  if (!WIPE_ENABLED) {
    console.log('[Monthly Wipe] Disabled (set DB_WIPE_ENABLED=true). Skipping.');
    return;
  }

  if (!isLastDayOfMonth() && !FORCE_WIPE) {
    console.log('[Monthly Wipe] Not the last day of the month. Skipping wipe.');
    return;
  }

  console.log(
    `[Monthly Wipe] Starting monthly database wipe (tz=${TIMEZONE}) at ${String(WIPE_HOUR).padStart(2, '0')}:${String(
      WIPE_MINUTE
    ).padStart(2, '0')} — DRY_RUN=${DRY_RUN} — FORCE_WIPE=${FORCE_WIPE}`
  );

  const pool = getDbPool();
  if (!pool || typeof pool.query !== 'function') {
    console.error('[Monthly Wipe] getDbPool() must return a pool with a .query(...) Promise API.');
    return;
  }

  // Full cleanup enumerates tables from this database, so newly added tables are included.
  // A single-table override remains restricted to the known cleanup targets.
  const safeTables = new Set([...TABLES_TO_WIPE, 'scheduled_jobs', 'scheduled_results']);
  if (WIPE_ONLY_TABLE && !safeTables.has(WIPE_ONLY_TABLE)) {
    console.error('[Monthly Wipe] Refusing unknown WIPE_ONLY_TABLE value.');
    return;
  }
  const databaseTables = WIPE_ONLY_TABLE ? [WIPE_ONLY_TABLE] : await listDatabaseTables(pool);
  if (!WIPE_ONLY_TABLE && !databaseTables.includes('users')) {
    console.error('[Monthly Wipe] Refusing cleanup because the users table was not found.');
    return;
  }
  const tables = WIPE_ONLY_TABLE ? databaseTables : getMonthlyWipeTables(databaseTables);

  try {
    console.log('[Monthly Wipe] Will process tables:', tables.join(', '));
    if (DRY_RUN) {
      console.log('[Monthly Wipe] DRY_RUN enabled — no rows will be deleted.');
      await pool.query('SELECT 1');
      if (WIPE_ONLY_TABLE === 'scheduled_jobs' || (!WIPE_ONLY_TABLE && databaseTables.includes('scheduled_jobs'))) {
        const cutoff = nextMonthStartUtc();
        const [rows] = await pool.query(`SELECT
          SUM(scheduled_at >= ? OR status IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})) AS retained,
          SUM(scheduled_at < ? AND status NOT IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})) AS purgeable
          FROM scheduled_jobs`, [cutoff, ...ACTIVE_JOB_STATUSES, cutoff, ...ACTIVE_JOB_STATUSES]);
        console.log(`[Monthly Wipe] Scheduled jobs: ${rows[0]?.retained || 0} future or active jobs retained; ${rows[0]?.purgeable || 0} old terminal jobs eligible for cleanup.`);
      }
      if (WIPE_ONLY_TABLE === 'scheduled_results') {
        const cutoff = nextMonthStartUtc();
        const [rows] = await pool.query(`SELECT COUNT(*) AS purgeable FROM scheduled_results r JOIN scheduled_jobs j ON j.id = r.job_id WHERE j.scheduled_at < ? AND j.status NOT IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})`, [cutoff, ...ACTIVE_JOB_STATUSES]);
        console.log(`[Monthly Wipe] Scheduled results: ${rows[0]?.purgeable || 0} results belonging to old terminal jobs eligible for cleanup; parent jobs will be retained.`);
      }
      if (!WIPE_ONLY_TABLE) {
        for (const table of tables) {
          if (table === 'scheduled_jobs') continue;
          if (table === 'scheduled_results') {
            const cutoff = nextMonthStartUtc();
            const [rows] = await pool.query(`SELECT
              SUM(j.scheduled_at >= ? OR j.status IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})) AS retained,
              SUM(j.scheduled_at < ? AND j.status NOT IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})) AS purgeable
              FROM scheduled_results r JOIN scheduled_jobs j ON j.id = r.job_id`, [cutoff, ...ACTIVE_JOB_STATUSES, cutoff, ...ACTIVE_JOB_STATUSES]);
            console.log(`[Monthly Wipe] Dry run: scheduled_results has ${rows[0]?.purgeable || 0} rows to delete and ${rows[0]?.retained || 0} rows attached to retained jobs.`);
            continue;
          }
          const [rows] = await pool.query(`SELECT COUNT(*) AS row_count FROM ${quoteIdentifier(table)}`);
          console.log(`[Monthly Wipe] Dry run: ${table} has ${rows[0]?.row_count || 0} rows to delete.`);
        }
      }
      console.log('[Monthly Wipe] DB connectivity OK (dry-run).');
      return;
    }

    if (!WIPE_ONLY_TABLE) {
      const cutoff = nextMonthStartUtc();
      await wipeAllExceptUsers(pool, databaseTables, cutoff);
      console.log(`[Monthly Wipe] All rows outside users and retained scheduled jobs/results were removed. UTC cutoff: ${cutoff.toISOString()}.`);
    } else if (WIPE_ONLY_TABLE !== 'scheduled_jobs' && WIPE_ONLY_TABLE !== 'scheduled_results') {
      console.log(`[Monthly Wipe] Deleting rows from ${WIPE_ONLY_TABLE}...`);
      await pool.query(`DELETE FROM ${quoteIdentifier(WIPE_ONLY_TABLE)}`);
      console.log(`[Monthly Wipe] Cleared ${WIPE_ONLY_TABLE}.`);
    }

    if (WIPE_ONLY_TABLE === 'scheduled_jobs') {
      // The cutoff is midnight at the start of the next calendar month in
      // TIMEZONE. Jobs scheduled exactly at or after it are always retained,
      // including terminal jobs on the next month's first day.
      const cutoff = nextMonthStartUtc();
      const [counts] = await pool.query(`SELECT COUNT(*) AS retained FROM scheduled_jobs WHERE scheduled_at >= ? OR status IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})`, [cutoff, ...ACTIVE_JOB_STATUSES]);
      const [deleted] = await pool.query(`DELETE FROM scheduled_jobs WHERE scheduled_at < ? AND status NOT IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})`, [cutoff, ...ACTIVE_JOB_STATUSES]);
      console.log(`[Monthly Wipe] Scheduled-job retention: retained ${counts[0]?.retained || 0} future or active jobs; deleted ${deleted.affectedRows} non-active jobs scheduled before ${cutoff.toISOString()}.`);
    }

    if (WIPE_ONLY_TABLE === 'scheduled_results') {
      const cutoff = nextMonthStartUtc();
      const [deleted] = await pool.query(`DELETE r FROM scheduled_results r JOIN scheduled_jobs j ON j.id = r.job_id WHERE j.scheduled_at < ? AND j.status NOT IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(',')})`, [cutoff, ...ACTIVE_JOB_STATUSES]);
      console.log(`[Monthly Wipe] Removed ${deleted.affectedRows} results for old terminal jobs before ${cutoff.toISOString()}; scheduled jobs were retained.`);
    }

    console.log('[Monthly Wipe] Database wipe completed successfully.');
  } catch (err) {
    console.error('[Monthly Wipe] Error during database wipe:', err);
  }
}

// Build cron expression
const cronExpr = `${WIPE_MINUTE} ${WIPE_HOUR} * * *`;

// Schedule job
cron.schedule(cronExpr, () => {
  // call but don't await in scheduler
  performMonthlyWipe().catch((err) => console.error('[Monthly Wipe] Scheduler error:', err));
}, { timezone: TIMEZONE });

console.log(
  `[Monthly Wipe] Scheduled to check daily at ${String(WIPE_HOUR).padStart(2, '0')}:${String(
    WIPE_MINUTE
  ).padStart(2, '0')} ${TIMEZONE}. (Will only clean on the last day unless FORCE_WIPE=true)`
);

// Manual-run helper: RUN_NOW env triggers a single-run immediately (useful for testing)
if (String(process.env.RUN_NOW).toLowerCase() === 'true') {
  console.log('[Monthly Wipe] RUN_NOW=true — executing wipe now (manual test).');
  performMonthlyWipe().then(() => {
    console.log('[Monthly Wipe] Manual run finished.');
    // exit only if this was intended as a one-off test process
    if (process.env.EXIT_AFTER_RUN === 'true') process.exit(0);
  }).catch(err => {
    console.error('[Monthly Wipe] Manual run error:', err);
    if (process.env.EXIT_AFTER_RUN === 'true') process.exit(1);
  });
}

process.on('SIGINT', () => {
  console.log('[Monthly Wipe] Script stopped (SIGINT).');
  process.exit(0);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Monthly Wipe] Unhandled Rejection:', reason);
});
