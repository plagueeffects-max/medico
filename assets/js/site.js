// Medico shared layer: header, menu, search, enquiry dialog + GSAP motion engine.
// Every query is null-safe so any page can load this file.
const root = document.documentElement;
// The server swaps in the number from Admin > Settings, so read it back from the page
const WHATSAPP = (document.querySelector('a[href*="wa.me/"]')?.href.match(/wa\.me\/(\d+)/) || [])[1] || '919419008453';
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- Visit counts ----------
   MedicoHit(what, which) adds one to a daily total, at most once per visit (Admin > Visitors). No cookie and no visitor id:
   the list of what this tab has already sent stays in this tab. Devices that have opened the admin are not counted. */
window.MedicoHit = (() => {
  const KEY = 'medico_seen';
  let skip = Boolean(navigator.webdriver);
  try { skip = skip || localStorage.getItem('medico_staff') === '1'; } catch { /* storage is off */ }
  let seen = [];
  try { seen = JSON.parse(sessionStorage.getItem(KEY)) || []; } catch { /* start fresh */ }
  let queue = [];
  let timer = 0;
  const flush = () => {
    clearTimeout(timer);
    while (queue.length) {
      const body = JSON.stringify({ e: queue.splice(0, 40) });
      if (!navigator.sendBeacon?.('/api/hit', new Blob([body], { type: 'application/json' }))) fetch('/api/hit', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body }).catch(() => {});
    }
  };
  /** True the first time in this visit. */
  const isNew = (k) => {
    if (skip || seen.includes(k)) return false;
    seen.push(k);
    try { sessionStorage.setItem(KEY, JSON.stringify(seen)); } catch { /* then once per page */ }
    return true;
  };
  const hit = (kind, ref) => {
    if (!ref || !isNew(`${kind} ${ref}`)) return;
    queue.push([kind, String(ref)]);
    clearTimeout(timer);
    timer = setTimeout(flush, 800);
  };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

  // Where the visit came from: a mark in the address (utm_source, Google ads), then the page that linked here
  const NAMES = [[/gemini|chatgpt|openai|perplexity|claude|copilot/, 'ai'], [/google/, 'google'], [/bing/, 'bing'], [/duckduckgo|yahoo|ecosia|yandex|brave/, 'other-search'],
    [/instagram/, 'instagram'], [/facebook|^fb|messenger/, 'facebook'], [/whatsapp|^wa\.me/, 'whatsapp'], [/youtu/, 'youtube'], [/linkedin|lnkd/, 'linkedin'], [/^t\.co$|twitter|^x\.com$/, 'x']];
  const cameFrom = () => {
    const q = new URLSearchParams(location.search);
    if (q.has('gclid')) return 'google-ads';
    let from = (q.get('utm_source') || '').toLowerCase();
    if (!from) { try { from = new URL(document.referrer).hostname; } catch { /* opened directly */ } }
    if (!from || from === location.hostname) return 'direct';
    return (NAMES.find(([re]) => re.test(from)) || [0, 'other'])[1];
  };
  const [first = 'home', name = ''] = location.pathname.split('/').filter(Boolean);
  if (['home', 'shop', 'rental', 'about', 'blog', 'product', 'cart', 'checkout', 'order', 'terms', 'privacy'].includes(first)) {
    if (!seen.some((k) => k.startsWith('visit '))) {
      hit('visit', cameFrom());
      hit('device', matchMedia('(pointer: coarse)').matches ? (Math.min(screen.width, screen.height) < 600 ? 'phone' : 'tablet') : 'computer');
      isNew(`landed ${location.pathname}`); // never sent: only tells a second page from a reload
    } else if (!seen.includes(`landed ${location.pathname}`)) hit('step', 'second');
    hit('page', first);
    let ref = '';
    try { ref = decodeURIComponent(name); } catch { /* a broken address */ }
    if (ref && first === 'product') { hit('product', ref); hit('step', 'product'); }
    if (ref && first === 'rental') { hit('rent', ref); hit('step', 'product'); }
    if (ref && first === 'blog') hit('post', ref);
    if (first === 'checkout') hit('step', 'checkout');
  }
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a) return;
    if (a.protocol === 'tel:') hit('tap', 'call');
    else if (/(^|\.)(wa\.me|whatsapp\.com)$/.test(a.hostname)) hit('tap', 'whatsapp');
  });
  hit.source = () => (seen.find((k) => k.startsWith('visit ')) || 'visit direct').slice(6);
  return hit;
})();

/* ---------- Header: soft shadow once scrolled (always visible) ---------- */
const header = document.getElementById('site-header');
if (header) {
  const onScroll = () => header.classList.toggle('is-scrolled', window.scrollY > 8);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

/* ---------- Mobile menu ---------- */
const menuToggle = document.getElementById('menu-toggle');
const nav = document.getElementById('main-nav');
const setMenu = (open) => {
  if (!menuToggle) return;
  // The top strip may still be on screen, so the sheet starts at the header's real bottom edge
  if (open && header) root.style.setProperty('--menu-top', `${Math.max(0, header.getBoundingClientRect().bottom)}px`);
  root.classList.toggle('menu-open', open);
  menuToggle.setAttribute('aria-expanded', String(open));
  menuToggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
};
if (menuToggle && nav) {
  menuToggle.addEventListener('click', () => { setSearch(false); setMenu(!root.classList.contains('menu-open')); });
  nav.addEventListener('click', (e) => { if (e.target.closest('a, button')) setMenu(false); });
  window.matchMedia('(min-width: 1081px)').addEventListener('change', (e) => { if (e.matches) setMenu(false); });
}

/* ---------- Header search (submits to the catalogue) ---------- */
const searchBtn = document.getElementById('search-toggle');
const searchInput = document.getElementById('header-search-input');
function setSearch(open) {
  if (!searchBtn) return;
  root.classList.toggle('search-open', open);
  searchBtn.setAttribute('aria-expanded', String(open));
  if (open && searchInput) setTimeout(() => searchInput.focus({ preventScroll: true }), 60);
}
if (searchBtn) {
  searchBtn.addEventListener('click', () => { setMenu(false); setSearch(!root.classList.contains('search-open')); });
  document.addEventListener('click', (e) => {
    if (root.classList.contains('search-open') && !e.target.closest('.site-header')) setSearch(false);
  });
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { setMenu(false); setSearch(false); } });

/* ---------- Offer strip ----------
   Pages are cached, so the strip is checked against the server: an ended offer goes away at once. */
const strip = document.getElementById('offer-strip');
if (strip) {
  const OFF = 'medico_offer_off';
  const isOff = (key) => { try { return localStorage.getItem(OFF) === key; } catch { return false; } };
  let shown = null;
  const paintStrip = (offer) => {
    shown = offer;
    if (!offer || isOff(offer.key)) { strip.hidden = true; return; }
    if (strip.dataset.offer !== offer.key) {
      strip.dataset.offer = offer.key;
      const line = document.createElement('p');
      const name = Object.assign(document.createElement('strong'), { textContent: offer.name });
      const link = Object.assign(document.createElement('a'), { textContent: offer.link, href: offer.href });
      line.append(name, offer.text, ' ', link);
      const close = Object.assign(document.createElement('button'), { type: 'button', innerHTML: '<svg class="icon" aria-hidden="true"><use href="/assets/icons.svg#i-x"/></svg>' });
      close.setAttribute('aria-label', 'Hide this offer');
      strip.replaceChildren(line, close);
    }
    strip.hidden = false;
  };
  strip.addEventListener('click', (e) => {
    // Following the offer fills its code in, so nobody has to remember and type it
    if (e.target.closest('a') && shown && shown.code && window.MedicoCart) {
      window.MedicoCart.code.set(shown.code);
    }
    if (!e.target.closest('button')) return;
    strip.hidden = true;
    if (root.classList.contains('menu-open')) setMenu(true); // the header moved up: move the open menu with it
    try { localStorage.setItem(OFF, strip.dataset.offer); } catch { /* private mode: hidden for this page only */ }
  });
  // Nothing to sell to someone who is already paying
  if (!/^\/(checkout|order)\b/.test(window.location.pathname)) {
    fetch('/api/shop/offers').then((r) => (r.ok ? r.json() : Promise.reject())).then((d) => paintStrip(d.offer)).catch(() => { /* keep what the page came with */ });
  }
}

/* ---------- Active page in the shared nav ---------- */
const page = document.body.dataset.page;
const navFor = { home: 'home', shop: 'shop', product: 'shop', rental: 'rental', about: 'about', blog: 'blog', post: 'blog' }[page];
if (navFor) document.querySelector(`.nav-link[data-nav="${navFor}"]`)?.setAttribute('aria-current', 'page');
// On the homepage, Services lights up while its section is on screen
if (page === 'home' && 'IntersectionObserver' in window) {
  const homeLink = document.querySelector('.nav-link[data-nav="home"]');
  const servicesLink = document.querySelector('.nav-link[data-nav="services"]');
  const services = document.getElementById('services');
  if (services && servicesLink) {
    new IntersectionObserver(([entry]) => {
      const [on, off] = entry.isIntersecting ? [servicesLink, homeLink] : [homeLink, servicesLink];
      on?.setAttribute('aria-current', 'page');
      off?.removeAttribute('aria-current');
    }, { rootMargin: '-45% 0px -50% 0px' }).observe(services);
  }
}

/* ---------- Nav glider: one pill that slides between links (pointer devices) ---------- */
const glider = nav && nav.querySelector('.nav-glider');
if (glider && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
  const links = [...nav.querySelectorAll(':scope > .nav-link, :scope > .nav-item > .nav-link')];
  const moveTo = (el) => {
    if (!el) { glider.classList.remove('is-on'); return; }
    const n = nav.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    glider.style.setProperty('--gx', `${r.left - n.left}px`);
    glider.style.setProperty('--gw', `${r.width}px`);
    glider.classList.add('is-on');
  };
  links.forEach((a) => a.addEventListener('pointerenter', () => moveTo(a)));
  nav.addEventListener('pointerleave', () => moveTo(null));
}

/* ---------- Enquiry dialog: saves to /api/inquiry, WhatsApp as fallback ---------- */
const dialog = document.getElementById('enquiry-dialog');
const form = document.getElementById('enquiry-form');

/* Accordion behavior for FAQ sections (exclusive expansion) */
document.querySelectorAll('.shop-faq-stack, .faq-list').forEach((stack) => {
  stack.addEventListener('toggle', (e) => {
    if (e.target.open) {
      stack.querySelectorAll('details').forEach((d) => {
        if (d !== e.target && d.open) d.open = false;
      });
    }
  }, true);
});

const MODES = {
  quote: { eyebrow: 'Free consultation', title: 'Request a quote', sub: 'Tell us what you need. A specialist calls you back, usually the same day.' },
  callback: { eyebrow: 'Callback', title: 'Request a callback', sub: 'Leave your number and a good time to call. We will ring you back.' },
  rental: { eyebrow: 'Rental', title: 'Ask to rent', sub: 'Tell us the dates you need. We call you back with the rent, the deposit and whether it is available.' },
  service: { eyebrow: 'Service', title: 'Book a service or repair', sub: 'Installation, maintenance contracts and repairs. Tell us the machine and the fault, and an engineer calls you back.' },
  contact: { eyebrow: 'Contact us', title: 'How can we help?', sub: 'Equipment, pricing, service or a repair. Send a note and the right person replies.' },
};
let mode = 'quote';
let pane = 1;
function showPane(n, focus = true) {
  pane = n;
  form.dataset.pane = n;
  form.querySelectorAll('.enquiry-pane').forEach((p) => { p.hidden = p.dataset.pane !== String(n); });
  document.getElementById('enquiry-back').hidden = n === 1;
  document.querySelector('#enquiry-submit span').textContent = n === 1 ? 'Continue' : 'Send enquiry';
  if (!focus) return;
  dialog.scrollTop = 0;
  document.getElementById(`enquiry-pane-${n}`).focus({ preventScroll: true }); // read out the new step; no keyboard jump on phones
}

const waLink = (lines) => `https://wa.me/${WHATSAPP}?text=${encodeURIComponent(lines.join('\n'))}`;
/* ---------- Unfinished forms ----------
   Once a complete, believable mobile number is typed it is saved as a "partial" enquiry (Admin > Unverified numbers).
   Anything less never leaves the page.
   One row per tab: the finished enquiry replaces it, a placed order removes it. The form tells the visitor. */
window.MedicoDraft = (() => {
  const KEY = 'medico_draft';
  const watched = [];
  let id = '';
  try { id = sessionStorage.getItem(KEY) || ''; } catch { /* private mode */ }
  let last = '';
  let pending = Promise.resolve();
  const post = (body) => fetch('/api/inquiry', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body });
  const getId = () => {
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join('');
      try { sessionStorage.setItem(KEY, id); } catch { /* private mode */ }
    }
    return id;
  };
  const forget = () => { id = ''; last = ''; try { sessionStorage.removeItem(KEY); } catch { /* private mode */ } };
  function save(w, leaving) {
    clearTimeout(w.timer);
    if (w.off) return;
    const R = window.MedicoForm;
    const val = (n) => (w.form.elements[n] ? w.form.elements[n].value.trim() : '');
    const email = R.isEmail(val('email')) ? val('email') : '';
    if (!R.isMobile(val('phone')) || val('website')) return;
    const body = JSON.stringify({ partial: true, draft: getId(), phone: `+91 ${val('phone')}`, email, name: val('name'), organisation: val('organisation'), interest: val('interest'), message: val('message'), page: w.page() });
    if (body === last) return;
    last = body;
    // A page that is closing drops an ordinary request; a beacon is still delivered
    if (leaving && navigator.sendBeacon && navigator.sendBeacon('/api/inquiry', new Blob([body], { type: 'application/json' }))) return;
    pending = post(body).catch(() => { last = ''; });
  }
  const saveAll = () => watched.forEach((w) => save(w, true));
  window.addEventListener('pagehide', saveAll);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveAll(); });
  return {
    id: getId,
    forget,
    watch(form, page) {
      const w = { form, page, timer: 0, off: false };
      watched.push(w);
      form.addEventListener('input', () => { clearTimeout(w.timer); w.timer = setTimeout(() => save(w), 800); });
      form.addEventListener('change', () => save(w));
    },
    /** The order is placed: nothing is unfinished any more. */
    ordered() {
      watched.forEach((w) => { w.off = true; clearTimeout(w.timer); });
      if (!id) return;
      const body = JSON.stringify({ partial: true, draft: id, done: true });
      forget();
      pending.then(() => post(body)).catch(() => {});
    },
  };
})();

const showStep = (name) => form.querySelectorAll('.enquiry-step').forEach((s) => { s.hidden = s.dataset.step !== name; });

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-open-enquiry]');
  if (!btn) return;
  if (!dialog || typeof dialog.showModal !== 'function') return; // link falls through to /#contact or WhatsApp
  e.preventDefault();
  setMenu(false);
  mode = btn.dataset.mode || (btn.hasAttribute('data-callback') ? 'callback' : 'quote');
  const copy = MODES[mode] || MODES.quote;
  document.getElementById('enquiry-eyebrow').textContent = copy.eyebrow;
  document.getElementById('enquiry-title').textContent = copy.title;
  document.getElementById('enquiry-sub').textContent = copy.sub;
  showStep('form');
  showPane(1, false);
  if (form && mode === 'service') form.elements.interest.value = 'Service / AMC / repair';
  const product = btn.dataset.product;
  if (product && form) form.elements.message.value = mode === 'rental' ? `I would like to rent: ${product}` : `Interested in: ${product}`;
  dialog.showModal();
  window.MedicoHit('form', 'open');
  // Start on the title so no control flashes a focus ring and phones do not pop the keyboard
  document.getElementById('enquiry-title').focus({ preventScroll: true });
});

if (dialog && form) {
  dialog.querySelectorAll('[data-close-enquiry]').forEach((b) => b.addEventListener('click', () => dialog.close()));
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

  const status = document.getElementById('enquiry-status');
  const submit = document.getElementById('enquiry-submit');
  const fail = (input, msg) => {
    input.closest('.field').classList.add('has-error');
    document.getElementById(`${input.id}-error`).textContent = msg;
  };
  const clear = (input) => {
    input.closest('.field').classList.remove('has-error');
    document.getElementById(`${input.id}-error`).textContent = '';
  };
  // Second, separate ask on the thank-you step, for people who left the box empty
  let askId = '';
  const ask = document.getElementById('offer-ask');
  const askText = document.getElementById('offer-ask-text');
  const askHtml = askText.innerHTML;
  const yes = document.getElementById('offer-yes');
  yes.addEventListener('click', async () => {
    yes.disabled = true;
    const ok = await fetch('/api/inquiry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ offers: 'yes', draft: askId, only: true }) }).then((r) => r.ok, () => false);
    yes.disabled = false;
    askText.textContent = ok ? 'Done. We will send offers to your WhatsApp.' : 'That did not go through. Please try again.';
    yes.hidden = ok;
  });
  const page = () => `${location.pathname}${mode !== 'quote' ? ` (${mode})` : ''}`;
  window.MedicoDraft.watch(form, page);
  document.getElementById('enquiry-back').addEventListener('click', () => showPane(1));
  ['name', 'phone', 'email'].forEach((n) => form.elements[n].addEventListener('input', () => clear(form.elements[n])));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { name, phone } = form.elements;
    const { email } = form.elements;
    const rules = window.MedicoForm;
    clear(name); clear(phone); clear(email);
    let first = null;
    if (!rules.isPhone(phone.value)) { fail(phone, 'Please add a real 10-digit phone number.'); first = first || phone; }
    if (!rules.isName(name.value.trim())) { fail(name, 'Please add your name so we know who to call.'); first = first || name; }
    if (first) { if (pane !== 1) showPane(1); first.focus(); return; }
    if (pane === 1) { showPane(2); return; }
    if (email.value.trim() && !rules.isEmail(email.value.trim())) { fail(email, 'Use a full address, such as name@gmail.com.'); first = first || email; }
    if (first) { first.focus(); return; }

    const data = {
      name: name.value.trim(),
      phone: `+91 ${phone.value.trim()}`,
      email: form.elements.email.value.trim(),
      organisation: form.elements.organisation.value,
      interest: form.elements.interest.value,
      message: form.elements.message.value.trim(),
      website: form.elements.website.value,
      page: page(),
      draft: window.MedicoDraft.id(),
      offers: form.elements.offers.checked ? 'yes' : '',
    };
    const lines = [
      mode === 'callback' ? 'Hello Medico, please call me back.' : 'Hello Medico, I would like some help.',
      `Name: ${data.name}`, `Phone: ${data.phone}`,
    ];
    if (data.organisation) lines.push(`For: ${data.organisation}`);
    if (data.interest) lines.push(`Topic: ${data.interest}`);
    if (data.message) lines.push(`Details: ${data.message}`);
    document.getElementById('enquiry-wa').href = waLink(lines);

    submit.disabled = true;
    submit.classList.add('is-loading');
    status.textContent = '';
    try {
      // 1. Admin inbox. It validates and rate-limits, so a rejection stops here.
      let saved = false;
      try {
        const res = await fetch('/api/inquiry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        const out = await res.json().catch(() => ({}));
        if ((res.status === 400 || res.status === 429) && out.message) { status.textContent = out.message; return; }
        saved = res.ok && out.success;
        if (saved) window.MedicoHit('form', 'sent');
      } catch { /* network or server down: the email below still gets through */ }

      // 2. Email alert via Web3Forms. Skipped for bots caught by the honeypot.
      const emailed = data.website ? true : await sendEmailAlert(data);
      if (!saved && !emailed) throw new Error('not delivered');
      askId = data.draft;
      askText.innerHTML = askHtml;
      yes.hidden = false;
      ask.hidden = !saved || Boolean(data.offers) || !rules.isMobile(phone.value); // WhatsApp needs a mobile
      form.reset();
      form.querySelectorAll('.is-ok').forEach((f) => f.classList.remove('is-ok'));
      window.MedicoDraft.forget();
      showStep('done');
      form.querySelector('[data-step="done"] h3').focus();
    } catch {
      // Never lose an enquiry: hand it to WhatsApp or the phone
      status.innerHTML = `We couldn't send that just now. <a href="${waLink(lines)}" target="_blank" rel="noopener">Send it on WhatsApp</a> or call <a href="tel:+919419008453">+91 94190 08453</a>.`;
    } finally {
      submit.disabled = false;
      submit.classList.remove('is-loading');
    }
  });
}

/* ---------- Share ----------
   The page's own address, so the preview card in the chat is the one the server made for it. */
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-share]');
  if (!btn) return;
  const data = { title: document.title.replace(/ \| Medico$/, ''), url: location.origin + location.pathname };
  if (navigator.share) { try { await navigator.share(data); } catch { /* dismissed */ } return; }
  try {
    await navigator.clipboard.writeText(data.url);
    const label = btn.querySelector('span');
    label.dataset.was = label.dataset.was || label.textContent;
    label.textContent = 'Link copied';
    setTimeout(() => { label.textContent = label.dataset.was; }, 2000);
  } catch { window.prompt('Copy this link', data.url); }
});

/* ---------- Email alert for every enquiry (Web3Forms) ----------
   The access key is public by design: Web3Forms only ever delivers to the
   inbox registered with it. Swap it here when moving off the testing key. */
const WEB3FORMS_KEY = '52fa89c9-2f99-4dfc-8eb1-97453357d54a';
/** An order to confirm by phone. Only the number goes out: the name, phone and address stay in the admin. */
window.medicoOrderAlert = (id) => {
  fetch('https://api.web3forms.com/submit', {
    method: 'POST', keepalive: true, // the page moves on to the order at once
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ access_key: WEB3FORMS_KEY, subject: `New Medico order ${id}`, from_name: 'Medico website',
      message: `A new order is waiting for your call. Nothing has been paid.\n\nOpen it: ${location.origin}/admin#order/${id}` }),
  }).catch(() => {});
};

async function sendEmailAlert(d) {
  try {
    const res = await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        access_key: WEB3FORMS_KEY,
        subject: `New Medico enquiry: ${d.name} (${d.interest || 'General'})`,
        from_name: 'Medico website',
        name: d.name,
        phone: d.phone,
        ...(d.email ? { email: d.email, replyto: d.email } : {}),
        organisation: d.organisation,
        topic: d.interest,
        message: d.message || '(no details given)',
        page: d.page,
      }),
    });
    return (await res.json().catch(() => ({}))).success === true;
  } catch {
    return false;
  }
}

/* ---------- Long lists: show the first N, the rest behind "Show more" ----------
   <div data-show="4">…</div>. Hidden items stay in the HTML for search engines. */
document.querySelectorAll('[data-show]').forEach((list) => {
  const limit = Number(list.dataset.show) || 4;
  const extra = [...list.children].slice(limit);
  if (!extra.length) return;
  extra.forEach((el) => { el.hidden = true; });
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'show-more';
  btn.setAttribute('aria-expanded', 'false');
  const label = (open) => `${open ? 'Show fewer' : `Show ${extra.length} more`}<svg class="icon" aria-hidden="true"><use href="/assets/icons.svg#i-chevron-down"/></svg>`;
  btn.innerHTML = label(false);
  btn.addEventListener('click', () => {
    const open = btn.getAttribute('aria-expanded') !== 'true';
    extra.forEach((el) => { el.hidden = !open; if (open) el.classList.add('is-entering'); });
    btn.setAttribute('aria-expanded', String(open));
    btn.innerHTML = label(open);
    if (open) extra[0].querySelector('summary, a, button')?.focus({ preventScroll: true });
    window.siteMotion?.refresh();
  });
  list.after(btn);
});

/* ---------- Years since founding (January 2000) ---------- */
{
  const years = new Date().getFullYear() - 2000;
  document.querySelectorAll('[data-experience-years]').forEach((el) => {
    el.textContent = years;
    if (el.hasAttribute('data-count')) el.dataset.count = years;
  });
}

/* ---------- Footer year ---------- */
document.querySelectorAll('.current-year').forEach((el) => { el.textContent = new Date().getFullYear(); });

/* =====================================================
   Motion engine (GSAP + ScrollTrigger + SplitText)
   Markup hooks:
     data-hero / data-hero-title / data-hero-media  page-load timeline
     data-split        heading lines rise out of a mask
     data-reveal       fade up (value: left | right | scale)
     data-stagger      children cascade in
     data-clip         image frame opens from the centre
     data-parallax     background drifts slower than the page
     data-scrub-scale  big card grows into place as it scrolls in (desktop)
     data-scrub-words  statement text lights up word by word
     data-draw         line draws itself while scrolling (="x" for horizontal)
     data-count        number counts up
   window.siteMotion.reveal(el) animates children rendered later by JS.
   With reduced motion everything still arrives, as a plain fade.
   ===================================================== */
const pending = [];
window.siteMotion = { reveal: (el) => { if (el) pending.push(el); }, refresh: () => {} };

function initMotion() {
  if (!window.gsap || !window.ScrollTrigger) {
    root.classList.add('no-anim');
    return;
  }
  const { gsap, ScrollTrigger } = window;
  gsap.registerPlugin(ScrollTrigger);
  if (window.SplitText) gsap.registerPlugin(window.SplitText);

  const move = reducedMotion ? 0 : 1; // multiplies every distance
  gsap.defaults({ ease: 'power3.out', duration: 0.9 });

  const lineFrom = reducedMotion ? { autoAlpha: 0 } : { yPercent: 110 };
  // Returns the line elements plus a revert() that restores the original
  // markup once the reveal is done, so resizes re-flow headings naturally.
  const splitLines = (el) => {
    if (!window.SplitText || reducedMotion) return { lines: [el], revert: () => {} };
    const split = new window.SplitText(el, { type: 'lines', linesClass: 'split-line-inner', mask: 'lines' });
    return { lines: split.lines, revert: () => split.revert() };
  };
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  /* ---------- Page-load timeline ---------- */
  const heroBits = $$('[data-hero], [data-hero-title]');
  gsap.set('[data-hero], [data-hero-title], [data-hero-media], [data-tagline], [data-hero-badge]', { autoAlpha: 1, animation: 'none' });
  const tl = gsap.timeline({ delay: 0.05 });
  // Fade only: an inline transform on the sticky header would break the menu sheet's positioning
  if (header) tl.from(header, { autoAlpha: 0, duration: 0.7, clearProps: 'opacity,visibility' }, 0);
  $$('[data-hero-media]').forEach((el) => {
    tl.fromTo(el, { scale: 1 + 0.06 * move, autoAlpha: 0 }, { scale: 1, autoAlpha: 1, duration: 1.6, ease: 'power2.out' }, 0.1);
  });
  heroBits.forEach((el, i) => {
    const at = 0.2 + i * 0.12;
    if (el.hasAttribute('data-hero-title')) {
      const split = splitLines(el);
      tl.from(split.lines, { ...lineFrom, duration: 1.1, stagger: 0.09, ease: 'power4.out', onComplete: split.revert }, at);
    } else {
      tl.fromTo(el, { y: 22 * move, autoAlpha: 0 }, { y: 0, autoAlpha: 1 }, at);
    }
  });
  const heroEnd = 0.3 + heroBits.length * 0.12;
  if (document.querySelector('.tagline-bar')) tl.from('.tagline-bar', { scaleX: 0, transformOrigin: 'right center', duration: 0.8 }, heroEnd - 0.2);
  if (document.querySelector('[data-tagline]')) tl.fromTo('[data-tagline]', { x: 30 * move, autoAlpha: 0 }, { x: 0, autoAlpha: 1, stagger: 0.12 }, heroEnd - 0.1);
  if (document.querySelector('[data-hero-badge]')) tl.fromTo('[data-hero-badge]', { y: 24 * move, scale: 1 - 0.06 * move, autoAlpha: 0 }, { y: 0, scale: 1, autoAlpha: 1, ease: 'back.out(1.6)' }, heroEnd);

  /* ---------- Scroll reveals ---------- */
  // Anything already on screen at load stays put: hiding painted content only to fade it
  // back in reads as the page redrawing itself. Reveals are for what scrolls into view.
  const onScreen = (el) => el.getBoundingClientRect().top < window.innerHeight * 0.9;
  const later = (sel) => $$(sel).filter((el) => !onScreen(el));

  later('[data-split]').forEach((el) => {
    const split = splitLines(el);
    gsap.from(split.lines, {
      ...lineFrom, duration: 1.1, stagger: 0.1, ease: 'power4.out', onComplete: split.revert,
      scrollTrigger: { trigger: el, start: 'top 88%', once: true },
    });
  });

  const revealFrom = {
    left: { x: -40 * move },
    right: { x: 40 * move },
    scale: { scale: 1 - 0.06 * move },
  };
  // fromTo with explicit end values everywhere: from() reads the resting position at
  // start-up, and elements with a CSS transform transition (hover lifts) report a
  // mid-transition value, which left whole card grids parked 48px low.
  later('[data-reveal]').forEach((el) => {
    gsap.fromTo(el, { y: el.dataset.reveal ? 0 : 28 * move, ...revealFrom[el.dataset.reveal], autoAlpha: 0 }, {
      x: 0, y: 0, scale: 1, autoAlpha: 1,
      scrollTrigger: { trigger: el, start: 'top 90%', once: true },
    });
  });

  later('[data-stagger]').forEach((group) => {
    gsap.fromTo(group.children, { y: 48 * move, autoAlpha: 0 }, {
      y: 0, autoAlpha: 1, duration: 1, stagger: 0.09,
      scrollTrigger: { trigger: group, start: 'top 85%', once: true },
    });
  });

  later('[data-clip]').forEach((el) => {
    gsap.fromTo(el, { clipPath: reducedMotion ? 'inset(0% 0% 0% 0% round 28px)' : 'inset(12% 12% 12% 12% round 28px)', autoAlpha: 0 }, {
      clipPath: 'inset(0% 0% 0% 0% round 28px)', autoAlpha: 1, duration: 1.4, ease: 'power3.inOut', clearProps: 'clipPath',
      scrollTrigger: { trigger: el, start: 'top 85%', once: true },
    });
  });

  // Image frames: the picture rises out of its frame and settles from a slight zoom
  later('[data-media]').forEach((el) => {
    const img = el.querySelector('img, video');
    const tl = gsap.timeline({ scrollTrigger: { trigger: el, start: 'top 88%', once: true } });
    tl.fromTo(el, { clipPath: reducedMotion ? 'inset(0% 0% 0% 0%)' : 'inset(18% 0% 0% 0%)', autoAlpha: 0 },
      { clipPath: 'inset(0% 0% 0% 0%)', autoAlpha: 1, duration: 1.1, ease: 'power3.out', clearProps: 'clipPath' });
    if (img && move) tl.fromTo(img, { scale: 1.16, yPercent: 6 }, { scale: 1, yPercent: 0, duration: 1.5, ease: 'power3.out', clearProps: 'transform' }, 0);
  });

  // Section labels: the short rule draws in as the label arrives
  $$('.eyebrow').forEach((el) => {
    ScrollTrigger.create({ trigger: el, start: 'top 92%', once: true, onEnter: () => el.classList.add('is-in') });
  });

  $$('[data-count]').forEach((el) => {
    const target = Number(el.dataset.count);
    const counter = { v: 0 };
    gsap.to(counter, {
      v: target, duration: 1.8, ease: 'power2.out',
      scrollTrigger: { trigger: el, start: 'top 95%', once: true },
      onUpdate: () => { el.textContent = Math.round(counter.v); },
    });
  });

  // Footer columns rise in together
  $$('.footer-grid').forEach((grid) => {
    gsap.fromTo(grid.children, { y: 24 * move, autoAlpha: 0 }, {
      y: 0, autoAlpha: 1, stagger: 0.08,
      scrollTrigger: { trigger: grid, start: 'top 92%', once: true },
    });
  });

  // Footer wordmark rises from below the fold line as the page ends
  $$('.footer-wordmark').forEach((el) => {
    gsap.fromTo(el, { yPercent: 45 * move, autoAlpha: 0 }, {
      yPercent: 0, autoAlpha: 1, ease: 'none',
      scrollTrigger: { trigger: el, start: 'top bottom', end: 'bottom bottom', scrub: 0.5 },
    });
  });

  /* ---------- JS-rendered grids ---------- */
  const reveal = (container) => {
    const items = [...container.children];
    if (!items.length) return;
    gsap.set(items, { autoAlpha: 0, y: 40 * move });
    ScrollTrigger.batch(items, {
      start: 'top 94%',
      once: true,
      onEnter: (batch) => gsap.to(batch, { autoAlpha: 1, y: 0, stagger: 0.08, duration: 0.9, overwrite: true }),
    });
    ScrollTrigger.refresh();
  };
  window.siteMotion = { reveal, refresh: () => ScrollTrigger.refresh(), ready: true };
  pending.splice(0).forEach(reveal);

  /* ---------- Desktop-only scroll choreography ---------- */
  const mm = gsap.matchMedia();
  mm.add('(min-width: 1024px) and (prefers-reduced-motion: no-preference)', () => {
    $$('[data-scrub-scale]').forEach((el) => {
      gsap.fromTo(el, { scale: 0.92, borderRadius: 48 }, {
        scale: 1, borderRadius: 28, ease: 'none',
        scrollTrigger: { trigger: el, start: 'top bottom', end: 'top 35%', scrub: 0.6 },
      });
    });
  });
  mm.add('(max-width: 1023px), (prefers-reduced-motion: reduce)', () => {
    $$('[data-scrub-scale]').forEach((el) => {
      gsap.fromTo(el, { y: 40 * move, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 1.1, scrollTrigger: { trigger: el, start: 'top 90%', once: true } });
    });
  });
  mm.add('(prefers-reduced-motion: no-preference)', () => {
    $$('[data-parallax]').forEach((img) => {
      gsap.fromTo(img, { yPercent: -6 }, {
        yPercent: 6, ease: 'none',
        scrollTrigger: { trigger: img.parentElement, start: 'top bottom', end: 'bottom top', scrub: true },
      });
    });

    // Lines that draw themselves as you scroll (timelines)
    // data-draw="x" draws left to right on wide screens; stacked layouts draw top to bottom
    $$('[data-draw]').forEach((el) => {
      const across = el.dataset.draw === 'x' && window.matchMedia('(min-width: 901px)').matches;
      const axis = across ? 'scaleX' : 'scaleY';
      gsap.fromTo(el, { [axis]: 0 }, {
        [axis]: 1, ease: 'none', transformOrigin: across ? 'left center' : 'top center',
        // The line's container (timeline block) sets the scroll distance, not the 2px line itself
        scrollTrigger: { trigger: el.parentElement.parentElement, start: 'top 75%', end: 'bottom 55%', scrub: 0.4 },
      });
    });

    // Statement text: words brighten as they cross the viewport
    $$('[data-scrub-words]').forEach((el) => {
      if (!window.SplitText) return;
      const split = new window.SplitText(el, { type: 'words' });
      gsap.fromTo(split.words, { opacity: 0.16 }, {
        opacity: 1, stagger: 0.1, ease: 'none',
        scrollTrigger: { trigger: el, start: 'top 82%', end: 'bottom 45%', scrub: true },
      });
    });

    // Reading progress hairline under the header
    const bar = document.querySelector('.scroll-progress');
    if (bar) {
      gsap.to(bar, {
        scaleX: 1, ease: 'none',
        scrollTrigger: { trigger: document.body, start: 'top top', end: 'bottom bottom', scrub: 0.3 },
      });
    }

    // Magnetic primary buttons (pointer devices only)
    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      $$('.btn-dark, .btn-accent, .wa-fab').forEach((btn) => {
        const xTo = gsap.quickTo(btn, 'x', { duration: 0.5, ease: 'power3.out' });
        const yTo = gsap.quickTo(btn, 'y', { duration: 0.5, ease: 'power3.out' });
        btn.addEventListener('pointermove', (e) => {
          const r = btn.getBoundingClientRect();
          xTo((e.clientX - r.left - r.width / 2) * 0.18);
          yTo((e.clientY - r.top - r.height / 2) * 0.25);
        });
        btn.addEventListener('pointerleave', () => { xTo(0); yTo(0); });
      });
    }
  });

  /* WhatsApp button pops in after the hero settles */
  if (document.querySelector('.wa-fab')) gsap.fromTo('.wa-fab', { scale: 0, autoAlpha: 0 }, { scale: 1, autoAlpha: 1, delay: 1.4, duration: 0.7, ease: 'back.out(2)', clearProps: 'transform' });

  // Images loading late can shift trigger positions
  window.addEventListener('load', () => ScrollTrigger.refresh());
  document.dispatchEvent(new CustomEvent('motion:ready'));
}

// Split headings only after Inter has loaded, so line breaks are final.
// Cap the wait so a slow font never holds the hero back.
// Also wait for DOMContentLoaded, so page scripts have rendered their markup.
const fontsReady = document.fonts ? document.fonts.ready : Promise.resolve();
// readyState is already 'interactive' while deferred scripts run, so wait for the event itself
const domReady = new Promise((r) => (document.readyState === 'complete' ? r() : document.addEventListener('DOMContentLoaded', r, { once: true })));
Promise.all([domReady, Promise.race([fontsReady, new Promise((r) => setTimeout(r, 1200))])]).then(initMotion);

/* ---------- Form rules shared by checkout, rental and enquiry ----------
   The same rules as api/_lib/shop-validate.js. The server checks again; this only saves a round trip. */
window.MedicoForm = {
  /** Digits after +91. Autofill and paste may bring "+91 94190 08453" or "094190 08453". */
  phone10(v) {
    const d = String(v || '').replace(/\D/g, '');
    const bare = d.length >= 14 ? d.replace(/^0091/, '') : d.length >= 12 ? d.replace(/^91/, '') : d.length === 11 ? d.replace(/^0/, '') : d;
    return d.length === 11 && bare === d ? d : bare.slice(0, 10); // 11 digits with no leading 0 is a mistake or half-typed 91: show it, do not guess
  },
  isFake: (d) => /(\d)\1{6}/.test(d) || new Set(d).size < 3 || '01234567890123456789'.includes(d) || '98765432109876543210'.includes(d),
  isMobile: (v) => /^[6-9]\d{9}$/.test(window.MedicoForm.phone10(v)) && !window.MedicoForm.isFake(window.MedicoForm.phone10(v)),
  isPhone: (v) => /^[1-9]\d{9}$/.test(window.MedicoForm.phone10(v)) && !window.MedicoForm.isFake(window.MedicoForm.phone10(v)), // landlines too: hospitals use them
  isEmail: (v) => v.length <= 254 && /^[^\s@<>"(),;:]+@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(v) && !/\.\.|^\.|\.@/.test(v),
  isName: (v) => v.length <= 100 && (v.match(/\p{L}/gu) || []).length >= 2 && !/[<>{}[\]\\|]|https?:|www\./i.test(v),
};
document.addEventListener('input', (e) => {
  if (!e.target.matches('.phone-field input')) return;
  // Checkout takes mobiles only, so the tick must not promise more than its own check
  const good = e.target.closest('#co-form') ? window.MedicoForm.isMobile : window.MedicoForm.isPhone;
  e.target.closest('.field').classList.toggle('is-ok', good(e.target.value));
  const typed = e.target.value;
  if (/^\+9?1?\s*$/.test(typed)) return; // someone is typing +91 by hand: wait for the number
  const digits = window.MedicoForm.phone10(typed.replace(/^\+91/, ''));
  const atEnd = e.target.selectionStart === e.target.value.length;
  if (!atEnd && digits.length <= 10 && !/[^\d ]/.test(e.target.value)) return; // editing in the middle: leave the caret alone
  e.target.value = digits.length > 5 ? `${digits.slice(0, 5)} ${digits.slice(5)}` : digits;
});
