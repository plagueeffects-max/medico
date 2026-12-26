// Medico shared layer: header, menu, search, enquiry dialog + GSAP motion engine.
// Every query is null-safe so any page can load this file.
const root = document.documentElement;
// The server swaps in the number from Admin > Settings, so read it back from the page
const WHATSAPP = (document.querySelector('a[href*="wa.me/"]')?.href.match(/wa\.me\/(\d+)/) || [])[1] || '919419008453';
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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

/* ---------- Custom Apple-grade select dropdown component ---------- */
function initCustomSelect(selectEl) {
  if (!selectEl || selectEl.dataset.customized) return;
  selectEl.dataset.customized = '1';
  selectEl.classList.add('visually-hidden-select');

  const wrap = document.createElement('div');
  wrap.className = 'custom-select-wrap';

  selectEl.parentNode.insertBefore(wrap, selectEl);
  wrap.appendChild(selectEl);

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'custom-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const labelSpan = document.createElement('span');
  labelSpan.className = 'custom-select-label';
  labelSpan.textContent = selectEl.options[selectEl.selectedIndex]?.text || selectEl.options[0]?.text || 'Select...';

  const chevronSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevronSvg.setAttribute('class', 'custom-select-chevron');
  chevronSvg.setAttribute('viewBox', '0 0 24 24');
  chevronSvg.setAttribute('fill', 'none');
  chevronSvg.setAttribute('stroke', 'currentColor');
  chevronSvg.setAttribute('stroke-width', '2');
  chevronSvg.setAttribute('stroke-linecap', 'round');
  chevronSvg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  path.setAttribute('points', '6 9 12 15 18 9');
  chevronSvg.appendChild(path);

  trigger.appendChild(labelSpan);
  trigger.appendChild(chevronSvg);
  wrap.appendChild(trigger);

  const menu = document.createElement('div');
  menu.className = 'custom-select-menu';
  menu.setAttribute('role', 'listbox');

  function renderOptions() {
    menu.innerHTML = '';
    Array.from(selectEl.options).forEach((opt, idx) => {
      const optEl = document.createElement('div');
      optEl.className = 'custom-select-option' + (opt.selected ? ' is-selected' : '');
      optEl.setAttribute('role', 'option');
      optEl.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
      optEl.dataset.value = opt.value;
      optEl.dataset.index = idx;

      const optText = document.createElement('span');
      optText.textContent = opt.text;

      const checkSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      checkSvg.setAttribute('class', 'custom-select-check');
      checkSvg.setAttribute('viewBox', '0 0 24 24');
      checkSvg.setAttribute('fill', 'none');
      checkSvg.setAttribute('stroke', 'currentColor');
      checkSvg.setAttribute('stroke-width', '2.5');
      checkSvg.setAttribute('stroke-linecap', 'round');
      checkSvg.setAttribute('stroke-linejoin', 'round');
      const checkPoly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      checkPoly.setAttribute('points', '20 6 9 17 4 12');
      checkSvg.appendChild(checkPoly);

      optEl.appendChild(optText);
      optEl.appendChild(checkSvg);

      optEl.addEventListener('click', (e) => {
        e.stopPropagation();
        selectOption(idx);
        closeMenu();
        trigger.focus();
      });

      menu.appendChild(optEl);
    });
  }

  function selectOption(index) {
    if (index < 0 || index >= selectEl.options.length) return;
    selectEl.selectedIndex = index;
    labelSpan.textContent = selectEl.options[index].text;
    Array.from(menu.children).forEach((child, i) => {
      const isSel = i === index;
      child.classList.toggle('is-selected', isSel);
      child.setAttribute('aria-selected', isSel ? 'true' : 'false');
    });
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function openMenu() {
    document.querySelectorAll('.custom-select-wrap.is-open').forEach((w) => {
      if (w !== wrap) {
        w.classList.remove('is-open');
        w.querySelector('.custom-select-trigger')?.setAttribute('aria-expanded', 'false');
      }
    });
    // Smart flip: open upwards if near bottom of viewport or modal
    const rect = trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    if (spaceBelow < 230 && rect.top > 230) {
      wrap.classList.add('open-up');
    } else {
      wrap.classList.remove('open-up');
    }
    renderOptions();
    wrap.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    const selected = menu.querySelector('.custom-select-option.is-selected');
    if (selected) {
      setTimeout(() => selected.scrollIntoView({ block: 'nearest' }), 30);
    }
  }

  function closeMenu() {
    wrap.classList.remove('is-open');
    trigger.setAttribute('aria-expanded', 'false');
  }

  function toggleMenu() {
    if (wrap.classList.contains('is-open')) closeMenu();
    else openMenu();
  }

  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleMenu();
  });

  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!wrap.classList.contains('is-open')) {
        openMenu();
      } else {
        const cur = selectEl.selectedIndex;
        if (e.key === 'ArrowDown') selectOption(Math.min(cur + 1, selectEl.options.length - 1));
        if (e.key === 'ArrowUp') selectOption(Math.max(cur - 1, 0));
        if (e.key === 'Enter' || e.key === ' ') closeMenu();
      }
    } else if (e.key === 'Escape') {
      closeMenu();
    }
  });

  renderOptions();
  wrap.appendChild(menu);

  const sync = () => {
    labelSpan.textContent = selectEl.options[selectEl.selectedIndex]?.text || '';
    renderOptions();
  };
  selectEl.addEventListener('change', sync);
  // form.reset() changes the value without a change event; resync after it runs
  selectEl.form?.addEventListener('reset', () => setTimeout(sync));
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.custom-select-wrap')) {
    document.querySelectorAll('.custom-select-wrap.is-open').forEach((w) => {
      w.classList.remove('is-open');
      w.querySelector('.custom-select-trigger')?.setAttribute('aria-expanded', 'false');
    });
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.custom-select-wrap.is-open').forEach((w) => {
      w.classList.remove('is-open');
      w.querySelector('.custom-select-trigger')?.setAttribute('aria-expanded', 'false');
    });
  }
});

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

// Initialize on f-equipment and sort-select
const equipSelect = document.getElementById('f-equipment');
if (equipSelect) initCustomSelect(equipSelect);
const sortSelect = document.getElementById('sort-select');
if (sortSelect) initCustomSelect(sortSelect);
const MODES = {
  quote: { eyebrow: 'Free consultation', title: 'Request a quote', sub: 'Tell us what you need. A specialist calls you back, usually the same day.' },
  callback: { eyebrow: 'Callback', title: 'Request a callback', sub: 'Leave your number and a good time to call. We will ring you back.' },
  rental: { eyebrow: 'Rental', title: 'Ask to rent', sub: 'Tell us the dates you need. We call you back with the rent, the deposit and whether it is available.' },
  service: { eyebrow: 'Service', title: 'Book a service or repair', sub: 'Installation, maintenance contracts and repairs. Tell us the machine and the fault, and an engineer calls you back.' },
  contact: { eyebrow: 'Contact us', title: 'How can we help?', sub: 'Equipment, pricing, service or a repair. Send a note and the right person replies.' },
};
let mode = 'quote';

const waLink = (lines) => `https://wa.me/${WHATSAPP}?text=${encodeURIComponent(lines.join('\n'))}`;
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
  if (form && mode === 'service') form.elements.interest.value = 'Service / AMC / repair';
  const product = btn.dataset.product;
  if (product && form) form.elements.message.value = mode === 'rental' ? `I would like to rent: ${product}` : `Interested in: ${product}`;
  dialog.showModal();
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
  ['name', 'phone', 'email'].forEach((n) => form.elements[n].addEventListener('input', () => clear(form.elements[n])));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const { name, phone } = form.elements;
    const { email } = form.elements;
    const rules = window.MedicoForm;
    clear(name); clear(phone); clear(email);
    let first = null;
    if (!rules.isName(name.value.trim())) { fail(name, 'Please add your name so we know who to call.'); first = first || name; }
    if (!rules.isPhone(phone.value)) { fail(phone, 'Please add a 10-digit phone number.'); first = first || phone; }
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
      page: `${location.pathname}${mode !== 'quote' ? ` (${mode})` : ''}`,
    };
    const lines = [
      mode === 'callback' ? 'Hello Medico, please call me back.' : 'Hello Medico, I would like some help.',
      `Name: ${data.name}`, `Phone: ${data.phone}`, `For: ${data.organisation}`, `Topic: ${data.interest}`,
    ];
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
      } catch { /* network or server down: the email below still gets through */ }

      // 2. Email alert via Web3Forms. Skipped for bots caught by the honeypot.
      const emailed = data.website ? true : await sendEmailAlert(data);
      if (!saved && !emailed) throw new Error('not delivered');
      form.reset();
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
  isMobile: (v) => /^[6-9]\d{9}$/.test(window.MedicoForm.phone10(v)),
  isPhone: (v) => /^[1-9]\d{9}$/.test(window.MedicoForm.phone10(v)), // landlines too: hospitals use them
  isEmail: (v) => v.length <= 254 && /^[^\s@<>"(),;:]+@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(v) && !/\.\.|^\.|\.@/.test(v),
  isName: (v) => v.length <= 100 && (v.match(/\p{L}/gu) || []).length >= 2 && !/[<>{}[\]\\|]|https?:|www\./i.test(v),
};
document.addEventListener('input', (e) => {
  if (!e.target.matches('.phone-field input')) return;
  const typed = e.target.value;
  if (/^\+9?1?\s*$/.test(typed)) return; // someone is typing +91 by hand: wait for the number
  const digits = window.MedicoForm.phone10(typed.replace(/^\+91/, ''));
  const atEnd = e.target.selectionStart === e.target.value.length;
  if (!atEnd && digits.length <= 10 && !/[^\d ]/.test(e.target.value)) return; // editing in the middle: leave the caret alone
  e.target.value = digits.length > 5 ? `${digits.slice(0, 5)} ${digits.slice(5)}` : digits;
});
