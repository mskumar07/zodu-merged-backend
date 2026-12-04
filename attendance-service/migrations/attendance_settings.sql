-- Settings > Attendance Settings (Console): one row per branch per tab, the tab's values as JSON.
--
--   section    which tab: 'general' and 'hours' (Attendance Settings), 'leave_general' (Leave Settings > General);
--              more later (no new table or column needed)
--   settings   the tab's values (validated by the API before they are stored; missing keys fall back to defaults)
--   version    1, 2, 3 ... bumped on every save. A save sends the version it loaded and is refused if someone
--              else saved in between, so two admins never overwrite each other silently
--
-- Read on every punch (through a short in-memory cache) and written rarely, so it is one primary-key lookup.
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS tbl_attendance_settings (
    zodu_id     VARCHAR(50)  NOT NULL,
    branch_id   VARCHAR(50)  NOT NULL,
    section     VARCHAR(30)  NOT NULL,
    settings    JSONB        NOT NULL,
    version     INTEGER      NOT NULL DEFAULT 1,
    updated_by  VARCHAR(64),
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (zodu_id, branch_id, section),
    CONSTRAINT chk_attendance_settings_object CHECK (jsonb_typeof(settings) = 'object')
);
