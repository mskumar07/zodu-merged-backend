const db = require('../database/connection');
const directory = require('../clients/employee-directory');
const balanceRepo = require('../repository/leave-balance-repo');
const settingsService = require('../services/attendance-settings-service');
const { periodContaining } = require('../utils/leave-period');
const { istToday } = require('../utils/ist');
const { logger } = require('../utils/logger');

// The daily leave balance job. Once a day (00:15 India time, and a minute after the service starts, so a day the
// service was down is caught up) it goes through every branch, reads the employee list once, and for each
// active employee:
//   1. makes the balance rows of their CURRENT period that are missing: this is the new period's rollover, where the
//      carried-forward days of the leave types that allow it are worked out from the period that just ended;
//   2. repairs the rows that drifted: entitlement from the leave types, used / pending from the requests, and the
//      carried-forward days from the previous period (they keep changing until its pending requests are decided).
// Days earned so far (monthly accrual) are NOT written by the job: fn_leave_accrued works them out when a balance
// is read, so a missed run never leaves anyone short.
//
// Safe to run any time and more than once (every statement is idempotent), and by several servers at once: a
// Postgres advisory lock lets only one of them do the work.
//   LEAVE_BALANCE_JOB=off       switch the job off (e.g. on a server that should not run it)

const LOCK_KEY = 'attendance:leave-balance-job';
const RUN_AT_IST_MINUTES = 15;            // 00:15
const STARTUP_DELAY_MS = 60_000;
const IST_OFFSET_MS = 330 * 60_000;
const CHUNK = 500;                        // employees per INSERT
const BRANCH_PARALLEL = 3;                // branches in flight at once

/** One branch: make its missing rows, then repair the open ones. Returns what it did. */
async function runBranch({ zodu_id, branch_id }, today) {
  const { balanceCalculation } = (await settingsService.cached({ zodu_id, branch_id }, 'leave_general')).settings;
  const employees = (await directory.roster({ zodu_id, branch_id })).filter((e) => !e.status || e.status === 'active');

  let created = 0;
  for (let i = 0; i < employees.length; i += CHUNK) {
    const rows = employees.slice(i, i + CHUNK).map((e) => {
      const p = periodContaining(balanceCalculation, today, e.date_of_joining);
      return { employee_id: e.employee_id, start: p.start, end: p.end };
    });
    created += await balanceRepo.ensure(null, { zodu_id, branch_id, rows });
  }
  const fixed = await balanceRepo.reconcile({ zodu_id, branch_id, from: today });
  return { employees: employees.length, created, ...fixed };
}

/** A fixed number of workers over a list: a slow branch does not hold the others up, and the database is not flooded. */
async function inParallel(items, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

/** Run the job now. Returns { skipped: true } when another server is already running it. */
async function runOnce({ today = istToday() } = {}) {
  const lock = await db.connect();   // the lock belongs to this connection; the work uses the pool
  try {
    const { rows } = await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS ok', [LOCK_KEY]);
    if (!rows[0].ok) return { skipped: true };

    const started = Date.now();
    const branches = await balanceRepo.branches();
    const total = { branches: branches.length, failed: 0, employees: 0, created: 0, types: 0, used: 0, carry: 0 };
    await inParallel(branches, BRANCH_PARALLEL, async (branch) => {
      try {
        const r = await runBranch(branch, today);
        for (const k of ['employees', 'created', 'types', 'used', 'carry']) total[k] += r[k];
      } catch (err) {
        // One branch (say, employee-service not answering for it) must not stop the others; the next run retries it.
        total.failed += 1;
        logger.error({ err, ...branch }, '[leave-balance-job] branch failed');
      }
    });
    logger.info({ ...total, ms: Date.now() - started }, '[leave-balance-job] done');
    return total;
  } finally {
    await lock.query('SELECT pg_advisory_unlock(hashtextextended($1::text, 0))', [LOCK_KEY]).catch(() => {});
    lock.release();
  }
}

/** Milliseconds from `now` to the next 00:15 India time. */
function msUntilNextRun(now = Date.now()) {
  const ist = now + IST_OFFSET_MS;
  const dayStart = ist - (((ist % 86_400_000) + 86_400_000) % 86_400_000);
  let next = dayStart + RUN_AT_IST_MINUTES * 60_000;
  if (next <= ist) next += 86_400_000;
  return next - ist;
}

const safely = () => runOnce().catch((err) => logger.error({ err }, '[leave-balance-job] run failed'));

/** Start the schedule: one run shortly after startup, then every day at 00:15 India time. */
function start() {
  if (String(process.env.LEAVE_BALANCE_JOB ?? '').toLowerCase() === 'off') {
    logger.info('[leave-balance-job] switched off (LEAVE_BALANCE_JOB=off)');
    return;
  }
  setTimeout(safely, STARTUP_DELAY_MS).unref();
  const schedule = () => setTimeout(async () => { await safely(); schedule(); }, msUntilNextRun()).unref();
  schedule();
}

module.exports = { start, runOnce, runBranch, msUntilNextRun };
