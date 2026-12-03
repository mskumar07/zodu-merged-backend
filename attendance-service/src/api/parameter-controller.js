const express = require('express');
const Joi = require('joi');
const router = express.Router();
const repo = require('../repository/parameter-repo');
const RequestValidator = require('../utils/requestValidator');
const security = require('../security');
const { logger } = require('../utils/logger');

security.protectParams(router);

// GET /api/parameters?group=ACCRUAL_FREQUENCY      the active values of one dropdown, in order.
// Read-only and the same for every company; any signed-in user may read it (security/rules.js).
const parameter_list = Joi.object({ group: Joi.string().trim().uppercase().pattern(/^[A-Z_]{1,40}$/).required() });

router.get('/', async (req, res) => {
  try {
    const { errors, input } = await RequestValidator(parameter_list, req.query);
    if (errors) return res.status(400).json({ success: false, errors });
    return res.json({ success: true, data: await repo.listByGroup(input.group) });
  } catch (err) {
    logger.error({ err }, '[parameters] list failed');
    return res.status(500).json({ success: false, error: 'Something went wrong. Please try again.' });
  }
});

module.exports = router;
