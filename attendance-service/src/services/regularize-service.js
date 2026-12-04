const repo = require('../repository/regularize-repo');
const { httpError } = require('../utils/http-error');
const { istToday } = require('../utils/ist');
const settingsService = require('./attendance-settings-service');

// Attendance regularize requests. An employee asks for a missed check-in / check-out to be fixed; the request
// goes to their reporting manager (the company Admin can approve any); nobody approves their own.

const PG = { UNIQUE_VIOLATION: '23505', CHECK_VIOLATION: '23514' };

/** The signed-in user's employee record, which every "my" action needs. */
function requireEmployee(employee) {
  if (!employee) throw httpError(404, 'No employee record for this user');
  if (employee.status && employee.status !== 'active') throw httpError(403, 'Your employee record is inactive');
  return employee;
}

exports.create = async ({ zodu_id, branch_id, employee, attendance_date, check_in_time, check_out_time, remarks }) => {
  requireEmployee(employee);
  if (attendance_date > istToday()) throw httpError(400, 'Pick today or an earlier day');
  const check_out = check_out_time || null;
  if (check_out && check_out <= check_in_time) throw httpError(400, 'The check-out time must be after the check-in time');

  // The branch's rules (Settings > Attendance Settings > General): switched on, and how many a month. In-memory (cached).
  const { settings } = await settingsService.cached({ zodu_id, branch_id }, 'general');
  if (!settings.regularizeEnabled) throw httpError(403, 'Attendance regularization is turned off for this branch');
  const limit = settings.monthlyRequestLimit;

  let saved;
  try {
    saved = await repo.insert({
      zodu_id, branch_id, employee_id: employee.employee_id,
      date: attendance_date, check_in: check_in_time, check_out, remarks: remarks || null, monthly_limit: limit,
    });
  } catch (err) {
    if (err.code === PG.UNIQUE_VIOLATION) throw httpError(409, 'You already have a pending request for this day');
    if (err.code === PG.CHECK_VIOLATION) throw httpError(400, 'The check-out time must be after the check-in time');
    throw err;
  }
  const { id, used } = saved;
  if (!id && used >= limit) throw httpError(400, `You have used all ${limit} regularization requests for this month`);
  if (!id) throw httpError(409, 'Attendance for this day is already complete (check-in and check-out are recorded)');
  return { success: true, message: 'Regularize request sent to your reporting manager', data: await repo.findById({ regularization_id: id }) };
};

/**
 * Approve one request: the employee's reporting manager (or the company Admin) approves; nobody approves their
 * own. The approver may correct the date / times (never the remarks). The attendance row is written in the same
 * statement. A request the caller can't approve (not their team, not Pending, or not found) is a 409.
 */
exports.approve = async ({ zodu_id, branch_id, employee, isOwner, userId, regularization_id, attendance_date, check_in_time, check_out_time }) => {
  if (!employee && !isOwner) throw httpError(403, 'No employee record for this user');

  // Corrected date / times are checked like a new request.
  const edited = attendance_date !== undefined;
  const check_out = check_out_time || null;
  if (edited) {
    if (attendance_date > istToday()) throw httpError(400, 'Pick today or an earlier day');
    if (check_out && check_out <= check_in_time) throw httpError(400, 'The check-out time must be after the check-in time');
  }

  let approved;
  try {
    approved = await repo.approve({
      regularization_id, zodu_id, branch_id, caller_id: employee?.employee_id ?? null, is_owner: Boolean(isOwner),
      decided_by: employee?.employee_id ?? userId, decided_by_name: employee?.name ?? '-',
      edit: edited ? { date: attendance_date, check_in: check_in_time, check_out } : null,
    });
  } catch (err) {
    if (err.code === PG.CHECK_VIOLATION) throw httpError(400, 'The check-out time must be after the check-in time');
    throw err;
  }
  if (!approved) throw httpError(409, 'This request can not be approved by you (it is not Pending, or not for your team)');
  return { success: true, message: edited ? 'Attendance updated with your corrections' : 'Attendance updated', data: { regularization_id: approved, status: 'Approved' } };
};
