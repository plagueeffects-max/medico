// Daily shop housekeeping (Vercel Cron, see vercel.json). It writes no articles. Vercel sends
// "Authorization: Bearer $CRON_SECRET" when CRON_SECRET is set; without it nothing runs.
const crypto = require('crypto');
const { send } = require('./_lib/http');
const { withTimeout } = require('./_lib/db');
const { releaseExpired } = require('./_lib/shop-orders');

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const given = String(req.headers.authorization || '');
  const expected = `Bearer ${secret}`;
  const okAuth = secret && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!okAuth) return send(res, 401, { ok: false, error: 'Unauthorized' });
  // Give back stock held by unpaid orders. Quotes and orders also do this, so it is only a safety net.
  try {
    await withTimeout(releaseExpired({ limit: 50 }), 15000);
    return send(res, 200, { ok: true });
  } catch (err) {
    console.error('[cron]', err.message);
    return send(res, 500, { ok: false, error: 'Could not release expired stock holds.' });
  }
};
