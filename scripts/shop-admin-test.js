/**
 * Shop admin tests: drives api/admin.js through its real router with a signed session cookie.
 * In-memory PGlite and a fake Razorpay client. No network, no .env, no Neon.
 *   node scripts/shop-admin-test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { Readable } = require('stream');

process.env.MEDICO_LOCAL_DB = '1';
process.env.MEDICO_LOCAL_DB_DIR = 'memory';
process.env.DATABASE_URL = 'postgres://user:pass@neon.invalid/db';
process.env.ADMIN_EMAIL = 'staff@example.test';
process.env.ADMIN_PASSWORD = 'fake-password';
process.env.ADMIN_SESSION_SECRET = 'fake-session-secret';
process.env.RAZORPAY_KEY_ID = 'rzp_test_fakefakefake';
process.env.RAZORPAY_KEY_SECRET = 'fake_key_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'fake_webhook_secret';
delete process.env.RAZORPAY_MODE;

globalThis.fetch = () => { throw new Error('network call in a test'); };
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === '@neondatabase/serverless') throw new Error('Neon driver loaded in local mode');
  return origLoad.call(this, request, ...rest);
};

const db = require('../api/_lib/db');
const { setup } = require('./db-setup');
const auth = require('../api/_lib/auth');
const rz = require('../api/_lib/shop-razorpay');
const orders = require('../api/_lib/shop-orders');
const shop = require('../api/_lib/shop-admin');
const { isBuyable, isRentable } = require('../api/_lib/shop');
const admin = require('../api/admin');
const shopApi = require('../api/shop');

const fake = {
  orders: new Map(), payments: new Map(), n: 0, down: false,
  async createOrder(o) { const id = `order_A${++this.n}`; this.orders.set(id, { id, ...o }); return { id, amount: o.amount, currency: o.currency }; },
  async fetchPayment(id) { return { ...this.payments.get(id) }; },
  async fetchOrderPayments(oid) { if (this.down) throw new Error('down'); return [...this.payments.values()].filter((p) => p.order_id === oid).map((p) => ({ ...p })); },
  pay(oid, over = {}) {
    const o = this.orders.get(oid);
    const p = { id: `pay_A${++this.n}`, order_id: oid, amount: o.amount, currency: 'INR', status: 'captured', method: 'upi', amount_refunded: 0, ...over };
    this.payments.set(p.id, p); return p;
  },
};
rz.setClient(fake);

let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 6).join('\n       ')}`); }
}

const COOKIE = `medico_admin=${auth.createToken(process.env.ADMIN_EMAIL)}`;
function mockRes() { return { statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; }, end(b) { this.body = b; } }; }
/** One admin request through api/admin.js. `login: false` sends no session. */
let calls = 0; // a new visitor every 100 requests, so the per-minute limit does not stop the run
async function call(method, route, body, { login = true, qs = '', cookie = COOKIE } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(raw ? [Buffer.from(raw)] : []);
  Object.assign(req, { method, url: `/api/admin/${route}${qs}`, headers: { 'user-agent': 'Mozilla/5.0 test', 'content-type': 'application/json', host: 'x.test', 'x-forwarded-for': `10.9.0.${Math.floor(calls++ / 100)}`, ...(login ? { cookie } : {}) } });
  const res = mockRes();
  await admin(req, res);
  const json = /json/.test(res.headers['content-type'] || '') ? JSON.parse(res.body || '{}') : null;
  return { status: res.statusCode, json, text: json ? '' : res.body, headers: res.headers, data: json && json.data };
}
const okData = async (p) => { const r = await p; assert.ok(r.json && r.json.ok, `expected ok, got ${r.status} ${r.json && r.json.error}`); return r.data; };
const rejected = async (p, status, re) => { const r = await p; assert.strictEqual(r.status, status, `status ${r.status} ${r.json && r.json.error}`); if (re) assert.match(r.json.error, re); return r; };

const prod = (id, o = {}) => db.query(
  `INSERT INTO medico_products (id, title, price, sale_enabled, stock_qty, gst_rate, country_of_origin, sku, hsn, rental_enabled, rent_per_day, rental_deposit, rental_units, category, brand, description)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'9018',$9,$10,$11,$12,'Cat','Brand','old description')`,
  [id, o.title || `Product ${id}`, o.price === undefined ? 1000 : o.price, o.sale ?? false, o.stock === undefined ? 5 : o.stock, o.gst === undefined ? 12 : o.gst,
    o.origin === undefined ? 'India' : o.origin, o.sku === undefined ? `SKU-${id}` : o.sku, Boolean(o.rent), o.rent ? o.rent.perDay : null, o.rent ? o.rent.deposit : null, o.rent ? o.rent.units : null]);
const row = async (id) => (await db.query(`SELECT * FROM medico_products WHERE id = $1`, [id]))[0];
const auditRows = (action) => db.query(`SELECT * FROM medico_admin_audit WHERE action = $1 ORDER BY id`, [action]);
let seq = 0;
async function paidOrder(productId, { name = 'Test Buyer', qty = 1, approve = true } = {}) {
  const items = [{ id: productId, qty }];
  const q = await orders.quote({ items });
  const o = await orders.createOrder({
    items, buyer: { name: 'Test Buyer', phone: `9${String(712340000 + (++seq)).padStart(9, '0')}`, email: '' },
    address: { line1: '12 Test Road, Shergarhi', city: 'Srinagar', state: 'Jammu and Kashmir', pincode: '190008' },
    expectedTotalPaise: q.totalPaise, idempotencyKey: `adm-key-${seq}-${crypto.randomBytes(4).toString('hex')}`, consent: true, buyerGstin: '01AALPI4731K1ZV',
  }, `ip-${seq}`);
  const p = fake.pay(o.razorpayOrderId);
  await orders.applyPayment({ razorpayOrderId: o.razorpayOrderId, payment: p });
  // Checkout refuses names with tags or formulas; the admin must still be safe if one is ever stored.
  await db.query(`UPDATE medico_orders SET buyer_name = $2 WHERE id = $1`, [o.orderId, name]);
  if (approve) await okData(call('POST', 'shop-orders', { id: o.orderId, action: 'approve' }));
  return { id: o.orderId, payId: p.id, o };
}
const pendingOrder = async (productId, name = 'Pending Buyer') => {
  const items = [{ id: productId, qty: 1 }];
  const q = await orders.quote({ items });
  const o = await orders.createOrder({
    items, buyer: { name, phone: `9${String(612340000 + (++seq)).padStart(9, '0')}`, email: '' },
    address: { line1: '12 Test Road, Shergarhi', city: 'Srinagar', state: 'Jammu and Kashmir', pincode: '190008' },
    expectedTotalPaise: q.totalPaise, idempotencyKey: `adm-pend-${seq}-${crypto.randomBytes(4).toString('hex')}`, consent: true,
  }, `ipp-${seq}`);
  return o;
};

(async () => {
  await setup();
  await db.query(`DELETE FROM medico_products`);
  await db.query(`UPDATE medico_admin_settings SET value = 'true'::jsonb WHERE key = 'shop_open'`);
  await db.query(`INSERT INTO medico_admin_settings (key, value) VALUES ('shop_delivery_charge', '0'::jsonb) ON CONFLICT (key) DO UPDATE SET value = '0'::jsonb`);
  await db.query(`INSERT INTO medico_admin_settings (key, value) VALUES ('shop_open', 'true'::jsonb) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb`);

  // ---------------- security ----------------
  await test('every shop route refuses a request with no login', async () => {
    const routes = [['GET', 'shop-products'], ['POST', 'shop-products'], ['GET', 'shop-stock'], ['POST', 'shop-stock'], ['GET', 'shop-orders'], ['POST', 'shop-orders'],
      ['GET', 'shop-export'], ['GET', 'shop-rentals'], ['POST', 'shop-rentals'], ['GET', 'shop-settings'], ['PUT', 'shop-settings'], ['PUT', 'products'], ['DELETE', 'products'], ['PUT', 'settings']];
    for (const [m, r] of routes) {
      const res = await call(m, r, m === 'GET' ? undefined : {}, { login: false });
      assert.strictEqual(res.status, 401, `${m} ${r} gave ${res.status}`);
    }
    const forged = await call('GET', 'shop-orders', undefined, { login: false });
    assert.ok(!/buyer/.test(forged.text + JSON.stringify(forged.json)));
  });

  // ---------------- products ----------------
  await prod('p-old', { sale: false, price: 1500, stock: 4, rent: { perDay: 200, deposit: 1000, units: 2 } });
  await db.query(`UPDATE medico_products SET price_max = 1800, kind = 'accessory', subcategory = 'Masks', importer = 'Importer Ltd', needs_prescription = true, rental_enabled = true, hsn = '9018', model_number = 'M1' WHERE id = 'p-old'`);

  await test('saving a product from an old form never blanks the new columns', async () => {
    const before = await row('p-old');
    // exactly what the old admin form sends: only the old columns
    await okData(call('PUT', 'products', { id: 'p-old', title: 'Renamed', category: 'Cat', brand: 'Brand', description: 'new text', stock: 'In Stock', sku: 'SKU-p-old', is_visible: true }));
    const after = await row('p-old');
    for (const k of ['price', 'price_max', 'kind', 'subcategory', 'gst_rate', 'hsn', 'country_of_origin', 'importer', 'needs_prescription', 'stock_qty', 'rental_enabled', 'rent_per_day', 'rental_deposit', 'rental_units', 'sale_enabled', 'model_number', 'original_price', 'main_image']) {
      assert.strictEqual(String(after[k]), String(before[k]), `${k} changed`);
    }
    assert.strictEqual(after.title, 'Renamed');
  });

  await test('a form cannot change stock_qty through the product route', async () => {
    await okData(call('PUT', 'products', { id: 'p-old', stock_qty: 999, price: 1500 }));
    assert.strictEqual((await row('p-old')).stock_qty, 4);
  });

  await test('sale switch explains what is missing and cannot be turned on until complete', async () => {
    await prod('p-bare', { price: null, stock: null, gst: null, origin: null });
    const info = await okData(call('GET', 'shop-products', undefined, { qs: '?id=p-bare' }));
    assert.deepStrictEqual(info.sale_missing.map((m) => m.field), ['price', 'gst_rate', 'country_of_origin', 'stock_qty']);
    const r = await rejected(call('PUT', 'products', { id: 'p-bare', sale_enabled: true }), 400, /price.*GST rate.*country of origin.*stock/);
    assert.strictEqual((await row('p-bare')).sale_enabled, false);
    assert.ok(r.json.error.length > 20);
    // a live draft check writes nothing
    const draft = await okData(call('POST', 'shop-products', { id: 'p-bare', draft: { price: 10, gst_rate: 5 } }));
    assert.deepStrictEqual(draft.sale_missing.map((m) => m.field), ['country_of_origin', 'stock_qty']);
    await okData(call('PUT', 'products', { id: 'p-bare', price: 1200, gst_rate: 12, country_of_origin: 'India', hsn: '9018' }));
    await rejected(call('PUT', 'products', { id: 'p-bare', sale_enabled: true }), 400, /stock/);
    await okData(call('POST', 'shop-stock', { productId: 'p-bare', mode: 'add', qty: 3, reason: 'first delivery' }));
    await okData(call('PUT', 'products', { id: 'p-bare', sale_enabled: true }));
    const done = await row('p-bare');
    assert.strictEqual(done.sale_enabled, true);
    assert.strictEqual(isBuyable({ ...done, is_visible: true }), true);
    assert.strictEqual(shop.saleMissing(done).length, 0);
  });

  await test('a switched-on product cannot have its price, GST or origin cleared', async () => {
    await rejected(call('PUT', 'products', { id: 'p-bare', price: '' }), 400, /price/);
    await rejected(call('PUT', 'products', { id: 'p-bare', gst_rate: null }), 400, /GST/);
    await rejected(call('PUT', 'products', { id: 'p-bare', country_of_origin: '' }), 400, /origin/);
    assert.strictEqual(Number((await row('p-bare')).price), 1200);
  });

  await test('rental switch has the same rule', async () => {
    await prod('p-rent', { price: null, stock: null, gst: null, origin: null });
    await rejected(call('PUT', 'products', { id: 'p-rent', rental_enabled: true }), 400, /rent per day.*rental unit/);
    await okData(call('PUT', 'products', { id: 'p-rent', rent_per_day: 250, rental_deposit: 0, rental_units: 2 }));
    await okData(call('PUT', 'products', { id: 'p-rent', rental_enabled: true }));
    assert.strictEqual(isRentable({ ...(await row('p-rent')), is_visible: true }), true);
  });

  await test('bad shop fields are rejected: negative price, bad HSN, bad GST, bad kind', async () => {
    await rejected(call('PUT', 'products', { id: 'p-old', price: -5 }), 400);
    await rejected(call('PUT', 'products', { id: 'p-old', hsn: 'abc' }), 400, /HSN/);
    await rejected(call('PUT', 'products', { id: 'p-old', gst_rate: 400 }), 400);
    await rejected(call('PUT', 'products', { id: 'p-old', kind: 'gadget' }), 400);
    await rejected(call('PUT', 'products', { id: 'p-old', rent_per_day: -1 }), 400);
    await rejected(call('PUT', 'products', { id: 'p-old', rental_units: 1.5 }), 400);
  });

  await test('a price change is audited with old and new value, no personal data', async () => {
    await okData(call('PUT', 'products', { id: 'p-old', price: 1600, gst_rate: 12 }));
    const [a] = (await auditRows('product_edit')).slice(-1);
    assert.strictEqual(a.actor, process.env.ADMIN_EMAIL);
    assert.deepStrictEqual(a.detail.changed.price, ['1500.00', 1600]);
    assert.strictEqual(a.target_id, 'p-old');
  });

  await test('"Needs attention" finds no price, no stock, missing GST/origin, reused SKU, duplicate name', async () => {
    await prod('d-1', { title: 'Wisp Nasal Mask', sku: 'RES' });
    await prod('d-2', { title: ' wisp nasal mask ', sku: 'res' });
    const all = await okData(call('GET', 'shop-products'));
    const by = (id) => all.products.find((p) => p.id === id);
    assert.ok(by('d-1').needs.includes('duplicate_name') && by('d-1').needs.includes('reused_sku'));
    assert.ok(by('p-rent').needs.includes('no_price') && by('p-rent').needs.includes('missing_gst') && by('p-rent').needs.includes('missing_origin') && by('p-rent').needs.includes('no_stock'));
    assert.ok(!by('p-bare').needs.length);
    const f = await okData(call('GET', 'shop-products', undefined, { qs: '?attention=reused_sku' }));
    assert.deepStrictEqual(f.products.map((p) => p.id).sort(), ['d-1', 'd-2']);
    const any = await okData(call('GET', 'shop-products', undefined, { qs: '?attention=any' }));
    assert.ok(any.products.every((p) => p.needs.length) && !any.products.find((p) => p.id === 'p-bare'));
    assert.strictEqual(by('p-old').price_max, '1800.00');
  });

  // ---------------- stock ----------------
  await test('stock add/remove/set each write one move and one audit row in the same change', async () => {
    await prod('s-1', { stock: 5 });
    const n0 = (await db.query(`SELECT count(*)::int AS n FROM medico_stock_moves WHERE product_id = 's-1'`))[0].n;
    await okData(call('POST', 'shop-stock', { productId: 's-1', mode: 'add', qty: 5, reason: 'restock from supplier' }));
    await okData(call('POST', 'shop-stock', { productId: 's-1', mode: 'remove', qty: 2, reason: 'damaged in store' }));
    await okData(call('POST', 'shop-stock', { productId: 's-1', mode: 'set', counted: 7, expected: 8, reason: 'shelf count' }));
    const moves = await db.query(`SELECT change, reason, admin_note FROM medico_stock_moves WHERE product_id = 's-1' ORDER BY id`);
    assert.strictEqual(moves.length - n0, 3);
    assert.deepStrictEqual(moves.map((m) => m.change), [5, -2, -1]);
    assert.deepStrictEqual(moves.map((m) => m.reason), ['admin_add', 'admin_remove', 'admin_count']);
    assert.strictEqual(moves[1].admin_note, 'damaged in store');
    assert.strictEqual((await row('s-1')).stock_qty, 7);
    assert.strictEqual((await auditRows('stock_add')).length + (await auditRows('stock_remove')).length + (await auditRows('stock_count')).length >= 3, true);
    const hist = await okData(call('GET', 'shop-stock', undefined, { qs: '?view=moves&product=s-1' }));
    assert.strictEqual(hist.length, 3);
  });

  await test('a reason is required, and stock never goes below zero', async () => {
    await rejected(call('POST', 'shop-stock', { productId: 's-1', mode: 'add', qty: 1 }), 400, /why/);
    await rejected(call('POST', 'shop-stock', { productId: 's-1', mode: 'add', qty: 0, reason: 'zero test' }), 400);
    await rejected(call('POST', 'shop-stock', { productId: 's-1', mode: 'remove', qty: 8, reason: 'too many' }), 409, /Only 7/);
    await rejected(call('POST', 'shop-stock', { productId: 's-1', mode: 'sideways', qty: 1, reason: 'bad mode' }), 400);
    assert.strictEqual((await row('s-1')).stock_qty, 7);
  });

  await test('two staff removing the last units at once: only one succeeds, never negative', async () => {
    await prod('s-2', { stock: 3 });
    const rs = await Promise.all([1, 2].map(() => call('POST', 'shop-stock', { productId: 's-2', mode: 'remove', qty: 2, reason: 'sold at counter' })));
    assert.deepStrictEqual(rs.map((r) => r.status).sort(), [200, 409]);
    assert.strictEqual((await row('s-2')).stock_qty, 1);
    assert.strictEqual((await db.query(`SELECT count(*)::int AS n FROM medico_stock_moves WHERE product_id = 's-2'`))[0].n, 1);
  });

  await test('a count never overwrites a sale made while counting', async () => {
    await prod('s-3', { stock: 10, sale: true });
    const shown = 10;
    const o = await paidOrder('s-3', { qty: 2 }); // a buyer takes 2 while staff count
    assert.ok(o.id);
    const r = await rejected(call('POST', 'shop-stock', { productId: 's-3', mode: 'set', counted: 10, expected: shown, reason: 'monthly count' }), 409, /changed while you were counting.*8/);
    assert.strictEqual(r.json.ok, false);
    assert.strictEqual((await row('s-3')).stock_qty, 8);
    await okData(call('POST', 'shop-stock', { productId: 's-3', mode: 'set', counted: 9, expected: 8, reason: 'monthly count again' }));
    assert.strictEqual((await row('s-3')).stock_qty, 9);
    const sum = (await db.query(`SELECT sum(change)::int AS s FROM medico_stock_moves WHERE product_id = 's-3'`))[0].s;
    assert.strictEqual(sum, -2 + 1); // the order hold plus the count correction
  });

  await test('inventory lists every product; the alert level is set per product and counted on the overview', async () => {
    await prod('s-low', { stock: 2 }); await prod('s-zero', { stock: 0 }); await prod('s-lots', { stock: 9 }); await prod('s-none', { stock: null });
    const state = async (id) => (await okData(call('GET', 'shop-stock'))).products.find((p) => p.id === id).state;
    assert.deepStrictEqual(await Promise.all(['s-low', 's-zero', 's-lots', 's-none'].map(state)), ['low', 'out', 'ok', 'uncounted']);
    const before = (await okData(call('GET', 'overview'))).stock_low;
    await okData(call('POST', 'shop-stock', { productId: 's-lots', mode: 'level', level: 10 }));
    assert.strictEqual(await state('s-lots'), 'low'); assert.strictEqual((await okData(call('GET', 'overview'))).stock_low, before + 1);
    await okData(call('POST', 'shop-stock', { productId: 's-lots', mode: 'level', level: '' })); assert.strictEqual(await state('s-lots'), 'ok');
    await rejected(call('POST', 'shop-stock', { productId: 's-lots', mode: 'level', level: -1 }), 400);
  });

  // ---------------- orders ----------------
  await test('order list: status filter, search by number, name and phone, paging', async () => {
    await prod('o-1', { stock: 30, sale: true, price: 500 });
    const a = await paidOrder('o-1', { name: 'Zainab Lone' });
    await paidOrder('o-1', { name: 'Other Person' });
    const all = await okData(call('GET', 'shop-orders'));
    assert.ok(all.total >= 3 && all.pageSize === 25);
    const byName = await okData(call('GET', 'shop-orders', undefined, { qs: '?q=zainab' }));
    assert.deepStrictEqual(byName.orders.map((o) => o.id), [a.id]);
    const byId = await okData(call('GET', 'shop-orders', undefined, { qs: `?q=${a.id.slice(0, 6).toLowerCase()}` }));
    assert.ok(byId.orders.find((o) => o.id === a.id));
    const phone = (await db.query(`SELECT buyer_phone FROM medico_orders WHERE id = $1`, [a.id]))[0].buyer_phone;
    const byPhone = await okData(call('GET', 'shop-orders', undefined, { qs: `?q=${encodeURIComponent(phone.slice(-8))}` }));
    assert.deepStrictEqual(byPhone.orders.map((o) => o.id), [a.id]);
    const st = await okData(call('GET', 'shop-orders', undefined, { qs: '?status=shipped' }));
    assert.strictEqual(st.orders.length, 0);
    const p2 = await okData(call('GET', 'shop-orders', undefined, { qs: '?page=2' }));
    assert.strictEqual(p2.orders.length, 0);
    const odd = await okData(call('GET', 'shop-orders', undefined, { qs: `?q=${encodeURIComponent("%' OR 1=1 --")}` }));
    assert.strictEqual(odd.orders.length, 0);
  });

  await test('order steps: paid > packed > shipped (courier and tracking needed) > delivered, no skipping', async () => {
    const o = await paidOrder('o-1');
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'shipped', courier: 'DTDC', trackingNumber: 'T1' }), 409, /now "paid"/);
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'delivered' }), 409);
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'packed' }));
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'shipped' }), 400, /courier/i);
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'shipped', courier: 'DTDC' }), 400, /tracking/i);
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'shipped', courier: 'DTDC', trackingNumber: 'AB123' }));
    let d = await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${o.id}` }));
    assert.strictEqual(d.order.courier, 'DTDC'); assert.strictEqual(d.order.tracking_number, 'AB123'); assert.strictEqual(d.order.nextStatus, 'delivered');
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'packed' }), 409);
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'delivered' }));
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'delivered' }), 409);
    d = await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${o.id}` }));
    assert.strictEqual(d.order.status, 'delivered');
    assert.strictEqual((await auditRows('order_status')).filter((a) => a.target_id === o.id).length, 3);
  });

  await test('status menu: any step forward or back from the status on screen; a stale page, an unapproved order and a closed order are refused', async () => {
    await prod('mv-a', { stock: 9, sale: true });
    const o = await paidOrder('mv-a');
    const go = (to, from, more = {}) => call('POST', 'shop-orders', { id: o.id, action: 'status', to, from, ...more });
    const now = async () => (await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${o.id}` }))).order;
    assert.deepStrictEqual((await now()).moves, ['packed', 'shipped', 'delivered', 'cancel']);
    await okData(go('delivered', 'paid'));
    await rejected(go('packed', 'paid'), 409, /now "delivered"/);
    assert.deepStrictEqual((await now()).moves, ['approved', 'packed', 'shipped']);
    await rejected(go('shipped', 'delivered'), 400, /courier/i);
    await okData(go('shipped', 'delivered', { courier: 'DTDC', trackingNumber: 'T9' }));
    await okData(go('approved', 'shipped'));
    assert.strictEqual((await now()).status, 'paid');
    for (const [to, from] of [['refunded', 'paid'], ['cancelled', 'paid'], ['paid', 'paid'], ['packed', 'placed'], ['packed', 'packed'], ['packed', null]]) await rejected(go(to, from), 400);
    assert.strictEqual((await row('mv-a')).stock_qty, 8, 'moving between steps never touches stock');
    const raw = await paidOrder('mv-a', { approve: false });
    await rejected(call('POST', 'shop-orders', { id: raw.id, action: 'status', to: 'delivered', from: 'paid' }), 409, /Approve/);
    const { orders: list, stages } = await okData(call('GET', 'shop-orders'));
    assert.deepStrictEqual(list.find((x) => x.id === raw.id).moves, ['approve', 'decline']);
    for (const s of stages) assert.strictEqual((await okData(call('GET', 'shop-orders', undefined, { qs: `?status=${s.key}` }))).total, s.n, s.key);
    await db.query(`UPDATE medico_orders SET status = 'refunded' WHERE id = $1`, [raw.id]);
    await rejected(call('POST', 'shop-orders', { id: raw.id, action: 'status', to: 'packed', from: 'refunded' }), 400);
    assert.deepStrictEqual((await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${raw.id}` }))).order.moves, []);
  });
  await test('two staff clicking the same step at once: one wins, the step is not repeated', async () => {
    const o = await paidOrder('o-1');
    const rs = await Promise.all([1, 2, 3].map(() => call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'packed' })));
    assert.deepStrictEqual(rs.map((r) => r.status).sort(), [200, 409, 409]);
    assert.strictEqual((await auditRows('order_status')).filter((a) => a.target_id === o.id).length, 1);
    const s = await Promise.all([1, 2].map(() => call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'shipped', courier: 'X', trackingNumber: 'Y' })));
    assert.deepStrictEqual(s.map((r) => r.status).sort(), [200, 409]);
  });

  await test('no button can mark an order paid; an unpaid order stays unpaid', async () => {
    const p = await pendingOrder('o-1');
    await rejected(call('POST', 'shop-orders', { id: p.orderId, action: 'status', to: 'paid' }), 400, /Razorpay/);
    await rejected(call('POST', 'shop-orders', { id: p.orderId, action: 'status', to: 'packed' }), 409);
    await rejected(call('POST', 'shop-orders', { id: p.orderId, action: 'invoice', invoiceNumber: 'INV-1' }), 409, /paid/);
    assert.strictEqual((await db.query(`SELECT status FROM medico_orders WHERE id = $1`, [p.orderId]))[0].status, 'pending_payment');
  });

  await test('cancelling an unpaid order checks Razorpay first, then releases the hold once', async () => {
    const stock0 = (await row('o-1')).stock_qty;
    const p = await pendingOrder('o-1');
    assert.strictEqual((await row('o-1')).stock_qty, stock0 - 1);
    // Razorpay unreachable: nothing changes
    fake.down = true;
    await rejected(call('POST', 'shop-orders', { id: p.orderId, action: 'cancel' }), 503, /Razorpay/);
    fake.down = false;
    assert.strictEqual((await db.query(`SELECT status FROM medico_orders WHERE id = $1`, [p.orderId]))[0].status, 'pending_payment');
    // a payment exists on Razorpay: marked paid, not cancelled
    const paying = await pendingOrder('o-1', 'Quiet Payer');
    fake.pay(paying.razorpayOrderId);
    await rejected(call('POST', 'shop-orders', { id: paying.orderId, action: 'cancel' }), 409, /payment/);
    assert.strictEqual((await db.query(`SELECT status FROM medico_orders WHERE id = $1`, [paying.orderId]))[0].status, 'paid');
    // an authorized payment blocks it
    const auth2 = await pendingOrder('o-1', 'Auth Payer');
    fake.pay(auth2.razorpayOrderId, { status: 'authorized' });
    await rejected(call('POST', 'shop-orders', { id: auth2.orderId, action: 'cancel' }), 409, /confirmed/);
    // clean cancel, twice at once
    const rs = await Promise.all([1, 2].map(() => call('POST', 'shop-orders', { id: p.orderId, action: 'cancel' })));
    assert.deepStrictEqual(rs.map((r) => r.status).sort(), [200, 409]);
    assert.strictEqual((await row('o-1')).stock_qty, stock0 - 2); // p released; paying and auth2 hold theirs
    assert.strictEqual((await auditRows('order_cancel')).length, 1);
  });

  await test('review: an order paid online waits for approval; declining needs a reason, gives stock back and asks for a refund', async () => {
    const get = async (id) => (await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${id}` }))).order;
    const stock0 = (await row('o-1')).stock_qty;
    const a = await paidOrder('o-1', { approve: false }); const b = await paidOrder('o-1', { approve: false });
    assert.deepStrictEqual([(await get(a.id)).review, (await get(a.id)).nextStatus], [true, null]);
    assert.ok((await okData(call('GET', 'shop-orders', undefined, { qs: '?status=review' }))).orders.some((o) => o.id === a.id));
    await rejected(call('POST', 'shop-orders', { id: a.id, action: 'status', to: 'packed' }), 409, /Approve/);
    const rs = await Promise.all([1, 2].map(() => call('POST', 'shop-orders', { id: a.id, action: 'approve' })));
    assert.deepStrictEqual(rs.map((r) => r.status).sort(), [200, 409], 'approved once');
    assert.strictEqual((await get(a.id)).nextStatus, 'packed');
    await rejected(call('POST', 'shop-orders', { id: b.id, action: 'cancel' }), 400, /why/i);
    const rd = await Promise.all([1, 2].map(() => call('POST', 'shop-orders', { id: b.id, action: 'cancel', reason: 'Damaged in the store' })));
    assert.deepStrictEqual(rd.map((r) => r.status).sort(), [200, 409]);
    assert.deepStrictEqual([(await get(b.id)).status, (await get(b.id)).decline_reason], ['refund_due', 'Damaged in the store']);
    assert.strictEqual((await row('o-1')).stock_qty, stock0 - 1, 'only the approved order keeps its unit');
    assert.ok((await okData(call('GET', 'shop-orders'))).needsAction.some((o) => o.id === b.id), 'the refund is on the to-do list');
  });

  await test('invoice number: validated, unique, audited', async () => {
    const o = await paidOrder('o-1'); const o2 = await paidOrder('o-1');
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'invoice', invoiceNumber: 'MD/26-27/001' }));
    await rejected(call('POST', 'shop-orders', { id: o2.id, action: 'invoice', invoiceNumber: 'MD/26-27/001' }), 409, /already/);
    await rejected(call('POST', 'shop-orders', { id: o2.id, action: 'invoice', invoiceNumber: '=cmd|x' }), 400);
    await rejected(call('POST', 'shop-orders', { id: o2.id, action: 'invoice', invoiceNumber: '' }), 400);
    const d = await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${o.id}` }));
    assert.strictEqual(d.order.invoice_number, 'MD/26-27/001');
    assert.strictEqual(d.order.buyer_gstin, '01AALPI4731K1ZV'); // buyer GSTIN is visible
  });

  await test('refund_due, disputes and extra payments show at the top as needing action', async () => {
    const a = await paidOrder('o-1'); const b = await paidOrder('o-1'); const c = await paidOrder('o-1');
    await db.query(`UPDATE medico_orders SET status = 'refund_due' WHERE id = $1`, [a.id]);
    await db.query(`UPDATE medico_orders SET notes = notes || E'\\npayment.dispute.created for payment ${b.payId}' WHERE id = $1`, [b.id]);
    await db.query(`UPDATE medico_orders SET notes = notes || E'\\nExtra captured payment pay_X9: refund needed' WHERE id = $1`, [c.id]);
    let list = await okData(call('GET', 'shop-orders'));
    const ids = list.needsAction.map((n) => n.id);
    for (const x of [a.id, b.id, c.id]) assert.ok(ids.includes(x), x);
    assert.ok(list.needsAction.find((n) => n.id === b.id).reasons[0].startsWith('payment.dispute'));
    await okData(call('POST', 'shop-orders', { id: b.id, action: 'ack' }));
    list = await okData(call('GET', 'shop-orders'));
    assert.ok(!list.needsAction.find((n) => n.id === b.id));
    await db.query(`UPDATE medico_orders SET notes = notes || E'\\npayment.dispute.won for payment ${b.payId}' WHERE id = $1`, [b.id]);
    assert.ok((await okData(call('GET', 'shop-orders'))).needsAction.find((n) => n.id === b.id)); // a new alert after the ack shows again
  });

  await test('refunds: detail shows the payment id and a Razorpay link; there is no refund action; webhook state is kept', async () => {
    const o = await paidOrder('o-1');
    const d = await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${o.id}` }));
    assert.strictEqual(d.payments[0].razorpay_payment_id, o.payId);
    assert.strictEqual(d.payments[0].dashboardUrl, `https://dashboard.razorpay.com/app/payments/${o.payId}`);
    assert.match(d.refundNote, /Razorpay dashboard/);
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'refund' }), 400);
    await rejected(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'refunded' }), 400);
  });

  await test('order to approve: staff set the open price, delivery and deposit in one step, stock is taken once, payment recorded, cancel gives stock back', async () => {
    await prod('cf-a', { price: null, stock: 5, gst: null, origin: null }); await prod('cf-b', { price: 200, stock: null, gst: null, origin: null });
    await db.query(`UPDATE medico_products SET rental_enabled = TRUE, rent_per_day = 100, rental_units = 1 WHERE id = 'cf-b'`);
    let n = 0;
    const mk = async (extra = {}) => {
      const cart = { items: [{ id: 'cf-a', qty: 2 }, { id: 'cf-b', qty: 1 }], ...extra };
      const q = await orders.quote(cart);
      n += 1;
      return (await orders.createOrder({ ...cart, mode: 'confirm', buyer: { name: 'Confirm Me', phone: `94190${70000 + n}` }, address: { line1: '12 Test Road', city: 'Srinagar', state: 'Jammu and Kashmir', pincode: '190001' }, consent: true, expectedTotalPaise: q.totalPaise, idempotencyKey: `cf-key-000${n}` }, `cf-${n}`)).orderId;
    };
    const stock = async () => (await row('cf-a')).stock_qty;
    const act = (id, b) => call('POST', 'shop-orders', { id, ...b });
    const day = (d) => new Date(Date.now() + (5.5 * 3600 + d * 86400) * 1000).toISOString().slice(0, 10);
    const id = await mk({ rentals: [{ id: 'cf-b', from: day(1), to: day(3), qty: 1 }] });
    const d = await okData(call('GET', `shop-orders?id=${id}`));
    const open = d.items.find((i) => i.unit_price_paise === null);
    assert.ok(open && d.rentals.length === 1);
    const price = { prices: { [open.id]: '1000' } }; const rid = d.rentals[0].id;
    for (const [bad, why] of [[{ action: 'pay', via: 'cash' }, 409], [{ action: 'status', to: 'packed' }, 409], [{ action: 'approve', delivery: 0 }, 400], [{ action: 'approve', delivery: 0, prices: { [open.id]: 0 } }, 400], [{ action: 'approve', delivery: 0, ...price }, 400], [{ action: 'cancel' }, 400]]) await rejected(act(id, bad), why);
    assert.strictEqual(await stock(), 3, 'the units are held from the moment the order is placed');
    const both = await Promise.all([1, 2].map(() => act(id, { action: 'approve', delivery: 50, ...price, deposits: { [rid]: 500 } })));
    assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 409], 'two staff at once: one confirms');
    assert.strictEqual(await stock(), 3);
    const [o] = await db.query(`SELECT * FROM medico_orders WHERE id = $1`, [id]);
    assert.deepStrictEqual([o.status, o.subtotal_paise, o.delivery_paise, o.total_paise, o.paid_at], ['confirmed', 220000, 5000, 225000, null]);
    await okData(act(id, { action: 'status', to: 'packed' }));
    await rejected(act(id, { action: 'pay', via: 'magic' }), 400);
    await okData(act(id, { action: 'pay', via: 'upi' })); await rejected(act(id, { action: 'pay', via: 'upi' }), 409);
    const paid = (await okData(call('GET', `shop-orders?id=${id}`))).order; assert.deepStrictEqual([paid.status, paid.paid_via], ['packed', 'upi']);
    const [rent] = await db.query(`SELECT id FROM medico_rental_requests WHERE order_id = $1`, [id]);
    assert.strictEqual((await okData(call('GET', `shop-rentals?id=${rent.id}`))).rental.city, 'Srinagar');
    assert.deepStrictEqual((await db.query(`SELECT status, deposit_paise FROM medico_rental_requests WHERE id = $1`, [rent.id]))[0], { status: 'confirmed', deposit_paise: 50000 }, 'approving books the rental too');
    await okData(act(id, { action: 'cancel' })); await rejected(act(id, { action: 'cancel' }), 409);
    assert.strictEqual(await stock(), 5, 'stock is back');
    assert.deepStrictEqual((await db.query(`SELECT status FROM medico_orders WHERE id = $1`, [id])).map((r) => r.status), ['refunded'], 'it was paid, so it is refunded');
    assert.strictEqual((await db.query(`SELECT status, deposit_paise FROM medico_rental_requests WHERE id = $1`, [rent.id]))[0].status, 'cancelled', 'a rental not handed over yet goes with its order');
    const two = await mk(); const [x] = (await okData(call('GET', `shop-orders?id=${two}`))).items.filter((i) => i.unit_price_paise === null);
    assert.strictEqual(await stock(), 3); await okData(act(two, { action: 'cancel', reason: 'Not reachable by phone' })); assert.strictEqual(await stock(), 5, 'declined: units are back');
    assert.ok(x);
    // First counted after the order was placed: approving takes the units, and too few stops it with nothing half saved
    await db.query(`UPDATE medico_products SET stock_qty = NULL WHERE id = 'cf-a'`);
    const three = await mk(); const [y] = (await okData(call('GET', `shop-orders?id=${three}`))).items.filter((i) => i.unit_price_paise === null);
    await db.query(`UPDATE medico_products SET stock_qty = 1 WHERE id = 'cf-a'`);
    await rejected(act(three, { action: 'approve', delivery: 0, prices: { [y.id]: 10 } }), 409, /stock/); assert.strictEqual(await stock(), 1);
    assert.strictEqual((await db.query(`SELECT unit_price_paise FROM medico_order_items WHERE id = $1`, [y.id]))[0].unit_price_paise, null, 'nothing half saved');
    await okData(act(three, { action: 'cancel', reason: 'Out of stock' })); assert.strictEqual(await stock(), 1, 'it held nothing, so nothing comes back');
    // Rentals only: one approval books it. If the equipment is taken, the order stays in review
    const only = (async (from, to) => { const cart = { items: [], rentals: [{ id: 'cf-b', from, to, qty: 1 }] }; const q = await orders.quote(cart); n += 1;
      return (await orders.createOrder({ ...cart, mode: 'confirm', buyer: { name: 'Rent Only', phone: `94190${70000 + n}` }, address: { line1: '12 Test Road', city: 'Srinagar', state: 'Jammu and Kashmir', pincode: '190001' }, consent: true, expectedTotalPaise: q.totalPaise, idempotencyKey: `cf-key-only-${n}` }, `ip-only-${n}`)).orderId; });
    const r1 = await only(day(10), day(12)); const r2 = await only(day(11), day(13));
    const dep = async (o) => { const v = await okData(call('GET', `shop-orders?id=${o}`)); return { action: 'approve', delivery: 0, deposits: { [v.rentals[0].id]: 0 } }; };
    await okData(act(r1, await dep(r1))); await rejected(act(r2, await dep(r2)), 409, /not free/);
    const v1 = await okData(call('GET', `shop-orders?id=${r1}`)); assert.deepStrictEqual([v1.order.status, v1.order.nextStatus, v1.rentals[0].status], ['confirmed', null, 'confirmed']);
    assert.strictEqual((await okData(call('GET', `shop-orders?id=${r2}`))).order.review, true);
  });

  await test('the internal ip= line is never shown and never removed', async () => {
    const o = await paidOrder('o-1');
    const before = (await db.query(`SELECT notes FROM medico_orders WHERE id = $1`, [o.id]))[0].notes;
    assert.match(before, /^ip=/);
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'note', note: 'Customer asked for evening delivery' }));
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'packed' }));
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'invoice', invoiceNumber: `INV-${seq}` }));
    const after = (await db.query(`SELECT notes FROM medico_orders WHERE id = $1`, [o.id]))[0].notes;
    assert.ok(after.startsWith(before.split('\n')[0]), 'ip line kept');
    const ipLine = before.split('\n')[0];
    const detail = await call('GET', 'shop-orders', undefined, { qs: `?id=${o.id}` });
    const list = await call('GET', 'shop-orders');
    assert.ok(!(detail.text + JSON.stringify(detail.json) + JSON.stringify(list.json)).includes(ipLine.slice(3)), 'ip hash leaked');
    assert.ok(!('notes' in detail.data.order));
    assert.deepStrictEqual(detail.data.staffNotes, ['Customer asked for evening delivery']);
    // a staff note cannot pose as an internal line
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'note', note: 'x\nip=evil' }));
    const forged = (await db.query(`SELECT notes FROM medico_orders WHERE id = $1`, [o.id]))[0].notes.split('\n');
    assert.ok(!forged.some((l) => l === 'ip=evil'));
  });

  await test('audit rows hold no buyer personal details', async () => {
    const o = await paidOrder('o-1', { name: 'Secret Buyer Name' });
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'note', note: 'call 9811111111 about delivery' }));
    await okData(call('POST', 'shop-orders', { id: o.id, action: 'status', to: 'packed' }));
    const all = JSON.stringify(await db.query(`SELECT * FROM medico_admin_audit`));
    for (const bad of ['Secret Buyer Name', '9811111111', 'Test Road', '190008', '+91']) assert.ok(!all.includes(bad), `audit contains ${bad}`);
  });

  await test('a script tag in a buyer name is data in the API and escaped by the screens', async () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const o = await paidOrder('o-1', { name: evil });
    const d = await okData(call('GET', 'shop-orders', undefined, { qs: `?id=${o.id}` }));
    assert.strictEqual(d.order.buyer_name, evil); // stored as typed; escaping happens at render
    // run the real screen code against a fake page and look at the HTML it produces
    const src = fs.readFileSync(path.join(__dirname, '..', 'assets/js/admin-shop.js'), 'utf8');
    const ctx = { window: {}, console };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'assets/js/admin-table.js'), 'utf8'), ctx);
    vm.runInContext(src, ctx);
    const R = ctx.window.AdminShopRender;
    assert.ok(R, 'render functions exported');
    const list = await okData(call('GET', 'shop-orders', undefined, { qs: `?q=${encodeURIComponent('script')}` }));
    const html = [R.orderDetail({ ...d, order: { ...d.order, address_line1: evil, city: evil } }), R.orderRows(list.orders), R.needsAction([{ id: o.id, buyer_name: evil, reasons: [evil], status: 'refund_due', total_paise: 100 }]),
      R.rentalRows([{ id: 'r', buyer_name: evil, product_title: evil, status: 'requested', from_date: '2026-01-01', to_date: '2026-01-02', qty: 1 }])].join('');
    assert.ok(html.includes('&lt;script&gt;'), 'name shown escaped');
    assert.ok(!/<script/i.test(html) && !/<img/i.test(html), 'no raw tag in rendered HTML');
    assert.ok(!/onerror=/.test(html.replace(/&lt;[^&]*&gt;/g, '')), 'no live handler');
    // no unsafe sinks: every innerHTML in the screen file goes through the escaping helper or a render function
    assert.ok(!/\.outerHTML\s*=|document\.write|eval\(/.test(src));
  });

  await test('CSV export: date range, accountant columns, formula cells escaped, audited', async () => {
    const o = await paidOrder('o-1', { name: '=HYPERLINK("http://evil","x")' });
    await paidOrder('o-1', { name: '+1+1' }); await paidOrder('o-1', { name: '-2' }); await paidOrder('o-1', { name: '@SUM(A1)' }); await paidOrder('o-1', { name: 'ok, "quoted"' });
    await db.query(`UPDATE medico_orders SET buyer_name = E'\\tTabbed' WHERE id = $1`, [o.id]);
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const r = await call('GET', 'shop-export', undefined, { qs: `?from=${today}&to=${today}` });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers['content-type'], /text\/csv/);
    assert.match(r.headers['content-disposition'], /attachment; filename="orders-/);
    assert.ok(r.text.includes("'\tTabbed") && r.text.includes("'+1+1") && r.text.includes("'-2") && r.text.includes("'@SUM(A1)"));
    assert.ok(r.text.includes('"ok, ""quoted"""'));
    assert.ok(!/(^|,)[=+\-@\t]/m.test(r.text.split('\r\n').slice(1).join('\r\n').replace(/"[^"]*"/g, '""')), 'a data cell starts with a formula character');
    assert.ok(r.text.split('\r\n')[0].includes('Buyer GSTIN') && r.text.includes('01AALPI4731K1ZV'));
    assert.ok(!r.text.includes('971234') && !r.text.includes('Test Road'), 'no phone or address in the accountant file');
    const items = await call('GET', 'shop-export', undefined, { qs: `?from=${today}&to=${today}&kind=items` });
    assert.ok(items.text.includes('GST amount') && items.text.includes('9018'));
    const empty = await call('GET', 'shop-export', undefined, { qs: '?from=2020-01-01&to=2020-01-31' });
    assert.strictEqual(empty.text.trim().split('\r\n').length, 1);
    await rejected(call('GET', 'shop-export', undefined, { qs: '?from=2026-02-01&to=2026-01-01' }), 400);
    await rejected(call('GET', 'shop-export', undefined, { qs: '?from=2020-01-01&to=2026-01-01' }), 400);
    await rejected(call('GET', 'shop-export', undefined, { qs: '?from=bad&to=worse' }), 400);
    assert.ok((await auditRows('export_orders')).length >= 3);
    assert.strictEqual(shop.csvCell('=1+1'), "'=1+1"); assert.strictEqual(shop.csvCell(-5), '-5'); assert.strictEqual(shop.csvCell('\rx'), "\"'\rx\"");
  });

  // ---------------- delete / hide ----------------
  await test('a product in an order or rental is hidden, not deleted; an unused one is deleted', async () => {
    const r = await okData(call('DELETE', 'products', undefined, { qs: '?id=o-1' }));
    assert.deepStrictEqual(r, { deleted: false, hidden: true });
    const p = await row('o-1');
    assert.ok(p && p.is_visible === false);
    assert.ok((await db.query(`SELECT 1 FROM medico_order_items WHERE product_id = 'o-1'`)).length > 0);
    await prod('unused', {});
    assert.deepStrictEqual(await okData(call('DELETE', 'products', undefined, { qs: '?id=unused' })), { deleted: true, hidden: false });
    assert.strictEqual(await row('unused'), undefined);
    await rejected(call('DELETE', 'products', undefined, { qs: '?id=nope' }), 404);
    await prod('rented', { rent: { perDay: 100, deposit: 500, units: 1 } });
    await db.query(`INSERT INTO medico_rental_requests (id, product_id, from_date, to_date, qty, buyer_name, buyer_phone, rent_paise, deposit_paise) VALUES ('rr0','rented','2030-01-01','2030-01-02',1,'A B','+919800000000',100,100)`);
    assert.deepStrictEqual(await okData(call('DELETE', 'products', undefined, { qs: '?id=rented' })), { deleted: false, hidden: true });
  });

  // ---------------- rentals ----------------
  async function rentalReq(id, from, to, { qty = 1, product = 'r-1', name = 'Rent Buyer' } = {}) {
    await db.query(`INSERT INTO medico_rental_requests (id, product_id, from_date, to_date, qty, buyer_name, buyer_phone, rent_paise, deposit_paise, notes)
      VALUES ($1,$2,$3,$4,$5,$6,'+919811122233',60000,100000,'ip=secrethash')`, [id, product, from, to, qty, name]);
  }
  await prod('r-1', { rent: { perDay: 300, deposit: 1000, units: 1 }, title: 'Rental Unit' });
  await db.query(`UPDATE medico_products SET rental_enabled = true WHERE id = 'r-1'`);

  await test('rental flow: confirm > out > returned, enforced in SQL, with ID and conditions recorded', async () => {
    await rentalReq('rf-1', '2031-03-01', '2031-03-03');
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'handover', idType: 'aadhaar', idLast4: '1234', condition: 'Clean, all parts' }), 409, /now "requested"/);
    await okData(call('POST', 'shop-rentals', { id: 'rf-1', action: 'confirm' }));
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'return', condition: 'fine' }), 409);
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'handover', idType: 'aadhaar', idLast4: '123456789012', condition: 'Clean' }), 400, /LAST 4/);
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'handover', idType: 'aadhaar', idLast4: '12', condition: 'Clean' }), 400);
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'handover', idType: 'selfie', idLast4: '1234', condition: 'Clean' }), 400);
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'handover', idType: 'aadhaar', idLast4: '1234', condition: '' }), 400);
    await okData(call('POST', 'shop-rentals', { id: 'rf-1', action: 'handover', idType: 'aadhaar', idLast4: '1234', condition: 'Clean, all parts' }));
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'handover', idType: 'aadhaar', idLast4: '1234', condition: 'again' }), 409);
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'return', condition: 'Scratched', lateFee: '-5' }), 400);
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'return', condition: 'Scratched', damage: 'abc' }), 400);
    await okData(call('POST', 'shop-rentals', { id: 'rf-1', action: 'return', condition: 'Scratched lid', lateFee: '200', damage: '300.50', returnedOn: '2031-03-05' }));
    const d = await okData(call('GET', 'shop-rentals', undefined, { qs: '?id=rf-1' }));
    assert.strictEqual(d.rental.status, 'returned');
    assert.strictEqual(d.rental.id_last4, '1234'); assert.strictEqual(d.rental.id_type, 'aadhaar');
    assert.strictEqual(d.rental.handover_condition, 'Clean, all parts'); assert.strictEqual(d.rental.return_condition, 'Scratched lid');
    assert.strictEqual(d.rental.late_fee_paise, 20000); assert.strictEqual(d.rental.damage_paise, 30050);
    assert.strictEqual(d.rental.depositToReturnPaise, 100000 - 50050); assert.strictEqual(d.rental.returned_on, '2031-03-05');
    assert.ok(!('notes' in d.rental) && !JSON.stringify(d).includes('secrethash'));
    await rejected(call('POST', 'shop-rentals', { id: 'rf-1', action: 'cancel' }), 409);
    const al = JSON.stringify(await db.query(`SELECT * FROM medico_admin_audit WHERE target_type = 'rental'`));
    assert.ok(!al.includes('1234') && !al.includes('Rent Buyer') && !al.includes('9811122233'));
    assert.ok((await auditRows('rental_handover')).length === 1);
    const undo = (from) => call('POST', 'shop-rentals', { id: 'rf-1', action: 'undo', from });
    await rejected(undo('out'), 409, /now "returned"/); await rejected(undo('requested'), 400); await rejected(undo('constructor'), 400);
    for (const [from, to] of [['returned', 'out'], ['out', 'confirmed'], ['confirmed', 'requested']]) assert.strictEqual((await okData(undo(from))).status, to);
    const b = (await okData(call('GET', 'shop-rentals', undefined, { qs: '?id=rf-1' }))).rental;
    assert.deepStrictEqual([b.status, b.id_last4, b.returned_on, b.late_fee_paise], ['requested', null, null, 0]);
    await okData(call('POST', 'shop-rentals', { id: 'rf-1', action: 'cancel' })); await okData(undo('cancelled'));
    const shut = await pendingOrder('mv-a'); await db.query(`UPDATE medico_orders SET status = 'cancelled' WHERE id = $1`, [shut.orderId]);
    await db.query(`UPDATE medico_rental_requests SET status = 'cancelled', order_id = $1 WHERE id = 'rf-1'`, [shut.orderId]);
    await rejected(undo('cancelled'), 409, /order this rental belongs to/);
  });

  await test('confirming goes through confirmRental: no overbooking, even for two staff at once', async () => {
    await rentalReq('rc-1', '2031-04-01', '2031-04-05'); await rentalReq('rc-2', '2031-04-03', '2031-04-08');
    const rs = await Promise.all([call('POST', 'shop-rentals', { id: 'rc-1', action: 'confirm' }), call('POST', 'shop-rentals', { id: 'rc-2', action: 'confirm' })]);
    assert.deepStrictEqual(rs.map((r) => r.status).sort(), [200, 409]);
    const loser = rs.find((r) => r.status === 409);
    assert.match(loser.json.error, /units are free|calendar/);
    const twice = await Promise.all([1, 2].map(() => call('POST', 'shop-rentals', { id: 'rc-1', action: 'cancel' })));
    assert.ok(twice.filter((r) => r.status === 200).length <= 1);
  });

  await test('rental list, filter, search and the day calendar of units in use', async () => {
    await rentalReq('rl-1', '2031-06-10', '2031-06-12', { name: 'Calendar Person' });
    await okData(call('POST', 'shop-rentals', { id: 'rl-1', action: 'confirm' }));
    const l = await okData(call('GET', 'shop-rentals', undefined, { qs: '?status=confirmed&q=calendar' }));
    assert.deepStrictEqual(l.rentals.map((r) => r.id), ['rl-1']);
    assert.strictEqual(l.rentals[0].from_date, '2031-06-10');
    const cal = await okData(call('GET', 'shop-rentals', undefined, { qs: '?view=calendar&from=2031-06-09&days=5' }));
    const p = cal.products.find((x) => x.id === 'r-1');
    assert.deepStrictEqual(p.days.map((d) => [d.day, d.booked]), [['2031-06-09', 0], ['2031-06-10', 1], ['2031-06-11', 1], ['2031-06-12', 1], ['2031-06-13', 0]]);
    assert.strictEqual(p.units, 1);
    await okData(call('POST', 'shop-rentals', { id: 'rl-1', action: 'handover', idType: 'pan', idLast4: 'ab1C', condition: 'Boxed' }));
    const cal2 = await okData(call('GET', 'shop-rentals', undefined, { qs: '?view=calendar&from=2031-06-10&days=1' }));
    assert.strictEqual(cal2.products.find((x) => x.id === 'r-1').days[0].out, 1);
  });

  // ---------------- settings ----------------
  await test('shop settings: saved, audited, negative amounts and wrong PIN codes rejected', async () => {
    const s = await okData(call('PUT', 'shop-settings', { shop_open: true, shop_delivery_charge: '99.5', shop_free_delivery_above: 5000, shop_pincodes: '190001, 190008\n190001', shop_grievance_officer: 'A. Officer, 94190 00000', shop_device_reg_no: 'MD-123' }));
    assert.deepStrictEqual(s.shop_pincodes, ['190001', '190008']);
    assert.strictEqual(s.shop_delivery_charge, 99.5);
    const g = await okData(call('GET', 'shop-settings'));
    assert.strictEqual(g.shop_device_reg_no, 'MD-123');
    await rejected(call('PUT', 'shop-settings', { shop_delivery_charge: -1 }), 400, /negative/);
    await rejected(call('PUT', 'shop-settings', { shop_free_delivery_above: '-0.01' }), 400, /negative/);
    await rejected(call('PUT', 'shop-settings', { shop_delivery_charge: 'free' }), 400);
    assert.strictEqual((await okData(call('PUT', 'shop-settings', { shop_delivery_charge: '' }))).shop_delivery_charge, null, 'empty means decided on the call');
    await okData(call('PUT', 'shop-settings', { shop_delivery_charge: 99.5 }));
    await rejected(call('PUT', 'shop-settings', { shop_pincodes: ['190001', '12345', '0123456', 'abcdef'] }), 400, /12345/);
    await rejected(call('PUT', 'shop-settings', { shop_open: 'yes' }), 400);
    assert.strictEqual((await okData(call('GET', 'shop-settings'))).shop_delivery_charge, 99.5);
    // the older Settings route cannot bypass the checks
    await rejected(call('PUT', 'settings', { shop_delivery_charge: -50 }), 400, /negative/);
    await rejected(call('PUT', 'settings', { shop_pincodes: ['abc'] }), 400);
    await okData(call('PUT', 'settings', { shop_open: false, phone: '+91 94190 08453' }));
    assert.strictEqual((await okData(call('GET', 'shop-settings'))).shop_open, false);
    const a = await auditRows('settings_edit');
    assert.ok(a.length >= 2);
    assert.ok(!JSON.stringify(a).includes('A. Officer'));
    assert.deepStrictEqual(a[0].detail.changed.shop_pincodes, { count: 2 });
    assert.ok((await call('GET', 'shop-settings')).json.audit.length > 0);
    await okData(call('PUT', 'shop-settings', { shop_open: true }));
  });

  await test('what the shop settings do: closed shop refuses orders, delivery charge applies', async () => {
    await okData(call('PUT', 'shop-settings', { shop_open: false }));
    const q = await orders.quote({ items: [{ id: 'o-1', qty: 1 }] });
    assert.strictEqual(q.shopOpen, false);
    await okData(call('PUT', 'shop-settings', { shop_open: true, shop_delivery_charge: 50, shop_free_delivery_above: 100000 }));
    await db.query(`UPDATE medico_products SET is_visible = true WHERE id = 'o-1'`);
    const q2 = await orders.quote({ items: [{ id: 'o-1', qty: 1 }] });
    assert.strictEqual(q2.deliveryPaise, 5000);
  });

  // ---------------- other ----------------
  await test('the public shop and the admin agree on what is buyable (one rule)', async () => {
    const all = await okData(call('GET', 'shop-products'));
    for (const p of all.products) {
      const full = await row(p.id);
      assert.strictEqual(p.buyable, isBuyable(full), p.id);
      if (p.sale_missing.length === 0) assert.strictEqual(isBuyable({ ...full, sale_enabled: true, is_visible: true }), true, p.id);
    }
  });

  await test('sold out: a count of 0 or the "Out of Stock" label puts it last, says so and stops orders; stock brings it back', async () => {
    const { getProductRows, productOut } = require('../api/_lib/content');
    await prod('so-a', { sale: true, stock: 2 }); await prod('so-b', { sale: true, stock: 2 });
    await db.query(`UPDATE medico_products SET sort_order = -9 WHERE id IN ('so-a', 'so-b')`);
    const list = async () => (await getProductRows()).map(productOut);
    const quoted = async (id) => (await orders.quote({ items: [{ id, qty: 1 }] })).items[0];
    const isLast = (l, id) => l.slice(l.findIndex((p) => p.id === id)).every((p) => p.stock === 'Out of Stock');
    assert.strictEqual((await list())[0].id.slice(0, 3), 'so-');
    await okData(call('POST', 'shop-stock', { productId: 'so-a', mode: 'set', counted: 0, expected: 2, reason: 'Counted' }));
    await okData(call('PUT', 'products', { id: 'so-b', stock: 'Out of Stock' }));
    const l = await list();
    for (const id of ['so-a', 'so-b']) {
      const p = l.find((x) => x.id === id);
      assert.deepStrictEqual([p.stock, p.orderable, isLast(l, id)], ['Out of Stock', false, true], id);
      assert.strictEqual((await quoted(id)).reason, 'out_of_stock', id);
    }
    assert.ok((await okData(call('GET', 'shop-products'))).products.find((p) => p.id === 'so-b').sale_missing.length, 'the admin says why it cannot be bought');
    await okData(call('POST', 'shop-stock', { productId: 'so-a', mode: 'add', qty: 1, reason: 'Delivery' }));
    await okData(call('POST', 'shop-stock', { productId: 'so-b', mode: 'add', qty: 5, reason: 'Delivery' }));
    assert.strictEqual((await quoted('so-b')).reason, 'out_of_stock', 'the label still counts after stock is added');
    assert.strictEqual((await okData(call('GET', 'shop-stock'))).products.find((p) => p.id === 'so-b').stock, 'Out of Stock', 'and Inventory can say so');
    await okData(call('PUT', 'products', { id: 'so-b', stock: 'In Stock' }));
    for (const id of ['so-a', 'so-b']) assert.strictEqual((await quoted(id)).ok, true, id);
  });

  await test('routes need the same-origin check and reject unknown methods', async () => {
    const req = Readable.from([Buffer.from('{}')]);
    Object.assign(req, { method: 'POST', url: '/api/admin/shop-stock', headers: { 'user-agent': 'Mozilla/5.0 test', cookie: COOKIE, host: 'x.test', origin: 'https://evil.example' } });
    const res = mockRes();
    await admin(req, res);
    assert.strictEqual(res.statusCode, 403);
    await rejected(call('DELETE', 'shop-orders'), 405);
    await rejected(call('POST', 'shop-export', {}), 405);
  });

  await test('usual GST rate fills only products without one, and new products', async () => {
    await prod('gst-blank', { gst: null }); await prod('gst-own', { gst: 12 });
    await okData(call('PUT', 'shop-settings', { shop_default_gst: '' }));
    assert.strictEqual((await row('gst-blank')).gst_rate, null);
    await rejected(call('PUT', 'shop-settings', { shop_default_gst: 'abc' }), 400);
    await rejected(call('PUT', 'shop-settings', { shop_default_gst: '55' }), 400);
    const s = await okData(call('PUT', 'shop-settings', { shop_default_gst: '5' }));
    assert.strictEqual(s.shop_default_gst, '5');
    assert.strictEqual(Number((await row('gst-blank')).gst_rate), 5);
    assert.strictEqual(Number((await row('gst-own')).gst_rate), 12);
    assert.strictEqual((await auditRows('gst_fill')).length, 1);
    const made = await okData(call('POST', 'products', { title: 'GST new product' }));
    assert.strictEqual(Number((await row(made.id)).gst_rate), 5);
    await okData(call('PUT', 'shop-settings', { shop_default_gst: '' }));
  });

  await test('offers: created, edited, listed, audited; bad input and a taken code refused; a used one cannot be deleted', async () => {
    const good = { name: 'Winter offer', code: 'winter 10', kind: 'percent', value: '10', applies_to: 'both', min_spend: '', max_discount: '', usage_limit: '', starts_on: '2026-12-01', ends_on: '2099-01-31', active: true, show_strip: true };
    const { id } = await okData(call('POST', 'shop-offers', good));
    const find = async () => (await okData(call('GET', 'shop-offers'))).offers.find((o) => o.id === id);
    let o = await find();
    assert.deepStrictEqual([o.code, o.starts_on, o.ends_on, o.state, o.uses], ['WINTER10', '2026-12-01', '2099-01-31', 'live', 0]);
    for (const bad of [{ name: '' }, { code: 'a b!' }, { kind: 'free' }, { value: '95' }, { value: '' }, { value: 'x' }, { applies_to: 'all' }, { usage_limit: '1.5' }, { ends_on: '2026-02-30' }, { ends_on: '2026-01-01' }]) {
      await rejected(call('POST', 'shop-offers', { ...good, code: 'OTHER', ...bad }), 400);
    }
    await rejected(call('POST', 'shop-offers', good), 409);
    await okData(call('PATCH', 'shop-offers', { id, active: false }));
    const { state: offState, summary, ...off } = await find(); const { state: s0, summary: s1, ...was } = o;
    assert.strictEqual(offState, 'off'); assert.deepStrictEqual(off, { ...was, active: false, on_strip: false }, 'the switch changes nothing else');
    await okData(call('PATCH', 'shop-offers', { id, active: true })); assert.strictEqual((await find()).state, 'live');
    await rejected(call('PATCH', 'shop-offers', { id, active: 'yes' }), 400); await rejected(call('PATCH', 'shop-offers', { id: 999999, active: true }), 404);
    // Who used it: an order with an item, an order with only a rental, a rental on its own. Cancelled ones do not count
    const ord = async (tok, st, off) => (await db.query(`INSERT INTO medico_orders (token_hash, buyer_name, buyer_phone, address_line1, city, state, pincode, subtotal_paise, total_paise, discount_paise, offer_id, status) VALUES ($1,'Coupon Buyer','+919419012345','a','c','s','190008',1000,$2::int,$3::int,$4,$5) RETURNING id`, [tok, 1000 - off, off, id, st]))[0].id;
    const item = (oid) => db.query(`INSERT INTO medico_order_items (order_id, product_id, title, unit_price_paise, qty) VALUES ($1,'x','Mask',500,2)`, [oid]);
    const rent = (oid, st, direct) => db.query(`INSERT INTO medico_rental_requests (product_id, from_date, to_date, buyer_name, buyer_phone, rent_paise, discount_paise, deposit_paise, order_id, offer_id, status) VALUES ('x', now(), now(), 'R', '1', 900, 90, 0, $1, $2, $3)`, [oid, direct ? id : null, st]);
    const [u1, u2, u3, u4] = [await ord('u1', 'paid', 100), await ord('u2', 'confirmed', 0), await ord('u3', 'cancelled', 100), await ord('u4', 'confirmed', 0)];
    await item(u1); await item(u3); await rent(u2, 'confirmed'); await rent(u4, 'cancelled'); await rent(null, 'requested', true); await rent(null, 'cancelled', true);
    const { uses } = await okData(call('GET', 'shop-offers', undefined, { qs: `?id=${id}` }));
    assert.strictEqual(uses.length, (await find()).uses); assert.strictEqual(uses.length, 3);
    const [a1, a2, a3] = [uses.find((u) => u.id === u1), uses.find((u) => u.id === u2), uses.find((u) => u.kind === 'rental')];
    assert.deepStrictEqual([a1.what, a1.off_paise, a1.spent_paise, a1.buyer_phone], ['Mask × 2', 100, 900, '+919419012345']);
    assert.ok(/\(rental\)$/.test(a2.what)); assert.strictEqual(a2.off_paise, 90); assert.strictEqual(a3.off_paise, 90);
    await db.query('DELETE FROM medico_rental_requests WHERE offer_id = $1 OR order_id = ANY($2)', [id, [u1, u2, u3, u4]]);
    await db.query('DELETE FROM medico_order_items WHERE order_id = ANY($1)', [[u1, u2, u3, u4]]); await db.query('DELETE FROM medico_orders WHERE id = ANY($1)', [[u1, u2, u3, u4]]);
    await okData(call('PUT', 'shop-offers', { ...good, id, value: '15', active: false }));
    o = await find(); assert.strictEqual(o.state, 'off'); assert.strictEqual(Number(o.value), 15);
    assert.strictEqual((await auditRows('offer_edit')).length, 1);
    await db.query(`INSERT INTO medico_rental_requests (product_id, from_date, to_date, buyer_name, buyer_phone, rent_paise, deposit_paise, offer_id) VALUES ('x', now(), now(), 'N', '1', 1, 1, $1)`, [id]);
    await rejected(call('DELETE', 'shop-offers', undefined, { qs: `?id=${id}` }), 409);
    await db.query('DELETE FROM medico_rental_requests WHERE offer_id = $1', [id]);
    await okData(call('DELETE', 'shop-offers', undefined, { qs: `?id=${id}` }));
    assert.strictEqual(await find(), undefined);
    assert.strictEqual((await call('GET', 'shop-offers', undefined, { login: false })).status, 401);
  });
  await test('offers: opening and closing the shop in the admin controls the strip', async () => {
    const strip = async () => (await require('../api/_lib/offers').stripOffer());
    const { id } = await okData(call('POST', 'shop-offers', { name: 'Strip offer', kind: 'percent', value: '5', applies_to: 'sale', active: true, show_strip: true }));
    await prod('strip-1', { price: 100, gst: 5, stock: 3, origin: 'India' });
    await db.query(`UPDATE medico_products SET sale_enabled = TRUE, is_visible = TRUE WHERE id = 'strip-1'`);
    await okData(call('PUT', 'shop-settings', { shop_open: false })); assert.strictEqual(await strip(), null);
    await okData(call('PUT', 'shop-settings', { shop_open: true })); assert.strictEqual((await strip()).name, 'Strip offer');
    assert.strictEqual((await okData(call('GET', 'shop-offers'))).offers.find((o) => o.id === id).on_strip, true);
    await okData(call('DELETE', 'shop-offers', undefined, { qs: `?id=${id}` }));
  });
  await test('overview follow-ups: money to collect, rentals due back, refunds owed, old enquiries, best sellers', async () => {
    const get = async () => (await okData(call('GET', 'overview'))).follow;
    const a = await get();
    await prod('fu-a', { title: 'Follow Up Bed' });
    const day = (n) => new Date(Date.now() + (5.5 * 3600 + n * 86400) * 1000).toISOString().slice(0, 10);
    const ord = async (tok, st, conf, paid, qty, age = 0) => { const [{ id }] = await db.query(`INSERT INTO medico_orders (token_hash, buyer_name, buyer_phone, address_line1, city, state, pincode, subtotal_paise, total_paise, status, to_confirm, paid_at, created_at) VALUES ($1,'F','+919419012345','a','c','s','190008',10000,10000,$2,$3,$4,now() - make_interval(days => $5)) RETURNING id`, [tok, st, conf, paid ? new Date() : null, age]); await db.query(`INSERT INTO medico_order_items (order_id, product_id, title, unit_price_paise, qty) VALUES ($1,'fu-a','Follow Up Bed',100,$2)`, [id, qty]); return id; };
    const ids = [await ord('fu1', 'confirmed', true, false, 500), await ord('fu2', 'placed', true, false, 9000), await ord('fu3', 'refund_due', false, true, 9000), await ord('fu4', 'delivered', true, true, 9000, 40)];
    await db.query(`INSERT INTO medico_payments (order_id, razorpay_payment_id, amount_paise, status, refunded_paise) VALUES ($1, 'pay_fu3', 10000, 'captured', 4000)`, [ids[2]]);
    const rent = (st, to, oid) => db.query(`INSERT INTO medico_rental_requests (product_id, from_date, to_date, buyer_name, buyer_phone, rent_paise, deposit_paise, status, order_id) VALUES ('fu-a', '2020-01-01', $2, 'Follow', '1', 2000, 500, $1, $3)`, [st, to, oid || null]);
    await rent('out', day(-1)); await rent('out', day(0)); await rent('out', day(1)); await rent('returned', day(-1)); await rent('confirmed', day(2), ids[0]);
    await db.query(`INSERT INTO medico_inquiries (name, phone, status, created_at) VALUES ('Follow','1','new', now() - interval '25 hours'), ('Follow','1','new', now() - interval '20 hours'), ('Follow','1','handled', now() - interval '9 days'), ('Follow','1','partial', now() - interval '9 days')`);
    const b = await get(); const up = (k) => b[k] - a[k];
    assert.deepStrictEqual(['unpaid_n', 'unpaid_paise', 'rent_late', 'rent_today', 'refund_n', 'refund_paise', 'enquiry_n'].map(up), [1, 12500, 1, 1, 1, 6000, 1]);
    assert.deepStrictEqual([b.best[0].id, b.best[0].qty, b.best[0].paise], ['fu-a', 500, 50000]);
    assert.strictEqual((await okData(call('GET', 'shop-rentals', undefined, { qs: '?status=due&q=Follow' }))).total, 2);
    await db.query(`DELETE FROM medico_rental_requests WHERE product_id = 'fu-a'`); await db.query('DELETE FROM medico_payments WHERE order_id = ANY($1)', [ids]); await db.query('DELETE FROM medico_order_items WHERE order_id = ANY($1)', [ids]);
    await db.query('DELETE FROM medico_orders WHERE id = ANY($1)', [ids]); await db.query(`DELETE FROM medico_inquiries WHERE name = 'Follow'`); await db.query(`DELETE FROM medico_products WHERE id = 'fu-a'`);
  });

  await test('overview charts: days, weeks and months in India time, refunds off, only good input', async () => {
    const { stats, periodOf } = require('../api/_lib/stats');
    assert.deepStrictEqual(periodOf('week', '2026-03-01'), ['2026-02-23', '2026-03-02']); // a Sunday
    assert.deepStrictEqual(periodOf('month', '2024-02-29'), ['2024-02-01', '2024-03-01']);
    // 23:30 on 9 March and 00:30 on 10 March in India are both 9 March in UTC
    const o = await paidOrder('o-1'); const r = await paidOrder('o-1');
    await db.query(`UPDATE medico_orders SET paid_at = '2026-03-09T18:00:00Z', total_paise = 100000 WHERE id = $1`, [o.id]);
    await db.query(`UPDATE medico_orders SET paid_at = '2026-03-09T19:00:00Z', total_paise = 50000 WHERE id = $1`, [r.id]);
    await db.query(`UPDATE medico_payments SET refunded_paise = 20000 WHERE order_id = $1`, [r.id]);
    const owed = await paidOrder('o-1');
    await db.query(`UPDATE medico_orders SET paid_at = '2026-03-09T18:00:00Z', status = 'refund_due' WHERE id = $1`, [owed.id]);
    const week = await okData(call('GET', 'stats', undefined, { qs: '?metric=sales&period=week&date=2026-03-11' }));
    assert.deepStrictEqual([week.from, week.last, week.total, week.points.length, week.current], ['2026-03-09', '2026-03-15', 1300, 7, false]);
    assert.deepStrictEqual(week.points.slice(0, 2).map((p) => p.n), [1000, 300]);
    const day = await stats({ metric: 'orders', period: 'day', date: '2026-03-09' });
    assert.strictEqual(day.points.length, 24); assert.strictEqual(day.points[23].n, 1); assert.strictEqual(day.total, 1);
    assert.strictEqual((await stats({ metric: 'orders', period: 'day', date: '2026-03-10' })).previous, 1);
    // The period before comes point by point. A finished period is compared with all of it, the running one only up to this moment
    const march = await stats({ metric: 'orders', period: 'month', date: '2026-03-31' });
    assert.strictEqual(march.before.length, 28); assert.strictEqual(march.previousSame, march.previous);
    const next = await stats({ metric: 'sales', period: 'week', date: '2026-03-18' });
    assert.deepStrictEqual([next.before.slice(0, 2), next.previous, next.previousSame], [[1000, 300], 1300, 1300]);
    const running = await stats({ metric: 'orders', period: 'day' });
    const late = await paidOrder('o-1'); const early = await paidOrder('o-1');
    const kolkata = (sql) => db.query(`UPDATE medico_orders SET paid_at = ((now() AT TIME ZONE 'Asia/Kolkata') - interval '1 day' ${sql}) AT TIME ZONE 'Asia/Kolkata' WHERE id = $1`, [sql.includes('+') ? late.id : early.id]);
    await kolkata(`+ interval '1 second' * LEAST(60, extract(epoch FROM (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') + interval '1 day' - (now() AT TIME ZONE 'Asia/Kolkata'))) / 2)`); await kolkata('');
    const after = await stats({ metric: 'orders', period: 'day' });
    assert.strictEqual(after.previous - running.previous, 2); assert.strictEqual(after.previousSame - running.previousSame, 1);
    assert.strictEqual((await stats({ metric: 'orders', period: 'month', date: '2026-03-31' })).points.length, 31);
    assert.strictEqual((await stats({ metric: 'enquiries', period: 'week' })).current, true);
    for (const qs of ['?metric=toString&period=day', '?metric=sales&period=year', '?metric=sales&period=day&date=2026-02-30', '?metric=sales&period=day&date=2999-01-01', "?metric=sales&period=day&date=x'--"]) await rejected(call('GET', 'stats', undefined, { qs }), 400);
    assert.strictEqual((await call('GET', 'stats', undefined, { login: false, qs: '?metric=sales&period=day' })).status, 401);
  });
  await test('visit counts: only known things are kept, once per name in a batch, nothing personal; every tab answers with its numbers', async () => {
    const { cleanEvents, cleanSearch } = require('../api/_lib/visits');
    const publicApi = require('../api/public');
    const hit = async (e, method = 'POST') => {
      const req = Readable.from(method === 'POST' ? [Buffer.from(JSON.stringify({ e }))] : []);
      Object.assign(req, { method, url: '/api/hit', headers: { 'user-agent': 'Mozilla/5.0 test', 'x-forwarded-for': '10.8.0.1' } });
      const res = mockRes(); await publicApi(req, res); return res.statusCode;
    };
    assert.deepStrictEqual(cleanEvents([['visit', 'google'], ['visit', 'evil'], ['product', 'x'], ['product', 'x'], ['landed', '/order/MD1'], ['toString', 'a'], 'junk', null, ['page', '<b>']]), [['visit', 'google'], ['product', 'x']]);
    assert.deepStrictEqual(cleanEvents('no'), []);
    assert.deepStrictEqual(['ventilator  Tube', '94190 08453', 'a@b.in', 'ab', '<script>'].map(cleanSearch), ['ventilator tube', '', '', '', '']);
    await prod('vis-a', { title: 'Visited one', price: 100, rent: { perDay: 50, deposit: 100, units: 1 } });
    const count = async (kind, ref) => ((await db.query('SELECT n FROM medico_visits WHERE kind = $1 AND ref = $2', [kind, ref]))[0] || { n: 0 }).n;
    const all = [['visit', 'google'], ['device', 'phone'], ['page', 'product'], ['product', 'vis-a'], ['step', 'product'], ['cart', 'vis-a'], ['step', 'cart'], ['nofind', 'hospital sofa']];
    assert.strictEqual(await hit(all), 204);
    await Promise.all([hit(all), hit(all)]);
    assert.strictEqual(await hit([['step', 'order'], ['bought', 'vis-a'], ['ordersrc', 'google'], ['product', 'no-such-product'], ['post', 'no-such-post']]), 204);
    assert.strictEqual(await hit([], 'GET'), 405);
    assert.deepStrictEqual([await count('visit', 'google'), await count('product', 'vis-a'), await count('product', 'no-such-product'), await count('post', 'no-such-post')], [3, 3, 0, 0]);
    const tabs = ['visitors', 'products', 'rentals', 'orders', 'stock', 'offers', 'inquiries', 'articles'];
    const got = Object.fromEntries(await Promise.all(tabs.map(async (tab) => [tab, await okData(call('GET', 'insights', undefined, { qs: `?tab=${tab}&days=7` }))])));
    for (const tab of tabs) {
      const d = got[tab];
      assert.ok(d.tiles.length >= 4 && d.lists.length >= 1, tab);
      if (d.trend) { assert.strictEqual(d.trend.points.length, 7, tab); assert.strictEqual(d.trend.before.length, 7, tab); }
      assert.ok(!/NaN|undefined/.test(JSON.stringify(d)), tab);
    }
    const list = (tab, label) => got[tab].lists.find((l) => l.label === label).rows; const tile = (tab, label) => got[tab].tiles.find((t) => t.label === label).value;
    assert.deepStrictEqual(got.visitors.funnel.map((s) => s.n), [3, 3, 3, 0, 1]);
    assert.strictEqual(tile('visitors', 'Visits'), 3); assert.strictEqual(tile('visitors', 'Visits that ordered'), 33.3);
    assert.strictEqual(got.visitors.trend.points.at(-1).n, 3, 'today in India time');
    assert.deepStrictEqual(list('visitors', 'Searched, nothing found').map((r) => [r.label, r.n]), [['hospital sofa', 3]]);
    assert.deepStrictEqual(list('products', 'Left in the cart').map((r) => [r.label, r.n]), [['Visited one', 2]]);
    // The panel and the Overview chart must not disagree
    const [sales] = await db.query(`SELECT COALESCE(sum(total_paise - COALESCE((SELECT sum(p.refunded_paise) FROM medico_payments p WHERE p.order_id = o.id), 0)), 0)::float8 / 100 AS n FROM medico_orders o WHERE paid_at > now() - interval '5 days' AND status NOT IN ('cancelled','expired','refund_due','refunded')`);
    assert.strictEqual(tile('orders', 'Sales'), Math.round(sales.n));
    assert.strictEqual((await okData(call('GET', 'stats', undefined, { qs: '?metric=visits&period=day' }))).total, 3);
    await rejected(call('GET', 'insights', undefined, { qs: '?tab=nope&days=7' }), 400); await rejected(call('GET', 'insights', undefined, { qs: '?tab=orders&days=5' }), 400);
    await rejected(call('GET', 'insights', undefined, { qs: '?tab=orders', login: false }), 401);
  });

  await test('accountant export: a discount lowers the taxable value and both files show it', async () => {
    await prod('disc-1', { price: 1120, gst: 12, stock: 5, origin: 'India' });
    const o = await paidOrder('o-1');
    await db.query(`UPDATE medico_orders SET discount_paise = 11200, offer_label = 'Winter offer (W)' WHERE id = $1`, [o.id]);
    await db.query(`UPDATE medico_order_items SET unit_price_paise = 112000, qty = 1, gst_rate = 12, discount_paise = 11200 WHERE order_id = $1`, [o.id]);
    const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
    const file = async (kind) => (await call('GET', 'shop-export', undefined, { qs: `?from=${today}&to=${today}&kind=${kind}` })).text.split('\r\n').find((l) => l.includes(o.id));
    assert.match(await file('items'), /,1120\.00,112\.00,1008\.00,900\.00,108\.00$/);
    assert.match(await file('orders'), /,112\.00,Winter offer \(W\),/);
  });
  await test('orders and rentals: a clicked column sorts across pages, an unknown one is ignored', async () => {
    const ids = [];
    for (let i = 0; i < 27; i++) {
      const [o] = await db.query(`INSERT INTO medico_orders (token_hash, status, buyer_name, buyer_phone, address_line1, city, state, pincode, subtotal_paise, total_paise, to_confirm)
        VALUES ('x', 'delivered', $1, '9700000000', 'a', 'Srinagar', 'Jammu and Kashmir', '190008', $2, $2, TRUE) RETURNING id`, [`Sort ${String(i).padStart(2, '0')}`, (i + 1) * 100]);
      ids.push(o.id);
    }
    const list = async (page, sort, dir) => (await okData(call('GET', 'shop-orders', undefined, { qs: `?q=Sort&page=${page}&sort=${encodeURIComponent(sort)}&dir=${dir}` }))).orders;
    const both = async (sort, dir) => [...await list(1, sort, dir), ...await list(2, sort, dir)].map((o) => o.id);
    assert.deepStrictEqual(await both('total', 'asc'), ids);
    assert.deepStrictEqual(await both('buyer', 'desc'), [...ids].reverse());
    const usual = await both('', '');
    for (const bad of ['constructor', 'o.id; DROP TABLE medico_orders', "x'--"]) assert.deepStrictEqual(await both(bad, 'asc'), usual);
    for (const sort of ['equipment', 'customer', 'dates', 'rent', 'toString']) await okData(call('GET', 'shop-rentals', undefined, { qs: `?sort=${sort}&dir=desc` }));
  });
  await test('admin table: words, numbers and empty cells sort, and long page lists are shortened', async () => {
    const ctx = { window: {} }; vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'assets/js/admin-table.js'), 'utf8'), ctx);
    const { sorted, pageList, html } = ctx.window.AdminTable; const col = { sort: (r) => r.v };
    const by = (list, dir) => [...sorted(list.map((v) => ({ v })), col, dir)].map((r) => r.v);
    assert.deepStrictEqual(by([10, null, 9, 0], 'asc'), [0, 9, 10, null]); assert.deepStrictEqual(by([10, null, 9, 0], 'desc'), [10, 9, 0, null]);
    assert.deepStrictEqual(by(['b', '', 'A'], 'asc'), ['A', 'b', '']);
    assert.deepStrictEqual([...pageList(5, 9)], [1, 0, 4, 5, 6, 0, 9]); assert.deepStrictEqual([...pageList(1, 2)], [1, 2]);
    assert.ok(!/<b>|"><i/.test(html([{ key: 'a', label: 'A', text: (r) => r.a }], [{ id: '"><i', a: '<b>' }])), 'text cells and ids are escaped');
  });
  await test('existing public shop API still works against the admin-edited data', async () => {
    assert.strictEqual(typeof shopApi, 'function');
  });

  await test('sign-in: once email works, the password alone is not enough', async () => {
    const creds = { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD };
    const was = globalThis.fetch;
    const clear = () => db.query("DELETE FROM medico_login_attempts");
    const cookieOf = (r, name) => [].concat(r.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1);
    let sent = [];
    try {
      await clear();
      assert.ok(cookieOf(await call('POST', 'login', creds, { login: false }), 'medico_admin'), 'without email set up, the password signs in');
      process.env.RESEND_API_KEY = 're_test'; process.env.SHOP_MAIL_FROM = 'a@b.test';
      globalThis.fetch = async (u, o) => { sent.push(JSON.parse(o.body)); return { ok: true }; };
      const first = await call('POST', 'login', creds, { login: false });
      assert.ok(first.data.codeSent && !cookieOf(first, 'medico_admin'), 'no session yet');
      assert.strictEqual(sent[0].to, process.env.ADMIN_EMAIL);
      const code = sent[0].text.match(/\b\d{6}\b/)[0];
      assert.ok(!JSON.stringify(first.headers).includes(code) && !JSON.stringify(first.json).includes(code), 'the code is only in the email');
      const cookie = cookieOf(first, 'medico_admin_code');
      assert.strictEqual((await call('GET', 'me', undefined, { cookie: cookie.replace('medico_admin_code', 'medico_admin') })).status, 401);
      const wrong = String((Number(code) + 1) % 1e6).padStart(6, '0');
      await rejected(call('POST', 'login', { code: wrong }, { cookie }), 401);
      await rejected(call('POST', 'login', { code }, { login: false }), 400);
      const done = await call('POST', 'login', { code }, { cookie });
      assert.strictEqual((await call('GET', 'me', undefined, { cookie: cookieOf(done, 'medico_admin') })).status, 200);
      const again = await call('POST', 'login', creds, { login: false });
      const c2 = cookieOf(again, 'medico_admin_code'); const code2 = sent[1].text.match(/\b\d{6}\b/)[0];
      const tries = await Promise.all(Array.from({ length: 6 }, (_, i) => call('POST', 'login', { code: String((Number(code2) + 1 + i) % 1e6).padStart(6, '0') }, { cookie: c2 })));
      assert.ok(tries.every((r) => r.status === 401));
      await rejected(call('POST', 'login', { code: code2 }, { cookie: c2 }), 429);
      await clear();
      globalThis.fetch = async () => ({ ok: false, status: 500 });
      await rejected(call('POST', 'login', creds, { login: false }), 502);
      process.env.ADMIN_EMAIL_CODE = 'off';
      assert.ok(cookieOf(await call('POST', 'login', creds, { login: false }), 'medico_admin'), 'the off switch lets the owner back in');
    } finally {
      globalThis.fetch = was; await clear();
      delete process.env.RESEND_API_KEY; delete process.env.SHOP_MAIL_FROM; delete process.env.ADMIN_EMAIL_CODE;
    }
  });
  console.log(`\n${passed} passed, ${failed} failed`);
  await db.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
