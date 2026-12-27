// The numbers panel on each admin tab: GET /api/admin/insights?tab=products&days=30
// Answer: { tiles, trend?, funnel?, lists }. The screen draws whatever is in it, so a new number is added only here.
const { query } = require('./db');
const { SOURCES } = require('./stats');
const { STAGES, RENT_DUE } = require('./shop-admin');

const fail = (message) => Object.assign(new Error(message), { status: 400, code: 'bad_insights' });
const DAY = 86400000;
const SOLD = `('confirmed','paid','packed','shipped','delivered')`;
const ist = (col) => `(${col} AT TIME ZONE 'Asia/Kolkata')::date`;
const inRange = (col) => `${ist(col)} BETWEEN $1::date AND $2::date`;
const sum = (rows, f) => rows.reduce((n, r) => n + Number(f(r) || 0), 0);
const share = (part, all) => (all ? Math.round((part / all) * 1000) / 10 : null);
const num = (n) => Number(n).toLocaleString('en-IN');
const rupees = (paise) => Math.round(Number(paise || 0) / 100);

/** The biggest first, without the zeros. */
const top = (rows, value, { note, href, label = (r) => r.title } = {}) => rows
  .map((r) => ({ label: label(r), n: Number(value(r) || 0), ...(note ? { note: note(r) } : {}), ...(href ? { href: href(r) } : {}) }))
  .filter((r) => r.n > 0).sort((a, b) => b.n - a.n).slice(0, 10);
const productLink = (r) => `#product/${encodeURIComponent(r.id)}`;

/** One number per day in the range and in the same number of days before it. `src` gives (at, v). */
async function daily(src, r) {
  const rows = await query(
    `WITH s AS (SELECT ${ist('x.at')} AS d, sum(x.v)::float8 AS v FROM (${src}) x WHERE ${ist('x.at')} BETWEEN $1::date AND $2::date GROUP BY 1)
     SELECT to_char(g, 'YYYY-MM-DD') AS at, COALESCE(s.v, 0)::float8 AS n FROM generate_series($1::date, $2::date, interval '1 day') g LEFT JOIN s ON s.d = g::date ORDER BY g`, [r.before, r.to]);
  const points = rows.slice(r.days); const before = rows.slice(0, r.days);
  return { points, before: before.map((p) => p.n), total: sum(points, (p) => p.n), was: sum(before, (p) => p.n) };
}

/** Visit totals by kind and name, in the range and before it. */
async function counted(r, kinds) {
  const rows = await query(`SELECT kind, ref, (COALESCE(sum(n) FILTER (WHERE day >= $1::date), 0))::int AS n, (COALESCE(sum(n) FILTER (WHERE day < $1::date), 0))::int AS was
      FROM medico_visits WHERE day BETWEEN $2::date AND $3::date AND kind = ANY($4) GROUP BY kind, ref`, [r.from, r.before, r.to, kinds]);
  const of = (kind, ref, key = 'n') => sum(rows.filter((x) => x.kind === kind && (ref === undefined || x.ref === ref)), (x) => x[key]);
  return { rows, of, list: (kind) => rows.filter((x) => x.kind === kind) };
}

/** Per product: seen, added and ordered, to buy and to rent, plus what was really sold. */
const productRows = (r) => query(
  `WITH v AS (SELECT ref, ${[['product', 'seen'], ['cart', 'added'], ['bought', 'bought'], ['rent', 'rent_seen'], ['rentcart', 'rent_added'], ['rentbought', 'rent_bought']].map(([k, n]) => `COALESCE(sum(n) FILTER (WHERE kind = '${k}'), 0)::int AS ${n}`).join(', ')}
              FROM medico_visits WHERE day BETWEEN $1::date AND $2::date GROUP BY ref),
        s AS (SELECT i.product_id, sum(i.qty)::int AS qty, COALESCE(sum(i.unit_price_paise * i.qty::bigint - i.discount_paise), 0)::float8 AS paise
              FROM medico_order_items i JOIN medico_orders o ON o.id = i.order_id WHERE o.status IN ${SOLD} AND ${inRange('o.created_at')} GROUP BY 1)
   SELECT p.id, p.title, p.is_visible, COALESCE(v.seen, 0) AS seen, COALESCE(v.added, 0) AS added, COALESCE(v.bought, 0) AS bought, COALESCE(v.rent_seen, 0) AS rent_seen,
          COALESCE(v.rent_added, 0) AS rent_added, COALESCE(v.rent_bought, 0) AS rent_bought, COALESCE(s.qty, 0) AS qty, COALESCE(s.paise, 0)::float8 AS paise
     FROM medico_products p LEFT JOIN v ON v.ref = p.id LEFT JOIN s ON s.product_id = p.id ORDER BY p.title`, [r.from, r.to]);

const FROM_WORDS = { direct: 'Typed the address or a saved link', google: 'Google', 'google-ads': 'Google ads', bing: 'Bing', 'other-search': 'Other search', instagram: 'Instagram', facebook: 'Facebook', whatsapp: 'WhatsApp', youtube: 'YouTube', linkedin: 'LinkedIn', x: 'X', ai: 'AI assistants', other: 'Other websites' };
const PAGE_WORDS = { home: 'Home', shop: 'Products', rental: 'Rental', about: 'About', blog: 'Blog', product: 'A product page', cart: 'Cart', checkout: 'Checkout', order: 'Order page', terms: 'Terms', privacy: 'Privacy' };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const hour = (n) => `${n % 12 || 12} ${n < 12 ? 'am' : 'pm'}`;
const funnelOf = (c) => [['Visited', c.of('visit')], ['Looked at a product', c.of('step', 'product')], ['Added to cart', c.of('step', 'cart')], ['Opened checkout', c.of('step', 'checkout')], ['Ordered', c.of('step', 'order')]].map(([label, n]) => ({ label, n }));

const TABS = {
  async visitors(r) {
    const [c, trend, products] = await Promise.all([
      counted(r, ['visit', 'ordersrc', 'device', 'page', 'step', 'tap', 'form', 'nofind', 'hour']),
      daily(`SELECT day::timestamp AT TIME ZONE 'Asia/Kolkata' AS at, n AS v FROM medico_visits WHERE kind = 'visit'`, r), productRows(r)]);
    const visits = c.of('visit'); const was = c.of('visit', undefined, 'was');
    const named = (kind, words) => top(c.list(kind), (x) => x.n, { label: (x) => (words ? words[x.ref] || cap(x.ref) : x.ref), note: (x) => `${share(x.n, visits) ?? 0}% of visits` });
    const plain = (kind, words) => named(kind, words).map(({ note, ...x }) => x);
    return {
      tiles: [
        { label: 'Visits', value: visits, was },
        { label: 'Visits that ordered', value: share(c.of('step', 'order'), visits), was: share(c.of('step', 'order', 'was'), was), kind: 'pct', note: `${num(c.of('step', 'order'))} of ${num(visits)}` },
        { label: 'Visits that sent an enquiry', value: share(c.of('form', 'sent'), visits), kind: 'pct', note: `${num(c.of('form', 'open'))} opened the form, ${num(c.of('form', 'sent'))} sent it` },
        { label: 'Left after one page', value: visits ? Math.max(0, Math.round((100 - share(c.of('step', 'second'), visits)) * 10) / 10) : null, kind: 'pct', note: 'lower is better' },
        { label: 'Tapped call or WhatsApp', value: c.of('tap'), was: c.of('tap', undefined, 'was'), note: `${num(c.of('tap', 'call'))} call, ${num(c.of('tap', 'whatsapp'))} WhatsApp` },
      ],
      trend: { title: 'Visits each day', one: 'visit', many: 'visits', ...trend },
      funnel: funnelOf(c),
      lists: [
        { label: 'Where they came from', rows: named('visit', FROM_WORDS) },
        { label: 'Where orders came from', rows: plain('ordersrc', FROM_WORDS) },
        { label: 'Most opened pages', rows: named('page', PAGE_WORDS) },
        { label: 'Most viewed products', rows: top(products, (p) => p.seen, { href: productLink }) },
        { label: 'Left in the cart', rows: top(products, (p) => p.added - p.bought + (p.rent_added - p.rent_bought), { href: productLink }), empty: 'Nothing was added to a cart and left.' },
        { label: 'Searched, nothing found', rows: plain('nofind'), empty: 'Every search found something.' },
        { label: 'Busy hours', rows: c.list('hour').map((x) => ({ label: `${hour(+x.ref)} to ${hour((+x.ref + 1) % 24)}`, n: x.n })).filter((x) => x.n).sort((a, b) => b.n - a.n).slice(0, 10) },
        { label: 'Phone or computer', rows: named('device', {}) },
      ],
    };
  },

  async products(r) {
    const rows = await productRows(r);
    const seen = sum(rows, (p) => p.seen); const added = sum(rows, (p) => p.added); const shown = rows.filter((p) => p.is_visible);
    return {
      tiles: [
        { label: 'Product pages opened', value: seen },
        { label: 'Added to cart', value: added, note: seen ? `${share(added, seen)}% of the times one was opened` : '' },
        { label: 'Units sold', value: sum(rows, (p) => p.qty), note: `from ${rows.filter((p) => p.qty).length} of your ${rows.length} products` },
        { label: 'Sold for', value: rupees(sum(rows, (p) => p.paise)), kind: 'money' },
        { label: 'Never opened', value: shown.filter((p) => !p.seen).length, note: `of ${shown.length} shown` },
      ],
      lists: [
        { label: 'Best sellers, by units', rows: top(rows, (p) => p.qty, { href: productLink }) },
        { label: 'Best sellers, by money', kind: 'money', rows: top(rows, (p) => rupees(p.paise), { href: productLink }) },
        { label: 'Most viewed', rows: top(rows, (p) => p.seen, { href: productLink, note: (p) => `${p.added} added to cart` }) },
        { label: 'Most added to cart', rows: top(rows, (p) => p.added, { href: productLink, note: (p) => `${p.bought} ordered` }) },
        { label: 'Left in the cart', rows: top(rows, (p) => p.added - p.bought, { href: productLink }), empty: 'Nothing was added to a cart and left.' },
        { label: 'Viewed but never added', rows: top(rows.filter((p) => !p.added), (p) => p.seen, { href: productLink }), empty: 'Every product people looked at was also added to a cart.' },
      ],
    };
  },

  async rentals(r) {
    const paidRent = (value, where) => `SELECT COALESCE(sum(${value}), 0)::float8 FROM medico_rental_requests r JOIN medico_orders o ON o.id = r.order_id WHERE r.status <> 'cancelled' AND ${where}`;
    const RENT = 'r.rent_paise - r.discount_paise';
    const [rows, [m], seen, trend] = await Promise.all([
      query(`SELECT p.id, p.title, COALESCE(p.rental_units, 0) AS units, count(r.id) FILTER (WHERE ${inRange('r.created_at')} AND r.status <> 'cancelled')::int AS asked,
              COALESCE(sum(GREATEST(0, LEAST(r.to_date, $2::date) - GREATEST(r.from_date, $1::date) + 1) * r.qty) FILTER (WHERE r.status IN ('confirmed','out','returned')), 0)::int AS days,
              COALESCE(sum(${RENT}) FILTER (WHERE r.status IN ('confirmed','out','returned') AND ${inRange('r.created_at')}), 0)::float8 AS paise
             FROM medico_products p JOIN medico_rental_requests r ON r.product_id = p.id GROUP BY p.id, p.title, p.rental_units`, [r.from, r.to]),
      query(`SELECT (SELECT count(*)::int FROM medico_rental_requests WHERE status = 'out') AS out_now,
              (SELECT count(*)::int FROM medico_rental_requests r WHERE ${RENT_DUE}) AS due,
              (SELECT count(*)::int FROM medico_rental_requests r WHERE r.status = 'cancelled' AND ${inRange('r.created_at')}) AS cancelled,
              (${paidRent(RENT, STAGES.unpaid)}) AS to_collect, (${paidRent(RENT, inRange('o.paid_at'))}) AS collected,
              (${paidRent('COALESCE(r.deposit_paise, 0)', `r.status IN ('confirmed','out') AND o.paid_at IS NOT NULL`)}) AS deposits`, [r.from, r.to]),
      productRows(r), daily(SOURCES.rentals, r)]);
    return {
      tiles: [
        { label: 'New rentals', value: trend.total, was: trend.was, note: m.cancelled ? `${m.cancelled} cancelled` : '' },
        { label: 'Rent collected', value: rupees(m.collected), kind: 'money' },
        { label: 'Rent to collect', value: rupees(m.to_collect), kind: 'money', href: '#orders/unpaid' },
        { label: 'Deposits you hold', value: rupees(m.deposits), kind: 'money', note: 'to give back' },
        { label: 'Out now', value: m.out_now, note: m.due ? `${m.due} due back or late` : 'none due back', href: '#rentals/due', late: m.due > 0 },
      ],
      trend: { title: 'Rental requests each day', one: 'request', many: 'requests', ...trend },
      lists: [
        { label: 'Most days rented', unit: ['day', 'days'], rows: top(rows, (p) => p.days, { href: productLink, note: (p) => (p.units ? `in use ${Math.min(100, Math.round((p.days / (p.units * r.days)) * 100))}% of the time` : '') }) },
        { label: 'Most rent earned', kind: 'money', rows: top(rows, (p) => rupees(p.paise), { href: productLink }) },
        { label: 'Most requested', rows: top(rows, (p) => p.asked, { href: productLink }) },
        { label: 'Most viewed to rent', rows: top(seen, (p) => p.rent_seen, { href: productLink, note: (p) => `${p.rent_added} added to cart` }) },
        { label: 'Left in the cart', rows: top(seen, (p) => p.rent_added - p.rent_bought, { href: productLink }), empty: 'Nothing was added to a cart and left.' },
      ],
    };
  },

  async orders(r) {
    const [sales, [m], cities, paidBy, c] = await Promise.all([
      daily(SOURCES.sales, r),
      query(`SELECT count(*) FILTER (WHERE o.paid_at IS NOT NULL AND o.status NOT IN ('cancelled','expired','refund_due','refunded') AND ${inRange('o.paid_at')})::int AS paid,
              count(*) FILTER (WHERE ${inRange('o.created_at')} AND o.status NOT IN ('pending_payment','expired'))::int AS placed,
              count(*) FILTER (WHERE ${inRange('o.created_at')} AND o.status IN ('cancelled','refund_due','refunded'))::int AS cancelled,
              (SELECT count(*)::int FROM (SELECT buyer_phone FROM medico_orders WHERE status IN ${SOLD} GROUP BY buyer_phone HAVING count(*) > 1) again) AS again,
              (SELECT count(DISTINCT buyer_phone)::int FROM medico_orders WHERE status IN ${SOLD}) AS buyers FROM medico_orders o`, [r.from, r.to]),
      query(`SELECT initcap(btrim(city)) AS title, count(*)::int AS n FROM medico_orders o WHERE status IN ${SOLD} AND ${inRange('o.created_at')} GROUP BY 1`, [r.from, r.to]),
      query(`SELECT CASE WHEN NOT to_confirm THEN 'Razorpay, online' ELSE CASE paid_via WHEN 'upi' THEN 'UPI' WHEN 'bank' THEN 'Bank transfer' ELSE initcap(COALESCE(paid_via, 'Not noted')) END END AS title, count(*)::int AS n
               FROM medico_orders o WHERE ${inRange('o.paid_at')} AND status NOT IN ('cancelled','expired') GROUP BY 1`, [r.from, r.to]),
      counted(r, ['visit', 'step', 'ordersrc'])]);
    return {
      tiles: [
        { label: 'Sales', value: Math.round(sales.total), was: Math.round(sales.was), kind: 'money' },
        { label: 'Average paid order', value: m.paid ? Math.round(sales.total / m.paid) : null, kind: 'money', note: `${m.paid} paid` },
        { label: 'Visits that ordered', value: share(c.of('step', 'order'), c.of('visit')), kind: 'pct', note: `${num(c.of('step', 'order'))} of ${num(c.of('visit'))} visits`, href: '#visitors' },
        { label: 'Cancelled or declined', value: m.cancelled, note: m.placed ? `${share(m.cancelled, m.placed)}% of orders` : '' },
        { label: 'Customers who came back', value: m.again, note: `of ${m.buyers}, all time` },
      ],
      trend: { title: 'Sales each day', money: true, ...sales },
      lists: [
        { label: 'Orders by city', rows: top(cities, (x) => x.n) },
        { label: 'How they paid', rows: top(paidBy, (x) => x.n) },
        { label: 'Where orders came from', rows: top(c.list('ordersrc'), (x) => x.n, { label: (x) => FROM_WORDS[x.ref] || x.ref }) },
      ],
    };
  },

  async stock(r) {
    const [rows, trend] = await Promise.all([
      query(`SELECT p.id, p.title, p.stock_qty, p.price::float8 AS price, COALESCE(m.sold, 0)::int AS sold FROM medico_products p
               LEFT JOIN (SELECT product_id, -sum(change) AS sold FROM medico_stock_moves WHERE order_id IS NOT NULL AND ${inRange('created_at')} GROUP BY 1) m ON m.product_id = p.id`, [r.from, r.to]),
      daily('SELECT created_at AS at, -change AS v FROM medico_stock_moves WHERE order_id IS NOT NULL', r)]);
    const have = rows.filter((p) => p.stock_qty > 0);
    const left = (p) => Math.floor(p.stock_qty / (p.sold / r.days));
    return {
      tiles: [
        { label: 'Units ordered', value: trend.total, was: trend.was, note: 'cancelled ones taken off' },
        { label: 'Units on the shelf', value: sum(have, (p) => p.stock_qty) },
        { label: 'Worth, at your prices', value: Math.round(sum(have, (p) => p.stock_qty * (p.price || 0))), kind: 'money' },
        { label: 'Out of stock', value: rows.filter((p) => p.stock_qty !== null && p.stock_qty <= 0).length, href: '#stock/alerts' },
        { label: 'Not counted yet', value: rows.filter((p) => p.stock_qty === null).length, href: '#stock/uncounted' },
      ],
      trend: { title: 'Units ordered each day', one: 'unit', many: 'units', ...trend },
      lists: [
        { label: 'Fastest moving', rows: top(rows, (p) => p.sold, { href: productLink, note: (p) => (p.stock_qty === null ? 'not counted' : `${p.stock_qty} left`) }) },
        // Shortest first, so this one is not sorted by top()
        { label: 'Runs out soonest', unit: ['day left', 'days left'], rows: have.filter((p) => p.sold > 0).map((p) => ({ label: p.title, n: left(p), note: `${p.stock_qty} left`, href: productLink(p) })).sort((a, b) => a.n - b.n).slice(0, 10), empty: 'Shows once a counted product has sold.' },
        { label: 'Money sitting still', kind: 'money', rows: top(have.filter((p) => p.sold <= 0), (p) => p.stock_qty * (p.price || 0), { href: productLink, note: (p) => `${p.stock_qty} on the shelf, none ordered` }), empty: 'Everything on the shelf has sold in this time.' },
      ],
    };
  },

  async offers(r) {
    // A mixed order counts once: its rentals carry the order's id
    const rows = await query(
      `WITH u AS (SELECT offer_id, id AS k, discount_paise AS off, total_paise::bigint AS spent FROM medico_orders o WHERE offer_id IS NOT NULL AND status NOT IN ('pending_payment','expired','cancelled','refunded','refund_due') AND ${inRange('o.created_at')}
          UNION ALL SELECT offer_id, COALESCE(order_id, id), discount_paise, rent_paise - discount_paise FROM medico_rental_requests r WHERE offer_id IS NOT NULL AND status <> 'cancelled' AND ${inRange('r.created_at')})
       SELECT f.id, f.name AS title, f.code, count(DISTINCT u.k)::int AS uses, COALESCE(sum(u.off), 0)::float8 AS off, COALESCE(sum(u.spent), 0)::float8 AS spent
         FROM medico_offers f LEFT JOIN u ON u.offer_id = f.id GROUP BY f.id`, [r.from, r.to]);
    const label = (f) => (f.code ? `${f.title} (${f.code})` : f.title);
    const off = sum(rows, (f) => f.off); const spent = sum(rows, (f) => f.spent); const uses = sum(rows, (f) => f.uses);
    return {
      tiles: [
        { label: 'Times used', value: uses },
        { label: 'Discount given', value: rupees(off), kind: 'money' },
        { label: 'Orders with an offer', value: rupees(spent), kind: 'money', note: 'what customers pay' },
        { label: 'Discount for each ₹100 of sales', value: spent ? Math.round((off / spent) * 1000) / 10 : null, kind: 'money' },
      ],
      lists: [
        { label: 'Most used', rows: top(rows, (f) => f.uses, { label }) },
        { label: 'Most money brought in', kind: 'money', rows: top(rows, (f) => rupees(f.spent), { label, note: (f) => `₹${rupees(f.off).toLocaleString('en-IN')} off` }) },
      ],
    };
  },

  async inquiries(r) {
    const [trend, [m], topics, pages, c] = await Promise.all([
      daily(SOURCES.enquiries, r),
      query(`SELECT count(*) FILTER (WHERE status = 'partial')::int AS unverified, count(*) FILTER (WHERE status IN ('handled','archived'))::int AS handled, count(*) FILTER (WHERE status <> 'partial')::int AS sent,
              (percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM handled_at - created_at)) FILTER (WHERE handled_at IS NOT NULL))::float8 AS secs,
              (SELECT count(*)::int FROM medico_inquiries WHERE status = 'new' AND created_at < now() - interval '1 day') AS waiting
               FROM medico_inquiries WHERE ${inRange('created_at')}`, [r.from, r.to]),
      query(`SELECT COALESCE(NULLIF(btrim(interest), ''), 'Not said') AS title, count(*)::int AS n FROM medico_inquiries WHERE status <> 'partial' AND ${inRange('created_at')} GROUP BY 1`, [r.from, r.to]),
      query(`SELECT COALESCE(NULLIF(regexp_replace(COALESCE(page, ''), '^https?://[^/]+|[?#].*$', '', 'g'), ''), '/') AS title, count(*)::int AS n FROM medico_inquiries WHERE status <> 'partial' AND ${inRange('created_at')} GROUP BY 1`, [r.from, r.to]),
      counted(r, ['form', 'visit'])]);
    const hours = m.secs === null ? null : m.secs / 3600;
    return {
      tiles: [
        { label: 'Enquiries', value: trend.total, was: trend.was },
        { label: 'Opened the form and sent it', value: share(c.of('form', 'sent'), c.of('form', 'open')), kind: 'pct', note: `${c.of('form', 'sent')} of ${c.of('form', 'open')}` },
        { label: 'Usual time to handle', value: hours === null ? null : hours < 1 ? `${Math.max(1, Math.round(m.secs / 60))} min` : hours < 48 ? `${Math.round(hours)} h` : `${Math.round(hours / 24)} days`, kind: 'text', note: `${m.handled} of ${m.sent} handled` },
        { label: 'Waiting over a day', value: m.waiting, href: '#inquiries/new', late: m.waiting > 0 },
        { label: 'Left before sending', value: m.unverified, note: 'unverified numbers', href: '#numbers' },
      ],
      trend: { title: 'Enquiries each day', one: 'enquiry', many: 'enquiries', ...trend },
      lists: [{ label: 'What they ask about', rows: top(topics, (x) => x.n) }, { label: 'Page they wrote from', rows: top(pages, (x) => x.n) }],
    };
  },

  async articles(r) {
    const rows = await query(`SELECT b.id, b.title, b.status, COALESCE(sum(v.n) FILTER (WHERE v.day >= $1::date), 0)::int AS n, COALESCE(sum(v.n) FILTER (WHERE v.day < $1::date), 0)::int AS was
        FROM medico_blog_posts b LEFT JOIN medico_visits v ON v.kind = 'post' AND v.ref = b.slug AND v.day BETWEEN $2::date AND $3::date GROUP BY b.id`, [r.from, r.before, r.to]);
    const live = rows.filter((p) => p.status === 'published'); const href = (p) => `#article/${encodeURIComponent(p.id)}`;
    return {
      tiles: [
        { label: 'Articles opened', value: sum(rows, (p) => p.n), was: sum(rows, (p) => p.was) },
        { label: 'Live', value: live.length },
        { label: 'Drafts', value: rows.length - live.length, href: '#articles/draft' },
        { label: 'Not opened by anyone', value: live.filter((p) => !p.n).length, note: `of ${live.length} live` },
      ],
      lists: [{ label: 'Most read', rows: top(rows, (p) => p.n, { href }) }],
    };
  },
};

async function insights({ tab, days }) {
  if (!Object.hasOwn(TABS, String(tab))) throw fail('Unknown tab.');
  const n = Number(days || 30);
  if (![7, 30, 90].includes(n)) throw fail('Choose 7, 30 or 90 days.');
  const to = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const back = (k) => new Date(Date.parse(`${to}T00:00:00Z`) - k * DAY).toISOString().slice(0, 10);
  const range = { days: n, to, from: back(n - 1), before: back(2 * n - 1) };
  return { tab, ...range, ...(await TABS[tab](range)) };
}

module.exports = { insights };
