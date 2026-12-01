'use strict';
const express = require('express');
const router  = express.Router();

router.get('/', async (req, res) => {
  let dbOk = false;
  let dbTime = null;
  let dbError = null;
  try {
    const { rows: [row] } = await req.app.locals.pool.query('SELECT now() AS db_time');
    dbOk = true;
    dbTime = row.db_time;
  } catch (err) {
    dbError = err.message;
  }

  res.status(dbOk ? 200 : 503).json({
    status:           dbOk ? 'ok' : 'degraded',
    db:               dbTime,
    dbLive:           dbOk,
    dbError,
    fabricConfigured: Boolean(process.env.FABRIC_PEER_ENDPOINT && process.env.FABRIC_TLS_CERT),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'REPLACE_ME'),
    service:          'aria-backend',
  });
});

module.exports = router;
