const db = require('../database/connection');

// Attendance settings (tbl_attendance_settings): one row per branch per tab, looked up by its primary key.

/** The tab's saved row { settings, version }, or null when the branch has not saved it yet. */
exports.find = async ({ zodu_id, branch_id, section }) => {
  const { rows } = await db.query(
    `SELECT settings, version FROM tbl_attendance_settings
     WHERE zodu_id = $1 AND branch_id = $2 AND section = $3`,
    [zodu_id, branch_id, section]
  );
  return rows[0] || null;
};

/**
 * Save the tab in one statement. `version` is the one the screen loaded: the first save inserts (version 1);
 * after that the row is only updated if nobody saved since (version still equal), and the version goes up by 1.
 * Returns { settings, version }, or null when someone else saved first.
 */
exports.save = async ({ zodu_id, branch_id, section, settings, version, updated_by }) => {
  const { rows } = await db.query(
    `INSERT INTO tbl_attendance_settings AS s (zodu_id, branch_id, section, settings, version, updated_by)
     VALUES ($1, $2, $3, $4::jsonb, 1, $5)
     ON CONFLICT (zodu_id, branch_id, section) DO UPDATE
        SET settings = EXCLUDED.settings, version = s.version + 1, updated_by = EXCLUDED.updated_by, updated_at = NOW()
      WHERE s.version = $6
     RETURNING settings, version`,
    [zodu_id, branch_id, section, JSON.stringify(settings), updated_by, version]
  );
  return rows[0] || null;
};
