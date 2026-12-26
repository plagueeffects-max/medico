// Shop API (one Vercel function). Routes, via vercel.json: /api/shop/<name>
//   POST quote | order | verify | rental-quote      GET offers      GET order?id= with an X-Order-Token header (kept out of URLs, so out of logs)      (webhook: api/shop-webhook.js)
// Test-mode Razorpay unless RAZORPAY_MODE=live (see api/_lib/shop-razorpay.js).
const { getQuery, pathOf, readBody, send, ipHash } = require('./_lib/http');
const orders = require('./_lib/shop-orders');
const { quoteRental } = require('./_lib/shop-rental');
const { refuse } = require('./_lib/guard');
const { stripOffer } = require('./_lib/offers');

const NO_STORE = { 'Cache-Control': 'no-store' };

const post = (fn) => async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { success: false, message: 'Method not allowed.', code: 'method' }, NO_STORE);
  const body = await readBody(req);
  const out = await fn(body, req);
  return send(res, 200, { success: true, ...out }, NO_STORE);
};

const ROUTES = {
  quote: post((b) => orders.quote(b)),
  verify: post((b) => orders.verifyPayment(b)),
  'rental-quote': post((b) => quoteRental(b)),
  // The offer for the strip at the top of the site. It is only an announcement, so a failure shows none.
  offers: async (req, res) => send(res, 200, { success: true, offer: await stripOffer().catch(() => null) }, { 'Cache-Control': 'public, s-maxage=60' }),
};
// order: GET reads the buyer's own order (token required), POST creates one
ROUTES.order = async (req, res) => {
  if (req.method === 'GET') {
    const q = getQuery(req);
    const out = await orders.getOrder(q.id, req.headers['x-order-token']);
    return send(res, 200, { success: true, ...out }, { ...NO_STORE, 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  }
  return post((b, r) => orders.createOrder(b, ipHash(r)))(req, res);
};

const routeOf = (req, q) => q.r || pathOf(req).replace(/^\/api\/shop\/?/, '').split('/')[0];

module.exports = async (req, res) => {
  const q = getQuery(req);
  const fn = Object.prototype.hasOwnProperty.call(ROUTES, routeOf(req, q)) ? ROUTES[routeOf(req, q)] : null;
  if (!fn) return send(res, 404, { success: false, message: 'Not found.', code: 'not_found' }, NO_STORE);
  // Prices are asked for on every change of the cart. Codes are guessed through the same door, so it is not wide open.
  if (refuse(req, res, routeOf(req, q) === 'quote' ? 'quote' : 'shop', routeOf(req, q) === 'quote' ? 40 : 60)) return undefined;
  try {
    return await fn(req, res, q);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[shop api]', routeOf(req, q), err.message); // never log request bodies: they hold contact details
    return send(res, status, {
      success: false,
      // Configuration and Razorpay errors stay in the log; the buyer gets a plain message
      message: err.code === 'payments_unavailable' || status === 502 ? 'Payments are not available right now. Please try again shortly, or call us.'
        : err.status ? err.message : 'Something went wrong. Please try again.',
      code: err.status ? err.code || 'error' : 'server_error',
      ...(err.extra || {}),
    }, NO_STORE);
  }
};
