// Razorpay: configuration, signature checks and a small server-side client.
// The client is replaceable (setClient) so tests never touch the network.
const crypto = require('crypto');

const API = 'https://api.razorpay.com/v1';

/** Constant-time string compare that never throws on a length mismatch. */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

/** Keys and mode. A live key is refused unless RAZORPAY_MODE=live; a test key is refused in live mode. */
function config() {
  const keyId = process.env.RAZORPAY_KEY_ID || '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
  const live = process.env.RAZORPAY_MODE === 'live';
  if (!keyId || !keySecret) throw Object.assign(new Error('Payments are not set up yet.'), { status: 503, code: 'payments_unavailable' });
  const isLiveKey = keyId.startsWith('rzp_live_');
  if (isLiveKey && !live) throw Object.assign(new Error('A live Razorpay key was found but RAZORPAY_MODE is not "live".'), { status: 503, code: 'payments_unavailable' });
  if (!isLiveKey && live) throw Object.assign(new Error('RAZORPAY_MODE is "live" but the key is not a live key.'), { status: 503, code: 'payments_unavailable' });
  return { keyId, keySecret, webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '' };
}

/** Checkout signature: HMAC SHA-256 of "order_id|payment_id" with the key secret. */
function verifyCheckoutSignature({ orderId, paymentId, signature }) {
  if (!orderId || !paymentId || !signature) return false;
  const { keySecret } = config();
  return safeEqual(hmacHex(keySecret, `${orderId}|${paymentId}`), signature);
}

/** Webhook signature: HMAC SHA-256 of the raw body with the webhook secret. */
function verifyWebhookSignature(rawBody, signature) {
  const { webhookSecret } = config();
  if (!webhookSecret || !signature) return false;
  return safeEqual(hmacHex(webhookSecret, rawBody), signature);
}

function realClient() {
  const { keyId, keySecret } = config();
  const auth = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const call = async (method, path, body) => {
    const r = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`Razorpay ${r.status}: ${data?.error?.description || 'request failed'}`), { status: 502 });
    return data;
  };
  return {
    createOrder: (o) => call('POST', '/orders', o),
    fetchPayment: (id) => call('GET', `/payments/${encodeURIComponent(id)}`),
    fetchOrderPayments: async (id) => (await call('GET', `/orders/${encodeURIComponent(id)}/payments`)).items || [],
  };
}

let override = null;
/** Tests install a fake: { createOrder, fetchPayment, fetchOrderPayments }. Pass null to restore. */
const setClient = (c) => { override = c; };
const client = () => override || realClient();
const configured = () => Boolean(override) || Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

module.exports = { config, client, setClient, configured, verifyCheckoutSignature, verifyWebhookSignature, safeEqual, hmacHex };
