/**
 * Imports the saved old-site catalogue (70 products) into the local database, or the live one with --live.
 * Spec: docs/shop-spec.md, "Catalogue import".
 *
 *   node scripts/import-catalogue.js                       dry run, reads source only (no database)
 *   MEDICO_LOCAL_DB=1 node scripts/import-catalogue.js     dry run against the local database, prints differences
 *   MEDICO_LOCAL_DB=1 node scripts/import-catalogue.js --write   inserts / updates products and writes images
 *   node --env-file=.env scripts/import-catalogue.js --live           dry run against the LIVE database
 *   node --env-file=.env scripts/import-catalogue.js --live --write   writes to the LIVE database (deploy the images first)
 *   node scripts/import-catalogue.js --report              also (re)writes docs/catalogue-review.md
 *
 * Safety:
 * - Never loads dotenv. --write refuses unless MEDICO_LOCAL_DB=1 or --live is given.
 * - All rows are written in one transaction: all or none.
 * - Without MEDICO_LOCAL_DB=1 or --live the database is not opened at all (a Neon URL in the environment is ignored).
 * - Matches existing rows by source_id. A re-run with no source change reports 0 changes.
 * - Never overwrites what the owner edits: price, stock, GST, HSN, origin, sale/rental switches,
 *   rent, deposit, units, visibility, sort order. Those are written on insert only.
 * - Writes no gst_rate, hsn or country_of_origin. sale_enabled and rental_enabled are false.
 * - All text in the export is data. Nothing in it is executed or followed.
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const db = require('../api/_lib/db');
const { sanitizeArticle } = require('../api/_lib/sanitize');

const ROOT = path.join(__dirname, '..');
const SOURCE = process.env.MEDICO_EXPORT_DIR || 'C:/Users/Furqan/Documents/medico-live-export';
const IMG_DIR = path.join(ROOT, 'images', 'catalogue');
const REVIEW_FILE = path.join(ROOT, 'docs', 'catalogue-review.md');
const MAX_WIDTH = 1200;

// Old parent category (trimmed) -> category names already used in shop.html
const PARENT_MAP = {
  Oxygen: 'Oxygen Therapy',
  'Sleep & NIV': 'Sleep & NIV',
  Diagnostics: 'Diagnostics & Monitoring',
  'Critical Care': 'Critical Care',
  'Emergency Care & Resuscitation': 'Emergency & Resuscitation',
  Anaesthesia: 'Anaesthesia',
};
// Old children that sat under "Diagnostics" but are surgical equipment (shop.html: "Laparoscopy, OT systems")
const CHILD_OVERRIDE = { 'SURGICAL LIGHT': 'Surgical Equipment', 'OPERATING MICROSCOPE': 'Surgical Equipment' };

const args = new Set(process.argv.slice(2));
const WRITE = args.has('--write');
const REPORT = args.has('--report');
const LIVE = args.has('--live');
const canOpen = () => (LIVE ? !db.isLocal() && db.hasDb() : db.isLocal());

const text = (v) => (v === null || v === undefined ? '' : String(v));
const trim = (v) => text(v).replace(/\s+/g, ' ').trim();

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', reg: '®', trade: '™', copy: '©', ndash: '–', mdash: '—', deg: '°' };
function plain(html) {
  return trim(text(html)
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/(p|li|div|h[1-6]|tr)>|<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    }));
}
const esc = (s) => text(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function boxHtml(raw) {
  const lines = text(raw).split(/\r?\n/).map(trim).filter(Boolean);
  if (!lines.length) return null;
  const html = lines.length === 1 ? `<p>${esc(lines[0])}</p>` : `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
  return sanitizeArticle(html) || null;
}

const money = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Reads the export and returns clean records plus the issues found. */
function loadSource() {
  const file = path.join(SOURCE, 'json', 'product_limit_200_page_1.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = raw && raw.data;
  if (!Array.isArray(rows)) throw new Error('Unexpected export shape: data is not an array');
  const cats = JSON.parse(fs.readFileSync(path.join(SOURCE, 'json', 'category_limit_200.json'), 'utf8'));
  const catList = Array.isArray(cats.data) ? cats.data : cats.data && cats.data.docs;
  const byId = new Map((catList || []).map((c) => [c._id, c]));

  return rows.map((p, i) => {
    const slug = trim(p.slug).toLowerCase();
    const cs = Array.isArray(p.categories) ? p.categories : [];
    const children = cs.filter((c) => c && c.parent);
    const tops = cs.filter((c) => c && !c.parent);
    // The child decides the parent: some products list a wrong top-level category next to the child.
    const child = children[0] || null;
    const childName = child ? trim(child.name) : '';
    const parentDoc = child ? (byId.get(child.parent) || null) : (tops[0] || null);
    const parentName = parentDoc ? trim(parentDoc.name) : '';
    const category = CHILD_OVERRIDE[childName] || PARENT_MAP[parentName] || '';
    const subcategory = childName
      ? (childName === childName.toUpperCase() ? childName.toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase()) : childName)
      : '';
    const rented = p.isRented === true;
    const inventory = Number.isInteger(p.inventory) && p.inventory >= 0 ? p.inventory : null;
    const images = (Array.isArray(p.images) ? p.images : []).map(text).filter(Boolean);
    const brochure = p.brochure && typeof p.brochure === 'object' && p.brochure.pdfPath ? path.posix.basename(text(p.brochure.pdfPath)) : null;
    const fits = (Array.isArray(p.parent) ? p.parent : []).filter((x) => x && x.slug).map((x) => trim(x.slug).toLowerCase());
    const description = plain(p.briefDescription) || plain(p.description);
    return {
      index: i,
      source_id: text(p._id),
      id: slug,
      title: trim(p.name).replace('Cy;linder', 'Cylinder'), // typo in the old site's data
      category,
      subcategory,
      sourceCategories: cs.map((c) => trim(c && c.name)).join(' / '),
      brand: p.partner && typeof p.partner === 'object' ? trim(p.partner.name) : '',
      kind: p.type === 'accessories' ? 'accessory' : 'product',
      price: money(p.priceMin),
      price_max: money(p.priceMax),
      sku: trim(p.sku) || null,
      model_number: trim(p.modalNumber) || null,
      description,
      long_description: sanitizeArticle(text(p.description)) || null,
      in_the_box: boxHtml(p.whatIsInBox),
      brochure_url: brochure,
      fits,
      isRented: rented,
      rent_per_day: rented ? money(p.rentPrice) : null,
      stock_qty: rented ? null : inventory,
      rental_units: rented ? inventory : null,
      sourceImages: images,
      imageNames: images.map((_, n) => `${slug}-${n + 1}.webp`),
      hasSpecIds: Array.isArray(p.specifications) && p.specifications.length > 0,
    };
  });
}

/** Source image paths in the export; also detects the real image type regardless of extension. */
async function inspectImages(products) {
  const out = { missing: [], badExt: [], failed: [] };
  for (const p of products) {
    for (const rel of p.sourceImages) {
      const file = path.join(SOURCE, rel.replace(/^\/+/, ''));
      if (!fs.existsSync(file)) { out.missing.push(`${p.id}: ${rel}`); continue; }
      try {
        const meta = await sharp(file).metadata();
        const ext = path.extname(file).slice(1).toLowerCase().replace('jpg', 'jpeg');
        if (meta.format !== ext) out.badExt.push(`${p.id}: ${path.basename(file)} is really ${meta.format}`);
      } catch (e) {
        out.failed.push(`${p.id}: ${rel}: ${e.message}`);
      }
    }
    if (!p.sourceImages.length) out.missing.push(`${p.id}: no image listed`);
  }
  return out;
}

async function convertImages(products) {
  fs.mkdirSync(IMG_DIR, { recursive: true });
  let made = 0;
  let kept = 0;
  for (const p of products) {
    for (let n = 0; n < p.sourceImages.length; n += 1) {
      const target = path.join(IMG_DIR, p.imageNames[n]);
      if (fs.existsSync(target)) { kept += 1; continue; }
      const src = path.join(SOURCE, p.sourceImages[n].replace(/^\/+/, ''));
      await sharp(src).rotate().resize({ width: MAX_WIDTH, withoutEnlargement: true }).webp({ quality: 82 }).toFile(target);
      made += 1;
    }
  }
  return { made, kept };
}

// ---- review report -------------------------------------------------------------------------

function findIssues(products) {
  const skuCount = {};
  const nameCount = {};
  for (const p of products) {
    if (p.sku) skuCount[p.sku.toLowerCase()] = (skuCount[p.sku.toLowerCase()] || 0) + 1;
    nameCount[p.title.toLowerCase()] = (nameCount[p.title.toLowerCase()] || 0) + 1;
  }
  return products.map((p) => {
    const tags = [];
    if (p.price === null) tags.push(['No price', 'priceMin is empty']);
    if (p.price !== null && p.price_max !== null && p.price_max !== p.price) tags.push(['Price range', `${p.price} to ${p.price_max}`]);
    if (p.stock_qty === null && p.rental_units === null) tags.push(['No stock', 'no inventory figure in the export']);
    if (p.sku && skuCount[p.sku.toLowerCase()] > 1) tags.push(['Reused SKU', `"${p.sku}" is on ${skuCount[p.sku.toLowerCase()]} products`]);
    if (nameCount[p.title.toLowerCase()] > 1) tags.push(['Duplicate name', `${nameCount[p.title.toLowerCase()]} products named "${p.title}"`]);
    if (p.price !== null && p.price < 100) tags.push(['Suspicious price', `${p.price} is below Rs 100`]);
    if (p.price !== null && p.price_max !== null && p.price_max < p.price) tags.push(['Suspicious price', `max ${p.price_max} is below min ${p.price}`]);
    if (p.price !== null && p.price_max !== null && p.price_max > p.price * 2) tags.push(['Suspicious price', `max ${p.price_max} is over twice min ${p.price}`]);
    if (p.isRented && p.rent_per_day === null) tags.push(['Rental without rent', 'isRented but no rentPrice']);
    return { p, tags };
  }).filter((r) => r.tags.length);
}

function reviewMarkdown(products, issues, imgs) {
  const cell = (s) => text(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const kinds = ['No price', 'Price range', 'No stock', 'Reused SKU', 'Duplicate name', 'Suspicious price', 'Rental without rent'];
  const total = (k) => issues.filter((r) => r.tags.some(([t]) => t === k)).length;
  const lines = [
    '# Catalogue review',
    '',
    'For the owner. Generated by `node scripts/import-catalogue.js --report` from the saved export (70 products). Nothing here was changed by the import. Prices are in rupees as they were on the old site.',
    '',
    `Imported: ${products.length} products (${products.filter((p) => p.kind === 'product').length} products, ${products.filter((p) => p.kind === 'accessory').length} accessories). Rentals: ${products.filter((p) => p.isRented).length}. Missing images: ${imgs.missing.length}.`,
    '',
    'Every imported product starts with online sale **off**, rental **off**, and no GST rate, HSN or country of origin. Those are for you to fill in. Prices stay hidden on the site until you switch sale on.',
    '',
    '| Check | Products |',
    '|---|---|',
    ...kinds.map((k) => `| ${k} | ${total(k)} |`),
    '',
    '## Products to check',
    '',
    '| Product | SKU | Category | What to check |',
    '|---|---|---|---|',
    ...issues.map(({ p, tags }) => `| ${cell(p.title)} (\`${p.id}\`) | ${cell(p.sku || '')} | ${cell([p.category, p.subcategory].filter(Boolean).join(' / '))} | ${cell(tags.map(([t, d]) => `**${t}**: ${d}`).join('; '))} |`),
    '',
    '## Not imported',
    '',
    `- Specifications: ${products.filter((p) => p.hasSpecIds).length} products point to specification records that are not in the export, so no specifications were imported.`,
    '- Brochures: file names only (`brochure_url`). The PDFs total about 150 MB and are not in git until storage is chosen.',
    '- Features and FAQs are empty on every product in the export.',
    '',
  ];
  return `${lines.join('\n')}\n`.replace(/\n{3,}$/, '\n');
}

// ---- database ------------------------------------------------------------------------------

// Content the import owns: refreshed from the export when it changes.
const OWNED = ['title', 'category', 'subcategory', 'brand', 'kind', 'description', 'long_description', 'in_the_box', 'sku', 'model_number',
  'price_max', 'brochure_url', 'main_image', 'gallery_images', 'fits'];

const norm = (v) => (v === undefined || v === null ? null : (typeof v === 'object' ? JSON.stringify(v) : String(v)));
const numNorm = (k, v) => (k === 'price_max' && v !== null && v !== undefined ? String(Number(v)) : norm(v));

function ownedValues(p) {
  const imgs = p.imageNames.map((n) => `/images/catalogue/${n}`);
  return {
    title: p.title, category: p.category, subcategory: p.subcategory, brand: p.brand, kind: p.kind, description: p.description,
    long_description: p.long_description, in_the_box: p.in_the_box, sku: p.sku, model_number: p.model_number, price_max: p.price_max,
    brochure_url: p.brochure_url, main_image: imgs[0] || null, gallery_images: imgs.slice(1), fits: p.fits,
  };
}

const JSONB = new Set(['gallery_images', 'fits']);
const short = (v) => { const s = norm(v) ?? '(empty)'; return s.length > 70 ? `${s.slice(0, 70)}…` : s; };

async function plan(products) {
  const existing = new Map();
  const idTaken = new Map();
  if (canOpen()) {
    const rows = await db.query('SELECT * FROM medico_products');
    for (const r of rows) { idTaken.set(r.id, r); if (r.source_id) existing.set(r.source_id, r); }
  }
  const result = { inserts: [], updates: [], same: 0, clashes: [] };
  for (const p of products) {
    const row = existing.get(p.source_id);
    if (!row) {
      const other = idTaken.get(p.id);
      if (other) result.clashes.push(`${p.id}: a different product already uses this id (source_id ${other.source_id || 'none'})`);
      else result.inserts.push(p);
      continue;
    }
    const want = ownedValues(p);
    const diffs = OWNED.filter((k) => numNorm(k, want[k]) !== numNorm(k, row[k])).map((k) => ({ field: k, from: row[k], to: want[k] }));
    if (diffs.length) result.updates.push({ p, diffs }); else result.same += 1;
  }
  return result;
}

async function applyPlan(pl) {
  const statements = [];
  let sort = 0;
  const [{ m }] = await db.query('SELECT COALESCE(MAX(sort_order), 0) AS m FROM medico_products');
  sort = Number(m);
  for (const p of pl.inserts) {
    const v = ownedValues(p);
    sort += 1;
    statements.push([
      `INSERT INTO medico_products (id, source_id, title, category, subcategory, brand, kind, price, price_max, stock, description, long_description,
         in_the_box, sku, model_number, main_image, gallery_images, brochure_url, fits, sale_enabled, rental_enabled, rent_per_day, stock_qty,
         rental_units, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Order on Request',$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18::jsonb,false,false,$19,$20,$21,$22)`,
      [p.id, p.source_id, v.title, v.category, v.subcategory, v.brand, v.kind, p.price, v.price_max, v.description, v.long_description,
        v.in_the_box, v.sku, v.model_number, v.main_image, JSON.stringify(v.gallery_images), v.brochure_url, JSON.stringify(v.fits),
        p.rent_per_day, p.stock_qty, p.rental_units, sort],
    ]);
  }
  for (const { p, diffs } of pl.updates) {
    const sets = diffs.map((d, i) => `${d.field} = $${i + 2}${JSONB.has(d.field) ? '::jsonb' : ''}`).join(', ');
    statements.push([
      `UPDATE medico_products SET ${sets}, updated_at = now() WHERE source_id = $1`,
      [p.source_id, ...diffs.map((d) => (JSONB.has(d.field) ? JSON.stringify(d.to) : d.to))],
    ]);
  }
  if (statements.length) await db.transaction(statements);
}

// ---- main ----------------------------------------------------------------------------------

async function main() {
  if ((WRITE || LIVE) && !canOpen()) {
    console.error('Refusing: set MEDICO_LOCAL_DB=1 for the local database, or pass --live with DATABASE_URL set (not both).');
    process.exit(1);
  }
  const products = loadSource();
  const imgs = await inspectImages(products);
  const issues = findIssues(products);

  console.log(`Mode: ${WRITE ? 'WRITE' : 'dry run'}; database: ${!canOpen() ? 'not opened' : LIVE ? 'LIVE' : 'local PGlite'}`);
  console.log(`Source: ${SOURCE}`);
  console.log('');
  console.log('Report');
  console.log(`  products in export : ${products.length}`);
  console.log(`  kind product       : ${products.filter((p) => p.kind === 'product').length}`);
  console.log(`  accessories        : ${products.filter((p) => p.kind === 'accessory').length}`);
  console.log(`  rentals            : ${products.filter((p) => p.isRented).length}`);
  console.log(`  images listed      : ${products.reduce((n, p) => n + p.sourceImages.length, 0)}`);
  console.log(`  missing images     : ${imgs.missing.length}${imgs.missing.length ? `\n    ${imgs.missing.join('\n    ')}` : ''}`);
  console.log(`  unreadable images  : ${imgs.failed.length}${imgs.failed.length ? `\n    ${imgs.failed.join('\n    ')}` : ''}`);
  console.log(`  wrong extension    : ${imgs.badExt.length} (real type is detected, extension ignored)`);
  console.log(`  no category match  : ${products.filter((p) => !p.category).length}`);
  console.log(`  flagged for review : ${issues.length}`);

  if (REPORT) {
    fs.writeFileSync(REVIEW_FILE, reviewMarkdown(products, issues, imgs));
    console.log(`  review file        : wrote ${path.relative(ROOT, REVIEW_FILE)}`);
  }

  console.log('');
  if (canOpen()) {
    try {
      const pl = await plan(products);
      console.log(`Database: ${pl.inserts.length} to insert, ${pl.updates.length} to update, ${pl.same} unchanged, ${pl.clashes.length} id clashes`);
      for (const c of pl.clashes) console.log(`  CLASH ${c}`);
      for (const { p, diffs } of pl.updates) {
        console.log(`  UPDATE ${p.id}`);
        for (const d of diffs) console.log(`    ${d.field}: ${short(d.from)}  ->  ${short(d.to)}`);
      }
      if (WRITE) {
        const img = await convertImages(products);
        await applyPlan(pl);
        console.log(`Written: ${pl.inserts.length} inserted, ${pl.updates.length} updated; images converted ${img.made}, already present ${img.kept}`);
        const again = await plan(products);
        console.log(`Check after write: ${again.inserts.length + again.updates.length} changes pending`);
      } else {
        console.log(`Dry run: nothing written. ${pl.inserts.length + pl.updates.length} changes would be made. Add --write to apply.`);
      }
    } finally {
      await db.close();
    }
  } else {
    console.log('Database not read (no MEDICO_LOCAL_DB=1 or --live): every product would count as new. Nothing written.');
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(`Import failed: ${e.message}`); process.exit(1); });
}

module.exports = { loadSource, findIssues };
