const db   = require('../database/connection');
const repo = require('../repository/attendance-repo');
const holidayRepo = require('../repository/holiday-repo');
const faceClient = require('../clients/face-identify');
const settingsService = require('./attendance-settings-service');
const rules = require('../rules/punch-rules');
const { istClock } = require('../utils/ist');
const { createTtlCache } = require('../utils/ttl-cache');

// ── MARK ATTENDANCE  (bulk — one save covers all employees for a date) ────────
// Body: { zodu_id, branch_id, attendance_date, marked_by, marked_by_name,
//         records: [{ employee_id, status, check_in_time, check_out_time, remarks }] }

exports.markAttendance = async (data) => {
  if (data.attendance_date > istToday()) throw new AttendanceError(400, 'Attendance cannot be marked for a future date');
  for (const r of data.records) {
    if (r.check_in_time && r.check_out_time && Date.parse(r.check_out_time) <= Date.parse(r.check_in_time)) {
      throw new AttendanceError(400, 'Check-out must be after check-in');
    }
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const results = [];
    for (const record of data.records) {
      const saved = await repo.upsertAttendance(client, {
        zodu_id:         data.zodu_id,
        branch_id:       data.branch_id,
        employee_id:     record.employee_id,
        attendance_date: data.attendance_date,
        status:          record.status,
        check_in_time:   record.check_in_time,
        check_out_time:  record.check_out_time,
        remarks:         record.remarks,
        marked_by:       data.marked_by,
        marked_by_name:  data.marked_by_name,
      });
      results.push(saved);
    }

    await client.query('COMMIT');
    return { success: true, data: results };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// ── EMPLOYEES FOR MARK ATTENDANCE MODAL  ──────────────────────────────────────

exports.getEmployeesForMarking = async ({ zodu_id, branch_id, attendance_date, page = 1, limit = 10 }) => {
  const parsedLimit  = Math.min(parseInt(limit, 10) || 10, 100);
  const parsedOffset = (Math.max(parseInt(page, 10) || 1, 1) - 1) * parsedLimit;

  const rows  = await repo.findEmployeesForMarking({
    zodu_id, branch_id, attendance_date, limit: parsedLimit, offset: parsedOffset,
  });
  const total = rows[0]?.total || 0;

  return {
    success: true,
    data: rows,
    pagination: { total, page: +page, limit: parsedLimit, pages: Math.ceil(total / parsedLimit) },
  };
};

// ── TEAM ATTENDANCE · MONTH  ("My Team Attendance" grid + summary cards) ─────

const pagination = (total, page, limit) => ({ total, page, limit, pages: Math.ceil(total / limit) });
// One decimal, no trailing ".0" noise left to the client: 11.3, 1.1, 3.
const avg = (sum, n) => (n ? Math.round((sum / n) * 10) / 10 : 0);

exports.getTeamAttendance = async ({ zodu_id, branch_id, employee_id, month, year, search, page = 1, limit = 100 }) => {
  const parsedLimit = Math.min(parseInt(limit, 10) || 100, 200);
  const parsedPage  = Math.max(parseInt(page, 10) || 1, 1);

  const { rows, summary } = await repo.findTeamAttendance({
    zodu_id, branch_id, employee_id, month, year, search,
    limit: parsedLimit, offset: (parsedPage - 1) * parsedLimit,
  });
  const n = summary.total_employees;

  return {
    success: true,
    data: {
      summary: {
        total_employees:     n,
        total_present_days:  summary.total_present_days,
        total_absent_days:   summary.total_absent_days,
        total_leave_days:    summary.total_leave_days,
        total_weekly_off_days: summary.total_weekly_off_days,
        // Per-employee averages over the month ("Avg. Present" etc.).
        avg_present_days:    avg(summary.total_present_days, n),
        avg_absent_days:     avg(summary.total_absent_days, n),
        avg_leave_days:      avg(summary.total_leave_days, n),
        avg_weekly_off_days: avg(summary.total_weekly_off_days, n),
      },
      employees: rows.map(r => ({
        employee_id:     r.employee_id,
        employee_code:   r.employee_code,
        employee_name:   r.employee_name,
        designation:     r.designation,
        days:            r.days,
        present_days:    r.present_days,
        absent_days:     r.absent_days,
        leave_days:      r.leave_days,
        weekly_off_days: r.weekly_off_days,
        // Days the employee was expected to work: everything except weekly offs.
        working_days:    r.present_days + r.absent_days + r.leave_days,
      })),
      pagination: pagination(rows[0]?.filtered_total ?? 0, parsedPage, parsedLimit),
    },
  };
};

// ── TEAM ATTENDANCE · DAY  ("Mark Attendance" daily list + summary cards) ─────

exports.getTeamDay = async ({ zodu_id, branch_id, employee_id, attendance_date, search, status, page = 1, limit = 20 }) => {
  const parsedLimit = Math.min(parseInt(limit, 10) || 20, 100);
  const parsedPage  = Math.max(parseInt(page, 10) || 1, 1);

  const { rows, summary } = await repo.findTeamDay({
    zodu_id, branch_id, employee_id, attendance_date, search, status,
    limit: parsedLimit, offset: (parsedPage - 1) * parsedLimit,
  });

  return {
    success: true,
    data: {
      summary: {
        total_employees: summary.total_employees,
        present:    summary.present,
        absent:     summary.absent,
        on_leave:   summary.on_leave,
        weekly_off: summary.weekly_off,
      },
      employees: rows.map(r => ({
        employee_id:    r.employee_id,
        employee_code:  r.employee_code,
        employee_name:  r.employee_name,
        status:         r.status,            // null: not marked yet
        check_in_time:  r.check_in_time,     // "09:07 AM"
        check_out_time: r.check_out_time,
        working_hours:  hoursText(r.working_minutes),   // "8h 57m"
        remarks:        r.remarks,
        is_late:        !!r.is_late,
        late_minutes:   r.late_minutes || 0,
        day_result:     r.day_result || null,
        // A Pending regularize request for this day (shown after the remarks), else null.
        regularization: r.regularization_id
          ? {
              regularization_id: r.regularization_id,
              check_in_time:     r.reg_check_in_time,    // "09:30 AM": the time the employee asks for
              check_out_time:    r.reg_check_out_time,
              remarks:           r.reg_remarks,
              applied_on:        r.reg_applied_on,
              status:            'Pending',
            }
          : null,
      })),
      pagination: pagination(rows[0]?.filtered_total ?? 0, parsedPage, parsedLimit),
    },
  };
};

// ── MY ATTENDANCE  ("My Attendance" personal daily view + summary cards) ──────
// One query: the summary is counted from the month's rows (at most 31) here,
// instead of a second aggregate query over the same rows.

// "8h 57m" from whole minutes; null until both punches exist.
const hoursText = (minutes) => (minutes == null ? null : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`);

// A day as the screens show it: the query already formatted the date and times.
const toDay = (r) => ({
  attendance_date: r.attendance_date,   // "16 Nov 2026"
  day:             r.day,               // "Mon"
  status:          r.status,
  check_in_time:   r.check_in_time,     // "02:06 PM"
  check_out_time:  r.check_out_time,
  working_hours:   hoursText(r.working_minutes),   // "0h 22m"
  remarks:         r.remarks,
  is_late:         !!r.is_late,          // checked in after start + grace
  late_minutes:    r.late_minutes || 0,
  day_result:      r.day_result || null,   // 'full' | 'half' | 'absent' once checked out; 'absent' also shows as status Absent
});

// Calendar day in India, the zone attendance days are kept in.
const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

exports.getMyAttendance = async ({ employee_id, zodu_id, branch_id, month, year }) => {
  const [rows, holidays] = await Promise.all([
    repo.findMyAttendance({ employee_id, zodu_id, branch_id, month, year }),
    repo.findMonthHolidays({ zodu_id, branch_id, month, year }),
  ]);

  const count = { Present: 0, Absent: 0, 'On Leave': 0, 'Weekly Off': 0 };
  for (const r of rows) if (r.status in count) count[r.status] += 1;
  const marked = count.Present + count.Absent;

  return {
    success: true,
    data: {
      today: istToday(),
      summary: {
        present_days:    count.Present,
        absent_days:     count.Absent,
        leave_days:      count['On Leave'],
        weekly_off_days: count['Weekly Off'],
        // Days the employee was expected to work: everything except weekly offs.
        working_days:    count.Present + count.Absent + count['On Leave'],
        attendance_pct:  marked ? Math.round((100 * count.Present) / marked) : 0,
      },
      days: rows.map(toDay),
      // The branch's holidays this month: { holiday_date: "25 Dec 2026", day: "Fri", name, holiday_type }
      holidays,
    },
  };
};

// ── SELF CHECK-IN / CHECK-OUT ─────────────────────────────────────────────────

// An expected failure with its HTTP status (the controller sends it as is).
class AttendanceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
exports.AttendanceError = AttendanceError;
exports.PunchError = AttendanceError;   // the name the punch code (and its tests) use
const PunchError = AttendanceError;

// Every punch (button, face, kiosk) goes through runCheckIn / runCheckOut: Attendance Settings (General + Working
// Hours) decide whether the punch is allowed (rules/punch-rules.js gates) and what it was (late, early out, worked,
// overtime, the day's result), and the repository stores that with the punch. The settings come from memory
// (attendance-settings-service cached()); a holiday is remembered for 5 minutes. So a punch costs the same two
// statements as before: one read of today's row (check-out only) and the atomic write.

const holidays = createTtlCache({ ttlMs: 5 * 60_000 });
const isHoliday = (tenant, date) => holidays.get(`${tenant.zodu_id}|${tenant.branch_id}|${date}`, () => holidayRepo.existsOn({ ...tenant, date }));

const loadSettings = (tenant) => Promise.all([settingsService.cached(tenant, 'general'), settingsService.cached(tenant, 'hours')]);
const pointOf = ({ latitude, longitude }) => (latitude == null || longitude == null ? null : { lat: latitude, lng: longitude });
/** Where the phone was, as the repository stores it with the punch (null when no position was sent). */
const storedPoint = (point) => ({ latitude: point?.lat ?? null, longitude: point?.lng ?? null });

/** The facts the rules judge a punch by. A holiday is only looked up when some setting is saved. */
async function punchContext(tenant, general, hours, { method, latitude, longitude }, clock) {
  const ctx = { general, hours, method, point: pointOf({ latitude, longitude }), clock, isHoliday: false };
  if (rules.needsHoliday(ctx)) ctx.isHoliday = await isHoliday(tenant, clock.date);
  return ctx;
}

const refuse = (refusal) => { throw new PunchError(refusal.status, refusal.message); };

/** Check in: the gates, then the atomic write with what the settings made of it. Null = already checked in. */
async function runCheckIn({ zodu_id, branch_id, employee_id, employee_name, marked_by, marked_by_name, method, latitude, longitude }) {
  const tenant = { zodu_id, branch_id };
  const clock = istClock();
  const [general, hours] = await loadSettings(tenant);
  const ctx = await punchContext(tenant, general, hours, { method, latitude, longitude }, clock);
  const refusal = rules.evaluate(rules.CHECK_IN, ctx);
  if (refusal) refuse(refusal);

  return repo.checkIn({
    zodu_id, branch_id, employee_id, employee_name, marked_by, marked_by_name, method,
    ...rules.lateness(ctx), general_version: general.version, hours_version: hours.version,
    ...storedPoint(ctx.point),
  });
}

/** Check out: needs today's open check-in; the gates; then the write with the day's result. Null = nothing to close. */
async function runCheckOut({ zodu_id, branch_id, employee_id, method, latitude, longitude }) {
  const tenant = { zodu_id, branch_id };
  const now = new Date();
  const clock = istClock(now);
  const [[general, hours], punch] = await Promise.all([loadSettings(tenant), repo.findPunchState({ employee_id })]);
  if (!punch || !punch.check_in_time) throw new PunchError(400, 'You have not checked in today');
  if (punch.check_out_time || punch.status !== 'Present') throw new PunchError(409, 'You have already checked out today');

  const ctx = await punchContext(tenant, general, hours, { method, latitude, longitude }, clock);
  const refusal = rules.evaluate(rules.CHECK_OUT, ctx);
  if (refusal) refuse(refusal);

  return repo.checkOut({ employee_id, method, ...rules.checkOutResult({ ...ctx, punch, nowMs: now.getTime() }), ...storedPoint(ctx.point) });
}

// The day as the screens show it, plus what the settings decided (the mobile app can show "Late by 12 min").
const punchData = (r) => ({
  ...toDay(r),
  is_early_out: r.is_early_out, early_out_minutes: r.early_out_minutes,
  worked_minutes: r.worked_minutes, overtime_minutes: r.overtime_minutes,
});

exports.checkIn = async ({ zodu_id, branch_id, employee, method = 'web', latitude, longitude }) => {
  const row = await runCheckIn({ zodu_id, branch_id, employee_id: employee.employee_id, employee_name: employee.name, method, latitude, longitude });
  if (!row) throw new PunchError(409, 'You have already checked in today');
  return { success: true, data: punchData(row) };
};

exports.checkOut = async ({ zodu_id, branch_id, employee, method = 'web', latitude, longitude }) => {
  const row = await runCheckOut({ zodu_id, branch_id, employee_id: employee.employee_id, method, latitude, longitude });
  // The write found nothing to close: someone else (another tap, another device) closed it first.
  if (!row) throw new PunchError(409, 'You have already checked out today');
  return { success: true, data: punchData(row) };
};

// ── FACE CHECK-IN / CHECK-OUT ─────────────────────────────────────────────────
// employee-service says who is in the photo (it keeps the faces); the punch is the
// same check-in / check-out as the buttons above, in this service's database, so
// the dashboard, My Attendance and the team views all see it.

// Two kiosk scans this close together are the same punch, not check-in then out.
const MIN_PUNCH_GAP_S = 60;

const timeIst = (iso) => {
  const [h, m] = String(iso).slice(11, 16).split(':').map(Number);
  return `${String(h % 12 || 12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

/** The face-punch answer the app reads: who, which punch, and today's times (IST ISO). */
const facePunchResult = async (type, match) => {
  const now = await repo.findTodayPunch({ employee_id: match.employee_id });
  return {
    success: true,
    message: type === 'in' ? 'Checked in successfully' : 'Checked out successfully',
    data: {
      type,
      employee_id:     match.employee_id,
      employee_name:   match.employee_name,
      employee_code:   match.employee_code,
      attendance_date: istToday(),
      check_in_time:   now?.check_in_iso || null,
      check_out_time:  now?.check_out_iso || null,
      similarity:      match.similarity,
    },
  };
};

/**
 * Self check-in ([expect] 'in') or check-out ('out') by face: the photo must match the
 * caller's own registered face. Refused, like the buttons, when it isn't the right moment.
 */
exports.faceSelf = async ({ zodu_id, branch_id, employee, expect, file, latitude, longitude }) => {
  const match = await faceClient.identifyFace({ zodu_id, branch_id, employee_id: employee.employee_id, file });
  const punch = { zodu_id, branch_id, employee, method: 'mobile_face', latitude, longitude };
  if (expect === 'in') await exports.checkIn(punch);
  else await exports.checkOut(punch);
  return facePunchResult(expect, { ...match, employee_name: match.employee_name || employee.name });
};

/**
 * Branch kiosk: identifies whoever is in the photo among the branch's registered staff and
 * checks them in, or out if they are already in. [marker] is the manager running the kiosk.
 * [latitude] / [longitude]: where the kiosk phone is, stored with the punch. A kiosk is a device punch
 * ('device_face'), so the geofence does not judge it; the position is a record of where it was made.
 */
exports.faceKiosk = async ({ zodu_id, branch_id, marker, file, latitude, longitude }) => {
  const match = await faceClient.identifyFace({ zodu_id, branch_id, file });
  const name = match.employee_name;
  const today = await repo.findTodayPunch({ employee_id: match.employee_id });
  const checkedIn = !!(today && today.check_in_iso && today.status === 'Present');

  if (!checkedIn) {
    const row = await runCheckIn({
      zodu_id, branch_id,
      employee_id: match.employee_id,
      employee_name: name,
      marked_by: marker?.employee_id,
      marked_by_name: marker?.name,
      method: 'device_face',
      latitude, longitude,
    });
    // Lost a race with another scan / tap: it is already in.
    if (!row) throw new PunchError(409, `${name} has already checked in today.`);
    return facePunchResult('in', match);
  }
  if (today.check_out_iso) throw new PunchError(409, `${name} has already checked in and out today.`);
  if (today.seconds_since_in < MIN_PUNCH_GAP_S) {
    throw new PunchError(409, `${name} already checked in at ${timeIst(today.check_in_iso)}.`);
  }
  const row = await runCheckOut({ zodu_id, branch_id, employee_id: match.employee_id, method: 'device_face', latitude, longitude });
  if (!row) throw new PunchError(409, `${name} has already checked out today.`);
  return facePunchResult('out', match);
};

// ── ONE EMPLOYEE'S DAY  (save from the "Edit Attendance" dialog) ───────────────

const toEmployeeDay = (r) => ({
  employee_id:     r.employee_id,
  employee_code:   r.employee_code,
  employee_name:   r.employee_name,
  attendance_date: r.attendance_date,   // "16 Nov 2026"
  day:             r.day,               // "Mon"
  status:          r.status,            // null: not marked yet
  check_in_time:   r.check_in_time,      // "09:07" (24h IST, the form's value)
  check_out_time:  r.check_out_time,
  working_hours:   hoursText(r.working_minutes),   // "8h 57m"
  remarks:         r.remarks,
});

exports.saveEmployeeDay = async (input) => {
  if (input.attendance_date > istToday()) throw new AttendanceError(400, 'Attendance cannot be marked for a future date');

  const present = input.status === 'Present';
  const check_in_time  = present ? input.check_in_time  || null : null;
  const check_out_time = present ? input.check_out_time || null : null;
  if (present && !check_in_time) throw new AttendanceError(400, 'Check-in time is required for Present');
  if (check_out_time && check_out_time <= check_in_time) throw new AttendanceError(400, 'Check-out must be after check-in');

  const row = await repo.saveEmployeeDay({ ...input, check_in_time, check_out_time, remarks: input.remarks || null });
  if (!row) throw new AttendanceError(404, 'Employee not found');
  return { success: true, data: toEmployeeDay(row) };
};
