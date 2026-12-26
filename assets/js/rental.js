// Medico rental request page: dates, units, a live rent and deposit total, then a request that staff confirm.
// Nothing is charged and nothing is reserved by sending it. Text from the server or the customer uses textContent only.
(() => {
  const MAX_DAYS = 60; // same limits as api/_lib/shop-rental.js
  const MAX_QTY = 5;

  function init() {
    const C = window.MedicoCart;
    const form = document.getElementById('rent-form');
    if (!C || !form) return;
    const { h, money, api, messageFor } = C;
    const $ = (id) => document.getElementById(id);
    const send = $('rent-send');
    const statusEl = $('rent-status');
    const alertEl = $('rent-alert');
    let product = null;
    let busy = false;

    const pad = (n) => String(n).padStart(2, '0');
    const today = (() => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; })();
    const prettyDate = (iso) => {
      const [y, m, d] = iso.split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    };
    const dayCount = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;

    /* ---------- Which product ---------- */
    async function pickProduct() {
      const id = new URLSearchParams(location.search).get('product') || '';
      let all = [];
      try { all = await ProductsDB.load(); } catch { /* handled below */ }
      const found = all.find((p) => p.id === id);
      if (!id) { list(all.filter((p) => p.rentalOffered || p.rentable)); return null; }
      $('rent-title').hidden = false;
      $('rent-crumb').hidden = false;
      $('rent-crumb-here').textContent = found ? found.title : 'Request a rental';
      if (found) $('rent-title').textContent = `Rent: ${found.title}`;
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
        const href = p.rentable ? `/rental.html?product=${encodeURIComponent(p.id)}` : ProductsDB.url(p);
        return h('article', { class: 'item-card' },
          h('a', { class: 'item-media', href, tabindex: -1, 'aria-hidden': 'true' }, h('img', { src: p.mainImage, alt: '', loading: 'lazy' })),
          h('div', { class: 'item-body' },
            p.brand ? h('p', { class: 'item-meta' }, h('span', {}, p.brand)) : null,
            h('h2', { class: 'rent-name' }, h('a', { href }, p.title)),
            h('p', {}, p.description),
            h('div', { class: 'item-foot' },
              p.rentable ? h('span', { class: 'rent-rate' }, h('strong', {}, money(Math.round(p.rentPerDay * 100))), ' a day') : null,
              p.rentable
                ? h('a', { class: 'btn btn-dark btn-sm card-act', href, 'aria-label': `Request rental of ${p.title}` }, 'Request rental')
                : h('button', { type: 'button', class: 'btn btn-outline btn-sm card-act', 'data-open-enquiry': '', 'data-mode': 'rental', 'data-product': p.title, 'aria-label': `Ask to rent ${p.title}` }, 'Ask to rent'))));
      }));
    }

    /* ---------- Totals ---------- */
    const rate = () => Math.round(product.rentPerDay * 100);
    const deposit = () => Math.round(product.rentalDeposit * 100);
    const qty = () => Number($('r-qty').value) || 1;
    function span() {
      const from = $('r-from').value;
      const to = $('r-to').value;
      if (!from || !to || to < from) return 0;
      return dayCount(from, to);
    }
    // The server prices the rental, so the total here is the one staff will see
    let price = null; let failed = false; let seq = 0; let timer = 0; let codeText = '';
    const code = { get: () => codeText, set: (v) => { codeText = v; } };
    const showCode = C.codeBox($('rent-code'), code, () => paint());
    function draw() {
      const days = price ? price.days : 0;
      const q = qty();
      $('rent-rent').textContent = price ? money(price.rentPaise) : failed ? 'Price did not load' : 'Choose dates';
      C.paintDiscount($('rent-discount'), price ? price.discountPaise : 0, price && price.offer ? price.offer.name : '');
      $('rent-deposit').textContent = money(deposit() * q);
      $('rent-total').textContent = price ? money(price.totalPaise) : '';
      $('rent-code').hidden = !price;
      showCode(price);
      $('rent-days').textContent = days
        ? `${money(rate())} a day × ${days} ${days === 1 ? 'day' : 'days'} × ${q} ${q === 1 ? 'unit' : 'units'}, from ${prettyDate($('r-from').value)} to ${prettyDate($('r-to').value)}. The deposit is returned when the equipment comes back in good order.`
        : `${money(rate())} a day. The deposit is returned when the equipment comes back in good order.`;
    }
    function paint() {
      clearTimeout(timer);
      const mine = ++seq;
      const days = span();
      if (!days || days > MAX_DAYS || $('r-from').value < today) { price = null; failed = false; draw(); return; }
      timer = setTimeout(async () => {
        const res = await api('rental-quote', { method: 'POST', body: { productId: product.id, from: $('r-from').value, to: $('r-to').value, qty: qty(), code: codeText } });
        if (mine !== seq) return;
        price = res.ok ? res.data : null;
        failed = !res.ok;
        draw();
      }, 200);
    }

    /* ---------- Errors ---------- */
    const FIELDS = { from: 'r-from', to: 'r-to', qty: 'r-qty', name: 'r-name', phone: 'r-phone', email: 'r-email', consent: 'r-consent' };
    const setError = (f, msg) => {
      const el = $(FIELDS[f]);
      $(`${FIELDS[f]}-error`).textContent = msg || '';
      const wrap = el.closest('.field');
      if (wrap) wrap.classList.toggle('has-error', Boolean(msg));
      if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    };
    Object.keys(FIELDS).forEach((f) => {
      const el = $(FIELDS[f]);
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => { setError(f, ''); alertEl.hidden = true; });
      if (['from', 'to', 'qty'].includes(f)) el.addEventListener('change', paint);
    });
    $('r-from').addEventListener('change', () => {
      $('r-to').min = $('r-from').value || today;
      if ($('r-to').value && $('r-to').value < $('r-from').value) $('r-to').value = $('r-from').value;
      paint();
    });
    const showAlert = (text, actions = []) => {
      C.empty(alertEl);
      alertEl.append(h('p', {}, text));
      if (actions.length) alertEl.append(h('p', { class: 'notice-actions' }, actions));
      alertEl.hidden = false;
      alertEl.focus();
    };

    function validate() {
      const bad = [];
      const fail = (f, m) => { setError(f, m); bad.push(f); };
      Object.keys(FIELDS).forEach((f) => setError(f, ''));
      const from = $('r-from').value;
      const to = $('r-to').value;
      if (!from) fail('from', 'Choose the first day.');
      else if (from < today) fail('from', 'The first day cannot be in the past.');
      if (!to) fail('to', 'Choose the last day.');
      else if (from && to < from) fail('to', 'The last day must be on or after the first day.');
      else if (from && dayCount(from, to) > MAX_DAYS) fail('to', `Rentals longer than ${MAX_DAYS} days need a call. Please send an enquiry.`);
      if (!window.MedicoForm.isName($('r-name').value.trim())) fail('name', 'Enter your name.');
      if (!window.MedicoForm.isMobile($('r-phone').value)) fail('phone', 'Enter a 10-digit mobile number.');
      const email = $('r-email').value.trim();
      if (email && !window.MedicoForm.isEmail(email)) fail('email', 'Use a full address, such as name@gmail.com, or leave it empty.');
      if (!$('r-consent').checked) fail('consent', 'Tick the box to agree before you send the request.');
      if (bad.length) {
        $(FIELDS[bad[0]]).focus();
        statusEl.textContent = bad.length === 1 ? 'One field needs attention.' : `${bad.length} fields need attention.`;
      }
      return !bad.length;
    }

    function serverError(res) {
      const d = res.data || {};
      const m = d.message || '';
      switch (d.code) {
        case 'bad_dates': {
          const f = /start|first/i.test(m) ? 'from' : 'to';
          setError(f, m); return $(FIELDS[f]).focus();
        }
        case 'bad_qty': setError('qty', m); return $('r-qty').focus();
        case 'consent_required': setError('consent', 'Tick the box to agree before you send the request.'); return $('r-consent').focus();
        case 'bad_buyer': {
          const f = /name/i.test(m) ? 'name' : /mobile|phone/i.test(m) ? 'phone' : /email/i.test(m) ? 'email' : null;
          if (f) { setError(f, m); return $(FIELDS[f]).focus(); }
          return showAlert(m);
        }
        case 'price_changed':
          seq += 1; price = d.quote || null; failed = !price; draw();
          return showAlert(m);
        case 'no_availability':
          return showAlert(d.firstFullDay ? `Not enough units are free on ${prettyDate(d.firstFullDay)}. Please try other dates, or call us.` : 'We do not have that many units for those dates. Please try other dates or fewer units, or call us.',
            [h('a', { class: 'btn btn-outline btn-sm', href: document.querySelector('a[href^="tel:"]').getAttribute('href') }, 'Call us')]);
        default:
          return showAlert(messageFor(res), d.code === 'offline' ? [] : [h('a', { class: 'btn btn-outline btn-sm', href: document.querySelector('a[href^="tel:"]').getAttribute('href') }, 'Call us')]);
      }
    }

    async function onSubmit(e) {
      e.preventDefault();
      if (busy) return;
      alertEl.hidden = true;
      if (!validate()) return;
      busy = true;
      send.disabled = true;
      send.setAttribute('aria-busy', 'true');
      statusEl.textContent = 'Sending your request…';
      const res = await api('rental', {
        method: 'POST',
        body: {
          productId: product.id,
          from: $('r-from').value,
          to: $('r-to').value,
          qty: qty(),
          code: codeText,
          expectedTotalPaise: price ? price.totalPaise : 0, // 0: no total seen yet, so the server sends one back to check
          buyer: { name: $('r-name').value.trim(), phone: $('r-phone').value.trim(), email: $('r-email').value.trim() },
          consent: { data: true },
        },
      });
      busy = false;
      send.disabled = false;
      send.removeAttribute('aria-busy');
      statusEl.textContent = '';
      if (!res.ok) return serverError(res);

      const d = res.data;
      form.hidden = true;
      $('rent-done').hidden = false;
      $('rent-done-text').textContent = 'Thank you. This is a request, so nothing has been reserved or charged yet. Our staff will call the number you gave to confirm availability, the dates and how to pay.';
      const rows = $('rent-done-rows');
      C.empty(rows);
      [
        ['Request number', String(d.requestId)],
        ['Item', product.title],
        ['Dates', `${prettyDate($('r-from').value)} to ${prettyDate($('r-to').value)} (${d.days} ${d.days === 1 ? 'day' : 'days'})`],
        ['Units', String(qty())],
        ['Rent', money(d.rentPaise)],
        ...(d.discountPaise ? [[`Discount: ${d.offer.name}`, `−${money(d.discountPaise)}`]] : []),
        ['Refundable deposit', money(d.depositPaise)],
      ].forEach(([k, v]) => rows.append(h('div', {}, h('dt', {}, k), h('dd', {}, v))));
      $('rent-done-title').focus();
    }

    (async () => {
      product = await pickProduct();
      if (!product) return;
      form.hidden = false;
      $('rent-product').textContent = product.title;
      if (product.mainImage) { $('rent-photo').src = product.mainImage; $('rent-photo').hidden = false; }
      $('r-from').min = today;
      $('r-to').min = today;
      for (let n = 1; n <= MAX_QTY; n += 1) $('r-qty').append(h('option', { value: n }, `${n} ${n === 1 ? 'unit' : 'units'}`));
      paint();
      form.addEventListener('submit', onSubmit);
    })();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
