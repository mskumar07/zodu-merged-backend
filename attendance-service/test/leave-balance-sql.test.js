// The leave balance SQL against a REAL Postgres (the statements are the whole point of the feature: stored used /
// pending / carried-in kept in step with the requests, under concurrent users).
//
// Skipped unless TEST_PG_PORT is set. It needs an EMPTY scratch database that has the attendance migrations applied
// (leave_management, leave_types_settings, parameters, leave_type_rules, leave_balances; employees live in another
// service, so tbl_leave_requests.employee_id must have no foreign key). Never point it at a real database. e.g.
//   TEST_PG_PORT=55432 TEST_PG_DB=t npx jest test/leave-balance-sql.test.js
// It writes under a company id of its own and removes it again.

const RUN = Boolean(process.env.TEST_PG_PORT);
const suite = RUN ? describe : describe.skip;

if (RUN) {
  process.env.DB_USERNAME = process.env.TEST_PG_USER || 'postgres';
  process.env.DB_PASSWORD = process.env.TEST_PG_PASSWORD || '';
  process.env.DB_HOSTNAME = process.env.TEST_PG_HOST || 'localhost';
  process.env.DB_PORT = process.env.TEST_PG_PORT;
  process.env.DB_NAME = process.env.TEST_PG_DB || 't';
}

// Employees come from employee-service in production; here a fixed roster.
const MANAGER = '00000000-0000-4000-8000-0000000000aa';
const EMPLOYEES = [1, 2, 3, 4, 5].map((n) => ({
  employee_id: `00000000-0000-4000-8000-00000000000${n}`, employee_code: `E${n}`, user_id: `u${n}`, name: `Emp ${n}`,
  status: 'active', reporting_manager_id: MANAGER, reporting_manager_name: 'Boss', zodu_id: 'ZT', branch_id: 'B1',
}));
jest.mock('../src/clients/employee-directory', () => ({
  rosterJson: jest.fn(async () => JSON.stringify(global.__ROSTER__ || [])),
  prefetch: jest.fn(), roster: jest.fn(async () => global.__ROSTER__ || []),
}));

const db = require('../src/database/connection');
const balances = require('../src/repository/leave-balance-repo');
const leaveRepo = require('../src/repository/leave-repo');
const { inTransaction } = require('../src/database/transaction');
const job = require('../src/jobs/leave-balance-job');

const Z = 'ZT';
const B = 'B1';
const E = (n) => EMPLOYEES[n - 1].employee_id;
const T = { zodu_id: Z, branch_id: B };
const P25 = { start: '2025-01-01', end: '2025-12-31' };
const P26 = { start: '2026-01-01', end: '2026-12-31' };

const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const row = (employee, type, start) => one(
  `SELECT entitlement::float8 e, accrual_steps s, carried_in::float8 c, used::float8 u, pending::float8 p
     FROM tbl_leave_balances WHERE employee_id = $1 AND leave_type_id = $2 AND period_start = $3`, [E(employee), type, start]);

async function addType(code, { days = 12, freq = 'YEARLY', carry = false, option = 'COUNT', max = 0, active = true, from = '2025-01-01' } = {}) {
  return (await one(
    `INSERT INTO tbl_leave_types (zodu_id, branch_id, code, name, annual_days, carry_forward, carry_forward_option, carry_forward_max_days,
                                  accrual_frequency_id, effective_from, is_active)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7, fn_parameter_id('ACCRUAL_FREQUENCY', $8), $9, $10) RETURNING leave_type_id`,
    [Z, B, code, days, carry, option, max, freq, from, active])).leave_type_id;
}

let seq = 0;
async function addRequest(employee, type, from, to, days, status = 'Pending') {
  seq += 1;
  return (await one(
    `INSERT INTO tbl_leave_requests (zodu_id, branch_id, employee_id, leave_type_id, from_date, to_date, days, reason, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING leave_request_id`,
    [Z, B, E(employee), type, from, to, days, `r${seq}`, status])).leave_request_id;
}

const statusOf = async (id) => (await one('SELECT status FROM tbl_leave_requests WHERE leave_request_id = $1', [id])).status;
const employeeRows = (employee, period) => ({ employee_id: E(employee), ...period });

suite('leave balance SQL (real Postgres)', () => {
  beforeAll(() => { global.__ROSTER__ = EMPLOYEES; });
  afterAll(async () => { await db.end(); });
  beforeEach(async () => {
    await q('DELETE FROM tbl_leave_requests WHERE zodu_id = $1', [Z]);
    await q('DELETE FROM tbl_leave_types WHERE zodu_id = $1', [Z]);   // cascades to the balances
  });

  describe('fn_leave_accrued', () => {
    test('equal steps from the first day; a yearly leave is all there from day one', async () => {
      const r = await one(`SELECT fn_leave_accrued(12,12,'2026-01-01','2026-01-01')::float8 a, fn_leave_accrued(12,12,'2026-01-01','2026-03-15')::float8 b,
        fn_leave_accrued(12,12,'2026-01-01','2026-12-04')::float8 c, fn_leave_accrued(12,1,'2026-01-01','2026-01-01')::float8 d,
        fn_leave_accrued(12,4,'2026-01-01','2026-06-01')::float8 e, fn_leave_accrued(12,12,'2027-01-01','2026-12-04')::float8 f,
        fn_leave_accrued(18,12,'2026-06-15','2026-07-14')::float8 g, fn_leave_accrued(18,12,'2026-06-15','2026-07-15')::float8 h`);
      expect(r).toEqual({ a: 1, b: 3, c: 12, d: 12, e: 6, f: 1, g: 1.5, h: 3 });
    });
  });

  describe('ensure (rows for a period)', () => {
    test('one row per active leave type in force, with its entitlement and accrual steps', async () => {
      const cl = await addType('CL', { days: 12, freq: 'MONTHLY' });
      const pl = await addType('PL', { days: 24, freq: 'YEARLY' });
      await addType('OFF', { active: false });
      await addType('LATE', { from: '2027-01-01' });          // not in force before 2027
      expect(await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] })).toBe(2);
      expect(await row(1, cl, P26.start)).toMatchObject({ e: 12, s: 12, c: 0, u: 0, p: 0 });
      expect(await row(1, pl, P26.start)).toMatchObject({ e: 24, s: 1 });
    });

    test('is idempotent', async () => {
      await addType('CL');
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      expect(await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] })).toBe(0);
    });

    test('many employees in one statement', async () => {
      await addType('CL');
      expect(await balances.ensure(null, { ...T, rows: [1, 2, 3, 4, 5].map((n) => employeeRows(n, P26)) })).toBe(5);
    });

    test('starts from the requests that already exist: Approved is used, Pending is pending, other periods are not counted', async () => {
      const cl = await addType('CL');
      await addRequest(1, cl, '2026-03-02', '2026-03-03', 2, 'Approved');
      await addRequest(1, cl, '2026-05-04', '2026-05-04', 1, 'Pending');
      await addRequest(1, cl, '2026-06-01', '2026-06-01', 1, 'Rejected');
      await addRequest(1, cl, '2025-03-03', '2025-03-03', 1, 'Approved');
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      expect(await row(1, cl, P26.start)).toMatchObject({ u: 2, p: 1 });
    });

    test('carry forward COUNT: the unused days up to the maximum (12 + 5 = 17)', async () => {
      const cl = await addType('CL', { days: 12, carry: true, option: 'COUNT', max: 10 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P25)] });
      await addRequest(1, cl, '2025-03-03', '2025-03-09', 7, 'Approved');            // 12 - 7 = 5 unused
      await q('UPDATE tbl_leave_balances SET used = 7 WHERE employee_id = $1', [E(1)]);
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      expect(await row(1, cl, P26.start)).toMatchObject({ e: 12, c: 5 });
      const [b] = await balances.findForEmployee({ ...T, employee_id: E(1), ...P26, on: '2026-12-04' });
      expect(b).toMatchObject({ annual: 12, carried_in: 5, accrued: 12 });               // 17 in all
    });

    test('carry forward COUNT is capped at the maximum', async () => {
      const cl = await addType('CL', { days: 12, carry: true, option: 'COUNT', max: 3 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P25)] });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      expect(await row(1, cl, P26.start)).toMatchObject({ c: 3 });
    });

    test('carry forward FULL: the whole unused balance, carried days included', async () => {
      const cl = await addType('CL', { days: 12, carry: true, option: 'FULL' });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P25)] });
      await q('UPDATE tbl_leave_balances SET carried_in = 4, used = 6 WHERE employee_id = $1', [E(1)]);   // 12 + 4 - 6 = 10
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      expect(await row(1, cl, P26.start)).toMatchObject({ c: 10 });
    });

    test('nothing is carried when the leave type does not allow it, or when there is no previous period', async () => {
      const cl = await addType('CL', { carry: false });
      const pl = await addType('PL', { carry: true, option: 'FULL' });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P25)] });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26), employeeRows(2, P26)] });
      expect(await row(1, cl, P26.start)).toMatchObject({ c: 0 });
      expect(await row(1, pl, P26.start)).toMatchObject({ c: 12 });
      expect(await row(2, pl, P26.start)).toMatchObject({ c: 0 });       // employee 2 has no 2025 row: history unknown
    });

    test('a financial-year / anniversary period follows the one before it (end = start - 1)', async () => {
      const cl = await addType('CL', { carry: true, option: 'FULL' });
      await balances.ensure(null, { ...T, rows: [{ employee_id: E(1), start: '2025-06-15', end: '2026-06-14' }] });
      await balances.ensure(null, { ...T, rows: [{ employee_id: E(1), start: '2026-06-15', end: '2027-06-14' }] });
      expect(await row(1, cl, '2026-06-15')).toMatchObject({ c: 12 });
    });
  });

  describe('reading a balance', () => {
    test('rows are made when missing, then the accrued days are worked out for the date asked', async () => {
      await addType('CL', { days: 12, freq: 'MONTHLY' });
      const early = await balances.findForEmployee({ ...T, employee_id: E(1), ...P26, on: '2026-03-15' });
      expect(early).toHaveLength(1);
      expect(early[0]).toMatchObject({ code: 'CL', has_row: true, annual: 12, accrued: 3 });
      const late = await balances.findForEmployee({ ...T, employee_id: E(1), ...P26, on: '2026-12-04' });
      expect(late[0].accrued).toBe(12);
    });

    test('a leave type that starts later is not listed', async () => {
      await addType('CL');
      await addType('NEW', { from: '2026-07-01' });
      const rows = await balances.findForEmployee({ ...T, employee_id: E(1), ...P25, on: '2025-06-01' });
      expect(rows.map((r) => r.code)).toEqual(['CL']);
    });
  });

  describe('reserve (applying)', () => {
    test('holds the days while enough are left, and refuses when not', async () => {
      const cl = await addType('CL', { days: 3 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      const key = { employee_id: E(1), leave_type_id: cl, period_start: P26.start, on: '2026-12-04' };
      expect(await balances.reserve(null, { ...key, days: 2 })).toBe(true);
      expect(await balances.reserve(null, { ...key, days: 2 })).toBe(false);     // 1 left
      expect(await balances.available(null, key)).toEqual({ name: 'CL', left: 1 });
      expect(await balances.reserve(null, { ...key, days: 1 })).toBe(true);
      expect(await row(1, cl, P26.start)).toMatchObject({ p: 3 });
    });

    test('only what has been earned so far can be taken (monthly accrual)', async () => {
      const cl = await addType('CL', { days: 12, freq: 'MONTHLY' });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      const key = { employee_id: E(1), leave_type_id: cl, period_start: P26.start };
      expect(await balances.reserve(null, { ...key, days: 4, on: '2026-03-15' })).toBe(false);   // 3 earned by mid-March
      expect(await balances.reserve(null, { ...key, days: 3, on: '2026-03-15' })).toBe(true);
    });

    test('carried-forward days can be taken too', async () => {
      const cl = await addType('CL', { days: 2 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      await q('UPDATE tbl_leave_balances SET carried_in = 3 WHERE employee_id = $1', [E(1)]);
      expect(await balances.reserve(null, { employee_id: E(1), leave_type_id: cl, period_start: P26.start, days: 5, on: '2026-12-04' })).toBe(true);
    });

    test('allowNegative lets the balance go below zero', async () => {
      const cl = await addType('CL', { days: 1 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      const key = { employee_id: E(1), leave_type_id: cl, period_start: P26.start, on: '2026-12-04' };
      expect(await balances.reserve(null, { ...key, days: 3 })).toBe(false);
      expect(await balances.reserve(null, { ...key, days: 3, allowNegative: true })).toBe(true);
    });

    test('CONCURRENT applications can not overdraw: 3 days left, 10 people at once for 1 day, exactly 3 win', async () => {
      const cl = await addType('CL', { days: 3 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      const key = { employee_id: E(1), leave_type_id: cl, period_start: P26.start, days: 1, on: '2026-12-04' };
      const results = await Promise.all(Array.from({ length: 10 }, () => inTransaction((c) => balances.reserve(c, key))));
      expect(results.filter(Boolean)).toHaveLength(3);
      expect(await row(1, cl, P26.start)).toMatchObject({ p: 3 });
    });

    test('concurrent ensure + reserve of a brand-new employee: one row, the days held once', async () => {
      const cl = await addType('CL', { days: 5 });
      const key = { employee_id: E(2), leave_type_id: cl, period_start: P26.start, days: 1, on: '2026-12-04' };
      const apply = () => inTransaction(async (c) => {
        await balances.ensure(c, { ...T, rows: [employeeRows(2, P26)] });
        return balances.reserve(c, key);
      });
      const results = await Promise.all([apply(), apply(), apply(), apply()]);
      expect(results.every(Boolean)).toBe(true);
      expect((await q('SELECT 1 FROM tbl_leave_balances WHERE employee_id = $1', [E(2)]))).toHaveLength(1);
      expect(await row(2, cl, P26.start)).toMatchObject({ p: 4 });
    });
  });

  describe('request writes keep the balance in step (one statement each)', () => {
    async function pendingRequest(employee, cl, from, to, days) {
      return inTransaction(async (c) => {
        await balances.ensure(c, { ...T, rows: [employeeRows(employee, P26)] });
        const saved = await leaveRepo.insertRequest({ ...T, employee_id: E(employee), leave_type_id: cl, from_date: from, to_date: to, reason: 'x', client: c });
        await balances.reserve(c, { employee_id: E(employee), leave_type_id: cl, period_start: P26.start, days: saved.days, on: '2026-12-04' });
        return saved;
      });
    }

    test('insertRequest works out the days itself, and the hold uses them', async () => {
      const cl = await addType('CL', { days: 10 });
      const saved = await pendingRequest(1, cl, '2026-12-10', '2026-12-12', 3);
      expect(saved.days).toBe(3);
      expect(await row(1, cl, P26.start)).toMatchObject({ p: 3, u: 0 });
    });

    test('cancel releases the pending days', async () => {
      const cl = await addType('CL', { days: 10 });
      const saved = await pendingRequest(1, cl, '2026-12-10', '2026-12-11', 2);
      expect(await leaveRepo.cancelOwnPending({ leave_request_id: saved.leave_request_id, employee_id: E(1) })).toBeTruthy();
      expect(await row(1, cl, P26.start)).toMatchObject({ p: 0, u: 0 });
      expect(await statusOf(saved.leave_request_id)).toBe('Cancelled');
      // cancelling twice changes nothing
      expect(await leaveRepo.cancelOwnPending({ leave_request_id: saved.leave_request_id, employee_id: E(1) })).toBeNull();
      expect(await row(1, cl, P26.start)).toMatchObject({ p: 0 });
    });

    const decide = (ids, decision) => inTransaction((c) => leaveRepo.decide(c, {
      ids, ...T, decision, note: null, decided_by: MANAGER, decided_by_name: 'Boss', caller_id: MANAGER, is_owner: false,
    }));

    test('approve moves pending to used; reject releases it', async () => {
      const cl = await addType('CL', { days: 10 });
      const a = await pendingRequest(1, cl, '2026-12-10', '2026-12-11', 2);
      const b = await pendingRequest(1, cl, '2026-12-14', '2026-12-14', 1);
      expect(await decide([a.leave_request_id], 'Approved')).toEqual([a.leave_request_id]);
      expect(await row(1, cl, P26.start)).toMatchObject({ u: 2, p: 1 });
      expect(await decide([b.leave_request_id], 'Rejected')).toEqual([b.leave_request_id]);
      expect(await row(1, cl, P26.start)).toMatchObject({ u: 2, p: 0 });
    });

    test('a bulk decision of several requests of one employee updates the balance by their SUM', async () => {
      const cl = await addType('CL', { days: 10 });
      const a = await pendingRequest(1, cl, '2026-12-10', '2026-12-11', 2);
      const b = await pendingRequest(1, cl, '2026-12-14', '2026-12-15', 2);
      const c = await pendingRequest(2, cl, '2026-12-14', '2026-12-14', 1);
      await decide([a.leave_request_id, b.leave_request_id, c.leave_request_id], 'Approved');
      expect(await row(1, cl, P26.start)).toMatchObject({ u: 4, p: 0 });
      expect(await row(2, cl, P26.start)).toMatchObject({ u: 1, p: 0 });
    });

    test('a request that is not Pending, or not for this manager, changes nothing', async () => {
      const cl = await addType('CL', { days: 10 });
      const a = await pendingRequest(1, cl, '2026-12-10', '2026-12-10', 1);
      await decide([a.leave_request_id], 'Approved');
      expect(await decide([a.leave_request_id], 'Approved')).toEqual([]);          // already decided
      expect(await row(1, cl, P26.start)).toMatchObject({ u: 1, p: 0 });
    });

    test('a request made before balances existed (no row) is decided without error', async () => {
      const cl = await addType('CL', { days: 10 });
      const id = await addRequest(3, cl, '2026-12-10', '2026-12-10', 1, 'Pending');
      expect(await decide([id], 'Approved')).toEqual([id]);
      await balances.ensure(null, { ...T, rows: [employeeRows(3, P26)] });          // made later: counts it as used
      expect(await row(3, cl, P26.start)).toMatchObject({ u: 1, p: 0 });
    });
  });

  describe('reconcile (the daily repair)', () => {
    test('drift in used / pending is repaired from the requests', async () => {
      const cl = await addType('CL', { days: 10 });
      await addRequest(1, cl, '2026-12-10', '2026-12-11', 2, 'Approved');
      await addRequest(1, cl, '2026-12-14', '2026-12-14', 1, 'Pending');
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      await q('UPDATE tbl_leave_balances SET used = 9, pending = 9 WHERE employee_id = $1', [E(1)]);
      expect((await balances.reconcile({ ...T, from: '2026-12-04' })).used).toBe(1);
      expect(await row(1, cl, P26.start)).toMatchObject({ u: 2, p: 1 });
      expect((await balances.reconcile({ ...T, from: '2026-12-04' })).used).toBe(0);   // nothing left to fix
    });

    test('a row that changed after it was read is skipped, not overwritten (optimistic check)', async () => {
      const cl = await addType('CL', { days: 10 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      await q('UPDATE tbl_leave_balances SET pending = 5 WHERE employee_id = $1', [E(1)]);    // drift
      // A writer holds the row open across the reconcile: the reconcile reads the old updated_at, the writer commits
      // a newer one, so the reconcile must leave the row alone.
      const writer = await db.connect();
      await writer.query('BEGIN');
      await writer.query('UPDATE tbl_leave_balances SET pending = pending + 1, updated_at = NOW() + interval \'1 second\' WHERE employee_id = $1', [E(1)]);
      const reconciling = balances.reconcile({ ...T, from: '2026-12-04' });
      await new Promise((r) => setTimeout(r, 300));
      await writer.query('COMMIT');
      writer.release();
      await reconciling;
      expect(await row(1, cl, P26.start)).toMatchObject({ p: 6 });                              // the writer's value stands
    });

    test('entitlement and accrual follow an edited leave type', async () => {
      const cl = await addType('CL', { days: 12, freq: 'YEARLY' });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      await q(`UPDATE tbl_leave_types SET annual_days = 15, accrual_frequency_id = fn_parameter_id('ACCRUAL_FREQUENCY', 'MONTHLY') WHERE leave_type_id = $1`, [cl]);
      expect(await balances.syncLeaveType({ ...T, leave_type_id: cl, from: '2026-12-04' })).toBe(1);
      expect(await row(1, cl, P26.start)).toMatchObject({ e: 15, s: 12 });
      await q('UPDATE tbl_leave_types SET annual_days = 20 WHERE leave_type_id = $1', [cl]);
      expect((await balances.reconcile({ ...T, from: '2026-12-04' })).types).toBe(1);
      expect(await row(1, cl, P26.start)).toMatchObject({ e: 20 });
    });

    test('carried-forward days follow the previous period when its pending requests are decided', async () => {
      const cl = await addType('CL', { days: 12, carry: true, option: 'FULL' });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P25)] });
      await q('UPDATE tbl_leave_balances SET pending = 4 WHERE employee_id = $1', [E(1)]);            // 4 days still pending in 2025
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      expect(await row(1, cl, P26.start)).toMatchObject({ c: 8 });
      await q('UPDATE tbl_leave_balances SET pending = 0 WHERE employee_id = $1 AND period_start = $2', [E(1), P25.start]);   // rejected
      await balances.reconcile({ ...T, from: '2026-01-01' });
      expect(await row(1, cl, P26.start)).toMatchObject({ c: 12 });
    });

    test('a branch\'s periods that already ended are left as history', async () => {
      const cl = await addType('CL', { days: 10 });
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P25)] });
      await q('UPDATE tbl_leave_balances SET used = 7 WHERE employee_id = $1', [E(1)]);
      await balances.reconcile({ ...T, from: '2026-12-04' });
      expect(await row(1, cl, P25.start)).toMatchObject({ u: 7 });
    });
  });

  describe('housekeeping', () => {
    test('discardOpen removes open and future rows, keeps past ones', async () => {
      const cl = await addType('CL');
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P25), employeeRows(1, P26)] });
      expect(await balances.discardOpen({ ...T, from: '2026-12-04' })).toBe(1);
      expect(await row(1, cl, P25.start)).toBeTruthy();
      expect(await row(1, cl, P26.start)).toBeUndefined();
    });

    test('deleting the leave types (the branch purge) removes the balances', async () => {
      await addType('CL');
      await balances.ensure(null, { ...T, rows: [employeeRows(1, P26)] });
      await q('DELETE FROM tbl_leave_types WHERE zodu_id = $1', [Z]);
      expect(await q('SELECT 1 FROM tbl_leave_balances WHERE zodu_id = $1', [Z])).toHaveLength(0);
    });

    test('branches lists the branches that have active leave types', async () => {
      await addType('CL');
      expect(await balances.branches()).toEqual(expect.arrayContaining([{ zodu_id: Z, branch_id: B }]));
    });
  });

  describe('the daily job', () => {
    test("makes every active employee's rows for their current period, then repairs; a second run changes nothing", async () => {
      const cl = await addType('CL', { days: 12, freq: 'MONTHLY' });
      global.__ROSTER__ = [...EMPLOYEES, { ...EMPLOYEES[0], employee_id: '00000000-0000-4000-8000-0000000000ff', status: 'inactive' }];
      const first = await job.runBranch(T, '2026-12-04');
      expect(first).toMatchObject({ employees: 5, created: 5 });
      expect(await row(1, cl, '2026-01-01')).toMatchObject({ e: 12, s: 12 });
      expect(await row(5, cl, '2026-01-01')).toBeTruthy();
      const second = await job.runBranch(T, '2026-12-04');
      expect(second).toMatchObject({ created: 0, types: 0, used: 0, carry: 0 });
      global.__ROSTER__ = EMPLOYEES;
    });

    test('rollover on 1 Jan: the new period starts with the carried-forward days', async () => {
      const cl = await addType('CL', { days: 12, carry: true, option: 'COUNT', max: 10 });
      await job.runBranch(T, '2026-12-31');
      await q('UPDATE tbl_leave_balances SET used = 7 WHERE leave_type_id = $1', [cl]);          // 5 left of 12
      await job.runBranch(T, '2027-01-01');
      expect(await row(1, cl, '2027-01-01')).toMatchObject({ e: 12, c: 5 });
    });

    test("an employee's own joining-anniversary period (the roster carries the joining date)", async () => {
      global.__ROSTER__ = [{ ...EMPLOYEES[0], date_of_joining: '2024-06-15' }];
      await db.query('DELETE FROM tbl_attendance_settings WHERE zodu_id = $1', [Z]);
      await db.query(`INSERT INTO tbl_attendance_settings (zodu_id, branch_id, section, settings) VALUES ($1, $2, 'leave_general', '{"balanceCalculation":"JOINING_ANNIVERSARY"}')`, [Z, B]);
      const settingsService = require('../src/services/attendance-settings-service');
      settingsService.clearCache();
      const cl = await addType('CL');
      await job.runBranch(T, '2027-02-10');
      expect(await row(1, cl, '2026-06-15')).toBeTruthy();
      await db.query('DELETE FROM tbl_attendance_settings WHERE zodu_id = $1', [Z]);
      settingsService.clearCache();
      global.__ROSTER__ = EMPLOYEES;
    });

    test('only one server runs it at a time (advisory lock)', async () => {
      const other = await db.connect();
      try {
        await other.query(`SELECT pg_advisory_lock(hashtextextended('attendance:leave-balance-job', 0))`);
        expect(await job.runOnce({ today: '2026-12-04' })).toEqual({ skipped: true });
      } finally {
        await other.query(`SELECT pg_advisory_unlock(hashtextextended('attendance:leave-balance-job', 0))`);
        other.release();
      }
    });

    test('runOnce goes through the branches and releases the lock', async () => {
      await addType('CL');
      const done = await job.runOnce({ today: '2026-12-04' });
      expect(done).toMatchObject({ failed: 0 });
      expect(done.created).toBeGreaterThanOrEqual(5);
      expect(await job.runOnce({ today: '2026-12-04' })).toMatchObject({ created: 0 });      // not skipped: the lock was released
    });
  });

  describe('the days a leave counts (Exclude holidays / Exclude weekly off)', () => {
    // 2026-12-07 is a Monday: Mon 7 .. Sun 13. A holiday on Wednesday 9 Dec.
    beforeEach(() => db.query(`INSERT INTO tbl_holidays (zodu_id, branch_id, holiday_date, name, holiday_type) VALUES ($1, $2, '2026-12-09', 'Test day', 'Company Holiday')`, [Z, B]));
    afterEach(() => db.query('DELETE FROM tbl_holidays WHERE zodu_id = $1', [Z]));
    const days = async (extra) => (await leaveRepo.previewDays({ ...T, employee_id: E(1), from_date: '2026-12-07', to_date: '2026-12-13', ...extra })).days;

    test('no rule: every day of the range', async () => expect(await days({})).toBe(7));
    test('holidays left out', async () => expect(await days({ excludeHolidays: true })).toBe(6));
    test('weekly off (Sat, Sun) left out', async () => expect(await days({ offDays: [6, 7] })).toBe(5));
    test('both', async () => expect(await days({ excludeHolidays: true, offDays: [6, 7] })).toBe(4));
    test('a holiday on a weekly off is taken out once', async () => {
      await db.query(`INSERT INTO tbl_holidays (zodu_id, branch_id, holiday_date, name, holiday_type) VALUES ($1, $2, '2026-12-12', 'Sat', 'Company Holiday')`, [Z, B]);
      expect(await days({ excludeHolidays: true, offDays: [6, 7] })).toBe(4);
    });
    test('another branch\'s holiday does not count', async () => {
      await db.query(`UPDATE tbl_holidays SET branch_id = 'OTHER' WHERE zodu_id = $1`, [Z]);
      expect(await days({ excludeHolidays: true })).toBe(7);
      await db.query(`UPDATE tbl_holidays SET branch_id = $2 WHERE zodu_id = $1`, [Z, B]);
    });

    test('the saved request holds the same count, and approving marks only those days On Leave', async () => {
      // The attendance table belongs to another migration; a scratch database may not have it, so make the part this needs.
      await db.query('CREATE TABLE IF NOT EXISTS tbl_attendance (employee_id UUID NOT NULL, attendance_date DATE NOT NULL, leave_request_id UUID, PRIMARY KEY (employee_id, attendance_date))');
      await db.query(`ALTER TABLE tbl_attendance
        ADD COLUMN IF NOT EXISTS zodu_id VARCHAR(50), ADD COLUMN IF NOT EXISTS branch_id VARCHAR(50), ADD COLUMN IF NOT EXISTS status VARCHAR(30),
        ADD COLUMN IF NOT EXISTS remarks TEXT, ADD COLUMN IF NOT EXISTS check_in_time TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS check_out_time TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS marked_by TEXT, ADD COLUMN IF NOT EXISTS marked_by_name TEXT, ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
      const cl = await addType('CL');
      const saved = await leaveRepo.insertRequest({ ...T, employee_id: E(1), leave_type_id: cl, from_date: '2026-12-07', to_date: '2026-12-13', reason: 'x', excludeHolidays: true, offDays: [6, 7] });
      expect(saved.days).toBe(4);
      await leaveRepo.writeLeaveAttendance(db, { ids: [saved.leave_request_id], decided_by: 'm', decided_by_name: 'M', excludeHolidays: true, offDays: [6, 7] });
      const marked = await q(`SELECT TO_CHAR(attendance_date, 'YYYY-MM-DD') d FROM tbl_attendance WHERE leave_request_id = $1 ORDER BY 1`, [saved.leave_request_id]);
      expect(marked.map((r) => r.d)).toEqual(['2026-12-07', '2026-12-08', '2026-12-10', '2026-12-11']);
    });

    test('a range that is all week off has no leave day (refused)', async () => {
      const cl = await addType('CL');
      await expect(leaveRepo.insertRequest({ ...T, employee_id: E(1), leave_type_id: cl, from_date: '2026-12-12', to_date: '2026-12-13', reason: 'x', offDays: [6, 7] }))
        .rejects.toMatchObject({ code: '23514' });
    });
  });
});
