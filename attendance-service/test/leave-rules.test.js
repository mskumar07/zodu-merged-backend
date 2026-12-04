// Leave Settings > General rules checked when leave is applied, previewed, cancelled and decided.
jest.mock('../src/database/connection', () => ({ connect: jest.fn() }));
jest.mock('../src/database/transaction', () => ({ inTransaction: jest.fn(async (work) => work({ tx: true })) }));
jest.mock('../src/clients/employee-directory', () => ({ prefetch: jest.fn() }));
jest.mock('../src/utils/file-client', () => ({ requestCtx: jest.fn(), upload: jest.fn(), remove: jest.fn(), quietly: jest.fn() }));
jest.mock('../src/utils/ist', () => ({ istToday: jest.fn(() => '2026-12-04'), istClock: jest.fn() }));
jest.mock('../src/repository/leave-repo', () => ({
  previewDays: jest.fn(async () => ({ days: 1, holidays: [], overlaps: false })),
  insertRequest: jest.fn(async () => ({ leave_request_id: 'L1', days: 1, leave_type_id: 'LT', employee_id: 'E1' })),
  cancelOwnPending: jest.fn(async () => true), findOwnerAndStatus: jest.fn(),
}));
jest.mock('../src/repository/leave-balance-repo', () => ({ exists: jest.fn(async () => true), ensure: jest.fn(), reserve: jest.fn(async () => true), available: jest.fn() }));
jest.mock('../src/services/attendance-settings-service', () => ({ cached: jest.fn() }));

const repo = require('../src/repository/leave-repo');
const settings = require('../src/services/attendance-settings-service');
const files = require('../src/utils/file-client');
const service = require('../src/services/leave-service');

const T = { zodu_id: 'Z', branch_id: 'B' };
const EMP = { employee_id: 'E1', status: 'active' };
const DAYS = (offOn) => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((k, i) => [k, { on: offOn[i] }]));
const WORK_MON_FRI = DAYS([true, true, true, true, true, false, false]);

const configure = (leave = {}, days = WORK_MON_FRI) => settings.cached.mockImplementation(async (_t, section) => (
  section === 'hours'
    ? { settings: { days }, version: 1 }
    : { settings: { balanceCalculation: 'CALENDAR_YEAR', allowApply: true, allowCancel: true, requireReason: false, allowAttachment: false,
        excludeHolidays: true, excludeWeeklyOff: true, allowNegativeBalance: false, minAdvanceNotice: 1, ...leave }, version: 1 }));

const apply = (extra = {}) => service.applyLeave({ ...T, employee: EMP, leave_type_id: 'LT', from_date: '2026-12-05', to_date: '2026-12-05', reason: 'x', ...extra });

beforeEach(() => { jest.clearAllMocks(); configure(); });

describe('Allow leave application', () => {
  test('off: applying and previewing are refused (403)', async () => {
    configure({ allowApply: false });
    await expect(apply()).rejects.toMatchObject({ status: 403 });
    await expect(service.previewLeave({ ...T, employee: EMP, from_date: '2026-12-05', to_date: '2026-12-05' })).rejects.toMatchObject({ status: 403 });
    expect(repo.insertRequest).not.toHaveBeenCalled();
  });
});

describe('Require reason', () => {
  test('on: an empty reason is refused', async () => {
    configure({ requireReason: true });
    await expect(apply({ reason: '   ' })).rejects.toMatchObject({ status: 400, message: 'A reason is required for leave' });
    await expect(apply({ reason: undefined })).rejects.toMatchObject({ status: 400 });
    await expect(apply({ reason: 'fever' })).resolves.toBeDefined();
  });
  test('off: no reason is fine and is saved as an empty text', async () => {
    await apply({ reason: undefined });
    expect(repo.insertRequest).toHaveBeenCalledWith(expect.objectContaining({ reason: '' }));
  });
});

describe('Allow attachment', () => {
  test('off: a file is refused before anything is uploaded', async () => {
    await expect(apply({ file: { originalname: 'a.pdf' } })).rejects.toMatchObject({ status: 400 });
    expect(files.upload).not.toHaveBeenCalled();
  });
  test('on: a file is accepted', async () => {
    configure({ allowAttachment: true });
    files.upload.mockResolvedValueOnce([{ file_id: 'F1' }]);
    await apply({ file: { originalname: 'a.pdf' }, req: {} });
    expect(files.upload).toHaveBeenCalled();
  });
});

describe('Allow leave cancellation', () => {
  test('off: refused (403), nothing is cancelled', async () => {
    configure({ allowCancel: false });
    await expect(service.cancelLeave({ ...T, employee: EMP, leave_request_id: 'L1' })).rejects.toMatchObject({ status: 403 });
    expect(repo.cancelOwnPending).not.toHaveBeenCalled();
  });
  test('on: cancels', async () => {
    await expect(service.cancelLeave({ ...T, employee: EMP, leave_request_id: 'L1' })).resolves.toMatchObject({ success: true });
  });
});

describe('Minimum advance notice (1 day: apply on 4 Dec for 5 Dec, never the same day)', () => {
  test('1 day', async () => {
    await expect(apply({ from_date: '2026-12-04', to_date: '2026-12-04' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/at least 1 day in advance.*2026-12-05/) });
    await expect(apply({ from_date: '2026-12-05', to_date: '2026-12-05' })).resolves.toBeDefined();
  });
  test('0 days: the same day is allowed', async () => {
    configure({ minAdvanceNotice: 0 });
    await expect(apply({ from_date: '2026-12-04', to_date: '2026-12-04' })).resolves.toBeDefined();
  });
  test('3 days: 7 Dec is the earliest, also across a month end', async () => {
    configure({ minAdvanceNotice: 3 });
    await expect(apply({ from_date: '2026-12-06', to_date: '2026-12-06' })).rejects.toMatchObject({ message: expect.stringMatching(/at least 3 days.*2026-12-07/) });
    await expect(apply({ from_date: '2026-12-07', to_date: '2026-12-07' })).resolves.toBeDefined();
  });
  test('the preview applies it too', async () => {
    await expect(service.previewLeave({ ...T, employee: EMP, from_date: '2026-12-04', to_date: '2026-12-04' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('Exclude holidays / Exclude weekly off', () => {
  test('weekly off = the days not ticked in Working Hours (here Sat, Sun = 6, 7)', async () => {
    await apply();
    expect(repo.insertRequest).toHaveBeenCalledWith(expect.objectContaining({ excludeHolidays: true, offDays: [6, 7] }));
  });
  test('another working week: Fri and Sun off = 5, 7', async () => {
    configure({}, DAYS([true, true, true, true, false, true, false]));
    await apply();
    expect(repo.insertRequest).toHaveBeenCalledWith(expect.objectContaining({ offDays: [5, 7] }));
  });
  test('Exclude weekly off off: no weekday is left out', async () => {
    configure({ excludeWeeklyOff: false });
    await apply();
    expect(repo.insertRequest).toHaveBeenCalledWith(expect.objectContaining({ offDays: [] }));
  });
  test('Exclude holidays off: holidays count', async () => {
    configure({ excludeHolidays: false });
    await apply();
    expect(repo.insertRequest).toHaveBeenCalledWith(expect.objectContaining({ excludeHolidays: false }));
  });
  test('the preview counts with the same rules', async () => {
    await service.previewLeave({ ...T, employee: EMP, from_date: '2026-12-05', to_date: '2026-12-06' });
    expect(repo.previewDays).toHaveBeenCalledWith(expect.objectContaining({ excludeHolidays: true, offDays: [6, 7] }));
  });
});
