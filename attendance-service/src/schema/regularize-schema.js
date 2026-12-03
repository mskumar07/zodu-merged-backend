const Joi = require('joi');

// zodu_id / branch_id always come from the access token (tenantOf), never from the client.
const zodu_branch = {
  zodu_id:   Joi.string().max(50).required(),
  branch_id: Joi.string().max(50).required(),
};

// A real calendar day: "2026-02-30" has the right shape but isn't one.
const calendar_date = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? helpers.error('any.invalid') : value;
});

// 24-hour "HH:mm" (India time), as the Regularize form sends it.
const clock = Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).messages({ 'string.pattern.base': '{{#label}} must be a time as HH:mm' });

// POST /api/attendance/regularize
exports.regularize_create = Joi.object({
  ...zodu_branch,
  attendance_date: calendar_date.required(),
  check_in_time:   clock.required(),
  check_out_time:  clock.allow(null, ''),
  remarks:         Joi.string().trim().max(250).allow(null, ''),
});

// PUT /api/attendance/regularize/approve: ONE request, as asked, or with the date / times corrected by the
// approver (all three fields of the screen are then sent; remarks are never changed).
exports.regularize_approve = Joi.object({
  ...zodu_branch,
  regularization_id: Joi.string().guid().required(),
  attendance_date: calendar_date,
  check_in_time:   clock,
  check_out_time:  clock.allow(null, ''),
}).and('attendance_date', 'check_in_time').with('check_out_time', 'check_in_time');
