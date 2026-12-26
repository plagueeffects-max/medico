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
    text: [refund ? 'This payment arrived after the stock ran out. Refund it in the Razorpay dashboard.' : 'A new order is paid and ready to pack.',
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

module.exports = { orderPaid, compose };
