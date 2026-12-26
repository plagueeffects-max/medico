// Rental requests. A request reserves nothing; staff confirm it. Capacity is checked day by day
// against confirmed and out bookings, both when asked and again at confirm time (spec rule 9).
const { query, transaction } = require('./db');
const { isRentable, rupeesToPaise } = require('./shop');
const { str } = require('./text');

const MAX_DAYS = 60;
const MAX_QTY = 5;

const fail = (status, code, message, extra) => Object.assign(new Error(message), { status, code, extra });
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

function parseDate(v) {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
}
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;

/** Per-day usage by confirmed and out bookings. Returns [{ day, used }]. */
async function dayUsage(productId, from, to) {
  return query(
    `SELECT to_char(d::date, 'YYYY-MM-DD') AS day, COALESCE(sum(r.qty), 0)::int AS used
       FROM generate_series($2::date, $3::date, interval '1 day') d
       LEFT JOIN medico_rental_requests r
         ON r.product_id = $1 AND r.status IN ('confirmed','out') AND r.from_date <= d::date AND r.to_date >= d::date
      GROUP BY d ORDER BY d`,
    [productId, from, to]
  );
}

/** Why these dates or units cannot be booked, or ''. */
function badRequest({ from, to, qty }) {
  if (!parseDate(from) || !parseDate(to)) return ['bad_dates', 'Please choose a start and an end date.'];
  if (from < istToday()) return ['bad_dates', 'The start date cannot be in the past.'];
  if (to < from) return ['bad_dates', 'The end date must be on or after the start date.'];
  if (daysBetween(from, to) > MAX_DAYS) return ['bad_dates', `Rentals longer than ${MAX_DAYS} days need a call. Please send an enquiry.`];
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return ['bad_qty', `Please choose 1 to ${MAX_QTY} units.`];
  return null;
}

/**
 * Price rental lines. A line that cannot be booked comes back with ok: false and a reason, so one old date
 * never breaks the whole cart. Lines of the same product on the same day are counted together.
 */
async function priceRentals(rentals) {
  if (!rentals.length) return [];
  const rows = await query(
    `SELECT id, title, rent_per_day, rental_deposit, rental_units, rental_enabled, is_visible FROM medico_products WHERE id = ANY($1)`,
    [[...new Set(rentals.map((r) => r.id))]]);
  const byId = new Map(rows.map((p) => [p.id, p]));
  const lines = rentals.map((r) => {
    const p = byId.get(r.id);
    const line = { ...r, title: p && p.is_visible ? p.title : null, row: p, days: null, rentPaise: null, depositPaise: null, ok: false, reason: null, message: '' };
    const bad = badRequest(r) || (!p || !isRentable(p) ? ['not_rentable', 'This item is not available to rent online. Please send an enquiry.'] : null);
    if (bad) { [line.reason, line.message] = bad; return line; }
    line.days = daysBetween(r.from, r.to);
    line.rentPaise = rupeesToPaise(p.rent_per_day) * line.days * r.qty;
    const deposit = rupeesToPaise(p.rental_deposit);
    line.depositPaise = deposit === null ? null : deposit * r.qty; // null: staff say it when they confirm
    line.ok = true;
    return line;
  });
  await Promise.all(lines.filter((l) => l.ok).map(async (l) => {
    const usage = await dayUsage(l.id, l.from, l.to);
    const inCart = (day) => lines.filter((o) => o.days && o.id === l.id && o.from <= day && o.to >= day).reduce((n, o) => n + (Number(o.qty) || 0), 0);
    const full = usage.find((u) => u.used + inCart(u.day) > l.row.rental_units);
    if (!full) return;
    Object.assign(l, { ok: false, reason: 'no_availability', firstFullDay: full.day,
      message: l.qty > l.row.rental_units ? 'We do not have that many units to rent.' : `Not enough units are free on ${full.day}. Please try other dates.` });
  }));
  return lines;
}

/** The live total on the rental page, for one product. */
async function quoteRental(body) {
  const [l] = await priceRentals([{ id: str(body.productId, 100), from: str(body.from, 10), to: str(body.to, 10), qty: Number(body.qty ?? 1) }]);
  if (!l.ok) throw fail(l.reason.startsWith('bad') ? 400 : 409, l.reason, l.message, l.firstFullDay ? { firstFullDay: l.firstFullDay } : undefined);
  return { days: l.days, rentPaise: l.rentPaise, depositPaise: l.depositPaise };
}

/** The guarded insert for one priced line: if the rent, deposit or switch changed since, the whole order rolls back. */
function insertRental(l, { orderId, buyer, discountPaise, offerLabel }) {
  return [
    `WITH p AS (SELECT id FROM medico_products WHERE id = $1 AND is_visible AND rental_enabled AND rent_per_day = $12::numeric AND rental_deposit IS NOT DISTINCT FROM $13::numeric),
     r AS (INSERT INTO medico_rental_requests (product_id, from_date, to_date, qty, buyer_name, buyer_phone, buyer_email, rent_paise, deposit_paise, consent_at, order_id, discount_paise, offer_label)
       SELECT id, $2::date, $3::date, $4::int, $5, $6, NULLIF($7,''), $8::int, $9::int, now(), $10, $11::int, $14 FROM p RETURNING id)
     SELECT (1 / count(*))::int AS ok FROM r`,
    [l.id, l.from, l.to, l.qty, buyer.name, buyer.phone, buyer.email, l.rentPaise, l.depositPaise, orderId, discountPaise, String(l.row.rent_per_day),
      l.row.rental_deposit === null ? null : String(l.row.rental_deposit), offerLabel],
  ];
}

/**
 * Staff confirm a request. The product row is locked first, then ONE guarded statement checks every
 * day against confirmed and out bookings, so two confirms cannot overbook. Returns true if confirmed.
 */
async function confirmRental(id) {
  const res = await transaction([
    [`SELECT id FROM medico_products WHERE id = (SELECT product_id FROM medico_rental_requests WHERE id = $1) FOR UPDATE`, [id]],
    [`UPDATE medico_rental_requests r SET status = 'confirmed', updated_at = now()
       WHERE r.id = $1 AND r.status = 'requested'
         AND NOT EXISTS (
           SELECT 1 FROM generate_series(r.from_date, r.to_date, interval '1 day') d
            WHERE (SELECT COALESCE(sum(o.qty), 0) FROM medico_rental_requests o
                    WHERE o.product_id = r.product_id AND o.status IN ('confirmed','out') AND o.id <> r.id
                      AND o.from_date <= d::date AND o.to_date >= d::date) + r.qty
                  > COALESCE((SELECT rental_units FROM medico_products WHERE id = r.product_id), 0))
       RETURNING r.id`, [id]],
  ]);
  return res[1].length === 1;
}

module.exports = { priceRentals, insertRental, quoteRental, confirmRental, dayUsage };
