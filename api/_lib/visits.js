// Counts what visitors do, as daily totals only: day, what happened, to which page or product, how many times.
// Nothing here says who it was. The browser sends each thing once per visit (see MedicoHit in assets/js/site.js).
const { query } = require('./db');

const FROM = ['direct', 'google', 'google-ads', 'bing', 'other-search', 'instagram', 'facebook', 'whatsapp', 'youtube', 'linkedin', 'x', 'ai', 'other'];
// The exact names that are allowed. Everything else a browser sends is dropped.
const FIXED = {
  visit: FROM, ordersrc: FROM,
  device: ['phone', 'tablet', 'computer'],
  page: ['home', 'shop', 'rental', 'about', 'blog', 'product', 'cart', 'checkout', 'order', 'terms', 'privacy'],
  step: ['second', 'product', 'cart', 'checkout', 'order'],
  tap: ['call', 'whatsapp'],
  form: ['open', 'sent'],
};
const PRODUCT = ['product', 'cart', 'bought', 'rent', 'rentcart', 'rentbought'];
const MAX_EVENTS = 40;
const DAILY_SEARCHES = 200;

/** A search nobody could have typed personal details into: no long numbers, no email. '' means do not keep it. */
function cleanSearch(v) {
  const t = String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return t.length >= 3 && t.length <= 40 && !/[@<>]|(\d[\s-]?){5}/.test(t) ? t : '';
}

/** The browser's list, checked and without repeats: [[kind, ref]]. */
function cleanEvents(list) {
  const out = new Map();
  for (const e of Array.isArray(list) ? list.slice(0, MAX_EVENTS) : []) {
    if (!Array.isArray(e)) continue;
    const kind = String(e[0]); let ref = String(e[1] ?? '');
    if (kind === 'nofind') ref = cleanSearch(ref);
    else if (Object.hasOwn(FIXED, kind)) { if (!FIXED[kind].includes(ref)) continue; } else if ((!PRODUCT.includes(kind) && kind !== 'post') || ref.length > 200) continue;
    if (ref) out.set(`${kind} ${ref}`, [kind, ref]);
  }
  return [...out.values()];
}

async function record(list) {
  const events = cleanEvents(list);
  if (!events.length) return 0;
  // The hour goes in with the visit, so the admin can show the busy times
  if (events.some(([k]) => k === 'visit')) events.push(['hour', String(new Date(Date.now() + 5.5 * 3600000).getUTCHours())]);
  const rows = await query(
    `INSERT INTO medico_visits (day, kind, ref, n)
     SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date, e.kind, e.ref, 1 FROM unnest($1::text[], $2::text[]) AS e(kind, ref)
      WHERE (e.kind <> ALL($3::text[]) OR EXISTS (SELECT 1 FROM medico_products p WHERE p.id = e.ref))
        AND (e.kind <> 'post' OR EXISTS (SELECT 1 FROM medico_blog_posts b WHERE b.slug = e.ref))
        AND (e.kind <> 'nofind' OR (SELECT count(*) FROM medico_visits v WHERE v.day = (now() AT TIME ZONE 'Asia/Kolkata')::date AND v.kind = 'nofind') < ${DAILY_SEARCHES})
     ON CONFLICT (day, kind, ref) DO UPDATE SET n = medico_visits.n + 1 RETURNING kind`,
    [events.map((e) => e[0]), events.map((e) => e[1]), PRODUCT]);
  return rows.length;
}

module.exports = { record, cleanEvents, cleanSearch };
