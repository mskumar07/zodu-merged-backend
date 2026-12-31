// Check-in / check-out with Attendance Settings saved: what the service refuses, and what it stores with the punch.
// The repositories and the settings are replaced; the rules are the real ones.

jest.mock('../src/database/connection', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/repository/attendance-repo', () => ({ checkIn: jest.fn(), checkOut: jest.fn(), findPunchState: jest.fn() }));
jest.mock('../src/repository/holiday-repo', () => ({ existsOn: jest.fn() }));
jest.mock('../src/services/attendance-settings-service', () => ({ cached: jest.fn() }));

const repo = require('../src/repository/attendance-repo');
const holidayRepo = require('../src/repository/holiday-repo');
const settingsService = require('../src/services/attendance-settings-service');
const service = require('../src/services/attendance-service');
const { DEFAULTS } = require('../src/schema/attendance-settings-schema');

const clone = (o) => JSON.parse(JSON.stringify(o));
const employee = { employee_id: 'E1', name: 'Asha' };
const ROW = { attendance_date: '02 Dec 2026', day: 'Wed', status: 'Present', check_in_time: '10:15 AM', check_out_time: null, working_minutes: null, remarks: null };

// Each test uses its own branch: a holiday is remembered per branch and day.
let n = 0;
const fresh = () => ({ zodu_id: 'Z001', branch_id: `B${++n}` });

const saveSettings = ({ general = {}, hours = {}, generalVersion = 3, hoursVersion = 2 } = {}) => {
  settingsService.cached.mockImplementation(async (_tenant, section) => (section === 'general'
    ? { settings: { ...clone(DEFAULTS.general), ...general }, version: generalVersion }
    : { settings: { ...clone(DEFAULTS.hours), ...hours }, version: hoursVersion }));
};
const neverSaved = () => settingsService.cached.mockImplementation(async (_t, section) => ({ settings: clone(DEFAULTS[section]), version: 0 }));

const clockAt = (iso) => { jest.useFakeTimers(); jest.setSystemTime(new Date(iso)); };   // 2026-12-02 is a Wednesday

beforeEach(() => {
  jest.resetAllMocks();
  repo.checkIn.mockResolvedValue(ROW);
  repo.checkOut.mockResolvedValue({ ...ROW, check_out_time: '06:30 PM' });
  holidayRepo.existsOn.mockResolvedValue(false);
});
afterEach(() => jest.useRealTimers());

describe('check-in', () => {
  test('a branch that never saved its settings is not checked, and costs no holiday lookup', async () => {
    neverSaved();
    clockAt('2026-12-02T11:30:00+05:30');
    await service.checkIn({ ...fresh(), employee });
    expect(holidayRepo.existsOn).not.toHaveBeenCalled();
    expect(repo.checkIn).toHaveBeenCalledWith(expect.objectContaining({ method: 'web', is_late: false, late_minutes: 0, general_version: 0, hours_version: 0 }));
  });

  test('a method that is switched off is refused with 403, and nothing is written', async () => {
    saveSettings({ general: { webCheckin: false } });
    await expect(service.checkIn({ ...fresh(), employee, method: 'web' })).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/Web check-in/) });
    expect(repo.checkIn).not.toHaveBeenCalled();
  });

  test('a mobile punch outside the office radius is refused; inside it goes through', async () => {
    saveSettings({ general: { geofencing: true, latitude: 12.971598, longitude: 77.594566, radius: 100 } });
    const t = fresh();
    await expect(service.checkIn({ ...t, employee, method: 'mobile_manual', latitude: 12.98, longitude: 77.594566 })).rejects.toMatchObject({ status: 403 });
    await expect(service.checkIn({ ...t, employee, method: 'mobile_manual' })).rejects.toMatchObject({ status: 400 });
    await service.checkIn({ ...t, employee, method: 'mobile_manual', latitude: 12.972, longitude: 77.594566 });
    expect(repo.checkIn).toHaveBeenCalledTimes(1);
  });

  test('a late check-in is stored with its minutes and the versions of the settings it was judged by', async () => {
    saveSettings();                                   // fixed 09:30, grace 10
    clockAt('2026-12-02T10:15:00+05:30');
    const res = await service.checkIn({ ...fresh(), employee });
    expect(repo.checkIn).toHaveBeenCalledWith(expect.objectContaining({ is_late: true, late_minutes: 45, general_version: 3, hours_version: 2 }));
    expect(res.data).toMatchObject({ status: 'Present' });
  });

  test('inside the grace is not late', async () => {
    saveSettings();
    clockAt('2026-12-02T09:38:00+05:30');
    await service.checkIn({ ...fresh(), employee });
    expect(repo.checkIn).toHaveBeenCalledWith(expect.objectContaining({ is_late: false, late_minutes: 0 }));
  });

  test('on a weekly off (Saturday unticked) work is refused unless allowed', async () => {
    clockAt('2026-12-05T10:00:00+05:30');               // Saturday
    saveSettings({ general: { allowWeeklyOffWork: false } });
    await expect(service.checkIn({ ...fresh(), employee })).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/weekly off/) });
    saveSettings({ general: { allowWeeklyOffWork: true } });
    await service.checkIn({ ...fresh(), employee });
    expect(repo.checkIn).toHaveBeenCalledWith(expect.objectContaining({ is_late: false }));   // nothing to be late for
  });

  test('a holiday is refused unless allowed, and is looked up once for the branch and day', async () => {
    clockAt('2026-12-02T10:00:00+05:30');
    saveSettings({ general: { allowWeeklyOffWork: false } });
    holidayRepo.existsOn.mockResolvedValue(true);
    const t = fresh();
    await expect(service.checkIn({ ...t, employee })).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/holiday/) });
    await expect(service.checkIn({ ...t, employee })).rejects.toMatchObject({ status: 403 });
    expect(holidayRepo.existsOn).toHaveBeenCalledTimes(1);
  });

  test('already checked in is still a 409', async () => {
    saveSettings();
    repo.checkIn.mockResolvedValue(null);
    await expect(service.checkIn({ ...fresh(), employee })).rejects.toMatchObject({ status: 409, message: 'You have already checked in today' });
  });
});

describe('where the punch was made', () => {
  test('a check-in stores the position it was judged by', async () => {
    saveSettings({ general: { geofencing: true, latitude: 12.971598, longitude: 77.594566, radius: 100 } });
    await service.checkIn({ ...fresh(), employee, method: 'mobile_manual', latitude: 12.972, longitude: 77.594566 });
    expect(repo.checkIn).toHaveBeenCalledWith(expect.objectContaining({ latitude: 12.972, longitude: 77.594566 }));
  });

  test('with no position sent (web, geofencing off), it is stored as null, never 0', async () => {
    neverSaved();
    await service.checkIn({ ...fresh(), employee });
    expect(repo.checkIn).toHaveBeenCalledWith(expect.objectContaining({ latitude: null, longitude: null }));
  });
});

describe('check-out', () => {
  const open = (over = {}) => ({ status: 'Present', check_in_time: new Date('2026-12-02T10:00:00+05:30'), check_out_time: null, is_late: true, ...over });

  test('without a check-in: 400; already out: 409', async () => {
    saveSettings();
    repo.findPunchState.mockResolvedValueOnce(null);
    await expect(service.checkOut({ ...fresh(), employee })).rejects.toMatchObject({ status: 400, message: 'You have not checked in today' });
    repo.findPunchState.mockResolvedValueOnce(open({ check_out_time: new Date() }));
    await expect(service.checkOut({ ...fresh(), employee })).rejects.toMatchObject({ status: 409, message: 'You have already checked out today' });
    expect(repo.checkOut).not.toHaveBeenCalled();
  });

  test('stores worked time, early out, overtime and the day result', async () => {
    saveSettings();
    clockAt('2026-12-02T14:00:00+05:30');
    repo.findPunchState.mockResolvedValue(open());       // late in at 10:00, out at 14:00 = 4 h
    const res = await service.checkOut({ ...fresh(), employee });
    expect(repo.checkOut).toHaveBeenCalledWith({
      employee_id: 'E1', method: 'web', worked_minutes: 240, is_early_out: true, early_out_minutes: 270, overtime_minutes: 0, day_result: 'half',
      latitude: null, longitude: null,
    });
    expect(res.data.status).toBe('Present');
  });

  test('a branch that never saved its settings still checks out, with no day result', async () => {
    neverSaved();
    clockAt('2026-12-02T14:00:00+05:30');
    repo.findPunchState.mockResolvedValue(open());
    await service.checkOut({ ...fresh(), employee });
    expect(repo.checkOut).toHaveBeenCalledWith(expect.objectContaining({ employee_id: 'E1', worked_minutes: 240, day_result: null }));
  });

  test('the method must be on at check-out too', async () => {
    saveSettings({ general: { webCheckin: false } });
    repo.findPunchState.mockResolvedValue(open());
    await expect(service.checkOut({ ...fresh(), employee })).rejects.toMatchObject({ status: 403 });
    expect(repo.checkOut).not.toHaveBeenCalled();
  });

  test('stores where the phone was with the check-out', async () => {
    saveSettings({ general: { geofencing: true, latitude: 12.971598, longitude: 77.594566, radius: 100 } });
    repo.findPunchState.mockResolvedValue(open());
    await service.checkOut({ ...fresh(), employee, method: 'mobile_manual', latitude: 12.972, longitude: 77.594566 });
    expect(repo.checkOut).toHaveBeenCalledWith(expect.objectContaining({ method: 'mobile_manual', latitude: 12.972, longitude: 77.594566 }));
  });

  test('another tap closed it first: 409', async () => {
    saveSettings();
    repo.findPunchState.mockResolvedValue(open());
    repo.checkOut.mockResolvedValue(null);
    await expect(service.checkOut({ ...fresh(), employee })).rejects.toMatchObject({ status: 409 });
  });
});
