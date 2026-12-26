// Input checks for the shop API. Pure functions; each returns { error } or { data }.
const { str } = require('./text');

const STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
  'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
];

const MAX_QTY_PER_ITEM = 10;
const MAX_LINES = 20;

/** Indian mobile to "+91XXXXXXXXXX", or null. */
function normalisePhone(v) {
  let d = String(v || '').replace(/[^\d]/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? `+91${d}` : null;
}

const validPincode = (v) => /^[1-9]\d{5}$/.test(String(v || '').trim());
const validGstin = (v) => /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(String(v || '').trim().toUpperCase());
const validEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);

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

function validateBuyer(b, address, buyerGstin) {
  b = b || {}; address = address || {};
  const name = str(b.name, 120);
  const phone = normalisePhone(b.phone);
  const email = str(b.email, 200);
  const state = STATES.find((s) => s.toLowerCase() === String(address.state || '').trim().toLowerCase());
  const line1 = str(address.line1, 200);
  const city = str(address.city, 100);
  const gstin = str(buyerGstin, 15).toUpperCase();
  if (name.length < 2) return { error: 'Please enter your name.' };
  if (!phone) return { error: 'Please enter a valid 10-digit Indian mobile number.' };
  if (email && !validEmail(email)) return { error: 'Please enter a valid email address, or leave it empty.' };
  if (line1.length < 5) return { error: 'Please enter your delivery address.' };
  if (city.length < 2) return { error: 'Please enter your city.' };
  if (!state) return { error: 'Please choose a state or union territory.' };
  if (!validPincode(address.pincode)) return { error: 'Please enter a valid 6-digit PIN code.' };
  if (gstin && !validGstin(gstin)) return { error: 'The GSTIN is not in a valid format. Leave it empty if you do not need a GST invoice.' };
  return {
    data: {
      name, phone, email, line1, line2: str(address.line2, 200), city, state,
      pincode: String(address.pincode).trim(), gstin,
    },
  };
}

/** consent: true, or { data: true, marketing?: bool }. The data-use box must be ticked. */
function readConsent(c) {
  const data = c === true || (c && c.data === true);
  return { data, marketing: Boolean(c && c.marketing === true) };
}

module.exports = { STATES, MAX_QTY_PER_ITEM, MAX_LINES, normalisePhone, validPincode, validGstin, cleanItems, validateBuyer, readConsent };
