const express = require('express');
const router = express.Router();
const service = require('../services/attendance-settings-service');
const schema = require('../schema/attendance-settings-schema');
const RequestValidator = require('../utils/requestValidator');
const security = require('../security');
const { tenantOf, callerOf } = require('../security/request');
const { isHttpError } = require('../utils/http-error');
const { logger } = require('../utils/logger');

security.protectParams(router);

// Settings > Attendance Settings. Reading is for any signed-in user (the punch screens need to know which methods
// are on); saving needs the Settings module (security/rules.js).

/** Answers an expected failure with its own status and message; anything else is logged and is a plain 500. */
const fail = (res, err, what) => {
  if (isHttpError(err)) return res.status(err.status).json({ success: false, error: err.message });
  logger.error({ err }, `[attendance-settings] ${what} failed`);
  return res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
};

// GET /api/attendance-settings/:section        { success, data: { settings, version } }
router.get('/:section', async (req, res) => {
  try {
    const { errors, input } = await RequestValidator(schema.settings_get, { ...tenantOf(req), ...req.params });
    if (errors) return res.status(400).json({ success: false, errors });
    return res.json(await service.read({ zodu_id: input.zodu_id, branch_id: input.branch_id }, input.section));
  } catch (err) {
    return fail(res, err, 'read');
  }
});

// PUT /api/attendance-settings/:section        { settings: { ...every field of the tab }, version }
router.put('/:section', async (req, res) => {
  try {
    const { errors, input } = await RequestValidator(schema.settings_save, { ...req.body, ...tenantOf(req), ...req.params });
    if (errors) return res.status(400).json({ success: false, errors });
    return res.json(await service.save({ ...input, userId: callerOf(req).userId }));
  } catch (err) {
    return fail(res, err, 'save');
  }
});

module.exports = router;
