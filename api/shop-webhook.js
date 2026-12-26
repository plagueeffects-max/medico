// Razorpay webhook, routed from /api/shop/webhook. It is a separate web-standard handler because the
// signature covers the raw bytes, and Vercel parses the body of a (req, res) handler before we can read it.
const { handleWebhook } = require('./_lib/shop-orders');

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

module.exports.POST = async (request) => {
  try {
    const out = await handleWebhook(await request.text(), Object.fromEntries(request.headers));
    return json(200, { success: true, ...out });
  } catch (err) {
    // A 5xx makes Razorpay send the event again
    const status = err.status || 500;
    if (status >= 500) console.error('[shop webhook]', err.message);
    return json(status, { success: false, code: err.code || 'server_error' });
  }
};
