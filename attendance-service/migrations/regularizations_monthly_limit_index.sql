-- "How many requests has this employee raised this month" (the Monthly Request Limit): a few-row index range scan.
-- Needs regularizations.sql (the table). Idempotent.

CREATE INDEX IF NOT EXISTS idx_regularizations_employee_applied
    ON tbl_attendance_regularizations (employee_id, applied_at DESC);
