const repo = require('../repository/leave-type-repo');
const balanceRepo = require('../repository/leave-balance-repo');
const { logger } = require('../utils/logger');
const parameters = require('../repository/parameter-repo');
const { httpError } = require('../utils/http-error');
const { istToday } = require('../utils/ist');

// Leave types of a branch: what the Leave Settings screen lists, adds, edits and "deletes".
//   - a type is never removed: Delete switches it off, because leave requests point at it;
//   - a switched-off type can no longer be applied for, and shows as Inactive. Edit can switch it back on;
//   - paid / accrual / carry forward / encashment (and their options) / effective-from are settings stored for the types. The leave balance
//     only uses annual_days today. Applicability by department is stored too, but is not enforced until the
//     employees have departments.

const PG = { UNIQUE_VIOLATION: '23505', CHECK_VIOLATION: '23514' };

const ACCRUAL_GROUP = 'ACCRUAL_FREQUENCY';

const IS_ACTIVE ={ active: true, inactive: false, all: null };

/** The rules between fields, checked on the whole row (the form's checkboxes decide which fields count). */
function settle(t) {
  const row = { ...t };

  // carry forward and encashment work the same way: off clears the option; 'FULL' has no day count; 'COUNT' needs one.
  if (row.carry_forward && row.carry_forward_option === 'COUNT') {
    if (!(row.carry_forward_max_days > 0)) throw httpError(400, 'Enter the maximum days that can be carried forward');
  } else {
    row.carry_forward_max_days = 0;
    if (!row.carry_forward) row.carry_forward_option = 'COUNT';
  }

  if (row.encashment && row.encashment_option === 'COUNT') {
    if (!(row.encashment_max_days > 0)) throw httpError(400, 'Enter the number of days that can be encashed');
  } else {
    row.encashment_max_days = 0;
    if (!row.encashment) row.encashment_option = 'COUNT';
  }

  if (row.applicable_to === 'DEPARTMENTS') {
    if (!row.department_ids.length) throw httpError(400, 'Select at least one department');
  } else {
    row.department_ids = [];
  }
  return row;
}

/** Turns the database's refusals into answers the screen can show. */
function translate(err, code) {
  if (err.code === PG.UNIQUE_VIOLATION) return httpError(409, `Leave code "${code}" is already used in this branch`);
  if (err.code === PG.CHECK_VIOLATION) return httpError(400, 'These leave type settings are not allowed');
  return err;
}

const notFound = () => httpError(404, 'Leave type not found');

/** A sent accrual frequency must be an active value of its dropdown (parameters). Left out = nothing to check. */
async function checkAccrual(id) {
  if (id && !(await parameters.isActive(id, ACCRUAL_GROUP))) throw httpError(400, 'Choose a valid accrual frequency');
}

exports.list = async ({ zodu_id, branch_id, status = 'all', search }) => {
  const items = await repo.list({ zodu_id, branch_id, is_active: IS_ACTIVE[status], search });
  return { success: true, data: items };
};

exports.get = async ({ zodu_id, branch_id, leave_type_id }) => {
  const row = await repo.findById({ zodu_id, branch_id, leave_type_id });
  if (!row) throw notFound();
  return { success: true, data: row };
};

exports.create = async (input) => {
  const row = settle({ ...input, effective_from: input.effective_from ?? `${istToday().slice(0, 4)}-01-01` });
  await checkAccrual(row.accrual_frequency_id);
  try {
    return { success: true, data: await repo.insert(row) };
  } catch (err) {
    throw translate(err, row.code);
  }
};

exports.update = async ({ zodu_id, branch_id, leave_type_id, ...change }) => {
  const current = await repo.findById({ zodu_id, branch_id, leave_type_id });
  if (!current) throw notFound();

  // Only what was sent changes; the rest of the row stays as it is.
  const row = settle({ ...current, ...change, zodu_id, branch_id, leave_type_id });
  // A value switched off later stays valid for the types already using it; only a new choice is checked.
  if (change.accrual_frequency_id !== current.accrual_frequency_id) await checkAccrual(change.accrual_frequency_id);
  try {
    const saved = await repo.update(row);
    if (!saved) throw notFound();          // deleted by someone else in between
    // The open balances follow the edited yearly days / accrual frequency now. If this fails the type is saved all the
    // same and the daily job brings the balances in line, so it is logged, not thrown.
    await balanceRepo.syncLeaveType({ zodu_id, branch_id, leave_type_id, from: istToday() })
      .catch((err) => logger.error({ err, leave_type_id }, '[leave-types] balance sync failed'));
    return { success: true, data: saved };
  } catch (err) {
    throw translate(err, row.code);
  }
};

/** "Delete": the type is switched off, whether or not it has been used. */
exports.remove = async ({ zodu_id, branch_id, leave_type_id }) => {
  const row = await repo.deactivate({ zodu_id, branch_id, leave_type_id });
  if (!row) throw notFound();
  return { success: true, message: 'Leave type deleted. It is now Inactive.', data: row };
};
