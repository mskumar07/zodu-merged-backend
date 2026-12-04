const repo = require('../repository/attendance-settings-repo');
const balanceRepo = require('../repository/leave-balance-repo');
const { istToday } = require('../utils/ist');
const { DEFAULTS } = require('../schema/attendance-settings-schema');
const { httpError } = require('../utils/http-error');

// Attendance settings of a branch (Settings > Attendance Settings): what the screen reads and saves, and what the
// punch rules will read on every check-in / check-out.
//   - read(): straight from the database, for the settings screen (its version must be the real one);
//   - cached(): the punch path. A short in-memory copy, so a punch costs no query for its settings. A save clears
//     this server's copy at once; other servers pick the change up within TTL_MS.

const TTL_MS = Number(process.env.ATTENDANCE_SETTINGS_TTL_MS ?? 60_000);
const MAX_CACHED = 2000;

const cache = new Map();     // key → { at, value }
const pending = new Map();   // key → Promise: concurrent misses share one query

const keyOf = ({ zodu_id, branch_id }, section) => `${zodu_id}|${branch_id}|${section}`;

/**
 * What the branch has saved on top of the defaults (a branch that never saved gets the defaults, version 0).
 * Only keys the section still has are kept: a retired setting in an old row (say requestWindowDays) is dropped, so the
 * screen never sends it back (the save refuses unknown keys), and a new setting gets its default.
 */
const shape = (section, row) => {
  const defaults = DEFAULTS[section];
  const saved = row?.settings ?? {};
  const settings = {};
  for (const k of Object.keys(defaults)) settings[k] = saved[k] ?? defaults[k];
  return { settings, version: row?.version ?? 0 };
};

const remember = (key, value) => {
  if (cache.size >= MAX_CACHED && !cache.has(key)) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), value });
};

/** For the settings screen: always the database's current values and version. */
exports.read = async (tenant, section) => {
  const value = shape(section, await repo.find({ ...tenant, section }));
  remember(keyOf(tenant, section), value);
  return { success: true, data: value };
};

/** For the punch rules: { settings, version }, from memory when fresh. */
exports.cached = async (tenant, section) => {
  const key = keyOf(tenant, section);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  if (pending.has(key)) return pending.get(key);

  const p = repo.find({ ...tenant, section })
    .then((row) => { const value = shape(section, row); remember(key, value); return value; })
    .finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
};

const DAY_LABELS = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** One set of times (the default, or one day's) for the chosen type; a message when it makes no sense, else null. */
function badTimes(type, t, maxWorkHours) {
  if (type === 'fixed') return minutes(t.end) > minutes(t.start) ? null : 'the end time must be after the start time';
  if (minutes(t.inTo) <= minutes(t.inFrom)) return 'the check-in window must end after it starts';
  if (minutes(t.outTo) <= minutes(t.outFrom)) return 'the check-out window must end after it starts';
  if (minutes(t.outTo) <= minutes(t.inFrom)) return 'the check-out window must come after the check-in window';
  if (t.minHours !== undefined && t.minHours > maxWorkHours) return 'the minimum hours cannot be more than the maximum work hours';
  return null;
}

/** The rules between fields that a single field's limits cannot say. */
function check(section, s) {
  if (section === 'general' && s.mobileApp && s.geofencing && s.geoMode === 'location' && !String(s.location || '').trim()) {
    throw httpError(400, 'Select the location to restrict check-in to');
  }
  if (section === 'hours') {
    const top = badTimes(s.type, s, s.maxWorkHours);
    if (top) throw httpError(400, `Working hours: ${top}`);
    const working = Object.entries(s.days).filter(([, d]) => d.on);
    if (!working.length) throw httpError(400, 'Select at least one working day');
    for (const [key, d] of working) {
      const bad = badTimes(s.type, d, s.maxWorkHours);
      if (bad) throw httpError(400, `${DAY_LABELS[key]}: ${bad}`);
    }
  }
}

exports.save = async ({ zodu_id, branch_id, section, settings, version, userId }) => {
  check(section, settings);
  // Leave Balance Calculation decides every balance period: read the old one first, to tell if it changed.
  const before = section === 'leave_general'
    ? (await repo.find({ zodu_id, branch_id, section }))?.settings?.balanceCalculation ?? DEFAULTS.leave_general.balanceCalculation
    : undefined;
  const row = await repo.save({ zodu_id, branch_id, section, settings, version, updated_by: userId });
  // Someone else saved since this screen loaded: nothing was written.
  if (!row) throw httpError(409, 'These settings were changed by someone else. Reload to see the latest, then save again.');

  // The open balance rows were made for the old periods: drop them, they are made again (from the requests) on the next read.
  if (section === 'leave_general' && before !== undefined && before !== settings.balanceCalculation) {
    await balanceRepo.discardOpen({ zodu_id, branch_id, from: istToday() });
  }

  const value = shape(section, row);
  remember(keyOf({ zodu_id, branch_id }, section), value);
  return { success: true, message: section === 'leave_general' ? 'Leave settings saved.' : 'Attendance settings saved.', data: value };
};

/** Test helper: forget every cached copy. */
exports.clearCache = () => { cache.clear(); pending.clear(); };
