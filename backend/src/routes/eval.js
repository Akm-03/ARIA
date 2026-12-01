'use strict';
/**
 * routes/eval.js — Serves the latest precision/recall evaluation report
 *
 * GET /eval/report
 *   Returns the contents of backend/eval_report.json if it exists.
 *   If not found, returns { error: 'Run node backend/scripts/evaluate.js first' }
 *
 * Wire in app.js:
 *   app.use('/eval', authMiddleware, evalRouter);
 */

const express = require('express');
const fs      = require('fs');
const path    = require('path');
const { requireRole } = require('../middleware/auth');

const router = express.Router();

const REPORT_PATH = path.resolve(__dirname, '..', '..', 'eval_report.json');

// ── GET /eval/report ─────────────────────────────────────────────────────────
router.get('/report',
  requireRole('BANK_A', 'BANK_B', 'REGULATOR'),
  (req, res) => {
    if (!fs.existsSync(REPORT_PATH)) {
      return res.status(404).json({
        error: 'Run node backend/scripts/evaluate.js first',
      });
    }

    try {
      const report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
      res.json(report);
    } catch (parseErr) {
      res.status(500).json({
        error: `Failed to parse eval_report.json: ${parseErr.message}`,
      });
    }
  });

module.exports = router;
