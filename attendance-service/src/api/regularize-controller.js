const express = require('express');
const router = express.Router();
const service = require('../services/regularize-service');
const schema = require('../schema/regularize-schema');
const RequestValidator = require('../utils/requestValidator');
const employeeRepo = require('../repository/employee-repo');
const security = require('../security');
const { tenantOf, callerOf } = require('../security/request');
const { isHttpError } = require('../utils/http-error');
const { logger } = require('../utils/logger');

security.protectParams(router);

// Attendance → Regularize. Any signed-in employee may ask for a fix for themselves; the reporting manager (or the
// company Admin) approves. The pending request of a day shows on GET /api/attendance/team/daily.

const fail = (res, err, what) => {
  if (isHttpError(err)) {
    return res.status(err.status).json({ success: false, error: err.message, ...(err.details && { errors: err.details }) });
  }
  logger.error({ err }, `[regularize] ${what} failed`);
  return res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
};

/** Validate (query or body, plus the token's company and branch), find the caller's employee record, run the service. */
const route = ({ schemaName, source = 'query', what, status = 200, run }) => async (req, res) => {
  try {
    const { errors, input } = await RequestValidator(schema[schemaName], { ...req[source], ...tenantOf(req) });
    if (errors) return res.status(400).json({ success: false, errors });
    const employee = await employeeRepo.findByUser(req.auth.userId, input);
    return res.status(status).json(await run({ ...input, employee, isOwner: callerOf(req).isOwner, userId: req.auth.userId }));
  } catch (err) {
    return fail(res, err, what);
  }
};

// POST /api/attendance/regularize   { attendance_date, check_in_time: "HH:mm", check_out_time?: "HH:mm", remarks? }
router.post('/', route({ schemaName: 'regularize_create', source: 'body', what: 'create', status: 201, run: (i) => service.create(i) }));

// PUT /api/attendance/regularize/approve   { regularization_id, attendance_date?, check_in_time?, check_out_time? }      the reporting manager (or the Admin) approves; attendance is updated
router.put('/approve', route({ schemaName: 'regularize_approve', source: 'body', what: 'approve', run: (i) => service.approve(i) }));

module.exports = router;
