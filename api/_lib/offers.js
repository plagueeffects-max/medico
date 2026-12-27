// Discounts and coupon codes, for products and rentals. The server alone decides what an offer is worth.
// An offer without a code applies by itself; with a code the buyer types it. One offer per order: the better one wins.
// Uses are counted from live orders and rentals, never kept in a counter, so a cancelled order gives its use back.
const { query, withTimeout } = require('./db');
const { rupeesToPaise, formatPaise } = require('./shop');
const { str } = require('./text');

const fail = (status, code, message, extra) => Object.assign(new Error(message), { status, code, extra });
const MIN_PAYABLE = 100; // Razorpay refuses an order of nothing, so Re 1 always stays

const LIVE = `o.active AND (o.starts_at IS NULL OR o.starts_at <= now()) AND (o.ends_at IS NULL OR o.ends_at > now())`;
/** Uses so far. `skip` is the parameter holding an order id to leave out (the buyer's own unpaid order). */
const used = (skip) => `((SELECT count(*) FROM medico_orders x WHERE x.offer_id = o.id AND x.status NOT IN ('cancelled','expired')
    AND (EXISTS (SELECT 1 FROM medico_order_items i WHERE i.order_id = x.id) OR EXISTS (SELECT 1 FROM medico_rental_requests r WHERE r.order_id = x.id AND r.status <> 'cancelled'))${skip ? ` AND x.id <> ${skip}` : ''})
  + (SELECT count(*) FROM medico_rental_requests y WHERE y.offer_id = o.id AND y.status <> 'cancelled'))::int`;
const cleanCode = (v) => str(v, 40).toUpperCase().replace(/\s+/g, '');
const lastDay = (col) => `to_char((${col} AT TIME ZONE 'Asia/Kolkata') - interval '1 second', 'YYYY-MM-DD')`;

/** What this offer takes off, in paise. 0 when the spend is too low. */
function discountOf(o, basePaise) {
  if (basePaise < (rupeesToPaise(o.min_spend) || 0)) return 0;
  let d = o.kind === 'percent' ? Math.round((basePaise * Number(o.value)) / 100) : rupeesToPaise(o.value);
  if (o.kind === 'percent' && o.max_discount !== null) d = Math.min(d, rupeesToPaise(o.max_discount));
  return Math.max(0, Math.min(d, basePaise - MIN_PAYABLE));
}

/** The part of a cart this offer is for. */
const baseOf = (o, sale, rent) => (o.applies_to === 'sale' ? sale : o.applies_to === 'rental' ? rent : sale + rent);

const whyNot = (o, sale, rent) => {
  if (!o || !o.active || o.not_started) return 'This code is not valid.';
  if (o.ended) return 'This code has ended.';
  const basePaise = baseOf(o, sale, rent);
  if (!basePaise) return o.applies_to === 'rental' ? 'This code is for rentals only.' : 'This code is for products only, not rentals.';
  if (o.usage_limit !== null && o.uses >= o.usage_limit) return 'This code has been used up.';
  const min = rupeesToPaise(o.min_spend) || 0;
  if (basePaise < min) return `This code needs a spend of ${formatPaise(min).replace('Rs ', '₹')} or more.`;
  return '';
};

/** The best single offer for a cart of products (salePaise) and rent (rentPaise). A bad code never fails the quote: it comes back as codeError. */
async function pickOffer({ salePaise = 0, rentPaise = 0, code, skipOrder = '' }) {
  const none = { offer: null, discountPaise: 0, codeError: '' };
  const typed = cleanCode(code);
  if (!(salePaise + rentPaise > 0)) return typed ? { ...none, codeError: 'Codes work on items with a price. Tell us the code when we call.' } : none;
  const rows = await query(
    `SELECT o.*, ${used('$2')} AS uses, COALESCE(o.ends_at <= now(), FALSE) AS ended, COALESCE(o.starts_at > now(), FALSE) AS not_started
       FROM medico_offers o WHERE (o.code IS NULL AND ${LIVE}) OR o.code = $1`, [typed, skipOrder]);
  let best = none;
  for (const o of rows.filter((r) => !r.code && !whyNot(r, salePaise, rentPaise))) {
    const d = discountOf(o, baseOf(o, salePaise, rentPaise));
    if (d > best.discountPaise) best = { offer: o, discountPaise: d, codeError: '' };
  }
  if (!typed) return best;
  const o = rows.find((r) => r.code === typed);
  const why = whyNot(o, salePaise, rentPaise);
  if (why) return { ...best, codeError: why };
  const d = discountOf(o, baseOf(o, salePaise, rentPaise));
  if (d > best.discountPaise) return { offer: o, discountPaise: d, codeError: '' };
  return { ...best, codeError: best.offer ? `${best.offer.name} already saves you more, so we kept that.` : 'This code takes nothing off this order.' };
}

/** What the buyer may see about the offer used. */
const publicOffer = (o) => (o ? { name: o.name, code: o.code || '' } : null);

/** Kept on the order: "Winter offer (WINTER10)". */
const labelOf = (o) => (o ? `${o.name}${o.code ? ` (${o.code})` : ''}` : null);

/** Share a discount over the lines so that the parts add up to it exactly. */
function shareOut(discountPaise, amounts) {
  const sum = amounts.reduce((a, b) => a + b, 0);
  let run = 0; let given = 0;
  return amounts.map((a) => { run += a; const upTo = sum ? Math.floor((discountPaise * run) / sum) : 0; const part = upTo - given; given = upTo; return part; });
}

/**
 * Statements that go at the start of the order's transaction: lock the offer, then check it is still the one
 * that was priced and still has a use left. If not, 1 / count(*) divides by zero and everything rolls back.
 */
const guard = (o) => (o ? [
  [`SELECT id FROM medico_offers WHERE id = $1 FOR UPDATE`, [o.id]],
  [`SELECT (1 / count(*))::int AS ok FROM medico_offers o WHERE o.id = $1 AND o.version = $2 AND ${LIVE} AND (o.usage_limit IS NULL OR ${used()} < o.usage_limit)`, [o.id, o.version]],
] : []);

// ---------- the strip on the website ----------

const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const money = (v) => formatPaise(rupeesToPaise(v)).replace('Rs ', '₹');
/** The offer in one plain line, always written from its real terms. */
function describe(o) {
  const off = o.kind === 'percent' ? `${Number(o.value)}% off` : `${money(o.value)} off`;
  const what = { sale: 'products', rental: 'rentals', both: 'products and rentals' }[o.applies_to];
  return [`${off} ${what}`,
    Number(o.min_spend) > 0 ? ` over ${money(o.min_spend)}` : '',
    o.kind === 'percent' && o.max_discount !== null ? `, up to ${money(o.max_discount)}` : '',
    o.code ? ` with code ${o.code}` : '',
    o.last_day ? `, until ${day(o.last_day)}` : ''].join('');
}

/**
 * The offer for the strip, or null. Only one that a visitor can really use now: the shop is open, and there is
 * something with a price (product offers) or something open for booking (rental offers).
 */
async function stripOffer() {
  const [o] = await withTimeout(query(
    `SELECT o.*, ${lastDay('o.ends_at')} AS last_day,
            EXISTS (SELECT 1 FROM medico_products WHERE is_visible AND price > 0) AS can_buy,
            EXISTS (SELECT 1 FROM medico_products WHERE is_visible AND rental_enabled) AS can_rent
       FROM medico_offers o
      WHERE o.show_strip AND ${LIVE} AND EXISTS (SELECT 1 FROM medico_admin_settings WHERE key = 'shop_open' AND value #>> '{}' = 'true') AND (o.usage_limit IS NULL OR ${used()} < o.usage_limit)
      ORDER BY o.created_at DESC`).then((rows) => rows.filter((r) => (r.can_buy && r.applies_to !== 'rental') || (r.can_rent && r.applies_to !== 'sale'))), 2000);
  if (!o) return null;
  const rent = o.applies_to === 'rental' || !o.can_buy;
  // Say only what can be used today: "products and rentals" is wrong while one side is closed
  const usable = o.applies_to !== 'both' ? o.applies_to : !o.can_buy ? 'rental' : !o.can_rent ? 'sale' : 'both';
  return { key: `${o.id}.${o.version}.${usable}`, name: o.name, text: describe({ ...o, applies_to: usable }), href: rent ? '/rental' : '/shop', link: rent ? 'See rentals' : 'See products', code: o.code || '', scope: usable };
}

// ---------- admin ----------

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
function clean(b) {
  const bad = (m) => fail(400, 'bad_offer', m);
  const number = (v, label, { min, max }) => {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw bad(`${label} must be between ${min} and ${max}.`);
    return Math.round(n * 100) / 100;
  };
  const name = str(b.name, 60).replace(/[\u0000-\u001f\u007f]/g, ' ');
  if (name.length < 3) throw bad('Give the offer a name customers will see, such as "Winter offer".');
  const code = cleanCode(b.code);
  if (code && !/^[A-Z0-9-]{3,20}$/.test(code)) throw bad('A code is 3 to 20 letters, numbers or dashes.');
  if (!['percent', 'fixed'].includes(b.kind)) throw bad('Choose a percentage or an amount.');
  if (!['sale', 'rental', 'both'].includes(b.applies_to)) throw bad('Choose what the offer is for.');
  const value = number(b.value, b.kind === 'percent' ? 'The percentage' : 'The amount', b.kind === 'percent' ? { min: 1, max: 90 } : { min: 1, max: 500000 });
  if (value === null) throw bad(b.kind === 'percent' ? 'Enter the percentage.' : 'Enter the amount.');
  const limit = number(b.usage_limit, 'The number of uses', { min: 1, max: 100000 });
  if (limit !== null && !Number.isInteger(limit)) throw bad('The number of uses must be a whole number.');
  const from = str(b.starts_on, 10); const to = str(b.ends_on, 10);
  if ((from && !isDate(from)) || (to && !isDate(to))) throw bad('Check the dates.');
  if (from && to && to < from) throw bad('The last day must be on or after the first day.');
  return {
    name, code: code || null, kind: b.kind, value, applies_to: b.applies_to,
    min_spend: number(b.min_spend, 'The minimum spend', { min: 0, max: 500000 }) || 0,
    max_discount: b.kind === 'percent' ? number(b.max_discount, 'The most it takes off', { min: 1, max: 500000 }) : null,
    starts_on: from || null, ends_on: to || null, usage_limit: limit, active: b.active === true, show_strip: b.show_strip === true,
  };
}

// The offer of a rental booked through the cart is on its order
const RENTED = `(r.offer_id = o.id OR r.order_id IN (SELECT id FROM medico_orders WHERE offer_id = o.id)) AND r.status IN ('confirmed','out','returned')`;
async function listOffers() {
  const [rows, strip] = await Promise.all([query(
    `SELECT o.id, o.name, o.code, o.kind, o.value, o.applies_to, o.min_spend, o.max_discount, o.usage_limit, o.active, o.show_strip,
            to_char(o.starts_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS starts_on, ${lastDay('o.ends_at')} AS ends_on, ${lastDay('o.ends_at')} AS last_day, ${used()} AS uses,
            (SELECT COALESCE(sum(discount_paise), 0) FROM medico_orders WHERE offer_id = o.id AND paid_at IS NOT NULL AND status NOT IN ('cancelled','expired','refunded','refund_due'))::float8
              + (SELECT COALESCE(sum(discount_paise), 0) FROM medico_rental_requests r WHERE ${RENTED})::float8 AS given_paise,
            (SELECT COALESCE(sum(total_paise), 0) FROM medico_orders WHERE offer_id = o.id AND paid_at IS NOT NULL AND status NOT IN ('cancelled','expired','refunded','refund_due'))::float8
              + (SELECT COALESCE(sum(rent_paise - discount_paise), 0) FROM medico_rental_requests r WHERE ${RENTED})::float8 AS earned_paise,
            CASE WHEN NOT o.active THEN 'off' WHEN o.ends_at <= now() THEN 'ended' WHEN o.starts_at > now() THEN 'scheduled'
                 WHEN o.usage_limit IS NOT NULL AND ${used()} >= o.usage_limit THEN 'used_up' ELSE 'live' END AS state, o.version
       FROM medico_offers o ORDER BY o.created_at DESC`), stripOffer().catch(() => null)]);
  return { offers: rows.map(({ version, ...o }) => ({ ...o, summary: describe(o), on_strip: Boolean(strip) && strip.key.startsWith(`${o.id}.${version}.`) })) };
}

const FIELDS = ['name', 'code', 'kind', 'value', 'applies_to', 'min_spend', 'max_discount', 'usage_limit', 'active', 'show_strip'];
async function saveOffer(b, actor) {
  const o = clean(b);
  const id = Number(b.id) || null;
  const p = [...FIELDS.map((k) => o[k]), o.starts_on, o.ends_on];
  const start = `($11::date)::timestamp AT TIME ZONE 'Asia/Kolkata'`;
  const end = `(($12::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
  // The change and its audit row are one statement, so neither can exist without the other
  const log = `, a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $13, $14, 'offer', id::text, $15::jsonb FROM s) SELECT id FROM s`;
  const tail = [str(actor, 200) || 'unknown', id ? 'offer_edit' : 'offer_create', JSON.stringify(o)];
  try {
    const rows = id
      ? await query(`WITH s AS (UPDATE medico_offers SET ${FIELDS.map((k, i) => `${k} = $${i + 1}`).join(', ')}, starts_at = ${start}, ends_at = ${end}, version = version + 1, updated_at = now() WHERE id = $16 RETURNING id)${log}`, [...p, ...tail, id])
      : await query(`WITH s AS (INSERT INTO medico_offers (${FIELDS.join(', ')}, starts_at, ends_at) VALUES (${FIELDS.map((_, i) => `$${i + 1}`).join(', ')}, ${start}, ${end}) RETURNING id)${log}`, [...p, ...tail]);
    if (!rows.length) throw fail(404, 'not_found', 'Offer not found.');
    return { id: rows[0].id };
  } catch (err) {
    if (err.code === '23505' || /duplicate key/i.test(err.message || '')) throw fail(409, 'code_taken', 'Another offer already uses this code.');
    throw err;
  }
}

/** On or off only. The new version makes a checkout that is open with the old offer ask for its price again. */
async function switchOffer(b, actor) {
  if (typeof b.active !== 'boolean') throw fail(400, 'bad_offer', 'Choose on or off.');
  const rows = await query(
    `WITH s AS (UPDATE medico_offers SET active = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING id),
      a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $3, 'offer_switch', 'offer', id::text, jsonb_build_object('active', $2::boolean) FROM s)
     SELECT id FROM s`, [Number(b.id) || 0, b.active, str(actor, 200) || 'unknown']);
  if (!rows.length) throw fail(404, 'not_found', 'Offer not found.');
  return { active: b.active };
}

/** Who used an offer, on what and for how much. Counts the same orders and rentals as used(), so the list is as long as the number shown. */
async function offerUses(id) {
  const rows = await query(
    `SELECT 'order' AS kind, x.id, x.created_at, x.status, x.paid_at, x.buyer_name, x.buyer_phone, concat_ws(', ', i.what, r.what) AS what,
            (x.discount_paise + COALESCE(r.off, 0))::float8 AS off_paise, (x.total_paise + COALESCE(r.rent, 0))::float8 AS spent_paise
       FROM medico_orders x
       LEFT JOIN LATERAL (SELECT string_agg(title || CASE WHEN qty > 1 THEN ' × ' || qty ELSE '' END, ', ' ORDER BY id) AS what FROM medico_order_items WHERE order_id = x.id) i ON TRUE
       LEFT JOIN LATERAL (SELECT string_agg(COALESCE(p.title, 'Equipment') || ' (rental)', ', ' ORDER BY q.id) AS what, sum(q.discount_paise) AS off, sum(q.rent_paise - q.discount_paise) AS rent
                            FROM medico_rental_requests q LEFT JOIN medico_products p ON p.id = q.product_id WHERE q.order_id = x.id AND q.status <> 'cancelled') r ON TRUE
      WHERE x.offer_id = $1 AND x.status NOT IN ('cancelled','expired') AND (i.what IS NOT NULL OR r.what IS NOT NULL)
     UNION ALL
     SELECT 'rental', y.id, y.created_at, y.status, NULL, y.buyer_name, y.buyer_phone, COALESCE(p.title, 'Equipment') || ' (rental)', y.discount_paise::float8, (y.rent_paise - y.discount_paise)::float8
       FROM medico_rental_requests y LEFT JOIN medico_products p ON p.id = y.product_id WHERE y.offer_id = $1 AND y.status <> 'cancelled'
      ORDER BY created_at DESC LIMIT 500`, [Number(id) || 0]);
  return { uses: rows };
}

/** Only an offer nobody has used can be deleted; a used one is switched off, so old orders keep their reason. */
async function deleteOffer(id, actor) {
  const rows = await query(
    `WITH s AS (DELETE FROM medico_offers o WHERE o.id = $1 AND NOT EXISTS (SELECT 1 FROM medico_orders WHERE offer_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM medico_rental_requests WHERE offer_id = o.id) RETURNING id, name),
      a AS (INSERT INTO medico_admin_audit (actor, action, target_type, target_id, detail) SELECT $2, 'offer_delete', 'offer', id::text, jsonb_build_object('name', name) FROM s)
     SELECT id FROM s`, [Number(id) || 0, str(actor, 200) || 'unknown']);
  if (!rows.length) throw fail(409, 'offer_used', 'This offer has been used, so it cannot be deleted. Switch it off instead.');
  return { deleted: true };
}

module.exports = { pickOffer, baseOf, publicOffer, labelOf, shareOut, guard, discountOf, describe, stripOffer, listOffers, saveOffer, switchOffer, offerUses, deleteOffer };
