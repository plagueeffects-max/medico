// Medico cart: the shared shop helpers (window.MedicoCart) and the cart page.
// The cart holds product ids, quantities and rental dates only. Prices always come from POST /api/shop/quote.
// Everything shown from the server or the customer is set with textContent, never innerHTML.
(() => {
  const KEY = 'medico_cart_v1';
  const MAX_QTY = 10; // same cap as api/_lib/shop-validate.js
  const MAX_LINES = 20;
  const MAX_RENT = 5; // units of one rental, as in api/_lib/shop-rental.js
  const LATER = 'We confirm on the call';

  /* ---------- Small helpers shared by cart, checkout, order and rental ---------- */
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** Build an element. Strings become text nodes. Keys starting with "on" are event listeners. */
  const h = (tag, props, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return n;
  };
  const icon = (id) => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `/assets/icons.svg#${id}`);
    svg.append(use);
    return svg;
  };
  const clear = (node) => { while (node.firstChild) node.firstChild.remove(); return node; };

  /** 1245000 paise -> "₹12,450". Decimals only when there are paise. */
  const money = (paise) => {
    const n = Number(paise);
    if (!Number.isFinite(n)) return '';
    const rupees = n / 100;
    return `₹${rupees.toLocaleString('en-IN', Number.isInteger(rupees) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  /** POST or GET the shop API. Never throws: a dead network comes back as code "offline". */
  async function api(route, { method = 'GET', body, query, headers = {} } = {}) {
    const url = `/api/shop/${route}${query ? `?${new URLSearchParams(query)}` : ''}`;
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      return { ok: false, status: 0, data: { success: false, code: 'offline' } };
    }
    let data = null;
    try { data = await res.json(); } catch { data = { success: false, code: 'server_error' }; }
    return { ok: res.ok && data && data.success === true, status: res.status, data: data || {} };
  }

  /** Plain words for a failed reply. The server's own text is used when it is already written for customers. */
  const messageFor = (res) => {
    const d = res.data || {};
    switch (d.code) {
      case 'offline': return 'No internet connection. Check your connection and try again.';
      case 'shop_closed': return 'The shop is not taking orders right now. Please call us or send an enquiry.';
      case 'too_many_orders': return 'You have unpaid orders waiting. Please finish them or wait for them to expire, or call us.';
      case 'too_many_requests': return 'You already have orders waiting for our call. Please wait for it, or contact us.';
      case 'pincode_unserviceable': return 'Sorry, this area is not deliverable. We deliver within Jammu and Kashmir only.';
      case 'over_limit': return 'This order is too large to place online. Please call us.';
      case 'payments_unavailable': return 'Payments are not available right now. Please try again shortly, or call us.';
      case 'server_error': return 'Something went wrong on our side. Please try again in a moment.';
      default: return d.message || 'Something went wrong. Please try again.';
    }
  };

  /* ---------- Cart storage ---------- */
  let memory = [];
  let persisted = true;
  const listeners = new Set();

  const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  /** A rental line is the product plus its dates, so the same bed can be rented twice and bought once. */
  const keyOf = (l) => (l.from ? `${l.id}|${l.from}|${l.to}` : l.id);
  const maxOf = (l) => (l.from ? MAX_RENT : MAX_QTY);
  const clean = (raw) => {
    if (!Array.isArray(raw)) return [];
    const seen = new Map();
    for (const it of raw) {
      const id = it && typeof it.id === 'string' ? it.id.slice(0, 100) : '';
      const rental = Boolean(it && isDay(it.from) && isDay(it.to));
      const line = rental ? { id, from: it.from, to: it.to } : { id };
      const qty = Math.floor(Number(it && it.qty)) + (seen.has(keyOf(line)) ? seen.get(keyOf(line)).qty : 0);
      if (id && qty >= 1) seen.set(keyOf(line), { ...line, qty: Math.min(maxOf(line), qty) });
    }
    return [...seen.values()].slice(0, MAX_LINES);
  };
  const read = () => {
    try { return clean(JSON.parse(localStorage.getItem(KEY) || '[]')); } catch { persisted = false; return memory; }
  };
  const write = (items) => {
    memory = items;
    try { localStorage.setItem(KEY, JSON.stringify(items)); } catch { persisted = false; }
    listeners.forEach((fn) => fn(items));
    paintBadge();
  };

  // The unpaid order this tab already started, so a changed order replaces it instead of competing with it
  const OPEN = 'medico_open_order';
  const openOrder = {
    get() { try { return JSON.parse(sessionStorage.getItem(OPEN)) || null; } catch { return null; } },
    set(o) { try { if (o) sessionStorage.setItem(OPEN, JSON.stringify(o)); else sessionStorage.removeItem(OPEN); } catch { /* private mode */ } },
  };

  // The discount code typed in the cart, kept for the checkout page of this visit
  const keep = (key) => {
    let memory = '';
    return {
      get() { try { return sessionStorage.getItem(key) || ''; } catch { return memory; } },
      set(v) { memory = v; try { if (v) sessionStorage.setItem(key, v); else sessionStorage.removeItem(key); } catch { /* private mode */ } },
    };
  };
  const code = keep('medico_code');

  /** The "Discount code" field. Returns show(quote). */
  function codeBox(root, store, refresh) {
    const input = h('input', { id: `${root.id}-input`, type: 'text', maxlength: 20, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'aria-describedby': `${root.id}-note` });
    input.value = store.get();
    const note = h('p', { class: 'code-note', id: `${root.id}-note`, role: 'status' });
    const apply = () => { store.set(input.value.trim().toUpperCase()); refresh(); };
    const entry = h('div', { class: 'code-entry' }, h('label', { for: input.id }, 'Discount code'),
      h('div', { class: 'code-row' }, input, h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: apply }, 'Apply')));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
    root.append(entry, note);
    return (q) => {
      if (!q) return;
      const on = q.offer && q.offer.code;
      entry.hidden = Boolean(on);
      clear(note);
      if (on) note.append(`Code ${on} applied. `, h('button', { type: 'button', class: 'link-btn', onclick: () => { store.set(''); input.value = ''; refresh(); } }, 'Remove'));
      else if (q.codeError) note.textContent = q.codeError;
      note.classList.toggle('is-error', !on && Boolean(q.codeError));
    };
  }
  const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const span = (l) => (l.from === l.to ? `Rent on ${day(l.from)}` : `Rent ${day(l.from)} to ${day(l.to)}`);

  /** The totals of a cart or an order. What staff still have to say is never shown as zero or free. */
  function paintSums(dl, q) {
    clear(dl);
    const row = (label, value, cls) => dl.append(h('div', { class: cls }, h('dt', {}, label), h('dd', {}, value)));
    if (!q) { row('Total', '…', 'sum-total'); return; }
    const open = q.open || {};
    const part = (paise, isOpen) => (isOpen ? (paise ? `${money(paise)} plus items to confirm` : LATER) : money(paise));
    if (q.items.length) row('Products', part(q.subtotalPaise, open.price));
    if (q.rentals.length) {
      row('Rent', money(q.rentPaise));
      row('Refundable deposit', part(q.depositPaise, open.deposit));
    }
    const label = q.offer ? q.offer.name : q.offerLabel;
    if (q.discountPaise) row(label ? `Discount: ${label}` : 'Discount', `−${money(q.discountPaise)}`, 'sum-discount');
    // An order declined before delivery was agreed says nothing about it, instead of promising it free
    if (q.status !== 'cancelled' || q.deliveryPaise) row('Delivery', open.delivery ? LATER : q.deliveryPaise ? money(q.deliveryPaise) : 'Free');
    const isOpen = open.price || open.deposit || open.delivery;
    row(isOpen ? 'Total so far' : 'Total', isOpen && !q.totalPaise ? LATER : money(q.totalPaise), 'sum-total');
  }
  /** The short list of what is in an order, for the checkout and the order page. */
  function paintLines(ul, q) {
    clear(ul).append(
      ...q.items.map((l) => h('li', {}, h('span', {}, `${l.title || 'Item'} ×\u00a0${l.qty}`), h('span', {}, l.unitPaise == null ? 'Price on the call' : money(l.unitPaise * l.qty)))),
      ...q.rentals.map((l) => h('li', {}, h('span', {}, `${l.title || 'Item'} ×\u00a0${l.qty}`, h('small', {}, span(l), l.status === 'cancelled' ? ', cancelled' : '')), h('span', {}, l.rentPaise == null ? '' : money(l.rentPaise)))));
  }

  // Links of orders placed in this browser, so an order page opens again without its private link
  const ORDERS = 'medico_orders';
  const orders = {
    all() { try { const o = JSON.parse(localStorage.getItem(ORDERS)); return o && typeof o === 'object' ? o : {}; } catch { return {}; } },
    token(id) { return String(this.all()[id] || ''); },
    keep(id, token) {
      const rest = Object.entries(this.all()).filter(([k]) => k !== id).slice(-19);
      try { localStorage.setItem(ORDERS, JSON.stringify(Object.fromEntries([...rest, [id, token]]))); return true; } catch { return false; }
    },
    // The token sits after "#", so it never reaches a server log or a Referer header
    link: (id, token, extra = '') => `/order/${encodeURIComponent(id)}#t=${encodeURIComponent(token)}${extra}`,
  };

  const Cart = {
    openOrder, orders, code, codeBox, paintSums, paintLines, keyOf,
    items: read,
    count: () => read().reduce((n, i) => n + i.qty, 0),
    get persisted() { return persisted; },
    /** dates: { from, to } makes it a rental. */
    add(id, qty = 1, dates = {}) {
      const items = read();
      const max = maxOf(dates);
      const line = items.find((i) => keyOf(i) === keyOf({ id, ...dates }));
      if (!line && items.length >= MAX_LINES) return { ok: false, reason: 'lines' };
      const before = line ? line.qty : 0;
      const next = Math.min(max, before + qty);
      if (line) line.qty = next; else items.push({ id, ...dates, qty: next });
      write(items);
      window.MedicoHit?.(dates.from ? 'rentcart' : 'cart', id);
      window.MedicoHit?.('step', 'cart');
      return { ok: true, qty: next, capped: before + qty > max };
    },
    setQty(key, qty) {
      write(read().map((i) => (keyOf(i) === key ? { ...i, qty: Math.min(maxOf(i), Math.floor(Number(qty))) } : i)).filter((i) => i.qty >= 1));
    },
    remove: (key) => write(read().filter((i) => keyOf(i) !== key)),
    /** The cart in the shape the server reads. */
    body() {
      const all = read();
      return { items: all.filter((l) => !l.from), rentals: all.filter((l) => l.from) };
    },
    /** Called only once the order is placed. */
    clear() {
      for (const l of read()) window.MedicoHit?.(l.from ? 'rentbought' : 'bought', l.id);
      window.MedicoHit?.('step', 'order');
      window.MedicoHit?.('ordersrc', window.MedicoHit.source());
      write([]);
      code.set('');
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    quote: (pincode) => api('quote', { method: 'POST', body: { ...Cart.body(), ...(pincode ? { pincode } : {}), ...(code.get() ? { code: code.get() } : {}), ...(openOrder.get() ? { replaces: openOrder.get() } : {}) } }),
    MAX_QTY, h, icon, money, api, messageFor,
  };
  Cart.empty = clear; // Cart.clear() empties the cart; Cart.empty(node) empties a DOM node
  window.MedicoCart = Cart;

  /* ---------- Header badge ---------- */
  function paintBadge() {
    const n = Cart.count();
    document.querySelectorAll('[data-cart-count]').forEach((b) => {
      b.hidden = n === 0;
      b.textContent = n > 99 ? '99+' : String(n);
    });
    const link = document.getElementById('header-cart');
    if (link) link.setAttribute('aria-label', n ? `Cart, ${n} ${n === 1 ? 'item' : 'items'}` : 'Cart');
  }
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) { listeners.forEach((fn) => fn(read())); paintBadge(); }
  });

  /* ---------- Cart page ---------- */
  function initCartPage() {
    const root = document.getElementById('cart-page');
    if (!root) return;
    const $ = (id) => document.getElementById(id);
    const linesEl = $('cart-lines');
    const emptyEl = $('cart-empty');
    const contentEl = $('cart-content');
    const statusEl = $('cart-status');
    const goEl = $('cart-go');
    const goNote = $('cart-go-note');
    let latest = null; // last good quote
    let seq = 0;
    let timer = 0;
    const images = new Map();

    if (!persisted) $('cart-storage').hidden = false;

    const showCode = codeBox($('cart-code'), code, () => requote());
    const say = (text) => { statusEl.textContent = text || ''; };

    function lineProblem(l) {
      if (l.ok) return null;
      switch (l.reason) {
        case 'out_of_stock':
          return l.available > 0
            ? { text: `Only ${l.available} in stock.`, fix: { label: `Set to ${l.available}`, qty: l.available } }
            : { text: 'Sold out right now. Remove it to continue, or call us.' };
        case 'qty_limit':
          return { text: `Online orders are limited to ${l.maxQty || MAX_QTY} of one item.`, fix: { label: `Set to ${l.maxQty || MAX_QTY}`, qty: l.maxQty || MAX_QTY } };
        case 'not_found':
          return { text: 'This item is no longer listed. Remove it to continue.' };
        default: // a rental: the server says which day is full, or that the dates have passed
          return { text: l.message || 'This item cannot be ordered right now.', dates: true };
      }
    }

    function renderLine(l, title) {
      const key = keyOf(l);
      const max = maxOf(l);
      const qty = (Cart.items().find((i) => keyOf(i) === key) || { qty: l.qty }).qty;
      const name = l.title || title || l.id;
      const problem = lineProblem(l);
      const href = `/${l.from ? 'rental' : 'product'}/${encodeURIComponent(l.id)}`;
      const amount = l.from ? l.rentPaise : l.linePaise;
      const img = images.get(l.id);
      const input = h('input', {
        type: 'number', inputmode: 'numeric', min: 1, max, value: qty, class: 'qty-input',
        'aria-label': `Quantity of ${name}`, autocomplete: 'off',
        "data-act": "qty",
        onchange: (e) => { Cart.setQty(key, e.target.value || 1); renderFromCart(); requote(); },
      });
      const step = (d) => () => { Cart.setQty(key, Math.max(1, Math.min(max, qty + d))); renderFromCart(); requote(); };
      return h('li', { class: `cart-line${problem ? ' has-issue' : ''}`, 'data-id': key },
        h('a', { class: 'cart-thumb', href, tabindex: -1, 'aria-hidden': 'true' }, img ? h('img', { src: img, alt: '', loading: 'lazy' }) : null),
        h('div', { class: 'cart-info' },
          h('a', { class: 'cart-title', href }, name),
          l.from ? h('p', { class: 'cart-unit' }, span(l), l.days ? `, ${l.days} ${l.days === 1 ? 'day' : 'days'}` : '') : null,
          l.from && l.ok && l.days ? h('p', { class: 'cart-unit' }, l.depositPaise == null ? 'Refundable deposit: we confirm it on the call' : `Refundable deposit ${money(l.depositPaise)}`) : null,
          l.unitPaise != null ? h('p', { class: 'cart-unit' }, `${money(l.unitPaise)} each`) : null,
          !l.from && l.ok && l.unitPaise === null ? h('p', { class: 'cart-unit' }, 'We confirm the price on the call') : null,
          problem ? h('p', { class: 'cart-issue', role: 'alert' }, problem.text) : null,
          problem && (problem.fix || problem.dates)
            ? h('p', { class: 'cart-issue-actions' },
              problem.fix ? h('button', { type: 'button', class: 'link-btn', 'data-act': 'fix', onclick: () => { Cart.setQty(key, problem.fix.qty); renderFromCart(); requote(); } }, problem.fix.label) : null,
              problem.dates ? h('a', { class: 'link-btn', href }, 'Choose other dates') : null)
            : null),
        h('div', { class: 'qty', role: 'group', 'aria-label': `Quantity for ${name}` },
          h('button', { type: 'button', class: 'qty-btn', 'data-act': 'minus', 'aria-label': `One fewer ${name}`, disabled: qty <= 1, onclick: step(-1) }, icon('i-minus')),
          input,
          h('button', { type: 'button', class: 'qty-btn', 'data-act': 'plus', 'aria-label': `One more ${name}`, disabled: qty >= max, onclick: step(1) }, icon('i-plus'))),
        h('p', { class: 'cart-line-total' }, amount != null ? money(amount) : ''),
        h('button', { type: 'button', class: 'cart-remove', 'data-act': 'remove', 'aria-label': `Remove ${name} from the cart`, onclick: () => { Cart.remove(key); say(`${name} removed from the cart.`); renderFromCart(); requote(); } }, 'Remove'));
    }

    function renderSummary(q) {
      paintSums($('sum-rows'), q);
      showCode(q);
      $('sum-note').textContent = q && q.mode === 'confirm' ? 'You pay nothing now. We call you to confirm the order and how to pay.' : `${q && q.mode === 'online' ? 'Prices include GST. ' : ''}You see this same total again before you pay.`;
      let note = '';
      let can = false;
      if (q) {
        can = q.canOrder;
        if (!q.shopOpen) note = 'The shop is not taking orders right now. Please call us or send an enquiry.';
        else if (q.overLimit) note = 'This order is too large to place online. Please call us.';
        else if ([...q.items, ...q.rentals].some((i) => !i.ok)) note = 'Fix the items marked above to continue.';
      }
      goEl.setAttribute('aria-disabled', String(!can));
      goEl.tabIndex = can ? 0 : -1;
      goNote.textContent = note;
    }

    /** Replace the lines and keep keyboard focus on the same control, so a stepper stays usable. */
    function rebuild(nodes) {
      const a = document.activeElement;
      const li = a && a.closest && a.closest('.cart-line');
      const was = li ? { id: li.dataset.id, act: a.dataset.act } : null;
      clear(linesEl).append(...nodes);
      if (!was) return;
      const row = [...linesEl.children].find((n) => n.dataset.id === was.id);
      const target = row && ((was.act && row.querySelector(`[data-act="${was.act}"]:not(:disabled)`)) || row.querySelector('[data-act="qty"]'));
      (target || $('cart-title')).focus();
    }

    /** Draw from what we already know (titles from the last quote), then the quote replaces it. */
    function renderFromCart() {
      const items = Cart.items();
      emptyEl.hidden = items.length > 0;
      contentEl.hidden = items.length === 0;
      if (!items.length) { latest = null; return; }
      const byKey = new Map((latest ? [...latest.items, ...latest.rentals] : []).map((l) => [keyOf(l), l]));
      rebuild(items.map((i) => {
        const known = byKey.get(keyOf(i));
        const at = (paise) => (paise != null ? (paise / known.qty) * i.qty : paise);
        return renderLine(known ? { ...known, qty: i.qty, linePaise: at(known.linePaise), rentPaise: at(known.rentPaise), depositPaise: at(known.depositPaise) } : { ...i, ok: true }, null);
      }));
    }

    async function requote() {
      clearTimeout(timer);
      const items = Cart.items();
      if (!items.length) return;
      const mine = ++seq;
      contentEl.setAttribute('aria-busy', 'true');
      timer = setTimeout(async () => {
        const res = await Cart.quote();
        if (mine !== seq) return;
        contentEl.removeAttribute('aria-busy');
        $('cart-error').hidden = res.ok;
        if (!res.ok) {
          $('cart-error-text').textContent = messageFor(res);
          renderSummary(null);
          return;
        }
        latest = res.data;
        // The server's reasons and prices replace the quick draw.
        if (!Cart.items().length) return;
        const lines = [...res.data.items, ...res.data.rentals];
        rebuild(lines.map((l) => renderLine(l, null)));
        renderSummary(res.data);
        if (lines.some((l) => !l.ok)) say('Some items in your cart need attention.');
      }, 250);
    }

    $('cart-retry').addEventListener('click', requote);
    goEl.addEventListener('click', (e) => { if (goEl.getAttribute('aria-disabled') === 'true') e.preventDefault(); });
    window.addEventListener('storage', (e) => { if (e.key === KEY) { renderFromCart(); requote(); } });

    // Product pictures are optional: the cart still works if the catalogue cannot load.
    (async () => {
      try {
        if (typeof ProductsDB !== 'undefined') (await ProductsDB.load()).forEach((p) => { if (p.mainImage) images.set(p.id, p.mainImage); });
      } catch { /* pictures are optional */ }
      renderFromCart();
    })();
    renderFromCart();
    renderSummary(null);
    requote();
  }

  document.addEventListener('DOMContentLoaded', () => { paintBadge(); initCartPage(); });
})();
