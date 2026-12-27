// Input checks for the shop API. Pure functions; each returns { error } or { data }.
const { str } = require('./text');

const { inJammuKashmir } = require('./jk-pincodes');

const STATE = 'Jammu and Kashmir'; // the only place we deliver to
const LIMITS = { name: 100, email: 254, line: 200, city: 80 }; // the maxlength values in the HTML forms match these

const MAX_QTY_PER_ITEM = 10;
const MAX_LINES = 20;

/** Indian mobile to "+91XXXXXXXXXX", or null. */
/** Ten digits nobody owns: 7 or more of one digit in a row, only one or two different digits, or a straight run (98765 43210). */
const isFakePhone = (d) => /(\d)\1{6}/.test(d) || new Set(d).size < 3 || '01234567890123456789'.includes(d) || '98765432109876543210'.includes(d);
function normalisePhone(v) {
  let d = String(v || '').replace(/[^\d]/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) && !isFakePhone(d) ? `+91${d}` : null;
}

const validPincode = (v) => /^[1-9]\d{5}$/.test(String(v || '').trim());
const validGstin = (v) => /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(String(v || '').trim().toUpperCase());
/** something@domain.tld: one @, and a real-looking domain after it. */
const validEmail = (v) => v.length <= LIMITS.email && /^[^\s@<>"(),;:]+@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(v) && !/\.\.|^\.|\.@/.test(v);
/** At least two letters in any script; no links or markup. Digits are fine: buyers include "Ward 12 Clinic". */
const validName = (v) => v.length <= LIMITS.name && (v.match(/\p{L}/gu) || []).length >= 2 && !/[<>{}[\]\\|]|https?:|www\./i.test(v);

/** Items: [{ id, qty }] merged by id. */
function cleanItems(items) {
  if (!Array.isArray(items) || !items.length) return { error: 'Your cart is empty.' };
  const map = new Map();
  for (const it of items) {
    const id = str(it && it.id, 100);
    const qty = Number(it && it.qty);
    if (!id || !Number.isInteger(qty) || qty < 1) return { error: 'Each item needs an id and a whole quantity of at least 1.' };
    map.set(id, (map.get(id) || 0) + qty);
  }
  if (map.size > MAX_LINES) return { error: `A cart can hold at most ${MAX_LINES} different products.` };
  return { data: [...map].map(([id, qty]) => ({ id, qty })) };
}

/** Rental lines: [{ id, from, to, qty }]. Only the shape is checked here; dates and units are judged line by line. */
function cleanRentals(rentals) {
  if (rentals === undefined || rentals === null) return { data: [] };
  if (!Array.isArray(rentals) || rentals.length > MAX_LINES) return { error: `A cart can hold at most ${MAX_LINES} rentals.` };
  const data = rentals.map((r) => ({ id: str(r && r.id, 100), from: str(r && r.from, 10), to: str(r && r.to, 10), qty: Number(r && r.qty) }));
  return data.some((r) => !r.id) ? { error: 'Each rental needs an id.' } : { data };
}

function validateBuyer(b, address, buyerGstin) {
  b = b || {}; address = address || {};
  const name = str(b.name, 300);
  const phone = normalisePhone(b.phone);
  const email = str(b.email, 300);
  const line1 = str(address.line1, LIMITS.line);
  const city = str(address.city, LIMITS.city);
  const gstin = str(buyerGstin, 15).toUpperCase();
  if (!validName(name)) return { error: `Please enter your name, using letters and up to ${LIMITS.name} characters.` };
  if (!phone) return { error: 'Please enter a valid 10-digit Indian mobile number.' };
  if (email && !validEmail(email)) return { error: 'Please enter a full email address, such as name@gmail.com, or leave it empty.' };
  if (line1.length < 5) return { error: 'Please enter your delivery address.' };
  if (city.length < 2) return { error: 'Please enter your city.' };
  if (!validPincode(address.pincode)) return { error: 'Please enter a valid 6-digit PIN code.' };
  if (gstin && !validGstin(gstin)) return { error: 'The GSTIN is not in a valid format. Leave it empty if you do not need a GST invoice.' };
  return {
    data: {
      name, phone, email, line1, line2: str(address.line2, LIMITS.line), city, state: STATE,
      pincode: String(address.pincode).trim(), gstin,
    },
  };
}

/** consent: true, or { data: true, marketing?: bool }. The data-use box must be ticked. */
function readConsent(c) {
  const data = c === true || (c && c.data === true);
  return { data, marketing: Boolean(c && c.marketing === true) };
}

module.exports = { LIMITS, inJammuKashmir, validEmail, validName, MAX_QTY_PER_ITEM, MAX_LINES, normalisePhone, isFakePhone, validPincode, validGstin, cleanItems, cleanRentals, validateBuyer, readConsent };
