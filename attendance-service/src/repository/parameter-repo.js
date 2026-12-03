const db = require('../database/connection');

// Dropdown values (tbl_parameters): one global table, read by group. A group has a handful of rows, so never paged.

/** The group's active values in their dropdown order. */
exports.listByGroup = async (group) => {
  const { rows } = await db.query(
    `SELECT parameter_id, parameter_code, parameter_name, parameter_value::float8 AS parameter_value
     FROM tbl_parameters
     WHERE parameter_group = $1 AND status = 'active'
     ORDER BY sort_order, parameter_name`,
    [group]
  );
  return rows;
};

/** Is this id an active value of the group? Used before saving it on another table. */
exports.isActive = async (parameter_id, group) => {
  const { rowCount } = await db.query(
    `SELECT 1 FROM tbl_parameters WHERE parameter_id = $1 AND parameter_group = $2 AND status = 'active'`,
    [parameter_id, group]
  );
  return rowCount > 0;
};
