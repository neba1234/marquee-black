// Launch walkthrough: real server process, throwaway database, mock Square + email APIs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { paymentPlan, policyRefund, rescheduleCheck, serviceStart } from '../policy.js';

const port = 3999, mockPort = 3998;
const origin = `http://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), 'marquee-test-'));
const DAY = 864e5;
const env = {
  ...process.env, PORT: String(port), HOST: '127.0.0.1', PUBLIC_ORIGIN: origin, DB_PATH: join(dir, 'test.sqlite'),
  CONCIERGE_PASSWORD: 'shared-test-password', SQUARE_WEBHOOK_SIGNATURE_KEY: 'test-signature-key',
  SQUARE_ENVIRONMENT: 'sandbox', SQUARE_ACCESS_TOKEN: 'test-token', SQUARE_LOCATION_ID: 'LOC1', SQUARE_APPLICATION_ID: 'sandbox-app',
  SQUARE_API_BASE: `http://127.0.0.1:${mockPort}`, EMAIL_API_BASE: `http://127.0.0.1:${mockPort}`,
  GOOGLE_MAPS_API_KEY: 'test-maps-key', GOOGLE_MAPS_API_BASE: `http://127.0.0.1:${mockPort}`,
  EMAIL_API_KEY: 'test-email', EMAIL_FROM: 'bookings@example.com', EMAIL_TO: 'concierge@example.com', CLIENT_RECEIPTS: 'true',
  SCHEDULER_INTERVAL_MS: '200', CLOCK_OFFSET_MS: '0', RATE_LIMIT: '1000'
};

// ---- Mock Square + Resend ----
const emails = [], calls = [];
let n = 0;
const idem = new Map();
const mock = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  calls.push({path: req.url, body});
  const send = (status, value) => { res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(value)); };
  if (body.idempotency_key && idem.has(body.idempotency_key)) return send(...idem.get(body.idempotency_key));
  const reply = (status, value) => { if (body.idempotency_key) idem.set(body.idempotency_key, [status, value]); send(status, value); };
  n++;
  if (req.url.startsWith('/maps/api/distancematrix/json')) {
    return send(200, {
      status: 'OK',
      origin_addresses: ['Reagan National Airport (DCA), Arlington, VA'],
      destination_addresses: ['Chevy Chase, MD'],
      rows: [{elements: [{status: 'OK', distance: {value: 36371}, duration: {value: 2400}, duration_in_traffic: {value: 3600}}]}]
    });
  }
  if (req.url === '/emails') { emails.push(body); return send(200, {id: 'em' + n}); }
  if (req.url === '/v2/customers') return reply(200, {customer: {id: 'cust' + n}});
  if (req.url === '/v2/cards') {
    if (body.source_id === 'cnon:bad') return reply(400, {errors: [{code: 'INVALID_CARD', detail: 'Invalid card.'}]});
    return reply(200, {card: {id: (body.source_id === 'cnon:declines-later' ? 'ccof_decline' : 'ccof') + n, card_brand: 'VISA', last_4: '1111'}});
  }
  if (req.url === '/v2/payments') {
    if (body.source_id.startsWith('ccof_decline')) return reply(402, {errors: [{code: 'CARD_DECLINED', detail: 'Card declined.'}], payment: {id: 'pay' + n, status: 'FAILED'}});
    return reply(200, {payment: {id: 'pay' + n, status: 'COMPLETED', order_id: 'ord' + n, amount_money: body.amount_money}});
  }
  if (req.url === '/v2/online-checkout/payment-links') return reply(200, {payment_link: {id: 'link' + n, url: 'https://sandbox.square.link/u/' + n, order_id: 'lord' + n}});
  if (req.url === '/v2/refunds') return reply(200, {refund: {id: 'ref' + n, status: 'PENDING'}});
  if (/^\/v2\/cards\/.+\/disable$/.test(req.url)) return reply(200, {card: {enabled: false}});
  send(404, {errors: [{code: 'NOT_FOUND'}]});
});

let server;
const start = (extra = {}) => new Promise((resolve, reject) => {
  server = spawn(process.execPath, ['server.js'], {env: {...env, ...extra}, stdio: ['ignore', 'pipe', 'inherit']});
  server.stdout.on('data', chunk => String(chunk).includes('Listening') && resolve());
  server.on('exit', code => code && reject(new Error('server exited ' + code)));
});
const stop = () => new Promise(resolve => { server.once('exit', resolve); server.kill(); });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const basic = (user, pass) => ({Authorization: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64')});
let staffAuth = basic('concierge', env.CONCIERGE_PASSWORD);

const eastern = ms => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'}).formatToParts(ms).map(x => [x.type, x.value]));
  return {date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`};
};
const at = days => eastern(Date.now() + days * DAY);
const contact = {name: 'Test Client', email: 'client@example.com', phone: '202-555-0100'};
const ride = days => ({...contact, ...at(days), service: 'Point-to-point', pickup: '1 Main St', dropoff: '2 K St', vehicle: 'Any luxury SUV', passengers: '2'});
const photo = days => ({...contact, ...at(days), service: 'Photography', pickup: 'Georgetown Waterfront', session: 'Portraits'});
const combined = days => ({...contact, ...at(days), service: 'Chauffeur and photography', pickup: 'The Willard', hours: '4', vehicle: 'Cadillac Escalade', passengers: '4', occasion: 'Wedding'});

const book = (trip, extra = {}, token = randomUUID()) => fetch(origin + '/api/requests', {
  method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin},
  body: JSON.stringify({cardToken: 'cnon:ok', consent: true, ...trip, ...extra, token})
});
const bookId = async (trip, extra) => { const res = await book(trip, extra); assert.equal(res.status, 201, await res.clone().text()); return (await res.json()).id; };
const staff = (id, action, body = {}) => fetch(`${origin}/api/staff/requests/${id}/${action}`, {
  method: 'POST', headers: {...staffAuth, 'Content-Type': 'application/json', Origin: origin}, body: JSON.stringify(body)
});
const rows = async () => (await (await fetch(origin + '/api/staff/requests', {headers: staffAuth})).json()).requests;
const get = async id => (await rows()).find(r => r.id === id);
const mailTo = (to, subject) => emails.filter(e => e.to[0] === to && e.subject.includes(subject));
const webhook = (event, key = env.SQUARE_WEBHOOK_SIGNATURE_KEY) => {
  const body = JSON.stringify(event);
  const signature = createHmac('sha256', key).update(origin + '/api/square/webhook' + body).digest('base64');
  return fetch(origin + '/api/square/webhook', {method: 'POST', headers: {'Content-Type': 'application/json', 'x-square-hmacsha256-signature': signature}, body});
};
const paymentEvent = (orderId, status, amount) => ({
  event_id: randomUUID(), type: 'payment.updated', created_at: new Date().toISOString(),
  data: {object: {payment: {id: 'sqpay_' + orderId, order_id: orderId, status, amount_money: {amount, currency: 'USD'}, updated_at: new Date().toISOString()}}}
});
const ids = {};

before(async () => { await new Promise(resolve => mock.listen(mockPort, '127.0.0.1', resolve)); await start(); });
after(async () => { await stop(); mock.close(); rmSync(dir, {recursive: true, force: true}); });

// ---- Policy rules ----
test('policy: deposits, balance deadline and full payment inside the deadline', () => {
  const now = Date.now();
  assert.deepEqual(paymentPlan(ride(30), 13000, now), {kind: 'full', dueNow: 13000, deposit: 0, balanceDue: null});
  const far = paymentPlan(photo(30), 100000, now);
  assert.equal(far.kind, 'deposit');
  assert.equal(far.dueNow, 30000);
  assert.equal(Date.parse(far.balanceDue), serviceStart(photo(30)) - 7 * DAY);
  assert.equal(paymentPlan(combined(5), 200000, now).kind, 'full');
});

test('policy: cancellation refunds match the published table', () => {
  const now = Date.now();
  const r = (trip, net) => policyRefund(trip, 100000, net, now).refund;
  assert.equal(r(ride(10), 100000), 100000);
  assert.equal(r(ride(3), 100000), 100000);          // 48h-6d full
  assert.equal(r(ride(1.5), 100000), 75000);         // 24-48h keep 25%
  assert.equal(r(ride(0.5), 100000), 0);             // <24h
  assert.equal(r(photo(20), 30000), 30000);          // 14+ days
  assert.equal(r(photo(10), 30000), 15000);          // 7-13 days: half the deposit back
  assert.equal(r(photo(3), 100000), 70000);          // deposit kept, balance refunded
  assert.equal(r(photo(1.5), 100000), 70000);
  assert.equal(r(photo(0.5), 100000), 0);
  assert.equal(policyRefund(ride(10), 100000, 100000, now, true).refund, 0); // no-show
  assert.equal(rescheduleCheck(ride(3), 0, now), null);
  assert.match(rescheduleCheck(ride(1), 0, now), /48 hours/);
  assert.match(rescheduleCheck(photo(30), 1, now), /already been used/);
});

// ---- End-to-end ----
test('booking requires a card and consent when Square is configured', async () => {
  assert.equal((await book(ride(10), {consent: false})).status, 400);
  assert.equal((await book(ride(10), {cardToken: ''})).status, 400);
  assert.equal((await book(ride(10), {cardToken: 'cnon:bad'})).status, 402);
  const config = await (await fetch(origin + '/api/config')).json();
  assert.equal(config.square.applicationId, 'sandbox-app');
});

test('ride-only: card saved, approved, charged in full, confirmed and emailed', async () => {
  ids.ride = await bookId(ride(10));
  await wait(150);
  let row = await get(ids.ride);
  assert.equal(row.status, 'New');
  assert.equal(row.card_label, 'VISA \u2022\u2022\u2022\u2022 1111');
  assert.equal(row.card_id, undefined, 'card id never sent to the browser');
  assert.ok(mailTo('client@example.com', 'We received your request').length);
  assert.ok(mailTo('concierge@example.com', 'New booking request').length);
  const res = await staff(ids.ride, 'approve', {total: 13000});
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).paid, true);
  row = await get(ids.ride);
  assert.equal(row.status, 'Confirmed');
  assert.equal(row.money.paid, 13000);
  assert.equal(row.money.outstanding, 0);
  assert.ok(mailTo('client@example.com', 'Booking confirmed').some(e => e.text.includes('Paid in full')));
});

test('photography-only: 30% deposit now, balance scheduled 7 days before', async () => {
  ids.photo = await bookId(photo(30));
  await staff(ids.photo, 'approve', {total: 100000});
  const row = await get(ids.photo);
  assert.equal(row.status, 'Confirmed');
  assert.equal(row.money.paid, 30000);
  assert.equal(row.money.outstanding, 70000);
  assert.equal(Date.parse(row.money.balanceDue), serviceStart(row.trip) - 7 * DAY);
});

test('combined package inside 7 days is charged in full', async () => {
  ids.combined = await bookId(combined(5));
  await staff(ids.combined, 'approve', {total: 200000});
  const row = await get(ids.combined);
  assert.equal(row.money.paid, 200000);
  assert.equal(row.status, 'Confirmed');
});

test('failed card payment falls back to a payment link; webhook payment confirms', async () => {
  ids.failed = await bookId(combined(30), {cardToken: 'cnon:declines-later'});
  const res = await staff(ids.failed, 'approve', {total: 150000});
  assert.equal(res.status, 200);
  assert.match((await res.json()).url, /^https:\/\/sandbox\.square\.link/);
  let row = await get(ids.failed);
  assert.equal(row.status, 'Awaiting payment');
  assert.deepEqual(row.money.payments.map(p => [p.method, p.status]), [['card', 'Failed'], ['link', 'Awaiting payment']]);
  assert.ok(mailTo('client@example.com', 'Payment for your booking').length);
  const link = row.money.payments[1];
  assert.equal((await webhook(paymentEvent(link.order_id, 'FAILED', 45000), 'wrong-key')).status, 401);
  await webhook(paymentEvent(link.order_id, 'FAILED', 45000));
  assert.equal((await get(ids.failed)).status, 'Awaiting payment');
  const ok = paymentEvent(link.order_id, 'COMPLETED', 45000);
  assert.deepEqual(await (await webhook(ok)).json(), {result: 'recorded'});
  assert.deepEqual(await (await webhook(ok)).json(), {result: 'duplicate'});
  row = await get(ids.failed);
  assert.equal(row.status, 'Confirmed');
  assert.equal(row.money.paid, 45000);
  assert.ok(row.history.some(h => h.actor === 'square'));
});

test('duplicate submission creates only one record', async () => {
  const token = randomUUID();
  const first = await (await book(ride(12), {}, token)).json();
  const second = await book(ride(12), {}, token);
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), {id: first.id, duplicate: true});
  assert.equal((await rows()).filter(r => r.id === first.id).length, 1);
  ids.decline = first.id;
});

test('unauthorized dashboard visits are refused', async () => {
  assert.equal((await fetch(origin + '/staff')).status, 401);
  assert.equal((await fetch(origin + '/api/staff/requests')).status, 401);
  assert.equal((await fetch(origin + '/api/staff/requests', {headers: basic('concierge', 'wrong')})).status, 401);
  assert.equal((await fetch(origin + '/api/staff/events')).status, 401);
  const res = await fetch(`${origin}/api/staff/requests/${ids.ride}/cancel`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
  assert.equal(res.status, 401);
});

test('decline: no charge, card removed, client told', async () => {
  const res = await staff(ids.decline, 'decline');
  assert.equal(res.status, 200);
  const row = await get(ids.decline);
  assert.equal(row.status, 'Declined');
  assert.equal(row.card_saved, false);
  assert.ok(calls.some(c => c.path.endsWith('/disable')));
});

test('reschedule once, then the free change is used up', async () => {
  const next = at(14);
  assert.equal((await staff(ids.photo, 'reschedule', next)).status, 200);
  const row = await get(ids.photo);
  assert.equal(row.trip.date, next.date);
  assert.equal(Date.parse(row.money.balanceDue), serviceStart(row.trip) - 7 * DAY);
  assert.equal((await staff(ids.photo, 'reschedule', at(15))).status, 409);
  assert.ok(mailTo('client@example.com', 'rescheduled').length);
});

test('ride cancelled with 48h+ notice is fully refunded through Square', async () => {
  const res = await staff(ids.ride, 'cancel', {});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).refunded, 13000);
  const row = await get(ids.ride);
  assert.equal(row.status, 'Cancelled');
  assert.equal(row.money.refunded, 13000);
  assert.ok(calls.some(c => c.path === '/v2/refunds' && c.body.amount_money.amount === 13000));
  assert.ok(mailTo('client@example.com', 'Booking cancelled').length);
  assert.equal((await staff(ids.ride, 'cancel', {})).status, 409);
});

test('refund cannot exceed what was paid', async () => {
  assert.equal((await staff(ids.combined, 'cancel', {refund: 99999999})).status, 400);
});

test('dashboard receives live updates', async () => {
  const controller = new AbortController();
  const res = await fetch(origin + '/api/staff/events', {headers: staffAuth, signal: controller.signal});
  const reader = res.body.getReader();
  await book(ride(20));
  let text = '';
  while (!text.includes('event: change')) text += new TextDecoder().decode((await reader.read()).value);
  controller.abort();
});

test('individual staff accounts replace the shared login and can be disabled', async () => {
  const cli = (...args) => spawnSync(process.execPath, ['scripts/staff.js', ...args], {env, encoding: 'utf8'});
  assert.equal(cli('add', 'alice', 'alice-long-password').status, 0);
  assert.equal(cli('add', 'bob', 'bob-long-password-1').status, 0);
  assert.equal(cli('disable', 'bob').status, 0);
  assert.equal((await fetch(origin + '/api/staff/requests', {headers: basic('alice', 'alice-long-password')})).status, 200);
  assert.equal((await fetch(origin + '/api/staff/requests', {headers: basic('bob', 'bob-long-password-1')})).status, 401);
  staffAuth = basic('alice', 'alice-long-password');
  await staff(ids.combined, 'complete');
  assert.equal((await get(ids.combined)).history[0].actor, 'alice');
});

test('scheduler: reminder before the deadline, automatic balance charge on it (survives restarts)', async () => {
  const row = await get(ids.photo);
  const dueIn = Date.parse(row.money.balanceDue) - Date.now();
  await stop();
  await start({CLOCK_OFFSET_MS: String(dueIn - 2 * DAY)}); // 2 days before balance is due
  await wait(600);
  let after = await get(ids.photo);
  assert.ok(after.reminder_sent, 'reminder sent');
  assert.equal(after.money.outstanding, 70000);
  assert.ok(mailTo('client@example.com', 'Balance reminder').some(e => e.text.includes('charged automatically')));
  await stop();
  await start({CLOCK_OFFSET_MS: String(dueIn + 60000)}); // just past the deadline
  await wait(600);
  after = await get(ids.photo);
  assert.equal(after.money.outstanding, 0);
  assert.equal(after.money.paid, 100000);
  assert.ok(after.money.payments.some(p => p.kind === 'balance' && p.status === 'Paid' && p.actor === 'system'));
  assert.ok(mailTo('client@example.com', 'Payment receipt').length);
  assert.equal(mailTo('client@example.com', 'Balance reminder').length, 1, 'reminder not repeated');
});

test('Google Maps Distance Matrix calculates real miles, traffic minutes, and server-side fare', async () => {
  const trip = {...at(10), service: 'Airport transfer', airport: 'DCA', direction: 'Arrival', pickup: 'Chevy Chase, MD'};
  const res = await fetch(origin + '/api/route', {
    method: 'POST', headers: {'Content-Type': 'application/json', Origin: origin}, body: JSON.stringify(trip)
  });
  assert.equal(res.status, 200);
  const route = await res.json();
  assert.equal(route.miles, 22.6);
  assert.equal(route.minutes, 60);
  assert.equal(route.source, 'google');
  assert.equal(route.trafficAware, true);
  // Server-side booking quote should use 22.6 mi / 60 min from Google Maps
  const booked = await book({...contact, ...trip, vehicle: 'Chevrolet Suburban', passengers: '2'});
  assert.equal(booked.status, 201);
  const data = await booked.json();
  assert.equal(data.quote.route.miles, 22.6);
  assert.equal(data.quote.route.minutes, 60);
  assert.ok(data.quote.total >= 15345, 'expected >= $153.45 (or higher with rush hour surcharge)');
});

test('bookings and payments survive a server restart', async () => {
  const before = await rows();
  await stop();
  await start();
  const list = await rows();
  assert.equal(list.length, before.length);
  assert.equal(list.find(r => r.id === ids.failed).money.paid, 45000);
});
