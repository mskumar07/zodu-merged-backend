-- Attendance → Regularize: an employee asks their reporting manager to fix a missed check-in / check-out.
-- tbl_attendance_regularizations, one row per request: Pending -> Approved. (Rejected / Cancelled come later:
-- widen chk_regularization_status then.)
--
-- Employees live in employee-service, so there is no foreign key to them; who may see a request (the
-- employee's reporting manager, or the company Admin) is decided at read time from the branch roster,
-- the same way leave requests are. Approving a request writes the times into tbl_attendance (a later step).
--
--   times           kept as timestamptz; the API takes India time (date + HH:mm) and converts.
--   uq_regularization_one_pending
--                   an employee can have one Pending request per day. The database enforces it, so two taps or
--                   two devices can't both get in; the answer is 409.
--   idx_regularizations_branch_status   the team list (branch + status, latest first).
--   idx_regularizations_employee        "my requests" (employee, latest day first).
-- Also re-creates fn_purge_branch / fn_purge_company with the new table (REPLACES drop_leave_policies.sql's
-- versions: keep this file after it).
-- Idempotent.

CREATE TABLE IF NOT EXISTS tbl_attendance_regularizations (
    regularization_id UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    zodu_id           VARCHAR(50)   NOT NULL,
    branch_id         VARCHAR(50)   NOT NULL,
    employee_id       UUID          NOT NULL,
    attendance_date   DATE          NOT NULL,
    check_in_time     TIMESTAMPTZ   NOT NULL,
    check_out_time    TIMESTAMPTZ,
    remarks           VARCHAR(250),
    status            VARCHAR(15)   NOT NULL DEFAULT 'Pending',
    applied_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    decided_by        UUID,
    decided_by_name   VARCHAR(100),
    decided_at        TIMESTAMPTZ,
    -- The approver may correct the date / times while approving. The row then holds the APPROVED values and the
    -- employee's original request is kept in the orig_* columns (remarks are never changed).
    edited            BOOLEAN       NOT NULL DEFAULT FALSE,
    orig_attendance_date DATE,
    orig_check_in_time   TIMESTAMPTZ,
    orig_check_out_time  TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_regularization_status CHECK (status IN ('Pending', 'Approved')),
    CONSTRAINT chk_regularization_times CHECK (check_out_time IS NULL OR check_out_time > check_in_time)
);

ALTER TABLE tbl_attendance_regularizations
    ADD COLUMN IF NOT EXISTS edited BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS orig_attendance_date DATE,
    ADD COLUMN IF NOT EXISTS orig_check_in_time TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS orig_check_out_time TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_regularization_one_pending
    ON tbl_attendance_regularizations (employee_id, attendance_date) WHERE status = 'Pending';

CREATE INDEX IF NOT EXISTS idx_regularizations_branch_status
    ON tbl_attendance_regularizations (zodu_id, branch_id, status, applied_at DESC);

CREATE INDEX IF NOT EXISTS idx_regularizations_employee
    ON tbl_attendance_regularizations (employee_id, attendance_date DESC);

CREATE OR REPLACE FUNCTION fn_purge_branch(p_zodu_id VARCHAR, p_branch_id VARCHAR)
RETURNS TABLE(table_name TEXT, rows_deleted BIGINT) AS $$
DECLARE
    n BIGINT;
BEGIN
    DELETE FROM tbl_attendance_regularizations WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_attendance_regularizations'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_attendance WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_attendance'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_leave_requests WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_leave_requests'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_leave_types WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_leave_types'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_holidays WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_holidays'; rows_deleted := n; RETURN NEXT;

    -- Assignments and rotations before templates: both point at the templates.
    DELETE FROM tbl_shift_assignments WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_shift_assignments'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_shift_rotations WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_shift_rotations'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_shift_templates WHERE zodu_id = p_zodu_id AND branch_id = p_branch_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_shift_templates'; rows_deleted := n; RETURN NEXT;

    RETURN;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_purge_company(p_zodu_id VARCHAR)
RETURNS TABLE(table_name TEXT, rows_deleted BIGINT) AS $$
DECLARE
    n BIGINT;
BEGIN
    DELETE FROM tbl_attendance_regularizations WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_attendance_regularizations'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_attendance WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_attendance'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_leave_requests WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_leave_requests'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_leave_types WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_leave_types'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_holidays WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_holidays'; rows_deleted := n; RETURN NEXT;

    -- Assignments and rotations before templates: both point at the templates.
    DELETE FROM tbl_shift_assignments WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_shift_assignments'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_shift_rotations WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_shift_rotations'; rows_deleted := n; RETURN NEXT;

    DELETE FROM tbl_shift_templates WHERE zodu_id = p_zodu_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    table_name := 'tbl_shift_templates'; rows_deleted := n; RETURN NEXT;

    RETURN;
END;
$$ LANGUAGE plpgsql;
