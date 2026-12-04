// The leave balance period: the stretch of time one entitlement lasts, set by Leave Settings > General >
// Leave Balance Calculation. Pure functions on "YYYY-MM-DD" strings (ISO dates compare correctly as text), so the
// rules live in one place, cost nothing, and are tested without a database.
//
//   CALENDAR_YEAR        1 Jan  - 31 Dec
//   FINANCIAL_YEAR       1 Apr  - 31 Mar
//   JOINING_ANNIVERSARY  the employee's joining day, to the day before the next one (29 Feb joiners: 28 Feb in
//                        a common year). Without a joining date it falls back to the calendar year.
//
// A period is named by the year it STARTS in (`year`): FINANCIAL_YEAR 2026 is 1 Apr 2026 - 31 Mar 2027.

const CALENDAR_YEAR = 'CALENDAR_YEAR';
const FINANCIAL_YEAR = 'FINANCIAL_YEAR';
const JOINING_ANNIVERSARY = 'JOINING_ANNIVERSARY';

const FINANCIAL_YEAR_START_MONTH = 4;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${String(y).padStart(4, '0')}-${pad(m)}-${pad(d)}`;
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s);

/** The day before an ISO date. */
const dayBefore = (date) => new Date(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** The joining day and month in `year` (29 Feb becomes 28 Feb when `year` is not a leap year). */
const anniversaryIn = (year, joining) => {
  const m = Number(joining.slice(5, 7));
  return iso(year, m, Math.min(Number(joining.slice(8, 10)), daysInMonth(year, m)));
};

/** The mode that will really be used: an unknown mode, or an anniversary without a joining date, is the calendar year. */
const effectiveMode = (mode, joining) => {
  if (mode === FINANCIAL_YEAR) return FINANCIAL_YEAR;
  if (mode === JOINING_ANNIVERSARY && isDate(joining)) return JOINING_ANNIVERSARY;
  return CALENDAR_YEAR;
};

const labelOf = (mode, year, start, end) => {
  if (mode === FINANCIAL_YEAR) return `FY ${year}-${String(year + 1).slice(2)}`;
  if (mode === JOINING_ANNIVERSARY) {
    const f = (d) => `${d.slice(8, 10)} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
    return `${f(start)} – ${f(end)}`;
  }
  return String(year);
};

/**
 * The period that starts in `year`: { mode, year, start, end, endExclusive, label }.
 * `end` is its last day; `endExclusive` is the next period's first day (for `date < endExclusive` range scans).
 */
function periodStartingIn(mode, year, joining) {
  const m = effectiveMode(mode, joining);
  let start;
  let next;
  if (m === FINANCIAL_YEAR) {
    start = iso(year, FINANCIAL_YEAR_START_MONTH, 1);
    next = iso(year + 1, FINANCIAL_YEAR_START_MONTH, 1);
  } else if (m === JOINING_ANNIVERSARY) {
    start = anniversaryIn(year, joining);
    next = anniversaryIn(year + 1, joining);
  } else {
    start = iso(year, 1, 1);
    next = iso(year + 1, 1, 1);
  }
  const end = dayBefore(next);
  return { mode: m, year, start, end, endExclusive: next, label: labelOf(m, year, start, end) };
}

/** The period that contains `date`. */
function periodContaining(mode, date, joining) {
  const year = Number(date.slice(0, 4));
  const p = periodStartingIn(mode, year, joining);
  return date >= p.start ? p : periodStartingIn(mode, year - 1, joining);
}

module.exports = { CALENDAR_YEAR, FINANCIAL_YEAR, JOINING_ANNIVERSARY, periodStartingIn, periodContaining };
