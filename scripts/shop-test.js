/**
 * Shop base tests. In-memory PGlite only; no network, no .env, no Neon.
 *   npm run test:shop
 */
const assert = require('assert');
const Module = require('module');

// Local mode, in RAM. A fake DATABASE_URL proves it is ignored.
process.env.MEDICO_LOCAL_DB = '1';
process.env.MEDICO_LOCAL_DB_DIR = 'memory';
process.env.DATABASE_URL = 'postgres://user:pass@neon.invalid/db';

// Any attempt to load the Neon driver fails the run.
let neonLoads = 0;
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === '@neondatabase/serverless') { neonLoads += 1; throw new Error('Neon driver loaded in local mode'); }
  return origLoad.call(this, request, ...rest);
};

const db = require('../api/_lib/db');
const { setup, shopSchema } = require('./db-setup');
const { isBuyable, isOrderable, isRentable, rupeesToPaise, paiseToRupees, formatPaise } = require('../api/_lib/shop');
const { productOut } = require('../api/_lib/content');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (e) { failed += 1; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

const ready = {
  is_visible: true, sale_enabled: true, price: '1499.00', gst_rate: '12', country_of_origin: 'India', stock_qty: 3,
};

(async () => {
  await test('setup runs twice without error (idempotent)', async () => {
    await setup();
    await setup();
    await shopSchema();
    const rows = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'medico\\_%'`);
    const names = rows.map((r) => r.table_name);
    for (const t of ['medico_orders', 'medico_order_items', 'medico_payments', 'medico_webhook_events', 'medico_rental_requests', 'medico_stock_moves']) {
      assert.ok(names.includes(t), `missing ${t}`);
    }
  });

  await test('local mode never opens Neon, even with DATABASE_URL set', async () => {
    assert.strictEqual(db.isLocal(), true);
    assert.strictEqual(neonLoads, 0);
    await db.query('SELECT 1');
    await db.transaction([['SELECT 1']]);
    assert.strictEqual(neonLoads, 0);
  });

  await db.query(`INSERT INTO medico_products (id, title, price, price_max, sale_enabled, stock_qty, gst_rate, country_of_origin, source_id)
    VALUES ('t-1','Test unit',1499,1999,true,1,12,'India','src-1')`);

  await test('stock_qty cannot go below zero', async () => {
    await assert.rejects(db.query(`UPDATE medico_products SET stock_qty = -1 WHERE id = 't-1'`), /check|violates/i);
    await db.query(`UPDATE medico_products SET stock_qty = stock_qty - 1 WHERE id = 't-1'`);
    await assert.rejects(db.query(`UPDATE medico_products SET stock_qty = stock_qty - 1 WHERE id = 't-1'`), /check|violates/i);
    const [{ stock_qty }] = await db.query(`SELECT stock_qty FROM medico_products WHERE id = 't-1'`);
    assert.strictEqual(stock_qty, 0);
  });

  await test('two buyers for the last unit: only one wins (guarded update)', async () => {
    await db.query(`UPDATE medico_products SET stock_qty = 1 WHERE id = 't-1'`);
    const take = () => db.query(`UPDATE medico_products SET stock_qty = stock_qty - 1 WHERE id = 't-1' AND stock_qty >= 1 RETURNING id`);
    const results = await Promise.all([take(), take()]);
    assert.strictEqual(results.filter((r) => r.length === 1).length, 1);
  });

  await test('a failed transaction leaves nothing behind', async () => {
    await db.query(`UPDATE medico_products SET stock_qty = 1 WHERE id = 't-1'`);
    await assert.rejects(db.transaction([
      [`INSERT INTO medico_stock_moves (product_id, change, reason) VALUES ($1, $2, $3)`, ['t-1', -1, 'order']],
      [`UPDATE medico_products SET stock_qty = stock_qty - 5 WHERE id = $1`, ['t-1']], // violates the check
    ]));
    const moves = await db.query(`SELECT 1 FROM medico_stock_moves WHERE product_id = 't-1'`);
    assert.strictEqual(moves.length, 0);
    const [{ stock_qty }] = await db.query(`SELECT stock_qty FROM medico_products WHERE id = 't-1'`);
    assert.strictEqual(stock_qty, 1);
  });

  await test('a good transaction commits every statement', async () => {
    const out = await db.transaction([
      [`UPDATE medico_products SET stock_qty = stock_qty - 1 WHERE id = $1 RETURNING stock_qty`, ['t-1']],
      [`INSERT INTO medico_stock_moves (product_id, change, reason) VALUES ($1, $2, $3) RETURNING id`, ['t-1', -1, 'order']],
    ]);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0][0].stock_qty, 0);
    const moves = await db.query(`SELECT 1 FROM medico_stock_moves WHERE product_id = 't-1'`);
    assert.strictEqual(moves.length, 1);
  });

  await test('price_max, stock numbers and source_id are not public', async () => {
    const [row] = await db.query(`SELECT * FROM medico_products WHERE id = 't-1'`);
    const out = productOut(row);
    const json = JSON.stringify(out);
    for (const k of ['price_max', 'priceMax', 'stock_qty', 'stockQty', 'source_id', 'sourceId', 'rental_units']) {
      assert.ok(!(k in out), `${k} leaked`);
    }
    assert.ok(!json.includes('1999'), 'price_max value leaked');
    assert.ok(!json.includes('src-1'), 'source_id value leaked');
    assert.strictEqual(typeof out.orderable, 'boolean');
    assert.strictEqual(typeof out.rentable, 'boolean');
  });

  await test('a price is public whether or not it can be paid online; no price stays empty', () => {
    const row = { id: 'x', title: 'X', price: '12.00', original_price: '20.00', source_id: 'src-2', sale_enabled: false };
    assert.strictEqual(productOut(row).price, 12);
    assert.strictEqual(productOut({ ...row, price: null }).price, null);
    assert.ok(!('brochureUrl' in productOut({ ...row, brochure_url: 'file.pdf' })));
    assert.strictEqual(productOut({ ...row, brochure_url: '/media/file.pdf' }).brochureUrl, '/media/file.pdf');
  });

  await test('isBuyable needs price, GST, origin, stock and the sale flag', () => {
    assert.strictEqual(isBuyable({ ...ready, is_visible: true }), true);
    for (const patch of [{ price: null }, { price: 0 }, { gst_rate: null }, { country_of_origin: '' },
      { stock_qty: 0 }, { stock_qty: null }, { sale_enabled: false }, { is_visible: false }]) {
      assert.strictEqual(isBuyable({ ...ready, ...patch }), false, JSON.stringify(patch));
    }
    assert.strictEqual(isBuyable(null), false);
    assert.strictEqual(isBuyable({ ...ready, gst_rate: 0 }), true);
  });

  await test('a price range alone is not buyable', () => {
    assert.strictEqual(isBuyable({ ...ready, price: null, price_max: 2000 }), false);
  });

  await test('a rental without online booking shows the offer, never its rate', () => {
    const { productOut } = require('../api/_lib/content');
    const r = { id: 'x', title: 'X', is_visible: true, rental_enabled: false, rent_per_day: '200.00', rental_deposit: null, rental_units: 2 };
    const out = productOut(r);
    assert.strictEqual(out.rentalOffered, true);
    assert.strictEqual(out.rentable, false);
    assert.ok(!/200/.test(JSON.stringify(out)));
    assert.strictEqual(productOut({ ...r, rental_units: 0 }).rentalOffered, undefined);
  });

  await test('isOrderable: visible and not counted as sold out, with or without a price', () => {
    assert.strictEqual(isOrderable({ is_visible: true, price: null, stock_qty: null }), true);
    assert.strictEqual(isOrderable({ is_visible: true, stock_qty: 3 }), true);
    for (const p of [null, { is_visible: false, stock_qty: 3 }, { is_visible: true, stock_qty: 0 }]) assert.strictEqual(isOrderable(p), false);
  });

  await test('isRentable needs a rent and a unit; the deposit may still be open', () => {
    const r = { is_visible: true, rental_enabled: true, rent_per_day: 200, rental_deposit: 5000, rental_units: 2 };
    assert.strictEqual(isRentable(r), true);
    for (const patch of [{ rent_per_day: 0 }, { rental_units: 0 }, { rental_enabled: false }]) {
      assert.strictEqual(isRentable({ ...r, ...patch }), false, JSON.stringify(patch));
    }
    assert.strictEqual(isRentable({ ...r, rental_deposit: null }), true);
  });

  await test('rupee and paise conversion has no float drift', () => {
    assert.strictEqual(rupeesToPaise('1499.50'), 149950);
    assert.strictEqual(rupeesToPaise(0.1 + 0.2), 30);
    assert.strictEqual(rupeesToPaise('19.99'), 1999);
    assert.strictEqual(rupeesToPaise(null), null);
    assert.strictEqual(paiseToRupees(149950), 1499.5);
    assert.strictEqual(formatPaise(10000000), 'Rs 1,00,000');
  });

  await db.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
