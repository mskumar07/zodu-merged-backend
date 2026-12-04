const db = require('../database/connection');

// Leave balances (tbl_leave_balances, migrations/leave_balances.sql): one row per employee, leave type and balance
// period. Every statement here is a primary-key lookup or a range on (zodu_id, branch_id, period_end), and the
// writes that belong to a leave request (apply / approve / reject / cancel) are one statement with the request
// itself (see leave-repo.js), so a balance never disagrees with its requests.
//
//   days left now = accrued so far (fn_leave_accrued) + carried_in - used - pending

/** SQL: the days left in balance row `b` on date `on`. */
const LEFT_NOW = (b, on) => `(fn_leave_accrued(${b}.entitlement, ${b}.accrual_steps, ${b}.period_start, ${on}::date) + ${b}.carried_in - ${b}.used - ${b}.pending)`;

/** SQL: the days a leave type carries into the next period, from `unused` days (a column or expression). */
const CARRY = (lt, unused) => `(CASE WHEN ${lt}.carry_forward
  THEN CASE WHEN ${lt}.carry_forward_option = 'FULL' THEN ${unused} ELSE LEAST(${unused}, ${lt}.carry_forward_max_days) END
  ELSE 0 END)`;

/** SQL: the unused days of a previous-period row `p` (never below 0). */
const UNUSED = (p) => `GREATEST(${p}.entitlement + ${p}.carried_in - ${p}.used - ${p}.pending, 0)`;

/** SQL: how many times a year the leave type's days are earned (a leave type with no frequency: all at once). */
const STEPS = (param) => `GREATEST(COALESCE(${param}.parameter_value, 1), 1)::int`;

const runner = (client) => client || db;

/**
 * Make the rows that are missing for these employees' periods, for every active leave type that is in force by the
 * period's end. `rows`: [{ employee_id, start, end }] (YYYY-MM-DD). One statement for any number of employees;
 * ON CONFLICT DO NOTHING makes two callers at once (the daily job and an apply) harmless.
 *
 * A new row starts from what is already known: the days used / pending are added up from the requests, and the
 * carried-forward days come from the previous period's row (the leave type's carry-forward rule: a count, or the whole
 * unused balance; none when it is off or when there is no previous row, because history before this is unknown).
 */
exports.ensure = async (client, { zodu_id, branch_id, rows }) => {
  if (!rows.length) return 0;
  const { rowCount } = await runner(client).query(
    `INSERT INTO tbl_leave_balances (zodu_id, branch_id, employee_id, leave_type_id, period_start, period_end,
                                     entitlement, accrual_steps, carried_in, used, pending)
     SELECT $1, $2, e.employee_id, lt.leave_type_id, e.period_start, e.period_end,
            lt.annual_days, ${STEPS('p')},
            CASE WHEN prev.employee_id IS NULL THEN 0 ELSE ${CARRY('lt', UNUSED('prev'))} END,
            COALESCE(r.used, 0), COALESCE(r.pending, 0)
     FROM unnest($3::uuid[], $4::date[], $5::date[]) AS e(employee_id, period_start, period_end)
     JOIN tbl_leave_types lt
       ON lt.zodu_id = $1 AND lt.branch_id = $2 AND lt.is_active AND lt.effective_from <= e.period_end
     LEFT JOIN tbl_parameters p ON p.parameter_id = lt.accrual_frequency_id
     LEFT JOIN tbl_leave_balances prev
       ON prev.employee_id = e.employee_id AND prev.leave_type_id = lt.leave_type_id AND prev.period_end = e.period_start - 1
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(lr.days) FILTER (WHERE lr.status = 'Approved'), 0) AS used,
              COALESCE(SUM(lr.days) FILTER (WHERE lr.status = 'Pending'),  0) AS pending
       FROM tbl_leave_requests lr
       WHERE lr.employee_id = e.employee_id AND lr.leave_type_id = lt.leave_type_id
         AND lr.from_date BETWEEN e.period_start AND e.period_end
     ) r ON TRUE
     ON CONFLICT (employee_id, leave_type_id, period_start) DO NOTHING`,
    [zodu_id, branch_id, rows.map((r) => r.employee_id), rows.map((r) => r.start), rows.map((r) => r.end)]
  );
  return rowCount;
};

/** Whether the employee already has the leave type's row for the period (one primary-key lookup). */
exports.exists = async (client, { employee_id, leave_type_id, period_start }) => {
  const { rowCount } = await runner(client).query(
    `SELECT 1 FROM tbl_leave_balances WHERE employee_id = $1 AND leave_type_id = $2 AND period_start = $3`,
    [employee_id, leave_type_id, period_start]
  );
  return rowCount === 1;
};

const SELECT_BALANCES = `
  SELECT lt.leave_type_id, lt.code, lt.name, (b.employee_id IS NOT NULL) AS has_row,
         COALESCE(b.entitlement, 0)::float8 AS annual,
         COALESCE(b.carried_in, 0)::float8  AS carried_in,
         COALESCE(fn_leave_accrued(b.entitlement, b.accrual_steps, b.period_start, $6::date), 0)::float8 AS accrued,
         COALESCE(b.used, 0)::float8        AS availed,
         COALESCE(b.pending, 0)::float8     AS pending
  FROM tbl_leave_types lt
  LEFT JOIN tbl_leave_balances b
    ON b.employee_id = $3 AND b.leave_type_id = lt.leave_type_id AND b.period_start = $4::date
  WHERE lt.zodu_id = $1 AND lt.branch_id = $2 AND lt.is_active AND lt.effective_from <= $5::date
  ORDER BY lt.sort_order, lt.code`;

/**
 * The employee's balance of every leave type in force for the period [start, end], on date `on`. One query; a
 * period the employee has no rows for yet (a new joiner, a past or future year) is made first, then read again.
 */
exports.findForEmployee = async ({ zodu_id, branch_id, employee_id, start, end, on }) => {
  const read = async () => (await db.query(SELECT_BALANCES, [zodu_id, branch_id, employee_id, start, end, on])).rows;
  let rows = await read();
  if (rows.some((r) => !r.has_row)) {
    await exports.ensure(null, { zodu_id, branch_id, rows: [{ employee_id, start, end }] });
    rows = await read();
  }
  return rows;
};

/**
 * Hold `days` against the balance (pending), but only if enough is left on date `on` (or `allowNegative`).
 * The UPDATE locks the row, so two applications of the same employee and leave type queue up and the second one
 * sees the first one's days: nobody can overdraw by clicking twice. Returns whether the days were held.
 */
exports.reserve = async (client, { employee_id, leave_type_id, period_start, days, on, allowNegative }) => {
  const { rowCount } = await runner(client).query(
    `UPDATE tbl_leave_balances b
        SET pending = b.pending + $4::numeric, updated_at = NOW()
      WHERE b.employee_id = $1 AND b.leave_type_id = $2 AND b.period_start = $3
        AND ($6::boolean OR ${LEFT_NOW('b', '$5')} >= $4::numeric)`,
    [employee_id, leave_type_id, period_start, days, on, Boolean(allowNegative)]
  );
  return rowCount === 1;
};

/** The leave type's name and the days left on date `on`, to say why `reserve` refused; null when there is no row. */
exports.available = async (client, { employee_id, leave_type_id, period_start, on }) => {
  const { rows } = await runner(client).query(
    `SELECT lt.name, GREATEST(${LEFT_NOW('b', '$4')}, 0)::float8 AS left_days
       FROM tbl_leave_balances b JOIN tbl_leave_types lt ON lt.leave_type_id = b.leave_type_id
      WHERE b.employee_id = $1 AND b.leave_type_id = $2 AND b.period_start = $3`,
    [employee_id, leave_type_id, period_start, on]
  );
  return rows[0] ? { name: rows[0].name, left: rows[0].left_days } : null;
};

// ── Daily job ─────────────────────────────────────────────────────────────────

/** The branches that have leave types (the daily job goes through them one by one). */
exports.branches = async () => {
  const { rows } = await db.query(`SELECT DISTINCT zodu_id, branch_id FROM tbl_leave_types WHERE is_active ORDER BY zodu_id, branch_id`);
  return rows;
};

/**
 * Bring a branch's open and future periods (ending on or after `from`) back in line, with three statements:
 *  1. entitlement and accrual steps follow the leave types (an edited yearly days / frequency);
 *  2. used / pending are added up again from the requests, repairing any drift;
 *  3. carried_in follows the previous period's unused days (they change until its pending requests are decided).
 * None of them locks anything: each reads a row's updated_at and writes only if it is still the same, so a row an
 * application, approval or cancel touched in between is skipped and done on the next run. Returns how many rows each fixed.
 */
exports.reconcile = async ({ zodu_id, branch_id, from }) => {
  const params = [zodu_id, branch_id, from];

  const types = await db.query(
    `UPDATE tbl_leave_balances b
        SET entitlement = lt.annual_days, accrual_steps = ${STEPS('p')}, updated_at = NOW()
       FROM tbl_leave_types lt
       LEFT JOIN tbl_parameters p ON p.parameter_id = lt.accrual_frequency_id
      WHERE b.zodu_id = $1 AND b.branch_id = $2 AND b.period_end >= $3::date AND lt.leave_type_id = b.leave_type_id
        AND (b.entitlement IS DISTINCT FROM lt.annual_days OR b.accrual_steps IS DISTINCT FROM ${STEPS('p')})`,
    params
  );

  const used = await db.query(
    `UPDATE tbl_leave_balances b
        SET used = r.used, pending = r.pending, updated_at = NOW()
       FROM (
         SELECT b2.employee_id, b2.leave_type_id, b2.period_start, b2.updated_at AS seen,
                COALESCE(SUM(lr.days) FILTER (WHERE lr.status = 'Approved'), 0) AS used,
                COALESCE(SUM(lr.days) FILTER (WHERE lr.status = 'Pending'),  0) AS pending
           FROM tbl_leave_balances b2
           LEFT JOIN tbl_leave_requests lr
             ON lr.employee_id = b2.employee_id AND lr.leave_type_id = b2.leave_type_id
            AND lr.from_date BETWEEN b2.period_start AND b2.period_end
          WHERE b2.zodu_id = $1 AND b2.branch_id = $2 AND b2.period_end >= $3::date
          GROUP BY b2.employee_id, b2.leave_type_id, b2.period_start, b2.updated_at
       ) r
      WHERE b.employee_id = r.employee_id AND b.leave_type_id = r.leave_type_id AND b.period_start = r.period_start
        AND b.updated_at = r.seen
        AND (b.used IS DISTINCT FROM r.used OR b.pending IS DISTINCT FROM r.pending)`,
    params
  );

  const carry = await db.query(
    `UPDATE tbl_leave_balances b
        SET carried_in = c.carry, updated_at = NOW()
       FROM (
         SELECT cur.employee_id, cur.leave_type_id, cur.period_start, cur.updated_at AS seen,
                ${CARRY('lt', 'u.unused')} AS carry
           FROM tbl_leave_balances cur
           JOIN tbl_leave_balances prev
             ON prev.employee_id = cur.employee_id AND prev.leave_type_id = cur.leave_type_id AND prev.period_end = cur.period_start - 1
           JOIN tbl_leave_types lt ON lt.leave_type_id = cur.leave_type_id
          CROSS JOIN LATERAL (SELECT ${UNUSED('prev')} AS unused) u
          WHERE cur.zodu_id = $1 AND cur.branch_id = $2 AND cur.period_end >= $3::date
       ) c
      WHERE b.employee_id = c.employee_id AND b.leave_type_id = c.leave_type_id AND b.period_start = c.period_start
        AND b.updated_at = c.seen AND b.carried_in IS DISTINCT FROM c.carry`,
    params
  );

  return { types: types.rowCount, used: used.rowCount, carry: carry.rowCount };
};

/** One leave type's open rows follow its edited yearly days / accrual frequency now (the daily job does it for all). */
exports.syncLeaveType = async ({ zodu_id, branch_id, leave_type_id, from }) => {
  const { rowCount } = await db.query(
    `UPDATE tbl_leave_balances b
        SET entitlement = lt.annual_days, accrual_steps = ${STEPS('p')}, updated_at = NOW()
       FROM tbl_leave_types lt
       LEFT JOIN tbl_parameters p ON p.parameter_id = lt.accrual_frequency_id
      WHERE b.leave_type_id = $3 AND lt.leave_type_id = b.leave_type_id AND b.zodu_id = $1 AND b.branch_id = $2
        AND b.period_end >= $4::date
        AND (b.entitlement IS DISTINCT FROM lt.annual_days OR b.accrual_steps IS DISTINCT FROM ${STEPS('p')})`,
    [zodu_id, branch_id, leave_type_id, from]
  );
  return rowCount;
};

/**
 * The branch changed how a balance period is counted: the open and future rows were made for the old periods, so they
 * go (the next read or the daily job makes them again, with used / pending added up from the requests). Past periods
 * stay as history. Carry-forward into the open period starts again from nothing.
 */
exports.discardOpen = async ({ zodu_id, branch_id, from }) => {
  const { rowCount } = await db.query(
    `DELETE FROM tbl_leave_balances WHERE zodu_id = $1 AND branch_id = $2 AND period_end >= $3::date`,
    [zodu_id, branch_id, from]
  );
  return rowCount;
};
