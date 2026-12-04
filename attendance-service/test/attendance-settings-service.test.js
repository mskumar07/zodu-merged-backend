// Attendance settings: defaults, versioned saves and the punch-path cache, with the repository replaced.
jest.mock('../src/repository/attendance-settings-repo', () => ({ find: jest.fn(), save: jest.fn() }));

const repo = require('../src/repository/attendance-settings-repo');
const service = require('../src/services/attendance-settings-service');
const schema = require('../src/schema/attendance-settings-schema');

const T = { zodu_id: 'Z001', branch_id: 'B1' };
const GENERAL = { ...schema.DEFAULTS.general };

beforeEach(() => { jest.clearAllMocks(); service.clearCache(); });

describe('read', () => {
  test('a branch that never saved gets the defaults at version 0', async () => {
    repo.find.mockResolvedValueOnce(null);
    const { data } = await service.read(T, 'general');
    expect(data).toEqual({ settings: GENERAL, version: 0 });
  });

  test('saved values win; a key the row does not have yet falls back to its default', async () => {
    repo.find.mockResolvedValueOnce({ settings: { lateGraceMinutes: 30 }, version: 3 });
    const { data } = await service.read(T, 'general');
    expect(data.version).toBe(3);
    expect(data.settings.lateGraceMinutes).toBe(30);
    expect(data.settings.halfDayHours).toBe(GENERAL.halfDayHours);
  });
});

describe('cached (the punch path)', () => {
  test('one query serves many punches, and concurrent misses share it', async () => {
    repo.find.mockResolvedValue({ settings: GENERAL, version: 1 });
    await Promise.all([service.cached(T, 'general'), service.cached(T, 'general'), service.cached(T, 'general')]);
    await service.cached(T, 'general');
    expect(repo.find).toHaveBeenCalledTimes(1);
  });

  test('a save refreshes this server\'s copy at once', async () => {
    repo.find.mockResolvedValueOnce({ settings: GENERAL, version: 1 });
    await service.cached(T, 'general');
    repo.save.mockResolvedValueOnce({ settings: { ...GENERAL, lateGraceMinutes: 5 }, version: 2 });
    await service.save({ ...T, section: 'general', settings: { ...GENERAL, lateGraceMinutes: 5 }, version: 1, userId: 'u1' });
    const now = await service.cached(T, 'general');
    expect(now.version).toBe(2);
    expect(repo.find).toHaveBeenCalledTimes(1);
  });
});

describe('save', () => {
  test('stores the values with the loaded version and the caller', async () => {
    repo.save.mockResolvedValueOnce({ settings: GENERAL, version: 1 });
    const res = await service.save({ ...T, section: 'general', settings: GENERAL, version: 0, userId: 'u1' });
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ version: 0, updated_by: 'u1' }));
    expect(res.data.version).toBe(1);
  });

  test('someone else saved first → 409 and nothing changes', async () => {
    repo.save.mockResolvedValueOnce(null);
    await expect(service.save({ ...T, section: 'general', settings: GENERAL, version: 1, userId: 'u1' })).rejects.toMatchObject({ status: 409 });
  });

  test('"Select Location" without a location is refused', async () => {
    await expect(service.save({ ...T, section: 'general', settings: { ...GENERAL, geoMode: 'location', location: ' ' }, version: 0, userId: 'u1' }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/location/i) });
    expect(repo.save).not.toHaveBeenCalled();
  });
});

describe('schema', () => {
  const ok = (settings) => schema.settings_save.validate({ ...T, section: 'general', version: 0, settings });

  test('the full set of values passes', () => expect(ok(GENERAL).error).toBeUndefined());
  test('a missing key, an unknown key and an out-of-range number are refused', () => {
    const { lateGraceMinutes, ...missing } = GENERAL;   // eslint-disable-line no-unused-vars
    expect(ok(missing).error).toBeDefined();
    expect(ok({ ...GENERAL, surprise: 1 }).error).toBeDefined();
    expect(ok({ ...GENERAL, latitude: 91 }).error).toBeDefined();
    expect(ok({ ...GENERAL, monthlyRequestLimit: 0 }).error).toBeDefined();
    expect(ok({ ...GENERAL, monthlyRequestLimit: 32 }).error).toBeDefined();
    expect(ok({ ...GENERAL, requestWindowDays: 7 }).error).toBeDefined();   // retired setting
  });
  test('only known tabs are accepted', () => {
    expect(schema.settings_get.validate({ ...T, section: 'general' }).error).toBeUndefined();
    expect(schema.settings_get.validate({ ...T, section: 'nope' }).error).toBeDefined();
  });
});

describe('working hours', () => {
  const HOURS = () => JSON.parse(JSON.stringify(schema.DEFAULTS.hours));
  const saveHours = (settings) => service.save({ ...T, section: 'hours', settings, version: 0, userId: 'u1' });
  const okSave = () => repo.save.mockResolvedValueOnce({ settings: HOURS(), version: 1 });

  test('the defaults pass the schema and the rules (fixed 09:30–18:30, Mon–Fri)', async () => {
    expect(schema.settings_save.validate({ ...T, section: 'hours', version: 0, settings: HOURS() }).error).toBeUndefined();
    okSave();
    await expect(saveHours(HOURS())).resolves.toMatchObject({ success: true });
  });

  test('fixed: the end must be after the start, by default and on each working day', async () => {
    await expect(saveHours({ ...HOURS(), start: '18:00', end: '09:00' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/end time/) });
    const h = HOURS(); h.days.tue.end = '09:00';
    await expect(saveHours(h)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Tuesday/) });
    expect(repo.save).not.toHaveBeenCalled();
  });

  test('a day that is off is not checked', async () => {
    const h = HOURS(); h.days.sat.end = '01:00';
    okSave();
    await expect(saveHours(h)).resolves.toMatchObject({ success: true });
  });

  test('at least one working day', async () => {
    const h = HOURS(); Object.values(h.days).forEach((d) => { d.on = false; });
    await expect(saveHours(h)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/working day/) });
  });

  test('flexible: both windows must make sense and minimum hours cannot beat the maximum', async () => {
    const base = { ...HOURS(), type: 'flexible' };
    okSave();
    await expect(saveHours(base)).resolves.toMatchObject({ success: true });
    await expect(saveHours({ ...base, inFrom: '11:00', inTo: '08:00' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/check-in window/) });
    await expect(saveHours({ ...base, outFrom: '20:00', outTo: '16:00' })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/check-out window/) });
    const h = HOURS(); h.type = 'flexible'; h.maxWorkHours = 3;
    await expect(saveHours(h)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/minimum hours/) });
  });

  test('a bad time, a missing day or an unknown key is refused by the schema', () => {
    const bad = (mut) => { const h = HOURS(); mut(h); return schema.settings_save.validate({ ...T, section: 'hours', version: 0, settings: h }).error; };
    expect(bad((h) => { h.start = '9:30'; })).toBeDefined();
    expect(bad((h) => { h.start = '25:00'; })).toBeDefined();
    expect(bad((h) => { delete h.days.sun; })).toBeDefined();
    expect(bad((h) => { h.surprise = 1; })).toBeDefined();
    expect(bad((h) => { h.type = 'weird'; })).toBeDefined();
  });
});

describe('leave_general section (Leave Settings > General)', () => {
  const LEAVE = { ...schema.DEFAULTS.leave_general };
  const okLeave = (settings, section = 'leave_general') => schema.settings_save.validate({ ...T, section, version: 0, settings });

  test('a branch that never saved gets the leave defaults at version 0', async () => {
    repo.find.mockResolvedValueOnce(null);
    const { data } = await service.read(T, 'leave_general');
    expect(repo.find).toHaveBeenCalledWith(expect.objectContaining({ section: 'leave_general' }));
    expect(data).toEqual({ settings: LEAVE, version: 0 });
  });

  test('keys of another tab never leak into it', async () => {
    repo.find.mockResolvedValueOnce({ settings: { allowApply: false, lateGraceMinutes: 30 }, version: 2 });
    const { data } = await service.read(T, 'leave_general');
    expect(data.settings.allowApply).toBe(false);
    expect(data.settings).not.toHaveProperty('lateGraceMinutes');
  });

  test('the full set passes; a missing key, unknown key, bad code or out-of-range notice is refused', () => {
    expect(okLeave(LEAVE).error).toBeUndefined();
    const { allowApply, ...missing } = LEAVE;   // eslint-disable-line no-unused-vars
    expect(okLeave(missing).error).toBeDefined();
    expect(okLeave({ ...LEAVE, surprise: 1 }).error).toBeDefined();
    expect(okLeave({ ...LEAVE, balanceCalculation: 'Calendar Year' }).error).toBeDefined();
    expect(okLeave({ ...LEAVE, minAdvanceNotice: -1 }).error).toBeDefined();
    expect(okLeave({ ...LEAVE, minAdvanceNotice: 367 }).error).toBeDefined();
    expect(okLeave({ ...LEAVE, minAdvanceNotice: 1.5 }).error).toBeDefined();
    expect(okLeave(LEAVE, 'general').error).toBeDefined();   // leave values are not valid for the attendance tab
  });

  test('saves with its own message', async () => {
    repo.save.mockResolvedValueOnce({ settings: LEAVE, version: 1 });
    const res = await service.save({ ...T, section: 'leave_general', settings: LEAVE, version: 0, userId: 'u1' });
    expect(res.message).toBe('Leave settings saved.');
  });
});
