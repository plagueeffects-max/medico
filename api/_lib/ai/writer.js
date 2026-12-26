// Turns a blog type + details (or just keywords) into an outline, then a full draft.
// Rules come from style-guide.js (system prompt) and blog-types.js (per-type instructions).
const { askJson } = require('./groq');
const { BLOG_TYPES, TYPE_IDS, typeById } = require('./blog-types');
const { systemPrompt, DISCLAIMER, BANNED_CONNECTORS, BANNED_FILLERS, LIMITED_WORDS, VAGUE, EMPTY_HEADING } = require('./style-guide');
const { sanitizeArticle, countMarkers } = require('../sanitize');
const { plainText, slugify, escHtml } = require('../text');
const { PRICE } = require('./facts');

const CATEGORIES = ['Clinical Insights', 'Product Guides', 'Healthcare Infrastructure', 'Patient Care', 'Industry News'];
// Each model has its own per-minute limit. Planning on smaller ones leaves the chosen model free to write.
const PICK_MODEL = 'openai/gpt-oss-20b';
const PLAN_MODEL = 'qwen/qwen3.8-27b';
const LENGTHS = { short: '700 to 900', medium: '1100 to 1400', long: '1600 to 2000' };
const clip = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const today = () => new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

function detailsBlock(type, details = {}, guessed = []) {
  const lines = type.fields.map((f) => {
    const v = String(details[f.key] || '').trim();
    const tag = guessed.includes(f.key) ? ' (GUESSED by AI from keywords: an assumption about angle or audience, not a fact)' : '';
    return `- ${f.label}: ${v || '(not supplied)'}${v ? tag : ''}`;
  });
  return `Blog type: ${type.label} (${type.useFor})\nMy details:\n${lines.join('\n')}`;
}

function newsBlock(news) {
  if (!news || !news.length) return 'No news reports supplied. Do not claim any recent event happened.';
  return `News reports you may use as supplied facts (name the publication when you use one):\n${news
    .map((n, i) => `[${i + 1}] "${n.title}" (${n.source}, ${n.published || 'recent'})${n.snippet && n.snippet !== n.title ? `\n    ${n.snippet}` : ''}`)
    .join('\n')}`;
}

function productsBlock(facts) {
  if (!facts || !facts.products.length) return 'Our products: none match this topic. Do not name any equipment model.';
  return `Our products for this topic. These are the only models you may name and the only specifications you may state. Describe them in your own words, use only the ones that help the reader, and link each one once at its first mention:\n${facts.products
    .map((p) => `- ${p.title} (${p.brand || p.category}), link ${p.url}\n    ${p.facts}`)
    .join('\n')}`;
}

const recentBlock = (titles) => (titles && titles.length
  ? `Articles already on the site. Do not repeat their angle or headline:\n${titles.map((t) => `- ${t}`).join('\n')}`
  : '');

/** "Just keywords": pick the type (unless given) and fill reasonable details, marking every guess. */
async function inferDetails({ keywords, typeId, facts, settings, deadline }) {
  const types = BLOG_TYPES.map((t) => `- "${t.id}": ${t.label}. ${t.useFor}. Fields: ${t.fields.map((f) => `"${f.key}" (${f.label})`).join(', ')}`).join('\n');
  const user = `Today is ${today()}. Region: ${settings.blog_region}.
The owner typed these keywords: "${keywords}"
${typeId ? `The blog type is fixed: "${typeId}".` : 'Choose the blog type that fits these keywords best.'}

${productsBlock(facts)}

Blog types:
${types}

Fill the chosen type's fields with reasonable details for an article about these keywords. Only angle, audience, keyword and structure may be guessed. Never invent facts, numbers, prices, client names, results, quotes or first-hand expertise: leave such fields empty.

Return JSON: {"type": "<type id>", "details": {"<field key>": "<value>"}, "reason": "one sentence on why this type"}`;
  const { raw } = await askJson({ model: PICK_MODEL, system: systemPrompt(settings), user, maxTokens: 1500, deadline, accept: (r) => r && typeof r.details === 'object' });
  const type = TYPE_IDS.includes(typeId) ? typeId : TYPE_IDS.includes(raw.type) ? raw.type : 'guide';
  const fields = typeById(type).fields.map((f) => f.key);
  const details = {};
  for (const k of fields) if (raw.details[k] && !['length', 'expertise'].includes(k)) details[k] = clip(raw.details[k], 2000);
  return { type, details, guessed: Object.keys(details), reason: clip(raw.reason, 300) };
}

/** Step 1: outline (plus coverage map for the Comprehensive Guide). */
async function makeOutline({ typeId, details, guessed = [], settings, facts, recentTitles = [], news = [], deadline }) {
  const type = typeById(typeId) || typeById('guide');
  const user = `Today is ${today()}. Region: ${settings.blog_region}.
${detailsBlock(type, details, guessed)}

${productsBlock(facts)}

${newsBlock(news)}

${recentBlock(recentTitles)}

Step 1 only: propose the outline. Do not write the article. Use 4 to 7 H2 sections, ordered by what the reader must do or decide first.
${type.outline}
Target length: ${details.length || LENGTHS[settings.blog_length] || LENGTHS.medium} words.

Return JSON:
{
  "h1": "headline under 70 characters with the primary keyword, no colon",
  ${type.hasCoverageMap ? '"coverage_map": [{"topic": "", "top_pages_cover": "yes/partly/no", "gap": "", "our_angle": "from supplied expertise, or \\"No supporting expertise supplied\\""}],' : ''}
  "sections": [{"level": "h2 or h3", "heading": "", "words": 150, "keyword": "keyword placed here or empty", "draws_on": "which detail this section uses"}],
  "missing_inputs": ["required details that are missing and would improve the article"]
}`;
  const { raw, model } = await askJson({ model: PLAN_MODEL, system: systemPrompt(settings), user, maxTokens: 2500, deadline, accept: (r) => r && Array.isArray(r.sections) && r.sections.length });
  return {
    h1: clip(raw.h1, 120),
    coverageMap: Array.isArray(raw.coverage_map) ? raw.coverage_map.slice(0, 20).map((c) => ({ topic: clip(c.topic, 200), topPagesCover: clip(c.top_pages_cover, 20), gap: clip(c.gap, 300), ourAngle: clip(c.our_angle, 400) })) : [],
    sections: raw.sections.slice(0, 30).map((s) => ({ level: s.level === 'h3' ? 'h3' : 'h2', heading: clip(s.heading, 160), words: Number(s.words) || 0, keyword: clip(s.keyword, 120), drawsOn: clip(s.draws_on, 300) })),
    missingInputs: Array.isArray(raw.missing_inputs) ? raw.missing_inputs.slice(0, 15).map((m) => clip(m, 300)) : [],
    model,
  };
}

const outlineText = (o) => [
  `H1: ${o.h1}`,
  ...o.sections.map((s) => `${s.level.toUpperCase()}: ${s.heading} (${s.words || '?'} words${s.keyword ? `; keyword: ${s.keyword}` : ''}${s.drawsOn ? `; draws on: ${s.drawsOn}` : ''})`),
].join('\n');

/** Step 2: the full draft. Without an outline the writer plans silently and writes in one go. */
async function writeDraft({ typeId, details, guessed = [], outline = null, settings, facts, recentTitles = [], news = [], deadline }) {
  const type = typeById(typeId) || typeById('guide');
  const user = `Today is ${today()}. Region: ${settings.blog_region}.
${detailsBlock(type, details, guessed)}

${productsBlock(facts)}

${newsBlock(news)}

${recentBlock(recentTitles)}
${settings.blog_extra_instructions ? `\nOwner's extra instructions: ${settings.blog_extra_instructions}\n` : ''}
${outline ? `Approved outline (follow it; list any change under outline_deviations):\n${outlineText(outline)}` : 'No outline was approved. Plan the outline silently following the rules, then write.'}

Write the full article now.
${type.write}
Target length: ${details.length || LENGTHS[settings.blog_length] || LENGTHS.medium} words. Reach it with practical detail, never with filler. A shorter article that answers the question beats a padded one.

Return JSON with exactly these keys:
{
  "title": "H1 under 70 characters, primary keyword included, no colon",
  "slug": "short-url-slug",
  "excerpt": "one or two plain sentences under 160 characters on what the reader gets",
  "meta_title": "under 60 characters",
  "meta_description": "under 155 characters",
  "category": one of ${CATEGORIES.map((c) => `"${c}"`).join(', ')},
  "content": "the article body as HTML using only <p>, <h2>, <h3>, <ul>, <ol>, <li>, <blockquote>, <strong>, <em>, <a href>, <table>, <thead>, <tbody>, <tr>, <th>, <td>. No <h1>, do not repeat the title, no FAQ section (put FAQs in the faq key).",
  "faq": [{"q": "question a reader would ask", "a": "2 to 4 plain sentences"}],
  "image_query": "two or three plain words for a cover photo search, like 'oxygen concentrator' or 'hospital ward'. No place names, no brand names.",
  "type_checks": ["${type.checks.replace(/"/g, "'")} One item per finding."],
  "outline_deviations": "list of changes from the approved outline, or None"
}`;
  const { raw, model } = await askJson({
    model: settings.ai_model, system: systemPrompt(settings), user, maxTokens: 7000, timeoutMs: 45000, deadline, effort: 'medium',
    accept: (r) => r && typeof r.content === 'string' && plainText(r.content).length > 600,
  });

  const faq = Array.isArray(raw.faq) ? raw.faq.filter((f) => f && f.q && f.a).slice(0, 8).map((f) => ({ q: stripDashes(clip(f.q, 200)), a: stripDashes(clip(f.a, 800)) })) : [];
  let content = tidy(raw.content, { facts, details, news });
  if (faq.length) content += `\n<h2>Frequently asked questions</h2>\n${faq.map((f) => `<h3>${escHtml(f.q)}</h3>\n<p>${escHtml(f.a)}</p>`).join('\n')}`;
  if (news.length) content += `\n<h2>Sources</h2>\n<ul>${news.map((n) => `<li><a href="${escHtml(n.url)}">${escHtml(n.title)}</a> (${escHtml(n.source)})</li>`).join('')}</ul>`;
  content = withDisclaimer(content);

  const title = stripDashes(clip(raw.title, 120)).replace(/[.,]+$/, '') || (outline && outline.h1) || 'Untitled draft';
  return {
    title,
    slug: slugify(raw.slug || title, 80),
    excerpt: stripDashes(clip(raw.excerpt, 300)),
    metaTitle: stripDashes(clip(raw.meta_title || title, 120)),
    metaDescription: stripDashes(clip(raw.meta_description || raw.excerpt, 200)),
    category: CATEGORIES.includes(raw.category) ? raw.category : 'Product Guides',
    content,
    faq,
    imageQuery: clip(raw.image_query, 60).replace(/[^\w\s&-]/g, ''),
    checks: {
      ...analyse(content),
      ...findInvented(content, { facts, details, guessed, news, settings }),
      type: type.label,
      typeChecks: Array.isArray(raw.type_checks) ? raw.type_checks.slice(0, 30).map((c) => clip(c, 500)) : [clip(raw.type_checks, 2000)].filter(Boolean),
      outlineDeviations: outline ? clip(Array.isArray(raw.outline_deviations) ? raw.outline_deviations.join('; ') : raw.outline_deviations, 2000) || 'None' : 'No outline approved (written directly).',
      guessedInputs: guessed.map((k) => type.fields.find((f) => f.key === k)?.label || k),
      model,
      generatedAt: new Date().toISOString(),
    },
  };
}

/** What the article was allowed to draw on. AI guesses do not count: a guessed price is still made up. */
function suppliedText({ facts, details = {}, guessed = [], news = [], settings = {} }) {
  const own = Object.fromEntries(Object.entries(details).filter(([k]) => !guessed.includes(k)));
  return JSON.stringify([own, news, settings, facts ? [facts.products, facts.names] : []]);
}

/** Prices, models and numbers in the article that nobody supplied. */
function findInvented(html, ctx) {
  const supplied = suppliedText(ctx);
  const text = plainText(html);
  const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const have = squash(supplied);
  const prices = [...new Set(text.match(PRICE) || [])].filter((p) => !have.includes(squash(p.replace(PRICE_SIGN, ''))));
  // "Philips IntelliVue MX800": a known brand, then a word with a digit or an inner capital
  const models = [...new Set([...text.matchAll(MODEL)].map((m) => m[0]).filter((m) => {
    const tokens = m.split(/\s+/).slice(1).filter((t) => /\d|[a-z][A-Z]/.test(t));
    return tokens.length && tokens.some((t) => !have.includes(squash(t)));
  }))];
  return { inventedPrices: prices.slice(0, 15), unknownModels: models.slice(0, 15), untraceableNumbers: untraceableNumbers(html, supplied) };
}
const PRICE_SIGN = /₹|Rs\.?|INR/gi;
const MODEL = /\b(?:Philips|Schiller|Shalya|ResMed|BMC|Mindray|Dr[aä]ger|GE|Medtronic|Nihon Kohden|Zoll|Siemens|Fisher|Integra|Labomed|Aeon|Devilbiss|Invacare|Inogen|Nidek)(?:\s+[A-Z][\w-]*|\s+\d[\w-]*){1,3}/g;

/**
 * Metal near an MRI scanner can kill, and only the label on the cylinder says if it may go in. A general article
 * never says so, even though product pages mention it: such sentences are cut here, not left to the prompt.
 */
const MRI = /\bMRI\b|magnetic/i;
const dropMri = (html) => html.replace(/<(p|li|h[23]|td)\b[^>]*>((?:(?!<\/?(?:p|li|h[23]|td|ul|ol)\b)[\s\S])*)<\/\1>/g, (block, tag, inner) => {
  if (!MRI.test(inner)) return block;
  const kept = inner.split(/(?<=[.!?])\s+/).filter((s) => !MRI.test(s)).join(' ').trim();
  return kept || tag === 'td' ? `<${tag}>${kept}</${tag}>` : '';
});

/** Clean the AI's HTML and drop links it made up. Allowed: our visible products, our own pages, news and links in the details. */
function tidy(html, { facts, details = {}, news = [] }) {
  const typed = JSON.stringify(details);
  const ok = (href) => (/^\/product\//.test(href) ? Boolean(facts && facts.urls.includes(href)) : /^\/(shop|about|rental)$|^\/$/.test(href) || news.some((n) => n.url === href) || (/^https:\/\//.test(href) && typed.includes(href)));
  return dropMri(stripDashes(sanitizeArticle(String(html))))
    .replace(/<a(?:\s+href="([^"]*)"[^>]*)?>([\s\S]*?)<\/a>/g, (m, href, inner) => (href && ok(href.replace(/&amp;/g, '&')) ? m : inner));
}

const minWords = (settings, details = {}) => {
  const typed = String(details.length || '').match(/\d{3,4}/);
  return Math.round(0.8 * Number(typed ? typed[0] : (LENGTHS[settings.blog_length] || LENGTHS.medium).split(' ')[0]));
};
const LEAKS = /punchy line|primary keyword|writer input|approved outline|supplied (?:details|facts|products?)|verified \d/i;

/** Problems worth a second pass, most serious first. The score lets us keep a rewrite only if it is better. */
function problems(html, ctx) {
  const a = analyse(html);
  const inv = findInvented(html, ctx);
  const list = [];
  let score = 0;
  const add = (weight, items, text) => { if (items.length) { score += weight * items.length; list.push(`${text}: ${items.join(' | ')}`); } };
  add(6, (plainText(html).match(/[^.!?]*\b(?:stop|pause|interrupt|discontinue|turn off)\b[^.!?]{0,25}\b(?:therapy|treatment|oxygen)\b[^.!?]*[.!?]/gi) || []).filter((x) => !/\b(never|not|don't|without|after use|not in use|finished)\b/i.test(x)).slice(0, 3).map((x) => clip(x.trim(), 160)), 'Dangerous: tells a patient to stop treatment. Say to switch to the backup and call the doctor or an ambulance');
  add(5, inv.inventedPrices, 'Made-up prices, remove them');
  add(5, inv.unknownModels, 'Models we did not supply, remove them or use one of our products');
  add(2, inv.untraceableNumbers, 'Numbers nobody supplied. Remove the number, unless it only counts things in the article');
  add(4, (plainText(html).match(LEAKS) || []).slice(0, 1), 'Writing instructions that leaked into the text, remove them');
  add(3, VAGUE.flatMap((re) => plainText(html).match(re) || []).slice(0, 6).map((x) => clip(x, 120)), 'Promises nobody supplied, or claims credited to nobody. Remove them');
  add(1, [...html.matchAll(/<h[23]>([\s\S]*?)<\/h[23]>/g)].map((m) => plainText(m[1])).filter((x) => EMPTY_HEADING.test(x)), 'Headings that say nothing. Name the step or question the section answers');
  add(1, a.bannedWords, 'Words to replace');
  add(1, a.headingsWithColons ? [String(a.headingsWithColons)] : [], 'Headings with a colon to reword');
  add(1, a.longSentences > 3 ? [String(a.longSentences)] : [], 'Sentences over 25 words to split');
  const min = minWords(ctx.settings, ctx.details);
  // Not in the score: taking out unsupported sentences makes a draft shorter, and that must not count against it
  if (a.wordCount < min) list.push(`Too short: ${a.wordCount} words, needs at least ${min}. Add practical detail the reader can use, not filler`);
  return { list, score, words: a.wordCount };
}

/**
 * Step 3: check the draft and let the AI correct what was found. Works on the body only, so the
 * FAQ, sources and disclaimer stay. Returns null when nothing needed fixing or the rewrite was not better.
 */
async function improveDraft({ content, details = {}, guessed = [], facts, news = [], settings, deadline }) {
  const at = content.search(/<h2>(Frequently asked questions|Sources)<\/h2>|<p><em>This article is general information/);
  const body = at < 0 ? content : content.slice(0, at);
  const tail = at < 0 ? '' : content.slice(at);
  const ctx = { facts, details, guessed, news, settings };
  const before = problems(body, ctx);
  const user = `Here is a draft article body as HTML. You are its fact checker. Keep the order, the links and every sentence that passes. Change only what fails.

Check every sentence:
- About our company: keep it only if the company facts say it. Delete promises about speed ("same day", "without delay"), stock, approvals, how we buy, or what our engineers do on a visit.
- About a product: keep it only if the product list below says it. "All of them are approved" fails.
- About treatment: say what the machine does, never which illness or patient needs it, what it prevents or how well it works. Send that choice to the doctor.
- A sentence that only praises, repeats an earlier point or says something is important: delete it.
- Two or more short sentences on one point: join them.
${before.list.length ? `
Problems already found:\n${before.list.map((p) => `- ${p}`).join('\n')}\n` : ''}
${productsBlock(facts)}

${newsBlock(news)}

Draft:
${body}

Return JSON: {"content": "the corrected article body as HTML with the same tags"}`;
  const { raw } = await askJson({
    model: settings.ai_model, system: systemPrompt(settings), user, maxTokens: 7000, timeoutMs: 45000, deadline,
    accept: (r) => r && typeof r.content === 'string' && plainText(r.content).length > 600,
  });
  const fixed = tidy(raw.content, ctx);
  const after = problems(fixed, ctx);
  if (after.score > before.score || after.words < before.words * 0.6 || fixed === body) {
    console.log(`[writer] correction not kept: problems ${before.score} to ${after.score}, words ${before.words} to ${after.words}`);
    return null;
  }
  const html = `${fixed.trim()}\n${tail}`;
  return { content: html, checks: { ...analyse(html), ...findInvented(html, ctx) } };
}

/** Em dashes are banned: clause dashes become commas, word-joining dashes become hyphens. */
function stripDashes(html) {
  return String(html)
    .replace(/\u2011/g, '-').replace(/[\u00a0\u202f]/g, ' ')
    .replace(/\s*—\s*/g, ', ')
    .replace(/\s+–\s+/g, ', ')
    .replace(/(\w)–(\w)/g, '$1-$2')
    .replace(/,\s*,/g, ',')
    .replace(/,\s*([.<])/g, '$1');
}

/** Numbers in the article that appear nowhere in the supplied details, news or business facts. */
function untraceableNumbers(html, supplied) {
  const have = new Set((String(supplied).match(/\d[\d,.]*/g) || []).map((n) => n.replace(/[,.]+$/, '').replace(/,/g, '')));
  const found = plainText(html.replace(/<h2>(Frequently asked questions|Sources)<\/h2>[\s\S]*$/i, '')).match(/[^.]*?\d[\d,.]*\s?(%|percent|watts?|W\b|litres?|L\b|hours?|minutes?|days?|years?|kg|₹|Rs\.?)?[^.]*\./g) || [];
  const out = [];
  for (const sentence of found) {
    for (const n of sentence.match(/\d[\d,.]*/g) || []) {
      const clean = n.replace(/[,.]+$/, '').replace(/,/g, '');
      if (clean.length && !have.has(clean) && !/^(19|20)\d\d$/.test(clean)) { out.push(`${n.replace(/[,.]+$/, '')}: "${sentence.trim().slice(0, 140)}"`); break; }
    }
  }
  return out.slice(0, 25);
}

const withDisclaimer = (html) => (/not medical advice/i.test(html) ? html : `${html}\n${DISCLAIMER}`);

/** Style checks for the "Before publishing" panel. Flags only; meaning is never rewritten. */
function analyse(html) {
  const text = plainText(html);
  const lower = text.toLowerCase();
  const count = (w) => (lower.match(new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "['’]")}\\b`, 'g')) || []).length;
  const banned = [...BANNED_CONNECTORS, ...BANNED_FILLERS].map((w) => [w, count(w)]).filter(([, n]) => n).map(([w, n]) => `${w} (${n})`);
  const overused = LIMITED_WORDS.map((w) => [w, count(w)]).filter(([, n]) => n > 2).map(([w, n]) => `${w} (${n})`);
  const paragraphs = (html.match(/<(p|li)>[\s\S]*?<\/\1>/g) || []).map(plainText);
  const sentences = paragraphs.flatMap((p) => p.split(/(?<=[.!?])\s+/)).map((s) => s.trim()).filter(Boolean);
  const words = (s) => s.split(/\s+/).filter(Boolean).length;
  return {
    wordCount: words(text),
    markers: countMarkers(html),
    bannedWords: banned,
    overusedWords: overused,
    longSentences: sentences.filter((s) => words(s) > 25).length,
    shortSentences: sentences.filter((s) => words(s) >= 3 && words(s) <= 5 && !/\[|:$/.test(s)).length,
    emDashes: (html.match(/—/g) || []).length,
    headingsWithColons: (html.match(/<h[23]>[^<]*:[^<]*<\/h[23]>/g) || []).length,
  };
}

module.exports = { inferDetails, makeOutline, writeDraft, improveDraft, findInvented, problems, tidy, analyse, stripDashes, withDisclaimer, untraceableNumbers, CATEGORIES };

if (require.main === module) {
  const assert = require('assert');
  assert.strictEqual(stripDashes('<p>Power cuts — common in winter — hurt.</p>'), '<p>Power cuts, common in winter, hurt.</p>');
  assert.strictEqual(stripDashes('5–10 litres'), '5-10 litres');
  const a = analyse('<h2>Why: now</h2><p>Moreover, the unit runs all night in order to help. Yes it works.</p>');
  assert(a.bannedWords.some((w) => w.startsWith('moreover')) && a.bannedWords.some((w) => w.startsWith('in order to')));
  assert.strictEqual(a.headingsWithColons, 1);
  assert.strictEqual(dropMri('<p>Keep it upright. Cylinders are non-magnetic, so they can enter MRI suites. Close the valve.</p><ul><li>Non-magnetic</li><li>Light</li></ul>'), '<p>Keep it upright. Close the valve.</p><ul><li>Light</li></ul>');
  assert.strictEqual(dropMri('<p>The 3.1 litre <a href="/product/x">cylinder</a> is non-magnetic. It weighs 3.5 kg.</p>'), '<p>It weighs 3.5 kg.</p>');
  const danger = (s) => problems(`<p>${s}</p>`, { facts: { products: [], names: [] }, settings: {} }).list.some((x) => x.startsWith('Dangerous'));
  assert(danger('If saturation falls, stop therapy and troubleshoot.') && !danger('Turn off the oxygen at the valve after use.') && !danger('Never stop oxygen without asking the doctor.'));
  assert(withDisclaimer('<p>x</p>').includes('not medical advice'));
  const u = untraceableNumbers('<p>Units draw 300 watts. Founded in 2000. We have 5 engineers.</p>', '{"x":"5 engineers"}');
  assert.strictEqual(u.length, 1); assert(u[0].startsWith('300'));
  // Real sentences from old drafts: a made-up model and price are caught, our own products are not
  const { pickProducts, describe } = require('./facts');
  const shelf = [
    { id: 'truscope-m10', title: 'Truscope M10', brand: 'Schiller', category: 'Critical Care', subcategory: 'Patient Monitor', description: 'Compact monitor, 10 inch display. Rs. 45,000 only' },
    { id: 'everflo', title: 'Philips Oxygen Concentrator EVERFLO', brand: 'Philips', category: 'Oxygen Therapy', subcategory: 'Oxygen Devices', description: 'Gives 0.5-5 litres' },
    { id: 'fred', title: 'FRED PA-1', brand: 'Schiller', category: 'Emergency & Resuscitation', subcategory: 'Defibrillator', description: 'Public defibrillator' },
  ];
  assert.deepStrictEqual(pickProducts(shelf, 'oxygen concentrators in winter').map((p) => p.id), ['everflo']);
  assert.deepStrictEqual(pickProducts(shelf, 'AED for a clinic').map((p) => p.id), ['fred']);
  assert.deepStrictEqual(pickProducts(shelf, 'best guide for the home'), []);
  assert(!/45,000/.test(describe(shelf[0])));
  const facts = { products: [{ title: 'Truscope M10', brand: 'Schiller', url: '/product/truscope-m10', facts: '10 inch display' }], names: ['Schiller Truscope M10'], urls: ['/product/truscope-m10'] };
  const ctx = { facts, details: { product: 'Price ₹9,999', items: 'Costs ₹5,20,000' }, guessed: ['items'], news: [], settings: { blog_length: 'medium' } };
  const inv = findInvented('<p>The Philips IntelliVue MX800 costs ₹ 5,20,000. The Schiller Truscope M10 is ₹9,999. Schiller Service helps.</p>', ctx);
  assert.deepStrictEqual(inv.inventedPrices, ['₹ 5,20,000']);
  assert.deepStrictEqual(inv.unknownModels, ['Philips IntelliVue MX800']);
  assert.strictEqual(tidy('<p><a href="/product/truscope-m10">a</a> <a href="/product/fake">b</a> <a href="https://x.example">c</a></p>', ctx), '<p><a href="/product/truscope-m10">a</a> b c</p>');
  assert(problems('<h2>Why power matters</h2><p>Hospitals report more emergency calls in winter.</p>', ctx).list.filter((p) => /credited to nobody|say nothing/.test(p)).length === 2);
  assert(problems('<p>Three-word punchy line: Choose wisely.</p>', ctx).list.some((p) => p.includes('leaked')));
  console.log('writer ok');
}
