// Shop API (one Vercel function). Routes, via vercel.json: /api/shop/<name>
//   POST quote | order | verify | webhook | rental      GET order?id=&t=
// Test-mode Razorpay unless RAZORPAY_MODE=live (see api/_lib/shop-razorpay.js).
const { getQuery, pathOf, readBody, send, ipHash } = require('./_lib/http');
const orders = require('./_lib/shop-orders');
const { createRental } = require('./_lib/shop-rental');

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Raw bytes of the body as a string. The webhook signature is over these exact bytes. */
async function readRaw(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  if (req.body !== undefined && req.body !== null) {
    // The platform already parsed it, so the signed bytes are gone.
    throw Object.assign(new Error('Webhook body was parsed before it reached the handler.'), { status: 500, code: 'raw_body_missing' });
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1024 * 1024) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const post = (fn) => async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { success: false, message: 'Method not allowed.', code: 'method' }, NO_STORE);
  const body = await readBody(req);
  const out = await fn(body, req);
  return send(res, 200, { success: true, ...out }, NO_STORE);
};

const ROUTES = {
  quote: post((b) => orders.quote(b)),
  verify: post((b) => orders.verifyPayment(b)),
  rental: post((b, req) => createRental(b, ipHash(req))),
  webhook: async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { success: false, message: 'Method not allowed.', code: 'method' }, NO_STORE);
    const out = await orders.handleWebhook(await readRaw(req), req.headers);
    return send(res, 200, { success: true, ...out }, NO_STORE);
  },
};
// order: GET reads the buyer's own order (token required), POST creates one
ROUTES.order = async (req, res) => {
  if (req.method === 'GET') {
    const q = getQuery(req);
    const out = await orders.getOrder(q.id, q.t);
    return send(res, 200, { success: true, ...out }, { ...NO_STORE, 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  }
  return post((b, r) => orders.createOrder(b, ipHash(r)))(req, res);
};

const routeOf = (req, q) => q.r || pathOf(req).replace(/^\/api\/shop\/?/, '').split('/')[0];

module.exports = async (req, res) => {
  const q = getQuery(req);
  const fn = Object.prototype.hasOwnProperty.call(ROUTES, routeOf(req, q)) ? ROUTES[routeOf(req, q)] : null;
  if (!fn) return send(res, 404, { success: false, message: 'Not found.', code: 'not_found' }, NO_STORE);
  try {
    return await fn(req, res, q);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[shop api]', routeOf(req, q), err.message); // never log request bodies: they hold contact details
    return send(res, status, {
      success: false,
      message: err.status ? err.message : 'Something went wrong. Please try again.',
      code: err.code || (err.status ? 'error' : 'server_error'),
      ...(err.extra || {}),
    }, NO_STORE);
  }
};

// Vercel must not parse the body: the webhook signature covers the raw bytes (http.readBody reads the stream itself).
module.exports.config = { api: { bodyParser: false } };
