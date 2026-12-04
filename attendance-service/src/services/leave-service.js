const db = require('../database/connection');
const repo = require('../repository/leave-repo');
const directory = require('../clients/employee-directory');
const { httpError } = require('../utils/http-error');
const { istToday } = require('../utils/ist');
const balanceRepo = require('../repository/leave-balance-repo');
const balances = require('./leave-balance-service');
const settingsService = require('./attendance-settings-service');
const { inTransaction } = require('../database/transaction');
const { periodStartingIn, periodContaining, CALENDAR_YEAR, FINANCIAL_YEAR } = require('../utils/leave-period');
const { parseHolidaySheet } = require('../utils/holiday-sheet');
const files = require('../utils/file-client');
const { randomUUID } = require('crypto');

// Leave management. Who may do what:
//   - an employee applies for, previews and cancels (while Pending) their own leave;
//   - the employee's reporting manager approves or rejects it (the company Admin can too, so a request
//     of someone with no manager never waits for nobody); nobody decides their own request;
//   - holidays are loaded by an Admin from an Excel sheet and are visible to everyone.

const PG = { EXCLUSION_VIOLATION: '23P01', CHECK_VIOLATION: '23514' };

const yearOf = (date) => Number(date.slice(0, 4));
const currentYear = () => yearOf(istToday());
const pageOf = ({ page = 1, limit }) => ({ limit, offset: (Math.max(Number(page) || 1, 1) - 1) * limit });

const paged = (rows, page, limit) => ({
  items: rows.map(({ total, ...row }) => row),
  pagination: { total: rows[0]?.total ?? 0, page: Number(page) || 1, limit, pages: Math.ceil((rows[0]?.total ?? 0) / limit) },
});

/** The signed-in user's employee record, which every "my leave" action needs. */
function requireEmployee(employee) {
  if (!employee) throw httpError(404, 'No employee record for this user');
  if (employee.status && employee.status !== 'active') throw httpError(403, 'Your employee record is inactive');
  return employee;
}

// ── Leave rules (Leave Settings > General) ───────────────────────────────────
const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];       // ISO weekday = index + 1

/**
 * The branch's leave rules as the services use them, from the settings' in-memory cache (no query). The weekly-off
 * weekdays are the days left unticked in Working Hours > Weekly Working Days; they only matter when "Exclude weekly
 * off" is on.
 */
async function rulesOf(tenant) {
  const [{ settings: leave }, { settings: hours }] = await Promise.all([
    settingsService.cached(tenant, 'leave_general'),
    settingsService.cached(tenant, 'hours'),
  ]);
  const offDays = leave.excludeWeeklyOff
    ? WEEKDAY_KEYS.flatMap((key, i) => (hours.days?.[key]?.on === false ? [i + 1] : []))
    : [];
  return { leave, excludeHolidays: Boolean(leave.excludeHolidays), offDays };
}

/** `date` (YYYY-MM-DD) plus `n` days. */
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

function requireApplyAllowed(leave) {
  if (leave.allowApply === false) throw httpError(403, 'Applying for leave is turned off for this branch');
}

// ── Balance period ───────────────────────────────────────────────────────────
// How long one entitlement lasts is a branch setting (Leave Settings > General > Leave Balance Calculation); the
// period of an employee and their balances are worked out in leave-balance-service.js.

const { periodOf, periodInfo, calculationOf } = balances;

/** The team's list is a report by one window for everybody: the financial year, or else the calendar year. */
async function teamWindowOf({ zodu_id, branch_id, year }) {
  const mode = (await calculationOf({ zodu_id, branch_id })) === FINANCIAL_YEAR ? FINANCIAL_YEAR : CALENDAR_YEAR;
  return year === undefined ? periodContaining(mode, istToday()) : periodStartingIn(mode, year);
}

// ── Own leave ────────────────────────────────────────────────────────────────

exports.getBalances = async ({ zodu_id, branch_id, employee, year }) => {
  requireEmployee(employee);
  const { period: p, balances: rows } = await balances.balancesOf({ zodu_id, branch_id, employee, year });
  return { success: true, data: { year: p.year, period: periodInfo(p), balances: rows } };
};

// The Leave screen in one round trip: balances, the holidays still to come, and the latest requests.
const UPCOMING_HOLIDAYS = 5;
const RECENT_LEAVES = 5;

exports.getSummary = async ({ zodu_id, branch_id, employee, year }) => {
  requireEmployee(employee);
  const p = await periodOf({ zodu_id, branch_id, employee, year });
  const today = istToday();
  // "Upcoming" is from today on, within the period (a future period: from its first day; a past period: none).
  const from = today > p.start ? today : p.start;

  const [{ balances: rows }, holidays, recent] = await Promise.all([
    balances.balancesOf({ zodu_id, branch_id, employee, year: p.year }),
    today >= p.endExclusive
      ? []
      : repo.findHolidays({ zodu_id, branch_id, from, to: p.endExclusive, limit: UPCOMING_HOLIDAYS }),
    repo.listMyLeaves({ employee_id: employee.employee_id, from: p.start, to: p.endExclusive, limit: RECENT_LEAVES, offset: 0 }),
  ]);

  return {
    success: true,
    data: {
      year: p.year,
      period: periodInfo(p),
      balances: rows,
      holidays,
      recent: { items: recent.map(({ total, ...row }) => row), total: recent[0]?.total ?? 0 },
    },
  };
};

exports.listMyLeaves = async ({ zodu_id, branch_id, employee, year, page = 1, limit }) => {
  requireEmployee(employee);
  const p = await periodOf({ zodu_id, branch_id, employee, year });
  const { offset } = pageOf({ page, limit });
  const rows = await repo.listMyLeaves({ employee_id: employee.employee_id, from: p.start, to: p.endExclusive, limit, offset });
  return { success: true, data: paged(rows, page, limit) };
};

exports.listHolidays = async ({ zodu_id, branch_id, year = currentYear(), upcoming = false }) => {
  const from = upcoming ? (yearOf(istToday()) === year ? istToday() : `${year}-01-01`) : `${year}-01-01`;
  const items = await repo.findHolidays({ zodu_id, branch_id, from, to: `${year + 1}-01-01`, limit: 400 });
  return { success: true, data: { year, items } };
};

/**
 * Rules every request must meet, before the database sees it. A leave counts against one balance, so it can not run
 * across two balance periods (the employee's own: see periodOf).
 */
async function checkDates({ zodu_id, branch_id, employee, from_date, to_date, notice = 0 }) {
  if (to_date < from_date) throw httpError(400, 'The end date is before the start date');
  if (from_date < istToday()) throw httpError(400, 'Leave cannot start on a past date');
  // Minimum advance notice: with 1 day, applying on 4 Dec allows a leave from 5 Dec, never the same day.
  const earliest = addDays(istToday(), notice);
  if (from_date < earliest) {
    throw httpError(400, `Leave must be applied at least ${notice} day${notice === 1 ? '' : 's'} in advance. The earliest start date is ${earliest}.`);
  }
  const mode = await calculationOf({ zodu_id, branch_id });
  const p = periodContaining(mode, from_date, employee?.date_of_joining);
  if (to_date >= p.endExclusive) {
    throw httpError(400, `A leave cannot run across two leave years (this one, ${p.label}, ends on ${p.end}). Apply for each year separately.`);
  }
  return p;
}

exports.previewLeave = async ({ zodu_id, branch_id, employee, from_date, to_date }) => {
  requireEmployee(employee);
  const rules = await rulesOf({ zodu_id, branch_id });
  requireApplyAllowed(rules.leave);
  await checkDates({ zodu_id, branch_id, employee, from_date, to_date, notice: rules.leave.minAdvanceNotice });
  const { days, holidays, overlaps } = await repo.previewDays({
    zodu_id, branch_id, employee_id: employee.employee_id, from_date, to_date, excludeHolidays: rules.excludeHolidays, offDays: rules.offDays,
  });
  // `holidays`: [{ date: "YYYY-MM-DD", name }] inside the range, so the screen can ask before applying over them.
  return { success: true, data: { days, holidays, overlaps } };
};

/**
 * Apply for leave. `file` (optional, a multer file) is stored in file-service under the new request's id,
 * after the cheap checks and before the insert (the row keeps only the file id). If the insert then refuses
 * the request (overlap, no working day, unknown type, not enough balance) the file is removed again.
 *
 * The request and the days it holds back (the balance's pending) are one transaction: the balance row is locked by
 * the hold, so two applications of the same employee and leave type are checked one after the other and can not both
 * spend the same days. The balance row is made first when it is missing (before the insert, so the request is not
 * counted twice).
 */
exports.applyLeave = async ({ zodu_id, branch_id, employee, leave_type_id, from_date, to_date, reason, file, req }) => {
  requireEmployee(employee);
  const rules = await rulesOf({ zodu_id, branch_id });
  const { leave } = rules;
  requireApplyAllowed(leave);
  reason = (reason ?? '').trim();
  if (leave.requireReason && !reason) throw httpError(400, 'A reason is required for leave');
  if (file && !leave.allowAttachment) throw httpError(400, 'Attachments are not allowed for leave in this branch');
  const period = await checkDates({ zodu_id, branch_id, employee, from_date, to_date, notice: leave.minAdvanceNotice });
  const { allowNegativeBalance } = leave;
  // The employees are loaded before the transaction takes a connection, so it never waits on employee-service.
  await directory.prefetch({ zodu_id, branch_id });

  const leave_request_id = randomUUID();
  const ctx = file ? files.requestCtx(req, { zoduId: zodu_id, branchId: branch_id }) : null;
  const [stored] = file ? await files.upload(ctx, { module: 'leave', entityId: leave_request_id, files: [file] }) : [];

  const employee_id = employee.employee_id;
  const on = istToday();
  let row;
  try {
    row = await inTransaction(async (client) => {
      const key = { employee_id, leave_type_id, period_start: period.start };
      if (!(await balanceRepo.exists(client, key))) {
        await balanceRepo.ensure(client, { zodu_id, branch_id, rows: [{ employee_id, start: period.start, end: period.end }] });
      }
      const saved = await repo.insertRequest({
        zodu_id, branch_id, employee_id, leave_type_id, from_date, to_date, reason,
        leave_request_id, attachment_file_id: stored?.file_id ?? null, excludeHolidays: rules.excludeHolidays, offDays: rules.offDays, client,
      });
      if (!saved) return null;                                    // unknown leave type: rolled back
      if (!(await balanceRepo.reserve(client, { ...key, days: saved.days, on, allowNegative: allowNegativeBalance }))) {
        const have = await balanceRepo.available(client, { ...key, on });
        throw httpError(400, have
          ? `Only ${have.left} day(s) of ${have.name} left. This leave needs ${saved.days}.`
          : 'This leave type is not available for these dates.');
      }
      return saved;
    });
  } catch (err) {
    if (stored) files.quietly(files.remove(ctx, [stored.file_id]));
    if (err.code === PG.EXCLUSION_VIOLATION) throw httpError(409, 'You already have leave on some of these dates');
    if (err.code === PG.CHECK_VIOLATION) throw httpError(400, 'These dates have no leave day (holidays and weekly offs are not counted)');
    throw err;
  }
  if (!row) {
    if (stored) files.quietly(files.remove(ctx, [stored.file_id]));
    throw httpError(404, 'Leave type not found');
  }
  const { leave_type_id: _type, employee_id: _employee, ...data } = row;   // what the transaction needed, not for the screen
  return { success: true, data };
};

exports.cancelLeave = async ({ zodu_id, branch_id, employee, leave_request_id }) => {
  requireEmployee(employee);
  if ((await rulesOf({ zodu_id, branch_id })).leave.allowCancel === false) throw httpError(403, 'Cancelling leave is turned off for this branch');
  if (await repo.cancelOwnPending({ leave_request_id, employee_id: employee.employee_id })) {
    return { success: true, data: { leave_request_id, status: 'Cancelled' } };
  }
  // Not cancelled: say why (someone else's request looks the same as a missing one).
  const found = await repo.findOwnerAndStatus({ leave_request_id, zodu_id, branch_id });
  if (!found || found.employee_id !== employee.employee_id) throw httpError(404, 'Leave request not found');
  throw httpError(409, `Only a Pending request can be cancelled (this one is ${found.status})`);
};

// ── Team ─────────────────────────────────────────────────────────────────────

/** Who is asking: their employee id (null if they have none) and whether they are the company Admin. */
function callerScope({ employee, isOwner }) {
  if (!employee && !isOwner) throw httpError(403, 'No employee record for this user');
  return { caller_id: employee?.employee_id ?? null, is_owner: Boolean(isOwner) };
}

exports.listPending = async ({ zodu_id, branch_id, employee, isOwner, search, page = 1, limit }) => {
  const scope = callerScope({ employee, isOwner });
  const { offset } = pageOf({ page, limit });
  const rows = await repo.listPending({ zodu_id, branch_id, ...scope, search, limit, offset });
  return { success: true, data: paged(rows, page, limit) };
};

exports.listTeamLeaves = async ({ zodu_id, branch_id, employee, isOwner, year, search, leave_type, status, page = 1, limit }) => {
  const scope = callerScope({ employee, isOwner });
  const { offset } = pageOf({ page, limit });
  const w = await teamWindowOf({ zodu_id, branch_id, year });
  const rows = await repo.listTeamLeaves({ zodu_id, branch_id, ...scope, from: w.start, to: w.endExclusive, search, leave_type, status, limit, offset });
  return { success: true, data: paged(rows, page, limit) };
};

/**
 * Approve or reject one or many requests. Only requests the caller may decide are changed; the
 * answer says how many were, and which ids were left alone (not theirs, not Pending, or not found).
 * An approval is written into attendance in the same transaction.
 */
exports.decide = async ({ zodu_id, branch_id, employee, isOwner, userId, ids, decision, note }) => {
  const scope = callerScope({ employee, isOwner });
  const decided_by = employee?.employee_id ?? userId;
  const decided_by_name = employee?.name ?? '-';

  // Load the branch's employees before taking a connection and row locks: the transaction never waits on employee-service.
  await directory.prefetch({ zodu_id, branch_id });
  const { excludeHolidays, offDays } = await rulesOf({ zodu_id, branch_id });

  const client = await db.connect();
  let updated;
  try {
    await client.query('BEGIN');
    updated = await repo.decide(client, {
      ids, zodu_id, branch_id, decision, note, decided_by, decided_by_name,
      caller_id: scope.caller_id, is_owner: scope.is_owner,
    });
    if (decision === 'Approved' && updated.length) {
      await repo.writeLeaveAttendance(client, { ids: updated, decided_by, decided_by_name, excludeHolidays, offDays });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  if (!updated.length) throw httpError(409, 'None of these requests can be decided by you (they are not Pending, or not for your team)');
  const done = new Set(updated);
  return { success: true, data: { decision, updated: updated.length, ids: updated, skipped: ids.filter((id) => !done.has(id)) } };
};

// ── Holidays (Excel upload) ──────────────────────────────────────────────────

exports.importHolidays = async ({ zodu_id, branch_id, created_by, buffer }) => {
  const { rows, errors } = await parseHolidaySheet(buffer);
  if (errors.length) throw httpError(400, 'The sheet has errors. Nothing was saved.', errors);

  const { inserted, updated } = await repo.upsertHolidays({ zodu_id, branch_id, created_by, rows });
  return { success: true, data: { total: rows.length, inserted, updated } };
};
