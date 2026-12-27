// Shop admin logic: product readiness, stock, orders, rentals, settings, CSV export and the audit log.
// api/admin.js only routes to these functions. Rules: docs/shop-spec.md and the FUR-72 ticket.
// Every guard that matters lives in SQL, so two staff acting at once cannot skip or repeat a step.
// The audit log holds ids and plain values, never a buyer's name, phone, email or address.
const { query, transaction } = require('./db');
const { isBuyable, isRentable, rupeesToPaise } = require('./shop');
const { getSettings, saveSettings } = require('./settings');
const razorpay = require('./shop-razorpay');
const shopOrders = require('./shop-orders');
const mail = require('./shop-mail');
const shopRental = require('./shop-rental');
const { inJammuKashmir } = require('./jk-pincodes');
const { str } = require('./text');

const fail = (status, code, message, extra) => Object.assign(new Error(message), { status, code, extra });
const has = (v) => v !== null && v !== undefined && String(v).trim() !== '';
const num = (v) => (has(v) ? Number(v) : NaN);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const noControl = (s) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const likeEscape = (s) => s.replace(/[\\%_]/g, '\\$&');

const LOW_STOCK = 3; // alert level for a product that has none of its own
const LOW_AT = `COALESCE(low_stock_at, ${LOW_STOCK})`;
/** A person must approve every order before it is packed: placed ones, and ones already paid online. */
const IN_REVIEW = `(o.status = 'placed' OR (o.status = 'paid' AND NOT o.to_confirm AND o.approved_at IS NULL))`;
const PAGE_SIZE = 25;
const ORDER_STATUSES = ['placed', 'confirmed', 'pending_payment', 'paid', 'packed', 'shipped', 'delivered', 'cancelled', 'expired', 'refund_due', 'refunded'];
const RENTAL_STATUSES = ['requested', 'confirmed', 'out', 'returned', 'cancelled'];
// The only allowed order steps: target status -> the status it must come from.
const ORDER_FROM = { packed: ['paid', 'confirmed'], shipped: ['packed'], delivered: ['shipped'] };
const PAID_VIA = ['cash', 'upi', 'bank', 'card'];
const ID_TYPES = ['aadhaar', 'driving_licence', 'passport', 'voter_id', 'pan', 'other'];

/** One audit row (used after a change that has no single guarded statement of its own). */
const auditStatement = (actor, action, type, id, detail = {}) => [
  `INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) VALUES ($1,$2,$3,$4,$5::jsonb)`,
  [str(actor, 200) || 'unknown', action, type, id == null ? null : String(id).slice(0, 100), JSON.stringify(detail)],
];
const audit = (...args) => query(...auditStatement(...args));

// ---------------------------------------------------------------- products

/** What is still missing before a product can be sold online. Same rule as isBuyable, in words. */
function saleMissing(p) {
  const out = [];
  if (!(num(p.price) > 0)) out.push({ field: 'price', text: 'a price above 0' });
  if (!has(p.gst_rate) || !(num(p.gst_rate) >= 0)) out.push({ field: 'gst_rate', text: 'a GST rate' });
  if (!has(p.country_of_origin)) out.push({ field: 'country_of_origin', text: 'a country of origin' });
  const stock = num(p.stock_qty);
  if (!(Number.isInteger(stock) && stock > 0)) out.push({ field: 'stock_qty', text: 'at least 1 unit in stock (add stock on the Stock page)' });
  if (p.stock === 'Out of Stock') out.push({ field: 'stock_qty', text: 'its Availability changed from out of stock (on the Products page)' });
  return out;
}

/** What is still missing before a product can be rented out online. */
function rentalMissing(p) {
  const out = [];
  if (!(num(p.rent_per_day) > 0)) out.push({ field: 'rent_per_day', text: 'a rent per day above 0' });
  const units = num(p.rental_units);
  if (!(Number.isInteger(units) && units > 0)) out.push({ field: 'rental_units', text: 'at least 1 rental unit' });
  return out;
}

const sentence = (list) => list.map((m) => m.text).join(', ');

/** Number field: '' or null clears it, anything else must be a number inside the range. */
function numberField(v, label, { min = 0, max = 100000000, int = false } = {}) {
  if (v === '' || v === null) return null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN);
  if (!Number.isFinite(n)) throw fail(400, 'bad_field', `${label} must be a number.`);
  if (n < min) throw fail(400, 'bad_field', `${label} cannot be below ${min}.`);
  if (n > max) throw fail(400, 'bad_field', `${label} is too large.`);
  if (int && !Number.isInteger(n)) throw fail(400, 'bad_field', `${label} must be a whole number.`);
  return int ? n : Math.round(n * 100) / 100;
}

const text = (v, max) => noControl(typeof v === 'string' ? v : '').slice(0, max);

/**
 * Shop columns from an admin form. Only keys that are present are returned, so a form that does not
 * send a column can never blank it. stock_qty is deliberately absent: stock changes only on the Stock page.
 */
function cleanShopFields(b) {
  const out = {};
  const has_ = (k) => Object.prototype.hasOwnProperty.call(b, k);
  if (has_('kind')) {
    if (!['product', 'accessory'].includes(b.kind)) throw fail(400, 'bad_field', 'Kind must be product or accessory.');
    out.kind = b.kind;
  }
  if (has_('subcategory')) out.subcategory = text(b.subcategory, 100);
  if (has_('price')) out.price = numberField(b.price, 'Price');
  if (has_('gst_rate')) out.gst_rate = numberField(b.gst_rate, 'GST rate', { max: 40 });
  if (has_('hsn')) {
    const hsn = text(b.hsn, 12);
    if (hsn && !/^\d{4,8}$/.test(hsn)) throw fail(400, 'bad_field', 'HSN must be 4 to 8 digits.');
    out.hsn = hsn || null;
  }
  if (has_('country_of_origin')) out.country_of_origin = text(b.country_of_origin, 80) || null;
  if (has_('importer')) out.importer = text(b.importer, 300) || null;
  if (has_('needs_prescription')) out.needs_prescription = b.needs_prescription === true;
  if (has_('sale_enabled')) out.sale_enabled = b.sale_enabled === true;
  if (has_('rental_enabled')) out.rental_enabled = b.rental_enabled === true;
  if (has_('rent_per_day')) out.rent_per_day = numberField(b.rent_per_day, 'Rent per day');
  if (has_('rental_deposit')) out.rental_deposit = numberField(b.rental_deposit, 'Deposit');
  if (has_('rental_units')) out.rental_units = numberField(b.rental_units, 'Rental units', { max: 10000, int: true });
  return out;
}

/** Refuse a save that would leave a switch on without what it needs. `before` is the stored row, null on create. */
function checkSwitches(before, after) {
  const turningOnSale = after.sale_enabled === true && !(before && before.sale_enabled === true);
  if (after.sale_enabled === true) {
    // Stock can run out while the switch is on; it only has to be there when the switch is first turned on.
    const miss = saleMissing(after).filter((m) => turningOnSale || m.field !== 'stock_qty');
    if (miss.length) throw fail(400, 'sale_incomplete', `Online sale cannot be on yet. Still needed: ${sentence(miss)}.`, { missing: miss });
  }
  const turningOnRental = after.rental_enabled === true && !(before && before.rental_enabled === true);
  if (after.rental_enabled === true && (turningOnRental || before)) {
    const miss = rentalMissing(after);
    if (miss.length) throw fail(400, 'rental_incomplete', `Renting cannot be on yet. Still needed: ${sentence(miss)}.`, { missing: miss });
  }
}

const AUDITED = ['price', 'gst_rate', 'hsn', 'country_of_origin', 'importer', 'kind', 'subcategory', 'needs_prescription', 'is_visible',
  'sale_enabled', 'rental_enabled', 'rent_per_day', 'rental_deposit', 'rental_units'];
const same = (a, b) => (a === null || a === undefined || a === '' ? '' : String(a)) === (b === null || b === undefined || b === '' ? '' : String(b));

/** Audit row for a product save, only when a tracked column really changed. Returns a statement or null. */
function productAudit(actor, id, before, fields) {
  const changed = {};
  for (const k of AUDITED) if (k in fields && !same(before && before[k], fields[k])) changed[k] = [before ? (before[k] ?? null) : null, fields[k] ?? null];
  return Object.keys(changed).length ? auditStatement(actor, before ? 'product_edit' : 'product_create', 'product', id, { changed }) : null;
}

const PRODUCT_LIST_SQL = `
  WITH b AS (
    SELECT p.id, p.title, p.category, p.subcategory, p.kind, p.brand, p.sku, p.price, p.price_max, p.original_price, p.gst_rate, p.hsn,
           p.country_of_origin, p.importer, p.needs_prescription, p.is_visible, p.sale_enabled, p.stock, p.stock_qty, p.rental_enabled,
           p.rent_per_day, p.rental_deposit, p.rental_units, p.main_image,
           (p.price IS NULL OR p.price <= 0) AS no_price,
           (p.stock_qty IS NULL OR p.stock_qty = 0) AS no_stock,
           (p.gst_rate IS NULL) AS missing_gst,
           (p.country_of_origin IS NULL OR btrim(p.country_of_origin) = '') AS missing_origin,
           (btrim(COALESCE(p.sku, '')) <> '' AND count(*) OVER (PARTITION BY lower(btrim(p.sku))) > 1) AS reused_sku,
           (count(*) OVER (PARTITION BY lower(btrim(p.title))) > 1) AS duplicate_name
      FROM medico_products p)
  SELECT * FROM b ORDER BY title`;

const FLAGS = ['no_price', 'no_stock', 'missing_gst', 'missing_origin', 'reused_sku', 'duplicate_name'];

async function listShopProducts({ q, attention } = {}) {
  const rows = await query(PRODUCT_LIST_SQL);
  const counts = Object.fromEntries(FLAGS.map((f) => [f, rows.filter((r) => r[f]).length]));
  counts.any = rows.filter((r) => FLAGS.some((f) => r[f])).length;
  const words = str(q, 100).toLowerCase().split(/\s+/).filter(Boolean);
  const out = rows
    .filter((r) => !words.length || words.every((w) => `${r.title} ${r.sku || ''} ${r.brand} ${r.category}`.toLowerCase().includes(w)))
    .filter((r) => !attention || (attention === 'any' ? FLAGS.some((f) => r[f]) : FLAGS.includes(attention) && r[attention]))
    .map((r) => ({ ...r, needs: FLAGS.filter((f) => r[f]), buyable: isBuyable(r), sale_missing: saleMissing(r), rental_missing: rentalMissing(r) }));
  return { products: out, counts, total: rows.length };
}

async function getShopProduct(id) {
  const [p] = await query(`SELECT id, title, category, subcategory, kind, brand, sku, price, price_max, original_price, gst_rate, hsn, country_of_origin, importer,
    needs_prescription, is_visible, sale_enabled, stock_qty, rental_enabled, rent_per_day, rental_deposit, rental_units FROM medico_products WHERE id = $1`, [str(id, 100)]);
  if (!p) throw fail(404, 'not_found', 'Product not found.');
  return { ...p, sale_missing: saleMissing(p), rental_missing: rentalMissing(p) };
}

/** What would be missing if this draft were saved. Nothing is written. */
async function checkDraft(id, draft) {
  const [p] = await query(`SELECT * FROM medico_products WHERE id = $1`, [str(id, 100)]);
  const merged = { ...(p || {}), ...cleanShopFields(draft || {}) };
  return { sale_missing: saleMissing(merged), rental_missing: rentalMissing(merged) };
}

/**
 * Delete a product only if no order or rental ever used it; otherwise hide it. One statement, so an order
 * placed at the same moment cannot be orphaned.
 */
async function deleteOrHideProduct(id, actor) {
  const [r] = await query(
    `WITH used AS (SELECT 1 FROM medico_order_items WHERE product_id = $1 UNION ALL SELECT 1 FROM medico_rental_requests WHERE product_id = $1),
          d AS (DELETE FROM medico_products WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM used) RETURNING id),
          h AS (UPDATE medico_products SET is_visible = FALSE, updated_at = now() WHERE id = $1 AND EXISTS (SELECT 1 FROM used) RETURNING id),
          a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                SELECT $2, 'product_delete', 'product', id, '{}'::jsonb FROM d
                UNION ALL SELECT $2, 'product_hide', 'product', id, '{}'::jsonb FROM h)
     SELECT (SELECT count(*) FROM d)::int AS deleted, (SELECT count(*) FROM h)::int AS hidden`,
    [str(id, 100), str(actor, 200) || 'unknown']
  );
  if (!r.deleted && !r.hidden) throw fail(404, 'not_found', 'Product not found.');
  return { deleted: r.deleted === 1, hidden: r.hidden === 1 };
}

// ---------------------------------------------------------------- stock

const reasonOf = (v) => {
  const r = text(v, 200);
  if (r.length < 3) throw fail(400, 'reason_required', 'Please say why the stock is changing (at least 3 letters).');
  return r;
};

/**
 * "add", "remove" or "set" (after a count). Each is ONE statement: the guarded change, its medico_stock_moves row and its
 * audit row. A remove cannot go below zero. A count only applies if the stock is still what the screen showed,
 * so it never overwrites a sale that happened in the meantime.
 */
async function changeStock(body, actor) {
  const id = str(body.productId, 100);
  const mode = body.mode;
  const who = str(actor, 200) || 'unknown';
  if (!id) throw fail(400, 'bad_product', 'Choose a product.');
  if (mode === 'level') {
    // When to warn. Empty goes back to the usual level.
    const level = numberField(body.level, 'The alert level', { int: true, max: 100000 });
    const rows = await query(
      `WITH u AS (UPDATE medico_products SET low_stock_at = $2::int, updated_at = now() WHERE id = $1 RETURNING id),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $3, 'stock_level', 'product', id, jsonb_build_object('low_at', $2::int) FROM u)
       SELECT id FROM u`, [id, level, who]);
    if (!rows.length) throw fail(404, 'not_found', 'Product not found.');
    return { low_stock_at: level };
  }
  const reason = reasonOf(body.reason);
  const wholeNumber = (v, label, min) => {
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    if (!Number.isInteger(n) || n < min || n > 1000000) throw fail(400, 'bad_qty', `${label} must be a whole number${min ? ' of at least 1' : ''}.`);
    return n;
  };
  let rows;
  if (mode === 'add') {
    const qty = wholeNumber(body.qty, 'Quantity', 1);
    rows = await query(
      `WITH u AS (UPDATE medico_products SET stock_qty = COALESCE(stock_qty, 0) + $2, updated_at = now() WHERE id = $1 RETURNING id, stock_qty),
            m AS (INSERT INTO medico_stock_moves (product_id, change, reason, admin_note) SELECT id, $2::int, 'admin_add', $3 FROM u),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                  SELECT $4, 'stock_add', 'product', id, jsonb_build_object('change', $2::int, 'after', stock_qty) FROM u)
       SELECT stock_qty FROM u`, [id, qty, reason, who]);
  } else if (mode === 'remove') {
    const qty = wholeNumber(body.qty, 'Quantity', 1);
    rows = await query(
      `WITH u AS (UPDATE medico_products SET stock_qty = stock_qty - $2, updated_at = now() WHERE id = $1 AND stock_qty IS NOT NULL AND stock_qty >= $2 RETURNING id, stock_qty),
            m AS (INSERT INTO medico_stock_moves (product_id, change, reason, admin_note) SELECT id, -$2::int, 'admin_remove', $3 FROM u),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                  SELECT $4, 'stock_remove', 'product', id, jsonb_build_object('change', -$2::int, 'after', stock_qty) FROM u)
       SELECT stock_qty FROM u`, [id, qty, reason, who]);
  } else if (mode === 'set') {
    const counted = wholeNumber(body.counted, 'The counted number', 0);
    if (!('expected' in body)) throw fail(400, 'bad_qty', 'Reload the page: the stock figure it showed is missing.');
    const expected = body.expected === null ? null : wholeNumber(body.expected, 'The stock shown', 0);
    rows = await query(
      `WITH u AS (UPDATE medico_products p SET stock_qty = $3, updated_at = now()
                    FROM (SELECT id, stock_qty AS old FROM medico_products WHERE id = $1 FOR UPDATE) o
                   WHERE p.id = o.id AND o.old IS NOT DISTINCT FROM $2::int RETURNING p.id, p.stock_qty, o.old),
            m AS (INSERT INTO medico_stock_moves (product_id, change, reason, admin_note) SELECT id, stock_qty - COALESCE(old, 0), 'admin_count', $4 FROM u),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                  SELECT $5, 'stock_count', 'product', id, jsonb_build_object('before', old, 'after', stock_qty) FROM u)
       SELECT stock_qty FROM u`, [id, expected, counted, reason, who]);
  } else {
    throw fail(400, 'bad_mode', 'Choose add, remove or set after count.');
  }
  if (rows.length) return { stock_qty: rows[0].stock_qty };
  const [now] = await query(`SELECT stock_qty FROM medico_products WHERE id = $1`, [id]);
  if (!now) throw fail(404, 'not_found', 'Product not found.');
  if (mode === 'remove') throw fail(409, 'not_enough_stock', now.stock_qty === null ? 'Stock is not tracked for this product yet. Add stock first.' : `Only ${now.stock_qty} in stock, so that many cannot be removed.`, { stock_qty: now.stock_qty });
  throw fail(409, 'stock_changed', `Stock changed while you were counting (it is now ${now.stock_qty === null ? 'not tracked' : now.stock_qty}). Please count again.`, { stock_qty: now.stock_qty });
}

/** Every product with its count, emptiest first. `state`: out, low, ok or uncounted. */
async function stockOverview() {
  const products = await query(
    `SELECT p.id, p.title, p.sku, p.category, p.stock, p.stock_qty, p.low_stock_at, ${LOW_AT} AS low_at, p.is_visible, p.main_image,
            CASE WHEN stock_qty IS NULL THEN 'uncounted' WHEN stock_qty = 0 THEN 'out' WHEN stock_qty <= ${LOW_AT} THEN 'low' ELSE 'ok' END AS state,
            COALESCE((SELECT sum(i.qty)::int FROM medico_order_items i JOIN medico_orders o ON o.id = i.order_id WHERE i.product_id = p.id AND ${IN_REVIEW}), 0) AS waiting
       FROM medico_products p ORDER BY stock_qty NULLS LAST, title`);
  return { products, lowAt: LOW_STOCK };
}

async function stockMoves({ product, limit = 100 } = {}) {
  const n = Math.min(300, Math.max(1, Number(limit) || 100));
  return query(
    `SELECT m.id, m.product_id, p.title, m.change, m.reason, m.order_id, m.admin_note, m.created_at
       FROM medico_stock_moves m LEFT JOIN medico_products p ON p.id = m.product_id
      ${product ? 'WHERE m.product_id = $2' : ''} ORDER BY m.id DESC LIMIT $1`,
    product ? [n, str(product, 100)] : [n]);
}

// ---------------------------------------------------------------- orders

/** `notes` mixes an internal ip= line with alert lines and staff notes. It is parsed here and never sent out whole. */
function parseNotes(notes) {
  const lines = String(notes || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const alerts = lines.filter((l) => /^payment\.dispute\./.test(l) || /^Extra captured payment /.test(l)).map((l) => l.slice(0, 200));
  const acks = lines.filter((l) => /^ack: \d+$/.test(l)).map((l) => Number(l.slice(5)));
  const staff = lines.filter((l) => l.startsWith('staff: ')).map((l) => l.slice(7));
  const acked = acks.length ? Math.max(...acks) : 0;
  return { alerts, staff, unacked: Math.max(0, alerts.length - acked) };
}

const nextStatus = (s) => ({ paid: 'packed', confirmed: 'packed', packed: 'shipped', shipped: 'delivered' }[s] || null);
/** The steps staff may choose for an order now. The status menu shows exactly these, and changeOrder checks each one again. */
const PIPELINE = ['approved', 'packed', 'shipped', 'delivered'];
function orderMoves(o, hasItems) {
  if (inReview(o)) return ['approve', 'decline'];
  if (o.status === 'pending_payment') return ['cancel'];
  const at = ['paid', 'confirmed'].includes(o.status) ? 'approved' : o.status;
  if (!PIPELINE.includes(at)) return []; // cancelled, expired and refunded are final: the units are back in stock
  return [...(hasItems ? PIPELINE.filter((s) => s !== at) : []), ...(o.to_confirm && !o.paid_at ? ['pay'] : []),
    ...(at === 'delivered' || (at === 'shipped' && !o.to_confirm) ? [] : ['cancel'])];
}
const HAS_ITEMS = 'EXISTS (SELECT 1 FROM medico_order_items i WHERE i.order_id = o.id)';
/** Orders by stage. Each count is the number of rows its own filter lists. */
const STAGES = {
  review: IN_REVIEW,
  to_pack: `(o.status IN ('paid','confirmed') AND NOT ${IN_REVIEW} AND ${HAS_ITEMS})`,
  packed: `o.status = 'packed'`, shipped: `o.status = 'shipped'`, delivered: `o.status = 'delivered'`,
  unpaid: `(o.to_confirm AND o.paid_at IS NULL AND o.status IN ('confirmed','packed','shipped','delivered'))`,
};
/** What the overview shows as still to do or to collect, and what sold most this month (India time). */
const IST_DAY = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;
const RENT_DUE = `(r.status = 'out' AND r.to_date <= ${IST_DAY})`;
async function followUps() {
  const [[f], best] = await Promise.all([
    query(`SELECT (SELECT count(*)::int FROM medico_orders o WHERE ${STAGES.unpaid}) AS unpaid_n,
        (SELECT COALESCE(sum(o.total_paise + ${RENTAL_SUM}), 0)::float8 FROM medico_orders o WHERE ${STAGES.unpaid}) AS unpaid_paise,
        (SELECT count(*)::int FROM medico_rental_requests r WHERE ${RENT_DUE} AND r.to_date < ${IST_DAY}) AS rent_late,
        (SELECT count(*)::int FROM medico_rental_requests r WHERE ${RENT_DUE} AND r.to_date = ${IST_DAY}) AS rent_today,
        (SELECT count(*)::int FROM medico_orders WHERE status = 'refund_due') AS refund_n,
        (SELECT COALESCE(sum(GREATEST(o.total_paise - COALESCE((SELECT sum(p.refunded_paise) FROM medico_payments p WHERE p.order_id = o.id), 0), 0)), 0)::float8 FROM medico_orders o WHERE o.status = 'refund_due') AS refund_paise,
        (SELECT count(*)::int FROM medico_inquiries WHERE status = 'new' AND created_at < now() - interval '1 day') AS enquiry_n,
        (SELECT min(created_at) FROM medico_inquiries WHERE status = 'new' AND created_at < now() - interval '1 day') AS enquiry_oldest`),
    query(`SELECT i.product_id AS id, COALESCE(max(p.title), max(i.title)) AS title, max(p.main_image) AS main_image, sum(i.qty)::int AS qty, COALESCE(sum(i.unit_price_paise * i.qty::bigint - i.discount_paise), 0)::float8 AS paise
             FROM medico_order_items i JOIN medico_orders o ON o.id = i.order_id LEFT JOIN medico_products p ON p.id = i.product_id
            WHERE o.status IN ('confirmed','paid','packed','shipped','delivered') AND o.created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'
            GROUP BY i.product_id ORDER BY 4 DESC, 5 DESC, 2 LIMIT 5`),
  ]);
  return { ...f, best };
}
async function orderStages() {
  const [r] = await query(`SELECT ${Object.entries(STAGES).map(([k, w]) => `count(*) FILTER (WHERE ${w})::int AS ${k}, min(o.created_at) FILTER (WHERE ${w}) AS ${k}_oldest`).join(', ')} FROM medico_orders o`);
  return Object.keys(STAGES).map((k) => ({ key: k, n: r[k], oldest: r[`${k}_oldest`] }));
}
const inReview = (o) => o.status === 'placed' || (o.status === 'paid' && !o.to_confirm && !o.approved_at);
const payLink = (id) => (/^pay_[A-Za-z0-9]+$/.test(id) ? `https://dashboard.razorpay.com/app/payments/${id}` : null);

/** ORDER BY for a clicked column: only a name from the list is used, never the text that was sent. */
const sortBy = (cols, sort, dir) => (Object.hasOwn(cols, String(sort)) ? `${cols[sort]} ${dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, ` : '');
const RENTAL_SUM = `(SELECT COALESCE(sum(r.rent_paise - r.discount_paise + COALESCE(r.deposit_paise, 0)), 0)::bigint FROM medico_rental_requests r WHERE r.order_id = o.id AND r.status <> 'cancelled')`;
const ORDER_SORT = { buyer: 'lower(o.buyer_name)', placed: 'o.created_at', total: `(o.total_paise + ${RENTAL_SUM})` };
const RENTAL_SORT = { equipment: 'lower(p.title)', customer: 'lower(r.buyer_name)', dates: 'r.from_date', rent: '(r.rent_paise - r.discount_paise)' };

async function listOrders({ status, q, page, sort, dir } = {}) {
  const where = ['TRUE'];
  const params = [];
  if (Object.hasOwn(STAGES, String(status))) where.push(STAGES[status]);
  else if (ORDER_STATUSES.includes(status)) { params.push(status); where.push(`o.status = $${params.length}`); }
  const term = str(q, 80);
  if (term) {
    const like = `%${likeEscape(term)}%`;
    const digits = term.replace(/\D/g, '');
    params.push(like);
    const parts = [`o.id ILIKE $${params.length}`, `o.buyer_name ILIKE $${params.length}`];
    if (digits.length >= 4) { params.push(`%${digits}%`); parts.push(`o.buyer_phone LIKE $${params.length}`); }
    where.push(`(${parts.join(' OR ')})`);
  }
  const p = Math.max(1, Math.floor(Number(page)) || 1);
  params.push(PAGE_SIZE, (p - 1) * PAGE_SIZE);
  const rows = await query(
    `SELECT o.id, o.status, o.created_at, o.paid_at, o.buyer_name, o.buyer_phone, o.total_paise, o.courier, o.tracking_number, o.invoice_number,
            (SELECT COALESCE(sum(qty), 0)::int FROM medico_order_items i WHERE i.order_id = o.id) AS item_count,
            o.to_confirm, o.approved_at, (SELECT count(*)::int FROM medico_rental_requests r WHERE r.order_id = o.id) AS rental_count,
            EXISTS (SELECT 1 FROM medico_order_items i WHERE i.order_id = o.id AND i.unit_price_paise IS NULL) AS price_open,
            ${IN_REVIEW} AS review, count(*) OVER ()::int AS total,
            ${RENTAL_SUM} AS rental_paise
       FROM medico_orders o WHERE ${where.join(' AND ')}
      ORDER BY ${sortBy(ORDER_SORT, sort, dir)}${IN_REVIEW} DESC, o.created_at DESC, o.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { orders: rows.map(({ total, approved_at, ...r }) => ({ ...r, moves: orderMoves({ ...r, approved_at }, r.item_count > 0) })), total: rows[0] ? rows[0].total : 0, page: p, pageSize: PAGE_SIZE };
}

/** Orders that need a person: refund due, disputes, extra payments, not yet acknowledged. */
async function ordersNeedingAction() {
  const rows = await query(
    `SELECT id, status, buyer_name, total_paise, notes, updated_at FROM medico_orders
      WHERE status = 'refund_due' OR notes LIKE '%payment.dispute.%' OR notes LIKE '%Extra captured payment %'
      ORDER BY updated_at DESC LIMIT 100`);
  return rows.map((r) => ({ r, n: parseNotes(r.notes) }))
    .filter(({ r, n }) => r.status === 'refund_due' || n.unacked > 0)
    .map(({ r, n }) => ({
      id: r.id, status: r.status, buyer_name: r.buyer_name, total_paise: r.total_paise, updated_at: r.updated_at,
      reasons: [...(r.status === 'refund_due' ? ['Refund due: pay it back in the Razorpay dashboard'] : []), ...n.alerts.slice(-3)],
    }));
}

async function getOrder(id) {
  const [o] = await query(
    `SELECT id, status, created_at, paid_at, buyer_name, buyer_phone, buyer_email, address_line1, address_line2, city, state, pincode, buyer_gstin,
            subtotal_paise, discount_paise, offer_label, delivery_paise, total_paise, razorpay_order_id, invoice_number, courier, tracking_number, hold_expires_at, notes, to_confirm, paid_via, approved_at, decline_reason
       FROM medico_orders WHERE id = $1`, [str(id, 20)]);
  if (!o) throw fail(404, 'not_found', 'Order not found.');
  const [items, payments, moves, rentals, settings] = await Promise.all([
    query(`SELECT id, product_id, title, sku, hsn, gst_rate, unit_price_paise, qty FROM medico_order_items WHERE order_id = $1 ORDER BY id`, [o.id]),
    query(`SELECT razorpay_payment_id, amount_paise, status, method, refunded_paise, created_at FROM medico_payments WHERE order_id = $1 ORDER BY id`, [o.id]),
    query(`SELECT m.id, m.product_id, p.title, m.change, m.reason, m.created_at FROM medico_stock_moves m LEFT JOIN medico_products p ON p.id = m.product_id WHERE m.order_id = $1 ORDER BY m.id`, [o.id]),
    query(`SELECT r.id, r.status, p.title, r.qty, to_char(r.from_date, 'YYYY-MM-DD') AS from_date, to_char(r.to_date, 'YYYY-MM-DD') AS to_date, r.rent_paise, r.discount_paise, r.deposit_paise FROM medico_rental_requests r LEFT JOIN medico_products p ON p.id = r.product_id WHERE r.order_id = $1 ORDER BY r.from_date, r.id`, [o.id]),
    getSettings(),
  ]);
  const { notes, ...order } = o; // notes holds the internal ip= line: never leaves the server
  const n = parseNotes(notes);
  return {
    // A rental is handed over from the Rentals screen, so an order with nothing to pack has no next step
    order: { ...order, review: inReview(o), nextStatus: inReview(o) || !items.length ? null : nextStatus(o.status), moves: orderMoves(o, items.length > 0) },
    items, rentals, deliveryOpen: o.status === 'placed' && settings.shop_delivery_charge === null,
    payments: payments.map((p) => ({ ...p, dashboardUrl: payLink(p.razorpay_payment_id) })),
    stockMoves: moves,
    alerts: n.alerts, unackedAlerts: n.unacked, staffNotes: n.staff,
    refundNote: o.to_confirm ? '' : 'Refunds are made in the Razorpay dashboard, not here. This order updates by itself when Razorpay confirms the refund.',
  };
}

const cleanTrack = (v, label) => {
  const s = text(v, 80);
  if (!s) throw fail(400, 'shipping_required', `${label} is required to mark an order shipped.`);
  return s;
};

async function changeOrder(body, actor) {
  const id = str(body.id, 20);
  const who = str(actor, 200) || 'unknown';
  if (!id) throw fail(400, 'bad_order', 'Choose an order.');
  const action = body.action;

  if (action === 'status') {
    const to = body.to;
    if (to === 'paid') throw fail(400, 'not_allowed', 'An order becomes paid only when Razorpay confirms the payment. It cannot be marked paid here.');
    // `from` is the status the menu was opened on: staff may then jump or step back, and a stale page still cannot overwrite a newer change
    const free = body.from !== undefined;
    const from = free ? (['paid', 'confirmed', 'packed', 'shipped', 'delivered'].includes(body.from) && PIPELINE.includes(to) && to !== body.from ? [body.from] : null) : ORDER_FROM[to];
    if (!from) throw fail(400, 'not_allowed', 'That step is not allowed. Orders go paid or confirmed, packed, shipped, delivered.');
    const back = body.from === 'delivered'; // already sent once, so the customer gets no second message
    const courier = to === 'shipped' ? cleanTrack(body.courier, 'The courier') : null;
    const tracking = to === 'shipped' ? cleanTrack(body.trackingNumber, 'The tracking number') : null;
    const rows = await query(
      `WITH was AS (SELECT status FROM medico_orders WHERE id = $1),
            u AS (UPDATE medico_orders SET status = CASE WHEN $2::text <> 'approved' THEN $2::varchar WHEN to_confirm AND paid_at IS NULL THEN 'confirmed' ELSE 'paid' END,
                     approved_at = CASE WHEN $2::text = 'approved' THEN COALESCE(approved_at, now()) ELSE approved_at END, courier = COALESCE($4::varchar, courier), tracking_number = COALESCE($5::varchar, tracking_number), updated_at = now()
                   WHERE id = $1 AND status = ANY($3) AND (status <> 'paid' OR to_confirm OR approved_at IS NOT NULL)
                     AND (NOT $7::boolean OR EXISTS (SELECT 1 FROM medico_order_items i WHERE i.order_id = medico_orders.id)) RETURNING id),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                  SELECT $6, 'order_status', 'order', id, jsonb_build_object('from', (SELECT status FROM was), 'to', $2::text) FROM u)
       SELECT id FROM u`, [id, to, from, courier, tracking, who, free]);
    if (rows.length) {
      if (to === 'shipped' && !back) await mail.orderUpdate(id, 'shipped');
      return { status: to };
    }
    const [cur] = await query(`SELECT status, to_confirm, approved_at FROM medico_orders WHERE id = $1`, [id]);
    if (!cur) throw fail(404, 'not_found', 'Order not found.');
    if (inReview(cur) && (free || to === 'packed')) throw fail(409, 'not_approved', 'Approve this order first.');
    throw fail(409, 'status_changed', `This order is now "${cur.status}", so it cannot move to "${to}". Reload and check.`, { status: cur.status });
  }

  if (action === 'invoice') {
    const inv = text(body.invoiceNumber, 40);
    if (!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,39}$/.test(inv)) throw fail(400, 'bad_invoice', 'The invoice number can use letters, numbers and / . _ - only.');
    const rows = await query(
      `WITH u AS (UPDATE medico_orders SET invoice_number = $2, updated_at = now()
                   WHERE id = $1 AND status IN ('confirmed','paid','packed','shipped','delivered','refund_due','refunded')
                     AND NOT EXISTS (SELECT 1 FROM medico_orders x WHERE x.invoice_number = $2 AND x.id <> $1) RETURNING id),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                  SELECT $3, 'order_invoice', 'order', id, jsonb_build_object('invoice', $2::text) FROM u)
       SELECT id FROM u`, [id, inv, who]);
    if (rows.length) return { invoice_number: inv };
    const [cur] = await query(`SELECT status FROM medico_orders WHERE id = $1`, [id]);
    if (!cur) throw fail(404, 'not_found', 'Order not found.');
    if (['pending_payment', 'placed', 'cancelled', 'expired'].includes(cur.status)) throw fail(409, 'not_paid', 'Only a paid or confirmed order can have an invoice number.');
    throw fail(409, 'invoice_used', 'That invoice number is already on another order.');
  }

  if (action === 'note' || action === 'ack') {
    // Append only: the internal ip= line and the alert lines are never rewritten.
    let line;
    if (action === 'note') {
      const t = text(body.note, 500);
      if (!t) throw fail(400, 'bad_note', 'Please type a note.');
      line = `staff: ${t}`;
    } else {
      const [cur] = await query(`SELECT notes FROM medico_orders WHERE id = $1`, [id]);
      if (!cur) throw fail(404, 'not_found', 'Order not found.');
      line = `ack: ${parseNotes(cur.notes).alerts.length}`;
    }
    const rows = await query(
      `WITH u AS (UPDATE medico_orders SET notes = COALESCE(notes || E'\\n', '') || $2, updated_at = now() WHERE id = $1 RETURNING id),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                  SELECT $3, $4, 'order', id, '{}'::jsonb FROM u)
       SELECT id FROM u`, [id, line, who, action === 'note' ? 'order_note' : 'order_ack']);
    if (!rows.length) throw fail(404, 'not_found', 'Order not found.');
    return { ok: true };
  }

  if (action === 'approve') return approveOrder(id, body, who);

  if (action === 'pay') {
    if (!PAID_VIA.includes(body.via)) throw fail(400, 'bad_payment', 'Choose how the customer paid.');
    const rows = await query(
      `WITH u AS (UPDATE medico_orders SET paid_at = now(), paid_via = $2::varchar, status = CASE WHEN status = 'confirmed' THEN 'paid' ELSE status END, updated_at = now()
                   WHERE id = $1 AND to_confirm AND paid_at IS NULL AND status IN ('confirmed','packed','shipped','delivered') RETURNING id, status),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $3, 'order_paid', 'order', id, jsonb_build_object('via', $2::text) FROM u)
       SELECT status FROM u`, [id, body.via, who]);
    if (!rows.length) throw fail(409, 'status_changed', 'A payment can only be recorded once, on an order you have confirmed. Reload and check.');
    return { status: rows[0].status };
  }

  if (action === 'cancel') {
    const [o] = await query(`SELECT id, status, razorpay_order_id, to_confirm, approved_at FROM medico_orders WHERE id = $1`, [id]);
    if (!o) throw fail(404, 'not_found', 'Order not found.');
    const reason = text(body.reason, 200);
    if (inReview(o) && reason.length < 3) throw fail(400, 'reason_required', 'Say why the order is declined. The customer sees this.');
    if (o.to_confirm || ['paid', 'packed'].includes(o.status)) {
      const out = await cancelOrder(id, who, reason);
      await mail.orderUpdate(id, 'declined');
      return out;
    }
    if (o.status !== 'pending_payment') throw fail(409, 'status_changed', `Only an unpaid order can be cancelled. This one is "${o.status}".`, { status: o.status });
    if (o.razorpay_order_id) {
      // Never give the stock back until Razorpay confirms there is no money on this order.
      if (!razorpay.configured()) throw fail(503, 'razorpay_unreachable', 'Razorpay is not set up here, so it cannot be checked for a payment. Try again later.');
      let payments;
      try { payments = await razorpay.client().fetchOrderPayments(o.razorpay_order_id); } catch { throw fail(503, 'razorpay_unreachable', 'Razorpay could not be reached, so it cannot be checked for a payment. Try again in a minute.'); }
      const captured = payments.find((p) => p.status === 'captured');
      if (captured) {
        await shopOrders.applyPayment({ razorpayOrderId: o.razorpay_order_id, payment: captured });
        throw fail(409, 'already_paid', 'Razorpay shows a payment on this order, so it was marked paid instead of cancelled.');
      }
      if (payments.some((p) => p.status === 'authorized')) throw fail(409, 'payment_pending', 'A payment on this order is still being confirmed. Wait for Razorpay, then check again.');
    }
    if (!(await shopOrders.releaseHold(id, 'cancelled'))) {
      const [cur] = await query(`SELECT status FROM medico_orders WHERE id = $1`, [id]);
      throw fail(409, 'status_changed', `This order is now "${cur ? cur.status : 'gone'}", so it was not cancelled.`, { status: cur && cur.status });
    }
    await audit(who, 'order_cancel', 'order', id, { from: 'pending_payment' });
    return { status: 'cancelled' };
  }
  throw fail(400, 'bad_action', 'Unknown order action.');
}

/**
 * Approve an order, which lets it into the pipeline. Paid online: only the approval is recorded. Placed: also fills in the
 * prices that were open, sets the delivery charge, and books its rentals.
 */
async function approveOrder(id, body, who) {
  const [o] = await query(`SELECT status, discount_paise, to_confirm, approved_at FROM medico_orders WHERE id = $1`, [id]);
  if (!o) throw fail(404, 'not_found', 'Order not found.');
  if (o.status === 'paid' && inReview(o)) {
    const rows = await query(
      `WITH u AS (UPDATE medico_orders SET approved_at = now(), updated_at = now() WHERE id = $1 AND status = 'paid' AND approved_at IS NULL RETURNING id),
            a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $2, 'order_approve', 'order', id, '{}'::jsonb FROM u)
       SELECT id FROM u`, [id, who]);
    if (!rows.length) throw fail(409, 'status_changed', 'Someone else just changed this order. Reload and check.');
    await mail.orderUpdate(id, 'approved');
    return { status: 'paid' };
  }
  if (o.status !== 'placed') throw fail(409, 'status_changed', `This order is now "${o.status}", so it cannot be approved. Reload and check.`, { status: o.status });
  const items = await query(`SELECT id, product_id, title, qty, unit_price_paise FROM medico_order_items WHERE order_id = $1 ORDER BY id`, [id]);
  const prices = body.prices && typeof body.prices === 'object' ? body.prices : {};
  const fill = [];
  let subtotal = 0;
  for (const i of items) {
    let unit = i.unit_price_paise;
    if (unit === null) {
      unit = moneyToPaise(prices[i.id], `The price of ${i.title}`, 1000000000);
      if (!unit) throw fail(400, 'price_required', `Type the price you agreed for ${i.title}.`);
      fill.push([`UPDATE medico_order_items SET unit_price_paise = $2 WHERE id = $1 AND order_id = $3`, [i.id, unit, id]]);
    }
    subtotal += unit * i.qty;
  }
  const delivery = moneyToPaise(body.delivery, 'The delivery charge');
  if (subtotal + delivery > 2000000000) throw fail(400, 'bad_amount', 'This order is too large to record here.');
  // Rentals first: if the equipment is not free, the order stays in review and nothing else changes. Trying again skips the booked ones.
  const rentals = await query(`SELECT r.id, p.title, r.deposit_paise FROM medico_rental_requests r LEFT JOIN medico_products p ON p.id = r.product_id WHERE r.order_id = $1 AND r.status = 'requested' ORDER BY r.id`, [id]);
  const deposits = body.deposits && typeof body.deposits === 'object' ? body.deposits : {};
  for (const r of rentals) if (r.deposit_paise === null && !has(deposits[r.id])) throw fail(400, 'deposit_required', `Type the refundable deposit you agreed for ${r.title}. Use 0 for none.`);
  for (const r of rentals) {
    try { await changeRental({ id: r.id, action: 'confirm', deposit: deposits[r.id] }, who); } catch (err) {
      if (err.code === 'no_availability') throw fail(409, 'no_availability', `${r.title} is not free on every day of this rental. Agree other dates with the customer, or cancel that rental in Rentals, then approve.`);
      throw err;
    }
  }
  try {
    await transaction([
      [`WITH u AS (UPDATE medico_orders SET status = 'confirmed', approved_at = now(), subtotal_paise = $2::int, delivery_paise = $3::int, total_paise = $2::int + $3::int - discount_paise, updated_at = now()
                   WHERE id = $1 AND status = 'placed' RETURNING id),
             a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $4, 'order_approve', 'order', id, jsonb_build_object('delivery_paise', $3::int, 'priced', $5::int) FROM u)
        SELECT (1 / count(*))::int AS ok FROM u`, [id, subtotal, delivery, who, fill.length]],
      ...fill,
      // The units were taken when the order was placed. This only covers a product that was first counted after that.
      ...[...items].sort((a, b) => (a.product_id < b.product_id ? -1 : 1)).flatMap((i) => [shopOrders.lockProduct(i.product_id), shopOrders.takeStock(i.product_id, i.qty, id)]),
    ]);
  } catch (err) {
    if (!(err.code === '22012' || /division by zero/i.test(err.message || ''))) throw err;
    throw fail(409, 'stock_changed', 'There is not enough stock for this order, or someone else just changed it. Check the stock, then try again.');
  }
  await mail.orderUpdate(id, 'approved');
  return { status: 'confirmed' };
}

/**
 * Decline or cancel. The units go back into stock, and rentals not yet handed over are cancelled.
 * Money paid online is still to be paid back (refund_due); money staff collected counts as given back.
 */
async function cancelOrder(id, who, reason) {
  const [, rows] = await transaction([
    [`SELECT id FROM medico_orders WHERE id = $1 FOR UPDATE`, [id]],
    [`WITH u AS (UPDATE medico_orders SET status = CASE WHEN NOT to_confirm THEN 'refund_due' WHEN paid_at IS NULL THEN 'cancelled' ELSE 'refunded' END, decline_reason = NULLIF($3, ''), updated_at = now()
                 WHERE id = $1 AND ((to_confirm AND status IN ('placed','confirmed','paid','packed','shipped')) OR (NOT to_confirm AND status IN ('paid','packed'))) RETURNING id, status),
           back AS (SELECT product_id, -sum(change)::int AS q FROM medico_stock_moves WHERE order_id = $1 AND EXISTS (SELECT 1 FROM u) GROUP BY product_id HAVING sum(change) < 0),
           p AS (UPDATE medico_products x SET stock_qty = x.stock_qty + back.q, updated_at = now() FROM back WHERE x.id = back.product_id AND x.stock_qty IS NOT NULL RETURNING x.id, back.q),
           m AS (INSERT INTO medico_stock_moves (product_id, change, reason, order_id) SELECT id, q, 'order_cancelled', $1 FROM p),
           r AS (UPDATE medico_rental_requests SET status = 'cancelled', updated_at = now() WHERE order_id = $1 AND status IN ('requested','confirmed') AND EXISTS (SELECT 1 FROM u)),
           a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $2, 'order_cancel', 'order', id, jsonb_build_object('to', status, 'reason', $3::text) FROM u)
      SELECT status FROM u`, [id, who, reason]],
  ]);
  if (!rows.length) throw fail(409, 'status_changed', 'This order can no longer be cancelled. Reload and check.');
  return { status: rows[0].status };
}

// ---------------------------------------------------------------- CSV export

/** A cell that starts with = + - @ tab or CR would run as a formula in Excel: prefix it with an apostrophe. */
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'number' ? String(v) : String(v);
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvRow = (cells) => cells.map(csvCell).join(',');
const rupees = (paise) => (paise === null || paise === undefined ? '' : (Number(paise) / 100).toFixed(2));
const MAX_EXPORT_ROWS = 20000;

async function exportCsv({ from, to, kind }, actor) {
  if (!isDate(from) || !isDate(to)) throw fail(400, 'bad_dates', 'Choose a start and an end date.');
  if (to < from) throw fail(400, 'bad_dates', 'The end date must be on or after the start date.');
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 366) throw fail(400, 'bad_dates', 'Choose a range of one year or less.');
  const itemised = kind === 'items';
  const range = `o.paid_at IS NOT NULL AND o.paid_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Kolkata' AND o.paid_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
  const ist = (col) => `to_char(${col} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI')`;
  let header; let lines;
  if (itemised) {
    const rows = await query(
      `SELECT o.id, o.invoice_number, ${ist('o.paid_at')} AS paid_at, o.status, o.buyer_gstin, o.state, i.sku, i.title, i.hsn, i.gst_rate, i.qty, i.unit_price_paise, i.discount_paise
         FROM medico_orders o JOIN medico_order_items i ON i.order_id = o.id WHERE ${range} ORDER BY o.paid_at, o.id, i.id LIMIT ${MAX_EXPORT_ROWS + 1}`, [from, to]);
    header = ['Order', 'Invoice', 'Paid (IST)', 'Status', 'Buyer GSTIN', 'State', 'SKU', 'Item', 'HSN', 'GST rate %', 'Qty', 'Unit price incl GST', 'Discount', 'Line total incl GST', 'Taxable value', 'GST amount'];
    lines = rows.map((r) => {
      const line = r.unit_price_paise * r.qty - r.discount_paise; // GST is due on what the buyer really pays
      const rate = r.gst_rate === null ? null : Number(r.gst_rate);
      const taxable = rate === null ? null : Math.round((line * 100) / (100 + rate));
      return [r.id, r.invoice_number, r.paid_at, r.status, r.buyer_gstin, r.state, r.sku, r.title, r.hsn, rate, r.qty, rupees(r.unit_price_paise), rupees(r.discount_paise), rupees(line), rupees(taxable), rupees(taxable === null ? null : line - taxable)];
    });
  } else {
    const rows = await query(
      `SELECT o.id, o.invoice_number, ${ist('o.paid_at')} AS paid_at, o.status, o.buyer_name, o.buyer_gstin, o.state, o.pincode, o.subtotal_paise, o.discount_paise, o.offer_label, o.delivery_paise, o.total_paise,
              o.courier, o.tracking_number,
              (SELECT COALESCE(sum(refunded_paise), 0)::int FROM medico_payments p WHERE p.order_id = o.id) AS refunded_paise,
              (SELECT string_agg(razorpay_payment_id, ' ' ORDER BY id) FROM medico_payments p WHERE p.order_id = o.id AND p.status IN ('captured', 'refunded')) AS payment_ids
         FROM medico_orders o WHERE ${range} ORDER BY o.paid_at, o.id LIMIT ${MAX_EXPORT_ROWS + 1}`, [from, to]);
    header = ['Order', 'Invoice', 'Paid (IST)', 'Status', 'Buyer name', 'Buyer GSTIN', 'State', 'PIN code', 'Subtotal', 'Discount', 'Offer', 'Delivery', 'Total', 'Refunded', 'Payment id', 'Courier', 'Tracking'];
    lines = rows.map((r) => [r.id, r.invoice_number, r.paid_at, r.status, r.buyer_name, r.buyer_gstin, r.state, r.pincode, rupees(r.subtotal_paise), rupees(r.discount_paise), r.offer_label, rupees(r.delivery_paise), rupees(r.total_paise), rupees(r.refunded_paise), r.payment_ids, r.courier, r.tracking_number]);
  }
  if (lines.length > MAX_EXPORT_ROWS) throw fail(413, 'too_many_rows', 'That range has too many rows. Choose a shorter range.');
  await audit(actor, 'export_orders', 'export', null, { from, to, kind: itemised ? 'items' : 'orders', rows: lines.length });
  return { csv: `\uFEFF${[csvRow(header), ...lines.map(csvRow)].join('\r\n')}\r\n`, filename: `${itemised ? 'order-items' : 'orders'}-${from}_to_${to}.csv`, rows: lines.length };
}

// ---------------------------------------------------------------- rentals

async function listRentals({ status, q, page, sort, dir } = {}) {
  const where = [];
  const params = [];
  if (status === 'due') where.push(RENT_DUE);
  else if (RENTAL_STATUSES.includes(status)) { params.push(status); where.push(`r.status = $${params.length}`); }
  const term = str(q, 80);
  if (term) {
    params.push(`%${likeEscape(term)}%`);
    const parts = [`r.buyer_name ILIKE $${params.length}`, `p.title ILIKE $${params.length}`, `r.id ILIKE $${params.length}`];
    const digits = term.replace(/\D/g, '');
    if (digits.length >= 4) { params.push(`%${digits}%`); parts.push(`r.buyer_phone LIKE $${params.length}`); }
    where.push(`(${parts.join(' OR ')})`);
  }
  const pg = Math.max(1, Math.floor(Number(page)) || 1);
  params.push(PAGE_SIZE, (pg - 1) * PAGE_SIZE);
  const rows = await query(
    `SELECT r.id, r.status, r.product_id, p.title AS product_title, to_char(r.from_date, 'YYYY-MM-DD') AS from_date, to_char(r.to_date, 'YYYY-MM-DD') AS to_date,
            r.qty, r.buyer_name, r.buyer_phone, r.rent_paise, r.discount_paise, r.deposit_paise, r.created_at, count(*) OVER ()::int AS total
       FROM medico_rental_requests r LEFT JOIN medico_products p ON p.id = r.product_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${sortBy(RENTAL_SORT, sort, dir)}CASE r.status WHEN 'requested' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'out' THEN 2 ELSE 3 END, r.from_date, r.created_at, r.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { rentals: rows.map(({ total, ...r }) => r), total: rows[0] ? rows[0].total : 0, page: pg, pageSize: PAGE_SIZE };
}

async function getRental(id) {
  const [r] = await query(
    `SELECT r.id, r.status, r.product_id, p.title AS product_title, to_char(r.from_date, 'YYYY-MM-DD') AS from_date, to_char(r.to_date, 'YYYY-MM-DD') AS to_date, r.qty,
            r.buyer_name, r.buyer_phone, r.buyer_email, r.rent_paise, r.discount_paise, r.offer_label, r.deposit_paise, r.id_type, r.id_last4, r.handover_condition, r.return_condition,
            to_char(r.returned_on, 'YYYY-MM-DD') AS returned_on, r.late_fee_paise, r.damage_paise, r.created_at,
            o.id AS order_id, o.address_line1, o.address_line2, o.city, o.pincode
       FROM medico_rental_requests r LEFT JOIN medico_products p ON p.id = r.product_id LEFT JOIN medico_orders o ON o.id = r.order_id WHERE r.id = $1`, [str(id, 40)]);
  if (!r) throw fail(404, 'not_found', 'Rental not found.');
  const deductions = r.late_fee_paise + r.damage_paise;
  return { rental: { ...r, depositToReturnPaise: Math.max(0, r.deposit_paise - deductions), extraDuePaise: Math.max(0, deductions - r.deposit_paise) }, idTypes: ID_TYPES };
}

/** Day calendar of units out or booked, per rentable product. */
async function rentalCalendar({ from, days } = {}) {
  const start = isDate(from) ? from : new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  const n = Math.min(62, Math.max(1, Math.floor(Number(days)) || 31));
  const rows = await query(
    `SELECT to_char(d::date, 'YYYY-MM-DD') AS day, p.id AS product_id, p.title, COALESCE(p.rental_units, 0) AS units,
            COALESCE(sum(r.qty) FILTER (WHERE r.status = 'out'), 0)::int AS out_qty,
            COALESCE(sum(r.qty) FILTER (WHERE r.status = 'confirmed'), 0)::int AS booked_qty
       FROM generate_series($1::date, $1::date + ($2::int - 1), interval '1 day') d
       CROSS JOIN medico_products p
       LEFT JOIN medico_rental_requests r ON r.product_id = p.id AND r.status IN ('confirmed', 'out') AND r.from_date <= d::date AND r.to_date >= d::date
      WHERE p.rental_enabled OR EXISTS (SELECT 1 FROM medico_rental_requests x WHERE x.product_id = p.id AND x.status IN ('confirmed', 'out'))
      GROUP BY d, p.id, p.title, p.rental_units ORDER BY p.title, d`, [start, n]);
  const products = new Map();
  for (const r of rows) {
    if (!products.has(r.product_id)) products.set(r.product_id, { id: r.product_id, title: r.title, units: r.units, days: [] });
    products.get(r.product_id).days.push({ day: r.day, out: r.out_qty, booked: r.booked_qty });
  }
  return { from: start, days: n, products: [...products.values()] };
}

const moneyToPaise = (v, label, max = 100000000) => {
  if (v === undefined || v === null || v === '') return 0;
  const s = String(v).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw fail(400, 'bad_amount', `${label} must be an amount in rupees, 0 or more.`);
  const p = rupeesToPaise(s);
  if (p > max) throw fail(400, 'bad_amount', `${label} is too large.`);
  return p;
};

async function changeRental(body, actor) {
  const id = str(body.id, 40);
  const who = str(actor, 200) || 'unknown';
  if (!id) throw fail(400, 'bad_rental', 'Choose a rental.');
  const stateError = async (verb) => {
    const [cur] = await query(`SELECT status FROM medico_rental_requests WHERE id = $1`, [id]);
    if (!cur) throw fail(404, 'not_found', 'Rental not found.');
    throw fail(409, 'status_changed', `This rental is now "${cur.status}", so it cannot be ${verb}. Reload and check.`, { status: cur.status });
  };
  const step = (set, guard, action, from, to, params) => query(
    `WITH u AS (UPDATE medico_rental_requests SET ${set}, updated_at = now() WHERE id = $1 AND ${guard} RETURNING id),
          a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
                SELECT $2, '${action}', 'rental', id, '{"from":"${from}","to":"${to}"}'::jsonb FROM u)
     SELECT id FROM u`, params);

  if (body.action === 'confirm') {
    // The deposit may still be open: staff agree it on the call
    const [want] = await query(`SELECT deposit_paise FROM medico_rental_requests WHERE id = $1`, [id]);
    if (want && want.deposit_paise === null) {
      if (body.deposit === undefined || body.deposit === null || body.deposit === '') throw fail(400, 'deposit_required', 'Type the refundable deposit you agreed. Use 0 for none.');
      await query(`UPDATE medico_rental_requests SET deposit_paise = $2 WHERE id = $1 AND status = 'requested' AND deposit_paise IS NULL`, [id, moneyToPaise(body.deposit, 'The deposit')]);
    }
    if (!(await shopRental.confirmRental(id))) {
      const [cur] = await query(`SELECT status FROM medico_rental_requests WHERE id = $1`, [id]);
      if (!cur) throw fail(404, 'not_found', 'Rental not found.');
      if (cur.status !== 'requested') throw fail(409, 'status_changed', `This rental is now "${cur.status}", so it cannot be confirmed.`, { status: cur.status });
      throw fail(409, 'no_availability', 'Not enough units are free on every day of this booking. Check the calendar.');
    }
    await audit(who, 'rental_confirm', 'rental', id, { from: 'requested', to: 'confirmed' });
    return { status: 'confirmed' };
  }
  if (body.action === 'handover') {
    const idType = ID_TYPES.includes(body.idType) ? body.idType : null;
    const last4 = String(body.idLast4 || '').trim();
    if (!idType) throw fail(400, 'bad_id', 'Choose the type of ID that was checked.');
    if (!/^[A-Za-z0-9]{4}$/.test(last4)) throw fail(400, 'bad_id', 'Type only the LAST 4 characters of the ID number. Never the full number.');
    const cond = text(body.condition, 1000);
    if (cond.length < 3) throw fail(400, 'condition_required', 'Please describe the condition of the equipment at handover.');
    const rows = await step(`status = 'out', id_type = $3, id_last4 = $4, handover_condition = $5`, `status = 'confirmed'`, 'rental_handover', 'confirmed', 'out', [id, who, idType, last4, cond]);
    if (!rows.length) await stateError('handed over');
    return { status: 'out' };
  }
  if (body.action === 'return') {
    const cond = text(body.condition, 1000);
    if (cond.length < 3) throw fail(400, 'condition_required', 'Please describe the condition of the equipment when it came back.');
    const late = moneyToPaise(body.lateFee, 'The late fee');
    const damage = moneyToPaise(body.damage, 'The damage charge');
    const on = body.returnedOn ? body.returnedOn : new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    if (!isDate(on)) throw fail(400, 'bad_dates', 'Choose the date it was returned.');
    const rows = await step(`status = 'returned', return_condition = $3, returned_on = $4::date, late_fee_paise = $5, damage_paise = $6`, `status = 'out'`, 'rental_return', 'out', 'returned', [id, who, cond, on, late, damage]);
    if (!rows.length) await stateError('returned');
    return { status: 'returned' };
  }
  if (body.action === 'cancel') {
    const rows = await step(`status = 'cancelled'`, `status IN ('requested','confirmed')`, 'rental_cancel', 'open', 'cancelled', [id, who]);
    if (!rows.length) await stateError('cancelled');
    return { status: 'cancelled' };
  }
  if (body.action === 'undo') {
    // One step back, for a mistake. `from` is what the screen showed, so a stale page changes nothing
    const undo = {
      confirmed: ['requested', `status = 'requested'`, ''],
      out: ['confirmed', `status = 'confirmed', id_type = NULL, id_last4 = NULL, handover_condition = NULL`, ''],
      returned: ['out', `status = 'out', return_condition = NULL, returned_on = NULL, late_fee_paise = 0, damage_paise = 0`, ''],
      cancelled: ['requested', `status = 'requested'`, ` AND NOT EXISTS (SELECT 1 FROM medico_orders o WHERE o.id = medico_rental_requests.order_id AND o.status IN ('cancelled','expired','refund_due','refunded'))`],
    };
    const from = String(body.from);
    if (!Object.hasOwn(undo, from)) throw fail(400, 'bad_action', 'That rental cannot go back a step.');
    const [to, set, extra] = undo[from];
    const rows = await step(set, `status = '${from}'${extra}`, 'rental_undo', from, to, [id, who]);
    if (!rows.length) {
      const [cur] = await query(`SELECT status FROM medico_rental_requests WHERE id = $1`, [id]);
      if (cur && cur.status === from) throw fail(409, 'order_closed', 'The order this rental belongs to was cancelled, so the rental cannot be opened again.');
      await stateError('moved back');
    }
    return { status: to };
  }
  throw fail(400, 'bad_action', 'Unknown rental action.');
}

// ---------------------------------------------------------------- shop settings

const SHOP_KEYS = ['shop_open', 'shop_delivery_charge', 'shop_free_delivery_above', 'shop_pincodes', 'shop_grievance_officer', 'shop_device_reg_no', 'shop_default_gst'];

function cleanShopSettings(b) {
  const out = {};
  const has_ = (k) => Object.prototype.hasOwnProperty.call(b, k);
  if (has_('shop_open')) {
    if (typeof b.shop_open !== 'boolean') throw fail(400, 'bad_setting', 'The shop open switch must be on or off.');
    out.shop_open = b.shop_open;
  }
  for (const [k, label] of [['shop_delivery_charge', 'The delivery charge'], ['shop_free_delivery_above', 'The free delivery amount']]) {
    if (!has_(k)) continue;
    const v = b[k];
    if (k === 'shop_delivery_charge' && (v === '' || v === null)) { out[k] = null; continue; } // not decided: staff say it on the call
    const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN);
    if (!Number.isFinite(n)) throw fail(400, 'bad_setting', `${label} must be an amount in rupees.`);
    if (n < 0) throw fail(400, 'bad_setting', `${label} cannot be negative.`);
    if (n > 100000) throw fail(400, 'bad_setting', `${label} is too large.`);
    out[k] = Math.round(n * 100) / 100;
  }
  if (has_('shop_pincodes')) {
    const list = Array.isArray(b.shop_pincodes) ? b.shop_pincodes : typeof b.shop_pincodes === 'string' ? b.shop_pincodes.split(/[\s,;]+/) : null;
    if (!list) throw fail(400, 'bad_setting', 'PIN codes must be a list.');
    const pins = list.map((p) => String(p).trim()).filter(Boolean);
    const bad = pins.filter((p) => !inJammuKashmir(p));
    if (bad.length) throw fail(400, 'bad_pincode', `These are not PIN codes in Jammu and Kashmir: ${bad.slice(0, 5).map((p) => noControl(p).slice(0, 12)).join(', ')}${bad.length > 5 ? ' and more' : ''}.`);
    if (pins.length > 5000) throw fail(400, 'bad_setting', 'That is too many PIN codes.');
    out.shop_pincodes = [...new Set(pins)].sort();
  }
  if (has_('shop_grievance_officer')) out.shop_grievance_officer = text(b.shop_grievance_officer, 300);
  if (has_('shop_device_reg_no')) out.shop_device_reg_no = text(b.shop_device_reg_no, 100);
  if (has_('shop_default_gst')) {
    const n = numberField(typeof b.shop_default_gst === 'string' ? b.shop_default_gst.trim() : b.shop_default_gst, 'The usual GST rate', { max: 40 });
    out.shop_default_gst = n === null ? '' : String(n);
  }
  return out;
}

/** Copy the usual GST rate into products that have none. A rate set on a product is never changed. */
const fillBlankGst = (rate, actor) => query(
  `WITH u AS (UPDATE medico_products SET gst_rate = $1::numeric, updated_at = now() WHERE gst_rate IS NULL RETURNING id)
   INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail)
   SELECT $2, 'gst_fill', 'product', NULL, jsonb_build_object('rate', $1::numeric, 'products', count(*)) FROM u HAVING count(*) > 0`,
  [rate, str(actor, 200) || 'unknown']);

async function saveShopSettings(b, actor) {
  const patch = cleanShopSettings(b);
  const before = await getSettings();
  await saveSettings(patch);
  const changed = {};
  for (const [k, v] of Object.entries(patch)) {
    if (JSON.stringify(before[k]) === JSON.stringify(v)) continue;
    changed[k] = k === 'shop_pincodes' ? { count: v.length } : k === 'shop_grievance_officer' || k === 'shop_device_reg_no' ? 'changed' : [before[k], v];
  }
  if (patch.shop_default_gst) await fillBlankGst(patch.shop_default_gst, actor);
  if (Object.keys(changed).length) await audit(actor, 'settings_edit', 'settings', 'shop', { changed });
  return pickShop(await getSettings());
}

const pickShop = (s) => Object.fromEntries(SHOP_KEYS.map((k) => [k, s[k]]));
async function getShopSettings() { return pickShop(await getSettings()); }

async function recentAudit({ type, limit } = {}) {
  const n = Math.min(300, Math.max(1, Number(limit) || 100));
  return query(`SELECT id, created_at, actor, action, target_type, target_id, detail FROM medico_admin_audit ${type ? 'WHERE target_type = $2' : ''} ORDER BY id DESC LIMIT $1`, type ? [n, str(type, 30)] : [n]);
}

module.exports = {
  STAGES, RENT_DUE, saleMissing, rentalMissing, cleanShopFields, checkSwitches, productAudit, auditStatement, audit,
  listShopProducts, getShopProduct, checkDraft, deleteOrHideProduct,
  changeStock, stockOverview, stockMoves,
  listOrders, ordersNeedingAction, getOrder, changeOrder, parseNotes,
  exportCsv, csvCell,
  listRentals, getRental, rentalCalendar, changeRental,
  cleanShopSettings, saveShopSettings, getShopSettings, SHOP_KEYS, recentAudit,
  LOW_STOCK, LOW_AT, IN_REVIEW, orderStages, followUps, ORDER_STATUSES, RENTAL_STATUSES, ID_TYPES, fail,
};
