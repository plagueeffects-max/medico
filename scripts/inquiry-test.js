/**
 * Enquiry tests: unfinished forms (status 'partial') and how they turn into real enquiries.
 * In-memory PGlite. No network, no .env, no Neon.
 *   node scripts/inquiry-test.js
 */
const assert = require('assert');
const { Readable } = require('stream');

process.env.MEDICO_LOCAL_DB = '1';
process.env.MEDICO_LOCAL_DB_DIR = 'memory';
process.env.ADMIN_EMAIL = 'staff@example.test';
process.env.ADMIN_PASSWORD = 'fake-password';
process.env.ADMIN_SESSION_SECRET = 'fake-session-secret';

const db = require('../api/_lib/db');
const { setup } = require('./db-setup');
const auth = require('../api/_lib/auth');
const publicApi = require('../api/public');
const adminApi = require('../api/admin');

async function call(handler, method, url, body, ip = '10.0.0.1', headers = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, { method, url, socket: {}, headers: { 'user-agent': 'Mozilla/5.0 (test)', 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost', 'x-forwarded-for': ip, ...headers } });
  let out = '';
  const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; }, writeHead(s) { this.statusCode = s; return this; }, end(x) { out = x ? String(x) : ''; }, status(s) { this.statusCode = s; return this; } };
  await handler(req, res);
  return { status: res.statusCode, json: JSON.parse(out || '{}') };
}
const post = (body, ip) => call(publicApi, 'POST', '/api/inquiry', body, ip);
const admin = (method, path, body) => call(adminApi, method, `/api/admin/${path}`, body, '10.0.0.9', { cookie: `medico_admin=${auth.createToken(process.env.ADMIN_EMAIL)}` });
const rows = () => db.query('SELECT * FROM medico_inquiries ORDER BY created_at');
const id = (c) => c.repeat(32);
const P = { partial: true, draft: id('a'), phone: '+91 94190 00001', page: '/shop' };

(async () => {
  await setup();

  assert.strictEqual((await post(P)).status, 200);
  assert.strictEqual((await post({ ...P, name: 'Test Buyer', email: 'half@' })).status, 200);
  assert.strictEqual((await post({ ...P, interest: 'Surgical', name: '' })).status, 200);
  let [r] = await rows();
  assert.deepStrictEqual([(await rows()).length, r.status, r.phone, r.name, r.email, r.interest], [1, 'partial', '+919419000001', 'Test Buyer', null, 'Surgical']);

  for (const phone of ['9419', '941900000', '94190000011', '9999999999', '9898989898', '9876543210', '6789012345', '9100000001', '5419000001', '01942471234', '', undefined, 'abc']) assert.strictEqual((await post({ ...P, draft: id('b'), phone, email: 'a@b.in' })).status, 400, phone);
  for (const bad of [ { ...P, draft: "x' OR 1=1" }, { ...P, draft: undefined }]) assert.strictEqual((await post(bad)).status, 400);
  assert.strictEqual((await post({ ...P, draft: id('b'), website: 'bot' })).status, 200);
  assert.strictEqual((await rows()).length, 1);

  // Apart from real enquiries in the admin
  assert.strictEqual((await admin('GET', 'inquiries?status=partial')).json.data.length, 1);
  assert.strictEqual((await admin('GET', 'inquiries')).json.data.length, 0);
  assert.strictEqual((await admin('GET', 'overview')).json.data.inquiries_new, 0);
  assert.strictEqual((await admin('GET', 'overview')).json.data.inquiries.length, 0);
  await admin('PATCH', 'inquiries', { id: id('a'), status: 'partial', notes: 'called' });
  [r] = await rows();
  assert.deepStrictEqual([r.status, r.notes], ['partial', 'called']);

  // Staff handled it, then the visitor finishes: it must come back as new, in the same row
  await admin('PATCH', 'inquiries', { id: id('a'), status: 'handled' });
  await post({ ...P, message: 'late' });
  assert.strictEqual((await rows())[0].message, null);
  const full = { draft: id('a'), name: 'Test Buyer', phone: '9419000001', email: 'a@b.in', message: 'Two monitors', page: '/shop' };
  assert.strictEqual((await post(full)).status, 200);
  [r] = await rows();
  assert.deepStrictEqual([(await rows()).length, r.status, r.message, r.handled_at, r.notes], [1, 'new', 'Two monitors', null, 'called']);
  await post({ ...P, message: 'late' });
  await post({ ...P, done: true });
  assert.deepStrictEqual([(await rows()).length, (await rows())[0].message], [1, 'Two monitors']);

  assert.strictEqual((await post({ name: 'Fake', phone: '9999999999' })).status, 400);
  assert.strictEqual((await post({ name: 'Ward Desk', phone: '0194 247 1234' }, '10.0.0.3')).status, 200); // hospitals send enquiries from landlines
  await db.query(`DELETE FROM medico_inquiries WHERE name = 'Ward Desk'`);

  // Without a draft id a full enquiry still works (older cached pages)
  assert.strictEqual((await post({ name: 'Old Page', phone: '9419000002' })).status, 200);
  assert.strictEqual((await rows()).length, 2);

  // An order placed removes the unfinished row
  await post({ ...P, draft: id('c') });
  await post({ partial: true, draft: id('c'), done: true });
  assert.strictEqual((await rows()).length, 2);

  // Unfinished rows have their own limit and never use up the limit of real enquiries
  const hex = (n) => n.toString(16).padStart(32, '0');
  const seen = [];
  for (let i = 1; i <= 11; i += 1) seen.push((await post({ ...P, draft: hex(i) }, '10.0.0.2')).status);
  assert.deepStrictEqual(seen, [...Array(10).fill(200), 429]);
  assert.strictEqual((await post({ name: 'Real One', phone: '9419000003' }, '10.0.0.2')).status, 200);

  // Offers: only a clear yes counts, from a sent form or an order, one line per number, and stop means stop everywhere
  await db.query('DELETE FROM medico_inquiries');
  const list = async () => (await admin('GET', 'agreed')).json.data.map((x) => `${x.phone} ${x.source}`);
  const send1 = (n, extra) => post({ name: 'Offer Test', phone: `941900110${n}`, draft: id(String(n)), ...extra }, `10.1.0.${n}`);
  await send1(1, {}); await send1(2, { offers: 'yes' }); await send1(3, { offers: true });
  await post({ ...P, draft: id('4'), phone: '9419001104', offers: 'yes' }, '10.1.0.4');
  assert.deepStrictEqual(await list(), ['+919419001102 Enquiry form']);
  assert.strictEqual((await post({ only: true, offers: 'yes', draft: id('4') })).status, 400); // unfinished
  assert.strictEqual((await post({ only: true, offers: 'yes', draft: 'nope' })).status, 400);
  assert.strictEqual((await post({ only: true, offers: 'yes', draft: id('1') })).status, 200);
  assert.strictEqual((await list()).length, 2);
  await send1(2, {}); // sending again with the box empty is not a "stop"
  assert.strictEqual((await list()).length, 2);
  for (const [t, ph, yes] of [['a', '+919419001102', true], ['b', '+919419001105', true], ['c', '+919419001106', false]]) await db.query(`INSERT INTO medico_orders (token_hash, buyer_name, buyer_phone, address_line1, city, state, pincode, subtotal_paise, total_paise, marketing_consent) VALUES ($1,'Buyer',$2,'a','c','s','190008',1,1,$3)`, [t, ph, yes]);
  assert.strictEqual((await list()).length, 3);
  assert.strictEqual((await admin('DELETE', 'agreed?phone=%2B919419001102')).status, 200);
  assert.deepStrictEqual((await list()).sort(), ['+919419001101 Enquiry form', '+919419001105 Checkout']);
  const [log] = await db.query(`SELECT actor, action, target_id FROM medico_admin_audit ORDER BY id DESC LIMIT 1`);
  assert.deepStrictEqual([log.actor, log.action, log.target_id], ['staff@example.test', 'offers_stop', '…1102']);
  assert.strictEqual((await admin('DELETE', 'agreed?phone=x')).status, 400);
  assert.strictEqual((await call(adminApi, 'GET', '/api/admin/agreed')).status, 401);

  await db.close();
  console.log('enquiry tests ok');
})().catch((err) => { console.error(err); process.exit(1); });
