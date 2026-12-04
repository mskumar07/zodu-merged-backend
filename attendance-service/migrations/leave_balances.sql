-- Leave balances: one row per employee, leave type and balance period (Leave Settings > General > Leave Balance
-- Calculation: calendar year, financial year or joining anniversary).
--
--   entitlement    the leave type's yearly days for this period (tbl_leave_types.annual_days when the row was made)
--   accrual_steps  how many times a year they are earned (ACCRUAL_FREQUENCY: 12 monthly ... 1 yearly)
--   carried_in     days carried forward from the previous period (the leave type's carry-forward rule)
--   used           Approved days in this period
--   pending        Pending days in this period (held back until the request is decided)
--
--   balance now = fn_leave_accrued(entitlement, accrual_steps, period_start, today) + carried_in - used - pending
--
-- What is STORED is only what changes when something happens: used / pending move in the same statement as the
-- request they come from (apply, approve, reject, cancel), carried_in is set when the period starts. What changes
-- with time (days earned so far) is not stored: fn_leave_accrued works it out, so nothing has to be refreshed
-- each month and a missed cron run can never leave an employee short.
--
-- Rows are made by the daily job (leave-balance-job.js) and, when one is missing, by the first apply / read.
-- The job also re-adds up used / pending from tbl_leave_requests, so any drift is repaired within a day.
--
-- A balance is one primary-key row, so a leave application takes one row lock: two applications of the same
-- employee and leave type queue up, and the second one sees the first one's days. Nobody else waits.
--
-- No employee table here (employees live in employee-service), so employee_id has no foreign key. The cascade on
-- leave_type_id means the branch / company purge (which deletes the leave types) removes these rows too.
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS tbl_leave_balances (
    zodu_id        VARCHAR(50)   NOT NULL,
    branch_id      VARCHAR(50)   NOT NULL,
    employee_id    UUID          NOT NULL,
    leave_type_id  UUID          NOT NULL REFERENCES tbl_leave_types (leave_type_id) ON DELETE CASCADE,
    period_start   DATE          NOT NULL,
    period_end     DATE          NOT NULL,
    entitlement    NUMERIC(5,1)  NOT NULL,
    accrual_steps  SMALLINT      NOT NULL DEFAULT 1,
    carried_in     NUMERIC(5,1)  NOT NULL DEFAULT 0,
    used           NUMERIC(5,1)  NOT NULL DEFAULT 0,
    pending        NUMERIC(5,1)  NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    PRIMARY KEY (employee_id, leave_type_id, period_start),
    CONSTRAINT chk_leave_balances_period  CHECK (period_end >= period_start),
    CONSTRAINT chk_leave_balances_days    CHECK (entitlement >= 0 AND carried_in >= 0 AND used >= 0 AND pending >= 0),
    CONSTRAINT chk_leave_balances_steps   CHECK (accrual_steps >= 1)
);

-- The daily job and the rollover look a branch's open periods up by their end date.
CREATE INDEX IF NOT EXISTS idx_leave_balances_branch_period
    ON tbl_leave_balances (zodu_id, branch_id, period_end);

-- Days earned by `p_on`: the yearly days in equal steps, the first one on the period's first day (so a yearly leave
-- is all there from day one, a monthly one is 1/12 on day one and 1/12 more on each monthly anniversary of the start).
-- A date before the period still gets the first step, so next year's leave can be booked ahead.
CREATE OR REPLACE FUNCTION fn_leave_accrued(p_entitlement NUMERIC, p_steps INT, p_start DATE, p_on DATE)
RETURNS NUMERIC
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT ROUND(
        p_entitlement
        * LEAST(p_steps, 1 + FLOOR(
            (EXTRACT(YEAR FROM age(GREATEST(p_on, p_start), p_start)) * 12
             + EXTRACT(MONTH FROM age(GREATEST(p_on, p_start), p_start))) / (12.0 / p_steps)))
        / p_steps, 1)
$$;
