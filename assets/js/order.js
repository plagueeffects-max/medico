// Medico order page. The private link is /order/<order>#t=<token>. The token sits after "#" so it never
// reaches a server log or a Referer header, and this page sends it only to /api/shop/order. Once read, it is
// kept in this browser and taken out of the address bar. Older links (/order#id=…&t=…) still work.
// While a payment is still being confirmed the page checks again by itself and never asks to pay twice.
(() => {
  const STATUS = {
    placed: { pill: 'Waiting for approval', tone: 'warn', text: 'We have your order and are checking it.', sub: 'We call you to agree the price, delivery and how to pay. You have not paid anything.' },
    confirmed: { pill: 'Approved', tone: 'ok', text: 'Your order is approved.', sub: 'We are getting it ready. We will call you if we need anything.' },
    pending_payment: { pill: 'Awaiting payment', tone: 'warn' },
    paid: { pill: 'Paid', tone: 'ok', text: 'Payment received. Thank you.', sub: 'We are checking your order and will pack it soon. We will call you if we need anything.' },
    packed: { pill: 'Packed', tone: 'ok', text: 'Your order is packed.', sub: 'It will be handed to the courier shortly.' },
    shipped: { pill: 'Shipped', tone: 'ok', text: 'Your order is on its way.', sub: '' },
    delivered: { pill: 'Delivered', tone: 'ok', text: 'Your order was delivered.', sub: 'If anything is wrong, call us and quote the order number.' },
    cancelled: { pill: 'Cancelled', tone: 'ink', text: 'This order was cancelled.', sub: 'If you paid for it, call us and quote the order number.' },
    expired: { pill: 'Expired', tone: 'ink', text: 'The payment window ended and the items were released.', sub: 'If money was taken from your account, call us and quote the order number.' },
    refund_due: { pill: 'Refund due', tone: 'warn', text: 'We could not complete this order.', sub: 'Your money is being sent back to you. Call us and quote the order number if you want an update.' },
    refunded: { pill: 'Refunded', tone: 'ink', text: 'This order was refunded.', sub: 'Your bank usually shows the refund within a few working days.' },
  };
  const FAST = 3000;
  const SLOW = 10000;
  const FAST_TRIES = 10;
  const MAX_TRIES = 22;

  function init() {
    const C = window.MedicoCart;
    const root = document.getElementById('order-page');
    if (!C || !root) return;
    const { h, api, messageFor } = C;
    const $ = (id) => document.getElementById(id);

    const hash = new URLSearchParams(location.hash.slice(1));
    const id = ((location.pathname.match(/^\/order\/([^/]+)/) || [])[1] || hash.get('id') || '').slice(0, 20);
    const token = hash.get('t') || C.orders.token(id);
    const confirming = hash.get('c') === '1';
    // Only when the browser really kept the token: without it a reload would lose the order
    if (id && hash.get('t') && C.orders.keep(id, token)) history.replaceState(null, '', `/order/${encodeURIComponent(id)}`);
    let tries = 0;
    let timer = 0;
    let first = true;

    const when = (iso) => {
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
    };
    const showError = (text) => {
      $('order-loading').hidden = true;
      $('order-body').hidden = true;
      $('order-error').hidden = false;
      $('order-error-text').textContent = text;
    };

    function row(dl, label, value) {
      if (!value) return;
      dl.append(h('div', {}, h('dt', {}, label), h('dd', {}, value)));
    }

    /** Where the order is on its way. Rentals are collected, so their order ends at the approval. */
    function paintSteps(o, status) {
      const STEPS = o.items.length ? ['Ordered', 'Approved', 'Packed', 'Shipped', 'Delivered'] : ['Ordered', 'Approved'];
      const at = { placed: 0, paid: o.approved || o.toConfirm ? 1 : 0, confirmed: 1, packed: 2, shipped: 3, delivered: 4 }[status];
      const list = $('order-steps');
      list.hidden = at === undefined;
      C.empty(list);
      if (at === undefined) return;
      list.append(...STEPS.map((label, i) => h('li', { class: i <= at ? 'is-done' : '', ...(i === at ? { 'aria-current': 'step' } : {}) }, label)));
    }

    function render(o) {
      $('order-loading').hidden = true;
      $('order-error').hidden = true;
      $('order-body').hidden = false;
      $('order-title').textContent = `Order ${o.id}`;
      document.title = `Order ${o.id} | Medico`;

      // An order of rentals only has no parcel to follow: its rentals say where it stands
      const rents = o.items.length ? [] : o.rentals.map((r) => r.status);
      const status = !rents.length || !['placed', 'confirmed'].includes(o.status) ? o.status : rents.includes('requested') ? 'placed' : rents.every((r) => r === 'cancelled') ? 'cancelled' : 'confirmed';
      const st = STATUS[status] || { pill: status, tone: 'ink', text: '', sub: '' };
      const pill = $('order-pill');
      pill.className = `pill pill-${st.tone}`;
      pill.textContent = st.pill;

      let text = st.text;
      let sub = st.sub;
      if (o.status === 'pending_payment') {
        if (confirming) {
          text = 'We are confirming your payment.';
          sub = 'This usually takes under a minute. You do not need to pay again. This page updates by itself.';
        } else {
          text = 'We have not received a payment for this order yet.';
          sub = `${o.holdExpiresAt ? `Your items are held until ${when(o.holdExpiresAt)}. ` : ''}If you have already paid, this page updates once your bank confirms it. Please do not pay again.`;
        }
        if (tries >= MAX_TRIES) sub = 'We are still waiting for your bank. Check again in a few minutes, or call us and quote the order number. Please do not pay again.';
      } else if (o.status === 'shipped') {
        sub = [o.courier ? `Courier: ${o.courier}.` : '', o.trackingNumber ? `Tracking number: ${o.trackingNumber}.` : ''].filter(Boolean).join(' ');
      }
      if (o.declineReason) sub = `Reason: ${o.declineReason}. ${sub}`;
      $('order-state-text').textContent = text;
      $('order-state-sub').textContent = sub;
      paintSteps(o, status);

      const state = $('order-state');
      state.querySelectorAll('.order-refresh').forEach((b) => b.remove());
      if (o.status === 'pending_payment') {
        state.append(h('button', { type: 'button', class: 'btn btn-outline btn-sm order-refresh', onclick: () => { tries = 0; load(); } }, 'Check again'));
      }

      C.paintLines($('order-items'), o);
      C.paintSums($('order-rows'), o);

      const dl = $('order-details');
      C.empty(dl);
      row(dl, 'Order number', o.id);
      row(dl, 'Placed', when(o.createdAt));
      row(dl, 'Paid', o.paidAt ? when(o.paidAt) : '');
      row(dl, 'Delivering to', [o.buyerName, [o.city, o.state].filter(Boolean).join(', '), o.pincode].filter(Boolean).join(' · '));
      row(dl, 'Courier', o.courier);
      row(dl, 'Tracking number', o.trackingNumber);
      row(dl, 'Invoice number', o.invoiceNumber);

      if (first) { first = false; $('order-title').focus({ preventScroll: true }); }
    }

    async function load() {
      clearTimeout(timer);
      if (!id || !token) return showError('We could not find an order for this link. Check that the whole link was copied, including the part after the # sign.');
      const res = await api('order', { query: { id }, headers: { 'X-Order-Token': token } });
      if (!res.ok) {
        if (res.data && res.data.code === 'not_found') return showError('We could not find an order for this link. Check that the whole link was copied, including the part after the # sign.');
        // A dropped connection on a payment we are waiting for is not a reason to alarm anyone: keep trying.
        if (first || tries >= MAX_TRIES) return showError(messageFor(res));
        tries += 1;
        timer = setTimeout(load, SLOW);
        return;
      }
      const o = res.data.order;
      // Paid while the checkout never heard back: this tab's cart is now bought, so empty it
      const open = C.openOrder.get();
      if (o.paidAt && open && open.orderId === o.id) { C.clear(); C.openOrder.set(null); }
      render(o);
      if (o.status === 'pending_payment' && tries < MAX_TRIES) {
        tries += 1;
        timer = setTimeout(load, tries <= FAST_TRIES ? FAST : SLOW);
      } else if (o.status === 'pending_payment') {
        render(o); // redraw with the "still waiting" text
      }
    }

    $('order-copy').addEventListener('click', async () => {
      const link = location.origin + C.orders.link(id, token);
      try { await navigator.clipboard.writeText(link); $('order-copy').textContent = 'Link copied'; } catch { window.prompt('Copy this link', link); }
    });
    $('order-retry').addEventListener('click', () => { first = true; tries = 0; $('order-error').hidden = true; $('order-loading').hidden = false; load(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && tries && tries < MAX_TRIES) { clearTimeout(timer); load(); } });
    load();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
