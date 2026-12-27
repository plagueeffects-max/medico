/**
 * Creates / upgrades every medico_* table and adds the starter content.
 * Safe to run any number of times: CREATE ... IF NOT EXISTS, ADD COLUMN IF NOT EXISTS,
 * seed rows ON CONFLICT DO NOTHING. No DROP, DELETE or TRUNCATE.
 * The same Neon database is shared with other projects, so only medico_* tables are touched.
 *
 *   node scripts/db-setup.js
 *   MEDICO_LOCAL_DB=1 node scripts/db-setup.js   (local PGlite in .local-db/, never touches Neon)
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const db = require('../api/_lib/db');
const { slugify, rootPath, readTimeOf } = require('../api/_lib/text');

const q = (text, params = []) => db.query(text, params);

/** Run a browser data script in a sandbox and return its top-level constants. */
function loadBrowserData(file, names) {
  const code = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const store = {};
  const ctx = {
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    window: {}, document: { addEventListener() {} }, console,
    fetch: () => Promise.reject(new Error('offline')),
  };
  vm.createContext(ctx);
  vm.runInContext(`${code}\n;this.__out = { ${names.map((n) => `${n}: typeof ${n} !== 'undefined' ? ${n} : null`).join(', ')} };`, ctx);
  return ctx.__out;
}

/** Shop columns and tables (docs/shop-spec.md). Additive and idempotent: a column that exists is skipped whole, constraint included. */
async function shopSchema() {
  const cols = [
    `source_id VARCHAR(40) UNIQUE`,
    `kind VARCHAR(20) NOT NULL DEFAULT 'product'`,
    `subcategory VARCHAR(100) NOT NULL DEFAULT ''`,
    `model_number VARCHAR(120)`,
    `price_max NUMERIC(12,2)`,
    `sale_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
    `stock_qty INT CHECK (stock_qty IS NULL OR stock_qty >= 0)`,
    `low_stock_at INT CHECK (low_stock_at IS NULL OR low_stock_at >= 0)`,
    `rental_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
    `rent_per_day NUMERIC(12,2)`,
    `rental_deposit NUMERIC(12,2)`,
    `rental_units INT CHECK (rental_units IS NULL OR rental_units >= 0)`,
    `gst_rate NUMERIC(5,2)`,
    `hsn VARCHAR(12)`,
    `country_of_origin VARCHAR(80)`,
    `importer VARCHAR(300)`,
    `needs_prescription BOOLEAN NOT NULL DEFAULT FALSE`,
    `brochure_url VARCHAR(500)`,
    `fits JSONB NOT NULL DEFAULT '[]'::jsonb`,
  ];
  for (const c of cols) await q(`ALTER TABLE medico_products ADD COLUMN IF NOT EXISTS ${c}`);

  // Money is integer paise (INT holds up to about Rs 2.1 crore, far above the Rs 5,00,000 online limit).
  await q(`CREATE TABLE IF NOT EXISTS medico_orders (
    id VARCHAR(20) PRIMARY KEY DEFAULT ('MD' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8))),
    token_hash VARCHAR(64) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending_payment'
      CHECK (status IN ('pending_payment','placed','confirmed','paid','packed','shipped','delivered','cancelled','expired','refund_due','refunded')),
    buyer_name VARCHAR(120) NOT NULL,
    buyer_phone VARCHAR(20) NOT NULL,
    buyer_email VARCHAR(200),
    address_line1 VARCHAR(200) NOT NULL,
    address_line2 VARCHAR(200),
    city VARCHAR(100) NOT NULL,
    state VARCHAR(60) NOT NULL,
    pincode VARCHAR(6) NOT NULL,
    buyer_gstin VARCHAR(15),
    subtotal_paise INT NOT NULL CHECK (subtotal_paise >= 0),
    delivery_paise INT NOT NULL DEFAULT 0 CHECK (delivery_paise >= 0),
    total_paise INT NOT NULL CHECK (total_paise >= 0),
    razorpay_order_id VARCHAR(60) UNIQUE,
    idempotency_key VARCHAR(80) UNIQUE,
    hold_expires_at TIMESTAMPTZ,
    stock_released_at TIMESTAMPTZ,
    consent_at TIMESTAMPTZ,
    marketing_consent BOOLEAN NOT NULL DEFAULT FALSE,
    paid_at TIMESTAMPTZ,
    invoice_number VARCHAR(40),
    courier VARCHAR(80),
    tracking_number VARCHAR(80),
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_orders_status ON medico_orders(status, created_at DESC)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_orders_hold ON medico_orders(hold_expires_at) WHERE status = 'pending_payment'`);

  await q(`CREATE UNIQUE INDEX IF NOT EXISTS idx_medico_orders_invoice ON medico_orders(invoice_number) WHERE invoice_number IS NOT NULL`);

  // Snapshot of what was sold; later product edits never change an old order
  await q(`CREATE TABLE IF NOT EXISTS medico_order_items (
    id SERIAL PRIMARY KEY,
    order_id VARCHAR(20) NOT NULL REFERENCES medico_orders(id),
    product_id VARCHAR(100) NOT NULL,
    title VARCHAR(250) NOT NULL,
    sku VARCHAR(100),
    hsn VARCHAR(12),
    gst_rate NUMERIC(5,2),
    unit_price_paise INT NOT NULL CHECK (unit_price_paise >= 0),
    qty INT NOT NULL CHECK (qty > 0)
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_order_items_order ON medico_order_items(order_id)`);

  await q(`CREATE TABLE IF NOT EXISTS medico_payments (
    id SERIAL PRIMARY KEY,
    razorpay_payment_id VARCHAR(60) UNIQUE NOT NULL,
    order_id VARCHAR(20) NOT NULL REFERENCES medico_orders(id),
    amount_paise INT NOT NULL CHECK (amount_paise >= 0),
    currency VARCHAR(3) NOT NULL DEFAULT 'INR',
    status VARCHAR(20) NOT NULL,
    method VARCHAR(30),
    refunded_paise INT NOT NULL DEFAULT 0 CHECK (refunded_paise >= 0),
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_payments_order ON medico_payments(order_id)`);

  // Razorpay event id as the key: a repeated delivery is ignored. No payload is stored (it carries contact details).
  await q(`CREATE TABLE IF NOT EXISTS medico_webhook_events (
    id VARCHAR(80) PRIMARY KEY,
    event VARCHAR(60) NOT NULL,
    received_at TIMESTAMPTZ DEFAULT now(),
    processed_at TIMESTAMPTZ
  )`);

  await q(`CREATE TABLE IF NOT EXISTS medico_rental_requests (
    id VARCHAR(40) PRIMARY KEY DEFAULT md5(random()::text || clock_timestamp()::text),
    product_id VARCHAR(100) NOT NULL,
    from_date DATE NOT NULL,
    to_date DATE NOT NULL,
    qty INT NOT NULL DEFAULT 1 CHECK (qty > 0),
    buyer_name VARCHAR(120) NOT NULL,
    buyer_phone VARCHAR(20) NOT NULL,
    buyer_email VARCHAR(200),
    rent_paise INT NOT NULL CHECK (rent_paise >= 0),
    deposit_paise INT NOT NULL CHECK (deposit_paise >= 0),
    status VARCHAR(20) NOT NULL DEFAULT 'requested'
      CHECK (status IN ('requested','confirmed','out','returned','cancelled')),
    consent_at TIMESTAMPTZ,
    id_type VARCHAR(30),
    id_last4 VARCHAR(4),
    handover_condition TEXT,
    return_condition TEXT,
    returned_on DATE,
    late_fee_paise INT NOT NULL DEFAULT 0 CHECK (late_fee_paise >= 0),
    damage_paise INT NOT NULL DEFAULT 0 CHECK (damage_paise >= 0),
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    CHECK (to_date >= from_date)
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_rental_requests_dates ON medico_rental_requests(product_id, from_date, to_date)`);

  // Discounts and coupon codes (api/_lib/offers.js). No code = applies by itself. Money columns are rupees, like product prices.
  await q(`CREATE TABLE IF NOT EXISTS medico_offers (
    id SERIAL PRIMARY KEY,
    name VARCHAR(60) NOT NULL,
    code VARCHAR(20) UNIQUE,
    kind VARCHAR(10) NOT NULL CHECK (kind IN ('percent','fixed')),
    value NUMERIC(12,2) NOT NULL CHECK (value > 0),
    applies_to VARCHAR(10) NOT NULL CHECK (applies_to IN ('sale','rental','both')),
    min_spend NUMERIC(12,2) NOT NULL DEFAULT 0,
    max_discount NUMERIC(12,2),
    starts_at TIMESTAMPTZ,
    ends_at TIMESTAMPTZ,
    usage_limit INT CHECK (usage_limit IS NULL OR usage_limit > 0),
    active BOOLEAN NOT NULL DEFAULT FALSE,
    show_strip BOOLEAN NOT NULL DEFAULT FALSE,
    version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  // What was taken off, kept on the order itself so later offer edits never change it
  for (const t of ['medico_orders', 'medico_rental_requests']) {
    await q(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS discount_paise INT NOT NULL DEFAULT 0 CHECK (discount_paise >= 0)`);
    await q(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS offer_id INT`);
    await q(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS offer_label VARCHAR(90)`);
    await q(`CREATE INDEX IF NOT EXISTS idx_${t}_offer ON ${t}(offer_id) WHERE offer_id IS NOT NULL`);
  }
  await q(`ALTER TABLE medico_order_items ADD COLUMN IF NOT EXISTS discount_paise INT NOT NULL DEFAULT 0 CHECK (discount_paise >= 0)`);

  // Orders the shop confirms by phone: no online payment, so a price or a deposit may still be open when they arrive
  await q(`ALTER TABLE medico_orders DROP CONSTRAINT IF EXISTS medico_orders_status_check, ADD CONSTRAINT medico_orders_status_check
    CHECK (status IN ('pending_payment','placed','confirmed','paid','packed','shipped','delivered','cancelled','expired','refund_due','refunded'))`);
  await q(`ALTER TABLE medico_orders ADD COLUMN IF NOT EXISTS to_confirm BOOLEAN NOT NULL DEFAULT FALSE`);
  await q(`ALTER TABLE medico_orders ADD COLUMN IF NOT EXISTS paid_via VARCHAR(20)`);
  await q(`ALTER TABLE medico_orders ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
  await q(`ALTER TABLE medico_orders ADD COLUMN IF NOT EXISTS decline_reason VARCHAR(200)`);
  await q(`ALTER TABLE medico_order_items ALTER COLUMN unit_price_paise DROP NOT NULL`);
  await q(`ALTER TABLE medico_rental_requests ALTER COLUMN deposit_paise DROP NOT NULL`);
  // A rental booked through the cart belongs to that order, which holds the address and the offer
  await q(`ALTER TABLE medico_rental_requests ADD COLUMN IF NOT EXISTS order_id VARCHAR(20) REFERENCES medico_orders(id)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_rental_requests_order ON medico_rental_requests(order_id) WHERE order_id IS NOT NULL`);

  // Every stock change writes one row here, in the same transaction as the change
  await q(`CREATE TABLE IF NOT EXISTS medico_stock_moves (
    id SERIAL PRIMARY KEY,
    product_id VARCHAR(100) NOT NULL,
    change INT NOT NULL,
    reason VARCHAR(40) NOT NULL,
    order_id VARCHAR(20),
    admin_note TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_stock_moves_product ON medico_stock_moves(product_id, created_at DESC)`);

  // Who changed what and when. Holds ids and plain values only, never a buyer's name, phone, email or address.
  await q(`CREATE TABLE IF NOT EXISTS medico_admin_audit (
    id SERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor VARCHAR(200) NOT NULL,
    action VARCHAR(60) NOT NULL,
    target_type VARCHAR(30) NOT NULL,
    target_id VARCHAR(100),
    detail JSONB NOT NULL DEFAULT '{}'::jsonb
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_admin_audit_target ON medico_admin_audit(target_type, target_id, created_at DESC)`);
}

async function schema() {
  await q(`CREATE TABLE IF NOT EXISTS medico_blog_posts (
    id VARCHAR(100) PRIMARY KEY,
    slug VARCHAR(200) UNIQUE NOT NULL,
    title VARCHAR(250) NOT NULL,
    excerpt TEXT,
    content TEXT NOT NULL DEFAULT '',
    cover_image VARCHAR(500),
    gallery_images JSONB NOT NULL DEFAULT '[]'::jsonb,
    category VARCHAR(80) NOT NULL DEFAULT 'Industry News',
    author VARCHAR(120) NOT NULL DEFAULT 'Medico Team',
    read_time VARCHAR(30),
    status VARCHAR(20) NOT NULL DEFAULT 'draft',
    published_at TIMESTAMPTZ,
    is_featured BOOLEAN NOT NULL DEFAULT FALSE,
    meta_title VARCHAR(250),
    meta_description TEXT,
    ai_generated BOOLEAN NOT NULL DEFAULT FALSE,
    source_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
    review_notes TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q(`ALTER TABLE medico_blog_posts ADD COLUMN IF NOT EXISTS topic VARCHAR(200)`);
  await q(`ALTER TABLE medico_blog_posts ADD COLUMN IF NOT EXISTS cover_credit JSONB`);
  // AI articles stay noindex and out of the sitemap until a person reviews them
  await q(`ALTER TABLE medico_blog_posts ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`);
  await q(`ALTER TABLE medico_blog_posts ADD COLUMN IF NOT EXISTS blog_type VARCHAR(40)`);
  // Writer's end-of-draft checks and the approved outline; never shown publicly
  await q(`ALTER TABLE medico_blog_posts ADD COLUMN IF NOT EXISTS checks JSONB`);
  await q(`ALTER TABLE medico_blog_posts ADD COLUMN IF NOT EXISTS outline JSONB`);
  await q(`ALTER TABLE medico_blog_posts ADD COLUMN IF NOT EXISTS faq JSONB`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_blog_posts_live ON medico_blog_posts(status, published_at DESC)`);

  await q(`CREATE TABLE IF NOT EXISTS medico_blog_sources (
    id VARCHAR(100) PRIMARY KEY,
    query VARCHAR(250),
    title VARCHAR(300),
    url TEXT UNIQUE NOT NULL,
    snippet TEXT,
    published_date TIMESTAMPTZ,
    used_in_post_id VARCHAR(100),
    created_at TIMESTAMPTZ DEFAULT now()
  )`);

  await q(`CREATE TABLE IF NOT EXISTS medico_blog_runs (
    id VARCHAR(40) PRIMARY KEY DEFAULT md5(random()::text || clock_timestamp()::text),
    run_day DATE UNIQUE,
    trigger VARCHAR(20) NOT NULL,
    status VARCHAR(20) NOT NULL,
    message TEXT,
    topic VARCHAR(200),
    blog_type VARCHAR(40),
    post_id VARCHAR(100),
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_blog_runs_created ON medico_blog_runs(created_at DESC)`);

  // Pictures, shrunk to WebP in the browser before upload
  await q(`CREATE TABLE IF NOT EXISTS medico_media (
    id VARCHAR(40) PRIMARY KEY,
    name VARCHAR(200),
    mime VARCHAR(50) NOT NULL,
    data BYTEA NOT NULL,
    bytes INT NOT NULL,
    width INT,
    height INT,
    credit JSONB,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);

  await q(`CREATE TABLE IF NOT EXISTS medico_admin_settings (
    key VARCHAR(100) PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);

  // Overrides for [data-copy] elements in the public HTML; the HTML file holds the default
  await q(`CREATE TABLE IF NOT EXISTS medico_site_copy (
    key VARCHAR(200) PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);

  await q(`CREATE TABLE IF NOT EXISTS medico_products (
    id VARCHAR(100) PRIMARY KEY,
    title VARCHAR(250) NOT NULL,
    category VARCHAR(100) NOT NULL DEFAULT '',
    brand VARCHAR(100) NOT NULL DEFAULT '',
    price NUMERIC(12,2),
    original_price NUMERIC(12,2),
    stock VARCHAR(60) NOT NULL DEFAULT 'In Stock',
    description TEXT NOT NULL DEFAULT '',
    main_image VARCHAR(500),
    gallery_images JSONB NOT NULL DEFAULT '[]'::jsonb,
    features JSONB NOT NULL DEFAULT '[]'::jsonb,
    long_description TEXT,
    specifications JSONB NOT NULL DEFAULT '[]'::jsonb,
    in_the_box TEXT,
    sku VARCHAR(100),
    sort_order INT NOT NULL DEFAULT 0,
    is_visible BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_products_order ON medico_products(sort_order, created_at)`);
  await shopSchema();

  await q(`CREATE TABLE IF NOT EXISTS medico_inquiries (
    id VARCHAR(40) PRIMARY KEY DEFAULT md5(random()::text || clock_timestamp()::text),
    name VARCHAR(80) NOT NULL,
    phone VARCHAR(30) NOT NULL,
    email VARCHAR(200),
    organisation VARCHAR(200),
    interest VARCHAR(200),
    message TEXT,
    page VARCHAR(300),
    ip_hash VARCHAR(64),
    user_agent VARCHAR(300),
    status VARCHAR(20) NOT NULL DEFAULT 'new',
    notes TEXT,
    handled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  // When this person ticked the offers box. Empty means they never agreed, or asked to stop
  await q(`ALTER TABLE medico_inquiries ADD COLUMN IF NOT EXISTS offers_at TIMESTAMPTZ`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_inquiries_ip ON medico_inquiries(ip_hash, created_at DESC)`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_inquiries_created ON medico_inquiries(created_at DESC)`);

  // Failed admin sign-ins, for rate limiting across serverless instances
  // Daily totals of what visitors do. No row says who: only the day, what happened, to which page or product, and how often
  await q(`CREATE TABLE IF NOT EXISTS medico_visits (
    day DATE NOT NULL,
    kind VARCHAR(20) NOT NULL,
    ref VARCHAR(200) NOT NULL,
    n INT NOT NULL DEFAULT 1 CHECK (n > 0),
    PRIMARY KEY (day, kind, ref)
  )`);

  await q(`CREATE TABLE IF NOT EXISTS medico_login_attempts (
    id VARCHAR(40) PRIMARY KEY DEFAULT md5(random()::text || clock_timestamp()::text),
    ip_hash VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q(`CREATE INDEX IF NOT EXISTS idx_medico_login_attempts ON medico_login_attempts(ip_hash, created_at DESC)`);
}

async function starterContent() {
  const { defaultBlogs } = loadBrowserData('assets/js/blog-data.js', ['defaultBlogs']);

  for (const b of defaultBlogs || []) {
    const slug = /^\d+$/.test(b.id) ? slugify(b.title) : slugify(b.id);
    const at = `${b.date}T${b.time || '09:00'}:00+05:30`;
    await q(
      `INSERT INTO medico_blog_posts (id, slug, title, excerpt, content, cover_image, gallery_images, category, author, read_time,
         status, published_at, is_featured, ai_generated, reviewed_at, meta_title, meta_description, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,'published',$11,$12,false,$11,$3,$4,$11,$11)
       ON CONFLICT DO NOTHING`,
      [b.id, slug, b.title, b.subheading || '', String(b.content || '').trim(), rootPath(b.image),
       JSON.stringify((b.galleryImages || []).map(rootPath)), b.category || 'Industry News', b.author || 'Medico Team',
       b.readTime || readTimeOf(b.content), at, Boolean(b.featured)]
    );
  }

}

async function setup() {
  if (!db.hasDb()) throw new Error('DATABASE_URL is not set (environment or .env). For a local run set MEDICO_LOCAL_DB=1.');
  await schema();
  await starterContent();
}

async function main() {
  console.log(db.isLocal() ? 'Setting up medico_* tables in the LOCAL database (.local-db/)...' : 'Setting up medico_* tables...');
  await setup();
  const rows = await q(`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name LIKE 'medico\\_%' ORDER BY table_name`);
  for (const { table_name } of rows) {
    // table names come from information_schema and are prefix-checked, so interpolation is safe
    if (!/^medico_[a-z_]+$/.test(table_name)) continue;
    const [{ n }] = await q(`SELECT count(*)::int AS n FROM ${table_name}`);
    console.log(`  ${table_name.padEnd(24)} ${n}`);
  }
  console.log('Done.');
  await db.close();
}

module.exports = { schema, shopSchema, starterContent, setup };

if (require.main === module) {
  main().catch((err) => {
    console.error('Setup failed:', err.message);
    process.exit(1);
  });
}
