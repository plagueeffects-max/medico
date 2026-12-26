// Order emails through Resend. Off until RESEND_API_KEY and SHOP_MAIL_FROM are set. A mail problem never affects an order.
const { query, withTimeout } = require('./db');
const { getSettings } = require('./settings');

const rupees = (paise) => `Rs ${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0 })}`;
const configured = () => Boolean(process.env.RESEND_API_KEY && process.env.SHOP_MAIL_FROM);

async function send(key, message) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    // The webhook and the browser can both report one payment: the same key means one email
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ from: process.env.SHOP_MAIL_FROM, ...message }),
  });
  if (!r.ok) throw new Error(`Resend answered ${r.status}`);
}

const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Emails for an order to confirm by phone. No total is called final: a price, a deposit or the delivery may still be open. */
function composePlaced(o, items, rentals, s) {
  const list = [
    ...items.map((i) => `${i.title} x ${i.qty}: ${i.unit_price_paise === null ? 'price to be confirmed' : rupees(i.unit_price_paise * i.qty)}`),
    ...rentals.map((r) => `Rental: ${r.title} x ${r.qty}, ${day(r.from_date)} to ${day(r.to_date)}: ${rupees(r.rent_paise)}${r.deposit_paise === null ? ', deposit to be confirmed' : `, refundable deposit ${rupees(r.deposit_paise)}`}`),
    ...(o.offer_label ? [`Offer: ${o.offer_label}`] : []),
  ];
  const out = [{
    to: s.email, subject: `New order ${o.id} to approve`,
    text: ['Call the customer, then approve or decline this order. Nothing has been paid.', '', ...list, '', 'The name, phone and address are in Admin > Orders.'].join('\n'),
  }];
  if (o.buyer_email) {
    out.push({
      to: o.buyer_email, reply_to: s.email, subject: `We have your order ${o.id}`,
      text: ['Thank you. We are checking your order and will call you to agree the price, delivery and how to pay. Nothing has been charged.', '', `Order number: ${o.id}`, '', ...list, '',
        `Questions? Call ${s.phone} and quote the order number.`, '', 'Medico Scientific Service Centre'].join('\n'),
    });
  }
  return out;
}

/** Emails for a paid order: one to the shop, one to the buyer if they gave an address. Plain text, so nothing needs escaping. */
function compose(o, items, s) {
  const bill = [
    ...items.map((i) => `${i.title} x ${i.qty}: ${rupees(i.unit_price_paise * i.qty)}`), '',
    ...(o.discount_paise ? [`Discount, ${o.offer_label}: -${rupees(o.discount_paise)}`] : []),
    `Delivery: ${o.delivery_paise ? rupees(o.delivery_paise) : 'Free'}`, `Total paid: ${rupees(o.total_paise)}`,
  ];
  const refund = o.status === 'refund_due';
  const out = [{
    to: s.email,
    subject: refund ? `Refund needed: order ${o.id}` : `New paid order ${o.id}, ${rupees(o.total_paise)}`,
    text: [refund ? 'This payment arrived after the stock ran out. Refund it in the Razorpay dashboard.' : 'A new order is paid. Approve it in the admin, then pack it.',
      '', ...bill, '', 'The buyer and address are in Admin > Orders.'].join('\n'),
  }];
  if (o.buyer_email && !refund) {
    out.push({
      to: o.buyer_email,
      reply_to: s.email,
      subject: `We have your order ${o.id}`,
      text: ['Thank you. Your payment is received and we will pack your order soon.', '', `Order number: ${o.id}`, '', ...bill, '',
        `Delivering to: ${o.city}, ${o.state} ${o.pincode}`, '', `Questions? Call ${s.phone} and quote the order number.`, '',
        'Medico Scientific Service Centre'].join('\n'),
    });
  }
  return out;
}

async function orderPlaced(id) {
  if (!configured()) return;
  try {
    const [[o], items, rentals, s] = await Promise.all([
      query('SELECT * FROM medico_orders WHERE id = $1', [id]),
      query('SELECT title, qty, unit_price_paise FROM medico_order_items WHERE order_id = $1 ORDER BY id', [id]),
      query(`SELECT p.title, r.qty, to_char(r.from_date, 'YYYY-MM-DD') AS from_date, to_char(r.to_date, 'YYYY-MM-DD') AS to_date, r.rent_paise, r.deposit_paise
               FROM medico_rental_requests r JOIN medico_products p ON p.id = r.product_id WHERE r.order_id = $1 ORDER BY r.id`, [id]),
      getSettings(),
    ]);
    // Anyone can type any address, so one inbox gets at most two of these a day from us
    const [{ n }] = o.buyer_email ? await query(`SELECT count(*)::int AS n FROM medico_orders WHERE lower(buyer_email) = lower($1) AND created_at > now() - interval '1 day'`, [o.buyer_email]) : [{ n: 0 }];
    if (n > 2) o.buyer_email = null;
    await withTimeout(Promise.all(composePlaced(o, items, rentals, s).map((m, i) => send(`order-placed-${id}-${i}`, m))), 4000);
  } catch (err) {
    console.error('[shop mail] not sent for order', id, err.message);
  }
}

/** Tells the buyer that the order moved on: approved, shipped or declined. */
function composeUpdate(o, kind, s) {
  const lines = {
    approved: ['Your order is approved', 'We have checked your order and are getting it ready.'],
    shipped: ['Your order is on its way', `Courier: ${o.courier}`, `Tracking number: ${o.tracking_number}`],
    declined: ['Your order was cancelled', ...(o.decline_reason ? [`Reason: ${o.decline_reason}`] : []), ...(o.status === 'refund_due' ? ['Your payment will be sent back to you.'] : [])],
  }[kind];
  return { to: o.buyer_email, reply_to: s.email, subject: `${lines[0]}: ${o.id}`, text: [...lines.slice(1), '', `Order number: ${o.id}`, '', `Questions? Call ${s.phone} and quote the order number.`, '', 'Medico Scientific Service Centre'].join('\n') };
}
async function orderUpdate(id, kind) {
  if (!configured()) return;
  try {
    const [o] = await query('SELECT * FROM medico_orders WHERE id = $1', [id]);
    if (o && o.buyer_email) await withTimeout(send(`order-${kind}-${id}`, composeUpdate(o, kind, await getSettings())), 4000);
  } catch (err) {
    console.error('[shop mail] not sent for order', id, err.message);
  }
}

async function orderPaid(id) {
  if (!configured()) return;
  try {
    const [o] = await query('SELECT * FROM medico_orders WHERE id = $1', [id]);
    const items = await query('SELECT title, qty, unit_price_paise FROM medico_order_items WHERE order_id = $1 ORDER BY id', [id]);
    const mails = compose(o, items, await getSettings());
    await withTimeout(Promise.all(mails.map((m, i) => send(`order-${o.status}-${id}-${i}`, m))), 4000);
  } catch (err) {
    console.error('[shop mail] not sent for order', id, err.message);
  }
}

module.exports = { configured, send, orderPaid, orderPlaced, orderUpdate, compose, composePlaced };
