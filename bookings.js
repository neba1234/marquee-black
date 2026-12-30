// Booking lifecycle: approval, charges, payment links, receipts, cancellations, reschedules, balance automation.
import { randomUUID } from 'node:crypto';
import { db, audit } from './db.js';
import { square, squareReady, squareError, sendEmail } from './services.js';
import { paymentPlan, policyRefund, rescheduleCheck, serviceStart, isChauffeur, BALANCE_LEAD, REMINDER_LEAD } from './policy.js';

const env = process.env;
export const now = () => Date.now() + Number(env.CLOCK_OFFSET_MS || 0); // offset is for tests only
export const usd = cents => new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'}).format((cents || 0) / 100);
const iso = () => new Date(now()).toISOString();
const eastern = when => new Date(when).toLocaleString('en-US', {timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short'}) + ' ET';
let onChange = () => {};
export const setChangeListener = fn => { onChange = fn; };

export function getRequest(id) {
  const row = db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
  return row && {...row, trip: JSON.parse(row.trip)};
}
const payments = id => db.prepare('SELECT * FROM payments WHERE request_id = ? ORDER BY created').all(id);

export function money(row) {
  const list = payments(row.id);
  const paid = list.filter(p => p.kind !== 'refund' && p.status === 'Paid').reduce((sum, p) => sum + p.amount, 0);
  const refunded = list.filter(p => p.kind === 'refund' && ['Refunded', 'Pending'].includes(p.status)).reduce((sum, p) => sum + p.amount, 0);
  const closed = ['Cancelled', 'No-show', 'Declined'].includes(row.status);
  const outstanding = row.total == null || closed ? 0 : Math.max(0, row.total - paid);
  return {total: row.total, deposit: row.deposit, dueNow: row.due_now, paid, refunded, net: paid - refunded, outstanding,
    balanceDue: outstanding ? row.balance_due : null, payments: list};
}

async function email(row, kind, subject, text, to = row.trip.email) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM emails WHERE request_id = ? AND kind = ?').get(row.id, kind).n;
  const status = await sendEmail(`${row.id}-${kind}-${n}`, to, subject, text + '\n\nMarquee Black');
  db.prepare('INSERT INTO emails (request_id, at, kind, recipient, status) VALUES (?, ?, ?, ?, ?)').run(row.id, iso(), kind, to, status);
  return status;
}

const policyText = trip => isChauffeur(trip.service)
  ? 'Cancellation: full refund with 48+ hours\u2019 notice; 25% of the fare is kept with 24-48 hours\u2019 notice; no refund under 24 hours or for no-shows. One complimentary reschedule with 48 hours\u2019 notice, subject to availability.'
  : 'Cancellation: full refund with 14+ days\u2019 notice; 50% of the deposit refunded with 7-13 days\u2019 notice; deposit kept under 7 days; no refund under 24 hours or for no-shows. One complimentary reschedule with 7 days\u2019 notice, subject to availability.';

// ---- Booking intake: save the client's card with Square (no charge) ----
export async function saveCard(id, trip, cardToken, verificationToken) {
  const customer = await square('/v2/customers', {
    idempotency_key: id + '-customer', given_name: trip.name.slice(0, 100), email_address: trip.email,
    phone_number: trip.phone, reference_id: id
  });
  if (!customer.ok) return {error: squareError(customer)};
  const card = await square('/v2/cards', {
    idempotency_key: id + '-card', source_id: cardToken, ...(verificationToken ? {verification_token: verificationToken} : {}),
    card: {customer_id: customer.data.customer.id, reference_id: id, cardholder_name: trip.name.slice(0, 100)}
  });
  if (!card.ok) return {error: squareError(card)};
  const c = card.data.card;
  return {customerId: customer.data.customer.id, cardId: c.id, label: `${c.card_brand || 'Card'} \u2022\u2022\u2022\u2022 ${c.last_4 || ''}`.trim()};
}

export async function intakeEmails(row) {
  if (env.EMAIL_TO) {
    const status = await email(row, 'staff-alert', 'New booking request ' + row.id,
      'A new booking request needs review: ' + row.id + (env.PUBLIC_ORIGIN ? '\n' + new URL('/staff', env.PUBLIC_ORIGIN).href : ''), env.EMAIL_TO);
    db.prepare('UPDATE requests SET notification = ? WHERE id = ?').run(status, row.id);
  } else {
    db.prepare('UPDATE requests SET notification = ? WHERE id = ?').run('Email setup required', row.id);
  }
  if (env.CLIENT_RECEIPTS === 'true') {
    const status = await email(row, 'request-receipt', 'We received your request ' + row.id,
      `Hello ${row.trip.name},\n\nThank you for your ${row.trip.service.toLowerCase()} request for ${eastern(serviceStart(row.trip))}.\n` +
      `Reference: ${row.id}\n\nThis is not yet a confirmation. We will review availability and your final price. ` +
      (row.card_id ? `Your ${row.card_label} is saved securely with Square and has not been charged. ` : '') +
      `Your booking is confirmed once the ${isChauffeur(row.trip.service) ? 'fare' : 'deposit'} is paid.\n\n${policyText(row.trip)}`);
    db.prepare('UPDATE requests SET receipt = ? WHERE id = ?').run(status, row.id);
  }
  onChange(row.id);
}

// ---- Collecting money: saved card first, payment link as fallback ----
async function createLink(row, kind, amount) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE request_id = ? AND method = ?').get(row.id, 'link').n;
  const result = await square('/v2/online-checkout/payment-links', {
    idempotency_key: `${row.id}-link-${kind}-${amount}-${n}`,
    quick_pay: {name: `${row.trip.service} ${kind} \u00b7 ${row.id}`, price_money: {amount, currency: 'USD'}, location_id: env.SQUARE_LOCATION_ID},
    payment_note: `${kind} \u00b7 ${row.id}`,
    pre_populated_data: {buyer_email: row.trip.email}
  });
  const link = result.data?.payment_link;
  if (!result.ok || typeof link?.url !== 'string' || !link.url.startsWith('https://')) return {error: squareError(result)};
  return link;
}

const record = (row, fields) => {
  const id = randomUUID();
  db.prepare(`INSERT INTO payments (id, request_id, kind, method, amount, status, square_id, order_id, url, actor, detail, created, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, row.id, fields.kind, fields.method, fields.amount, fields.status,
    fields.square_id || null, fields.order_id || null, fields.url || null, fields.actor || null, fields.detail || null, iso(), iso());
  return id;
};

/** Charge `amount` for `kind` ('fare' | 'deposit' | 'full' | 'balance'). Returns {paid} | {url} | {error, status}. */
export async function collect(row, kind, amount, actor, {forceLink = false} = {}) {
  if (!squareReady()) return {error: 'Configure Square in the server environment to take payments.', status: 503};
  if (row.card_id && !forceLink) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM payments WHERE request_id = ? AND method = ?').get(row.id, 'card').n;
    const result = await square('/v2/payments', {
      idempotency_key: `${row.id}-${kind}-${amount}-${n}`, source_id: row.card_id, customer_id: row.customer_id,
      amount_money: {amount, currency: 'USD'}, location_id: env.SQUARE_LOCATION_ID, reference_id: row.id,
      note: `${kind} \u00b7 ${row.id}`, autocomplete: true
    });
    const payment = result.data?.payment;
    const paid = result.ok && payment?.status === 'COMPLETED';
    record(row, {kind, method: 'card', amount, status: paid ? 'Paid' : 'Failed', square_id: payment?.id, order_id: payment?.order_id,
      actor, detail: paid ? row.card_label : squareError(result)});
    audit(actor, row.id, paid ? `Charged ${kind}` : `Card charge failed (${kind})`, `${usd(amount)} \u00b7 ${paid ? row.card_label : squareError(result)}`);
    if (paid) { await paymentSucceeded(row.id, kind, amount); return {paid: true}; }
  }
  const link = await createLink(row, kind, amount);
  if (link.error) {
    audit(actor, row.id, 'Payment link failed', link.error);
    onChange(row.id);
    return {error: 'Square could not create a payment link: ' + link.error, status: 502};
  }
  record(row, {kind, method: 'link', amount, status: 'Awaiting payment', order_id: link.order_id, url: link.url, actor});
  audit(actor, row.id, `Payment link sent (${kind})`, usd(amount));
  if (['New', 'Awaiting payment'].includes(row.status)) db.prepare(`UPDATE requests SET status = 'Awaiting payment' WHERE id = ?`).run(row.id);
  await email(row, 'payment-link', `Payment for your booking ${row.id}`,
    `Hello ${row.trip.name},\n\n${kind === 'balance' ? 'Your remaining balance' : 'Your ' + (kind === 'deposit' ? 'deposit' : 'payment')} of ${usd(amount)} ` +
    `for ${row.trip.service.toLowerCase()} on ${eastern(serviceStart(row.trip))} is ready.\n\nPay securely through Square: ${link.url}\n\nReference: ${row.id}` +
    (kind === 'balance' ? '' : '\n\nYour booking is confirmed as soon as payment is received.'));
  onChange(row.id);
  return {url: link.url};
}

/** Called after any successful payment (card charge or webhook). Confirms and emails. */
export async function paymentSucceeded(id, kind, amount) {
  const row = getRequest(id);
  const m = money(row);
  if (['New', 'Awaiting payment'].includes(row.status) && m.paid >= (row.due_now || 0)) {
    db.prepare(`UPDATE requests SET status = 'Confirmed' WHERE id = ?`).run(id);
    audit('system', id, 'Status changed', 'Confirmed (payment received)');
    await email(row, 'confirmation', `Booking confirmed \u00b7 ${id}`,
      `Hello ${row.trip.name},\n\nYour ${row.trip.service.toLowerCase()} on ${eastern(serviceStart(row.trip))} is confirmed.\n\n` +
      `Receipt: ${usd(amount)} received (${kind}).\nBooking total: ${usd(m.total)}\nPaid: ${usd(m.paid)}\n` +
      (m.outstanding ? `Remaining balance: ${usd(m.outstanding)}, due ${eastern(m.balanceDue)}. ` +
        (row.card_id ? `It will be charged to your ${row.card_label} on that date.` : 'We will email you a payment link.') : 'Paid in full.') +
      `\nReference: ${id}\n\n${policyText(row.trip)}`);
  } else {
    await email(row, 'receipt', `Payment receipt \u00b7 ${id}`,
      `Hello ${row.trip.name},\n\nWe received ${usd(amount)} (${kind}) for booking ${id}.\nPaid to date: ${usd(m.paid)} of ${usd(m.total)}.` +
      (m.outstanding ? `\nRemaining balance: ${usd(m.outstanding)}.` : '\nYour booking is paid in full.'));
  }
  onChange(id);
}

// ---- Staff actions ----
export async function approve(id, total, actor) {
  const row = getRequest(id);
  if (!row) return {error: 'Request not found.', status: 404};
  if (row.status !== 'New') return {error: 'Only new requests can be approved.', status: 409};
  if (serviceStart(row.trip) <= now()) return {error: 'This booking time has passed.', status: 409};
  const plan = paymentPlan(row.trip, total, now());
  db.prepare('UPDATE requests SET total = ?, deposit = ?, due_now = ?, balance_due = ? WHERE id = ?')
    .run(total, plan.deposit, plan.dueNow, plan.balanceDue, id);
  audit(actor, id, 'Approved', `Total ${usd(total)}; collecting ${usd(plan.dueNow)} (${plan.kind})` + (plan.balanceDue ? `; balance due ${eastern(plan.balanceDue)}` : ''));
  const result = await collect(getRequest(id), isChauffeur(row.trip.service) ? 'fare' : plan.kind, plan.dueNow, actor);
  if (result.error) { // keep the request reviewable if Square is unavailable
    db.prepare(`UPDATE requests SET total = NULL, deposit = NULL, due_now = NULL, balance_due = NULL WHERE id = ? AND status = 'New'`).run(id);
  }
  onChange(id);
  return result;
}

export async function collectBalance(id, actor, forceLink = false) {
  const row = getRequest(id);
  if (!row) return {error: 'Request not found.', status: 404};
  if (!['Confirmed', 'Awaiting payment'].includes(row.status)) return {error: 'Only active bookings can be charged.', status: 409};
  const m = money(row);
  const pendingLink = m.payments.find(p => p.method === 'link' && p.status === 'Awaiting payment');
  if (!m.outstanding) return {error: 'Nothing is owed on this booking.', status: 409};
  if (pendingLink && !forceLink && !row.card_id) return {url: pendingLink.url};
  const kind = row.status === 'Confirmed' ? 'balance' : (row.deposit && m.paid < row.due_now ? 'deposit' : 'full');
  const amount = row.status === 'Confirmed' ? m.outstanding : (row.due_now || m.outstanding) - m.paid;
  return collect(row, kind, amount, actor, {forceLink});
}

async function refundPayments(row, amount, actor, reason) {
  let remaining = amount;
  const errors = [];
  const list = money(row).payments;
  const paidRows = list.filter(p => p.kind !== 'refund' && p.status === 'Paid' && p.square_id).reverse();
  for (const payment of paidRows) {
    if (!remaining) break;
    const already = list.filter(p => p.kind === 'refund' && p.detail === payment.square_id && p.status !== 'Failed').reduce((s, p) => s + p.amount, 0);
    const part = Math.min(remaining, payment.amount - already);
    if (part <= 0) continue;
    const result = await square('/v2/refunds', {
      idempotency_key: `${row.id}-refund-${payment.square_id}-${part}`.slice(0, 45), payment_id: payment.square_id,
      amount_money: {amount: part, currency: 'USD'}, reason: reason.slice(0, 192)
    });
    const status = !result.ok ? 'Failed' : result.data.refund?.status === 'COMPLETED' ? 'Refunded' : 'Pending';
    record(row, {kind: 'refund', method: payment.method, amount: part, status, square_id: result.data.refund?.id, actor, detail: payment.square_id});
    if (result.ok) remaining -= part; else errors.push(squareError(result));
  }
  return {refunded: amount - remaining, errors};
}

/** Cancel (or mark no-show). `refund` defaults to the policy amount; staff may override up to the net paid. */
export async function cancel(id, actor, {refund, noShow = false, decline = false} = {}) {
  const row = getRequest(id);
  if (!row) return {error: 'Request not found.', status: 404};
  if (['Cancelled', 'No-show', 'Declined', 'Completed'].includes(row.status)) return {error: 'This booking is already closed.', status: 409};
  const m = money(row);
  const policy = decline ? {refund: m.net, rule: 'Declined: full refund'} : policyRefund(row.trip, row.total || 0, m.net, now(), noShow);
  const amount = refund == null ? policy.refund : refund;
  if (!Number.isInteger(amount) || amount < 0 || amount > m.net) return {error: `Refund must be between $0 and ${usd(m.net)}.`, status: 400};
  if (amount && !squareReady()) return {error: 'Configure Square to issue refunds.', status: 503};
  const result = amount ? await refundPayments(row, amount, actor, decline ? 'Booking declined' : noShow ? 'No-show' : 'Cancellation') : {refunded: 0, errors: []};
  const status = decline ? 'Declined' : noShow ? 'No-show' : 'Cancelled';
  db.prepare('UPDATE requests SET status = ? WHERE id = ?').run(status, id);
  for (const p of m.payments.filter(p => p.method === 'link' && p.status === 'Awaiting payment')) {
    db.prepare(`UPDATE payments SET status = 'Void', updated = ? WHERE id = ?`).run(iso(), p.id);
  }
  audit(actor, id, status, `${policy.rule}; refund ${usd(result.refunded)}${amount !== policy.refund ? ` (policy ${usd(policy.refund)}, staff override)` : ''}` +
    (result.errors.length ? '; refund errors: ' + result.errors.join(', ') : ''));
  if (row.card_id) {
    await square(`/v2/cards/${encodeURIComponent(row.card_id)}/disable`, null);
    db.prepare('UPDATE requests SET card_id = NULL WHERE id = ?').run(id);
  }
  await email(row, status.toLowerCase(), `${decline ? 'Update on your request' : 'Booking cancelled'} \u00b7 ${id}`,
    decline
      ? `Hello ${row.trip.name},\n\nUnfortunately we are unable to accommodate your request ${id} for ${eastern(serviceStart(row.trip))}.` +
        (result.refunded ? ` We have refunded ${usd(result.refunded)}.` : ' Your card has not been charged.')
      : `Hello ${row.trip.name},\n\nYour booking ${id} for ${eastern(serviceStart(row.trip))} has been ${noShow ? 'closed as a no-show' : 'cancelled'}.\n` +
        `Refund: ${usd(result.refunded)}${result.refunded ? ' to your original payment method (allow 5-10 business days)' : ''}.\n\n${policyText(row.trip)}`);
  onChange(id);
  return result.errors.length ? {error: 'Cancelled, but some refunds failed: ' + result.errors.join(', '), status: 502} : {status, refunded: result.refunded};
}

export async function reschedule(id, date, time, actor, override = false) {
  const row = getRequest(id);
  if (!row) return {error: 'Request not found.', status: 404};
  if (['Cancelled', 'No-show', 'Declined', 'Completed'].includes(row.status)) return {error: 'This booking is closed.', status: 409};
  const problem = rescheduleCheck(row.trip, row.reschedules, now());
  if (problem && !override) return {error: problem, status: 409};
  const trip = {...row.trip, date, time};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !(serviceStart(trip) > now())) {
    return {error: 'Choose a future date and time (Eastern).', status: 400};
  }
  let balanceDue = row.balance_due;
  if (row.total != null && !isChauffeur(trip.service) && money(row).outstanding) {
    balanceDue = new Date(Math.max(now(), serviceStart(trip) - BALANCE_LEAD)).toISOString();
  }
  db.prepare(`UPDATE requests SET trip = ?, reschedules = reschedules + 1, balance_due = ?, reminder_sent = NULL, balance_attempted = NULL WHERE id = ?`)
    .run(JSON.stringify(trip), balanceDue, id);
  audit(actor, id, 'Rescheduled' + (problem ? ' (override)' : ''), `${row.trip.date} ${row.trip.time} \u2192 ${date} ${time}`);
  await email(getRequest(id), 'rescheduled', `Booking rescheduled \u00b7 ${id}`,
    `Hello ${row.trip.name},\n\nYour booking ${id} has moved to ${eastern(serviceStart(trip))}.` +
    (balanceDue && money(getRequest(id)).outstanding ? ` Your remaining balance is now due ${eastern(balanceDue)}.` : '') +
    '\nThis was your complimentary reschedule; further changes may not be available.');
  onChange(id);
  return {ok: true};
}

// ---- Square webhook ----
const squareStatuses = {PENDING: 'Pending', APPROVED: 'Pending', COMPLETED: 'Paid', CANCELED: 'Canceled', FAILED: 'Failed'};
export async function squareEvent(event) {
  if (!event?.event_id || !String(event.type).startsWith('payment.')) return 'ignored';
  if (!db.prepare('INSERT OR IGNORE INTO webhook_events (event_id, received) VALUES (?, ?)').run(event.event_id, iso()).changes) return 'duplicate';
  const payment = event.data?.object?.payment;
  if (!payment?.id) return 'ignored';
  const row = db.prepare('SELECT * FROM payments WHERE square_id = ? AND kind != ?').get(payment.id, 'refund') ||
    (payment.order_id && db.prepare(`SELECT * FROM payments WHERE order_id = ? AND kind != 'refund' ORDER BY created DESC`).get(payment.order_id));
  if (!row) {
    audit('square', null, 'Unmatched Square payment', `${payment.id} order ${payment.order_id || '-'} ${payment.status}`);
    return 'unmatched';
  }
  const updated = payment.updated_at || event.created_at || iso();
  if (row.square_id === payment.id && row.updated > updated && row.status === 'Paid') return 'stale';
  const status = squareStatuses[payment.status] || payment.status;
  if (status === row.status || row.status === 'Void' && status !== 'Paid') return 'recorded';
  const amount = payment.amount_money?.amount ?? row.amount;
  db.prepare('UPDATE payments SET status = ?, square_id = ?, amount = ?, updated = ? WHERE id = ?').run(status, payment.id, amount, updated, row.id);
  audit('square', row.request_id, `Payment ${status.toLowerCase()} (${row.kind})`, `${usd(amount)} \u00b7 ${payment.id}`);
  if (status === 'Paid' && row.status !== 'Paid') await paymentSucceeded(row.request_id, row.kind, amount);
  else if (status === 'Failed' && row.method === 'link') { /* client can retry on the same link */ }
  onChange(row.request_id);
  return 'recorded';
}

// ---- Scheduler: balance reminders and automatic balance collection ----
export async function runScheduler() {
  const due = db.prepare(`SELECT id FROM requests WHERE status = 'Confirmed' AND balance_due IS NOT NULL`).all();
  for (const {id} of due) {
    const row = getRequest(id);
    const m = money(row);
    if (!m.outstanding) continue;
    const dueAt = Date.parse(row.balance_due);
    if (!row.reminder_sent && now() >= dueAt - REMINDER_LEAD && now() < dueAt) {
      db.prepare('UPDATE requests SET reminder_sent = ? WHERE id = ?').run(iso(), id);
      await email(row, 'balance-reminder', `Balance reminder \u00b7 ${id}`,
        `Hello ${row.trip.name},\n\nYour remaining balance of ${usd(m.outstanding)} for ${eastern(serviceStart(row.trip))} is due ${eastern(dueAt)}.\n` +
        (row.card_id ? `It will be charged automatically to your ${row.card_label}. Reply if you need to use a different card.`
          : 'We will email you a secure Square payment link on that date.'));
      audit('system', id, 'Balance reminder sent', usd(m.outstanding));
      onChange(id);
    }
    if (!row.balance_attempted && now() >= dueAt) {
      db.prepare('UPDATE requests SET balance_attempted = ? WHERE id = ?').run(iso(), id);
      const result = await collectBalance(id, 'system');
      if (result.error) audit('system', id, 'Automatic balance collection failed', result.error);
      if (result.url && env.EMAIL_TO) await email(row, 'staff-balance-alert', `Balance not charged automatically \u00b7 ${id}`,
        `The saved card could not be charged for ${id}, or none was on file. A payment link was sent to the client.`, env.EMAIL_TO);
      onChange(id);
    }
  }
}

export function dashboardRow(row) {
  const m = money(row);
  const closed = ['Cancelled', 'No-show', 'Declined', 'Completed'].includes(row.status);
  return {
    ...row, money: m,
    policy: closed || row.total == null ? null : policyRefund(row.trip, row.total, m.net, now()),
    reschedule: closed ? 'Closed' : rescheduleCheck(row.trip, row.reschedules, now()),
    emails: db.prepare('SELECT at, kind, recipient, status FROM emails WHERE request_id = ? ORDER BY id DESC LIMIT 20').all(row.id),
    history: db.prepare('SELECT at, actor, action, detail FROM audit WHERE request_id = ? ORDER BY id DESC LIMIT 30').all(row.id),
    card_id: undefined, customer_id: undefined, card_saved: Boolean(row.card_id)
  };
}
