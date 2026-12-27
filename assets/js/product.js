// Medico product page: renders one product from /product/<id> (or legacy ?id=).
// The server pre-renders the main fields; this script fills the rest.
// Text is escaped; admin-authored HTML (overview, in-the-box) is sanitised.
(async () => {
  const $ = (id) => document.getElementById(id);
  const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (id) => `<svg class="icon"><use href="/assets/icons.svg#${id}"/></svg>`;
  const safeUrl = (u) => (/^(https?:|data:(image|video)\/|\/(?!\/))/i.test(String(u)) ? u : '');
  const sanitize = (html) => (window.DOMPurify ? window.DOMPurify.sanitize(html) : esc(String(html).replace(/<[^>]*>/g, ' ')));
  const FALLBACK = '/images/products/oxygen.webp';

  const fromPath = window.location.pathname.match(/^\/product\/([^/]+)/);
  const id = fromPath ? decodeURIComponent(fromPath[1]) : new URLSearchParams(window.location.search).get('id');
  let ssr = null;
  try { ssr = JSON.parse(document.getElementById('ssr-product').textContent).product; } catch { /* not server-rendered */ }
  const all = await ProductsDB.load();
  const p = ssr || all.find((x) => x.id === id);
  if (!p) { if ($('product').hidden) $('pd-missing').hidden = false; return; }

  document.title = `${p.title} | Medico`;
  const catUrl = `/shop/${ProductsDB.categorySlug(p.category)}`;
  $('crumb-cat').textContent = p.category;
  $('crumb-cat').href = catUrl;
  $('crumb-title').textContent = p.title;
  $('pd-category').textContent = p.category;
  $('pd-title').textContent = p.title;
  $('pd-desc').textContent = p.description || '';

  const onRequest = p.stock && p.stock !== 'In Stock';
  const stock = $('pd-stock-pill');
  const soldOut = p.stock === 'Out of Stock';
  stock.textContent = soldOut ? 'Out of stock' : 'In stock';
  stock.hidden = Boolean(onRequest) && !soldOut;
  stock.classList.toggle('pill-ok', !soldOut);
  if (p.brand) { $('pd-brand').hidden = false; $('pd-brand').textContent = p.brand; }
  if (p.sku) { $('pd-sku').hidden = false; $('pd-sku').textContent = `SKU ${p.sku}`; }
  if (Array.isArray(p.features) && p.features.length) {
    $('pd-features').hidden = false;
    $('pd-features').innerHTML = p.features.map((f) => `<li>${icon('i-check')}${esc(f)}</li>`).join('');
  }
  if (Number(p.price) > 0) {
    $('pd-price-wrap').hidden = false;
    $('pd-price').textContent = `₹${Number(p.price).toLocaleString('en-IN')}`;
    if (p.gstRate !== undefined) $('pd-price-note').prepend('Price includes GST. '); // only said when the rate is on record
  } else if (p.orderable) {
    $('pd-price-wrap').hidden = false;
    $('pd-price').textContent = 'Price on request';
    $('pd-price-note').textContent = 'Order it and we call you with the price first. You pay nothing now.';
  }

  if (p.fewLeft) $('pd-few').hidden = false;

  // Buy, rent or ask. Only the server decides what can be ordered or rented (p.orderable, p.rentable).
  const cart = window.MedicoCart;
  const money = (rupees) => (cart ? cart.money(Math.round(rupees * 100)) : `₹${rupees}`);
  if (p.orderable && cart) {
    const add = $('pd-cart');
    add.hidden = false;
    add.addEventListener('click', () => {
      const r = cart.add(p.id, 1);
      const note = $('pd-cart-note');
      cart.empty(note);
      if (!r.ok) { note.textContent = 'Your cart is full. Remove something from it first.'; return; }
      note.append(r.capped ? `You can order up to ${cart.MAX_QTY} of one item online. ` : 'Added to your cart. ', cart.h('a', { href: '/cart' }, 'View cart'));
    });
    // On phones the sticky bar leads with buying; after that it leads to the cart
    const barQuote = document.querySelector('.mobile-bar .btn-accent');
    if (barQuote) {
      const buy = cart.h('button', { type: 'button', class: 'btn btn-dark' }, 'Add to cart');
      buy.addEventListener('click', () => { add.click(); buy.replaceWith(cart.h('a', { class: 'btn btn-dark', href: '/cart' }, 'View cart')); });
      barQuote.replaceWith(buy);
    }
  }
  if (p.rentable && Number(p.rentPerDay) > 0) {
    const rent = $('pd-rent');
    rent.hidden = false;
    rent.href = `/rental/${encodeURIComponent(p.id)}`;
    const line = $('pd-rent-line');
    line.hidden = false;
    line.textContent = `To rent: ${money(p.rentPerDay)} a day, plus a refundable deposit${p.rentalDeposit === undefined ? '' : ` of ${money(p.rentalDeposit)}`}.`;
  }
  if (p.rentalOffered && !p.rentable && cart) {
    const line = $('pd-rent-line');
    line.hidden = false;
    line.append('Also available to rent. ', cart.h('button', { type: 'button', class: 'link-btn', 'data-open-enquiry': '', 'data-mode': 'rental', 'data-product': p.title }, 'Ask about renting'));
  }
  // Asking is only for what cannot be ordered here (sold out). Everything else has the cart.
  $('pd-quote').hidden = Boolean(p.orderable || p.rentable);
  $('pd-quote').dataset.product = p.title;
  $('pd-whatsapp').href = `https://wa.me/919419008453?text=${encodeURIComponent(`Hello Medico, I'm interested in ${p.title}. Please share details and pricing.`)}`;

  // Gallery (images or short videos)
  const media = [p.mainImage, ...(p.galleryImages || [])].map(safeUrl).filter(Boolean);
  const stage = $('pd-image');
  const show = (src) => {
    const isVideo = /\.(webm|mp4)$/i.test(src) || src.startsWith('data:video');
    const current = stage.parentElement.querySelector('video');
    if (current) current.remove();
    if (isVideo) {
      stage.hidden = true;
      const v = document.createElement('video');
      Object.assign(v, { src, autoplay: true, loop: true, muted: true, playsInline: true });
      stage.after(v);
    } else {
      stage.hidden = false;
      stage.src = src;
    }
  };
  stage.alt = p.title;
  stage.addEventListener('error', () => { if (!stage.src.endsWith(FALLBACK)) stage.src = FALLBACK; });
  show(media[0] || FALLBACK);
  if (media.length > 1) {
    const thumbs = $('pd-thumbs');
    thumbs.hidden = false;
    thumbs.innerHTML = media.map((src, i) => `<button type="button" data-i="${i}" aria-current="${i === 0}" aria-label="Show image ${i + 1}"><img src="${esc(src)}" alt="" loading="lazy"></button>`).join('');
    thumbs.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      thumbs.querySelectorAll('button').forEach((b) => b.setAttribute('aria-current', String(b === btn)));
      show(media[Number(btn.dataset.i)]);
    });
  }

  // Tabs
  if (p.longDescription) $('panel-desc').innerHTML = sanitize(p.longDescription);
  else { $('tab-desc').remove(); $('panel-desc').remove(); }
  const specs = Array.isArray(p.specifications) ? p.specifications : [];
  if (specs.length) {
    $('panel-specs').innerHTML = `<dl class="spec-list">${specs.map((s) => `<div><dt>${esc(s.label)}</dt><dd>${esc(s.value)}</dd></div>`).join('')}</dl>`;
  } else $('tab-specs').remove();
  if (p.inTheBox) $('panel-box').innerHTML = sanitize(p.inTheBox);
  else $('tab-box').remove();

  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const hasDetails = tabs.length > 0;
  const select = (tab) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    });
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => select(t));
    t.addEventListener('keydown', (e) => {
      const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!dir) return;
      const next = tabs[(i + dir + tabs.length) % tabs.length];
      next.focus();
      select(next);
    });
  });
  if (tabs.length < 2) document.querySelector('.tabs').hidden = true;
  if (hasDetails) select(tabs[0]);

  $('product').hidden = false;
  $('pd-details').hidden = !hasDetails;

  // Related: same category first, then the rest
  const related = all
    .filter((x) => x.id !== p.id)
    .sort((a, b) => (b.category === p.category) - (a.category === p.category))
    .slice(0, 3);
  if (related.length) {
    $('pd-related-grid').innerHTML = related.map((r) => {
      const href = ProductsDB.url(r);
      const req = r.stock && r.stock !== 'In Stock';
      return `
      <article class="item-card">
        <a href="${href}" class="item-media" tabindex="-1" aria-hidden="true"><img src="${esc(safeUrl(r.mainImage) || FALLBACK)}" alt="" loading="lazy"></a>
        <div class="item-body">
          <p class="item-meta">${r.brand ? `<span>${esc(r.brand)}</span>` : ''}${r.stock === 'Out of Stock' ? '<span class="item-stock is-out">Out of stock</span>' : `<span class="item-stock${req ? ' is-request' : ''}">${icon(req ? 'i-clock' : 'i-check')}${req ? esc(r.stock) : 'In stock'}</span>`}</p>
          <h3><a href="${href}">${esc(r.title)}</a></h3>
          <p>${esc(r.description)}</p>
          <div class="item-foot"><span class="item-link">View details${icon('i-arrow')}</span></div>
        </div>
      </article>`;
    }).join('');
    $('pd-related').hidden = false;
    window.siteMotion.reveal($('pd-related-grid'));
  }
})();
