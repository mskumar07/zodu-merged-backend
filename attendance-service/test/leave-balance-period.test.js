// Leave balance period (Leave Settings > General > Leave Balance Calculation) and the apply transaction in the leave
// service, with the repositories, settings and the clock replaced.
jest.mock('../src/database/connection', () => ({}));
jest.mock('../src/database/transaction', () => ({ inTransaction: jest.fn(async (work) => work({ tx: true })) }));
jest.mock('../src/clients/employee-directory', () => ({ prefetch: jest.fn() }));
jest.mock('../src/utils/file-client', () => ({}));
jest.mock('../src/utils/ist', () => ({ istToday: jest.fn(() => '2026-12-04'), istClock: jest.fn() }));
jest.mock('../src/repository/leave-repo', () => ({
  findHolidays: jest.fn(async () => []), listMyLeaves: jest.fn(async () => []), listTeamLeaves: jest.fn(async () => []),
  previewDays: jest.fn(async () => ({ days: 1, holidays: [], overlaps: false })),
  insertRequest: jest.fn(async () => ({ leave_request_id: 'L1', days: 2, leave_type_id: 'LT', employee_id: 'E1' })),
}));
jest.mock('../src/repository/leave-balance-repo', () => ({
  findForEmployee: jest.fn(async () => []), exists: jest.fn(async () => true), ensure: jest.fn(async () => 1),
  reserve: jest.fn(async () => true), available: jest.fn(async () => ({ name: 'Casual Leave', left: 1 })),
}));
jest.mock('../src/services/attendance-settings-service', () => ({ cached: jest.fn() }));

const { inTransaction } = require('../src/database/transaction');
const repo = require('../src/repository/leave-repo');
const balanceRepo = require('../src/repository/leave-balance-repo');
const settings = require('../src/services/attendance-settings-service');
const { istToday } = require('../src/utils/ist');
const service = require('../src/services/leave-service');
const balanceService = require('../src/services/leave-balance-service');

const T = { zodu_id: 'Z001', branch_id: 'B1' };
const EMP = { employee_id: 'E1', status: 'active', date_of_joining: '2024-06-15' };
const mode = (balanceCalculation, extra = {}) => settings.cached.mockResolvedValue({ settings: { balanceCalculation, allowNegativeBalance: false, ...extra }, version: 1 });

beforeEach(() => {
  jest.clearAllMocks();
  istToday.mockReturnValue('2026-12-04');
  mode('CALENDAR_YEAR');
  balanceRepo.exists.mockResolvedValue(true);
  balanceRepo.reserve.mockResolvedValue(true);
});

describe('which period the balance is read for', () => {
  const asked = () => balanceRepo.findForEmployee.mock.calls.at(-1)[0];

  test('calendar year: the year asked for, else this one', async () => {
    const res = await service.getBalances({ ...T, employee: EMP, year: 2025 });
    expect(asked()).toMatchObject({ start: '2025-01-01', end: '2025-12-31', on: '2026-12-04' });
    expect(res.data).toMatchObject({ year: 2025, period: { label: '2025' } });
    await service.getBalances({ ...T, employee: EMP });
    expect(asked()).toMatchObject({ start: '2026-01-01', end: '2026-12-31' });
  });

  test('financial year: Apr to Mar, and Feb 2027 is still FY 2026-27', async () => {
    mode('FINANCIAL_YEAR');
    istToday.mockReturnValue('2027-02-10');
    const res = await service.getBalances({ ...T, employee: EMP });
    expect(asked()).toMatchObject({ start: '2026-04-01', end: '2027-03-31' });
    expect(res.data).toMatchObject({ year: 2026, period: { label: 'FY 2026-27', start: '2026-04-01', end: '2027-03-31' } });
  });

  test('joining anniversary: the employee\'s own period', async () => {
    mode('JOINING_ANNIVERSARY');
    istToday.mockReturnValue('2027-02-10');
    const res = await service.getBalances({ ...T, employee: EMP });
    expect(asked()).toMatchObject({ start: '2026-06-15', end: '2027-06-14' });
    expect(res.data.year).toBe(2026);
  });

  test('anniversary without a joining date falls back to the calendar year', async () => {
    mode('JOINING_ANNIVERSARY');
    await service.getBalances({ ...T, employee: { ...EMP, date_of_joining: undefined } });
    expect(asked()).toMatchObject({ start: '2026-01-01', end: '2026-12-31' });
  });

  test('the summary and My Leaves use the same period', async () => {
    mode('FINANCIAL_YEAR');
    await service.getSummary({ ...T, employee: EMP, year: 2026 });
    expect(asked()).toMatchObject({ start: '2026-04-01', end: '2027-03-31' });
    expect(repo.listMyLeaves).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-04-01', to: '2027-04-01' }));
    await service.listMyLeaves({ ...T, employee: EMP, year: 2026, limit: 20 });
    expect(repo.listMyLeaves).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-04-01', to: '2027-04-01' }));
  });

  test('upcoming holidays: from today to the end of the period', async () => {
    mode('FINANCIAL_YEAR');
    await service.getSummary({ ...T, employee: EMP });
    expect(repo.findHolidays).toHaveBeenCalledWith(expect.objectContaining({ from: '2026-12-04', to: '2027-04-01' }));
  });

  test('the team list is one window for everybody: the financial year, otherwise the calendar year', async () => {
    mode('FINANCIAL_YEAR');
    await service.listTeamLeaves({ ...T, employee: EMP, isOwner: false, year: 2026, limit: 20 });
    expect(repo.listTeamLeaves).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-04-01', to: '2027-04-01' }));
    mode('JOINING_ANNIVERSARY');
    await service.listTeamLeaves({ ...T, employee: EMP, isOwner: false, year: 2026, limit: 20 });
    expect(repo.listTeamLeaves).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-01-01', to: '2027-01-01' }));
  });
});

describe('what a balance shows', () => {
  test('12 yearly days + 5 carried forward, 3 earned so far, 1 used, 1 pending', () => {
    expect(balanceService.toBalance({ leave_type_id: 'LT', code: 'CL', name: 'Casual', annual: 12, carried_in: 5, accrued: 3, availed: 1, pending: 1 }))
      .toEqual({ leave_type_id: 'LT', code: 'CL', name: 'Casual', entitlement: 17, accrued: 3, carried_in: 5, availed: 1, pending: 1, balance: 6 });
  });
  test('the balance is never below 0, and tidy to one decimal', () => {
    expect(balanceService.toBalance({ annual: 12, carried_in: 0, accrued: 0.8, availed: 2, pending: 0 }).balance).toBe(0);
    expect(balanceService.toBalance({ annual: 10, carried_in: 0, accrued: 0.8 + 0.1 + 0.1, availed: 0, pending: 0 }).balance).toBe(1);
  });
});

describe('a leave can not run across two balance periods', () => {
  const apply = (from_date, to_date) => service.applyLeave({ ...T, employee: EMP, leave_type_id: 'LT', from_date, to_date, reason: 'x' });

  test('calendar year: 30 Dec to 2 Jan is refused, 30 Dec to 31 Dec is fine', async () => {
    await expect(apply('2026-12-30', '2027-01-02')).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/two leave years/) });
    expect(repo.insertRequest).not.toHaveBeenCalled();
    await expect(apply('2026-12-30', '2026-12-31')).resolves.toBeDefined();
  });

  test('financial year: 30 Dec to 2 Jan is fine, 30 Mar to 2 Apr is refused', async () => {
    mode('FINANCIAL_YEAR');
    await expect(apply('2026-12-30', '2027-01-02')).resolves.toBeDefined();
    await expect(apply('2027-03-30', '2027-04-02')).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/FY 2026-27/) });
  });

  test('anniversary: the boundary is the employee\'s own (14 Jun / 15 Jun)', async () => {
    mode('JOINING_ANNIVERSARY');
    await expect(apply('2027-06-10', '2027-06-14')).resolves.toBeDefined();
    await expect(apply('2027-06-14', '2027-06-15')).rejects.toMatchObject({ status: 400 });
  });

  test('the date rules still hold', async () => {
    await expect(apply('2026-12-10', '2026-12-09')).rejects.toMatchObject({ message: expect.stringMatching(/before the start/) });
    await expect(apply('2026-12-03', '2026-12-03')).rejects.toMatchObject({ message: expect.stringMatching(/past date/) });
  });
});

describe('applying holds the days against the balance, in one transaction', () => {
  const apply = () => service.applyLeave({ ...T, employee: EMP, leave_type_id: 'LT', from_date: '2026-12-10', to_date: '2026-12-11', reason: 'x' });

  test('the request and the hold run on the same transaction connection', async () => {
    await apply();
    expect(inTransaction).toHaveBeenCalledTimes(1);
    expect(repo.insertRequest).toHaveBeenCalledWith(expect.objectContaining({ client: { tx: true } }));
    expect(balanceRepo.reserve).toHaveBeenCalledWith({ tx: true }, expect.objectContaining({
      employee_id: 'E1', leave_type_id: 'LT', period_start: '2026-01-01', days: 2, on: '2026-12-04', allowNegative: false,
    }));
  });

  test('a missing balance row is made before the request is saved (so it is not counted twice)', async () => {
    balanceRepo.exists.mockResolvedValueOnce(false);
    const order = [];
    balanceRepo.ensure.mockImplementationOnce(async () => { order.push('ensure'); return 1; });
    repo.insertRequest.mockImplementationOnce(async () => { order.push('insert'); return { leave_request_id: 'L1', days: 2, leave_type_id: 'LT', employee_id: 'E1' }; });
    await apply();
    expect(order).toEqual(['ensure', 'insert']);
    expect(balanceRepo.ensure).toHaveBeenCalledWith({ tx: true }, expect.objectContaining({ rows: [{ employee_id: 'E1', start: '2026-01-01', end: '2026-12-31' }] }));
  });

  test('not enough days left: refused with the numbers, and the transaction rolls back', async () => {
    balanceRepo.reserve.mockResolvedValueOnce(false);
    await expect(apply()).rejects.toMatchObject({ status: 400, message: 'Only 1 day(s) of Casual Leave left. This leave needs 2.' });
  });

  test('"Allow negative leave balance" is passed on to the hold', async () => {
    mode('CALENDAR_YEAR', { allowNegativeBalance: true });
    await apply();
    expect(balanceRepo.reserve).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allowNegative: true }));
  });

  test('an unknown leave type: 404, and no days are held', async () => {
    repo.insertRequest.mockResolvedValueOnce(null);
    await expect(apply()).rejects.toMatchObject({ status: 404 });
    expect(balanceRepo.reserve).not.toHaveBeenCalled();
  });

  test('what the transaction needed is not sent to the screen', async () => {
    const res = await apply();
    expect(res.data).toEqual({ leave_request_id: 'L1', days: 2 });
  });
});
