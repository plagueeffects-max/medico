// Real products for the AI writer. Without these it has nothing true to say about equipment and
// makes up models, specifications and prices. Prices, rent and stock are never passed on:
// the shop decides when those are public.
const { query } = require('../db');
const { plainText } = require('../text');

const PRICE = /(?:₹|\bRs\.?|\bINR)\s?\d(?:[\d,.]*\d)?(?:\s?(?:lakh|crore))?/gi;
const STOP = new Set(('the and for with from your our how what when why who which are can you use using into about best guide complete ' +
  'choose choosing setting set buy buying care home hospital hospitals clinic clinics kashmir jammu srinagar india medical equipment ' +
  'machine machines device devices patient patients family safe easy one two during winter new').split(' '));
// Words people type that our product names do not contain
const ALIASES = { aed: 'defibrillator emergency', aeds: 'defibrillator emergency', icu: 'monitor critical', apnea: 'cpap bipap sleep', apnoea: 'cpap bipap sleep', ot: 'anaesthesia surgical', oximeter: 'oxygen', ventilator: 'bipap critical', ventilators: 'bipap critical' };

const wordsOf = (s) => (String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => w.length > 1).map((w) => (w.length > 4 ? w.replace(/s$/, '') : w));

/** The products closest to the keywords. Rare words count for more, so "defibrillator" beats "system". */
function pickProducts(products, text, limit = 6) {
  const typed = wordsOf(text).flatMap((w) => [w, ...wordsOf(ALIASES[w])]);
  const wanted = [...new Set(typed)].filter((w) => w.length > 2 && !STOP.has(w));
  if (!wanted.length) return [];
  const index = products.map((p) => ({ p, name: new Set(wordsOf(`${p.title} ${p.brand} ${p.subcategory} ${p.category}`)), body: new Set(wordsOf(p.description)) }));
  const weight = Object.fromEntries(wanted.map((w) => [w, Math.log(1 + products.length / (1 + index.filter((x) => x.name.has(w)).length))]));
  return index
    .map((x) => ({ p: x.p, hit: wanted.some((w) => x.name.has(w)), score: wanted.reduce((n, w) => n + (x.name.has(w) ? 3 * weight[w] : x.body.has(w) ? weight[w] / 2 : 0), 0) }))
    .filter((x) => x.hit)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.p);
}

function describe(p) {
  const specs = (Array.isArray(p.specifications) ? p.specifications : []).map((s) => `${s.label}: ${s.value}`).join('; ');
  const text = [p.description, (Array.isArray(p.features) ? p.features : []).join('; '), specs, plainText(p.long_description || '')].filter(Boolean).join(' ');
  return text.replace(PRICE, '').replace(/\s+/g, ' ').trim().slice(0, 800);
}

/** Products for this topic, plus every name in the catalogue so made-up models can be spotted. */
async function catalogueFacts(text) {
  const all = await query('SELECT id, title, category, subcategory, brand, model_number, description, long_description, features, specifications FROM medico_products WHERE is_visible ORDER BY sort_order, id');
  return {
    products: pickProducts(all, text).map((p) => ({ title: p.title, brand: p.brand || '', category: p.category || '', url: `/product/${encodeURIComponent(p.id)}`, facts: describe(p) })),
    names: all.map((p) => `${p.brand || ''} ${p.title} ${p.model_number || ''}`),
    urls: all.map((p) => `/product/${encodeURIComponent(p.id)}`),
  };
}

module.exports = { catalogueFacts, pickProducts, describe, PRICE };
