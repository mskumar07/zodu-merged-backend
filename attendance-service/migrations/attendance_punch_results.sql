-- tbl_attendance: what each check-in / check-out is judged to be, from Attendance Settings (General + Working Hours).
--
--   check_in_method / check_out_method   how the punch was made: web, mobile_manual, mobile_face, device_face, ...
--   is_late, late_minutes                at check-in: later than the start by more than the grace period
--   is_early_out, early_out_minutes      at check-out: earlier than the end by more than the tolerance
--   worked_minutes                       check-out minus check-in
--   overtime_minutes                     work beyond the day's end (or maximum hours), once above the OT minimum
--   day_result                           'full' | 'half' | 'absent', decided at check-out (NULL = not evaluated:
--                                        no Working Hours saved, a weekly off or a holiday, or not checked out yet)
--   general_settings_version / hours_settings_version
--                                        the version of each settings tab the punch was judged against
--
-- Results are stored when the punch happens, so reports are plain reads and a later settings change never
-- rewrites history. `status` is not touched: the screens keep working as before and read these columns later.
-- Rows that already exist keep the defaults (not late, no overtime, no result).
--
-- Adding a column with a constant default (or none) does not rewrite the table. The CHECK is added NOT VALID and
-- validated separately, so the big table is not locked while it is checked.
-- Idempotent: safe to re-run.

ALTER TABLE tbl_attendance
    ADD COLUMN IF NOT EXISTS check_in_method          VARCHAR(20),
    ADD COLUMN IF NOT EXISTS check_out_method         VARCHAR(20),
    ADD COLUMN IF NOT EXISTS is_late                  BOOLEAN  NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS late_minutes             INTEGER  NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_early_out             BOOLEAN  NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS early_out_minutes        INTEGER  NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS worked_minutes           INTEGER,
    ADD COLUMN IF NOT EXISTS overtime_minutes         INTEGER  NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS day_result               VARCHAR(10),
    ADD COLUMN IF NOT EXISTS general_settings_version INTEGER,
    ADD COLUMN IF NOT EXISTS hours_settings_version   INTEGER;

ALTER TABLE tbl_attendance DROP CONSTRAINT IF EXISTS chk_attendance_day_result;
ALTER TABLE tbl_attendance ADD CONSTRAINT chk_attendance_day_result
    CHECK (day_result IS NULL OR day_result IN ('full', 'half', 'absent')) NOT VALID;
ALTER TABLE tbl_attendance VALIDATE CONSTRAINT chk_attendance_day_result;
