// Quotes, orders, stock holds and payments. Rules: docs/shop-spec.md ("Rules that protect money and stock").
// Money is integer paise. Neon transactions are not interactive, so every dependent step lives in SQL.
const crypto = require('crypto');
const { query, transaction, withTimeout } = require('./db');
const { isBuyable, isOrderable, rupeesToPaise } = require('./shop');
const { getSettings } = require('./settings');
const razorpay = require('./shop-razorpay');
const mail = require('./shop-mail');
const offers = require('./offers');
const { priceRentals, insertRental } = require('./shop-rental');
const { str } = require('./text');
const { MAX_QTY_PER_ITEM, cleanItems, cleanRentals, validateBuyer, readConsent, validPincode, inJammuKashmir } = require('./shop-validate');

const HOLD_MINUTES = 30;
const RECHECK_MS = 3000; // at most one Razorpay lookup per order in this time
const SWEEP_MS = 3000; // a slow Razorpay must not hang a buyer's quote; the sweep is safe to cut short
const MAX_ORDER_PAISE = 500000 * 100; // Razorpay's default payment limit, Rs 5,00,000
const PENDING_PER_PHONE = 2;
const PENDING_PER_IP = 4;
const CREATED_PER_HOUR = 10;
const MAX_CONFIRM_PAISE = 2000000000; // Rs 2 crore: the money columns hold about Rs 2.1 crore
const PLACED_PER_PHONE = 3; // orders to confirm, per day
const PLACED_PER_IP = 5;

const fail = (status, code, message, extra) => Object.assign(new Error(message), { status, code, extra });
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CROCK = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Guest link token: derived from the order and the caller's key with a server secret, so a retried request gets the same link back and nobody can guess one. */
const tokenFor = (orderId, key) => {
  const secret = process.env.SHOP_TOKEN_SECRET || process.env.RAZORPAY_KEY_SECRET || process.env.ADMIN_SESSION_SECRET;
  if (!secret) throw fail(503, 'shop_closed', 'The shop is not taking orders right now. Please call us.');
  return crypto.createHmac('sha256', secret).update(`order-token:${orderId}:${key}`).digest('base64url');
};
const newOrderId = () => `MD${Array.from(crypto.randomBytes(8), (b) => CROCK[b % 32]).join('')}`;

const rowsOf = async (text, params) => query(text, params);

// ---------- Quote ----------

async function loadProducts(ids) {
  return rowsOf(
    `SELECT id, title, sku, hsn, price, gst_rate, country_of_origin, stock, stock_qty, is_visible, sale_enabled
       FROM medico_products WHERE id = ANY($1)`,
    [ids]
  );
}

function deliveryFor(subtotalPaise, settings) {
  const charge = rupeesToPaise(settings.shop_delivery_charge) || 0;
  const freeAbove = rupeesToPaise(settings.shop_free_delivery_above) || 0;
  if (!charge || !subtotalPaise) return 0; // nothing buyable in the cart, nothing to deliver
  if (freeAbove > 0 && subtotalPaise >= freeAbove) return 0;
  return charge;
}

/**
 * Price a cart from the database. The browser's prices are never read.
 * mode 'online': every line can be paid for now (isBuyable), the delivery charge is decided and Razorpay is set up.
 * mode 'confirm': the order is placed without payment and staff confirm it by phone.
 */
async function priceCart({ items, rentals }, pincode, settings, { held = new Map(), code, skipOrder } = {}) {
  const [rows, rentLines] = await Promise.all([loadProducts(items.map((i) => i.id)), priceRentals(rentals)]);
  for (const r of rows) if (held.has(r.id) && r.stock_qty !== null) r.stock_qty += held.get(r.id);
  const byId = new Map(rows.map((r) => [r.id, r]));
  let subtotal = 0;
  const lines = items.map(({ id, qty }) => {
    const row = byId.get(id);
    const line = { id, qty, title: row ? row.title : null, unitPaise: null, linePaise: null, ok: false, reason: null, row };
    if (!row || row.is_visible !== true) { line.reason = 'not_found'; return line; }
    if (!isOrderable(row)) { line.reason = 'out_of_stock'; line.available = 0; return line; }
    if (qty > MAX_QTY_PER_ITEM) { line.reason = 'qty_limit'; line.maxQty = MAX_QTY_PER_ITEM; return line; }
    if (row.stock_qty !== null && qty > row.stock_qty) { line.reason = 'out_of_stock'; line.available = row.stock_qty; return line; }
    line.ok = true;
    if (!(Number(row.price) > 0)) return line; // no price yet: staff give one when they confirm
    line.unitPaise = rupeesToPaise(row.price);
    line.linePaise = line.unitPaise * qty;
    subtotal += line.linePaise;
    return line;
  });
  // Free delivery is judged before the discount, so an offer never takes it away
  const delivery = deliveryFor(subtotal, settings);
  const rent = rentLines.reduce((n, l) => n + (l.rentPaise || 0), 0);
  const deposit = rentLines.reduce((n, l) => n + (l.depositPaise || 0), 0);
  const { offer, discountPaise, codeError } = await offers.pickOffer({ salePaise: subtotal, rentPaise: rent, code, skipOrder });
  // Each line keeps its own share of the discount, so an order and its rentals always add up
  const share = offers.shareOut(discountPaise, [
    ...lines.map((l) => (offer && offer.applies_to !== 'rental' ? l.linePaise || 0 : 0)),
    ...rentLines.map((l) => (offer && offer.applies_to !== 'sale' ? l.rentPaise || 0 : 0))]);
  lines.forEach((l, i) => { l.discountPaise = share[i]; });
  rentLines.forEach((l, i) => { l.discountPaise = share[lines.length + i]; });
  const total = subtotal + rent - discountPaise + deposit + delivery;
  const pins = Array.isArray(settings.shop_pincodes) ? settings.shop_pincodes : [];
  const pincodeOk = pincode == null || pincode === '' ? null : validPincode(pincode) && inJammuKashmir(pincode) && (!pins.length || pins.includes(String(pincode)));
  const allOk = lines.length + rentLines.length > 0 && [...lines, ...rentLines].every((l) => l.ok);
  const mode = razorpay.configured() && settings.shop_delivery_charge !== null && !rentLines.length && total <= MAX_ORDER_PAISE && lines.every((l) => isBuyable(l.row)) ? 'online' : 'confirm';
  const overLimit = total > MAX_CONFIRM_PAISE;
  // What staff still have to say on the call
  const open = {
    price: lines.some((l) => l.ok && l.unitPaise === null),
    deposit: rentLines.some((l) => l.ok && l.depositPaise === null),
    delivery: mode === 'confirm' && settings.shop_delivery_charge === null,
  };
  return {
    mode, open, lines, rentLines, rentPaise: rent, depositPaise: deposit, offer, codeError, discountPaise, subtotalPaise: subtotal, deliveryPaise: delivery, totalPaise: total, pincodeOk, overLimit,
    canOrder: allOk && !overLimit && settings.shop_open === true && pincodeOk !== false,
  };
}

const publicQuote = (q) => ({
  mode: q.mode, open: q.open,
  items: q.lines.map(({ row, ...l }) => l),
  rentals: q.rentLines.map(({ row, ...l }) => l),
  rentPaise: q.rentPaise, depositPaise: q.depositPaise,
  subtotalPaise: q.subtotalPaise, discountPaise: q.discountPaise, deliveryPaise: q.deliveryPaise, totalPaise: q.totalPaise,
  offer: offers.publicOffer(q.offer), codeError: q.codeError,
  pincodeOk: q.pincodeOk, overLimit: q.overLimit, canOrder: q.canOrder,
});

/** The buyer's own unpaid order, proven by its secret token, or null. */
async function ownPendingOrder(prev) {
  const id = str(prev && prev.orderId, 20);
  if (!id) return null;
  const [o] = await rowsOf(`SELECT * FROM medico_orders WHERE id = $1`, [id]);
  return o && razorpay.safeEqual(o.token_hash, sha256(String(prev.token || ''))) && o.status === 'pending_payment' ? o : null;
}

/** Stock the buyer's own unpaid order holds: a quote must not call that "sold out" to the person holding it. */
async function heldByBuyer(o) {
  if (!o || o.stock_released_at) return new Map();
  const rows = await rowsOf(`SELECT product_id, sum(qty)::int AS q FROM medico_order_items WHERE order_id = $1 GROUP BY product_id`, [o.id]);
  return new Map(rows.map((r) => [r.product_id, r.q]));
}

/** The products and rentals of a request, checked. Either may be empty, not both. */
function readCart(body) {
  const rentals = cleanRentals(body.rentals);
  const none = rentals.data && rentals.data.length && Array.isArray(body.items) && !body.items.length;
  const items = none ? { data: [] } : cleanItems(body.items);
  if (rentals.error || items.error) throw fail(400, 'bad_items', rentals.error || items.error);
  return { items: items.data, rentals: rentals.data };
}

async function quote(body) {
  const cart = readCart(body);
  await withTimeout(releaseExpired({ limit: 5 }), SWEEP_MS).catch(() => {});
  const settings = await getSettings();
  const own = await ownPendingOrder(body.replaces);
  const q = await priceCart(cart, body.pincode, settings, { held: await heldByBuyer(own), code: body.code, skipOrder: own ? own.id : '' });
  return { ...publicQuote(q), shopOpen: settings.shop_open === true };
}

// ---------- Release a hold (exactly once) ----------

/**
 * Give an order's reserved stock back, once. One statement: the status flip and the restock
 * share a snapshot, and the flip only matches while stock_released_at is still null, so a second
 * run (or a concurrent one) matches nothing and restocks nothing. Returns true if it released.
 */
async function releaseHold(orderId, status = 'expired') {
  const rows = await rowsOf(
    `WITH o AS (
       UPDATE medico_orders SET status = $2, stock_released_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'pending_payment' AND stock_released_at IS NULL RETURNING id
     ), r AS (
       UPDATE medico_products p SET stock_qty = p.stock_qty + s.q, updated_at = now()
         FROM (SELECT product_id, sum(qty)::int AS q FROM medico_order_items
                WHERE order_id = $1 AND EXISTS (SELECT 1 FROM o) GROUP BY product_id) s
        WHERE p.id = s.product_id RETURNING p.id AS id, s.q AS q
     ), m AS (
       INSERT INTO medico_stock_moves (product_id, change, reason, order_id)
       SELECT id, q, $3, $1 FROM r
     )
     SELECT id FROM o`,
    [orderId, status, status === 'expired' ? 'hold_expired' : 'hold_cancelled']
  );
  return rows.length === 1;
}

/**
 * Release holds past their time. A hold is released only after Razorpay confirms it has no
 * captured or authorized payment for the order; a captured one completes the order instead.
 * If Razorpay cannot be reached, the hold is left alone for the next run.
 */
async function releaseExpired({ limit = 20 } = {}) {
  const due = await rowsOf(
    `SELECT id, razorpay_order_id FROM medico_orders
      WHERE status = 'pending_payment' AND stock_released_at IS NULL AND hold_expires_at < now()
      ORDER BY hold_expires_at LIMIT $1`,
    [limit]
  );
  const out = { checked: due.length, released: 0, completed: 0, deferred: 0 };
  for (const o of due) {
    try {
      if (!o.razorpay_order_id) {
        if (await releaseHold(o.id, 'expired')) out.released += 1;
        continue;
      }
      if (!razorpay.configured()) { out.deferred += 1; continue; }
      const payments = await razorpay.client().fetchOrderPayments(o.razorpay_order_id);
      const captured = payments.find((p) => p.status === 'captured');
      if (captured) {
        await applyPayment({ razorpayOrderId: o.razorpay_order_id, payment: captured });
        out.completed += 1;
      } else if (payments.some((p) => p.status === 'authorized')) {
        out.deferred += 1; // money may still land; do not free the stock yet
      } else if (await releaseHold(o.id, 'expired')) {
        out.released += 1;
      }
    } catch (err) {
      out.deferred += 1;
      console.error('[shop] release failed for an order:', err.message);
    }
  }
  return out;
}

// ---------- Create an order ----------

async function createRazorpayOrder(order) {
  const rzp = await razorpay.client().createOrder({
    amount: order.total_paise, currency: 'INR', receipt: order.id, notes: { order_id: order.id },
    // Do not depend on the capture setting in the Razorpay dashboard
    payment: { capture: 'automatic', capture_options: { automatic_expiry_period: 12, manual_expiry_period: 7200, refund_speed: 'normal' } },
  });
  const rows = await rowsOf(
    `UPDATE medico_orders SET razorpay_order_id = $2, updated_at = now()
      WHERE id = $1 AND razorpay_order_id IS NULL RETURNING razorpay_order_id`,
    [order.id, rzp.id]
  );
  if (rows[0]) return rows[0].razorpay_order_id;
  // A simultaneous request with the same key saved its Razorpay order first: pay that one, never the unsaved one
  const [saved] = await rowsOf(`SELECT razorpay_order_id FROM medico_orders WHERE id = $1`, [order.id]);
  return saved.razorpay_order_id;
}

async function orderReply(order, token) {
  let rid = order.razorpay_order_id;
  if (!rid) rid = await createRazorpayOrder(order);
  return { orderId: order.id, token, razorpayOrderId: rid, amountPaise: order.total_paise, keyId: razorpay.config().keyId };
}

const isDivByZero = (e) => e && (e.code === '22012' || /division by zero/i.test(e.message || ''));
const isUnique = (e) => e && (e.code === '23505' || /duplicate key|unique constraint/i.test(e.message || ''));

/**
 * Reserve one line, guarded in SQL: stock, visibility, sale flag and the price the buyer saw must all still hold.
 * If no row matches, 1 / count(*) divides by zero and the whole surrounding transaction is rolled back.
 */
function reserveStatement(productId, qty, price, orderId) {
  return [
    `WITH r AS (
       UPDATE medico_products SET stock_qty = stock_qty - $2, updated_at = now()
        WHERE id = $1 AND is_visible = TRUE AND sale_enabled = TRUE AND stock_qty >= $2 AND price = $3::numeric
        RETURNING id
     ), m AS (
       INSERT INTO medico_stock_moves (product_id, change, reason, order_id) SELECT id, -$2::int, 'order_hold', $4 FROM r
     )
     SELECT (1 / count(*))::int AS ok FROM r`,
    [productId, qty, price, orderId],
  ];
}

/** For an order to confirm: the product is still offered at the price the buyer saw (or still has none), and not sold out. */
/** Lock the row, so two buyers of the last unit take turns. */
const lockProduct = (id) => [`SELECT id FROM medico_products WHERE id = $1 FOR UPDATE`, [id]];
/**
 * Take counted stock for an order that staff approve. A product that is not counted is left alone, and an order that
 * already holds its units takes no more. Too little stock stops the whole transaction. Run lockProduct first.
 */
const takeStock = (productId, qty, orderId) => [
  `WITH held AS (SELECT COALESCE(sum(change), 0) AS n FROM medico_stock_moves WHERE order_id = $3 AND product_id = $1),
        u AS (UPDATE medico_products SET stock_qty = stock_qty - $2::int, updated_at = now() WHERE id = $1 AND stock_qty >= $2::int AND (SELECT n FROM held) = 0 RETURNING id),
        m AS (INSERT INTO medico_stock_moves (product_id, change, reason, order_id) SELECT id, -$2::int, 'order_hold', $3 FROM u)
   SELECT 1 / (CASE WHEN EXISTS (SELECT 1 FROM u) OR (SELECT n FROM held) < 0 OR NOT EXISTS (SELECT 1 FROM medico_products WHERE id = $1 AND stock_qty IS NOT NULL) THEN 1 ELSE 0 END) AS ok`,
  [productId, qty, orderId],
];

const stillThere = (l) => [
  `SELECT (1 / count(*))::int AS ok FROM medico_products
    WHERE id = $1 AND is_visible AND price IS NOT DISTINCT FROM $2::numeric AND (stock_qty IS NULL OR stock_qty >= $3)`,
  [l.id, l.row.price === null ? null : String(l.row.price), l.qty],
];

async function createOrder(body, ipHash) {
  const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw fail(400, 'bad_key', 'A request key of 8 to 80 letters, numbers, - or _ is required.');

  // Same key twice returns the same order, with the same link token.
  const existing = await findByKey(key);
  if (existing) return replay(existing);

  const mode = body.mode === 'confirm' ? 'confirm' : 'online';
  if (mode === 'online') razorpay.config(); // fail early with payments_unavailable if keys are missing or the mode is wrong
  const cart = readCart(body);
  const { error: be, data: buyer } = validateBuyer(body.buyer, body.address, body.buyerGstin);
  if (be) throw fail(400, 'bad_buyer', be);
  const consent = readConsent(body.consent);
  if (!consent.data) throw fail(400, 'consent_required', 'Please tick the box to agree to how we use your details.');
  const expected = Number(body.expectedTotalPaise);
  if (!Number.isInteger(expected)) throw fail(400, 'bad_total', 'The expected total is missing.');

  await withTimeout(releaseExpired({ limit: 5 }), SWEEP_MS).catch(() => {});
  const settings = await getSettings();
  if (settings.shop_open !== true) throw fail(503, 'shop_closed', 'The shop is not taking orders right now. Please call us or send an enquiry.');

  await replaceOwnOrder(body.replaces);
  await enforceLimits(buyer.phone, ipHash);

  const q = await priceCart(cart, buyer.pincode, settings, { code: body.code });
  const bad = [...q.lines, ...q.rentLines].find((l) => !l.ok);
  if (bad) throw fail(409, 'item_unavailable', bad.message || 'One or more items cannot be ordered right now.', { quote: publicQuote(q) });
  if (q.overLimit) throw fail(409, 'over_limit', 'This order is too large to place online. Please call us.', { quote: publicQuote(q) });
  // The buyer agreed either to pay now or to be called first. Never switch that without showing them.
  if (q.mode !== mode) throw fail(409, 'mode_changed', 'How this order is paid has changed. Please check it and try again.', { quote: publicQuote(q) });
  if (q.pincodeOk === false) throw fail(409, 'pincode_unserviceable', 'Sorry, we do not deliver to this PIN code. We deliver within Jammu and Kashmir only.');
  if (q.totalPaise !== expected) {
    throw fail(409, 'price_changed', 'The total has changed. Please check the new total.', { newTotalPaise: q.totalPaise, quote: publicQuote(q) });
  }

  const id = newOrderId();
  const token = tokenFor(id, key);
  const goodsDiscount = q.lines.reduce((n, l) => n + l.discountPaise, 0);
  const goodsTotal = q.subtotalPaise - goodsDiscount + q.deliveryPaise; // rent and deposits are kept on the rental rows
  const label = offers.labelOf(q.offer);
  const stmts = [...offers.guard(q.offer), [
    `INSERT INTO medico_orders (id, token_hash, buyer_name, buyer_phone, buyer_email, address_line1, address_line2,
       city, state, pincode, buyer_gstin, subtotal_paise, delivery_paise, total_paise, idempotency_key, hold_expires_at,
       consent_at, marketing_consent, notes, discount_paise, offer_id, offer_label, status, to_confirm)
     VALUES ($1,$2,$3,$4,NULLIF($5,''),$6,NULLIF($7,''),$8,$9,$10,NULLIF($11,''),$12,$13,$14,$15,
       CASE WHEN $22 THEN NULL ELSE now() + ($16 || ' minutes')::interval END, now(), $17, $18, $19, $20, $21, CASE WHEN $22 THEN 'placed' ELSE 'pending_payment' END, $22::boolean)`,
    [id, sha256(token), buyer.name, buyer.phone, buyer.email, buyer.line1, buyer.line2, buyer.city, buyer.state, buyer.pincode,
      buyer.gstin, q.subtotalPaise, q.deliveryPaise, goodsTotal, key, String(HOLD_MINUTES), consent.marketing, `ip=${ipHash}`,
      goodsDiscount, q.offer ? q.offer.id : null, label, mode === 'confirm'],
  ]];
  // Every order takes its units at once, so the last one cannot be sold twice. Declining or cancelling puts them back.
  // Always in the same product order, so two carts can never wait for each other. A miss rolls everything back.
  for (const l of [...q.lines].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (mode === 'online') stmts.push(reserveStatement(l.id, l.qty, String(l.row.price), id));
    else stmts.push(lockProduct(l.id), stillThere(l), takeStock(l.id, l.qty, id));
    stmts.push([
      `INSERT INTO medico_order_items (order_id, product_id, title, sku, hsn, gst_rate, unit_price_paise, qty, discount_paise)
       SELECT $1, id, title, sku, hsn, gst_rate, $3, $4, $5 FROM medico_products WHERE id = $2`,
      [id, l.id, l.unitPaise, l.qty, l.discountPaise],
    ]);
  }
  for (const l of q.rentLines) stmts.push(insertRental(l, { orderId: id, buyer, discountPaise: l.discountPaise, offerLabel: l.discountPaise ? label : null }));
  try {
    await transaction(stmts);
  } catch (err) {
    if (isDivByZero(err)) {
      const fresh = await priceCart(cart, buyer.pincode, await getSettings(), { code: body.code });
      // Everything can still be bought, so it was the offer that changed or ran out
      if (fresh.canOrder && fresh.totalPaise !== q.totalPaise) {
        throw fail(409, 'price_changed', 'The offer has changed. Please check the new total.', { newTotalPaise: fresh.totalPaise, quote: publicQuote(fresh) });
      }
      throw fail(409, 'stock_changed', 'Someone else just bought the last unit, or the price changed. Please review your cart.', { quote: publicQuote(fresh) });
    }
    if (isUnique(err)) {
      const again = await findByKey(key);
      if (again) return replay(again);
    }
    throw err;
  }

  const [order] = await rowsOf(`SELECT * FROM medico_orders WHERE id = $1`, [id]);
  if (mode === 'confirm') {
    await mail.orderPlaced(id);
    return { orderId: id, token, status: 'placed', amountPaise: q.totalPaise };
  }
  try {
    return await orderReply(order, token);
  } catch (err) {
    // No Razorpay order, so no payment is possible: give the stock back.
    await releaseHold(id, 'cancelled').catch(() => {});
    if (err.status === 503) throw err;
    console.error('[shop] razorpay order failed:', err.message);
    throw fail(502, 'payments_unavailable', 'Payments are not available right now. Please try again shortly.');
  }
}

/**
 * A buyer who closed the payment window and changed something must not be blocked by their own first hold.
 * The order's secret token proves it is theirs. It is only released when Razorpay shows no money on it.
 */
async function replaceOwnOrder(prev) {
  const o = await ownPendingOrder(prev);
  if (!o) return;
  let payments = [];
  if (o.razorpay_order_id) {
    try { payments = await razorpay.client().fetchOrderPayments(o.razorpay_order_id); } catch { return; } // unknown: keep the hold
  }
  const captured = payments.find((p) => p.status === 'captured');
  if (captured) await applyPayment({ razorpayOrderId: o.razorpay_order_id, payment: captured });
  if (captured || payments.some((p) => p.status === 'authorized')) {
    throw fail(409, 'already_paid', 'Your earlier payment went through or is being confirmed. Please do not pay again.');
  }
  await releaseHold(o.id, 'cancelled');
}

async function findByKey(key) {
  const [o] = await rowsOf(`SELECT * FROM medico_orders WHERE idempotency_key = $1`, [key]);
  return o || null;
}

/** A repeated key returns the same order and the same token. An order that is no longer open cannot be paid again. */
async function replay(order) {
  const token = tokenFor(order.id, order.idempotency_key);
  if (order.status !== 'pending_payment') {
    return { orderId: order.id, token, status: order.status, razorpayOrderId: order.razorpay_order_id, amountPaise: order.total_paise, replay: true };
  }
  return { ...(await orderReply(order, token)), replay: true };
}

async function enforceLimits(phone, ip) {
  const [p] = await rowsOf(
    `SELECT
       count(*) FILTER (WHERE buyer_phone = $1 AND status = 'pending_payment' AND stock_released_at IS NULL)::int AS phone_open,
       count(*) FILTER (WHERE notes = $2 AND status = 'pending_payment' AND stock_released_at IS NULL)::int AS ip_open,
       count(*) FILTER (WHERE (buyer_phone = $1 OR notes = $2) AND created_at > now() - interval '1 hour')::int AS recent,
       count(*) FILTER (WHERE buyer_phone = $1 AND status = 'placed')::int AS phone_placed,
       count(*) FILTER (WHERE notes = $2 AND status = 'placed')::int AS ip_placed
     FROM medico_orders WHERE created_at > now() - interval '1 day' AND (buyer_phone = $1 OR notes = $2)`,
    [phone, `ip=${ip}`]
  );
  if (p.phone_open >= PENDING_PER_PHONE || p.ip_open >= PENDING_PER_IP || p.recent >= CREATED_PER_HOUR) {
    throw fail(429, 'too_many_orders', 'You have unpaid orders waiting. Please finish or wait for them to expire, or call us.');
  }
  if (p.phone_placed >= PLACED_PER_PHONE || p.ip_placed >= PLACED_PER_IP) {
    throw fail(429, 'too_many_requests', 'You already have orders waiting for our call. Please wait for it, or call us.');
  }
}

// ---------- Payments ----------

/**
 * Apply a Razorpay payment entity to our order. Called by the browser callback, the webhook and the
 * expiry sweep, so it must be safe to run any number of times in any order.
 */
async function applyPayment({ razorpayOrderId, payment }) {
  const [order] = await rowsOf(`SELECT * FROM medico_orders WHERE razorpay_order_id = $1`, [razorpayOrderId]);
  if (!order) return { status: 'unknown_order' };
  if (payment.order_id !== razorpayOrderId || payment.currency !== 'INR' || Number(payment.amount) !== order.total_paise) {
    console.error('[shop] payment does not match its order; not applied', order.id);
    await rowsOf(
      `INSERT INTO medico_payments (razorpay_payment_id, order_id, amount_paise, currency, status, method)
       VALUES ($1,$2,$3,'INR','mismatch',$4) ON CONFLICT (razorpay_payment_id) DO NOTHING`,
      [payment.id, order.id, Math.max(0, Math.min(Number(payment.amount) || 0, 2147483647)), payment.method || null]
    );
    return { status: 'mismatch' };
  }
  await rowsOf(
    `INSERT INTO medico_payments (razorpay_payment_id, order_id, amount_paise, currency, status, method, refunded_paise)
     VALUES ($1,$2,$3,'INR',$4,$5,$6)
     ON CONFLICT (razorpay_payment_id) DO UPDATE SET
       status = CASE WHEN medico_payments.status = 'refunded' THEN 'refunded'
                     WHEN medico_payments.status IN ('captured','refunded') AND EXCLUDED.status IN ('created','authorized','failed')
                     THEN medico_payments.status ELSE EXCLUDED.status END,
       method = COALESCE(EXCLUDED.method, medico_payments.method),
       refunded_paise = GREATEST(medico_payments.refunded_paise, EXCLUDED.refunded_paise),
       updated_at = now()`,
    [payment.id, order.id, order.total_paise, payment.status, payment.method || null, Number(payment.amount_refunded) || 0]
  );
  if (payment.status !== 'captured') return { status: order.status, payment: payment.status };

  await transaction([
    // Normal case: the hold is still ours, so the order just becomes paid.
    [`UPDATE medico_orders SET status = 'paid', paid_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'pending_payment' AND stock_released_at IS NULL`, [order.id]],
    // Late payment: the stock was given back. Take it again if every line is still available, else refund_due.
    [`WITH o AS (
        SELECT id FROM medico_orders WHERE id = $1 AND status IN ('expired','cancelled') AND stock_released_at IS NOT NULL FOR UPDATE
      ), need AS (
        SELECT product_id, sum(qty)::int AS q FROM medico_order_items WHERE order_id = $1 AND EXISTS (SELECT 1 FROM o) GROUP BY product_id
      ), locked AS (
        SELECT p.id, p.stock_qty, n.q FROM medico_products p JOIN need n ON n.product_id = p.id FOR UPDATE OF p
      ), ok AS (
        SELECT (SELECT count(*) FROM locked WHERE stock_qty IS NOT NULL AND stock_qty >= q) = (SELECT count(*) FROM need)
               AND (SELECT count(*) FROM need) > 0 AS yes
      ), dec AS (
        UPDATE medico_products p SET stock_qty = p.stock_qty - l.q, updated_at = now()
          FROM locked l WHERE p.id = l.id AND (SELECT yes FROM ok) RETURNING p.id AS id, l.q AS q
      ), mv AS (
        INSERT INTO medico_stock_moves (product_id, change, reason, order_id) SELECT id, -q, 'late_payment_retake', $1 FROM dec
      )
      UPDATE medico_orders SET
        status = CASE WHEN (SELECT yes FROM ok) THEN 'paid' ELSE 'refund_due' END,
        stock_released_at = CASE WHEN (SELECT yes FROM ok) THEN NULL ELSE stock_released_at END,
        paid_at = now(), updated_at = now()
      WHERE id IN (SELECT id FROM o)`, [order.id]],
    // A second captured payment on an order that is already settled needs a manual refund; flag it once.
    [`UPDATE medico_orders SET notes = COALESCE(notes || E'\\n', '') || $2, updated_at = now()
       WHERE id = $1 AND status IN ('paid','packed','shipped','delivered')
         AND EXISTS (SELECT 1 FROM medico_payments WHERE order_id = $1 AND status = 'captured' AND razorpay_payment_id <> $3
                      AND (SELECT count(*) FROM medico_payments WHERE order_id = $1 AND status = 'captured') > 1)
         AND COALESCE(notes, '') NOT LIKE '%' || $3 || '%'`,
      [order.id, `Extra captured payment ${payment.id}: refund needed`, payment.id]],
  ]);
  const [after] = await rowsOf(`SELECT status FROM medico_orders WHERE id = $1`, [order.id]);
  if (after.status === 'refund_due') console.error('[shop] ALERT: payment arrived after stock ran out; order needs a refund', order.id);
  if (!order.paid_at) await mail.orderPaid(order.id); // the first time money lands on this order
  return { status: after.status, payment: 'captured' };
}

/** Browser callback: check the signature, then ask Razorpay for the truth before marking anything paid. */
async function verifyPayment(body) {
  const orderId = String(body.razorpay_order_id || '');
  const paymentId = String(body.razorpay_payment_id || '');
  const signature = String(body.razorpay_signature || '');
  if (!razorpay.verifyCheckoutSignature({ orderId, paymentId, signature })) throw fail(400, 'bad_signature', 'The payment could not be verified.');
  const [order] = await rowsOf(`SELECT id FROM medico_orders WHERE razorpay_order_id = $1`, [orderId]);
  if (!order) throw fail(404, 'not_found', 'Order not found.');
  const payment = await razorpay.client().fetchPayment(paymentId);
  const r = await applyPayment({ razorpayOrderId: orderId, payment });
  if (r.status === 'mismatch') throw fail(409, 'amount_mismatch', 'The payment does not match the order. Please contact us.');
  if (payment.status === 'failed') return { status: 'failed' };
  if (payment.status !== 'captured') return { status: 'processing' };
  return { status: r.status };
}

// ---------- Webhook ----------

async function handleWebhook(raw, headers) {
  if (!razorpay.verifyWebhookSignature(raw, headers['x-razorpay-signature'])) throw fail(400, 'bad_signature', 'Bad signature.');
  let evt;
  try { evt = JSON.parse(raw); } catch { throw fail(400, 'bad_json', 'Bad body.'); }
  const eventId = String(headers['x-razorpay-event-id'] || sha256(raw)).slice(0, 80);
  const name = String(evt.event || '').slice(0, 60);

  const fresh = await rowsOf(
    `INSERT INTO medico_webhook_events (id, event) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING RETURNING id`, [eventId, name]
  );
  if (!fresh.length) {
    const [seen] = await rowsOf(`SELECT processed_at FROM medico_webhook_events WHERE id = $1`, [eventId]);
    if (seen && seen.processed_at) return { duplicate: true };
    // stored earlier but not finished (crash or Razorpay error): process it again; handlers are idempotent
  }

  const pay = evt.payload && evt.payload.payment && evt.payload.payment.entity;
  if (['payment.captured', 'payment.authorized', 'payment.failed', 'order.paid'].includes(name) && pay) {
    await applyPayment({ razorpayOrderId: pay.order_id, payment: pay });
  } else if (name === 'refund.processed') {
    const paymentId = evt.payload.refund && evt.payload.refund.entity && evt.payload.refund.entity.payment_id;
    if (paymentId) await syncRefund(paymentId);
  } else if (name.startsWith('payment.dispute.')) {
    const d = evt.payload.dispute && evt.payload.dispute.entity;
    const paymentId = (d && d.payment_id) || (pay && pay.id);
    if (paymentId) await noteDispute(paymentId, name);
  }
  await rowsOf(`UPDATE medico_webhook_events SET processed_at = now() WHERE id = $1`, [eventId]);
  return { ok: true };
}

/** Take the absolute refunded amount from Razorpay, so repeats and reordering cannot double count. */
async function syncRefund(paymentId) {
  const p = await razorpay.client().fetchPayment(paymentId);
  const refunded = Number(p.amount_refunded) || 0;
  const rows = await rowsOf(
    `UPDATE medico_payments SET refunded_paise = LEAST(amount_paise, GREATEST(refunded_paise, $2)),
        status = CASE WHEN $2 >= amount_paise THEN 'refunded' ELSE status END, updated_at = now()
      WHERE razorpay_payment_id = $1 RETURNING order_id, amount_paise`,
    [paymentId, refunded]
  );
  if (rows[0] && refunded >= rows[0].amount_paise) {
    await rowsOf(
      `UPDATE medico_orders SET status = 'refunded', updated_at = now()
        WHERE id = $1 AND status IN ('paid','packed','shipped','delivered','refund_due')`, [rows[0].order_id]
    );
  }
}

async function noteDispute(paymentId, eventName) {
  const rows = await rowsOf(`SELECT order_id FROM medico_payments WHERE razorpay_payment_id = $1`, [paymentId]);
  if (!rows[0]) return;
  const line = `${eventName} for payment ${paymentId}`;
  await rowsOf(
    `UPDATE medico_orders SET notes = COALESCE(notes || E'\\n', '') || $2, updated_at = now()
      WHERE id = $1 AND COALESCE(notes, '') NOT LIKE '%' || $2 || '%'`, [rows[0].order_id, line]
  );
  console.error('[shop] ALERT: payment dispute activity', rows[0].order_id, eventName);
}

// ---------- Read an order ----------

/** A buyer whose browser never reported the payment is waiting on this page: ask Razorpay instead of relying on the webhook alone. */
const lastAsked = new Map(); // shortcut: per server instance; move to the database if order pages ever cause too many Razorpay calls
async function settleIfPaid(o) {
  if (o.status !== 'pending_payment' || !o.razorpay_order_id || !razorpay.configured()) return false;
  if (Date.now() - (lastAsked.get(o.id) || 0) < RECHECK_MS) return false;
  if (lastAsked.size > 500) lastAsked.clear();
  lastAsked.set(o.id, Date.now());
  const captured = (await razorpay.client().fetchOrderPayments(o.razorpay_order_id)).find((p) => p.status === 'captured');
  if (!captured) return false;
  await applyPayment({ razorpayOrderId: o.razorpay_order_id, payment: captured });
  return true;
}

async function getOrder(id, token) {
  let [o] = await rowsOf(`SELECT * FROM medico_orders WHERE id = $1`, [String(id || '').slice(0, 20)]);
  const given = sha256(String(token || ''));
  if (!o || !razorpay.safeEqual(o.token_hash, given)) throw fail(404, 'not_found', 'Order not found.');
  if (await withTimeout(settleIfPaid(o), SWEEP_MS * 2).catch(() => false)) [o] = await rowsOf(`SELECT * FROM medico_orders WHERE id = $1`, [o.id]);
  const [items, rentals] = await Promise.all([
    rowsOf(`SELECT product_id, title, sku, unit_price_paise, qty FROM medico_order_items WHERE order_id = $1 ORDER BY id`, [o.id]),
    rowsOf(`SELECT r.product_id, p.title, r.status, to_char(r.from_date, 'YYYY-MM-DD') AS from_date, to_char(r.to_date, 'YYYY-MM-DD') AS to_date, r.qty, r.rent_paise, r.deposit_paise, r.discount_paise
              FROM medico_rental_requests r LEFT JOIN medico_products p ON p.id = r.product_id WHERE r.order_id = $1 ORDER BY r.from_date, r.id`, [o.id]),
  ]);
  const { shop_delivery_charge: charge } = await getSettings();
  const sum = (k) => rentals.reduce((n, r) => n + (r[k] || 0), 0);
  return {
    order: {
      id: o.id, status: o.status, createdAt: o.created_at, paidAt: o.paid_at, holdExpiresAt: o.status === 'pending_payment' ? o.hold_expires_at : null,
      toConfirm: o.to_confirm, paidVia: o.paid_via, approved: Boolean(o.approved_at), declineReason: o.decline_reason,
      subtotalPaise: o.subtotal_paise, rentPaise: sum('rent_paise'), depositPaise: sum('deposit_paise'), discountPaise: o.discount_paise + sum('discount_paise'), offerLabel: o.offer_label,
      deliveryPaise: o.delivery_paise, totalPaise: o.total_paise + sum('rent_paise') + sum('deposit_paise') - sum('discount_paise'),
      open: { price: items.some((i) => i.unit_price_paise === null), deposit: rentals.some((r) => r.deposit_paise === null), delivery: o.status === 'placed' && charge === null },
      rentals: rentals.map((r) => ({ productId: r.product_id, title: r.title, status: r.status, from: r.from_date, to: r.to_date, qty: r.qty, rentPaise: r.rent_paise, depositPaise: r.deposit_paise })),
      buyerName: o.buyer_name, city: o.city, state: o.state, pincode: o.pincode,
      courier: o.courier, trackingNumber: o.tracking_number, invoiceNumber: o.invoice_number,
      items: items.map((i) => ({ productId: i.product_id, title: i.title, sku: i.sku, unitPaise: i.unit_price_paise, qty: i.qty })),
    },
  };
}

module.exports = {
  quote, createOrder, verifyPayment, handleWebhook, getOrder, applyPayment, releaseHold, releaseExpired,
  fail, reserveStatement, lockProduct, takeStock, HOLD_MINUTES, MAX_ORDER_PAISE,
};
