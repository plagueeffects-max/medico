# Medico shop: build contract

Status: agreed direction, December 2026. Every shop ticket follows this file. If a ticket and this file disagree, stop and ask.

## Decisions

- The shop lives in this repo. Nothing connects to the old medicogroup.in server or its code.
- Razorpay takes the money (the firm's own account). Stripe is invite-only for Indian businesses.
- Our database is the only record of products, prices, stock, orders and rentals. Razorpay's dashboard is used only for payments, refunds, settlements and disputes.
- Guests can fill a cart without logging in. Contact and address details are required at checkout. There are no customer accounts in version 1.
- Two flows, one cart: **buy** and **rent**. Every order, paid online or not, waits for staff approval before it is packed or handed over.
- Every visible product goes in the cart unless its stock is counted at 0. A product without a price says "Price on request". One cart holds products and rentals.

## Safety rules for everyone

- `.env` points at a live Neon database shared with other projects. Never read or print `.env`. Never run `db:setup`, an import or the smoke test against it. The owner approves every live database write.
- Local work uses `MEDICO_LOCAL_DB=1` (PGlite, an in-process Postgres stored in the gitignored `.local-db/`). With that flag set, no code path may open a Neon connection.
- Only touch tables that start with `medico_`. Schema changes are additive and idempotent, in `scripts/db-setup.js`.
- Do not push, deploy or merge. Commit to your own ticket branch only.
- Never log or commit keys, addresses, phone numbers or documents.
- Vanilla HTML, CSS and JS. No framework, no Tailwind. Match the existing tokens in `assets/css/site.css`.

## Product fields (new columns on `medico_products`)

| Column | Type | Meaning |
|---|---|---|
| `source_id` | varchar(40), unique, nullable | id on the old site, used to re-run the import safely |
| `kind` | varchar(20), default `product` | `product` or `accessory` |
| `subcategory` | varchar(100), default empty | child category |
| `model_number` | varchar(120) | |
| `price_max` | numeric(12,2) | upper end of an old price range. Admin only. Never public, never shown as a "was" price |
| `sale_enabled` | boolean, default **false** | the owner has confirmed the price and allows online sale |
| `stock_qty` | int, nullable, `>= 0` | units for sale. Null means not tracked, so not sold online |
| `rental_enabled` | boolean, default false | |
| `rent_per_day` | numeric(12,2) | |
| `rental_deposit` | numeric(12,2) | refundable |
| `rental_units` | int, nullable, `>= 0` | rental fleet size, separate from `stock_qty` |
| `gst_rate` | numeric(5,2), nullable | set by the owner's accountant. Never guessed in code |
| `hsn` | varchar(12) | |
| `country_of_origin` | varchar(80) | |
| `importer` | varchar(300) | manufacturer, packer or importer name and address |
| `needs_prescription` | boolean, default false | staff ask for a prescription before dispatch |
| `brochure_url` | varchar(500) | |
| `fits` | jsonb, default `[]` | ids of products this accessory fits |

A product is **buyable** when it is visible, `sale_enabled`, `price > 0`, `gst_rate` and `country_of_origin` are set, and `stock_qty > 0`. This rule lives in one function used by the API, the pages and the admin.

`price` is the GST-inclusive selling price in rupees.

## Order tables

- `medico_orders`: `id` (short, human readable, not guessable in sequence), `token_hash` (guest order link), `status`, buyer name, phone, email, address fields, `state`, `pincode`, optional `buyer_gstin`, `subtotal_paise`, `delivery_paise`, `total_paise`, `razorpay_order_id` (unique), `idempotency_key` (unique), `hold_expires_at`, `invoice_number`, `courier`, `tracking_number`, `notes`, timestamps.
- `medico_order_items`: a snapshot of product id, title, SKU, HSN, GST rate, unit price in paise and quantity. Later product edits never change an old order.
- `medico_payments`: `razorpay_payment_id` (unique), order id, amount, status, method, `refunded_paise`.
- `medico_webhook_events`: Razorpay event id as primary key, so a repeat is ignored.
- `medico_rental_requests`: product, dates, quantity, contact details, quoted rent and deposit (null = agreed on the call), status, notes, and `order_id` when it came from a cart.
- `medico_stock_moves`: product, change, reason, order id, admin note, time. Every stock change writes one row.

Order status: `pending_payment`, `paid`, `packed`, `shipped`, `delivered`, plus `cancelled`, `expired`, `refund_due`, `refunded`.

Rental status: `requested`, `confirmed`, `out`, `returned`, `cancelled`.

## Rules that protect money and stock

1. The browser sends product ids and quantities only. The server reads prices and computes the total. If the total differs from what the customer saw, the server rejects the order with the new total.
2. All order money is integer paise.
3. Creating an order reserves stock for 30 minutes. The reservation, order and items are written in one transaction. `stock_qty >= 0` is a database constraint, so two buyers cannot take the last unit.
4. A repeated `idempotency_key` returns the same order.
5. An order becomes `paid` only after the server verifies the Razorpay signature, amount, currency and order id. The browser callback and the webhook use the same function, and running it twice changes nothing.
6. The webhook signature is checked against the raw body with a constant-time comparison.
7. An expired reservation returns its stock exactly once. A payment that arrives after expiry takes the stock again if available, otherwise the order becomes `refund_due` and staff are alerted.
8. An order is paid online only when every line can be (`isBuyable`), a delivery charge is decided, there is no rental and the total is at most Rs 5,00,000. Any other order is placed unpaid (`placed`), and staff approve it by phone.
9. Rental requests take no payment, so they do not depend on `shop_open`; each item has its own `rental_enabled` switch. Rental dates are checked per day: overlapping `confirmed` and `out` bookings may not exceed `rental_units`.
10. No live Razorpay key can be used while `RAZORPAY_MODE` is not `live`.

## Public API (`api/shop.js`, routed from `/api/shop/<name>`)

| Route | Body | Result |
|---|---|---|
| `POST quote` | `{ items: [{ id, qty }], rentals: [{ id, qty, from, to }], code?, pincode?, replaces? }` | line prices, delivery, total, and a reason for any item that cannot be bought |
| `POST order` | `{ items, rentals, mode, buyer, address, expectedTotalPaise, idempotencyKey, consent, replaces? }` | `{ orderId, token, razorpayOrderId, amountPaise, keyId }` |
| `POST verify` | Razorpay ids and signature | `{ status }` |
| `POST webhook` | Razorpay event | 200 once stored |
| `GET order?id=` | `X-Order-Token` header | the buyer's own order, only with a valid token |

Success is `{ success: true, ... }`. Failure is `{ success: false, message, code }`, as in `api/_lib/http.js`.

Settings that the owner controls in Admin > Settings: delivery charge, free-delivery threshold, serviceable pincodes, whether the shop is open, grievance officer, GSTIN and medical device registration number.

## Approval

`placed` -> `confirmed` -> `packed` -> `shipped` -> `delivered`. Payment is recorded by staff (cash, UPI, bank transfer, card) and can come at any step after `confirmed`.
Every order starts in review: `placed`, or `paid` online without `approved_at`. Staff approve it (price, delivery and deposits are filled in then, and its rentals are booked) or decline it with a reason the customer reads. `packed` is refused before approval.
Counted units leave the stock when the order is placed and return when it is declined or cancelled. `low_stock_at` is the alert level per product (3 when empty). The order row holds product money only; rent and deposit stay on each rental row.
The checkout sends the `mode` it showed (`online` or `confirm`). If the server works out another one it answers `mode_changed`, and nothing is saved.
`shop_delivery_charge` null means "not decided", 0 means free.

## Addresses

`/shop/<category>`, `/product/<id>`, `/rental/<id>`, `/order/<id>`, `/admin`. No `.html` and no query strings. Old addresses redirect (`vercel.json` and `server.js`; keep both in step). An order opens from a private link; its key stays in the browser and leaves the address bar.

## Admin sign-in

Password, then a 6-digit code by email. The code is asked for once `RESEND_API_KEY` and `SHOP_MAIL_FROM` are set. `ADMIN_EMAIL_CODE=off` is the way back in if email fails.

## Personal data

- Version 1 does not collect Aadhaar or any ID upload. Staff check ID in person at rental handover and record only the ID type and last four characters.
- Checkout shows a short plain notice of what is collected and why, with an unticked consent box. Marketing consent is separate and optional.

## Catalogue import

Source: `C:/Users/Furqan/Documents/medico-live-export` (70 products, 23 categories). It is outside git.

- Keep old slugs unchanged as product ids, so `/products/<slug>` can redirect to `/product/<slug>`.
- `price` = old `priceMin`, `price_max` = old `priceMax`, and `sale_enabled` = false for every product until the owner confirms it.
- Known bad data: Cardiovit AT-1G2 is priced at Rs 12, four SKUs are reused, and "Wisp Nasal Mask" exists twice. The import reports these and does not fix them silently.
- Sanitise all HTML with `api/_lib/sanitize.js`. Convert images to WebP.
- Never overwrite a product that already exists without printing the difference. Dry run is the default.
- Brochures total about 150 MB, so they are not committed to git. The import records file names only until storage is chosen.

## Security baseline (every ticket must keep this)

**Where code runs.** The pages in the browser never hold a secret and never reach the database. They call `/api/*` on the same domain. Only the functions in `api/` talk to Postgres and Razorpay. There is no second backend.

1. **Secrets** live only in Vercel environment variables. Never in git, HTML, client JavaScript, logs, error messages or tickets. Only the Razorpay key id may reach the browser.
2. **Database.** Production uses a Neon database that belongs to Medico alone, not the one shared with other projects. All queries are parameterised.
3. **Orders.** The order link carries a random token of at least 128 bits. The database stores only its hash. A wrong token and an unknown order give the same answer.
4. **Admin.** Password plus a one-time code, a session of at most 12 hours, sessions that can be revoked, and a login limit per IP and per account. `ADMIN_SESSION_SECRET` is required, with no fallback to the password.
5. **Audit log.** Every admin change to price, stock, order, refund or settings, and every customer data export, records who, what and when.
6. **Abuse limits** on every public POST, enforced on the server. IP addresses are stored as an HMAC with a secret key, not a plain hash.
7. **Pages.** Cart, checkout, order and admin pages load no third-party script except Razorpay Checkout. No inline script on those pages, so their Content-Security-Policy has no `unsafe-inline` for scripts. All customer text is escaped when shown, including in admin.
8. **Caching.** Any response with customer data is `Cache-Control: no-store` and noindex. Order tokens never reach analytics or a referrer.
9. **Personal data** is the minimum needed to deliver. Logs contain order ids, never names, phones, emails or addresses. No card or UPI details ever touch our server.
10. **Release gate.** 0 high or critical `npm audit` alerts, all tests passing, and the attack review (shop 8) closed before live payment keys are added.

## Offers (`api/_lib/offers.js`, Admin > Offers)
- An offer is a percentage or a fixed amount, for products, rentals or both. No code: it applies by itself. With a code: the buyer types it. Optional minimum spend, cap, first and last day (India time), total uses.
- One offer per order. The one that saves more wins.
- The discount never touches delivery or a rental deposit. Free delivery is judged on the subtotal before the discount.
- Uses are counted from orders (not cancelled or expired) and rental requests (not cancelled). There is no counter to keep in step.
- The order transaction locks the offer and checks it again. If it changed or ran out, the buyer gets `price_changed` with the new total and nothing is saved.
- The discount is stored on the order and on each line, so GST in the export is worked out on what was really paid.
- The strip above the header shows the newest offer marked for it that can be used now: a product offer needs an open shop. It is hidden on checkout and order pages.

## Front door (`api/_lib/guard.js`)

Pages and `/api/*` refuse known copy tools (403) and slow down floods per visitor (429). Search engines, AI search and link previews are let in on purpose. Counts live in each server's memory; if a real flood comes, switch on Bot Protection in the Vercel Firewall. An admin session lasts 12 hours, and changing `ADMIN_PASSWORD` signs every device out.
