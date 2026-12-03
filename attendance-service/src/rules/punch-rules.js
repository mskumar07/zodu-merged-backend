const { distanceMeters } = require('./geo');

// What Attendance Settings (General + Working Hours) mean for a check-in and a check-out.
// Pure functions: no database, no clock, no I/O. The service loads the facts (cached settings, the India clock,
// whether today is a holiday, today's punch) and passes them in as `ctx`:
//   general, hours   { settings, version }   one per settings tab; version 0 = the branch never saved it
//   method           how the punch was made (METHODS)
//   point            { lat, lng } the device reported, or null
//   clock            istClock(): { date, weekday, minutes }
//   isHoliday        the branch has a holiday today
// A gate returns null to let the punch through, or { status, message, code } to refuse it.
//
// A branch that never saved a tab is not checked by it: nothing changes for it until its admin saves the tab.
// Attendance only: the Shift Allocation shifts are not part of these rules.

const METHODS = ['web', 'mobile_manual', 'mobile_face', 'device_biometric', 'device_face'];

// The switches (General > Attendance Methods) a method needs, outermost first, and what each is called.
const METHOD_SWITCHES = {
  web:              ['webCheckin'],
  mobile_manual:    ['mobileApp', 'manualCheckin'],
  mobile_face:      ['mobileApp', 'faceRecognition'],
  device_biometric: ['biometricDevice'],
  device_face:      ['deviceFaceRecognition'],
};
const SWITCH_LABELS = {
  webCheckin: 'Web check-in', mobileApp: 'The mobile app', manualCheckin: 'Manual check-in on the mobile app',
  faceRecognition: 'Face recognition on the mobile app', biometricDevice: 'The biometric device',
  deviceFaceRecognition: 'The face recognition device',
};
const MOBILE = new Set(['mobile_manual', 'mobile_face']);

const ok = null;
const deny = (status, message, code) => ({ status, message, code });
const saved = (tab) => tab.version > 0;
const minutesOf = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Is today a weekly off? A day unticked in Working Hours > Weekly Working Days. */
const isWeeklyOff = (hours, clock) => saved(hours) && !hours.settings.days[clock.weekday]?.on;

// ── Gates ────────────────────────────────────────────────────────────────────

/** The method must be switched on (and so must the mobile app, for its two methods). */
const methodAllowed = ({ general, method }) => {
  if (!saved(general)) return ok;
  const off = METHOD_SWITCHES[method]?.find((k) => !general.settings[k]);
  return off ? deny(403, `${SWITCH_LABELS[off]} is turned off for your branch.`, 'METHOD_OFF') : ok;
};

/** Mobile punches must be inside the office radius (Set Lat/Long). "Select Location" waits for a locations table. */
const insideGeofence = ({ general, method, point }) => {
  const s = general.settings;
  if (!saved(general) || !MOBILE.has(method) || !s.mobileApp || !s.geofencing || s.geoMode !== 'latlong') return ok;
  if (!point) return deny(400, 'Turn on your location to punch. Your branch only allows punching at the office.', 'NO_LOCATION');
  const radius = s.radiusUnit === 'Kilometers' ? s.radius * 1000 : s.radius;
  const away = distanceMeters(point, { lat: s.latitude, lng: s.longitude });
  return away <= radius
    ? ok
    : deny(403, `You are ${Math.round(away)} m from the office. Punch within ${Math.round(radius)} m.`, 'OUT_OF_RANGE');
};

/** On a weekly off or holiday, a check-in needs "Allow Work on Weekly Off / Holiday". */
const offDayAllowed = ({ general, hours, clock, isHoliday }) => {
  if (!saved(general) || general.settings.allowWeeklyOffWork) return ok;
  if (isHoliday) return deny(403, 'Today is a holiday. Work on a holiday is not allowed.', 'HOLIDAY');
  return isWeeklyOff(hours, clock) ? deny(403, 'Today is your weekly off. Work on a weekly off is not allowed.', 'WEEKLY_OFF') : ok;
};

const CHECK_IN = [methodAllowed, insideGeofence, offDayAllowed];
const CHECK_OUT = [methodAllowed, insideGeofence];

/** Runs the gates in order; the first refusal wins. null = let it through. */
const evaluate = (gates, ctx) => {
  for (const gate of gates) {
    const refusal = gate(ctx);
    if (refusal) return refusal;
  }
  return ok;
};

// ── Measures: what the punch was, stored with it ─────────────────────────────

/**
 * Today's times, from Working Hours, or null when there is nothing to measure against (never saved, or today
 * is not a working day). Fixed: late after the start, early before the end. Flexible: late after the check-in
 * window closes, early before the check-out window opens, and a day needs its minimum hours.
 */
function schedule(hours, clock) {
  if (!saved(hours)) return null;
  const s = hours.settings;
  const d = s.days[clock.weekday];
  if (!d?.on) return null;
  if (s.type === 'fixed') {
    return { flexible: false, lateAfter: minutesOf(d.start), earlyBefore: minutesOf(d.end), requiredMin: minutesOf(d.end) - minutesOf(d.start), overtimeAfter: minutesOf(d.end) };
  }
  return { flexible: true, lateAfter: minutesOf(d.inTo), earlyBefore: minutesOf(d.outFrom), requiredMin: Math.round(d.minHours * 60), overtimeAfter: Math.round(s.maxWorkHours * 60) };
}

const NOT_LATE = { is_late: false, late_minutes: 0 };

/** At check-in: late only once the arrival is past the start by more than the grace; then all the minutes count. */
function lateness({ general, hours, clock, isHoliday }) {
  const sch = isHoliday ? null : schedule(hours, clock);
  if (!sch) return NOT_LATE;
  const g = general.settings;
  const grace = g.lateGraceEnabled ? g.lateGraceMinutes : 0;
  const late = clock.minutes - sch.lateAfter;
  return late > grace ? { is_late: true, late_minutes: late } : NOT_LATE;
}

/**
 * At check-out: hours worked, early out, overtime, and the day's result.
 *   Late or early out, with Half Day switched on:  worked the day's full hours -> full;
 *   otherwise at least Half Day Hours -> half; less -> absent.   On time both ways -> full.
 * `punch` is today's row ({ check_in_time: Date, is_late }); `nowMs` the moment of the check-out.
 */
function checkOutResult({ general, hours, clock, isHoliday, punch, nowMs }) {
  const worked = Math.max(0, Math.floor((nowMs - punch.check_in_time.getTime()) / 60000));
  const result = { worked_minutes: worked, is_early_out: false, early_out_minutes: 0, overtime_minutes: 0, day_result: null };

  const sch = isHoliday ? null : schedule(hours, clock);
  if (!sch) return result;                       // not evaluated: no Working Hours saved, a weekly off, or a holiday

  const g = general.settings;
  const tolerance = g.earlyToleranceEnabled ? g.earlyToleranceMinutes : 0;
  const early = sch.earlyBefore - clock.minutes;
  result.early_out_minutes = early > tolerance ? early : 0;
  result.is_early_out = early > tolerance || (sch.flexible && worked < sch.requiredMin);

  const extra = sch.flexible ? worked - sch.overtimeAfter : clock.minutes - sch.overtimeAfter;
  result.overtime_minutes = g.overtimeEnabled && extra > 0 && extra >= Math.round(g.overtimeMinHours * 60) ? extra : 0;

  result.day_result = 'full';
  if ((punch.is_late || result.is_early_out) && g.halfDayEnabled && worked < sch.requiredMin) {
    result.day_result = worked >= Math.round(g.halfDayHours * 60) ? 'half' : 'absent';
  }
  return result;
}

/** Does anything saved make "is today a holiday?" matter? (No settings saved = no lookup at all.) */
const needsHoliday = ({ general, hours }) => saved(general) || saved(hours);

module.exports = {
  METHODS, CHECK_IN, CHECK_OUT, evaluate, lateness, checkOutResult, needsHoliday,
  methodAllowed, insideGeofence, offDayAllowed, isWeeklyOff, schedule,
};
