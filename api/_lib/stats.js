// Numbers for the charts on Admin > Overview. Every day, week (Monday first) and month is in India time.
const { query } = require('./db');

const fail = (message) => Object.assign(new Error(message), { status: 400, code: 'bad_stats' });
const PAID = `paid_at IS NOT NULL AND status NOT IN ('cancelled','expired','refund_due','refunded')`;
// Each source gives a moment (at) and what it adds (v). Sales is money kept: a part refund is taken off the day of the sale,
// and an order that is refunded, or owed a refund, does not count at all.
const SOURCES = {
  sales: `SELECT o.paid_at AS at, (o.total_paise - COALESCE((SELECT sum(p.refunded_paise) FROM medico_payments p WHERE p.order_id = o.id), 0)) / 100.0 AS v FROM medico_orders o WHERE ${PAID}`,
  // An order to confirm counts from the day it was placed; an online one once it is paid
  orders: `SELECT CASE WHEN to_confirm THEN created_at ELSE paid_at END AS at, 1 AS v FROM medico_orders o
    WHERE ((to_confirm AND status NOT IN ('cancelled','refunded')) OR (NOT to_confirm AND ${PAID})) AND EXISTS (SELECT 1 FROM medico_order_items i WHERE i.order_id = o.id)`,
  rentals: `SELECT created_at AS at, 1 AS v FROM medico_rental_requests`,
  enquiries: `SELECT created_at AS at, 1 AS v FROM medico_inquiries WHERE status <> 'partial'`,
  visits: `SELECT (day + make_interval(hours => ref::int)) AT TIME ZONE 'Asia/Kolkata' AS at, n AS v FROM medico_visits WHERE kind = 'hour'`,
};
const DAY = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const today = () => iso(new Date(Date.now() + 5.5 * 3600000));

/** First day of the period that holds `date`, and first day of the next one. Plain calendar dates, no time zone. */
function periodOf(period, date) {
  const d = new Date(`${date}T00:00:00Z`);
  if (period === 'day') return [date, iso(new Date(+d + DAY))];
  if (period === 'week') { const monday = +d - ((d.getUTCDay() + 6) % 7) * DAY; return [iso(new Date(monday)), iso(new Date(monday + 7 * DAY))]; }
  return [iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))), iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)))];
}

async function stats({ metric, period, date }) {
  if (!Object.hasOwn(SOURCES, metric)) throw fail('Unknown chart.');
  if (!['day', 'week', 'month'].includes(period)) throw fail('Choose day, week or month.');
  const now = today();
  const at = date || now;
  const ms = Date.parse(`${at}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(at) || Number.isNaN(ms) || iso(new Date(ms)) !== at || at < '2000-01-01' || at > now) throw fail('Choose a date up to today.');
  const [from, to] = periodOf(period, at);
  const [before] = periodOf(period, iso(new Date(Date.parse(`${from}T00:00:00Z`) - DAY)));
  const step = period === 'day' ? '1 hour' : '1 day';
  const src = `WITH s AS (SELECT (x.at AT TIME ZONE 'Asia/Kolkata') AS at, x.v FROM (${SOURCES[metric]}) x)`;
  const series = (a, b) => query(`${src} SELECT to_char(b, 'YYYY-MM-DD"T"HH24:MI') AS at, COALESCE(sum(s.v), 0)::float8 AS n, b > (now() AT TIME ZONE 'Asia/Kolkata') AS ahead
             FROM generate_series($1::timestamp, $2::timestamp - $3::interval, $3::interval) AS b LEFT JOIN s ON s.at >= b AND s.at < b + $3::interval GROUP BY b ORDER BY b`, [a, b, step]);
  const [points, earlier, [prev]] = await Promise.all([
    series(from, to),
    series(before, from),
    // same: the period before, up to the same moment. A week that has just begun is not compared with a whole one.
    query(`${src} SELECT COALESCE(sum(v), 0)::float8 AS n, COALESCE(sum(v) FILTER (WHERE at < $1::timestamp + ((now() AT TIME ZONE 'Asia/Kolkata') - $2::timestamp)), 0)::float8 AS same
             FROM s WHERE at >= $1::timestamp AND at < $2::timestamp`, [before, from]),
  ]);
  return { metric, period, from, last: iso(new Date(Date.parse(`${to}T00:00:00Z`) - DAY)), current: now >= from && now < to, points, total: points.reduce((a, p) => a + p.n, 0), previous: prev.n, previousSame: prev.same, before: earlier.map((p) => p.n) };
}

module.exports = { stats, periodOf, SOURCES };
