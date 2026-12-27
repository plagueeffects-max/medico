// Shop rules in one place, used by the API, the pages and the admin.
// Money: prices in the database are GST-inclusive rupees; orders use integer paise.

const has = (v) => v !== null && v !== undefined && String(v).trim() !== '';
const num = (v) => (has(v) ? Number(v) : NaN);

/** Rupees (number or numeric string such as "1499.50") to integer paise, without float drift. */
function rupeesToPaise(rupees) {
  if (!has(rupees)) return null;
  const s = String(rupees).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const neg = s[0] === '-';
    const [whole, frac = ''] = s.replace('-', '').split('.');
    let paise = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
    if (Number(frac[2] || 0) >= 5) paise += 1; // round half up on the third decimal
    return neg ? -paise : paise;
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** Integer paise to a rupee number (for display maths only; never store it). */
const paiseToRupees = (paise) => (has(paise) ? Number(paise) / 100 : null);

/** 10000000 paise -> "Rs 1,00,000" with Indian digit grouping. Decimals only when non-zero. */
function formatPaise(paise) {
  const n = Number(paise);
  if (!Number.isFinite(n)) return '';
  const neg = n < 0;
  const abs = Math.abs(Math.round(n));
  const whole = String(Math.floor(abs / 100));
  const frac = abs % 100;
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}` : last3;
  return `${neg ? '-' : ''}Rs ${grouped}${frac ? `.${String(frac).padStart(2, '0')}` : ''}`;
}

/**
 * Buyable = can be PAID FOR online: visible, sale_enabled, price > 0, gst_rate and country_of_origin set, stock_qty > 0.
 * Takes a medico_products row (snake_case). Anything missing means the order is confirmed by phone (isOrderable).
 */
function isBuyable(p) {
  if (!p) return false;
  const price = num(p.price);
  const gst = num(p.gst_rate);
  const stock = num(p.stock_qty);
  return p.is_visible === true
    && p.sale_enabled === true
    && Number.isFinite(price) && price > 0
    && Number.isFinite(gst) && gst >= 0
    && has(p.country_of_origin)
    && Number.isInteger(stock) && stock > 0 && !isSoldOut(p);
}

/** Sold out: counted down to 0 in Inventory, or marked "Out of Stock" by staff. The one rule for the shop, the cart and the admin. */
const isSoldOut = (p) => p.stock === 'Out of Stock' || (has(p.stock_qty) && num(p.stock_qty) <= 0);
const SOLD_OUT_SQL = `(COALESCE(stock, '') = 'Out of Stock' OR COALESCE(stock_qty, 1) <= 0)`;

/** Can go in the cart: visible and not sold out. Without a price, staff give one when they confirm the order. */
const isOrderable = (p) => Boolean(p) && p.is_visible === true && !isSoldOut(p);

/** Rentable = visible, rental_enabled, rent_per_day > 0 and at least one rental unit. The deposit may still be open. */
function isRentable(p) {
  if (!p) return false;
  const rent = num(p.rent_per_day);
  const units = num(p.rental_units);
  return p.is_visible === true
    && p.rental_enabled === true
    && Number.isFinite(rent) && rent > 0
    && Number.isInteger(units) && units > 0;
}

/** On the Rental page: the owner has given it a rent and at least one unit. Without isRentable, customers ask instead of booking. */
const isOfferedForRent = (p) => Boolean(p) && p.is_visible === true && num(p.rent_per_day) > 0 && num(p.rental_units) > 0;

module.exports = { isSoldOut, SOLD_OUT_SQL, isBuyable, isOrderable, isRentable, isOfferedForRent, rupeesToPaise, paiseToRupees, formatPaise };
