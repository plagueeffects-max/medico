// Admin sign-in: ADMIN_EMAIL + ADMIN_PASSWORD from the environment, an HMAC-signed,
// expiring, HttpOnly session cookie, constant-time comparisons and DB-backed rate limiting.
const crypto = require('crypto');
const { query } = require('./db');
const { cookies, ipHash } = require('./http');

const COOKIE = 'medico_admin';
const MAX_AGE = 12 * 60 * 60; // seconds: one working day
const MAX_FAILS = 8; // per IP per 15 minutes

/** Signing key. The password is always part of it, so changing ADMIN_PASSWORD signs every device out at once. */
function secret() {
  const { ADMIN_SESSION_SECRET: s = '', ADMIN_PASSWORD: p = '' } = process.env;
  return p ? crypto.createHash('sha256').update(`medico-session:${s}:${p}`).digest('hex') : '';
}

const same = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest()
);
const sign = (payload) => crypto.createHmac('sha256', secret()).update(payload).digest('base64url');

function createToken(email) {
  const payload = Buffer.from(JSON.stringify({ sub: email, exp: Date.now() + MAX_AGE * 1000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function verifyToken(token) {
  if (!token || !secret()) return null;
  const [payload, sig] = String(token).split('.');
  if (!payload || !sig || !same(sig, sign(payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof data.exp === 'number' && Date.now() < data.exp ? data : null;
  } catch { return null; }
}

const cookieHeader = (value, maxAge, name = COOKIE) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${process.env.VERCEL ? '; Secure' : ''}`;

const session = (req) => verifyToken(cookies(req)[COOKIE]);

function checkCredentials(email, password) {
  const e = process.env.ADMIN_EMAIL;
  const p = process.env.ADMIN_PASSWORD;
  if (!e || !p) return false;
  // Evaluate both so timing does not reveal which one was wrong
  const okEmail = same(String(email || '').trim().toLowerCase(), e.trim().toLowerCase());
  const okPass = same(String(password || ''), p);
  return okEmail && okPass;
}

/* ---- Second step: a 6-digit code by email. The challenge cookie is signed with its own prefix, so it can never pass as a session. ---- */
const CODE_COOKIE = 'medico_admin_code';
const CODE_AGE = 10 * 60; // seconds
const codeSign = (payload) => sign(`code:${payload}`);
const codeHash = (id, code) => sign(`code-value:${id}:${code}`);

function createChallenge(code) {
  const id = crypto.randomBytes(12).toString('hex');
  const payload = Buffer.from(JSON.stringify({ id, h: codeHash(id, code), exp: Date.now() + CODE_AGE * 1000 })).toString('base64url');
  return { id, token: `${payload}.${codeSign(payload)}` };
}
function readChallenge(req) {
  const [payload, sig] = String(cookies(req)[CODE_COOKIE] || '').split('.');
  if (!payload || !sig || !secret() || !same(sig, codeSign(payload))) return null;
  try {
    const c = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Date.now() < c.exp ? c : null;
  } catch { return null; }
}
const codeMatches = (challenge, code) => same(challenge.h, codeHash(challenge.id, String(code).replace(/\D/g, '')));
const newCode = () => String(crypto.randomInt(0, 1e6)).padStart(6, '0');

/** Counted for everyone together, not per IP: only someone with the password gets this far, so many addresses must not mean many tries. */
const CODE_LIMITS = { 'code-try': 6, 'code-sent': 6 };
async function codeLimit(kind) {
  const [{ n }] = await query(`SELECT count(*)::int AS n FROM medico_login_attempts WHERE ip_hash = $1 AND created_at > now() - interval '15 minutes'`, [kind]);
  return n >= CODE_LIMITS[kind];
}
const codeCount = (kind) => query('INSERT INTO medico_login_attempts (ip_hash) VALUES ($1)', [kind]);
const clearCodes = () => query(`DELETE FROM medico_login_attempts WHERE ip_hash IN ('code-try', 'code-sent')`);

async function tooManyFails(req) {
  const [{ n }] = await query(`SELECT count(*)::int AS n FROM medico_login_attempts WHERE ip_hash = $1 AND created_at > now() - interval '15 minutes'`, [ipHash(req)]);
  return n >= MAX_FAILS;
}
async function recordFail(req) {
  await query('INSERT INTO medico_login_attempts (ip_hash) VALUES ($1)', [ipHash(req)]);
  // Housekeeping: old attempts are useless
  await query(`DELETE FROM medico_login_attempts WHERE created_at < now() - interval '1 day'`);
}
const clearFails = (req) => query('DELETE FROM medico_login_attempts WHERE ip_hash = $1', [ipHash(req)]);

module.exports = { CODE_COOKIE, CODE_AGE, createChallenge, readChallenge, codeMatches, newCode, codeLimit, codeCount, clearCodes, COOKIE, MAX_AGE, secret, createToken, verifyToken, cookieHeader, session, checkCredentials, tooManyFails, recordFail, clearFails };

if (require.main === module) {
  const assert = require('assert');
  process.env.ADMIN_SESSION_SECRET = 'test-secret';
  process.env.ADMIN_PASSWORD = 'first';
  const t = createToken('a@b.c');
  assert(verifyToken(t));
  assert(!verifyToken(t.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))));
  assert(!verifyToken('x.y'));
  process.env.ADMIN_PASSWORD = 'second'; assert(!verifyToken(t)); // a new password signs everyone out
  process.env.ADMIN_PASSWORD = 'first'; assert(verifyToken(t));
  const expired = Buffer.from(JSON.stringify({ sub: 'a', exp: Date.now() - 1 })).toString('base64url');
  assert(!verifyToken(`${expired}.${sign(expired)}`));
  const c = createChallenge('123456');
  assert(!verifyToken(c.token)); // a challenge is not a session
  const asReq = (v) => ({ headers: { cookie: `${CODE_COOKIE}=${v}` } });
  assert(codeMatches(readChallenge(asReq(c.token)), '123 456') && !codeMatches(readChallenge(asReq(c.token)), '123457'));
  assert(!readChallenge(asReq(t)));
  console.log('auth ok');
}
