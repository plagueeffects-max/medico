// Medico admin: shop screens (shop products, orders, stock, rentals, shop settings).
// Buyer names and addresses come from strangers: every value goes through h() before it reaches innerHTML.
// The pure render functions are exported as window.AdminShopRender so the tests can check them without a browser.
(() => {
  const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rs = (paise) => {
    const n = Number(paise);
    if (!Number.isFinite(n)) return '';
    const whole = String(Math.floor(Math.abs(n) / 100));
    const last3 = whole.slice(-3);
    const rest = whole.slice(0, -3);
    const frac = Math.abs(n) % 100;
    return `${n < 0 ? '-' : ''}₹${rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}` : last3}${frac ? `.${String(frac).padStart(2, '0')}` : ''}`;
  };
  const rupees = (v) => (v === null || v === undefined || v === '' ? '' : rs(Math.round(Number(v) * 100)));
  const day = (d) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');
  const dayOnly = (s) => (s ? new Date(`${s}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  const ORDER_LABEL = { placed: 'Needs approval', confirmed: 'Approved', pending_payment: 'Waiting for payment', paid: 'Paid', packed: 'Packed', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled', expired: 'Expired', refund_due: 'Refund due', refunded: 'Refunded' };
  const ORDER_TONE = { placed: 'badge-amber', confirmed: 'badge-blue', paid: 'badge-blue', packed: 'badge-purple', shipped: 'badge-amber', delivered: 'badge-emerald', refund_due: 'badge-accent', refunded: 'badge-soft', cancelled: 'badge-ghost', expired: 'badge-ghost', pending_payment: 'badge-ghost' };
  const RENT_LABEL = { requested: 'Requested', confirmed: 'Confirmed', out: 'Out with customer', returned: 'Returned', cancelled: 'Cancelled' };
  const RENT_TONE = { requested: 'badge-amber', confirmed: 'badge-blue', out: 'badge-purple', returned: 'badge-emerald', cancelled: 'badge-ghost' };
  const NEEDS = { no_price: 'No price', no_stock: 'No stock', missing_gst: 'No GST rate', missing_origin: 'No country of origin', reused_sku: 'Reused SKU', duplicate_name: 'Duplicate name' };
  const badge = (label, tone) => `<span class="badge ${tone || ''}">${h(label)}</span>`;
  const orderBadge = (s, review) => (review ? badge('Needs approval', 'badge-amber') : badge(ORDER_LABEL[s] || s, ORDER_TONE[s]));
  /** What the customer owes for the rentals in an order: rent less discount, and the deposit that goes back to them. */
  const rentDue = (r) => r.rent_paise - (r.discount_paise || 0) + (r.deposit_paise || 0);
  const rentBadge = (s) => badge(RENT_LABEL[s] || s, RENT_TONE[s]);
  const empty = (text) => `<div class="empty"><h3>${h(text)}</h3></div>`;

  /* ---------------- pure renderers (tested) ---------------- */
  const R = {
    needsAction(list) {
      if (!list || !list.length) return '';
      return `<section class="notice-banner is-accent" aria-label="Orders that need action"><div class="notice-banner-body"><strong>${list.length} ${list.length === 1 ? 'order needs' : 'orders need'} action</strong>
        <ul class="list">${list.map((n) => `<li><a href="#order/${encodeURIComponent(n.id)}"><strong>${h(n.id)}</strong></a> <span>${h(n.buyer_name)}</span> ${orderBadge(n.status)} <span class="muted small">${h((n.reasons || []).join(' · '))}</span></li>`).join('')}</ul></div></section>`;
    },
    orderRows(orders) {
      if (!orders.length) return empty('No orders match');
      return `<div class="table-card"><table class="table stack shop-table"><thead><tr><th>Order</th><th>Buyer</th><th>Status</th><th class="num">Total</th><th>Placed</th><th>Invoice</th></tr></thead><tbody>${orders.map((o) => `
        <tr class="is-link" data-id="${h(o.id)}"><td class="title-cell"><a class="row-title" href="#order/${encodeURIComponent(o.id)}">${h(o.id)}</a><small>${[o.item_count ? `${o.item_count} ${o.item_count === 1 ? 'item' : 'items'}` : '', o.rental_count ? `${o.rental_count} ${o.rental_count === 1 ? 'rental' : 'rentals'}` : ''].filter(Boolean).join(', ')}</small></td>
        <td data-label="Buyer">${h(o.buyer_name)}<small class="muted"> ${h(o.buyer_phone)}</small></td><td data-label="Status">${orderBadge(o.status, o.review)}</td><td class="num" data-label="Total">${o.price_open ? '<span class="muted">price needed</span>' : h(rs(o.total_paise + Number(o.rental_paise || 0)))}${o.to_confirm && o.paid_at === null && ['confirmed', 'packed', 'shipped', 'delivered'].includes(o.status) ? '<small class="muted">not paid yet</small>' : ''}</td><td class="small" data-label="Placed">${h(day(o.created_at))}</td><td class="small" data-label="Invoice">${h(o.invoice_number || 'none')}</td></tr>`).join('')}</tbody></table></div>`;
    },
    orderDetail(d) {
      const o = d.order;
      const priceOpen = d.items.some((i) => i.unit_price_paise === null);
      const collect = o.to_confirm && !o.paid_at && ['confirmed', 'packed', 'shipped', 'delivered'].includes(o.status);
      const canCancel = (o.to_confirm ? ['placed', 'confirmed', 'paid', 'packed', 'shipped'] : ['pending_payment', 'paid', 'packed']).includes(o.status);
      const rentals = (d.rentals || []).filter((r) => r.status !== 'cancelled');
      const owed = o.total_paise + rentals.reduce((n, r) => n + rentDue(r), 0);
      const depositOpen = rentals.some((r) => r.deposit_paise === null);
      const addr = [o.address_line1, o.address_line2, `${o.city || ''} ${o.pincode || ''}`.trim(), o.state].filter(Boolean).map(h).join('<br>');
      return `
      ${o.review ? `<section class="notice-banner is-amber"><div class="notice-banner-body"><strong>${o.status === 'paid' ? 'Paid online. Check it, then approve.' : `Call ${h(o.buyer_name)} on <a href="tel:${h(o.buyer_phone)}">${h(o.buyer_phone)}</a>`}</strong><p>${o.status === 'paid' ? 'Its units are already taken out of stock. If you decline, pay the money back in Razorpay.' : `Agree the ${priceOpen ? 'price, ' : ''}${depositOpen ? 'deposit, ' : ''}delivery and how they pay. Nothing has been paid. Counted items are held for this order.`}</p></div><div class="notice-banner-actions"><button class="btn" data-act="decline">Decline</button><button class="btn btn-primary" data-act="approve">Approve order</button></div></section>` : ''}
      ${o.decline_reason ? `<div class="notice">${h(o.status === 'refund_due' ? 'Declined, refund due' : 'Declined')}: ${h(o.decline_reason)}</div>` : ''}
      ${d.alerts && d.alerts.length ? `<div class="notice-banner is-accent"><div class="notice-banner-body"><strong>Needs action</strong><ul class="list">${d.alerts.map((a) => `<li>${h(a)}</li>`).join('')}</ul></div>${d.unackedAlerts ? '<div class="notice-banner-actions"><button class="btn" data-act="ack">I have dealt with this</button></div>' : ''}</div>` : ''}
      <div class="order-head"><h2>${h(o.id)}</h2>${orderBadge(o.status, o.review)}<span class="muted small">Placed ${h(day(o.created_at))}</span></div>
      <div class="order-grid"><div>
      ${d.items.length ? `<div class="card"><div class="card-head"><h3>Items</h3></div><div class="card-body"><table class="table"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th></tr></thead><tbody>
        ${d.items.map((i) => `<tr><td>${h(i.title)}<small class="muted"> ${h(i.sku || '')}${i.hsn ? ` · HSN ${h(i.hsn)}` : ''}${i.gst_rate !== null && i.gst_rate !== undefined ? ` · GST ${h(i.gst_rate)}%` : ''}</small></td><td class="num">${h(i.qty)}</td><td class="num">${i.unit_price_paise === null ? '<span class="muted">agree on the call</span>' : h(rs(i.unit_price_paise * i.qty))}</td></tr>`).join('')}
        ${o.discount_paise ? `<tr><td colspan="2" class="num">Discount: ${h(o.offer_label)}</td><td class="num">-${h(rs(o.discount_paise))}</td></tr>` : ''}<tr><td colspan="2" class="num">Delivery</td><td class="num">${d.deliveryOpen ? '<span class="muted">agree on the call</span>' : h(rs(o.delivery_paise))}</td></tr><tr><td colspan="2" class="num"><strong>${priceOpen || d.deliveryOpen ? 'Total so far' : 'Total'}</strong></td><td class="num"><strong>${h(rs(o.total_paise))}</strong></td></tr></tbody></table></div></div>` : ''}
      ${d.rentals && d.rentals.length ? `<div class="card"><div class="card-head"><h3>Rentals</h3><span class="spacer"></span><a class="btn btn-sm" href="#rentals">Open rentals</a></div><div class="card-body"><table class="table"><thead><tr><th>Equipment</th><th class="num">Rent</th><th class="num">Deposit</th></tr></thead><tbody>${d.rentals.map((r) => `<tr><td>${h(r.title)} × ${h(r.qty)} ${rentBadge(r.status)}<small class="muted">${h(dayOnly(r.from_date))} to ${h(dayOnly(r.to_date))}</small></td><td class="num">${h(rs(r.rent_paise - (r.discount_paise || 0)))}${r.discount_paise ? `<small class="muted">${h(rs(r.discount_paise))} off</small>` : ''}</td><td class="num">${r.deposit_paise === null ? '<span class="muted">agree on the call</span>' : h(rs(r.deposit_paise))}</td></tr>`).join('')}
        ${rentals.length ? `<tr><td colspan="2" class="num"><strong>${priceOpen || d.deliveryOpen || depositOpen ? 'To collect so far' : o.paid_at ? 'Collected' : 'To collect'}${d.items.length ? ', items and rentals' : ''}</strong></td><td class="num"><strong>${h(rs(owed))}</strong></td></tr>` : ''}</tbody></table></div></div>` : ''}
      ${d.stockMoves && d.stockMoves.length ? `<div class="card"><div class="card-head"><h3>Stock history</h3></div><div class="card-body">${R.moveRows(d.stockMoves)}</div></div>` : ''}
      </div><div>
      <div class="card"><div class="card-head"><h3>Customer</h3></div><div class="card-body"><p>${h(o.buyer_name)}<br><a href="tel:${h(o.buyer_phone)}">${h(o.buyer_phone)}</a>${o.buyer_email ? `<br>${h(o.buyer_email)}` : ''}</p><p class="muted">${addr}</p>${o.buyer_gstin ? `<p>GSTIN ${h(o.buyer_gstin)}</p>` : ''}</div></div>
      ${o.status === 'placed' ? '' : `<div class="card"><div class="card-head"><h3>${o.to_confirm ? 'Payment' : 'Payments and refunds'}</h3></div><div class="card-body">
        ${o.to_confirm ? (o.paid_at ? `<p>Paid by ${h({ upi: 'UPI', bank: 'bank transfer' }[o.paid_via] || o.paid_via || '')} on ${h(day(o.paid_at))}</p>` : collect ? `<div class="toolbar-row"><select class="select toolbar-select-wrap" data-via aria-label="How the customer paid"><option value="">How did they pay?</option><option value="cash">Cash</option><option value="upi">UPI</option><option value="bank">Bank transfer</option><option value="card">Card</option></select><button class="btn" data-act="pay">Record ${h(rs(owed))} paid</button></div>` : '<p class="muted">Not paid online. Record the payment here once the order is approved.</p>') : ''}
        ${d.payments.length ? `<ul class="list">${d.payments.map((p) => `<li><strong>${h(p.razorpay_payment_id)}</strong> ${h(rs(p.amount_paise))} · ${h(p.status)}${p.method ? ` · ${h(p.method)}` : ''}${p.refunded_paise ? ` · refunded ${h(rs(p.refunded_paise))}` : ''} ${p.dashboardUrl ? `<a href="${h(p.dashboardUrl)}" target="_blank" rel="noopener noreferrer">Open in Razorpay</a>` : ''}</li>`).join('')}</ul>` : o.to_confirm ? '' : '<p class="muted">No payment yet.</p>'}
        ${d.refundNote ? `<p class="muted small">${h(d.refundNote)}</p>` : ''}</div></div>`}
      ${o.review ? '' : `<div class="card"><div class="card-head"><h3>${d.items.length ? 'Dispatch' : 'Next step'}</h3></div><div class="card-body">
        <p>${o.courier ? `Courier <strong>${h(o.courier)}</strong> · tracking <strong>${h(o.tracking_number)}</strong>` : `<span class="muted">${d.items.length ? 'Not shipped yet.' : 'Hand the equipment over from <a href="#rentals">Rentals</a>.'}</span>`}</p>
        <div class="toolbar-row">${o.nextStatus ? `<button class="btn btn-primary" data-act="next" data-to="${h(o.nextStatus)}">Mark as ${h(ORDER_LABEL[o.nextStatus].toLowerCase())}</button>` : ''}
        ${canCancel ? '<button class="btn" data-act="cancel">Cancel order</button>' : ''}</div></div></div>`}
      <div class="card"><div class="card-head"><h3>Invoice and notes</h3></div><div class="card-body">
        <div class="field"><label for="inv">Invoice number</label><div class="field-row"><input class="input" id="inv" data-inv maxlength="40" value="${h(o.invoice_number || '')}"><button class="btn" data-act="invoice">Save</button></div></div>
        <div class="field"><label for="note">Add an internal note</label><div class="field-row"><input class="input" id="note" data-note maxlength="500"><button class="btn" data-act="note">Add</button></div></div>
        ${d.staffNotes && d.staffNotes.length ? `<ul class="list">${d.staffNotes.map((n) => `<li>${h(n)}</li>`).join('')}</ul>` : ''}</div></div>
      </div></div>`;
    },
    moveRows(moves) {
      if (!moves.length) return '<p class="muted">Nothing yet.</p>';
      return `<table class="table"><thead><tr><th>When</th><th>Product</th><th class="num">Change</th><th>Why</th></tr></thead><tbody>${moves.map((m) => `<tr><td class="small">${h(day(m.created_at))}</td><td>${h(m.title || m.product_id)}</td><td class="num">${m.change > 0 ? '+' : ''}${h(m.change)}</td><td class="small">${h(m.admin_note || { order_hold: 'Ordered', order_confirm: 'Ordered', order_cancelled: 'Order cancelled' }[m.reason] || String(m.reason).replace(/_/g, ' '))}${m.order_id ? ` · <a href="#order/${encodeURIComponent(m.order_id)}">${h(m.order_id)}</a>` : ''}</td></tr>`).join('')}</tbody></table>`;
    },
    stockRows(products) {
      if (!products.length) return empty('No products match');
      const STATE = { out: ['Out of stock', 'badge-accent'], low: ['Running low', 'badge-amber'], ok: ['In stock', 'badge-emerald'], uncounted: ['Not counted', 'badge-ghost'] };
      return `<div class="table-card"><table class="table stack shop-table stock-table"><thead><tr><th>Product</th><th>Status</th><th class="num">In stock</th><th class="num">Warn at</th><th></th></tr></thead><tbody>${products.map((p) => `
        <tr data-id="${h(p.id)}" class="is-${h(p.state)}"><td class="title-cell">${h(p.title)}<small>${h([p.sku, p.category, p.is_visible ? '' : 'hidden'].filter(Boolean).join(' · '))}</small></td>
        <td data-label="Status">${badge(...STATE[p.state])}${p.waiting ? `<small class="muted">${h(p.waiting)} held for orders to approve</small>` : ''}</td>
        <td class="num" data-label="In stock"><input class="input" type="number" min="0" step="1" inputmode="numeric" data-count value="${p.stock_qty === null ? '' : h(p.stock_qty)}" placeholder="Count" aria-label="In stock: ${h(p.title)}"></td>
        <td class="num" data-label="Warn at"><input class="input" type="number" min="0" step="1" inputmode="numeric" data-level value="${p.low_stock_at === null ? '' : h(p.low_stock_at)}" placeholder="${h(p.low_at)}" aria-label="Warn when this many are left: ${h(p.title)}"></td>
        <td class="actions"><button class="btn btn-sm" data-adjust>Add or remove</button></td></tr>`).join('')}</tbody></table></div>`;
    },
    rentalRows(list) {
      if (!list.length) return empty('No rentals match');
      return `<div class="table-card"><table class="table stack shop-table"><thead><tr><th>Equipment</th><th>Customer</th><th>Dates</th><th>Status</th></tr></thead><tbody>${list.map((r) => `
        <tr class="is-link" data-id="${h(r.id)}"><td class="title-cell">${h(r.product_title || r.product_id)}<small>${h(r.qty)} ${r.qty === 1 ? 'unit' : 'units'}</small></td><td data-label="Customer">${h(r.buyer_name)}<small class="muted"> ${h(r.buyer_phone || '')}</small></td>
        <td class="small" data-label="Dates">${h(dayOnly(r.from_date))} to ${h(dayOnly(r.to_date))}</td><td data-label="Status">${rentBadge(r.status)}</td></tr>`).join('')}</tbody></table></div>`;
    },
    rentalDetail(d) {
      const r = d.rental;
      const row = (k, v) => (v === null || v === undefined || v === '' ? '' : `<tr><th scope="row">${h(k)}</th><td>${h(v)}</td></tr>`);
      return `<table class="table"><tbody>${row('Equipment', r.product_title)}${row('Customer', `${r.buyer_name} ${r.buyer_phone}`)}${row('Dates', `${dayOnly(r.from_date)} to ${dayOnly(r.to_date)}`)}${row('Units', r.qty)}
        ${row('Order', r.order_id)}${row('Address', [r.address_line1, r.address_line2, `${r.city || ''} ${r.pincode || ''}`.trim()].filter(Boolean).join(', '))}${row('Rent', rs(r.rent_paise))}${r.discount_paise ? row(`Discount: ${r.offer_label}`, `-${rs(r.discount_paise)}`) + row('Rent to collect', rs(r.rent_paise - r.discount_paise)) : ''}${row('Deposit', r.deposit_paise === null ? 'Agree on the call' : rs(r.deposit_paise))}${row('ID checked', r.id_type ? `${String(r.id_type).replace(/_/g, ' ')} ending ${r.id_last4}` : '')}
        ${row('Condition at handover', r.handover_condition)}${row('Condition at return', r.return_condition)}${row('Returned on', r.returned_on ? dayOnly(r.returned_on) : '')}
        ${r.status === 'returned' ? `${row('Late fee', rs(r.late_fee_paise))}${row('Damage', rs(r.damage_paise))}${row('Deposit to give back', rs(r.depositToReturnPaise))}${r.extraDuePaise ? row('Extra owed by customer', rs(r.extraDuePaise)) : ''}` : ''}</tbody></table>`;
    },
    equipmentRows(products) {
      if (!products.length) return empty('No rental equipment yet');
      const state = (p) => (p.is_visible === false ? badge('Product hidden', 'badge-ghost') : p.rental_enabled && !p.rental_missing.length ? badge('Online booking', 'badge-emerald') : badge('Ask to rent', 'badge-amber'));
      return `<div class="table-card"><table class="table stack shop-table"><thead><tr><th>Equipment</th><th class="num">Rent per day</th><th class="num">Deposit</th><th class="num">Units</th><th>On the website</th><th></th></tr></thead><tbody>${products.map((p) => `
        <tr data-id="${h(p.id)}"><td class="title-cell">${h(p.title)}<small>${h(p.category || '')}</small></td>
        <td class="num" data-label="Rent per day">${p.rent_per_day ? h(rupees(p.rent_per_day)) : '<span class="muted">none</span>'}</td>
        <td class="num" data-label="Deposit">${p.rental_deposit === null ? '<span class="muted">not set</span>' : h(rupees(p.rental_deposit))}</td>
        <td class="num" data-label="Units">${h(p.rental_units ?? 0)}</td>
        <td data-label="On the website">${state(p)}${p.rental_missing.length ? `<small class="muted">Booking needs ${h(p.rental_missing.map((m) => m.text).join(', '))}</small>` : p.rental_enabled ? '' : '<small class="muted">Ready. Switch booking on in Edit.</small>'}</td>
        <td class="actions"><button class="btn btn-sm" data-edit>Edit</button></td></tr>`).join('')}</tbody></table></div>`;
    },
    offerRows(list) {
      if (!list.length) return empty('No offers yet');
      const STATE = { live: ['Live', 'badge-emerald'], scheduled: ['Starts later', 'badge-blue'], ended: ['Ended', 'badge-ghost'], used_up: ['Used up', 'badge-ghost'], off: ['Off', 'badge-ghost'] };
      return `<div class="table-card"><table class="table stack shop-table"><thead><tr><th>Offer</th><th>Code</th><th>Status</th><th class="num">Used</th><th>On the website</th><th></th></tr></thead><tbody>${list.map((o) => `
        <tr data-id="${h(o.id)}"><td class="title-cell">${h(o.name)}<small>${h(o.summary)}</small></td>
        <td data-label="Code">${o.code ? h(o.code) : '<span class="muted">applies by itself</span>'}</td>
        <td data-label="Status">${badge(...STATE[o.state])}</td>
        <td class="num" data-label="Used">${h(o.uses)}${o.usage_limit ? ` of ${h(o.usage_limit)}` : ''}${o.given_paise ? `<small class="muted">${h(rs(o.given_paise))} off ${h(rs(o.earned_paise + o.given_paise))}</small>` : ''}</td>
        <td class="small" data-label="On the website">${o.on_strip ? 'Showing at the top of every page' : o.show_strip && o.state === 'live' ? '<span class="muted">Not showing: the shop is closed, nothing is open for booking, or a newer offer is showing</span>' : '<span class="muted">No</span>'}</td>
        <td class="actions"><button class="btn btn-sm" data-edit>Edit</button></td></tr>`).join('')}</tbody></table></div>`;
    },
    auditRows(rows) {
      if (!rows.length) return '<p class="muted">No changes recorded yet.</p>';
      return `<table class="table"><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead><tbody>${rows.map((a) => `<tr><td class="small">${h(day(a.created_at))}</td><td class="small">${h(a.actor)}</td><td class="small">${h(String(a.action).replace(/_/g, ' '))}${a.target_id ? ` · ${h(a.target_id)}` : ''}</td></tr>`).join('')}</tbody></table>`;
    },
    productRows(products) {
      if (!products.length) return empty('No products match');
      return `<div class="table-card"><table class="table stack shop-table"><thead><tr><th>Product</th><th class="num">Price</th><th>GST</th><th class="num">Stock</th><th>Online</th><th>Check</th><th></th></tr></thead><tbody>${products.map((p) => `
        <tr data-id="${h(p.id)}"><td class="title-cell">${h(p.title)}<small>${h(p.sku || 'no SKU')} · ${h(p.category || '')}</small></td>
        <td class="num" data-label="Price">${p.price ? h(rupees(p.price)) : '<span class="muted">none</span>'}${p.price_max && Number(p.price_max) > Number(p.price || 0) ? `<small class="muted">old range up to ${h(rupees(p.price_max))}</small>` : ''}</td>
        <td data-label="GST">${p.gst_rate === null ? '<span class="muted">none</span>' : `${h(Number(p.gst_rate))}%`}</td>
        <td class="num" data-label="Stock">${p.stock_qty === null ? '<span class="muted">not tracked</span>' : h(p.stock_qty)} <button class="btn btn-sm btn-ghost" data-stock aria-label="Change stock of ${h(p.title)}">Change</button></td>
        <td data-label="Online">${p.buyable ? badge('Pay online', 'badge-emerald') : p.stock_qty === 0 ? badge('Sold out', 'badge-ghost') : badge('You confirm', 'badge-blue')} ${p.rental_enabled ? badge('Rent', 'badge-blue') : ''}</td>
        <td data-label="Check">${p.needs.map((n) => badge(NEEDS[n], 'badge-amber')).join(' ') || 'nothing'}</td><td class="actions"><button class="btn btn-sm" data-edit>Edit</button></td></tr>`).join('')}</tbody></table></div>`;
    },
  };
  window.AdminShopRender = R;
  if (!window.Admin) return;

  /* ---------------- screens ---------------- */
  const { api, toast, toastError, busy, modal, confirmBox, setHeader, skeletonRows, icon, $, $$, debounce } = window.Admin;
  const views = window.Admin.views;
  const val = (root, sel) => root.querySelector(sel).value;
  const tabs = (items, active) => `<div class="tabs" role="tablist">${items.map(([id, label]) => `<button type="button" role="tab" data-tab="${h(id)}" aria-selected="${id === active}">${h(label)}</button>`).join('')}</div>`;
  const pager = (total, page, size) => (total > size ? `<div class="toolbar-row"><button class="btn" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Previous</button><span class="muted small">Page ${page} of ${Math.ceil(total / size)}</span><button class="btn" data-page="${page + 1}" ${page * size >= total ? 'disabled' : ''}>Next</button></div>` : '');
  const run = async (btn, fn, done) => { try { await busy(btn, fn); if (done) done(); } catch (err) { toastError(err); } };

  /* Products */
  views.shopproducts = async (el) => {
    setHeader('Shop prices');
    let attention = ''; let q = '';
    el.innerHTML = `<p class="page-lead">Prices, tax details and the online sale and rental switches. <strong>Prices include GST.</strong></p>
      <div class="toolbar-row"><div class="search-box-wrap">${icon('search')}<input class="input" type="search" data-search placeholder="Search name or SKU" aria-label="Search products"></div>
      <select class="select toolbar-select-wrap" data-attn aria-label="Filter"></select><span class="toolbar-count" data-count></span></div><div data-list>${skeletonRows(5)}</div>`;
    const list = $('[data-list]', el);
    let data = { products: [], counts: {} };
    const load = async () => {
      data = (await api('GET', `shop-products?attention=${encodeURIComponent(attention)}&q=${encodeURIComponent(q)}`)).data;
      $('[data-attn]', el).innerHTML = `<option value="">All products</option><option value="any">Needs attention (${h(data.counts.any)})</option>${Object.entries(NEEDS).map(([k, l]) => `<option value="${k}">${h(l)} (${h(data.counts[k])})</option>`).join('')}`;
      $('[data-attn]', el).value = attention;
      $('[data-count]', el).textContent = `${data.products.length} of ${data.total}`;
      list.innerHTML = R.productRows(data.products);
    };
    await load();
    $('[data-attn]', el).onchange = (e) => { attention = e.target.value; load().catch(toastError); };
    $('[data-search]', el).addEventListener('input', debounce((e) => { q = e.target.value; load().catch(toastError); }, 250));
    list.addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-id]'); if (!tr) return;
      const p = data.products.find((x) => x.id === tr.dataset.id);
      if (e.target.closest('[data-stock]')) stockDialog(p, load);
      else if (e.target.closest('[data-edit]')) productDialog(p, load);
    });
  };

  async function productDialog(p, done) {
    const f = (name, label, value, hint = '', type = 'text', extra = '') => `<div class="field"><label for="f-${name}">${h(label)}</label><input class="input" id="f-${name}" data-f="${name}" type="${type}" value="${h(value ?? '')}" ${extra}>${hint ? `<span class="hint">${hint}</span>` : ''}</div>`;
    const m = modal({ title: p.title, wide: true, body: `
      <div class="grid-2"><div class="field"><label for="f-kind">Kind</label><select class="select" id="f-kind" data-f="kind"><option value="product"${p.kind === 'product' ? ' selected' : ''}>Product</option><option value="accessory"${p.kind === 'accessory' ? ' selected' : ''}>Accessory</option></select></div>${f('subcategory', 'Subcategory', p.subcategory)}</div>
      <div class="grid-2">${f('price', 'Price in rupees, including GST', p.price, `Prices include GST. ${p.price_max ? `Old site range went up to ${h(rupees(p.price_max))}.` : ''}`, 'number', 'min="0" step="0.01" inputmode="decimal"')}${f('gst_rate', 'GST rate %', p.gst_rate, 'Ask your accountant. Never guessed.', 'number', 'min="0" max="40" step="0.01"')}</div>
      <div class="grid-2">${f('hsn', 'HSN code', p.hsn, '4 to 8 digits', 'text', 'inputmode="numeric"')}${f('country_of_origin', 'Country of origin', p.country_of_origin)}</div>
      ${f('importer', 'Manufacturer, packer or importer (name and address)', p.importer)}
      <label class="switch switch-row"><input type="checkbox" data-f="needs_prescription" ${p.needs_prescription ? 'checked' : ''}><span><strong>Needs a prescription</strong><small>Staff ask for one before dispatch.</small></span></label>
      <label class="switch switch-row"><input type="checkbox" data-f="sale_enabled" ${p.sale_enabled ? 'checked' : ''}><span><strong>Take payment online</strong><small data-why-sale></small></span></label>
      <label class="switch switch-row"><input type="checkbox" data-f="rental_enabled" ${p.rental_enabled ? 'checked' : ''}><span><strong>Rent online</strong><small data-why-rent></small></span></label>
      <div class="grid-3">${f('rent_per_day', 'Rent per day (₹)', p.rent_per_day, '', 'number', 'min="0" step="0.01"')}${f('rental_deposit', 'Refundable deposit (₹)', p.rental_deposit, '', 'number', 'min="0" step="0.01"')}${f('rental_units', 'Units to rent', p.rental_units, '', 'number', 'min="0" step="1"')}</div>
      <p class="muted small">Stock: ${p.stock_qty === null ? 'not tracked' : h(p.stock_qty)}. Change it with the Change button in the list or on the Stock page.</p>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn btn-primary" data-ok>Save</button>' });
    const read = () => {
      const out = {};
      $$('[data-f]', m.el).forEach((i) => { out[i.dataset.f] = i.type === 'checkbox' ? i.checked : i.value; });
      return out;
    };
    const explain = async () => {
      const d = { ...read() };
      const r = (await api('POST', 'shop-products', { id: p.id, draft: d })).data;
      const say = (miss, on, noun) => (miss.length ? `${on ? 'Still needed' : 'To switch this on you need'}: ${h(miss.map((x) => x.text).join(', '))}.` : `Everything needed for ${noun} is filled in.`);
      $('[data-why-sale]', m.el).innerHTML = say(r.sale_missing, false, 'online sale');
      $('[data-why-rent]', m.el).innerHTML = say(r.rental_missing, false, 'renting');
      $('[data-f="sale_enabled"]', m.el).disabled = r.sale_missing.length > 0 && !$('[data-f="sale_enabled"]', m.el).checked;
      $('[data-f="rental_enabled"]', m.el).disabled = r.rental_missing.length > 0 && !$('[data-f="rental_enabled"]', m.el).checked;
    };
    explain().catch(() => {});
    m.el.addEventListener('input', debounce(() => explain().catch(() => {}), 300));
    $('[data-ok]', m.el).onclick = (e) => run(e.currentTarget, async () => {
      await api('PUT', 'products', { id: p.id, ...read() });
      m.close(true); toast('Product saved');
    }, done);
  }

  /* Stock */
  function stockDialog(p, done) {
    const m = modal({ title: `Stock: ${p.title}`, body: `<p>In stock now: <strong>${p.stock_qty === null ? 'not tracked' : h(p.stock_qty)}</strong></p>
      <fieldset class="field"><legend class="label">What happened?</legend>
        <label><input type="radio" name="mode" value="add" checked> Add stock (delivery, return)</label>
        <label><input type="radio" name="mode" value="remove"> Remove stock (damaged, lost, sold in the shop)</label>
        <label><input type="radio" name="mode" value="set"> Set after a count</label></fieldset>
      <div class="field"><label for="q-qty" data-qty-label>How many to add</label><input class="input" id="q-qty" data-qty type="number" min="0" step="1" inputmode="numeric"></div>
      <div class="field"><label for="q-why">Reason (required)</label><input class="input" id="q-why" data-why maxlength="200" placeholder="e.g. delivery from supplier"></div>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn btn-primary" data-ok>Save</button>' });
    const mode = () => m.el.querySelector('input[name=mode]:checked').value;
    m.el.addEventListener('change', () => { $('[data-qty-label]', m.el).textContent = { add: 'How many to add', remove: 'How many to remove', set: 'Number counted on the shelf' }[mode()]; });
    $('[data-ok]', m.el).onclick = (e) => run(e.currentTarget, async () => {
      const body = { productId: p.id, mode: mode(), reason: val(m.el, '[data-why]') };
      const n = Number(val(m.el, '[data-qty]'));
      if (body.mode === 'set') { body.counted = n; body.expected = p.stock_qty; } else body.qty = n;
      await api('POST', 'shop-stock', body);
      m.close(true); toast('Stock updated');
    }, done);
  }

  views.stock = async (el, [first = '']) => {
    setHeader('Inventory');
    const FILTERS = [['', 'All products'], ['alerts', 'Low or out of stock'], ['uncounted', 'Not counted yet'], ['ok', 'In stock']];
    el.innerHTML = `<p class="page-lead">Type how many you have of each product. Every order takes its units off by itself, and a cancelled order puts them back. A product at 0 shows as sold out. One that is not counted can always be ordered.</p>
      <div class="toolbar-row"><div class="search-box-wrap">${icon('search')}<input class="input" type="search" data-search placeholder="Product name or SKU" aria-label="Find a product"></div>
      <select class="select toolbar-select-wrap" data-filter aria-label="Show">${FILTERS.map(([v, l]) => `<option value="${v}"${v === first ? ' selected' : ''}>${l}</option>`).join('')}</select><span class="toolbar-count" data-n></span></div>
      <div data-list>${skeletonRows(6)}</div><details class="card stock-history"><summary>Stock history</summary><div class="card-body" data-moves></div></details>`;
    let all = [];
    const draw = () => {
      const words = val(el, '[data-search]').toLowerCase().split(/\s+/).filter(Boolean); const f = val(el, '[data-filter]');
      const list = all.filter((p) => (!f || (f === 'alerts' ? ['low', 'out'].includes(p.state) : p.state === f)) && words.every((w) => `${p.title} ${p.sku || ''}`.toLowerCase().includes(w)));
      $('[data-list]', el).innerHTML = R.stockRows(list);
      $('[data-n]', el).textContent = `${list.length} ${list.length === 1 ? 'product' : 'products'}`;
    };
    const load = async () => {
      all = (await api('GET', 'shop-stock')).data.products;
      draw();
      if ($('.stock-history', el).open) await moves();
    };
    const moves = async () => { $('[data-moves]', el).innerHTML = R.moveRows((await api('GET', 'shop-stock?view=moves')).data); };
    const saved = () => { window.dispatchEvent(new Event('medico:counts')); return load().catch(toastError); };
    await load();
    $('.stock-history', el).addEventListener('toggle', (e) => { if (e.target.open) moves().catch(toastError); });
    $('[data-search]', el).addEventListener('input', debounce(draw, 150));
    $('[data-filter]', el).onchange = draw;
    // Typing a number saves it. The row is updated in place, so the next field keeps the focus while counting a shelf.
    el.addEventListener('change', async (e) => {
      const input = e.target.closest('[data-count], [data-level]'); if (!input) return;
      const tr = input.closest('tr'); const p = all.find((x) => x.id === tr.dataset.id);
      const count = input.hasAttribute('data-count');
      const put = (v) => { input.value = v === null ? '' : v; };
      if (count && input.value.trim() === '') { put(p.stock_qty); return; }
      try {
        await api('POST', 'shop-stock', count ? { productId: p.id, mode: 'set', counted: Number(input.value), expected: p.stock_qty, reason: 'Counted' } : { productId: p.id, mode: 'level', level: input.value });
        all = (await api('GET', 'shop-stock')).data.products;
        const now = document.createElement('tbody'); now.innerHTML = $('tbody', Object.assign(document.createElement('div'), { innerHTML: R.stockRows([all.find((x) => x.id === p.id)]) })).innerHTML;
        tr.className = now.firstElementChild.className; tr.cells[1].innerHTML = now.firstElementChild.cells[1].innerHTML;
        window.dispatchEvent(new Event('medico:counts')); toast('Saved');
      } catch (err) { put(count ? p.stock_qty : p.low_stock_at); toastError(err); await load().catch(() => {}); }
    });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('[data-count], [data-level]')) e.target.blur(); });
    el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-id]'); if (tr && e.target.closest('[data-adjust]')) stockDialog(all.find((p) => p.id === tr.dataset.id), saved); });
  };

  /* Orders */
  views.orders = async (el, [first = '']) => {
    setHeader('Orders', '<button class="btn" data-export>Export for accountant</button>');
    let status = first === 'review' ? 'review' : ''; let q = ''; let page = 1;
    el.innerHTML = `<div data-action></div><div class="toolbar-row"><div class="search-box-wrap">${icon('search')}<input class="input" type="search" data-search placeholder="Order number, name or phone" aria-label="Search orders"></div>
      <select class="select toolbar-select-wrap" data-status aria-label="Status"><option value="">All orders</option><option value="review"${status ? ' selected' : ''}>Needs approval</option>${Object.entries(ORDER_LABEL).filter(([k]) => k !== 'placed').map(([k, l]) => `<option value="${k}">${h(l)}</option>`).join('')}</select><span class="toolbar-count" data-count></span></div>
      <div data-list>${skeletonRows(5)}</div><div data-pager></div>`;
    const load = async () => {
      const d = (await api('GET', `shop-orders?status=${status}&q=${encodeURIComponent(q)}&page=${page}`)).data;
      $('[data-action]', el).innerHTML = R.needsAction(d.needsAction);
      $('[data-count]', el).textContent = `${d.total} ${d.total === 1 ? 'order' : 'orders'}`;
      $('[data-list]', el).innerHTML = R.orderRows(d.orders);
      $('[data-pager]', el).innerHTML = pager(d.total, d.page, d.pageSize);
    };
    await load();
    $('[data-status]', el).onchange = (e) => { status = e.target.value; page = 1; load().catch(toastError); };
    $('[data-search]', el).addEventListener('input', debounce((e) => { q = e.target.value; page = 1; load().catch(toastError); }, 250));
    el.addEventListener('click', (e) => {
      const pg = e.target.closest('[data-page]'); if (pg) { page = Number(pg.dataset.page); load().catch(toastError); return; }
      const tr = e.target.closest('tr[data-id]'); if (tr && !e.target.closest('a')) location.hash = `order/${encodeURIComponent(tr.dataset.id)}`;
    });
    $('[data-export]').onclick = () => {
      const today = new Date().toISOString().slice(0, 10);
      const m = modal({ title: 'Export for the accountant', body: `<p class="muted">Paid orders in a date range (Indian time). Buyer name, GSTIN, state and amounts only: no phone or address.</p>
        <div class="grid-2"><div class="field"><label for="x-from">From</label><input class="input" id="x-from" type="date" data-from data-range="export" required value="${today.slice(0, 8)}01"></div><div class="field"><label for="x-to">To</label><input class="input" id="x-to" type="date" data-to data-range="export" required value="${today}"></div></div>
        <div class="field"><label for="x-kind">File</label><select class="select" id="x-kind" data-kind><option value="orders">One row per order</option><option value="items">One row per item (with GST split)</option></select></div>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn btn-primary" data-ok>Download CSV</button>' });
      $('[data-ok]', m.el).onclick = () => { location.href = `/api/admin/shop-export?from=${encodeURIComponent(val(m.el, '[data-from]'))}&to=${encodeURIComponent(val(m.el, '[data-to]'))}&kind=${val(m.el, '[data-kind]')}`; m.close(true); };
    };
  };

  views.order = async (el, [id]) => {
    setHeader('<span class="crumb">Orders /</span> Order');
    const load = async () => { const d = (await api('GET', `shop-orders?id=${encodeURIComponent(id)}`)).data; el.innerHTML = R.orderDetail(d); return d; };
    let d = await load();
    const post = (body, msg) => async () => { await api('POST', 'shop-orders', { id, ...body }); toast(msg); window.dispatchEvent(new Event('medico:counts')); d = await load(); };
    el.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const act = b.dataset.act;
      if (act === 'next') {
        const to = b.dataset.to;
        if (to === 'shipped') {
          const m = modal({ title: 'Mark as shipped', body: '<div class="field"><label for="c-c">Courier</label><input class="input" id="c-c" data-courier maxlength="80"></div><div class="field"><label for="c-t">Tracking number</label><input class="input" id="c-t" data-track maxlength="80"></div>', foot: '<button class="btn" data-close>Cancel</button><button class="btn btn-primary" data-ok>Mark shipped</button>' });
          $('[data-ok]', m.el).onclick = (ev) => run(ev.currentTarget, async () => { await post({ action: 'status', to, courier: val(m.el, '[data-courier]'), trackingNumber: val(m.el, '[data-track]') }, 'Marked as shipped')(); m.close(true); });
        } else await run(b, post({ action: 'status', to }, `Marked as ${to}`)).catch(() => {});
        return;
      }
      if (act === 'approve' && d.order.status === 'paid') return run(b, post({ action: 'approve' }, 'Order approved'));
      if (act === 'decline') {
        const paid = d.order.status === 'paid';
        const m = modal({ title: 'Decline this order', body: `<p class="muted">Held items go back into stock and its rentals are cancelled.${paid ? ' The order then waits as Refund due: pay the money back in the Razorpay dashboard.' : ''}</p><div class="field"><label for="d-why">Reason (the customer sees this)</label><input class="input" id="d-why" data-why maxlength="200" placeholder="Such as: out of stock, or we could not reach you"></div>`,
          foot: '<button class="btn" data-close>Back</button><button class="btn btn-danger" data-ok>Decline order</button>' });
        $('[data-ok]', m.el).onclick = (ev) => run(ev.currentTarget, async () => { await post({ action: 'cancel', reason: val(m.el, '[data-why]') }, 'Order declined')(); m.close(true); });
        return;
      }
      if (act === 'approve') {
        const open = d.items.filter((i) => i.unit_price_paise === null);
        const deposits = d.rentals.filter((r) => r.status === 'requested' && r.deposit_paise === null);
        const m = modal({ title: `Approve order ${d.order.id}`, body: `<p class="muted">Do this after the call.${d.rentals.length ? ' It also books the rental dates.' : ''}</p>${deposits.map((r) => `<div class="field"><label for="dep-${h(r.id)}">Refundable deposit for ${h(r.title)} (₹)</label><input class="input" id="dep-${h(r.id)}" data-deposit="${h(r.id)}" type="number" min="0" step="0.01" inputmode="decimal"><span class="hint">Type 0 for none.</span></div>`).join('')}${open.map((i) => `<div class="field"><label for="p-${h(i.id)}">Price of one ${h(i.title)} (₹, GST included)</label><input class="input" id="p-${h(i.id)}" data-price="${h(i.id)}" type="number" min="1" step="0.01" inputmode="decimal"></div>`).join('')}
          <div class="field"><label for="c-del">Delivery charge (₹)</label><input class="input" id="c-del" data-del type="number" min="0" step="0.01" inputmode="decimal" value="${d.deliveryOpen ? '' : h(d.order.delivery_paise / 100)}"><span class="hint">Type 0 for free delivery.</span></div>`,
        foot: '<button class="btn" data-close>Not yet</button><button class="btn btn-primary" data-ok>Approve order</button>' });
        $('[data-ok]', m.el).onclick = (ev) => run(ev.currentTarget, async () => {
          if (val(m.el, '[data-del]') === '') throw new Error('Type the delivery charge you agreed. Use 0 for free delivery.');
          await post({ action: 'approve', deposits: Object.fromEntries($$('[data-deposit]', m.el).map((x) => [x.dataset.deposit, x.value])), delivery: val(m.el, '[data-del]'), prices: Object.fromEntries($$('[data-price]', m.el).map((x) => [x.dataset.price, x.value])) }, 'Order approved')();
          m.close(true);
        });
        return;
      }
      if (act === 'pay') return run(b, post({ action: 'pay', via: val(el, '[data-via]') }, 'Payment recorded'));
      if (act === 'cancel' && d.order.status !== 'pending_payment') { if (await confirmBox('Cancel this order?', `Counted items go back into stock and rentals not handed over yet are cancelled.${!d.order.to_confirm ? ' The order then waits as Refund due: pay the money back in the Razorpay dashboard.' : d.order.paid_at ? ' It is marked refunded: give the customer the money back yourself.' : ''}`, { ok: 'Cancel order', danger: true })) await run(b, post({ action: 'cancel' }, 'Order cancelled')); return; }
      if (act === 'cancel') { if (await confirmBox('Cancel this unpaid order?', 'Razorpay is checked first. If a payment exists the order is marked paid instead.', { ok: 'Cancel order', danger: true })) await run(b, post({ action: 'cancel' }, 'Order cancelled')); return; }
      if (act === 'invoice') return run(b, post({ action: 'invoice', invoiceNumber: val(el, '[data-inv]') }, 'Invoice number saved'));
      if (act === 'note') return run(b, post({ action: 'note', note: val(el, '[data-note]') }, 'Note added'));
      if (act === 'ack') return run(b, post({ action: 'ack' }, 'Marked as dealt with'));
    });
  };

  /* Rentals */
  views.rentals = async (el, [tab = 'list']) => {
    setHeader('Rentals', tab === 'equipment' ? '<button class="btn btn-primary" data-add>Add equipment</button>' : '');
    el.innerHTML = `${tabs([['list', 'Requests'], ['equipment', 'Equipment'], ['calendar', 'Calendar']], tab)}<div data-body>${skeletonRows(4)}</div>`;
    $$('[data-tab]', el).forEach((b) => { b.onclick = () => { location.hash = `rentals/${b.dataset.tab}`; }; });
    const body = $('[data-body]', el);
    if (tab === 'equipment') {
      let all = [];
      const load = async () => {
        all = (await api('GET', 'shop-products')).data.products;
        body.innerHTML = `<p class="page-lead">Everything here is on the Rental page of the website. "Online booking" items show the rent and go in the cart. "Ask to rent" items show no price, and customers send an enquiry.</p>${R.equipmentRows(all.filter((p) => Number(p.rent_per_day) > 0 && p.rental_units > 0 || p.rental_enabled))}`;
      };
      await load();
      body.addEventListener('click', (e) => {
        const tr = e.target.closest('tr[data-id]');
        if (tr && e.target.closest('[data-edit]')) equipmentDialog(all.find((p) => p.id === tr.dataset.id), load);
      });
      $('[data-add]').onclick = () => {
        const rest = all.filter((p) => !(Number(p.rent_per_day) > 0 && p.rental_units > 0));
        const m = modal({ title: 'Add rental equipment', body: `<div class="field"><label for="a-p">Product</label><select class="select" id="a-p" data-pick>${rest.map((p) => `<option value="${h(p.id)}">${h(p.title)}</option>`).join('')}</select><span class="hint">Not in the list? Add it under Products first.</span></div>`,
          foot: '<button class="btn" data-close>Cancel</button><button class="btn btn-primary" data-ok>Next</button>' });
        $('[data-ok]', m.el).onclick = () => { const p = rest.find((x) => x.id === val(m.el, '[data-pick]')); m.close(true); if (p) equipmentDialog(p, load); };
      };
      return;
    }
    if (tab === 'calendar') {
      const c = (await api('GET', 'shop-rentals?view=calendar&days=31')).data;
      body.innerHTML = c.products.length ? c.products.map((p) => `<section class="card" style="margin-bottom:14px"><div class="card-head"><h3>${h(p.title)}</h3><span class="muted small">${h(p.units)} ${p.units === 1 ? 'unit' : 'units'} in the fleet</span></div><div class="card-body" style="overflow-x:auto"><table class="table"><thead><tr>${p.days.map((d) => `<th class="num">${h(d.day.slice(8))}</th>`).join('')}</tr></thead><tbody><tr>${p.days.map((d) => `<td class="num" title="${h(d.day)}: ${h(d.out)} out, ${h(d.booked)} booked">${d.out || d.booked ? `${d.out ? `<strong>${h(d.out)}</strong>` : ''}${d.booked ? `<span class="muted">+${h(d.booked)}</span>` : ''}` : '·'}</td>`).join('')}</tr></tbody></table><p class="muted small">From ${h(dayOnly(c.from))}. Bold = units out with customers, grey = confirmed and waiting.</p></div></section>`).join('') : empty('No rental equipment yet');
      return;
    }
    let status = ''; let q = ''; let page = 1;
    body.innerHTML = `<div class="toolbar-row"><div class="search-box-wrap">${icon('search')}<input class="input" type="search" data-search placeholder="Customer or equipment" aria-label="Search rentals"></div>
      <select class="select toolbar-select-wrap" data-status aria-label="Status"><option value="">All</option>${Object.entries(RENT_LABEL).map(([k, l]) => `<option value="${k}">${h(l)}</option>`).join('')}</select></div><div data-list></div><div data-pager></div>`;
    const load = async () => {
      const d = (await api('GET', `shop-rentals?status=${status}&q=${encodeURIComponent(q)}&page=${page}`)).data;
      $('[data-list]', body).innerHTML = R.rentalRows(d.rentals);
      $('[data-pager]', body).innerHTML = pager(d.total, d.page, d.pageSize);
    };
    await load();
    $('[data-status]', body).onchange = (e) => { status = e.target.value; page = 1; load().catch(toastError); };
    $('[data-search]', body).addEventListener('input', debounce((e) => { q = e.target.value; page = 1; load().catch(toastError); }, 250));
    body.addEventListener('click', (e) => {
      const pg = e.target.closest('[data-page]'); if (pg) { page = Number(pg.dataset.page); load().catch(toastError); return; }
      const tr = e.target.closest('tr[data-id]'); if (tr) rentalDialog(tr.dataset.id, load);
    });
  };

  function equipmentDialog(p, done) {
    const listed = Number(p.rent_per_day) > 0 && p.rental_units > 0;
    const m = modal({ title: p.title, body: `
      <div class="field"><label for="e-r">Rent per day (₹)</label><input class="input" id="e-r" data-rent type="number" min="0" step="0.01" inputmode="decimal" value="${h(p.rent_per_day ?? '')}"></div>
      <div class="field"><label for="e-d">Refundable deposit (₹)</label><input class="input" id="e-d" data-dep type="number" min="0" step="0.01" inputmode="decimal" value="${h(p.rental_deposit ?? '')}"><span class="hint">For one unit. Type 0 for none. Empty: customers are told you confirm it on the call.</span></div>
      <div class="field"><label for="e-u">Units you rent out</label><input class="input" id="e-u" data-units type="number" min="0" step="1" inputmode="numeric" value="${h(p.rental_units ?? '')}"><span class="hint">Kept apart from the stock you sell.</span></div>
      <label class="switch switch-row"><input type="checkbox" data-on ${p.rental_enabled ? 'checked' : ''}><span><strong>Online booking</strong><small>On: customers see the rent, pick dates and add it to the cart. Off: they see "Ask to rent" and no price.</small></span></label>`,
    foot: `${listed ? '<button class="btn" data-stop>Stop renting</button>' : '<button class="btn" data-close>Cancel</button>'}<button class="btn btn-primary" data-ok>Save</button>` });
    const save = (btn, fields, msg) => run(btn, async () => { await api('PUT', 'products', { id: p.id, ...fields }); m.close(true); toast(msg); }, done);
    $('[data-ok]', m.el).onclick = (e) => save(e.currentTarget, { rent_per_day: val(m.el, '[data-rent]'), rental_deposit: val(m.el, '[data-dep]'), rental_units: val(m.el, '[data-units]'), rental_enabled: $('[data-on]', m.el).checked }, 'Rental equipment saved');
    const stop = $('[data-stop]', m.el);
    if (stop) stop.onclick = async (e) => {
      const btn = e.currentTarget;
      if (await confirmBox('Stop renting this?', 'It leaves the Rental page. Bookings you already have stay, and the product itself is not deleted.', { ok: 'Stop renting', danger: true })) save(btn, { rental_enabled: false, rental_units: 0 }, 'Taken off the Rental page');
    };
  }

  async function rentalDialog(id, done) {
    const d = (await api('GET', `shop-rentals?id=${encodeURIComponent(id)}`)).data;
    const r = d.rental;
    const idOptions = d.idTypes.map((t) => `<option value="${h(t)}">${h(t.replace(/_/g, ' '))}</option>`).join('');
    const forms = {
      requested: r.deposit_paise === null ? '<div class="field"><label for="d-p">Refundable deposit you agreed (₹)</label><input class="input" id="d-p" data-deposit type="number" min="0" step="0.01" inputmode="decimal"><span class="hint">For all units together. Type 0 for none.</span></div>' : '',
      confirmed: `<h3 class="label">Hand over to the customer</h3><div class="grid-2"><div class="field"><label for="h-t">ID checked in person</label><select class="select" id="h-t" data-idtype>${idOptions}</select></div>
        <div class="field"><label for="h-l">Last 4 characters only</label><input class="input" id="h-l" data-last4 maxlength="4" autocomplete="off"><span class="hint">Never type the full number. No photo of the ID is kept.</span></div></div>
        <div class="field"><label for="h-c">Condition at handover</label><textarea class="textarea" id="h-c" data-cond rows="2"></textarea></div>`,
      out: `<h3 class="label">Record the return</h3><div class="field"><label for="r-c">Condition when returned</label><textarea class="textarea" id="r-c" data-cond rows="2"></textarea></div>
        <div class="grid-3"><div class="field"><label for="r-d">Returned on</label><input class="input" id="r-d" type="date" data-on></div><div class="field"><label for="r-l">Late fee (₹)</label><input class="input" id="r-l" data-late type="number" min="0" step="0.01" value="0"></div><div class="field"><label for="r-m">Damage (₹)</label><input class="input" id="r-m" data-damage type="number" min="0" step="0.01" value="0"></div></div>`,
    };
    const main = { requested: ['confirm', 'Confirm booking'], confirmed: ['handover', 'Hand over'], out: ['return', 'Record return'] }[r.status];
    const m = modal({ title: `Rental ${r.product_title || ''}`, wide: true, body: `${R.rentalDetail(d)}${forms[r.status] || ''}`,
      foot: `<button class="btn" data-close>Close</button>${['requested', 'confirmed'].includes(r.status) ? '<button class="btn" data-do="cancel">Cancel booking</button>' : ''}${main ? `<button class="btn btn-primary" data-do="${main[0]}">${main[1]}</button>` : ''}` });
    m.el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-do]'); if (!b) return;
      const action = b.dataset.do;
      const body = { id, action };
      if (action === 'confirm' && r.deposit_paise === null) body.deposit = val(m.el, '[data-deposit]');
      if (action === 'handover') Object.assign(body, { idType: val(m.el, '[data-idtype]'), idLast4: val(m.el, '[data-last4]'), condition: val(m.el, '[data-cond]') });
      if (action === 'return') Object.assign(body, { condition: val(m.el, '[data-cond]'), returnedOn: val(m.el, '[data-on]') || undefined, lateFee: val(m.el, '[data-late]'), damage: val(m.el, '[data-damage]') });
      run(b, async () => { await api('POST', 'shop-rentals', body); m.close(true); toast('Rental updated'); }, done);
    });
  }

  /* Offers */
  views.offers = async (el) => {
    setHeader('Offers', '<button class="btn btn-primary" data-add>New offer</button>');
    el.innerHTML = `<p class="page-lead">Discounts for products, rentals or both. An offer without a code applies by itself. If two fit, the customer gets the better one, never both.</p><div data-list>${skeletonRows(3)}</div>`;
    let list = [];
    const load = async () => { list = (await api('GET', 'shop-offers')).data.offers; $('[data-list]', el).innerHTML = R.offerRows(list); };
    await load();
    $('[data-add]').onclick = () => offerDialog(null, load);
    el.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-id]'); if (tr && e.target.closest('[data-edit]')) offerDialog(list.find((o) => String(o.id) === tr.dataset.id), load); });
  };

  function offerDialog(offer, done) {
    const o = offer || { kind: 'percent', applies_to: 'both', active: true, show_strip: true };
    const f = (k, label, hint = '', type = 'text', extra = '') => `<div class="field" data-wrap="${k}"><label for="o-${k}">${h(label)}</label><input class="input" id="o-${k}" data-k="${k}" type="${type}" value="${h(o[k] ?? '')}" ${extra}>${hint ? `<span class="hint">${h(hint)}</span>` : ''}</div>`;
    const pick = (k, label, opts) => `<div class="field"><label for="o-${k}">${h(label)}</label><select class="select" id="o-${k}" data-k="${k}">${opts.map(([v, t]) => `<option value="${v}"${o[k] === v ? ' selected' : ''}>${h(t)}</option>`).join('')}</select></div>`;
    const num = 'min="0" step="0.01" inputmode="decimal"';
    const m = modal({ title: offer ? 'Edit offer' : 'New offer', wide: true, body: `
      <div class="grid-2">${f('name', 'Name customers see', 'Such as "Winter offer".', 'text', 'maxlength="60"')}${f('code', 'Code (optional)', 'Leave empty and the discount applies by itself.', 'text', 'maxlength="20" autocomplete="off" style="text-transform:uppercase"')}</div>
      <div class="grid-3">${pick('applies_to', 'For', [['both', 'Products and rentals'], ['sale', 'Products only'], ['rental', 'Rentals only']])}${pick('kind', 'Discount type', [['percent', 'Percentage'], ['fixed', 'Fixed amount']])}${f('value', 'Percent off', '', 'number', num)}</div>
      <div class="grid-3">${f('starts_on', 'First day (optional)', '', 'date', 'data-range="offer"')}${f('ends_on', 'Last day (optional)', 'Runs until midnight that day.', 'date', 'data-range="offer"')}${f('usage_limit', 'Total uses (optional)', 'Empty means no limit.', 'number', 'min="1" step="1" inputmode="numeric"')}</div>
      <div class="grid-2">${f('min_spend', 'Minimum spend in rupees (optional)', 'Before delivery and deposit.', 'number', num)}${f('max_discount', 'Most it can take off in rupees (optional)', '', 'number', num)}</div>
      <label class="switch switch-row"><input type="checkbox" data-k="active" ${o.active ? 'checked' : ''}><span><strong>Offer is on</strong><small>Off stops it at once. Orders already placed keep their discount.</small></span></label>
      <label class="switch switch-row"><input type="checkbox" data-k="show_strip" ${o.show_strip ? 'checked' : ''}><span><strong>Show at the top of the website</strong><small>One line above the menu on every page, with the code if there is one. The newest offer shows if there are several.</small></span></label>
      <p class="muted small">The discount never touches delivery or a rental deposit.</p>`,
    foot: `${offer && !offer.uses ? '<button class="btn" data-del>Delete</button>' : ''}<button class="btn" data-close>Cancel</button><button class="btn btn-primary" data-ok>Save</button>` });
    const sync = () => {
      const pc = val(m.el, '[data-k="kind"]') === 'percent';
      $('label[for="o-value"]', m.el).textContent = pc ? 'Percent off' : 'Rupees off';
      $('[data-wrap="max_discount"]', m.el).hidden = !pc;
    };
    sync(); $('[data-k="kind"]', m.el).onchange = sync;
    $('[data-ok]', m.el).onclick = (e) => run(e.currentTarget, async () => {
      const body = { id: offer ? offer.id : null };
      $$('[data-k]', m.el).forEach((i) => { body[i.dataset.k] = i.type === 'checkbox' ? i.checked : i.value; });
      await api(offer ? 'PUT' : 'POST', 'shop-offers', body);
      m.close(true); toast('Offer saved');
    }, done);
    const del = $('[data-del]', m.el);
    if (del) del.onclick = async (e) => {
      const btn = e.currentTarget;
      if (await confirmBox('Delete this offer?', 'Nobody has used it yet, so nothing else changes.', { ok: 'Delete', danger: true })) run(btn, async () => { await api('DELETE', `shop-offers?id=${offer.id}`); m.close(true); toast('Offer deleted'); }, done);
    };
  }

  /* Shop settings */
  views.shopsettings = async (el) => {
    setHeader('Shop settings');
    const res = await api('GET', 'shop-settings');
    const s = res.data;
    const f = (k, label, v, hint = '', type = 'text', extra = '') => `<div class="field"><label for="s-${k}">${h(label)}</label><input class="input" id="s-${k}" data-k="${k}" type="${type}" value="${h(v)}" ${extra}>${hint ? `<span class="hint">${h(hint)}</span>` : ''}</div>`;
    el.innerHTML = `<section class="card"><div class="card-body">
      <label class="switch switch-row"><input type="checkbox" data-k="shop_open" ${s.shop_open ? 'checked' : ''}><span><strong>Shop is open</strong><small>When off, nobody can place an order or book a rental.</small></span></label>
      <div class="grid-2">${f('shop_delivery_charge', 'Delivery charge (₹)', s.shop_delivery_charge, '0 means free delivery. Empty: you say it when you confirm each order.', 'number', 'min="0" step="0.01"')}${f('shop_free_delivery_above', 'Free delivery above (₹)', s.shop_free_delivery_above, '0 means no threshold.', 'number', 'min="0" step="0.01"')}</div>
      <div class="field"><label for="s-pins">PIN codes we deliver to</label><textarea class="textarea" id="s-pins" data-k="shop_pincodes" rows="3">${h((s.shop_pincodes || []).join(', '))}</textarea><span class="hint">6-digit PIN codes separated by commas or spaces. Leave empty to deliver to all of Jammu and Kashmir.</span></div>
      ${f('shop_default_gst', 'Usual GST rate %', s.shop_default_gst, 'Your prices already include GST. Saving copies this rate into every product that has none. To use another rate for one product, edit it in Shop prices.', 'text', 'inputmode="decimal" maxlength="5"')}
      ${f('shop_grievance_officer', 'Grievance officer (name and contact)', s.shop_grievance_officer)}${f('shop_device_reg_no', 'Medical device registration number', s.shop_device_reg_no)}
      <button class="btn btn-primary" data-save>Save settings</button></div></section>
      <h2 class="label" style="margin-top:24px">Recent changes</h2><div data-audit>${R.auditRows(res.audit || [])}</div>`;
    $('[data-save]', el).onclick = (e) => run(e.currentTarget, async () => {
      const body = {};
      $$('[data-k]', el).forEach((i) => { body[i.dataset.k] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? (i.value === '' ? 0 : Number(i.value)) : i.value; });
      await api('PUT', 'shop-settings', body);
      toast('Shop settings saved');
      $('[data-audit]', el).innerHTML = R.auditRows((await api('GET', 'shop-settings')).audit || []);
    });
  };
})();
