/**
 * Shop API tests: orders, stock holds, Razorpay (fake), webhooks, rentals.
 * In-memory PGlite and a fake Razorpay client. No network, no .env, no Neon.
 *   node scripts/shop-api-test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const Module = require('module');
const { Readable } = require('stream');

process.env.MEDICO_LOCAL_DB = '1';
process.env.MEDICO_LOCAL_DB_DIR = 'memory';
process.env.DATABASE_URL = 'postgres://user:pass@neon.invalid/db';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fakefakefake';
process.env.RAZORPAY_KEY_SECRET = 'fake_key_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'fake_webhook_secret';
delete process.env.RAZORPAY_MODE;

// No network, no Neon driver.
let networkCalls = 0;
globalThis.fetch = () => { networkCalls += 1; throw new Error('network call in a test'); };
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === '@neondatabase/serverless') throw new Error('Neon driver loaded in local mode');
  return origLoad.call(this, request, ...rest);
};

const db = require('../api/_lib/db');
const { setup } = require('./db-setup');
const { saveSettings } = require('../api/_lib/settings');
const rz = require('../api/_lib/shop-razorpay');
const orders = require('../api/_lib/shop-orders');
const rental = require('../api/_lib/shop-rental');
const { validEmail, validName } = require('../api/_lib/shop-validate');
const mail = require('../api/_lib/shop-mail');
const offers = require('../api/_lib/offers');
const shopApi = require('../api/shop');
const shopWebhook = require('../api/shop-webhook');
const { CSP } = require('../api/_lib/headers');

// ---------- fake Razorpay ----------
const fake = {
  orders: new Map(), payments: new Map(), n: 0, down: false,
  async createOrder(o) {
    if (this.down) throw new Error('razorpay down');
    const id = `order_F${++this.n}`;
    this.orders.set(id, { id, ...o });
    return { id, amount: o.amount, currency: o.currency };
  },
  async fetchPayment(id) { if (!this.payments.has(id)) throw new Error('no such payment'); return { ...this.payments.get(id) }; },
  async fetchOrderPayments(orderId) { if (this.down) throw new Error('razorpay down'); return [...this.payments.values()].filter((p) => p.order_id === orderId).map((p) => ({ ...p })); },
  /** Pretend the customer paid on Razorpay's page. */
  pay(orderId, over = {}) {
    const o = this.orders.get(orderId);
    const p = { id: `pay_F${++this.n}`, order_id: orderId, amount: o.amount, currency: 'INR', status: 'captured', method: 'upi', amount_refunded: 0, ...over };
    this.payments.set(p.id, p);
    return p;
  },
};
rz.setClient(fake);

const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const checkoutSig = (orderId, payId) => sign(process.env.RAZORPAY_KEY_SECRET, `${orderId}|${payId}`);

let evtN = 0;
function webhook(event, payload, { secret = process.env.RAZORPAY_WEBHOOK_SECRET, id } = {}) {
  const raw = JSON.stringify({ event, payload });
  return { raw, headers: { 'x-razorpay-signature': sign(secret, raw), 'x-razorpay-event-id': id || `evt_${++evtN}` } };
}
const payEvt = (event, p, o) => webhook(event, { payment: { entity: p } }, o);

// ---------- helpers ----------
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 6).join('\n       ')}`); }
}
const rejectsWith = async (p, code) => {
  try { await p; } catch (e) { assert.strictEqual(e.code, code, `expected code ${code}, got ${e.code}: ${e.message}`); return e; }
  assert.fail(`expected rejection ${code}`);
};

let seq = 0;
const nextIp = () => `ip-${++seq}`;
const nextPhone = () => `9${String(812340000 + (++seq)).padStart(9, '0')}`;
const addr = { line1: '12 Test Road, Shergarhi', city: 'Srinagar', state: 'Jammu and Kashmir', pincode: '190008' };

async function addProduct(id, { price = 1499, stock = 5, sale = true, gst = 12, origin = 'India', rent } = {}) {
  await db.query(
    `INSERT INTO medico_products (id, title, price, sale_enabled, stock_qty, gst_rate, country_of_origin, sku, hsn,
       rental_enabled, rent_per_day, rental_deposit, rental_units)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'9018',$9,$10,$11,$12)`,
    [id, `Product ${id}`, price, sale, stock, gst, origin, `SKU-${id}`, Boolean(rent), rent ? rent.perDay : null, rent ? rent.deposit : null, rent ? rent.units : null]
  );
}
const stockOf = async (id) => (await db.query(`SELECT stock_qty FROM medico_products WHERE id = $1`, [id]))[0].stock_qty;
const orderRow = async (id) => (await db.query(`SELECT * FROM medico_orders WHERE id = $1`, [id]))[0];
const movesSum = async (id) => (await db.query(`SELECT COALESCE(sum(change),0)::int AS s, count(*)::int AS n FROM medico_stock_moves WHERE product_id = $1`, [id]))[0];

/** Quote then order, like the browser does. */
async function place(items, o = {}) {
  const q = await orders.quote({ items, code: o.code });
  return orders.createOrder({
    items, code: o.code, buyer: { name: 'Test Buyer', phone: o.phone || nextPhone(), email: '' }, address: addr,
    expectedTotalPaise: o.expected ?? q.totalPaise, idempotencyKey: o.key || `key-${crypto.randomBytes(6).toString('hex')}`,
    consent: true, buyerGstin: o.gstin,
  }, o.ip || nextIp());
}
const expire = (id) => db.query(`UPDATE medico_orders SET hold_expires_at = now() - interval '1 minute' WHERE id = $1`, [id]);

function mockRes() {
  const r = { statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, end(b) { this.body = b; } };
  return r;
}
/** Drive api/shop.js like the platform does. `raw` is delivered as a stream (bodyParser off). */
async function http(method, url, raw, headers = {}) {
  if (url === '/api/shop/webhook') {
    const r = await shopWebhook.POST(new Request(`http://x${url}`, { method, body: raw, headers }));
    return { status: r.status, json: await r.json(), headers: Object.fromEntries(r.headers) };
  }
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  Object.assign(req, { method, url, headers: { 'user-agent': 'Mozilla/5.0 test', 'content-type': 'application/json', ...headers } });
  const res = mockRes();
  await shopApi(req, res);
  return { status: res.statusCode, json: JSON.parse(res.body || '{}'), headers: res.headers };
}

(async () => {
  await setup();
  await saveSettings({ shop_delivery_charge: 0, shop_open: true });

  await test('route table: unknown route 404, GET on a POST route 405, order needs a token', async () => {
    assert.strictEqual((await http('POST', '/api/shop/nope', '{}')).status, 404);
    assert.strictEqual((await http('GET', '/api/shop/quote')).status, 405);
    const r = await http('GET', '/api/shop/order?id=MDNOPE&t=x');
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.json.success, false);
  });

  await test('CSP allows Razorpay checkout, frame and API hosts', async () => {
    for (const host of ['https://checkout.razorpay.com', 'https://api.razorpay.com', 'https://lumberjack.razorpay.com']) assert.ok(CSP.includes(host), host);
  });

  await test('a live key is refused unless RAZORPAY_MODE=live', async () => {
    const saved = process.env.RAZORPAY_KEY_ID;
    process.env.RAZORPAY_KEY_ID = 'rzp_live_abcdef';
    try { assert.throws(() => rz.config(), /RAZORPAY_MODE/); } finally { process.env.RAZORPAY_KEY_ID = saved; }
    assert.doesNotThrow(() => rz.config());
  });

  // ---------- quote ----------
  await addProduct('q-ok', { stock: 5 });
  await addProduct('q-nostock', { stock: 0 });
  await addProduct('q-unconfirmed', { sale: false });
  await addProduct('q-nogst', { gst: null });
  await addProduct('q-big', { price: 600000, stock: 1 });

  await test('quote: prices come from the database; items that cannot be ordered get a reason', async () => {
    const q = await orders.quote({ items: [{ id: 'q-ok', qty: 2 }, { id: 'q-nostock', qty: 1 }, { id: 'q-unconfirmed', qty: 1 }, { id: 'q-nogst', qty: 1 }, { id: 'nope', qty: 1 }] });
    const by = Object.fromEntries(q.items.map((i) => [i.id, i]));
    assert.strictEqual(by['q-ok'].unitPaise, 149900);
    assert.strictEqual(by['q-ok'].linePaise, 299800);
    assert.strictEqual(by['q-nostock'].reason, 'out_of_stock');
    assert.strictEqual(by['q-unconfirmed'].ok, true);
    assert.strictEqual(by['q-nogst'].ok, true);
    assert.strictEqual(q.mode, 'confirm', 'one line without a GST rate means no online payment');
    assert.strictEqual((await orders.quote({ items: [{ id: 'q-ok', qty: 2 }] })).mode, 'online');
    assert.strictEqual(by.nope.reason, 'not_found');
    assert.strictEqual(q.canOrder, false);
  });

  await test('quote: quantity cap per item; above Rs 5,00,000 the order is confirmed by phone', async () => {
    const cap = await orders.quote({ items: [{ id: 'q-ok', qty: 11 }] });
    assert.strictEqual(cap.items[0].reason, 'qty_limit');
    const big = await orders.quote({ items: [{ id: 'q-big', qty: 1 }] });
    assert.deepStrictEqual([big.mode, big.canOrder], ['confirm', true]);
    await rejectsWith(place([{ id: 'q-big', qty: 1 }]), 'mode_changed');
  });

  await test('quote: delivery charge and free-delivery threshold', async () => {
    await saveSettings({ shop_delivery_charge: 100, shop_free_delivery_above: 2500 });
    const one = await orders.quote({ items: [{ id: 'q-ok', qty: 1 }] });
    assert.strictEqual(one.deliveryPaise, 10000);
    assert.strictEqual(one.totalPaise, 149900 + 10000);
    const two = await orders.quote({ items: [{ id: 'q-ok', qty: 2 }] });
    assert.strictEqual(two.deliveryPaise, 0);
    await saveSettings({ shop_delivery_charge: 0, shop_free_delivery_above: 0 });
  });

  await test('shop closed: no orders', async () => {
    await saveSettings({ shop_open: false });
    try { await rejectsWith(place([{ id: 'q-ok', qty: 1 }]), 'shop_closed'); } finally { await saveSettings({ shop_open: true }); }
  });

  await test('order validation: phone, PIN, state, GSTIN, consent', async () => {
    const base = { items: [{ id: 'q-ok', qty: 1 }], buyer: { name: 'Ab', phone: '9419008453' }, address: addr, expectedTotalPaise: 149900, idempotencyKey: 'validation-key-1', consent: true };
    await rejectsWith(orders.createOrder({ ...base, buyer: { name: 'Ab', phone: '12345' } }, 'v'), 'bad_buyer');
    await rejectsWith(orders.createOrder({ ...base, address: { ...addr, pincode: '12' } }, 'v'), 'bad_buyer');
    for (const pincode of ['110001', '194101', '190999']) { // Delhi, Leh (Ladakh), no such PIN
      await rejectsWith(orders.createOrder({ ...base, address: { ...addr, pincode } }, 'v'), 'pincode_unserviceable');
    }
    for (const pincode of ['180001', '184101', '185234', '191101', '193404', '193502']) assert.strictEqual((await orders.quote({ items: base.items, pincode })).pincodeOk, true, pincode);
    for (const name of ['A', '1234', 'Buy at www.spam.example', '<b>Ali</b>', 'x'.repeat(101)]) await rejectsWith(orders.createOrder({ ...base, buyer: { ...base.buyer, name } }, 'v'), 'bad_buyer');
    for (const email of ['a', 'a@b', 'a@@b.in', 'a b@c.in', 'a@b..in', '@gmail.com', 'a@-b.in']) await rejectsWith(orders.createOrder({ ...base, buyer: { ...base.buyer, email } }, 'v'), 'bad_buyer');
    for (const v of ['name@gmail.com', 'a.b+c@mail.co.in']) assert.ok(validEmail(v), v);
    for (const v of ["D'Souza", 'Mohd. Ali-Khan', 'Ward 12 Clinic', 'عبدالله', 'x'.repeat(100)]) assert.ok(validName(v), v);
    await rejectsWith(orders.createOrder({ ...base, buyerGstin: 'BADGSTIN' }, 'v'), 'bad_buyer');
    await rejectsWith(orders.createOrder({ ...base, consent: false }, 'v'), 'consent_required');
    assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM medico_orders WHERE idempotency_key = 'validation-key-1'`))[0].n, 0);
  });

  // ---------- the money and stock tests ----------
  await test('two buyers for the last unit: exactly one wins, stock never negative', async () => {
    await addProduct('last-1', { stock: 1 });
    const items = [{ id: 'last-1', qty: 1 }];
    const results = await Promise.allSettled([place(items), place(items)]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    assert.strictEqual(won.length, 1);
    assert.strictEqual(lost.length, 1);
    assert.ok(['stock_changed', 'item_unavailable'].includes(lost[0].reason.code), lost[0].reason.code);
    assert.strictEqual(await stockOf('last-1'), 0);
    const m = await movesSum('last-1');
    assert.deepStrictEqual([m.s, m.n], [-1, 1]);
  });

  await test('same request twice returns the same order and reserves stock once', async () => {
    await addProduct('idem-1', { stock: 3 });
    const items = [{ id: 'idem-1', qty: 1 }];
    const key = 'idem-key-12345';
    const phone = nextPhone(); const ip = nextIp();
    const a = await place(items, { key, phone, ip });
    const b = await place(items, { key, phone, ip });
    assert.strictEqual(b.orderId, a.orderId);
    assert.strictEqual(b.razorpayOrderId, a.razorpayOrderId);
    assert.strictEqual(b.token, a.token);
    assert.strictEqual(await stockOf('idem-1'), 2);
    assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM medico_orders WHERE idempotency_key = $1`, [key]))[0].n, 1);
    assert.strictEqual(fake.orders.size, new Set([...fake.orders.keys()]).size);
    // the same key racing itself
    const key2 = 'idem-key-race-1';
    const race = await Promise.all([place(items, { key: key2, phone, ip }), place(items, { key: key2, phone, ip })]);
    assert.strictEqual(race[0].orderId, race[1].orderId);
    assert.strictEqual(await stockOf('idem-1'), 1);
  });

  await test('changed price: the order is rejected with the new total and nothing is reserved', async () => {
    await addProduct('price-1', { stock: 3, price: 1000 });
    const q = await orders.quote({ items: [{ id: 'price-1', qty: 1 }] });
    await db.query(`UPDATE medico_products SET price = 1100 WHERE id = 'price-1'`);
    const e = await rejectsWith(orders.createOrder({
      items: [{ id: 'price-1', qty: 1 }], buyer: { name: 'Test Buyer', phone: nextPhone() }, address: addr,
      expectedTotalPaise: q.totalPaise, idempotencyKey: 'price-key-1234', consent: true,
    }, nextIp()), 'price_changed');
    assert.strictEqual(e.extra.newTotalPaise, 110000);
    assert.strictEqual(await stockOf('price-1'), 3);
  });

  await test('browser-supplied prices are ignored (extra fields change nothing)', async () => {
    await addProduct('price-2', { stock: 3, price: 2000 });
    const o = await place([{ id: 'price-2', qty: 1, price: 1, unitPaise: 1 }]);
    assert.strictEqual(o.amountPaise, 200000);
    assert.strictEqual(fake.orders.get(o.razorpayOrderId).amount, 200000);
  });

  await test('partial stock: second item out of stock aborts the whole transaction', async () => {
    await addProduct('multi-a', { stock: 5 });
    await addProduct('multi-b', { stock: 1 });
    const items = [{ id: 'multi-a', qty: 2 }, { id: 'multi-b', qty: 1 }];
    const q = await orders.quote({ items });
    // someone else takes the last multi-b between our quote and our order
    await db.query(`UPDATE medico_products SET stock_qty = 0 WHERE id = 'multi-b'`);
    const before = (await db.query(`SELECT count(*)::int AS n FROM medico_orders`))[0].n;
    await rejectsWith(orders.createOrder({
      items, buyer: { name: 'Test Buyer', phone: nextPhone() }, address: addr, expectedTotalPaise: q.totalPaise, idempotencyKey: 'multi-key-1234', consent: true,
    }, nextIp()), 'item_unavailable');
    assert.strictEqual(await stockOf('multi-a'), 5, 'first item must not stay reserved');
    assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM medico_orders`))[0].n, before);
    assert.strictEqual((await movesSum('multi-a')).n, 0);
    assert.strictEqual(await stockOf('multi-b'), 0);
  });

  await test('partial stock inside the transaction: item 1 is reserved, item 2 fails in SQL, everything rolls back', async () => {
    await addProduct('tx-a', { stock: 5 });
    await addProduct('tx-b', { stock: 1 });
    const order = ['INSERT INTO medico_orders (id, token_hash, buyer_name, buyer_phone, address_line1, city, state, pincode, subtotal_paise, total_paise) VALUES (\'MDTXTEST\',\'h\',\'n\',\'+919999999999\',\'a\',\'c\',\'s\',\'190008\',1,1)'];
    await assert.rejects(
      db.transaction([order, orders.reserveStatement('tx-a', 2, '1499', 'MDTXTEST'), orders.reserveStatement('tx-b', 2, '1499', 'MDTXTEST')]),
      /division by zero/i
    );
    assert.strictEqual(await stockOf('tx-a'), 5);
    assert.strictEqual(await stockOf('tx-b'), 1);
    assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM medico_orders WHERE id = 'MDTXTEST'`))[0].n, 0);
    assert.strictEqual((await movesSum('tx-a')).n, 0);
    // the price guard: a changed price also aborts
    await assert.rejects(db.transaction([orders.reserveStatement('tx-a', 1, '1.00', 'MDTXTEST')]), /division by zero/i);
    assert.strictEqual(await stockOf('tx-a'), 5);
  });

  await test('partial stock race through createOrder: whoever loses leaves nothing behind', async () => {
    await addProduct('race-a', { stock: 5 });
    await addProduct('race-b', { stock: 1 });
    const items = [{ id: 'race-a', qty: 2 }, { id: 'race-b', qty: 1 }];
    const q = await orders.quote({ items });
    const [x, y] = await Promise.allSettled([
      place([{ id: 'race-b', qty: 1 }]),
      orders.createOrder({ items, buyer: { name: 'Test Buyer', phone: nextPhone() }, address: addr, expectedTotalPaise: q.totalPaise, idempotencyKey: 'race-key-1234', consent: true }, nextIp()),
    ]);
    assert.strictEqual([x, y].filter((r) => r.status === 'fulfilled').length, 1);
    assert.strictEqual(await stockOf('race-b'), 0);
    assert.strictEqual(await stockOf('race-a'), y.status === 'fulfilled' ? 3 : 5);
  });

  await test('forged checkout signature is refused and the order stays unpaid', async () => {
    await addProduct('sig-1', { stock: 2 });
    const o = await place([{ id: 'sig-1', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId);
    await rejectsWith(orders.verifyPayment({ razorpay_order_id: o.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: 'f'.repeat(64) }), 'bad_signature');
    await rejectsWith(orders.verifyPayment({ razorpay_order_id: o.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: '' }), 'bad_signature');
    assert.strictEqual((await orderRow(o.orderId)).status, 'pending_payment');
  });

  await test('good signature: order is paid after Razorpay confirms; repeating changes nothing', async () => {
    await addProduct('ok-1', { stock: 2 });
    const o = await place([{ id: 'ok-1', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId);
    const body = { razorpay_order_id: o.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: checkoutSig(o.razorpayOrderId, p.id) };
    assert.deepStrictEqual(await orders.verifyPayment(body), { status: 'paid' });
    const t1 = (await orderRow(o.orderId)).paid_at;
    assert.deepStrictEqual(await orders.verifyPayment(body), { status: 'paid' });
    assert.strictEqual((await orderRow(o.orderId)).paid_at.getTime(), t1.getTime());
    assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM medico_payments WHERE order_id = $1`, [o.orderId]))[0].n, 1);
    assert.strictEqual(await stockOf('ok-1'), 1);
  });

  await test('wrong amount: a valid signature does not mark the order paid', async () => {
    await addProduct('amt-1', { stock: 2 });
    const o = await place([{ id: 'amt-1', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId, { amount: 100 });
    await rejectsWith(orders.verifyPayment({ razorpay_order_id: o.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: checkoutSig(o.razorpayOrderId, p.id) }), 'amount_mismatch');
    assert.strictEqual((await orderRow(o.orderId)).status, 'pending_payment');
    const w = payEvt('payment.captured', p);
    await orders.handleWebhook(w.raw, w.headers);
    assert.strictEqual((await orderRow(o.orderId)).status, 'pending_payment');
    const wrongCur = fake.pay(o.razorpayOrderId, { currency: 'USD' });
    const w2 = payEvt('payment.captured', wrongCur);
    await orders.handleWebhook(w2.raw, w2.headers);
    assert.strictEqual((await orderRow(o.orderId)).status, 'pending_payment');
  });

  await test('authorized (not captured) payment is not paid yet', async () => {
    await addProduct('auth-1', { stock: 2 });
    const o = await place([{ id: 'auth-1', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId, { status: 'authorized' });
    const r = await orders.verifyPayment({ razorpay_order_id: o.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: checkoutSig(o.razorpayOrderId, p.id) });
    assert.strictEqual(r.status, 'processing');
    assert.strictEqual((await orderRow(o.orderId)).status, 'pending_payment');
  });

  await test('webhook before the browser callback completes the order; the callback then agrees', async () => {
    await addProduct('wh-1', { stock: 2 });
    const o = await place([{ id: 'wh-1', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId);
    const w = payEvt('payment.captured', p);
    assert.deepStrictEqual(await orders.handleWebhook(w.raw, w.headers), { ok: true });
    assert.strictEqual((await orderRow(o.orderId)).status, 'paid');
    const r = await orders.verifyPayment({ razorpay_order_id: o.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: checkoutSig(o.razorpayOrderId, p.id) });
    assert.strictEqual(r.status, 'paid');
    assert.strictEqual(await stockOf('wh-1'), 1);
  });

  await test('repeated webhook (same event id) is ignored; out-of-order events are safe', async () => {
    await addProduct('wh-2', { stock: 2 });
    const o = await place([{ id: 'wh-2', qty: 1 }]);
    const failedPay = fake.pay(o.razorpayOrderId, { status: 'failed' });
    const goodPay = fake.pay(o.razorpayOrderId);
    const cap = payEvt('payment.captured', goodPay);
    await orders.handleWebhook(cap.raw, cap.headers);
    assert.deepStrictEqual(await orders.handleWebhook(cap.raw, cap.headers), { duplicate: true });
    // the earlier failed attempt arrives late: it must not undo the paid order
    const late = payEvt('payment.failed', failedPay);
    await orders.handleWebhook(late.raw, late.headers);
    // a different event id for the already-captured payment, e.g. order.paid
    const again = payEvt('order.paid', goodPay);
    await orders.handleWebhook(again.raw, again.headers);
    assert.strictEqual((await orderRow(o.orderId)).status, 'paid');
    const pays = await db.query(`SELECT razorpay_payment_id, status FROM medico_payments WHERE order_id = $1 ORDER BY id`, [o.orderId]);
    assert.strictEqual(pays.find((x) => x.razorpay_payment_id === goodPay.id).status, 'captured');
    assert.strictEqual(pays.find((x) => x.razorpay_payment_id === failedPay.id).status, 'failed');
    assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM medico_webhook_events WHERE id = $1`, [cap.headers['x-razorpay-event-id']]))[0].n, 1);
  });

  await test('webhook: forged signature is refused; the raw body is what is signed', async () => {
    await addProduct('wh-3', { stock: 2 });
    const o = await place([{ id: 'wh-3', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId);
    const forged = payEvt('payment.captured', p, { secret: 'not-the-secret' });
    await rejectsWith(orders.handleWebhook(forged.raw, forged.headers), 'bad_signature');
    assert.strictEqual((await orderRow(o.orderId)).status, 'pending_payment');
    // same bytes, different whitespace: signature over the original bytes no longer matches
    const good = payEvt('payment.captured', p);
    const reformatted = JSON.stringify(JSON.parse(good.raw), null, 2);
    await rejectsWith(orders.handleWebhook(reformatted, good.headers), 'bad_signature');
    // through the HTTP handler with a streamed body
    const viaHttp = await http('POST', '/api/shop/webhook', good.raw, good.headers);
    assert.strictEqual(viaHttp.status, 200);
    assert.strictEqual((await orderRow(o.orderId)).status, 'paid');
    const bad = await http('POST', '/api/shop/webhook', good.raw, { ...good.headers, 'x-razorpay-signature': 'abc' });
    assert.strictEqual(bad.status, 400);
    const missing = await http('POST', '/api/shop/webhook', good.raw, { 'x-razorpay-event-id': 'e-missing' });
    assert.strictEqual(missing.status, 400);
  });

  await test('Vercel body parsing: JSON routes accept a parsed body, and the webhook never goes through that handler', async () => {
    const res = mockRes();
    await shopApi({ method: 'POST', url: '/api/shop/quote', headers: { 'user-agent': 'Mozilla/5.0 test' }, body: { items: [{ id: 'q-ok', qty: 1 }] } }, res);
    assert.strictEqual(res.statusCode, 200);
    const routes = require('../vercel.json').routes.filter((r) => r.src?.startsWith('/api/shop'));
    assert.strictEqual(routes.find((r) => new RegExp(`^${r.src}$`).test('/api/shop/webhook')).dest, '/api/shop-webhook');
  });

  await test('two simultaneous retries both get the Razorpay order that was saved', async () => {
    await addProduct('dbl', { stock: 5 });
    const first = await place([{ id: 'dbl', qty: 1 }], { key: 'double-click-key-1' });
    await db.query('UPDATE medico_orders SET razorpay_order_id = NULL WHERE id = $1', [first.orderId]);
    const again = () => orders.createOrder({ idempotencyKey: 'double-click-key-1' }, 'x');
    const [a, b] = await Promise.all([again(), again()]);
    const saved = (await orderRow(first.orderId)).razorpay_order_id;
    assert.strictEqual(a.razorpayOrderId, saved);
    assert.strictEqual(b.razorpayOrderId, saved);
    assert.strictEqual(fake.orders.get(saved).payment.capture, 'automatic');
  });

  await test('a late captured event does not undo a refund', async () => {
    await addProduct('rfl', { stock: 2 });
    const o = await place([{ id: 'rfl', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId);
    await orders.applyPayment({ razorpayOrderId: o.razorpayOrderId, payment: p });
    Object.assign(fake.payments.get(p.id), { status: 'refunded', amount_refunded: p.amount });
    const r = webhook('refund.processed', { refund: { entity: { payment_id: p.id } } });
    await orders.handleWebhook(r.raw, r.headers);
    await orders.applyPayment({ razorpayOrderId: o.razorpayOrderId, payment: { ...p, status: 'captured', amount_refunded: 0 } });
    assert.strictEqual((await db.query('SELECT status FROM medico_payments WHERE razorpay_payment_id = $1', [p.id]))[0].status, 'refunded');
    assert.strictEqual((await orderRow(o.orderId)).status, 'refunded');
  });

  await test('a stuck Razorpay does not hang a quote, and setup errors stay private', async () => {
    await addProduct('slow', { stock: 2 });
    const o = await place([{ id: 'slow', qty: 1 }]);
    await expire(o.orderId);
    const real = fake.fetchOrderPayments;
    fake.fetchOrderPayments = () => new Promise(() => {});
    const t0 = Date.now();
    try { await orders.quote({ items: [{ id: 'slow', qty: 1 }] }); } finally { fake.fetchOrderPayments = real; }
    assert.ok(Date.now() - t0 < 5000);
    await orders.releaseExpired();
    const saved = process.env.RAZORPAY_KEY_ID;
    process.env.RAZORPAY_KEY_ID = 'rzp_live_abcdef';
    try {
      const r = await http('POST', '/api/shop/order', JSON.stringify({ idempotencyKey: 'private-error-1' }));
      assert.strictEqual(r.status, 503);
      assert.ok(!/RAZORPAY|live/i.test(r.json.message));
    } finally { process.env.RAZORPAY_KEY_ID = saved; }
  });

  await test('no delivery charge when nothing in the cart can be bought', async () => {
    await saveSettings({ shop_delivery_charge: 250 });
    try { assert.strictEqual((await orders.quote({ items: [{ id: 'q-nostock', qty: 1 }] })).totalPaise, 0); } finally { await saveSettings({ shop_delivery_charge: 0 }); }
  });

  await test('a changed order replaces the buyer\'s own unpaid one, even on the last unit', async () => {
    await addProduct('own', { stock: 1 });
    const make = (o) => orders.createOrder({
      items: [{ id: 'own', qty: 1 }], buyer: { name: 'Test Buyer', phone: nextPhone() }, address: addr, expectedTotalPaise: 149900,
      idempotencyKey: `key-${crypto.randomBytes(6).toString('hex')}`, consent: true, ...o,
    }, nextIp());
    const first = await make();
    const mine = { orderId: first.orderId, token: first.token };
    await rejectsWith(make({ replaces: { ...mine, token: 'guess' } }), 'item_unavailable');
    assert.strictEqual((await orderRow(first.orderId)).status, 'pending_payment');
    const own = (replaces) => orders.quote({ items: [{ id: 'own', qty: 1 }], replaces });
    assert.strictEqual((await own(mine)).canOrder, true);
    assert.strictEqual((await own({ ...mine, token: 'guess' })).canOrder, false);
    assert.strictEqual((await own()).canOrder, false);
    const second = await make({ replaces: mine });
    assert.strictEqual((await orderRow(first.orderId)).status, 'cancelled');
    assert.strictEqual(await stockOf('own'), 0);
    fake.pay(second.razorpayOrderId);
    await rejectsWith(make({ replaces: { orderId: second.orderId, token: second.token } }), 'already_paid');
    assert.strictEqual((await orderRow(second.orderId)).status, 'paid');
  });

  await test('webhook with no secret configured refuses everything', async () => {
    const saved = process.env.RAZORPAY_WEBHOOK_SECRET;
    process.env.RAZORPAY_WEBHOOK_SECRET = '';
    try {
      const w = webhook('payment.captured', {}, { secret: '' });
      await rejectsWith(orders.handleWebhook(w.raw, w.headers), 'bad_signature');
    } finally { process.env.RAZORPAY_WEBHOOK_SECRET = saved; }
  });

  // ---------- expiry ----------
  await test('expired hold returns stock exactly once, and logs it', async () => {
    await addProduct('exp-1', { stock: 3 });
    const o = await place([{ id: 'exp-1', qty: 2 }]);
    assert.strictEqual(await stockOf('exp-1'), 1);
    await expire(o.orderId);
    const r1 = await orders.releaseExpired();
    assert.ok(r1.released >= 1);
    assert.strictEqual(await stockOf('exp-1'), 3);
    await orders.releaseExpired();
    assert.strictEqual(await orders.releaseHold(o.orderId), false);
    assert.strictEqual(await stockOf('exp-1'), 3);
    assert.strictEqual((await orderRow(o.orderId)).status, 'expired');
    const m = await movesSum('exp-1');
    assert.deepStrictEqual([m.s, m.n], [0, 2]);
    await Promise.all([orders.releaseHold(o.orderId), orders.releaseHold(o.orderId)]);
    assert.strictEqual(await stockOf('exp-1'), 3);
  });

  await test('concurrent releases of one hold restock once', async () => {
    await addProduct('exp-2', { stock: 2 });
    const o = await place([{ id: 'exp-2', qty: 2 }]);
    const res = await Promise.all([orders.releaseHold(o.orderId), orders.releaseHold(o.orderId), orders.releaseHold(o.orderId)]);
    assert.strictEqual(res.filter(Boolean).length, 1);
    assert.strictEqual(await stockOf('exp-2'), 2);
  });

  await test('expiry sweep checks Razorpay first: captured completes the order, authorized waits, down leaves it', async () => {
    await addProduct('exp-3', { stock: 5 });
    const paid = await place([{ id: 'exp-3', qty: 1 }]);
    const auth = await place([{ id: 'exp-3', qty: 1 }]);
    const quiet = await place([{ id: 'exp-3', qty: 1 }]);
    fake.pay(paid.razorpayOrderId); // customer paid, browser and webhook both missed
    fake.pay(auth.razorpayOrderId, { status: 'authorized' });
    for (const o of [paid, auth, quiet]) await expire(o.orderId);

    fake.down = true;
    await orders.releaseExpired();
    for (const o of [paid, auth, quiet]) assert.strictEqual((await orderRow(o.orderId)).status, 'pending_payment', 'nothing released while Razorpay is unreachable');
    fake.down = false;

    await orders.releaseExpired();
    assert.strictEqual((await orderRow(paid.orderId)).status, 'paid');
    assert.strictEqual((await orderRow(auth.orderId)).status, 'pending_payment');
    assert.strictEqual((await orderRow(quiet.orderId)).status, 'expired');
    assert.strictEqual(await stockOf('exp-3'), 3); // 5 - paid - auth, quiet was returned
  });

  await test('quote and order creation release expired holds without the cron', async () => {
    await addProduct('exp-4', { stock: 1 });
    const o = await place([{ id: 'exp-4', qty: 1 }]);
    assert.strictEqual(await stockOf('exp-4'), 0);
    await expire(o.orderId);
    const q = await orders.quote({ items: [{ id: 'exp-4', qty: 1 }] });
    assert.strictEqual(q.items[0].ok, true);
    assert.strictEqual(await stockOf('exp-4'), 1);
  });

  await test('payment after expiry: stock taken again if available', async () => {
    await addProduct('late-1', { stock: 2 });
    const o = await place([{ id: 'late-1', qty: 1 }]);
    await expire(o.orderId);
    await orders.releaseExpired();
    assert.strictEqual((await orderRow(o.orderId)).status, 'expired');
    assert.strictEqual(await stockOf('late-1'), 2);
    const p = fake.pay(o.razorpayOrderId);
    const w = payEvt('payment.captured', p);
    await orders.handleWebhook(w.raw, w.headers);
    const row = await orderRow(o.orderId);
    assert.strictEqual(row.status, 'paid');
    assert.strictEqual(row.stock_released_at, null);
    assert.strictEqual(await stockOf('late-1'), 1);
    // run it again: no second decrement
    const again = payEvt('order.paid', p);
    await orders.handleWebhook(again.raw, again.headers);
    assert.strictEqual(await stockOf('late-1'), 1);
  });

  await test('payment after expiry with no stock left: order becomes refund_due', async () => {
    await addProduct('late-2', { stock: 1 });
    const o = await place([{ id: 'late-2', qty: 1 }]);
    await expire(o.orderId);
    await orders.releaseExpired();
    const taker = await place([{ id: 'late-2', qty: 1 }]); // another buyer takes the unit
    const p = fake.pay(o.razorpayOrderId);
    const w = payEvt('payment.captured', p);
    await orders.handleWebhook(w.raw, w.headers);
    assert.strictEqual((await orderRow(o.orderId)).status, 'refund_due');
    assert.strictEqual(await stockOf('late-2'), 0);
    assert.strictEqual((await orderRow(taker.orderId)).status, 'pending_payment');
  });

  await test('late payment on a multi-item order is all-or-nothing', async () => {
    await addProduct('late-3a', { stock: 3 });
    await addProduct('late-3b', { stock: 1 });
    const o = await place([{ id: 'late-3a', qty: 1 }, { id: 'late-3b', qty: 1 }]);
    await expire(o.orderId);
    await orders.releaseExpired();
    await place([{ id: 'late-3b', qty: 1 }]);
    const w = payEvt('payment.captured', fake.pay(o.razorpayOrderId));
    await orders.handleWebhook(w.raw, w.headers);
    assert.strictEqual((await orderRow(o.orderId)).status, 'refund_due');
    assert.strictEqual(await stockOf('late-3a'), 3, 'the available item is not taken when the order cannot be filled');
  });

  await test('a Razorpay failure at order time gives the stock back', async () => {
    await addProduct('rzfail-1', { stock: 2 });
    fake.down = true;
    try { await rejectsWith(place([{ id: 'rzfail-1', qty: 1 }]), 'payments_unavailable'); } finally { fake.down = false; }
    assert.strictEqual(await stockOf('rzfail-1'), 2);
    const m = await movesSum('rzfail-1');
    assert.strictEqual(m.s, 0);
  });

  // ---------- refunds, disputes, duplicates ----------
  await test('partial then full refund; repeated refund events do not double count', async () => {
    await addProduct('ref-1', { stock: 2, price: 1000 });
    const o = await place([{ id: 'ref-1', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId);
    const cap = payEvt('payment.captured', p);
    await orders.handleWebhook(cap.raw, cap.headers);
    const refundEvt = (id) => webhook('refund.processed', { refund: { entity: { id: 'rfnd_1', payment_id: p.id, amount: 0 } } }, { id });
    fake.payments.get(p.id).amount_refunded = 40000;
    for (const id of ['re-1', 're-1', 're-2']) { const w = refundEvt(id); await orders.handleWebhook(w.raw, w.headers); }
    let [pay] = await db.query(`SELECT refunded_paise, status FROM medico_payments WHERE razorpay_payment_id = $1`, [p.id]);
    assert.strictEqual(pay.refunded_paise, 40000);
    assert.strictEqual((await orderRow(o.orderId)).status, 'paid');
    fake.payments.get(p.id).amount_refunded = 100000;
    const w = refundEvt('re-3'); await orders.handleWebhook(w.raw, w.headers);
    [pay] = await db.query(`SELECT refunded_paise, status FROM medico_payments WHERE razorpay_payment_id = $1`, [p.id]);
    assert.deepStrictEqual([pay.refunded_paise, pay.status], [100000, 'refunded']);
    assert.strictEqual((await orderRow(o.orderId)).status, 'refunded');
  });

  await test('dispute is recorded once on the order', async () => {
    await addProduct('disp-1', { stock: 2 });
    const o = await place([{ id: 'disp-1', qty: 1 }]);
    const p = fake.pay(o.razorpayOrderId);
    const cap = payEvt('payment.captured', p);
    await orders.handleWebhook(cap.raw, cap.headers);
    for (const id of ['d-1', 'd-2']) {
      const w = webhook('payment.dispute.created', { dispute: { entity: { id: 'disp_1', payment_id: p.id } } }, { id });
      await orders.handleWebhook(w.raw, w.headers);
    }
    const notes = (await orderRow(o.orderId)).notes;
    assert.strictEqual(notes.split('payment.dispute.created').length - 1, 1);
  });

  await test('a second captured payment on a paid order is flagged for refund, once', async () => {
    await addProduct('dup-1', { stock: 3 });
    const o = await place([{ id: 'dup-1', qty: 1 }]);
    const first = fake.pay(o.razorpayOrderId);
    const second = fake.pay(o.razorpayOrderId);
    for (const p of [first, second, second]) { const w = payEvt('payment.captured', p); await orders.handleWebhook(w.raw, w.headers); }
    const row = await orderRow(o.orderId);
    assert.strictEqual(row.status, 'paid');
    assert.strictEqual(row.notes.split(second.id).length - 1, 1);
    assert.strictEqual(await stockOf('dup-1'), 2);
  });

  // ---------- guest order page, limits, privacy ----------
  await test('order page settles a payment the browser never reported', async () => {
    await addProduct('lost-1', { stock: 2 });
    const o = await place([{ id: 'lost-1', qty: 1 }]);
    const read = () => orders.getOrder(o.orderId, o.token).then((r) => r.order.status);
    assert.strictEqual(await read(), 'pending_payment');
    fake.payments.set('pay_lost1', { id: 'pay_lost1', order_id: o.razorpayOrderId, amount: o.amountPaise, currency: 'INR', status: 'captured', method: 'upi', amount_refunded: 0 });
    assert.strictEqual(await read(), 'pending_payment'); // asked moments ago: Razorpay is not called again yet
    const now = Date.now;
    Date.now = () => now() + 4000;
    try { assert.strictEqual(await read(), 'paid'); } finally { Date.now = now; }
    assert.strictEqual(await stockOf('lost-1'), 1);
  });

  await test('order emails: shop always, buyer only with an address, refund note only to the shop', async () => {
    const o = { id: 'MD1', status: 'paid', delivery_paise: 25000, total_paise: 210000, buyer_email: 'a@b.in', city: 'Srinagar', state: 'Jammu and Kashmir', pincode: '190001' };
    const s = { email: 'shop@example.com', phone: '1' };
    const items = [{ title: 'Mask', qty: 2, unit_price_paise: 92500 }];
    const both = mail.compose(o, items, s);
    assert.deepStrictEqual(both.map((m) => m.to), ['shop@example.com', 'a@b.in']);
    assert.ok(both[1].text.includes('Mask x 2: Rs 1,850') && both[1].text.includes('Total paid: Rs 2,100'));
    assert.strictEqual(mail.compose({ ...o, buyer_email: '' }, items, s).length, 1);
    assert.deepStrictEqual(mail.compose({ ...o, status: 'refund_due' }, items, s).map((m) => m.subject), ['Refund needed: order MD1']);
  });

  await test('order page needs the right token; response carries no phone or email', async () => {
    await addProduct('page-1', { stock: 2 });
    const o = await place([{ id: 'page-1', qty: 1 }]);
    const ok = await http('GET', `/api/shop/order?id=${o.orderId}`, null, { 'x-order-token': o.token });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.json.order.items[0].productId, 'page-1');
    assert.ok(!/phone|email|gstin/i.test(JSON.stringify(ok.json)));
    assert.strictEqual(ok.headers['cache-control'], 'no-store');
    for (const t of ['wrong', '', o.token.slice(0, -1) + (o.token.endsWith('A') ? 'B' : 'A')]) {
      assert.strictEqual((await http('GET', `/api/shop/order?id=${o.orderId}`, null, { 'x-order-token': t })).status, 404);
    }
    assert.strictEqual((await http('GET', `/api/shop/order?id=${o.orderId}`)).status, 404);
    const stored = await orderRow(o.orderId);
    assert.notStrictEqual(stored.token_hash, o.token);
    assert.ok(!JSON.stringify(stored).includes(o.token));
  });

  await test('order spam: unpaid holds per phone and per IP are capped', async () => {
    await addProduct('spam-1', { stock: 50 });
    const phone = nextPhone();
    await place([{ id: 'spam-1', qty: 1 }], { phone });
    await place([{ id: 'spam-1', qty: 1 }], { phone });
    await rejectsWith(place([{ id: 'spam-1', qty: 1 }], { phone }), 'too_many_orders');
    const ip = nextIp();
    for (let i = 0; i < 4; i += 1) await place([{ id: 'spam-1', qty: 1 }], { ip });
    await rejectsWith(place([{ id: 'spam-1', qty: 1 }], { ip }), 'too_many_orders');
    assert.strictEqual(await stockOf('spam-1'), 50 - 2 - 4);
  });

  await test('personal data is not written to the log by the API handler', async () => {
    await addProduct('log-1', { stock: 2 });
    const lines = [];
    const orig = console.error; console.error = (...a) => lines.push(a.join(' '));
    try {
      const body = JSON.stringify({ items: [{ id: 'log-1', qty: 1 }], buyer: { name: 'Secret Name', phone: '9419008453' }, address: addr, expectedTotalPaise: 1, idempotencyKey: 'log-key-12345', consent: true });
      fake.down = true;
      await http('POST', '/api/shop/order', body);
    } finally { console.error = orig; fake.down = false; }
    assert.ok(!lines.join('\n').includes('Secret Name') && !lines.join('\n').includes('9419008453'));
  });

  // ---------- rentals ----------
  await addProduct('rent-1', { sale: false, stock: null, rent: { perDay: 500, deposit: 5000, units: 2 } });
  const tomorrow = (n) => new Date(Date.now() + (5.5 * 3600 + n * 86400) * 1000).toISOString().slice(0, 10);
  /** Rent through the cart, like the browser does. A line that cannot be booked rejects with that line's reason. */
  const createRental = async (b, ip) => {
    const body = { items: [], rentals: [{ id: b.productId, from: b.from, to: b.to, qty: b.qty }], code: b.code };
    const q = await orders.quote(body);
    let o;
    try {
      o = await orders.createOrder({ ...body, mode: 'confirm', buyer: b.buyer, address: addr, consent: b.consent, expectedTotalPaise: b.expectedTotalPaise ?? q.totalPaise, idempotencyKey: `rent-key-${nextIp()}` }, ip);
    } catch (e) {
      if (e.code === 'item_unavailable') e.code = e.extra.quote.rentals.find((l) => !l.ok).reason;
      throw e;
    }
    const [row] = await db.query(`SELECT * FROM medico_rental_requests WHERE order_id = $1`, [o.orderId]);
    return { requestId: row.id, days: q.rentals[0].days, rentPaise: row.rent_paise, depositPaise: row.deposit_paise, row, order: o, quote: q };
  };
  const rentBody = (from, to, qty = 1, over = {}) => ({ productId: 'rent-1', from: tomorrow(from), to: tomorrow(to), qty, buyer: { name: 'Rent Buyer', phone: nextPhone() }, consent: true, ...over });

  await test('rental: price is rent x days x qty plus deposit, from the database', async () => {
    const r = await createRental(rentBody(1, 3, 2), nextIp());
    assert.strictEqual(r.days, 3);
    assert.strictEqual(r.rentPaise, 50000 * 3 * 2);
    assert.strictEqual(r.depositPaise, 500000 * 2);
    const [row] = await db.query(`SELECT status FROM medico_rental_requests WHERE id = $1`, [r.requestId]);
    assert.strictEqual(row.status, 'requested');
  });

  await test('rental: overlapping dates are checked day by day against confirmed and out bookings', async () => {
    await addProduct('rent-2', { sale: false, stock: null, rent: { perDay: 300, deposit: 1000, units: 1 } });
    const body = (from, to, o = {}) => rentBody(from, to, 1, { productId: 'rent-2', ...o });
    const a = await createRental(body(10, 14), nextIp());
    // a plain request holds nothing, so the same days can still be asked for
    await createRental(body(10, 14), nextIp());
    assert.strictEqual(await rental.confirmRental(a.requestId), true);
    await rejectsWith(createRental(body(12, 16), nextIp()), 'no_availability');    // overlaps the end
    await rejectsWith(createRental(body(8, 10), nextIp()), 'no_availability');     // overlaps one day at the start
    await rejectsWith(createRental(body(11, 12), nextIp()), 'no_availability');    // inside
    await rejectsWith(createRental(body(9, 20), nextIp()), 'no_availability');     // around
    const before = await createRental(body(8, 9), nextIp());                        // touching but free
    const after = await createRental(body(15, 16), nextIp());
    assert.ok(before.requestId && after.requestId);
    // staff cannot confirm an overlapping request either (guard re-checks at confirm time)
    const [overlapping] = await db.query(`SELECT id FROM medico_rental_requests WHERE product_id = 'rent-2' AND status = 'requested' AND from_date = $1::date AND to_date = $2::date`, [tomorrow(10), tomorrow(14)]);
    assert.strictEqual(await rental.confirmRental(overlapping.id), false);
    // out bookings count too
    await db.query(`UPDATE medico_rental_requests SET status = 'out' WHERE id = $1`, [a.requestId]);
    await rejectsWith(createRental(body(12, 13), nextIp()), 'no_availability');
    // returned or cancelled bookings free the days
    await db.query(`UPDATE medico_rental_requests SET status = 'returned' WHERE id = $1`, [a.requestId]);
    assert.ok((await createRental(body(12, 13), nextIp())).requestId);
  });

  await test('rental: two confirms racing for the last unit, one wins', async () => {
    await addProduct('rent-3', { sale: false, stock: null, rent: { perDay: 300, deposit: 1000, units: 1 } });
    const mk = () => createRental(rentBody(30, 33, 1, { productId: 'rent-3' }), nextIp());
    const [a, b] = [await mk(), await mk()];
    const res = await Promise.all([rental.confirmRental(a.requestId), rental.confirmRental(b.requestId)]);
    assert.strictEqual(res.filter(Boolean).length, 1);
  });

  await test('rental: bad dates, past dates, too many units, not rentable, consent', async () => {
    await rejectsWith(createRental(rentBody(3, 1), nextIp()), 'bad_dates');
    await rejectsWith(createRental(rentBody(-3, 1), nextIp()), 'bad_dates');
    await rejectsWith(createRental(rentBody(1, 200), nextIp()), 'bad_dates');
    await rejectsWith(createRental(rentBody(1, 2, 3), nextIp()), 'no_availability');
    await rejectsWith(createRental(rentBody(1, 2, 1, { productId: 'q-ok' }), nextIp()), 'not_rentable');
    await saveSettings({ shop_open: false });
    try { await rejectsWith(createRental(rentBody(1, 2), nextIp()), 'shop_closed'); } finally { await saveSettings({ shop_open: true }); }
    await rejectsWith(createRental(rentBody(1, 2, 1, { consent: false }), nextIp()), 'consent_required');
    await rejectsWith(createRental({ ...rentBody(1, 2), from: '2026-02-30' }, nextIp()), 'bad_dates');
  });

  await test('rental: the live total over HTTP, and why a date cannot be booked', async () => {
    const ask = (b) => http('POST', '/api/shop/rental-quote', JSON.stringify(b), {});
    const r = await ask(rentBody(40, 41));
    assert.deepStrictEqual([r.status, r.json.success, r.json.days, r.json.rentPaise, r.json.depositPaise], [200, true, 2, 100000, 500000]);
    const bad = await ask(rentBody(1, 2, 3));
    assert.deepStrictEqual([bad.status, bad.json.code], [409, 'no_availability']);
  });

  // ---------- orders the shop confirms by phone ----------
  const confirmOrder = async (cart, o = {}) => {
    const q = await orders.quote({ ...cart, code: o.code });
    const r = await orders.createOrder({ ...cart, code: o.code, mode: o.mode || q.mode, buyer: { name: 'Phone Buyer', phone: o.phone || nextPhone() }, address: addr, consent: true, expectedTotalPaise: o.expected ?? q.totalPaise, idempotencyKey: o.key || `c-key-${nextIp()}` }, o.ip || nextIp());
    return { q, ...r };
  };

  await test('order to confirm: a mixed cart with an open price and an open deposit is placed, nothing is called free', async () => {
    await addProduct('c-none', { price: null, stock: null, sale: false, gst: null, origin: null });
    await addProduct('c-price', { price: 1000, stock: 4, sale: false });
    await addProduct('c-rent', { sale: false, stock: null, rent: { perDay: 100, deposit: null, units: 2 } });
    await saveSettings({ shop_delivery_charge: null });
    try {
      const cart = { items: [{ id: 'c-none', qty: 1 }, { id: 'c-price', qty: 2 }], rentals: [{ id: 'c-rent', from: tomorrow(1), to: tomorrow(5), qty: 1 }] };
      const o = await confirmOrder(cart);
      assert.strictEqual(o.q.mode, 'confirm');
      assert.deepStrictEqual(o.q.open, { price: true, deposit: true, delivery: true });
      assert.deepStrictEqual([o.q.subtotalPaise, o.q.rentPaise, o.q.depositPaise, o.q.totalPaise], [200000, 50000, 0, 250000]);
      assert.strictEqual(o.status, 'placed');
      assert.ok(!('razorpayOrderId' in o));
      const row = await orderRow(o.orderId);
      assert.deepStrictEqual([row.status, row.to_confirm, row.total_paise, row.hold_expires_at, row.razorpay_order_id], ['placed', true, 200000, null, null]);
      assert.strictEqual(await stockOf('c-price'), 2, 'the units are held from the moment the order is placed');
      const seen = (await orders.getOrder(o.orderId, o.token)).order;
      assert.deepStrictEqual([seen.totalPaise, seen.items.length, seen.rentals.length, seen.open.price, seen.open.deposit], [250000, 2, 1, true, true]);
      assert.strictEqual(seen.rentals[0].depositPaise, null);
      const mails = mail.composePlaced({ ...row, buyer_email: 'a@b.co' }, await db.query(`SELECT * FROM medico_order_items WHERE order_id = $1`, [o.orderId]), [{ title: 'Bed', qty: 1, from_date: tomorrow(1), to_date: tomorrow(5), rent_paise: 50000, deposit_paise: null }], { email: 's@b.co', phone: '1' });
      assert.match(mails[1].text, /price to be confirmed/); assert.match(mails[1].text, /deposit to be confirmed/); assert.ok(!mails[0].text.includes('Phone Buyer'));
      await orders.releaseExpired({ limit: 50 });
      assert.strictEqual((await orderRow(o.orderId)).status, 'placed', 'the expiry sweep leaves it alone');
    } finally { await saveSettings({ shop_delivery_charge: 0 }); }
  });

  await test('order to confirm: the last unit goes to one buyer only', async () => {
    await addProduct('c-last', { price: 900, stock: 1, sale: false });
    const rs = await Promise.allSettled([1, 2, 3].map(() => confirmOrder({ items: [{ id: 'c-last', qty: 1 }] })));
    assert.strictEqual(rs.filter((r) => r.status === 'fulfilled').length, 1);
    assert.strictEqual(await stockOf('c-last'), 0);
  });

  await test('order to confirm: same key gives the same order, a wrong mode or total is refused, and it can never be paid online', async () => {
    const cart = { items: [{ id: 'c-price', qty: 1 }] };
    const phone = nextPhone();
    const a = await confirmOrder(cart, { key: 'c-same-key-1', phone });
    const b = await confirmOrder(cart, { key: 'c-same-key-1', phone });
    assert.deepStrictEqual([b.orderId, b.token, b.status], [a.orderId, a.token, 'placed']);
    await rejectsWith(confirmOrder(cart, { mode: 'online' }), 'mode_changed');
    await rejectsWith(confirmOrder(cart, { expected: 1 }), 'price_changed');
    await addProduct('c-online', { price: 500, stock: 3 });
    await rejectsWith(confirmOrder({ items: [{ id: 'c-online', qty: 1 }] }, { mode: 'confirm' }), 'mode_changed');
    await db.query(`UPDATE medico_products SET stock_qty = 0 WHERE id = 'c-online'`);
    await rejectsWith(confirmOrder({ items: [{ id: 'c-online', qty: 1 }] }), 'item_unavailable');
  });

  await test('order to confirm: three waiting orders per phone a day; a past date blocks only its own line', async () => {
    const cart = { items: [{ id: 'c-none', qty: 1 }] };
    const phone = nextPhone();
    for (let i = 0; i < 3; i += 1) await confirmOrder(cart, { phone });
    await rejectsWith(confirmOrder(cart, { phone }), 'too_many_requests');
    const q = await orders.quote({ items: cart.items, rentals: [{ id: 'c-rent', from: tomorrow(-2), to: tomorrow(1), qty: 1 }, { id: 'c-rent', from: tomorrow(1), to: tomorrow(2), qty: 2 }] });
    assert.deepStrictEqual(q.rentals.map((l) => l.ok), [false, true]); assert.strictEqual(q.items[0].ok, true); assert.strictEqual(q.canOrder, false);
    const over = await orders.quote({ items: [], rentals: [1, 2].map((n) => ({ id: 'c-rent', from: tomorrow(n), to: tomorrow(4), qty: n })) });
    assert.ok(over.rentals.every((l) => l.reason === 'no_availability'), 'two lines of one product share its units');
  });

  await test('the full flow over HTTP: quote, order, verify', async () => {
    await addProduct('flow-1', { stock: 2 });
    const items = [{ id: 'flow-1', qty: 1 }];
    const q = await http('POST', '/api/shop/quote', JSON.stringify({ items }));
    assert.strictEqual(q.json.success, true);
    const o = await http('POST', '/api/shop/order', JSON.stringify({
      items, buyer: { name: 'Flow Buyer', phone: '+91 94190 08453' }, address: addr, expectedTotalPaise: q.json.totalPaise, idempotencyKey: 'flow-key-12345', consent: { data: true, marketing: false },
    }));
    assert.strictEqual(o.status, 200, JSON.stringify(o.json));
    assert.deepStrictEqual(Object.keys(o.json).sort(), ['amountPaise', 'keyId', 'orderId', 'razorpayOrderId', 'success', 'token']);
    assert.strictEqual(o.json.keyId, process.env.RAZORPAY_KEY_ID);
    const p = fake.pay(o.json.razorpayOrderId);
    const v = await http('POST', '/api/shop/verify', JSON.stringify({ razorpay_order_id: o.json.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: checkoutSig(o.json.razorpayOrderId, p.id) }));
    assert.deepStrictEqual([v.status, v.json.status], [200, 'paid']);
    const bad = await http('POST', '/api/shop/verify', JSON.stringify({ razorpay_order_id: o.json.razorpayOrderId, razorpay_payment_id: p.id, razorpay_signature: 'x' }));
    assert.deepStrictEqual([bad.status, bad.json.success, bad.json.code], [400, false, 'bad_signature']);
  });

  // ---------- offers ----------
  await db.query(`UPDATE medico_rental_requests SET status = 'cancelled' WHERE status = 'requested'`);
  await addProduct('of-a', { price: 999.99, stock: 60 });
  await addProduct('of-b', { price: 333.33, stock: 60 });
  const offer = (o) => offers.saveOffer({ kind: 'percent', value: 10, applies_to: 'sale', active: true, name: 'Test offer', ...o }, 'test');
  const noOffers = () => db.query(`UPDATE medico_offers SET active = FALSE`);
  const istDay = (n) => new Date(Date.now() + (5.5 * 3600 + n * 86400) * 1000).toISOString().slice(0, 10);
  const cart = [{ id: 'of-a', qty: 1 }, { id: 'of-b', qty: 2 }]; // 1666.65

  await test('offer: an automatic discount is in the quote, the order, its lines and the amount charged', async () => {
    await noOffers(); await offer({});
    const q = await orders.quote({ items: cart });
    assert.strictEqual(q.discountPaise, 16667);
    assert.strictEqual(q.totalPaise, 166665 - 16667 + q.deliveryPaise);
    assert.deepStrictEqual(q.offer, { name: 'Test offer', code: '' });
    const o = await place(cart);
    const row = await orderRow(o.orderId);
    assert.strictEqual(o.amountPaise, q.totalPaise);
    assert.strictEqual(row.discount_paise, 16667);
    assert.strictEqual(row.total_paise, row.subtotal_paise - row.discount_paise + row.delivery_paise);
    const lines = await db.query(`SELECT unit_price_paise * qty AS line, discount_paise FROM medico_order_items WHERE order_id = $1`, [o.orderId]);
    assert.strictEqual(lines.reduce((n, l) => n + l.discount_paise, 0), 16667);
    assert.ok(lines.every((l) => l.discount_paise >= 0 && l.discount_paise <= l.line));
    assert.strictEqual((await orders.getOrder(o.orderId, o.token)).order.discountPaise, 16667);
    const items = await db.query(`SELECT title, qty, unit_price_paise FROM medico_order_items WHERE order_id = $1`, [o.orderId]);
    assert.ok(mail.compose(row, items, { email: 'a@b.co', phone: '1' })[0].text.includes('Discount, Test offer: -'));
  });

  await test('offer: shared out over any lines, the parts always add up and never pass a line', async () => {
    for (let i = 0; i < 300; i += 1) {
      const amounts = Array.from({ length: 1 + (i % 7) }, () => 1 + Math.floor(Math.random() * 4e6));
      const sum = amounts.reduce((a, b) => a + b, 0);
      const d = Math.floor(Math.random() * sum);
      const parts = offers.shareOut(d, amounts);
      assert.strictEqual(parts.reduce((a, b) => a + b, 0), d);
      assert.ok(parts.every((p, k) => p >= 0 && p <= amounts[k]));
    }
  });

  await test('offer: codes. The better of the two wins, and a bad code explains itself without failing the quote', async () => {
    await noOffers(); await offer({}); await offer({ name: 'Big code', code: 'big20', value: 20, min_spend: 1000 }); await offer({ name: 'Small', code: 'SMALL5', value: 5 });
    await offer({ name: 'Rent only', code: 'RENT', applies_to: 'rental' }); await offer({ name: 'Over', code: 'OVER', ends_on: istDay(-1) }); await offer({ name: 'Soon', code: 'SOON', starts_on: istDay(2) });
    const q = (code, items = cart) => orders.quote({ items, code });
    assert.strictEqual((await q(' Big20 ')).discountPaise, 33333);
    assert.deepStrictEqual((await q('BIG20')).offer, { name: 'Big code', code: 'BIG20' });
    const small = await q('SMALL5'); assert.strictEqual(small.discountPaise, 16667); assert.match(small.codeError, /already saves you more/);
    assert.match((await q('RENT')).codeError, /rentals only/);
    assert.match((await q('OVER')).codeError, /ended/);
    assert.match((await q('SOON')).codeError, /not valid/);
    assert.match((await q("' OR 1=1 --")).codeError, /not valid/);
    assert.match((await q('BIG20', [{ id: 'of-b', qty: 1 }])).codeError, /₹1,000 or more/);
    assert.strictEqual((await q('')).codeError, '');
  });

  await test('offer: a fixed amount never makes an order free, and free delivery is judged before it', async () => {
    await noOffers(); await offer({ kind: 'fixed', value: 5000 });
    await saveSettings({ shop_delivery_charge: 100, shop_free_delivery_above: 1000 });
    try {
      const q = await orders.quote({ items: cart });
      assert.strictEqual(q.deliveryPaise, 0); assert.strictEqual(q.totalPaise, 100);
    } finally { await saveSettings({ shop_delivery_charge: 0, shop_free_delivery_above: 0 }); }
    await noOffers(); await offer({ value: 50, max_discount: 200 });
    assert.strictEqual((await orders.quote({ items: cart })).discountPaise, 20000);
  });

  await test('offer: a limit of one use holds against two buyers, comes back on cancel, and does not block its own holder', async () => {
    await noOffers(); await offer({ code: 'ONCE', value: 30, usage_limit: 1 });
    const both = await Promise.allSettled([place(cart, { code: 'ONCE' }), place(cart, { code: 'ONCE' })]);
    const won = both.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const withIt = (await Promise.all(won.map((o) => orderRow(o.orderId)))).filter((o) => o.offer_id);
    assert.strictEqual(withIt.length, 1, 'exactly one order used the code');
    both.filter((r) => r.status === 'rejected').forEach((r) => assert.strictEqual(r.reason.code, 'price_changed'));
    assert.match((await orders.quote({ items: cart, code: 'ONCE' })).codeError, /used up/);
    const holder = won.find((o) => o.orderId === withIt[0].id);
    const mine = await orders.quote({ items: cart, code: 'ONCE', replaces: { orderId: holder.orderId, token: holder.token } });
    assert.strictEqual(mine.codeError, ''); assert.ok(mine.discountPaise > 0);
    await orders.releaseHold(holder.orderId, 'cancelled');
    assert.strictEqual((await orders.quote({ items: cart, code: 'ONCE' })).codeError, '');
  });

  await test('offer: a buyer who left the payment page can change the cart and order again with their one-use code', async () => {
    await noOffers(); await offer({ code: 'AGAIN', value: 30, usage_limit: 1 });
    const phone = nextPhone();
    const first = await place(cart, { code: 'AGAIN', phone });
    const replaces = { orderId: first.orderId, token: first.token };
    const items = [{ id: 'of-a', qty: 2 }];
    const q = await orders.quote({ items, code: 'AGAIN', replaces });
    const second = await orders.createOrder({ items, code: 'AGAIN', replaces, buyer: { name: 'Test Buyer', phone, email: '' }, address: addr, expectedTotalPaise: q.totalPaise, idempotencyKey: 'again-key-0001', consent: true }, nextIp());
    assert.ok((await orderRow(second.orderId)).discount_paise > 0);
    assert.strictEqual((await orderRow(first.orderId)).status, 'cancelled');
  });

  await test('offer: used up or edited between pricing and saving. The order is refused with the new total and no stock moves', async () => {
    await noOffers(); const { id } = await offer({ code: 'RACE', value: 30 });
    const before = await stockOf('of-a');
    const real = db.query; // edit the offer after the price is worked out, before the transaction starts
    const q = await orders.quote({ items: cart, code: 'RACE' });
    await offer({ id, code: 'RACE', value: 5 });
    const err = await rejectsWith(place(cart, { code: 'RACE', expected: q.totalPaise }), 'price_changed');
    assert.strictEqual(err.extra.newTotalPaise, 166665 - 8333); assert.strictEqual(err.extra.quote.discountPaise, 8333);
    const [stale] = await real(`SELECT id, version - 1 AS version FROM medico_offers WHERE id = $1`, [id]);
    await assert.rejects(db.transaction(offers.guard(stale)), /division by zero/);
    assert.strictEqual(await stockOf('of-a'), before);
  });

  await test('offer: the same request key returns the same order and discount after the offer has ended', async () => {
    await noOffers(); await offer({ value: 25 });
    const o = await place(cart, { key: 'offer-replay-key' });
    await noOffers();
    const again = await place(cart, { key: 'offer-replay-key' });
    assert.strictEqual(again.orderId, o.orderId); assert.strictEqual(again.amountPaise, o.amountPaise);
  });

  await test('offer on a rental: comes off the rent, never the deposit, and the live total matches the request', async () => {
    await noOffers(); await offer({ name: 'Rent offer', code: 'STAY', value: 20, applies_to: 'rental', usage_limit: 1 });
    await addProduct('rent-of', { sale: false, stock: null, rent: { perDay: 500, deposit: 5000, units: 3 } });
    const body = () => rentBody(1, 4, 1, { productId: 'rent-of', code: 'stay' });
    const q = await rental.quoteRental(body());
    assert.deepStrictEqual([q.rentPaise, q.depositPaise], [200000, 500000]);
    const r = await createRental(body(), nextIp());
    const { row } = r;
    assert.strictEqual(r.quote.totalPaise, 660000);
    assert.strictEqual((await orders.getOrder(r.order.orderId, r.order.token)).order.totalPaise, 660000);
    assert.deepStrictEqual([row.rent_paise, row.discount_paise, row.deposit_paise, row.offer_label], [200000, 40000, 500000, 'Rent offer (STAY)']);
    const count = async () => (await db.query(`SELECT count(*)::int AS n FROM medico_rental_requests`))[0].n;
    const before = await count();
    const err = await rejectsWith(createRental({ ...body(), expectedTotalPaise: 660000 }, nextIp()), 'price_changed');
    assert.strictEqual(err.extra.quote.totalPaise, 700000); assert.strictEqual(await count(), before, 'nothing saved at a price the customer did not see');
    const next = await createRental({ ...body(), expectedTotalPaise: 700000 }, nextIp());
    assert.strictEqual(next.row.discount_paise, 0); assert.match(next.quote.codeError, /used up/);
    assert.match((await orders.quote({ items: cart, code: 'STAY' })).codeError, /rentals only/);
    await db.query(`UPDATE medico_rental_requests SET status = 'cancelled' WHERE id = $1`, [r.requestId]);
    assert.strictEqual((await createRental(body(), nextIp())).row.discount_paise, 40000, 'a cancelled rental gives the use back');
  });

  await test('offer on a mixed cart: one use, shared over what it covers, order and rentals add up', async () => {
    const both = { items: cart, rentals: [{ id: 'rent-of', from: tomorrow(20), to: tomorrow(23), qty: 1 }] }; // 1666.65 + 2000 rent
    const run = async (applies_to, discount) => {
      await noOffers(); const { id } = await offer({ name: 'Mix', code: `MIX${applies_to}`, value: 10, applies_to, usage_limit: 1 });
      const o = await confirmOrder(both, { code: `MIX${applies_to}` });
      assert.strictEqual(o.q.discountPaise, discount, applies_to);
      const row = await orderRow(o.orderId);
      const [r] = await db.query(`SELECT * FROM medico_rental_requests WHERE order_id = $1`, [o.orderId]);
      assert.strictEqual(row.discount_paise + r.discount_paise, discount);
      assert.strictEqual(row.total_paise + r.rent_paise - r.discount_paise + r.deposit_paise, o.q.totalPaise);
      assert.strictEqual((await orders.getOrder(o.orderId, o.token)).order.totalPaise, o.q.totalPaise);
      assert.strictEqual((await offers.listOffers()).offers.find((x) => String(x.id) === String(id)).uses, 1);
      assert.match((await orders.quote({ ...both, code: `MIX${applies_to}` })).codeError, /used up/);
    };
    await run('both', 36667); await run('sale', 16667); await run('rental', 20000);
  });

  await test('strip: shows a live offer that can be used, in its real terms, and nothing else', async () => {
    await noOffers();
    assert.strictEqual(await offers.stripOffer(), null);
    await offer({ name: 'Hidden', code: 'SECRET' });
    assert.strictEqual(await offers.stripOffer(), null, 'an offer not marked for the strip stays private');
    await offer({ name: 'Winter offer', code: 'WINTER', min_spend: 5000, max_discount: 2000, show_strip: true, ends_on: '2099-12-31' });
    const s = await offers.stripOffer();
    assert.strictEqual(s.text, '10% off products over ₹5,000, up to ₹2,000 with code WINTER, until 31 Dec');
    assert.strictEqual(s.href, '/shop');
    await saveSettings({ shop_open: false });
    try { assert.strictEqual(await offers.stripOffer(), null, 'no product offer while the shop is closed'); } finally { await saveSettings({ shop_open: true }); }
    await noOffers(); await offer({ name: 'Both', applies_to: 'both', show_strip: true });
    assert.match((await offers.stripOffer()).text, /^10% off products and rentals/);
    await saveSettings({ shop_open: false });
    try { const c = await offers.stripOffer(); assert.strictEqual(c, null, 'rentals are ordered through the cart too'); } finally { await saveSettings({ shop_open: true }); }
    const r = await http('GET', '/api/shop/offers', '');
    assert.strictEqual(r.json.offer.name, 'Both');
    await noOffers();
  });

  await test('invariants: stock is never negative and every change has a stock move', async () => {
    const neg = await db.query(`SELECT id FROM medico_products WHERE stock_qty < 0`);
    assert.strictEqual(neg.length, 0);
    const rows = await db.query(`SELECT DISTINCT product_id FROM medico_stock_moves`);
    assert.ok(rows.length > 10, 'stock moves were logged');
  });

  await test('no network calls were made', async () => { assert.strictEqual(networkCalls, 0); });

  console.log(`\n${passed} passed, ${failed} failed`);
  await db.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
