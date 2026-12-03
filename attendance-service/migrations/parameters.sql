-- Parameters: the values behind dropdowns, kept in one global table (shared by every company and branch).
-- Other tables store only parameter_id, so renaming a value here changes it on every screen.
--
--   parameter_group   which dropdown the row belongs to (e.g. ACCRUAL_FREQUENCY)
--   parameter_code    the stable name the code branches on; never change it once in use
--   parameter_name    what the screen shows; free to rename
--   parameter_value   a number the code can use (ACCRUAL_FREQUENCY: how many times a year leave is earned)
--   status            'active' shows in the dropdown; 'inactive' hides it but keeps rows that already use it working
--
-- Idempotent: safe to re-run. Seeds only add missing rows, so a renamed value stays renamed.

CREATE TABLE IF NOT EXISTS tbl_parameters (
    parameter_id     UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    parameter_group  VARCHAR(40)  NOT NULL,
    parameter_code   VARCHAR(40)  NOT NULL,
    parameter_name   VARCHAR(80)  NOT NULL,
    parameter_value  NUMERIC(8,2),
    sort_order       SMALLINT     NOT NULL DEFAULT 0,
    status           VARCHAR(10)  NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_parameters_group_code UNIQUE (parameter_group, parameter_code)
);

INSERT INTO tbl_parameters (parameter_group, parameter_code, parameter_name, parameter_value, sort_order) VALUES
    ('ACCRUAL_FREQUENCY', 'MONTHLY',     'Monthly',     12, 1),
    ('ACCRUAL_FREQUENCY', 'QUARTERLY',   'Quarterly',    4, 2),
    ('ACCRUAL_FREQUENCY', 'HALF_YEARLY', 'Half-yearly',  2, 3),
    ('ACCRUAL_FREQUENCY', 'YEARLY',      'Yearly',       1, 4)
ON CONFLICT (parameter_group, parameter_code) DO NOTHING;

-- The id of a value by its code, for column defaults and inserts that don't know the uuid.
CREATE OR REPLACE FUNCTION fn_parameter_id(p_group TEXT, p_code TEXT) RETURNS UUID
LANGUAGE sql STABLE AS $$
    SELECT parameter_id FROM tbl_parameters WHERE parameter_group = p_group AND parameter_code = p_code
$$;
