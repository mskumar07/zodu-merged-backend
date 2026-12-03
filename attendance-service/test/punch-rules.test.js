// What Attendance Settings (General + Working Hours) mean for a punch: pure rules, no database.
const rules = require('../src/rules/punch-rules');
const { distanceMeters } = require('../src/rules/geo');
const { istClock } = require('../src/utils/ist');
const { DEFAULTS } = require('../src/schema/attendance-settings-schema');

const clone = (o) => JSON.parse(JSON.stringify(o));
const tab = (settings, version = 1) => ({ settings, version });
const GENERAL = (over = {}) => tab({ ...clone(DEFAULTS.general), ...over });
const HOURS = (over = {}) => tab({ ...clone(DEFAULTS.hours), ...over });
const NEVER = (section) => tab(clone(DEFAULTS[section]), 0);

// A moment on the India clock: 2026-12-02 is a Wednesday.
const at = (hh, mm, day = '02') => new Date(`2026-12-${day}T${hh}:${mm}:00+05:30`);
const ctx = (over = {}) => ({ general: GENERAL(), hours: HOURS(), method: 'web', point: null, clock: istClock(at('09', '00')), isHoliday: false, ...over });

describe('istClock', () => {
  test('date, weekday and minutes on the India clock, whatever the server zone', () => {
    expect(istClock(new Date('2026-12-02T04:00:00Z'))).toEqual({ date: '2026-12-02', weekday: 'wed', minutes: 9 * 60 + 30 });
    expect(istClock(new Date('2026-12-02T20:00:00Z'))).toEqual({ date: '2026-12-03', weekday: 'thu', minutes: 1 * 60 + 30 });   // already tomorrow in India
    expect(istClock(at('00', '05', '06'))).toMatchObject({ weekday: 'sun', minutes: 5 });
  });
});

describe('methodAllowed', () => {
  test('a branch that never saved General is not checked', () => {
    expect(rules.methodAllowed(ctx({ general: NEVER('general'), method: 'web' }))).toBeNull();
  });
  test('refuses a method that is switched off, naming it', () => {
    const r = rules.methodAllowed(ctx({ general: GENERAL({ webCheckin: false }), method: 'web' }));
    expect(r).toMatchObject({ status: 403, code: 'METHOD_OFF', message: expect.stringMatching(/Web check-in/) });
  });
  test('the two mobile methods need the mobile app on, and their own switch', () => {
    expect(rules.methodAllowed(ctx({ general: GENERAL({ mobileApp: false }), method: 'mobile_face' }))).toMatchObject({ message: expect.stringMatching(/mobile app/) });
    expect(rules.methodAllowed(ctx({ general: GENERAL({ manualCheckin: false }), method: 'mobile_manual' }))).toMatchObject({ message: expect.stringMatching(/Manual check-in/) });
    expect(rules.methodAllowed(ctx({ general: GENERAL({ manualCheckin: false }), method: 'mobile_face' }))).toBeNull();
  });
  test('devices have their own switches', () => {
    expect(rules.methodAllowed(ctx({ general: GENERAL({ deviceFaceRecognition: false }), method: 'device_face' }))).not.toBeNull();
    expect(rules.methodAllowed(ctx({ general: GENERAL({ biometricDevice: false }), method: 'device_biometric' }))).not.toBeNull();
  });
});

describe('insideGeofence', () => {
  const office = { latitude: 12.971598, longitude: 77.594566, radius: 100, radiusUnit: 'Meters' };
  const near = { lat: 12.9720, lng: 77.594566 };    // ~45 m
  const far = { lat: 12.9800, lng: 77.594566 };     // ~930 m

  test('distance is in metres', () => {
    expect(Math.round(distanceMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 0.01 }))).toBe(1112);
    expect(distanceMeters(near, { lat: office.latitude, lng: office.longitude })).toBeLessThan(100);
  });
  test('only mobile punches, only with geofencing on and Set Lat/Long', () => {
    const g = GENERAL({ ...office, geofencing: true });
    expect(rules.insideGeofence(ctx({ general: g, method: 'web', point: far }))).toBeNull();
    expect(rules.insideGeofence(ctx({ general: g, method: 'device_face', point: far }))).toBeNull();
    expect(rules.insideGeofence(ctx({ general: GENERAL({ ...office, geofencing: false }), method: 'mobile_manual', point: far }))).toBeNull();
    expect(rules.insideGeofence(ctx({ general: GENERAL({ ...office, geoMode: 'location' }), method: 'mobile_manual', point: far }))).toBeNull();
    expect(rules.insideGeofence(ctx({ general: NEVER('general'), method: 'mobile_manual', point: far }))).toBeNull();
  });
  test('a mobile punch needs a location, and must be inside the radius', () => {
    const g = GENERAL({ ...office, geofencing: true });
    expect(rules.insideGeofence(ctx({ general: g, method: 'mobile_manual', point: null }))).toMatchObject({ status: 400, code: 'NO_LOCATION' });
    expect(rules.insideGeofence(ctx({ general: g, method: 'mobile_manual', point: near }))).toBeNull();
    expect(rules.insideGeofence(ctx({ general: g, method: 'mobile_manual', point: far }))).toMatchObject({ status: 403, code: 'OUT_OF_RANGE' });
  });
  test('the radius can be in kilometres', () => {
    const g = GENERAL({ ...office, radius: 2, radiusUnit: 'Kilometers' });
    expect(rules.insideGeofence(ctx({ general: g, method: 'mobile_manual', point: far }))).toBeNull();
  });
});

describe('offDayAllowed', () => {
  const sat = istClock(at('10', '00', '05'));
  test('a weekly off is a day unticked in Weekly Working Days', () => {
    expect(rules.isWeeklyOff(HOURS(), sat)).toBe(true);
    expect(rules.isWeeklyOff(HOURS(), istClock(at('10', '00')))).toBe(false);
    expect(rules.isWeeklyOff(NEVER('hours'), sat)).toBe(false);
  });
  test('refused on a weekly off or holiday unless work on those days is allowed', () => {
    const strict = GENERAL({ allowWeeklyOffWork: false });
    expect(rules.offDayAllowed(ctx({ general: strict, clock: sat }))).toMatchObject({ status: 403, code: 'WEEKLY_OFF' });
    expect(rules.offDayAllowed(ctx({ general: strict, isHoliday: true }))).toMatchObject({ status: 403, code: 'HOLIDAY' });
    expect(rules.offDayAllowed(ctx({ general: strict }))).toBeNull();                       // an ordinary working day
    expect(rules.offDayAllowed(ctx({ general: GENERAL({ allowWeeklyOffWork: true }), clock: sat }))).toBeNull();
    expect(rules.offDayAllowed(ctx({ general: NEVER('general'), clock: sat }))).toBeNull();
  });
  test('the first refusal wins, and a clean punch passes', () => {
    expect(rules.evaluate(rules.CHECK_IN, ctx())).toBeNull();
    const r = rules.evaluate(rules.CHECK_IN, ctx({ general: GENERAL({ webCheckin: false, allowWeeklyOffWork: false }), isHoliday: true }));
    expect(r.code).toBe('METHOD_OFF');
  });
  test('check-out is not stopped by an off day (only the check-in is)', () => {
    expect(rules.evaluate(rules.CHECK_OUT, ctx({ general: GENERAL({ allowWeeklyOffWork: false }), clock: sat }))).toBeNull();
  });
});

describe('lateness (fixed 09:30, grace 10)', () => {
  const late = (hh, mm, over = {}) => rules.lateness(ctx({ clock: istClock(at(hh, mm)), ...over }));

  test('on time and inside the grace are not late', () => {
    expect(late('09', '20')).toEqual({ is_late: false, late_minutes: 0 });
    expect(late('09', '40')).toEqual({ is_late: false, late_minutes: 0 });
  });
  test('past the grace, every minute after the start counts', () => {
    expect(late('09', '41')).toEqual({ is_late: true, late_minutes: 11 });
    expect(late('10', '30')).toEqual({ is_late: true, late_minutes: 60 });
  });
  test('grace switched off: late from the first minute', () => {
    expect(late('09', '31', { general: GENERAL({ lateGraceEnabled: false }) })).toEqual({ is_late: true, late_minutes: 1 });
  });
  test('nothing to measure on a weekly off, a holiday, or when Working Hours were never saved', () => {
    expect(rules.lateness(ctx({ clock: istClock(at('11', '00', '05')) })).is_late).toBe(false);
    expect(late('11', '00', { isHoliday: true }).is_late).toBe(false);
    expect(late('11', '00', { hours: NEVER('hours') }).is_late).toBe(false);
  });
  test('flexible: late once the check-in window has closed (11:00) and the grace has passed', () => {
    const hours = HOURS({ type: 'flexible' });
    expect(late('11', '05', { hours }).is_late).toBe(false);
    expect(late('11', '15', { hours })).toEqual({ is_late: true, late_minutes: 15 });
    expect(late('10', '59', { hours }).is_late).toBe(false);
  });
});

describe('checkOutResult (fixed 09:30–18:30 = 9h, tolerance 10, OT from 2h, half day from 4h)', () => {
  const out = (inH, inM, outH, outM, { is_late = false, ...over } = {}) => {
    const now = at(outH, outM);
    return rules.checkOutResult(ctx({ clock: istClock(now), ...over, punch: { check_in_time: at(inH, inM), is_late }, nowMs: now.getTime() }));
  };

  test('a full day on time', () => {
    expect(out('09', '30', '18', '30')).toEqual({ worked_minutes: 540, is_early_out: false, early_out_minutes: 0, overtime_minutes: 0, day_result: 'full' });
  });
  test('leaving inside the tolerance is not early', () => {
    expect(out('09', '30', '18', '25')).toMatchObject({ is_early_out: false, early_out_minutes: 0, day_result: 'full' });
  });
  test('leaving early beyond the tolerance: worked hours decide half day', () => {
    expect(out('09', '30', '15', '30')).toMatchObject({ is_early_out: true, early_out_minutes: 180, worked_minutes: 360, day_result: 'half' });
  });
  test('late and gone after a short stay is absent (under the half-day hours)', () => {
    expect(out('14', '00', '16', '00', { is_late: true })).toMatchObject({ worked_minutes: 120, day_result: 'absent' });
  });
  test('late, but the full day was worked: still a full day', () => {
    expect(out('10', '00', '19', '30', { is_late: true })).toMatchObject({ worked_minutes: 570, day_result: 'full' });
  });
  test('late and short of the full day, but at least the half-day hours: half day', () => {
    expect(out('10', '00', '18', '30', { is_late: true })).toMatchObject({ worked_minutes: 510, day_result: 'half' });
  });
  test('Half Day switched off: late or early is recorded but the day stays full', () => {
    expect(out('14', '00', '16', '00', { is_late: true, general: GENERAL({ halfDayEnabled: false }) })).toMatchObject({ is_early_out: true, day_result: 'full' });
  });
  test('Half Day Hours is the line: exactly that is a half day, a minute less is absent', () => {
    expect(out('10', '00', '14', '00', { is_late: true })).toMatchObject({ worked_minutes: 240, day_result: 'half' });
    expect(out('10', '00', '13', '59', { is_late: true })).toMatchObject({ worked_minutes: 239, day_result: 'absent' });
  });
  test('overtime: after the end, once it reaches the OT minimum', () => {
    expect(out('09', '30', '19', '30').overtime_minutes).toBe(0);      // 60 min: under 2 hours
    expect(out('09', '30', '21', '00').overtime_minutes).toBe(150);
    expect(out('09', '30', '21', '00', { general: GENERAL({ overtimeEnabled: false }) }).overtime_minutes).toBe(0);
  });
  test('early-out tolerance switched off: any minute early counts', () => {
    expect(out('09', '30', '18', '25', { general: GENERAL({ earlyToleranceEnabled: false }) })).toMatchObject({ is_early_out: true, early_out_minutes: 5 });
  });
  test('no day result on a weekly off, a holiday or without saved Working Hours; worked time is still kept', () => {
    expect(rules.checkOutResult(ctx({ clock: istClock(at('18', '00', '05')), punch: { check_in_time: at('10', '00', '05'), is_late: false }, nowMs: at('18', '00', '05').getTime() })))
      .toMatchObject({ worked_minutes: 480, day_result: null, overtime_minutes: 0 });
    expect(out('09', '30', '15', '30', { isHoliday: true })).toMatchObject({ day_result: null, worked_minutes: 360 });
    expect(out('09', '30', '15', '30', { hours: NEVER('hours') })).toMatchObject({ day_result: null });
  });
  test('never negative if the clocks disagree', () => {
    expect(out('18', '00', '17', '59').worked_minutes).toBe(0);
  });

  describe('flexible (check-out window from 16:00, minimum 4h, maximum 12h)', () => {
    const hours = HOURS({ type: 'flexible' });
    test('leaving before the window opens, short of the minimum hours', () => {
      expect(out('09', '00', '12', '00', { hours })).toMatchObject({ is_early_out: true, worked_minutes: 180, day_result: 'absent' });
    });
    test('a full flexible day: in the window, out after it opens, minimum met', () => {
      expect(out('09', '00', '17', '00', { hours })).toMatchObject({ is_early_out: false, worked_minutes: 480, day_result: 'full' });
    });
    test('overtime is the time beyond the maximum hours', () => {
      expect(out('06', '00', '21', '00', { hours }).overtime_minutes).toBe(180);   // 15h worked, 12h max
      expect(out('08', '00', '21', '00', { hours }).overtime_minutes).toBe(0);   // 13h: 60 min is under the OT minimum
    });
  });
});
