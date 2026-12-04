const db = require('../database/connection');
const { inTransaction } = require('../database/transaction');
const { EMPLOYEES_CTE } = require('../utils/sql');
const { rosterJson } = require('../clients/employee-directory');

// Attendance regularize requests (tbl_attendance_regularizations). Times are formatted here (India time), so screens only show them.

// One request, ready to show.
const COLUMNS = `
  r.regularization_id,
  TO_CHAR(r.attendance_date, 'YYYY-MM-DD') AS attendance_date,
  TO_CHAR(r.attendance_date, 'DD Mon YYYY') AS date_label,
  TO_CHAR(r.attendance_date, 'Dy') AS day,
  TO_CHAR(r.check_in_time  AT TIME ZONE 'Asia/Kolkata', 'HH12:MI AM') AS check_in_time,
  TO_CHAR(r.check_out_time AT TIME ZONE 'Asia/Kolkata', 'HH12:MI AM') AS check_out_time,
  r.remarks, r.status,
  TO_CHAR(r.applied_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY, HH12:MI AM') AS applied_on`;

/**
 * Save a request if the employee still has requests left this month (India time; the month a request is RAISED
 * in is the one it counts against). `monthly_limit` is the branch's Monthly Request Limit.
 *
 * One transaction, two statements:
 *  1. a per-employee advisory lock, so two requests from the same employee are counted one after the other (without
 *     it both could read "4 of 5" and both insert). It is held until COMMIT and never blocks anyone else;
 *  2. ONE statement that counts (index idx_regularizations_employee_applied: a few rows) and inserts. It runs after the
 *     lock, so its snapshot already includes the request the other caller just committed.
 *
 * Returns { id, used }: `id` is the new request, or null when nothing was saved, and `used` is the count this month
 * before this request, so the caller can tell "limit reached" (used >= limit) from "day already complete".
 * A second Pending request for the same day raises 23505 (uq_regularization_one_pending); a check-out not after
 * the check-in raises 23514.
 */
exports.insert = ({ zodu_id, branch_id, employee_id, date, check_in, check_out, remarks, monthly_limit }) =>
  inTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [`regularize:${employee_id}`]);
    const { rows } = await client.query(
      `WITH month AS (
         SELECT date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') AS s
       ), used AS (
         SELECT COUNT(*)::int AS n
         FROM tbl_attendance_regularizations r, month m
         WHERE r.employee_id = $3::uuid
           AND r.applied_at >= m.s AT TIME ZONE 'Asia/Kolkata'
           AND r.applied_at <  (m.s + INTERVAL '1 month') AT TIME ZONE 'Asia/Kolkata'
       ), ins AS (
         INSERT INTO tbl_attendance_regularizations
             (zodu_id, branch_id, employee_id, attendance_date, check_in_time, check_out_time, remarks)
         SELECT $1, $2, $3::uuid, $4::date,
                (($4::date + $5::time) AT TIME ZONE 'Asia/Kolkata'),
                CASE WHEN $6::text IS NULL THEN NULL ELSE (($4::date + $6::time) AT TIME ZONE 'Asia/Kolkata') END,
                $7
         FROM used
         WHERE used.n < $8::int
           AND NOT EXISTS (
             SELECT 1 FROM tbl_attendance a
             WHERE a.employee_id = $3::uuid AND a.attendance_date = $4::date
               AND a.check_in_time IS NOT NULL AND a.check_out_time IS NOT NULL
           )
         RETURNING regularization_id
       )
       SELECT (SELECT regularization_id FROM ins) AS id, (SELECT n FROM used) AS used`,
      [zodu_id, branch_id, employee_id, date, check_in, check_out, remarks, monthly_limit]
    );
    return { id: rows[0].id, used: rows[0].used };
  });

/** One request by id (the row just saved), formatted. */
exports.findById = async ({ regularization_id }) => {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM tbl_attendance_regularizations r WHERE r.regularization_id = $1`,
    [regularization_id]
  );
  return rows[0] || null;
};

/**
 * Approve a request and write it into attendance, in ONE statement (atomic, one round trip):
 *  1. target  the request, if it is Pending and the caller may decide it (their report's; any, for the company Admin;
 *             never their own), row-locked: two managers approving at once can't both win, the second finds it no longer Pending;
 *  2. upd     marks them Approved (who / when). With `edit` ({ date, check_in, check_out }: the approver's
 *             corrections) the row takes those values, keeps the employee's original in orig_*, and is flagged edited;
 *  3. att     upserts tbl_attendance for each day: status Present, the requested check-in / check-out, and the remarks
 *             (or "Regularized"). A check-out left out keeps the one already on record if it is after the new check-in.
 *             A day that was marked On Leave stops belonging to its leave (leave_request_id cleared).
 * Returns the approved id, or null when the caller can't approve it.
 */
exports.approve = async ({ regularization_id, zodu_id, branch_id, caller_id, is_owner, decided_by, decided_by_name, edit = null }) => {
  const roster = await rosterJson({ zodu_id, branch_id });
  const { rows } = await db.query(
    `WITH ${EMPLOYEES_CTE(8)}, target AS (
       SELECT r.regularization_id
       FROM tbl_attendance_regularizations r
       JOIN tbl_employees e ON e.employee_id = r.employee_id
       WHERE r.regularization_id = $1::uuid AND r.zodu_id = $2 AND r.branch_id = $3
         AND r.status = 'Pending'
         AND ($4::uuid IS NULL OR r.employee_id <> $4::uuid)
         AND ($5::boolean OR e.reporting_manager_id = $4::uuid)
       FOR UPDATE OF r
     ), upd AS (
       UPDATE tbl_attendance_regularizations r
          SET status = 'Approved', decided_by = $6::uuid, decided_by_name = $7::text, decided_at = NOW(), updated_at = NOW(),
              edited               = ($9::date IS NOT NULL),
              orig_attendance_date = CASE WHEN $9::date IS NOT NULL THEN r.attendance_date END,
              orig_check_in_time   = CASE WHEN $9::date IS NOT NULL THEN r.check_in_time END,
              orig_check_out_time  = CASE WHEN $9::date IS NOT NULL THEN r.check_out_time END,
              attendance_date      = COALESCE($9::date, r.attendance_date),
              check_in_time        = CASE WHEN $9::date IS NULL THEN r.check_in_time
                                          ELSE ($9::date + $10::time) AT TIME ZONE 'Asia/Kolkata' END,
              check_out_time       = CASE WHEN $9::date IS NULL THEN r.check_out_time
                                          WHEN $11::text IS NULL THEN NULL
                                          ELSE ($9::date + $11::time) AT TIME ZONE 'Asia/Kolkata' END
         FROM target t
        WHERE r.regularization_id = t.regularization_id
       RETURNING r.*
     ), att AS (
       INSERT INTO tbl_attendance (zodu_id, branch_id, employee_id, attendance_date, status,
                                   check_in_time, check_out_time, remarks, marked_by, marked_by_name)
       SELECT u.zodu_id, u.branch_id, u.employee_id, u.attendance_date, 'Present',
              u.check_in_time, u.check_out_time, COALESCE(NULLIF(u.remarks, ''), 'Regularized'), $6::uuid, $7::text
       FROM upd u
       ON CONFLICT (employee_id, attendance_date) DO UPDATE SET
         status           = 'Present',
         check_in_time    = EXCLUDED.check_in_time,
         check_out_time   = COALESCE(EXCLUDED.check_out_time,
                              CASE WHEN tbl_attendance.check_out_time > EXCLUDED.check_in_time THEN tbl_attendance.check_out_time END),
         remarks          = EXCLUDED.remarks,
         leave_request_id = NULL,
         day_result       = NULL,
         marked_by        = EXCLUDED.marked_by,
         marked_by_name   = EXCLUDED.marked_by_name,
         updated_at       = NOW()
       RETURNING 1
     )
     SELECT regularization_id FROM upd`,
    [regularization_id, zodu_id, branch_id, caller_id, is_owner, decided_by, decided_by_name, roster, edit?.date ?? null, edit?.check_in ?? null, edit?.check_out ?? null]
  );
  return rows[0]?.regularization_id ?? null;
};
