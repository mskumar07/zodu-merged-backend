-- Leave Settings → Leave Types (Console): accrual frequency, carry forward option and encashment option.
--
--   accrual_frequency_id    how the annual days are earned: a tbl_parameters row of group ACCRUAL_FREQUENCY
--   carry_forward_option    'COUNT' = carry forward up to carry_forward_max_days, 'FULL' = the whole unused balance
--   encashment_option       'COUNT' = encash up to encashment_max_days,           'FULL' = the whole eligible balance
--   encashment_max_days     the days for the 'COUNT' option
--
-- Stored settings only, like the rest of leave_types_settings.sql: the leave balance still uses annual_days.
-- Existing rows keep today's behaviour: the full year is granted up front (Yearly) and their carry forward
-- maximum stays a count. Idempotent: safe to re-run (needs parameters.sql and leave_types_settings.sql first).

ALTER TABLE tbl_leave_types
    ADD COLUMN IF NOT EXISTS accrual_frequency_id UUID REFERENCES tbl_parameters (parameter_id) DEFAULT fn_parameter_id('ACCRUAL_FREQUENCY', 'YEARLY'),
    ADD COLUMN IF NOT EXISTS carry_forward_option VARCHAR(5)   NOT NULL DEFAULT 'COUNT',
    ADD COLUMN IF NOT EXISTS encashment_option    VARCHAR(5)   NOT NULL DEFAULT 'COUNT',
    ADD COLUMN IF NOT EXISTS encashment_max_days  NUMERIC(4,1) NOT NULL DEFAULT 0;

-- Rows that existed before the column get the default (a column added with a function default is filled by the
-- table rewrite, this covers the re-run case too).
UPDATE tbl_leave_types SET accrual_frequency_id = fn_parameter_id('ACCRUAL_FREQUENCY', 'YEARLY') WHERE accrual_frequency_id IS NULL;
ALTER TABLE tbl_leave_types ALTER COLUMN accrual_frequency_id SET NOT NULL;

-- A 'FULL' option has no day count, and an option only counts while its switch is on.
ALTER TABLE tbl_leave_types DROP CONSTRAINT IF EXISTS chk_leave_types_carry_option;
ALTER TABLE tbl_leave_types ADD CONSTRAINT chk_leave_types_carry_option
    CHECK (carry_forward_option IN ('COUNT', 'FULL')
       AND (carry_forward_option = 'COUNT' OR carry_forward_max_days = 0)
       AND (carry_forward OR carry_forward_option = 'COUNT'));

ALTER TABLE tbl_leave_types DROP CONSTRAINT IF EXISTS chk_leave_types_encashment;
ALTER TABLE tbl_leave_types ADD CONSTRAINT chk_leave_types_encashment
    CHECK (encashment_option IN ('COUNT', 'FULL')
       AND encashment_max_days >= 0
       AND (encashment_option = 'COUNT' OR encashment_max_days = 0)
       AND (encashment OR (encashment_option = 'COUNT' AND encashment_max_days = 0)));
