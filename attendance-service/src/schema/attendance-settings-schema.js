const Joi = require('joi');

// zodu_id / branch_id always come from the access token (tenantOf), never from the client.
const zodu_branch = {
  zodu_id:   Joi.string().max(50).required(),
  branch_id: Joi.string().max(50).required(),
};

// The tabs stored in tbl_attendance_settings, one row per branch each. 'general' and 'hours' are Attendance Settings;
// 'leave_general' is Leave Settings > General (named so it cannot clash with Attendance's 'general').
// A new tab is a new entry here (fields + defaults below): no new table, column or route.
const SECTIONS = ['general', 'hours', 'leave_general'];
const section = Joi.string().valid(...SECTIONS).required();

const days = (min, max) => Joi.number().integer().min(min).max(max);

// ── General tab: every field, with its limits (the screen enforces the same ones) ───────────────────────────
const general = {
  // Attendance Methods
  mobileApp:             Joi.boolean(),
  faceRecognition:       Joi.boolean(),
  manualCheckin:         Joi.boolean(),
  geofencing:            Joi.boolean(),
  geoMode:               Joi.string().valid('latlong', 'location'),
  location:              Joi.string().trim().max(80).allow(''),
  latitude:              Joi.number().min(-90).max(90),
  longitude:             Joi.number().min(-180).max(180),
  radius:                Joi.number().min(1).max(100000),
  radiusUnit:            Joi.string().valid('Meters', 'Kilometers'),
  webCheckin:            Joi.boolean(),
  biometricDevice:       Joi.boolean(),
  deviceFaceRecognition: Joi.boolean(),
  // Grace Period & Tolerance
  lateGraceEnabled:      Joi.boolean(),
  lateGraceMinutes:      days(0, 240),
  earlyToleranceEnabled: Joi.boolean(),
  earlyToleranceMinutes: days(0, 240),
  // Overtime
  overtimeEnabled:       Joi.boolean(),
  overtimeMinHours:      Joi.number().min(0).max(24).precision(2),
  // Half Day Attendance
  halfDayEnabled:        Joi.boolean(),
  halfDayHours:          Joi.number().min(0.5).max(24).precision(2),
  // Regularization
  regularizeEnabled:     Joi.boolean(),
  monthlyRequestLimit:   days(1, 31),    // regularization requests one employee may raise per calendar month
  // Other Options
  allowWeeklyOffWork:    Joi.boolean(),
};

// ── Leave Settings > General tab ────────────────────────────────────────────────────────────────────────────
// How the leave balance year is counted. Stored as a code (the screen shows the label), so rules can rely on it.
const BALANCE_CALCULATIONS = ['CALENDAR_YEAR', 'FINANCIAL_YEAR', 'JOINING_ANNIVERSARY'];

const leaveGeneral = {
  // Leave Application
  allowApply:           Joi.boolean(),
  allowCancel:          Joi.boolean(),
  requireReason:        Joi.boolean(),
  allowAttachment:      Joi.boolean(),
  // Approval & Notifications
  emailOnApplication:   Joi.boolean(),
  notifyOnDecision:     Joi.boolean(),
  // Leave Balance & Accrual
  balanceCalculation:   Joi.string().valid(...BALANCE_CALCULATIONS),
  // Other Settings
  excludeHolidays:      Joi.boolean(),
  excludeWeeklyOff:     Joi.boolean(),
  allowNegativeBalance: Joi.boolean(),
  minAdvanceNotice:     days(0, 366),    // days of notice needed before a leave starts
};

// ── Working Hours tab ───────────────────────────────────────────────────────────────────────────────────────
// A time is "HH:mm" (24h). The top-level times are the defaults the screen copies into every day; each day keeps
// its own copy (the Weekly Schedule can differ day by day). Whether a range is sensible (end after start, ...)
// is the service's job: it needs two fields at once.
const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const time = Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).messages({ 'string.pattern.base': '{{#label}} must be a time as HH:mm' });
const hours = Joi.number().min(0).max(24).precision(2);

const dayHours = Joi.object({
  on:       Joi.boolean().required(),
  start:    time.required(),     // fixed hours
  end:      time.required(),
  inFrom:   time.required(),     // flexible: the check-in window
  inTo:     time.required(),
  outFrom:  time.required(),     // flexible: the check-out window
  outTo:    time.required(),
  minHours: hours.required(),    // flexible: least hours to work that day
});

const workingHours = {
  type:         Joi.string().valid('fixed', 'flexible'),
  start:        time,
  end:          time,
  inFrom:       time,
  inTo:         time,
  outFrom:      time,
  outTo:        time,
  maxWorkHours: Joi.number().min(1).max(24).precision(2),
  days:         Joi.object(Object.fromEntries(DAY_KEYS.map((d) => [d, dayHours.required()]))),
};

const dayDefault = (on) => ({ on, start: '09:30', end: '18:30', inFrom: '08:00', inTo: '11:00', outFrom: '16:00', outTo: '20:00', minHours: 4 });

/** What a branch has until it saves its own: also fills any key a stored row does not have yet. */
const DEFAULTS = {
  hours: {
    type: 'fixed', start: '09:30', end: '18:30', inFrom: '08:00', inTo: '11:00', outFrom: '16:00', outTo: '20:00', maxWorkHours: 12,
    days: Object.fromEntries(DAY_KEYS.map((d, i) => [d, dayDefault(i < 5)])),   // Mon–Fri work
  },
  leave_general: {
    allowApply: true, allowCancel: true, requireReason: false, allowAttachment: false,
    emailOnApplication: true, notifyOnDecision: true,
    balanceCalculation: 'CALENDAR_YEAR',
    excludeHolidays: true, excludeWeeklyOff: true, allowNegativeBalance: false, minAdvanceNotice: 1,
  },
  general: {
    mobileApp: true, faceRecognition: true, manualCheckin: true, geofencing: true,
    geoMode: 'latlong', location: '', latitude: 12.971598, longitude: 77.594566, radius: 100, radiusUnit: 'Meters',
    webCheckin: true, biometricDevice: true, deviceFaceRecognition: true,
    lateGraceEnabled: true, lateGraceMinutes: 10, earlyToleranceEnabled: true, earlyToleranceMinutes: 10,
    overtimeEnabled: true, overtimeMinHours: 2,
    halfDayEnabled: true, halfDayHours: 4,
    regularizeEnabled: true, monthlyRequestLimit: 5,
    allowWeeklyOffWork: true,
  },
};

const SECTION_FIELDS = { general, hours: workingHours, leave_general: leaveGeneral };

// GET /api/attendance-settings/:section
exports.settings_get = Joi.object({ ...zodu_branch, section });

// PUT /api/attendance-settings/:section   { settings: { ...every field of the tab }, version }
// `version` is the one the screen loaded (0 = nothing saved yet). Unknown keys are refused, not stored.
exports.settings_save = Joi.object({
  ...zodu_branch,
  section,
  version:  Joi.number().integer().min(0).required(),
  settings: Joi.when('section', {
    switch: SECTIONS.map((s) => ({
      is: s,
      then: Joi.object(Object.fromEntries(Object.entries(SECTION_FIELDS[s]).map(([k, v]) => [k, v.required()]))).required(),
    })),
  }),
});

exports.DEFAULTS = DEFAULTS;
exports.DAY_KEYS = DAY_KEYS;
exports.SECTIONS = SECTIONS;
