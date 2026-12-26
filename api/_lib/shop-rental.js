// Rental requests. A request reserves nothing; staff confirm it. Capacity is checked day by day
// against confirmed and out bookings, both when asked and again at confirm time (spec rule 9).
const { query, transaction } = require('./db');
const { isRentable, rupeesToPaise } = require('./shop');
const { getSettings } = require('./settings');
const { str } = require('./text');
const { normalisePhone, readConsent, validEmail, validName } = require('./shop-validate');

const MAX_DAYS = 60;
const MAX_QTY = 5;
const OPEN_PER_PHONE = 3;
const OPEN_PER_IP = 5;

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

async function createRental(body, ipHash) {
  const from = parseDate(body.from);
  const to = parseDate(body.to);
  if (!from || !to) throw fail(400, 'bad_dates', 'Please choose a start and an end date.');
  if (from < istToday()) throw fail(400, 'bad_dates', 'The start date cannot be in the past.');
  if (to < from) throw fail(400, 'bad_dates', 'The end date must be on or after the start date.');
  const days = daysBetween(from, to);
  if (days > MAX_DAYS) throw fail(400, 'bad_dates', `Rentals longer than ${MAX_DAYS} days need a call. Please send an enquiry.`);
  const qty = Number(body.qty ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw fail(400, 'bad_qty', `Please choose 1 to ${MAX_QTY} units.`);

  const b = body.buyer || {};
  const name = str(b.name, 300);
  const phone = normalisePhone(b.phone);
  const email = str(b.email, 300);
  if (!validName(name)) throw fail(400, 'bad_buyer', 'Please enter your name, using letters and up to 100 characters.');
  if (!phone) throw fail(400, 'bad_buyer', 'Please enter a valid 10-digit Indian mobile number.');
  if (email && !validEmail(email)) throw fail(400, 'bad_buyer', 'Please enter a full email address, such as name@gmail.com, or leave it empty.');
  if (!readConsent(body.consent).data) throw fail(400, 'consent_required', 'Please tick the box to agree to how we use your details.');

  const settings = await getSettings();
  if (settings.shop_open !== true) throw fail(503, 'shop_closed', 'Bookings are closed right now. Please call us or send an enquiry.');

  const [p] = await query(
    `SELECT id, rent_per_day, rental_deposit, rental_units, rental_enabled, is_visible FROM medico_products WHERE id = $1`,
    [str(body.productId, 100)]
  );
  if (!p || !isRentable(p)) throw fail(409, 'not_rentable', 'This item is not available to rent online. Please send an enquiry.');
  if (qty > p.rental_units) throw fail(409, 'no_availability', 'We do not have that many units to rent.');

  const [lim] = await query(
    `SELECT count(*) FILTER (WHERE buyer_phone = $1)::int AS phone_open, count(*) FILTER (WHERE notes = $2)::int AS ip_open
       FROM medico_rental_requests WHERE status = 'requested' AND created_at > now() - interval '1 day'`,
    [phone, `ip=${ipHash}`]
  );
  if (lim.phone_open >= OPEN_PER_PHONE || lim.ip_open >= OPEN_PER_IP) {
    throw fail(429, 'too_many_requests', 'You already have booking requests waiting. Please wait for our call or contact us.');
  }

  const usage = await dayUsage(p.id, from, to);
  const full = usage.find((u) => u.used + qty > p.rental_units);
  if (full) throw fail(409, 'no_availability', `Not enough units are free on ${full.day}. Please try other dates.`, { firstFullDay: full.day });

  const rentPaise = rupeesToPaise(p.rent_per_day) * days * qty;
  const depositPaise = rupeesToPaise(p.rental_deposit) * qty;
  const [row] = await query(
    `INSERT INTO medico_rental_requests (product_id, from_date, to_date, qty, buyer_name, buyer_phone, buyer_email,
       rent_paise, deposit_paise, consent_at, notes)
     VALUES ($1,$2,$3,$4,$5,$6,NULLIF($7,''),$8,$9,now(),$10) RETURNING id`,
    [p.id, from, to, qty, name, phone, email, rentPaise, depositPaise, `ip=${ipHash}`]
  );
  return { requestId: row.id, rentPaise, depositPaise, days };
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

module.exports = { createRental, confirmRental, dayUsage };
