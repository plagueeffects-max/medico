// First door of the public functions: turns away copy tools and slows down floods.
// shortcut: counts are kept in this server's memory, so each running copy counts for itself. Orders, enquiries and sign-in
// also have limits in the database. If a real flood comes, switch on Bot Protection in the Vercel Firewall.
const { ipHash, send } = require('./http');

// Tools that copy sites. Search engines, AI search and link previews (WhatsApp, Facebook) are not on this list on purpose.
const COPIERS = /python-requests|python-urllib|aiohttp|httpx|scrapy|httrack|webcopier|website ?ripper|teleport|wget|curl\/|libwww|go-http-client|okhttp|node-fetch|axios|undici|^node$|java\/|headlesschrome|phantomjs|puppeteer|playwright|selenium|colly|nutch|masscan|nikto|sqlmap|nuclei|zgrab|dataforseo|mj12bot|blexbot|megaindex|petalbot|bytespider/i;

const MINUTE = 60 * 1000;
const seen = new Map();
function tooMany(key, max, now = Date.now()) {
  if (seen.size > 5000) for (const [k, v] of seen) if (v.until < now) seen.delete(k);
  if (seen.size > 20000) seen.clear();
  const hit = seen.get(key);
  if (!hit || hit.until < now) { seen.set(key, { n: 1, until: now + MINUTE }); return false; }
  hit.n += 1;
  return hit.n > max;
}

/** True when the request was already answered with a refusal. `name` groups the count, `max` is per visitor per minute. */
function refuse(req, res, name, max) {
  const agent = String(req.headers['user-agent'] || '');
  const no = (status, message) => { send(res, status, { success: false, message, code: status === 429 ? 'too_many_requests' : 'refused' }, { 'Cache-Control': 'no-store', ...(status === 429 ? { 'Retry-After': '60' } : {}) }); return true; };
  if (!agent || COPIERS.test(agent)) return no(403, 'This tool is not allowed here. Please open the website in a browser, or call us.');
  if (tooMany(`${name}:${ipHash(req)}`, max)) return no(429, 'Too many requests. Please wait a minute and try again.');
  return false;
}

module.exports = { refuse, tooMany, COPIERS };

if (require.main === module) {
  const assert = require('assert');
  for (const ok of ['Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile Safari/604.1', 'WhatsApp/2.24.6', 'facebookexternalhit/1.1', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Mozilla/5.0; compatible; GPTBot/1.2', 'Mozilla/5.0 (compatible; PerplexityBot/1.0)', 'Mozilla/5.0 (Windows NT 10.0) Chrome/140 Safari/537.36']) assert(!COPIERS.test(ok), ok);
  for (const bad of ['python-requests/2.31', 'Scrapy/2.11', 'curl/8.4', 'node', 'HTTrack 3.0', 'Mozilla/5.0 HeadlessChrome/120']) assert(COPIERS.test(bad), bad);
  assert(![1, 2, 3].some(() => tooMany('a', 3, 0)) && tooMany('a', 3, 1) && !tooMany('b', 3, 1) && !tooMany('a', 3, 2 * MINUTE));
  console.log('guard ok');
}
