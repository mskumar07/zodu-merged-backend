const repo = require('../repository/leave-balance-repo');
const settingsService = require('./attendance-settings-service');
const { istToday } = require('../utils/ist');
const { periodStartingIn, periodContaining } = require('../utils/leave-period');

// Leave balances as the screens show them: which balance period applies to an employee (Leave Settings > General >
// Leave Balance Calculation) and what they have in it. Shared by the Leave screens and the dashboard.

/** The branch's leave settings (Leave Settings > General), from the settings' in-memory cache: no query. */
const leaveSettings = async ({ zodu_id, branch_id }) => (await settingsService.cached({ zodu_id, branch_id }, 'leave_general')).settings;
exports.leaveSettings = leaveSettings;

/** How the branch counts a balance period: CALENDAR_YEAR, FINANCIAL_YEAR or JOINING_ANNIVERSARY. */
exports.calculationOf = async (tenant) => (await leaveSettings(tenant)).balanceCalculation;

/**
 * The balance period of one employee: the one that starts in `year`, or the one that contains today when no year is
 * asked for. A joining-anniversary period is the employee's own, so it needs their joining date (from the roster).
 */
async function periodOf({ zodu_id, branch_id, employee, year }) {
  const mode = (await leaveSettings({ zodu_id, branch_id })).balanceCalculation;
  return year === undefined
    ? periodContaining(mode, istToday(), employee?.date_of_joining)
    : periodStartingIn(mode, year, employee?.date_of_joining);
}
exports.periodOf = periodOf;

exports.periodInfo = (p) => ({ start: p.start, end: p.end, label: p.label });

const round1 = (n) => Math.round(n * 10) / 10;

/**
 * One leave type's balance, shaped for display:
 *   entitlement  the period's total (yearly days + carried forward)
 *   accrued      the yearly days earned so far (all of them for a yearly leave)
 *   balance      what can be taken now: accrued + carried forward - availed - pending
 */
const toBalance = (r) => ({
  leave_type_id: r.leave_type_id,
  code:          r.code,
  name:          r.name,
  entitlement:   round1(r.annual + r.carried_in),
  accrued:       round1(r.accrued),
  carried_in:    round1(r.carried_in),
  availed:       r.availed,
  pending:       r.pending,
  balance:       Math.max(round1(r.accrued + r.carried_in - r.availed - r.pending), 0),
});
exports.toBalance = toBalance;

/** The employee's balances for a period (the current one when `year` is left out): { period, balances }. */
exports.balancesOf = async ({ zodu_id, branch_id, employee, year }) => {
  const period = await periodOf({ zodu_id, branch_id, employee, year });
  const rows = await repo.findForEmployee({ zodu_id, branch_id, employee_id: employee.employee_id, start: period.start, end: period.end, on: istToday() });
  return { period, balances: rows.map(toBalance) };
};
