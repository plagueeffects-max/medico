// Medico rental page: everything offered for rent, or one product with dates, units and a live rent, added to the cart.
// Nothing is charged and nothing is reserved until staff confirm the order. Text from the server uses textContent only.
(() => {
  const MAX_DAYS = 60; // same limits as api/_lib/shop-rental.js
  const MAX_QTY = 5;

  function init() {
    const C = window.MedicoCart;
    const form = document.getElementById('rent-form');
    if (!C || !form) return;
    const { h, money, api, messageFor } = C;
    const $ = (id) => document.getElementById(id);
    const note = $('rent-note');
    const alertEl = $('rent-alert');
    let product = null;

    const pad = (n) => String(n).padStart(2, '0');
    const today = (() => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; })();
    const dayCount = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;

    /* ---------- Which product ---------- */
    async function pickProduct() {
      const id = decodeURIComponent((location.pathname.match(/^\/rental\/([^/]+)/) || [])[1] || '');
      let all = [];
      try { all = await ProductsDB.load(); } catch { /* handled below */ }
      const found = all.find((p) => p.id === id);
      if (!id) { list(all.filter((p) => p.rentalOffered || p.rentable)); return null; }
      $('rent-title').hidden = false;
      $('rent-crumb').hidden = false;
      $('rent-crumb-here').textContent = found ? found.title : 'Rental';
      if (found) { $('rent-title').textContent = `Rent ${found.title}`; document.title = `Rent ${found.title} | Medico`; }
      if (found && found.rentable && found.rentPerDay > 0) return found;
      $('rent-missing').hidden = false;
      if (ProductsDB.failed) {
        $('rent-missing-title').textContent = 'The rental items did not load';
        $('rent-missing-text').textContent = 'Check your connection and reload the page, or call us and we will help you directly.';
      } else if (found) {
        $('rent-missing-title').textContent = 'Ask us about this one';
        $('rent-missing-text').textContent = 'It cannot be booked online yet. Send your dates and we will call you with the rent and the deposit.';
        $('rent-ask').dataset.product = found.title;
      } else {
        $('rent-missing-title').textContent = 'We could not find this item';
        $('rent-missing-text').textContent = 'It may have been removed. Tell us what you need and we will see what we can arrange.';
      }
      return null;
    }

    /** Everything offered for rent. Items without online booking open the enquiry form instead. */
    function list(items) {
      const grid = $('rent-grid');
      if (!items.length) {
        grid.replaceWith(h('div', { class: 'empty-block' },
          h('h2', {}, ProductsDB.failed ? 'The rental items did not load' : 'No equipment is listed for rent right now'),
          h('p', {}, ProductsDB.failed ? 'Check your connection and reload the page, or call us.' : 'Call us or send an enquiry and we will tell you what we can arrange.')));
        return;
      }
      grid.append(...items.map((p) => {
        const href = p.rentable ? `/rental/${encodeURIComponent(p.id)}` : ProductsDB.url(p);
        return h('article', { class: 'item-card' },
          h('a', { class: 'item-media', href, tabindex: -1, 'aria-hidden': 'true' }, h('img', { src: p.mainImage, alt: '', loading: 'lazy' })),
          h('div', { class: 'item-body' },
            p.brand ? h('p', { class: 'item-meta' }, h('span', {}, p.brand)) : null,
            h('h2', { class: 'rent-name' }, h('a', { href }, p.title)),
            h('p', {}, p.description),
            h('div', { class: 'item-foot' },
              p.rentable ? h('span', { class: 'rent-rate' }, h('strong', {}, money(Math.round(p.rentPerDay * 100))), ' a day') : null,
              p.rentable
                ? h('a', { class: 'btn btn-dark btn-sm card-act', href, 'aria-label': `Choose dates to rent ${p.title}` }, 'Choose dates')
                : h('button', { type: 'button', class: 'btn btn-outline btn-sm card-act', 'data-open-enquiry': '', 'data-mode': 'rental', 'data-product': p.title, 'aria-label': `Ask to rent ${p.title}` }, 'Ask to rent'))));
      }));
    }

    /* ---------- Totals ---------- */
    const rate = () => Math.round(product.rentPerDay * 100);
    const deposit = () => (product.rentalDeposit === undefined ? null : Math.round(product.rentalDeposit * 100));
    const qty = () => Number($('r-qty').value) || 1;
    function span() {
      const from = $('r-from').value;
      const to = $('r-to').value;
      if (!from || !to || to < from) return 0;
      return dayCount(from, to);
    }
    // The server prices the rental and checks the dates, so the cart never starts with a line that cannot be booked
    let price = null; let problem = ''; let seq = 0; let timer = 0;
    function draw() {
      const q = qty();
      $('rent-rate').textContent = `${money(rate())} a day`;
      $('rent-rent-label').textContent = price ? `Rent, ${price.days} ${price.days === 1 ? 'day' : 'days'}` : 'Rent';
      $('rent-rent').textContent = price ? money(price.rentPaise) : 'Choose dates';
      $('rent-deposit').textContent = deposit() === null ? 'We confirm on the call' : money(deposit() * q);
      alertEl.hidden = !problem;
      alertEl.textContent = problem;
    }
    function paint() {
      clearTimeout(timer);
      const mine = ++seq;
      const days = span();
      price = null; problem = '';
      note.textContent = '';
      if (!days || days > MAX_DAYS || $('r-from').value < today) { draw(); return; }
      timer = setTimeout(async () => {
        const res = await api('rental-quote', { method: 'POST', body: { productId: product.id, from: $('r-from').value, to: $('r-to').value, qty: qty() } });
        if (mine !== seq) return;
        price = res.ok ? res.data : null;
        problem = res.ok ? '' : messageFor(res);
        draw();
      }, 200);
    }

    /* ---------- Errors ---------- */
    const FIELDS = { from: 'r-from', to: 'r-to' };
    const setError = (f, msg) => {
      const el = $(FIELDS[f]);
      $(`${FIELDS[f]}-error`).textContent = msg || '';
      el.closest('.field').classList.toggle('has-error', Boolean(msg));
      if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    };
    $('r-from').addEventListener('change', () => {
      $('r-to').min = $('r-from').value || today;
      if ($('r-to').value && $('r-to').value < $('r-from').value) $('r-to').value = $('r-from').value;
    });
    ['r-from', 'r-to', 'r-qty'].forEach((id) => $(id).addEventListener('change', () => { setError('from', ''); setError('to', ''); paint(); }));

    function validate() {
      const bad = [];
      const fail = (f, m) => { setError(f, m); bad.push(f); };
      const from = $('r-from').value;
      const to = $('r-to').value;
      if (!from) fail('from', 'Choose the first day.');
      else if (from < today) fail('from', 'The first day cannot be in the past.');
      if (!to) fail('to', 'Choose the last day.');
      else if (from && to < from) fail('to', 'The last day must be on or after the first day.');
      else if (from && dayCount(from, to) > MAX_DAYS) fail('to', `For more than ${MAX_DAYS} days, please call us.`);
      if (bad.length) $(FIELDS[bad[0]]).focus();
      return !bad.length;
    }

    function onSubmit(e) {
      e.preventDefault();
      if (!validate() || problem) return;
      const r = C.add(product.id, qty(), { from: $('r-from').value, to: $('r-to').value });
      C.empty(note);
      if (!r.ok) { note.textContent = 'Your cart is full. Remove something from it first.'; return; }
      note.append(r.capped ? `You can rent up to ${MAX_QTY} units at a time. ` : 'Added to your cart. ', h('a', { href: '/cart' }, 'View cart'));
    }

    (async () => {
      product = await pickProduct();
      if (!product) return;
      form.hidden = false;
      if (product.mainImage) { $('rent-photo').src = product.mainImage; $('rent-photo').hidden = false; }
      $('r-from').min = today;
      $('r-to').min = today;
      for (let n = 1; n <= MAX_QTY; n += 1) $('r-qty').append(h('option', { value: n }, `${n} ${n === 1 ? 'unit' : 'units'}`));
      draw();
      form.addEventListener('submit', onSubmit);
    })();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
