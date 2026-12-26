// Saving what the AI writer produced. Every run is logged in medico_blog_runs. Articles are only
// written when someone asks for one in the admin, are always saved as drafts, and stay noindex
// until a person reviews them (reviewed_at).
const { query } = require('../db');
const { slugify } = require('../text');
const { typeById } = require('./blog-types');
const { rememberSources } = require('./news');
const { findCover } = require('./images');

const BUDGET_MS = 55000; // Vercel Hobby functions stop at 60s
const FALLBACK_COVERS = ['/images/blog-featured-icu.webp', '/images/blog-biomedical-amc.webp', '/images/blog-sleep-apnea.webp', '/images/blog-surgical-lights.webp',
  '/images/products/oxygen-conc.webp', '/images/products/critical-care.webp', '/images/products/anaesthesia.webp', '/images/products/diagnostics.webp'];

async function startRun(topic, blogType) {
  const rows = await query(`INSERT INTO medico_blog_runs (trigger, status, topic, blog_type) VALUES ('manual', 'running', $1, $2) RETURNING id`, [topic, blogType]);
  return rows[0].id;
}

async function endRun(id, status, message, postId = null) {
  await query('UPDATE medico_blog_runs SET status = $2, message = $3, post_id = $4 WHERE id = $1', [id, status, String(message).slice(0, 1000), postId]);
}

async function uniqueSlug(wanted, exceptId = '') {
  const base = slugify(wanted, 80) || `article-${Date.now()}`;
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const taken = await query('SELECT 1 FROM medico_blog_posts WHERE slug = $1 AND id <> $2', [slug, exceptId]);
    if (!taken[0]) return slug;
  }
}

const recentTitles = async () => (await query('SELECT title FROM medico_blog_posts ORDER BY created_at DESC LIMIT 25')).map((r) => r.title);

async function fallbackCover() {
  const recent = new Set((await query(`SELECT cover_image FROM medico_blog_posts ORDER BY created_at DESC LIMIT 6`)).map((r) => r.cover_image));
  return FALLBACK_COVERS.find((c) => !recent.has(c)) || FALLBACK_COVERS[Math.floor(Math.random() * FALLBACK_COVERS.length)];
}

/**
 * Save a writer draft. New post unless postId is given (regenerate: the AI body replaces the
 * old one, reviewed_at is cleared because a person has not read the new text yet).
 */
async function saveDraft({ draft, typeId, topic, outline, news, postId, deadline }) {
  let cover = null;
  if (!postId && Date.now() < deadline - 12000) cover = await findCover([draft.imageQuery, topic]).catch(() => null);
  const coverUrl = cover ? cover.url : postId ? null : await fallbackCover();
  const sources = (news || []).map((n) => ({ title: n.title, source: n.source, url: n.url }));
  const notes = `Written by ${draft.checks.model} as a ${typeById(typeId)?.label || typeId}${news && news.length ? ` from ${news.length} news report(s)` : ''}.`;

  if (postId) {
    const slug = (await query('SELECT slug, status FROM medico_blog_posts WHERE id = $1', [postId]))[0];
    if (!slug) throw new Error('That article no longer exists.');
    await query(
      `UPDATE medico_blog_posts SET title = $2, excerpt = $3, content = $4, category = $5, meta_title = $6, meta_description = $7,
         checks = $8::jsonb, outline = $9::jsonb, faq = $10::jsonb, blog_type = $11, topic = COALESCE($12, topic), source_urls = $13::jsonb,
         ai_generated = true, reviewed_at = NULL, review_notes = $14, read_time = NULL, updated_at = now() WHERE id = $1`,
      [postId, draft.title, draft.excerpt, draft.content, draft.category, draft.metaTitle, draft.metaDescription, JSON.stringify(draft.checks),
        outline ? JSON.stringify(outline) : null, JSON.stringify(draft.faq), typeId, topic, JSON.stringify(sources), notes]);
    return { id: postId, slug: slug.slug };
  }

  const slug = await uniqueSlug(draft.slug || draft.title);
  const id = `ai-${slug.slice(0, 60)}-${Date.now().toString(36)}`;
  await query(
    `INSERT INTO medico_blog_posts (id, slug, title, excerpt, content, cover_image, cover_credit, category, status, published_at, ai_generated,
       source_urls, meta_title, meta_description, topic, review_notes, checks, outline, faq, blog_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'draft',NULL,true,$9::jsonb,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb,$17)`,
    [id, slug, draft.title, draft.excerpt, draft.content, coverUrl, cover ? JSON.stringify(cover.credit) : null, draft.category,
      JSON.stringify(sources), draft.metaTitle, draft.metaDescription,
      String(topic || '').slice(0, 200) || null, notes, JSON.stringify(draft.checks), outline ? JSON.stringify(outline) : null, JSON.stringify(draft.faq), typeId]);
  if (news && news.length) await rememberSources(news, String(topic || draft.title), id);
  return { id, slug };
}

/** Store the corrected text, unless someone has edited or reviewed the draft in the meantime. */
async function saveImproved(id, before, { content, checks }) {
  const rows = await query(
    `UPDATE medico_blog_posts SET content = $3, checks = COALESCE(checks, '{}'::jsonb) || $4::jsonb, read_time = NULL, updated_at = now()
     WHERE id = $1 AND content = $2 AND ai_generated AND reviewed_at IS NULL RETURNING id`, [id, before, content, JSON.stringify(checks)]);
  return rows.length === 1;
}

module.exports = { saveDraft, saveImproved, startRun, endRun, recentTitles, uniqueSlug, BUDGET_MS };
