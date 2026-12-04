const { periodStartingIn, periodContaining } = require('../src/utils/leave-period');

describe('CALENDAR_YEAR', () => {
  test('starts 1 Jan and ends 31 Dec', () => {
    expect(periodStartingIn('CALENDAR_YEAR', 2026)).toMatchObject({ start: '2026-01-01', end: '2026-12-31', endExclusive: '2027-01-01', label: '2026' });
  });
  test('every date is in its own year', () => {
    expect(periodContaining('CALENDAR_YEAR', '2026-12-04').year).toBe(2026);
    expect(periodContaining('CALENDAR_YEAR', '2027-01-01').year).toBe(2027);
  });
  test('an unknown mode is the calendar year', () => {
    expect(periodStartingIn('SOMETHING', 2026).mode).toBe('CALENDAR_YEAR');
  });
});

describe('FINANCIAL_YEAR', () => {
  test('starts 1 Apr and ends 31 Mar', () => {
    expect(periodStartingIn('FINANCIAL_YEAR', 2026)).toMatchObject({ start: '2026-04-01', end: '2027-03-31', endExclusive: '2027-04-01', label: 'FY 2026-27' });
  });
  test('Jan-Mar belong to the year before, Apr-Dec to their own', () => {
    expect(periodContaining('FINANCIAL_YEAR', '2027-02-10').year).toBe(2026);
    expect(periodContaining('FINANCIAL_YEAR', '2027-03-31').year).toBe(2026);
    expect(periodContaining('FINANCIAL_YEAR', '2027-04-01').year).toBe(2027);
    expect(periodContaining('FINANCIAL_YEAR', '2026-12-04').year).toBe(2026);
  });
  test('the label rolls over a century correctly', () => {
    expect(periodStartingIn('FINANCIAL_YEAR', 2099).label).toBe('FY 2099-00');
  });
});

describe('JOINING_ANNIVERSARY', () => {
  const joined = '2024-06-15';
  test('runs from the anniversary to the day before the next', () => {
    expect(periodStartingIn('JOINING_ANNIVERSARY', 2026, joined)).toMatchObject({ start: '2026-06-15', end: '2027-06-14', endExclusive: '2027-06-15' });
  });
  test('before this year\'s anniversary the period started last year', () => {
    expect(periodContaining('JOINING_ANNIVERSARY', '2027-02-01', joined).start).toBe('2026-06-15');
    expect(periodContaining('JOINING_ANNIVERSARY', '2026-06-15', joined).start).toBe('2026-06-15');
    expect(periodContaining('JOINING_ANNIVERSARY', '2026-06-14', joined).start).toBe('2025-06-15');
  });
  test('1 Jan joiners get the calendar year', () => {
    expect(periodStartingIn('JOINING_ANNIVERSARY', 2026, '2020-01-01')).toMatchObject({ start: '2026-01-01', end: '2026-12-31' });
  });
  test('29 Feb joiners: 28 Feb in a common year, 29 Feb in a leap year', () => {
    expect(periodStartingIn('JOINING_ANNIVERSARY', 2027, '2024-02-29')).toMatchObject({ start: '2027-02-28', end: '2028-02-28', endExclusive: '2028-02-29' });
    expect(periodStartingIn('JOINING_ANNIVERSARY', 2028, '2024-02-29')).toMatchObject({ start: '2028-02-29', end: '2029-02-27', endExclusive: '2029-02-28' });
  });
  test('periods follow each other with no gap and no overlap', () => {
    for (const j of ['2024-02-29', '2023-12-31', '2020-01-01', '2022-03-31']) {
      for (let y = 2025; y < 2032; y += 1) {
        expect(periodStartingIn('JOINING_ANNIVERSARY', y, j).endExclusive).toBe(periodStartingIn('JOINING_ANNIVERSARY', y + 1, j).start);
      }
    }
  });
  test('no joining date: the calendar year', () => {
    expect(periodStartingIn('JOINING_ANNIVERSARY', 2026, null)).toMatchObject({ mode: 'CALENDAR_YEAR', start: '2026-01-01' });
    expect(periodContaining('JOINING_ANNIVERSARY', '2026-12-04', undefined).year).toBe(2026);
  });
});
