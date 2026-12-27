// Public API router (one Vercel function). Routes, via vercel.json:
//   GET  /api/posts[?id=]        GET /api/products[?id=]      POST /api/inquiry
//   GET  /api/google-reviews     GET /media/<id>.<ext>
//   GET  /og/post/<slug>.jpg     GET /og/product/<id>.jpg   (link-preview cards)
//   GET  /sitemap.xml  /llms.txt  /robots.txt  /indexnow-key.txt
const { query, withTimeout } = require('./_lib/db');
const { getQuery, pathOf, readBody, send, ipHash } = require('./_lib/http');
const { record } = require('./_lib/visits');
const { postOut, productOut, getPublishedPostRows, getPostRow, getProductRows, getProductRow } = require('./_lib/content');
const { sitemapXml, robotsTxt, llmsTxt } = require('./_lib/seo');
const { str } = require('./_lib/text');
const { validName, validEmail, normalisePhone, isFakePhone } = require('./_lib/shop-validate');
const { refuse } = require('./_lib/guard');
const googleReviews = require('./_lib/google-reviews');

const SHORT_CACHE = { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=600' };

async function posts(req, res, q) {
  if (q.id) {
    const row = await getPostRow(q.id);
    return row ? send(res, 200, { success: true, post: postOut(row) }, SHORT_CACHE) : send(res, 404, { success: false, message: 'Article not found.' });
  }
  const rows = await getPublishedPostRows();
  return send(res, 200, { success: true, posts: rows.map(postOut) }, SHORT_CACHE);
}

async function products(req, res, q) {
  if (q.id) {
    const row = await getProductRow(q.id);
    return row ? send(res, 200, { success: true, product: productOut(row) }, SHORT_CACHE) : send(res, 404, { success: false, message: 'Product not found.' });
  }
  const rows = await getProductRows();
  return send(res, 200, { success: true, products: rows.map(productOut) }, SHORT_CACHE);
}

/** Pure validation, exported for the self-check below. Returns { error } or { data }. */
function validateInquiry(b) {
  const name = str(b.name, 200);
  const phone = str(b.phone, 40);
  const email = str(b.email, 300);
  const message = typeof b.message === 'string' ? b.message.trim() : '';
  if (!validName(name)) return { error: 'Please enter your name, using letters and up to 100 characters.' };
  // Mobile or landline: 10 digits after an optional +91 or 0
  const digits = phone.replace(/[^\d]/g, '').replace(/^(?:91|0)(?=\d{10}$)/, '');
  if (!/^[+\d\s().-]+$/.test(phone) || !/^[1-9]\d{9}$/.test(digits) || isFakePhone(digits)) return { error: 'Please enter a 10-digit Indian phone number.' };
  if (email && !validEmail(email)) return { error: 'Please enter a full email address, such as name@gmail.com, or leave it empty.' };
  if (message.length > 2000) return { error: 'Please keep the message under 2000 characters.' };
  return { data: { name, phone: `+91${digits}`, email, organisation: str(b.organisation, 200), interest: str(b.interest, 200), message, page: str(b.page, 300) } };
}

/**
 * A form someone started and left: kept with status 'partial', apart from real enquiries.
 * The browser makes the id (128 random bits), so only that browser can add to its own row, and only while it is still partial.
 */
const draftId = (b) => (/^[a-f0-9]{32}$/.test(b.draft) ? b.draft : null);
async function partial(req, res, b) {
  const id = draftId(b);
  if (!id) return send(res, 400, { success: false, message: 'Not saved.' });
  if (b.done) { await query(`DELETE FROM medico_inquiries WHERE id = $1 AND status = 'partial'`, [id]); return send(res, 200, { success: true }); }
  // Stricter than a sent enquiry: nothing is stored without a complete, believable mobile number
  const phone = normalisePhone(b.phone);
  if (!phone) return send(res, 400, { success: false, message: 'Not saved.' });
  const email = str(b.email, 200);
  const name = str(b.name, 80);
  const d = { name: validName(name) ? name : '', phone, email: validEmail(email) ? email : '' };
  const ip = ipHash(req);
  const [{ n }] = await query(`SELECT count(*)::int AS n FROM medico_inquiries WHERE ip_hash = $1 AND status = 'partial' AND id <> $2 AND created_at > now() - interval '10 minutes'`, [ip, id]);
  if (n >= 10) return send(res, 429, { success: false, message: 'Not saved.' });
  // A field that was filled and is now empty keeps its last value
  await query(
    `INSERT INTO medico_inquiries AS i (id, name, phone, email, organisation, interest, message, page, ip_hash, user_agent, status)
     VALUES ($1,$2,$3,NULLIF($4,''),NULLIF($5,''),NULLIF($6,''),NULLIF($7,''),NULLIF($8,''),$9,$10,'partial')
     ON CONFLICT (id) DO UPDATE SET name = COALESCE(NULLIF(EXCLUDED.name,''), i.name), phone = EXCLUDED.phone,
       email = COALESCE(EXCLUDED.email, i.email), organisation = COALESCE(EXCLUDED.organisation, i.organisation), interest = COALESCE(EXCLUDED.interest, i.interest),
       message = COALESCE(EXCLUDED.message, i.message), page = COALESCE(EXCLUDED.page, i.page)
     WHERE i.status = 'partial'`,
    [id, d.name, d.phone, d.email, str(b.organisation, 200), str(b.interest, 200), str(b.message, 2000), str(b.page, 300), ip, str(req.headers['user-agent'], 300)]
  );
  return send(res, 200, { success: true });
}

async function inquiry(req, res) {
  if (req.method !== 'POST') return send(res, 405, { success: false, message: 'Method not allowed.' });
  const body = await readBody(req);
  // Honeypot: bots fill every field. Pretend it worked, store nothing.
  if (str(body.website)) return send(res, 200, { success: true });
  if (body.partial) return partial(req, res, body);
  // "Yes, send me offers" on the thank-you step: only for the enquiry this browser has just sent
  if (body.only) {
    const done = body.offers === 'yes' ? await query(`UPDATE medico_inquiries SET offers_at = COALESCE(offers_at, now()) WHERE id = $1 AND status <> 'partial' AND created_at > now() - interval '1 hour' RETURNING id`, [draftId(body)]) : [];
    return done.length ? send(res, 200, { success: true }) : send(res, 400, { success: false, message: 'Not saved.' });
  }
  const { error, data } = validateInquiry(body);
  if (error) return send(res, 400, { success: false, message: error });
  const ip = ipHash(req);
  const [{ n }] = await query(`SELECT count(*)::int AS n FROM medico_inquiries WHERE ip_hash = $1 AND status <> 'partial' AND created_at > now() - interval '10 minutes'`, [ip]);
  if (n >= 5) return send(res, 429, { success: false, message: 'Too many requests. Please call or WhatsApp us instead.' });
  await query(
    // Finishing a form turns its unfinished row into a new enquiry, whatever staff did with it meanwhile
    `INSERT INTO medico_inquiries (id, name, phone, email, organisation, interest, message, page, ip_hash, user_agent, offers_at)
     VALUES (COALESCE($10::varchar, md5(random()::text || clock_timestamp()::text)),$1,$2,NULLIF($3,''),NULLIF($4,''),NULLIF($5,''),NULLIF($6,''),NULLIF($7,''),$8,$9,CASE WHEN $11::boolean THEN now() END)
     ON CONFLICT (id) DO UPDATE SET offers_at = COALESCE(EXCLUDED.offers_at, medico_inquiries.offers_at), name = EXCLUDED.name, phone = EXCLUDED.phone, email = EXCLUDED.email, organisation = EXCLUDED.organisation, interest = EXCLUDED.interest,
       message = EXCLUDED.message, page = EXCLUDED.page, status = 'new', handled_at = NULL, created_at = now()`,
    [data.name, data.phone, data.email, data.organisation, data.interest, data.message, data.page, ip, str(req.headers['user-agent'], 300), draftId(body), body.offers === 'yes']
  );
  return send(res, 200, { success: true });
}

async function media(req, res, q) {
  const id = String(q.file || pathOf(req).split('/').pop() || '').split('.')[0];
  if (!/^[a-f0-9]{8,40}$/.test(id)) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  const rows = await withTimeout(query(`SELECT mime, encode(data, 'base64') AS b64 FROM medico_media WHERE id = $1`, [id]), 5000);
  if (!rows[0]) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  return send(res, 200, Buffer.from(rows[0].b64, 'base64'), { 'Content-Type': rows[0].mime, 'Cache-Control': 'public, max-age=31536000, immutable' });
}

/**
 * Link-preview card for one article or product: its picture at 1200x630 with the Medico
 * frame (images/og/frame-*.png, made by tools/og-cards.js) laid on top, as a JPG, because
 * WhatsApp and others render WebP previews unreliably. Any failure falls back to the
 * section's static card, so a share never ends up without a picture.
 */
const cards = new Map(); // drawing a card is slow, so the last ones are kept: a made-up ?v= cannot make us redraw
async function og(req, res, q) {
  const kind = q.kind === 'product' ? 'product' : 'post';
  const fallback = `/images/og/${kind === 'product' ? 'shop' : 'blog'}.jpg`;
  try {
    const row = kind === 'product' ? await withTimeout(getProductRow(q.id), 3000) : await withTimeout(getPostRow(q.id), 3000);
    if (!row) throw new Error('not found');
    const cardHead = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800' };
    const cardKey = `${kind}:${row.id}:${new Date(row.updated_at).getTime()}`;
    if (cards.has(cardKey)) return send(res, 200, cards.get(cardKey), cardHead);
    const pic = kind === 'product' ? productOut(row).mainImage : postOut(row).image;
    // Fetch from this deployment, so previews and local runs use their own files
    const base = `${req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http')}://${req.headers.host}`;
    const get = async (u) => { const r = await fetch(/^https?:/.test(u) ? u : base + encodeURI(u), { signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`${r.status} ${u}`); return Buffer.from(await r.arrayBuffer()); };
    const [photo, frame] = await Promise.all([get(pic), get(`/images/og/frame-${kind}.png`)]);
    const sharp = require('sharp');
    let img;
    if (kind === 'product') {
      // Product shots are cut-outs on white: show the whole device on a soft studio ground
      const { data, info } = await sharp(photo).resize(860, 400, { fit: 'inside', kernel: 'lanczos3' }).flatten({ background: '#ffffff' }).toBuffer({ resolveWithObject: true });
      img = sharp({ create: { width: 1200, height: 630, channels: 3, background: '#ffffff' } })
        .composite([{ input: data, left: Math.round((1200 - info.width) / 2), top: Math.round(110 + (400 - info.height) / 2) }]);
    } else {
      img = sharp(photo).resize(1200, 630, { fit: 'cover', position: 'attention', kernel: 'lanczos3' });
    }
    const flat = await img.flatten({ background: '#ffffff' }).png().toBuffer();
    // Light sharpening offsets resampling softness; 4:4:4 keeps the frame's text and red rule crisp
    const out = await sharp(flat).sharpen({ sigma: 0.6 }).composite([{ input: frame }]).jpeg({ quality: 90, chromaSubsampling: '4:4:4', mozjpeg: true }).toBuffer();
    if (cards.size >= 40) cards.delete(cards.keys().next().value);
    cards.set(cardKey, out);
    return send(res, 200, out, cardHead);
  } catch (err) {
    console.error('[og]', err.message);
    res.setHeader('Location', fallback);
    return send(res, 302, '', { 'Cache-Control': 'public, s-maxage=300' });
  }
}

const text = (type) => ({ 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400' });

/** What a visitor did, for the totals in Admin > Visitors. Only counts are kept. */
async function hit(req, res) {
  if (req.method !== 'POST') return send(res, 405, { success: false, message: 'Method not allowed.' });
  await record((await readBody(req)).e);
  return send(res, 204, '', { 'Cache-Control': 'no-store' });
}

const ROUTES = {
  posts, products, inquiry, media, og, hit,
  'google-reviews': (req, res) => googleReviews(req, res),
  sitemap: async (req, res) => send(res, 200, await sitemapXml(), text('application/xml')),
  llms: async (req, res) => send(res, 200, await llmsTxt(), text('text/plain')),
  robots: (req, res) => send(res, 200, robotsTxt(), text('text/plain')),
  'indexnow-key': (req, res) => (process.env.INDEXNOW_KEY ? send(res, 200, process.env.INDEXNOW_KEY, text('text/plain')) : send(res, 404, 'Not found', { 'Content-Type': 'text/plain' })),
};

/** Route name from ?r=, falling back to the path (/api/posts -> posts). */
const routeOf = (req, q) => q.r || pathOf(req).replace(/^\/api\//, '').split('/')[0];

module.exports = async (req, res) => {
  const q = getQuery(req);
  const fn = ROUTES[routeOf(req, q)];
  if (!fn) return send(res, 404, { success: false, message: 'Not found.' });
  // robots.txt and the sitemap stay open to everyone: they are written for machines. Pictures too: og() fetches them itself
  if (!['media', 'robots', 'sitemap', 'llms', 'indexnow-key'].includes(routeOf(req, q)) && refuse(req, res, routeOf(req, q) === 'hit' ? 'hit' : 'public', 120)) return undefined;
  try {
    return await fn(req, res, q);
  } catch (err) {
    console.error('[public api]', err.message);
    return send(res, err.status || 500, { success: false, message: err.status ? err.message : 'Something went wrong. Please try again.' });
  }
};
module.exports.validateInquiry = validateInquiry;

if (require.main === module) {
  const assert = require('assert');
  assert(validateInquiry({ name: 'A', phone: '9419008453' }).error);
  assert(validateInquiry({ name: 'Ali', phone: '12' }).error);
  assert(validateInquiry({ name: 'Ali', phone: '+1 415 555 0100 22' }).error);
  assert(validateInquiry({ name: 'Ali', phone: '+91 94190 08453', email: 'bad' }).error);
  assert(validateInquiry({ name: 'Ali', phone: '+91 94190 08453', message: 'x'.repeat(2001) }).error);
  assert.strictEqual(validateInquiry({ name: 'Ali', phone: '(0194) 247-1234', email: 'a@b.in' }).data.name, 'Ali');
  console.log('inquiry validation ok');
}
