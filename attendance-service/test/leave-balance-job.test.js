// The schedule of the daily leave balance job (the work itself is tested against Postgres in leave-balance-sql.test.js).
jest.mock('../src/database/connection', () => ({}));
jest.mock('../src/clients/employee-directory', () => ({}));
jest.mock('../src/repository/leave-balance-repo', () => ({}));
jest.mock('../src/services/attendance-settings-service', () => ({}));

const { msUntilNextRun } = require('../src/jobs/leave-balance-job');

// India time is UTC+5:30, so 00:15 IST is 18:45 UTC of the day before.
const at = (iso) => Date.parse(iso);
const HOUR = 3_600_000;
const MIN = 60_000;

describe('msUntilNextRun (00:15 India time)', () => {
  test('before 00:15 IST: later the same India day', () => {
    expect(msUntilNextRun(at('2026-12-03T18:30:00Z'))).toBe(15 * MIN);          // 00:00 IST on the 4th
  });
  test('after 00:15 IST: the next India day', () => {
    expect(msUntilNextRun(at('2026-12-03T19:00:00Z'))).toBe(24 * HOUR - 15 * MIN);   // 00:30 IST on the 4th
    expect(msUntilNextRun(at('2026-12-04T05:00:00Z'))).toBe(13 * HOUR + 45 * MIN);   // 10:30 IST on the 4th
  });
  test('exactly 00:15 IST: a full day, not zero', () => {
    expect(msUntilNextRun(at('2026-12-03T18:45:00Z'))).toBe(24 * HOUR);
  });
  test('always within a day', () => {
    for (let h = 0; h < 48; h += 1) {
      const ms = msUntilNextRun(at('2026-12-01T00:00:00Z') + h * 37 * MIN);
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(24 * HOUR);
    }
  });
});
