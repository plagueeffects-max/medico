// Medico checkout: one page, contact + address + consent, then Razorpay.
// The server prices everything. This page sends ids, quantities and the total the customer saw.
// Server and customer text is set with textContent only. Nothing personal is ever logged.
(() => {
  const STATES = [
    'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh',
    'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
    'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
    'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
    'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  ];
  const RAZORPAY_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
  const PAID = ['paid', 'packed', 'shipped', 'delivered'];

  function init() {
    const C = window.MedicoCart;
    const form = document.getElementById('co-form');
    if (!C || !form) return;
    const { h, money, api, messageFor } = C;
    const $ = (id) => document.getElementById(id);
    const items = C.items();
    if (!items.length) { $('co-empty').hidden = false; return; }
    form.hidden = false;

    const payBtn = $('co-pay');
    const statusEl = $('co-status');
    const alertEl = $('co-alert');
    STATES.forEach((s) => $('c-state').append(h('option', { value: s }, s)));

    let quote = null;
    let shownTotal = null; // the total the customer last saw on screen
    let busy = false;
    let key = null; // idempotency key; a new one whenever the cart or the details change
    let lastPrint = '';
    let qSeq = 0;
    let pinTimer = 0;
    const { openOrder } = C;
    let locked = false; // set when a payment may exist and a second one must not be started

    /* ---------- Fields and errors ---------- */
    const FIELDS = ['name', 'phone', 'email', 'line1', 'city', 'state', 'pincode', 'gstin', 'consent'];
    const input = (f) => $(`c-${f}`);
    const setError = (f, msg) => {
      const el = input(f);
      const err = $(`c-${f}-error`);
      if (!el || !err) return;
      err.textContent = msg || '';
      const wrap = el.closest('.field') || el.closest('.co-consent');
      if (wrap && wrap.classList.contains('field')) wrap.classList.toggle('has-error', Boolean(msg));
      if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    };
    FIELDS.forEach((f) => {
      const el = input(f);
      if (!el) return;
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => { setError(f, ''); if (!busy) clearAlert(); });
    });

    const phoneDigits = (v) => {
      let d = String(v || '').replace(/\D/g, '');
      if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
      else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
      return d;
    };
    const val = (f) => input(f).value.trim();

    /** Same rules as api/_lib/shop-validate.js. The server checks again; this only saves a round trip. */
    function validate() {
      const bad = [];
      const fail = (f, msg) => { setError(f, msg); bad.push(f); };
      FIELDS.forEach((f) => setError(f, ''));
      if (val('name').length < 2) fail('name', 'Enter your name.');
      if (!/^[6-9]\d{9}$/.test(phoneDigits(val('phone')))) fail('phone', 'Enter a valid 10-digit mobile number.');
      if (val('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val('email'))) fail('email', 'Enter a valid email address, or leave it empty.');
      if (val('line1').length < 5) fail('line1', 'Enter your delivery address.');
      if (val('city').length < 2) fail('city', 'Enter your city or town.');
      if (!val('state')) fail('state', 'Choose a state or union territory.');
      if (!/^[1-9]\d{5}$/.test(val('pincode'))) fail('pincode', 'Enter a valid 6-digit PIN code.');
      const gstin = val('gstin').toUpperCase();
      if (gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) fail('gstin', 'This GSTIN is not in a valid format. Leave it empty if you do not need a GST invoice.');
      if (!input('consent').checked) fail('consent', 'Tick the box to agree before you pay.');
      if (quote && quote.pincodeOk === false && !bad.includes('pincode')) fail('pincode', 'We do not deliver to this PIN code yet.');
      if (bad.length) {
        input(bad[0]).focus();
        statusEl.textContent = bad.length === 1 ? 'One field needs attention.' : `${bad.length} fields need attention.`;
      }
      return !bad.length;
    }

    /** Server messages about one field: put them on that field. */
    const fieldFromMessage = (msg) => {
      const m = String(msg).toLowerCase();
      if (m.includes('your name')) return 'name';
      if (m.includes('mobile')) return 'phone';
      if (m.includes('email')) return 'email';
      if (m.includes('delivery address')) return 'line1';
      if (m.includes('city')) return 'city';
      if (m.includes('state')) return 'state';
      if (m.includes('pin code')) return 'pincode';
      if (m.includes('gstin')) return 'gstin';
      return null;
    };

    /* ---------- Alert area ---------- */
    function clearAlert() { alertEl.hidden = true; C.empty(alertEl); }
    function showAlert(text, actions = [], focus = true) {
      C.empty(alertEl);
      alertEl.append(h('p', {}, text));
      if (actions.length) alertEl.append(h('p', { class: 'notice-actions' }, actions));
      alertEl.hidden = false;
      statusEl.textContent = '';
      if (focus) alertEl.focus();
    }
    const cartLink = (label = 'Update your cart') => h('a', { class: 'btn btn-outline btn-sm', href: '/cart.html' }, label);
    const callLink = () => h('a', { class: 'btn btn-outline btn-sm', href: document.querySelector('a[href^="tel:"]').getAttribute('href') }, 'Call us');

    /* ---------- Summary ---------- */
    function problemText(l) {
      const name = l.title || 'An item';
      if (l.reason === 'out_of_stock') return l.available > 0 ? `${name}: only ${l.available} left.` : `${name}: sold out.`;
      if (l.reason === 'qty_limit') return `${name}: online orders are limited to ${l.maxQty} of one item.`;
      return `${name}: cannot be bought online.`;
    }

    function renderSummary() {
      const lines = $('co-lines');
      C.empty(lines);
      if (quote) {
        quote.items.forEach((l) => lines.append(h('li', {},
          h('span', {}, `${l.title || 'Item'} × ${l.qty}`),
          h('span', {}, l.linePaise != null ? money(l.linePaise) : ''))));
      }
      $('co-subtotal').textContent = quote ? money(quote.subtotalPaise) : '…';
      $('co-delivery').textContent = quote ? (quote.deliveryPaise ? money(quote.deliveryPaise) : 'Free') : '…';
      $('co-total').textContent = quote ? money(quote.totalPaise) : '…';
      payBtn.textContent = quote && quote.canOrder ? `Pay ${money(quote.totalPaise)}` : 'Pay';
      if (quote) shownTotal = quote.totalPaise;
      refreshPay();
    }
    function refreshPay() {
      const ok = Boolean(quote && quote.canOrder) && !busy && !locked;
      payBtn.disabled = !ok;
      if (busy) payBtn.setAttribute('aria-busy', 'true'); else payBtn.removeAttribute('aria-busy');
    }
    /** After a quote: say why the order cannot go ahead, if it cannot. Returns true when it can. */
    function explainQuote(q, focus = false) {
      if (!q.shopOpen) { showAlert('The shop is not taking orders right now. Please call us or send an enquiry.', [callLink()], focus); return false; }
      const bad = q.items.filter((l) => !l.ok);
      if (bad.length) {
        showAlert(`${bad.map(problemText).join(' ')} Update your cart to continue.`, [cartLink()], focus);
        return false;
      }
      if (q.overLimit) { showAlert('Orders above ₹5,00,000 need a quote. Please send an enquiry and we will help.', [h('button', { type: 'button', class: 'btn btn-outline btn-sm', 'data-open-enquiry': '', 'data-mode': 'quote' }, 'Get a quote')], focus); return false; }
      if (q.pincodeOk === false) { setError('pincode', 'We do not deliver to this PIN code yet.'); showAlert('We do not deliver to this PIN code yet. Please call us or send an enquiry.', [callLink()], focus); return false; }
      return true;
    }

    async function refreshQuote({ announce = false } = {}) {
      const mine = ++qSeq;
      const pin = /^[1-9]\d{5}$/.test(val('pincode')) ? val('pincode') : undefined;
      const res = await C.quote(items, pin);
      if (mine !== qSeq) return null;
      if (!res.ok) {
        if (announce) showAlert(messageFor(res), [h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: () => refreshQuote({ announce: true }) }, 'Try again')], false);
        return null;
      }
      quote = res.data;
      renderSummary();
      if (!locked) { clearAlert(); explainQuote(quote); }
      return quote;
    }
    input('pincode').addEventListener('input', () => {
      clearTimeout(pinTimer);
      if (/^[1-9]\d{5}$/.test(val('pincode'))) pinTimer = setTimeout(() => refreshQuote(), 350);
    });

    /* ---------- Idempotency key ---------- */
    const uuid = () => {
      if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
      const b = crypto.getRandomValues(new Uint8Array(16));
      return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    };
    function buildBody(total) {
      return {
        items,
        buyer: { name: val('name'), phone: val('phone'), email: val('email') },
        address: { line1: val('line1'), line2: val('line2'), city: val('city'), state: val('state'), pincode: val('pincode') },
        buyerGstin: val('gstin').toUpperCase(),
        expectedTotalPaise: total,
        consent: { data: input('consent').checked, marketing: $('c-marketing').checked },
      };
    }

    /* ---------- Busy state ---------- */
    function setBusy(on, text = '') {
      busy = on;
      form.querySelectorAll('input, select').forEach((el) => { el.readOnly = on && el.tagName === 'INPUT' && el.type !== 'checkbox'; });
      statusEl.textContent = text;
      refreshPay();
    }

    /* ---------- Submit ---------- */
    async function onSubmit(e) {
      e.preventDefault();
      if (busy || locked) return;
      clearAlert();
      if (!validate()) return;
      setBusy(true, 'Checking your total…');

      const before = shownTotal;
      const fresh = await refreshQuote();
      if (!fresh) { setBusy(false); showAlert(messageFor({ data: { code: 'offline' } }), [], true); return; }
      if (!explainQuote(fresh, true)) { setBusy(false); return; }
      if (before !== null && fresh.totalPaise !== before) {
        setBusy(false);
        showAlert(`The total has changed from ${money(before)} to ${money(fresh.totalPaise)}. Check it, then press Pay ${money(fresh.totalPaise)} to continue.`);
        return;
      }

      const body = buildBody(fresh.totalPaise);
      const print = JSON.stringify(body);
      if (print !== lastPrint || !key) { key = uuid(); lastPrint = print; }

      setBusy(true, 'Preparing your payment…');
      const res = await api('order', { method: 'POST', body: { ...body, idempotencyKey: key, ...(openOrder.get() ? { replaces: openOrder.get() } : {}) } });
      if (!res.ok) { setBusy(false); return orderError(res); }

      const d = res.data;
      if (d.replay && d.status && d.status !== 'pending_payment') {
        if (PAID.includes(d.status)) { C.clear(); openOrder.set(null); location.assign(orderLink(d)); return; }
        key = null; lastPrint = '';
        setBusy(false);
        showAlert('The earlier attempt for this order has expired. Press Pay to start a fresh one.');
        return;
      }
      openOrder.set({ orderId: d.orderId, token: d.token });
      openPayment(d, body);
    }

    function orderError(res) {
      const d = res.data || {};
      switch (d.code) {
        case 'price_changed': {
          const old = shownTotal; // what the customer saw before this reply
          const now = Number(d.newTotalPaise);
          quote = { ...quote, ...(d.quote || {}), totalPaise: now };
          renderSummary();
          return showAlert(`The total has changed${old != null ? ` from ${money(old)}` : ''} to ${money(now)}. Check it, then press Pay ${money(now)} to continue.`);
        }
        case 'item_unavailable':
        case 'stock_changed': {
          if (d.quote) { quote = { ...quote, ...d.quote, shopOpen: true }; renderSummary(); }
          const bad = (d.quote && d.quote.items || []).filter((l) => !l.ok);
          return showAlert(`${bad.length ? bad.map(problemText).join(' ') : 'Something in your cart changed.'} Update your cart to continue.`, [cartLink()]);
        }
        case 'pincode_unserviceable':
          setError('pincode', 'We do not deliver to this PIN code yet.');
          input('pincode').focus();
          return showAlert(messageFor(res), [callLink()], false);
        case 'consent_required':
          setError('consent', 'Tick the box to agree before you pay.');
          return input('consent').focus();
        case 'bad_buyer': {
          const f = fieldFromMessage(d.message);
          if (f) { setError(f, d.message); return input(f).focus(); }
          return showAlert(d.message);
        }
        case 'already_paid': {
          const prev = openOrder.get();
          locked = true;
          refreshPay();
          return showAlert(d.message, [prev ? h('a', { class: 'btn btn-outline btn-sm', href: orderLink(prev, '&c=1') }, 'Check order status') : callLink()]);
        }
        case 'over_limit':
          return showAlert(messageFor(res), [h('button', { type: 'button', class: 'btn btn-outline btn-sm', 'data-open-enquiry': '', 'data-mode': 'quote' }, 'Get a quote')]);
        case 'shop_closed':
        case 'too_many_orders':
        case 'payments_unavailable':
          return showAlert(messageFor(res), [callLink()]);
        default:
          return showAlert(messageFor(res), res.data && res.data.code === 'offline' ? [] : [callLink()]);
      }
    }

    /* ---------- Razorpay ---------- */
    const orderLink = (d, extra = '') => `/order.html#id=${encodeURIComponent(d.orderId)}&t=${encodeURIComponent(d.token)}${extra}`;

    function loadRazorpay() {
      if (window.Razorpay) return Promise.resolve(true);
      return new Promise((resolve) => {
        const s = h('script', { src: RAZORPAY_SRC });
        const done = (ok) => { clearTimeout(t); resolve(ok && Boolean(window.Razorpay)); };
        const t = setTimeout(() => done(false), 10000);
        s.addEventListener('load', () => done(true));
        s.addEventListener('error', () => done(false));
        document.head.append(s);
      });
    }

    async function openPayment(d, body) {
      if (!(await loadRazorpay())) {
        setBusy(false);
        return showAlert('The payment window could not load. Check your connection and press Pay to try again.');
      }
      let settled = false;
      let failure = null;
      const rzp = new window.Razorpay({
        key: d.keyId,
        amount: d.amountPaise,
        currency: 'INR',
        order_id: d.razorpayOrderId,
        name: 'Medico Scientific Service Centre',
        description: `Order ${d.orderId}`,
        prefill: { name: body.buyer.name, contact: body.buyer.phone, email: body.buyer.email },
        theme: { color: '#090d16' },
        modal: {
          confirm_close: true,
          ondismiss: () => {
            if (settled) return;
            setBusy(false);
            if (failure) showAlert(`The payment did not go through${failure ? ` (${failure})` : ''}. If any money left your account, your bank normally returns it within a few working days. Press Pay to try again.`);
            else showAlert('You closed the payment window. If you approved the payment in your UPI or bank app, do not pay again: check the order status. Otherwise press Pay when you are ready.', [h('a', { class: 'btn btn-outline btn-sm', href: orderLink(d, '&c=1') }, 'Check order status')]);
          },
        },
        handler: (r) => { settled = true; onPaid(r, d); },
      });
      rzp.on('payment.failed', (resp) => {
        failure = resp && resp.error && resp.error.description ? String(resp.error.description).slice(0, 160) : 'the bank declined it';
      });
      setBusy(true, 'Complete the payment in the Razorpay window.');
      rzp.open();
    }

    async function onPaid(r, d) {
      setBusy(true, 'Confirming your payment. Please do not pay again or close this page.');
      const res = await api('verify', {
        method: 'POST',
        body: { razorpay_order_id: r.razorpay_order_id, razorpay_payment_id: r.razorpay_payment_id, razorpay_signature: r.razorpay_signature },
      });
      if (res.ok && res.data.status === 'failed') {
        setBusy(false);
        return showAlert('The payment failed. If any money left your account, your bank normally returns it within a few working days. Press Pay to try again.');
      }
      if (res.ok || res.status === 0 || res.status >= 500) {
        // Paid, or the payment may well have gone through: the order page confirms it and never asks to pay again.
        const confirming = !res.ok || res.data.status === 'processing' || res.data.status === 'pending_payment';
        C.clear();
        openOrder.set(null);
        location.assign(orderLink(d, confirming ? '&c=1' : ''));
        return;
      }
      // The signature or the amount did not match: stop here and send the customer to staff.
      locked = true;
      setBusy(false);
      showAlert(`We could not verify this payment. Please do not pay again. Call us and quote order ${d.orderId}.`, [callLink(), h('a', { class: 'btn btn-outline btn-sm', href: orderLink(d) }, 'View order status')]);
    }

    form.addEventListener('submit', onSubmit);
    $('co-form').addEventListener('input', () => { statusEl.textContent = ''; });
    renderSummary();
    refreshQuote({ announce: true });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
