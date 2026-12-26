/**
 * Local demo data for the shop pages: turns on a few products for sale, one rental and the shop.
 *   MEDICO_LOCAL_DB=1 node scripts/shop-demo.js
 * Refuses to run without MEDICO_LOCAL_DB=1, so it can never write to Neon. Never reads .env.
 * Prices, stock and rates below are fake test values, not the owner's.
 */
if (process.env.MEDICO_LOCAL_DB !== '1') {
  console.error('Refusing to run: set MEDICO_LOCAL_DB=1. This script only writes to the local database (.local-db/).');
  process.exit(1);
}

const db = require('../api/_lib/db');
const { setup } = require('./db-setup');
const { saveSettings } = require('../api/_lib/settings');

// Used only when the local database has fewer than four products.
const FILLER = [
  ['demo-oxygen-concentrator', 'Demo oxygen concentrator 5 L', 'Oxygen Therapy'],
  ['demo-pulse-oximeter', 'Demo fingertip pulse oximeter', 'Diagnostics & Monitoring'],
  ['demo-bp-monitor', 'Demo digital BP monitor', 'Diagnostics & Monitoring'],
  ['demo-nebuliser', 'Demo compressor nebuliser', 'Oxygen Therapy'],
];

// [price in rupees, GST %, units in stock, buyable]
const PLAN = [
  { price: 24500, gst: 12, stock: 6 },
  { price: 1850, gst: 12, stock: 40 },
  { price: 2200, gst: 12, stock: 1 }, // one unit left: shows the sold-out and limit messages
];

async function main() {
  await setup();
  let rows = await db.query(`SELECT id, title FROM medico_products WHERE is_visible = TRUE ORDER BY sort_order, created_at LIMIT 4`);
  for (const [id, title, category] of FILLER) {
    if (rows.length >= 4) break;
    await db.query(
      `INSERT INTO medico_products (id, title, category, brand, description, main_image, is_visible)
       VALUES ($1, $2, $3, 'Medico', 'Demo product for local testing.', '/images/products/oxygen.webp', TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [id, title, category]
    );
    rows = await db.query(`SELECT id, title FROM medico_products WHERE is_visible = TRUE ORDER BY sort_order, created_at LIMIT 4`);
  }

  const buy = rows.slice(0, 3);
  for (let i = 0; i < buy.length; i += 1) {
    const p = PLAN[i];
    await db.query(
      `UPDATE medico_products SET price = $2, gst_rate = $3, country_of_origin = 'India', stock_qty = $4, sale_enabled = TRUE,
              hsn = COALESCE(NULLIF(hsn, ''), '90189099'), updated_at = now() WHERE id = $1`,
      [buy[i].id, p.price, p.gst, p.stock]
    );
  }
  const rent = rows[3] || rows[0];
  await db.query(
    `UPDATE medico_products SET rental_enabled = TRUE, rent_per_day = 450, rental_deposit = 5000, rental_units = 3, updated_at = now() WHERE id = $1`,
    [rent.id]
  );

  await saveSettings({ shop_open: true, shop_delivery_charge: 250, shop_free_delivery_above: 30000, shop_pincodes: [] });

  console.log('Local demo data is ready. Open http://localhost:8082/shop.html');
  buy.forEach((p, i) => console.log(`  buy:  ${p.id}  (Rs ${PLAN[i].price}, ${PLAN[i].stock} in stock)`));
  console.log(`  rent: ${rent.id}  (Rs 450 a day, Rs 5000 deposit, 3 units)`);
  console.log('  shop open, delivery Rs 250, free delivery above Rs 30000');
}

main().then(() => process.exit(0), (err) => { console.error(err.message); process.exit(1); });
