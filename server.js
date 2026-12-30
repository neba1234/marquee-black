import { createServer } from 'node:http';
import { timingSafeEqual, createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { db, verifyPassword, audit } from './db.js';
import { squareReady } from './services.js';
import { serviceStart } from './policy.js';
import { getPricing, savePricing, VEHICLES, quoteForBooking } from './pricing.js';
import { lookupRoute, mapsConfigured, routeProvider } from './maps.js';
import * as bookings from './bookings.js';

const env = process.env;
const assets = {
  '/': ['index.html', 'text/html'],
  '/staff': ['staff.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/booking.js': ['booking.js', 'text/javascript'],
  '/staff.js': ['staff.js', 'text/javascript'],
  '/fleet-ai.jpg': ['fleet-ai.jpg', 'image/jpeg'],
  '/fleet-motion.mp4': ['fleet-motion.mp4', 'video/mp4'],
  '/watch-suv.html': ['watch-suv.html', 'text/html'],
  '/event-reel.mp4': ['event-reel.mp4', 'video/mp4'],
  '/wedding-ai.jpg': ['wedding-ai.jpg', 'image/jpeg'],
  '/birthday-ai.jpg': ['birthday-ai.jpg', 'image/jpeg'],
  '/anniversary-ai.jpg': ['anniversary-ai.jpg', 'image/jpeg']
};
const hash = value => createHash('sha256').update(value).digest();
const cardRequired = () => squareReady() && Boolean(env.SQUARE_APPLICATION_ID);

// ---- Live dashboard updates (Server-Sent Events) ----
const listeners = new Set();
function broadcast(id) {
  const message = `event: change\ndata: ${JSON.stringify({id: id || null})}\n\n`;
  for (const res of listeners) res.write(message);
}
bookings.setChangeListener(broadcast);
setInterval(() => { for (const res of listeners) res.write(': ping\n\n'); }, 25000).unref();

// ---- Staff sign-in: individual accounts, with the shared password as a fallback until accounts exist ----
const authCache = new Map();
const hasStaffAccounts = () => Boolean(db.prepare('SELECT 1 FROM staff LIMIT 1').get());
function staffUser(req) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Basic ')) return null;
  const key = hash(header).toString('hex');
  const cached = authCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.user;
  const value = Buffer.from(header.slice(6), 'base64').toString();
  const split = value.indexOf(':');
  const [username, password] = [value.slice(0, split), value.slice(split + 1)];
  let user = null;
  if (split > 0 && hasStaffAccounts()) {
    const row = db.prepare('SELECT * FROM staff WHERE username = ? AND active = 1').get(username);
    if (row && verifyPassword(password, row.password)) user = row.username;
  } else if (split > 0 && env.CONCIERGE_PASSWORD &&
      timingSafeEqual(hash(value), hash('concierge:' + env.CONCIERGE_PASSWORD))) {
    user = 'concierge';
  }
  if (user) authCache.set(key, {user, expires: Date.now() + 60000});
  return user;
}

async function readRaw(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 64000) throw new Error('Request is too large.');
  }
  return body;
}
const readBody = async req => JSON.parse(await readRaw(req));

function validate(body) {
  const trip = {};
  for (const key of ['service', 'airport', 'direction', 'flight', 'pickup', 'dropoff', 'date',
    'time', 'hours', 'vehicle', 'passengers', 'name', 'email', 'phone', 'notes', 'session', 'occasion', 'photoHours', 'extraStops']) {
    trip[key] = typeof body[key] === 'string' ? body[key].trim() : (typeof body[key] === 'number' ? String(body[key]) : '');
    if (trip[key].length > (key === 'notes' ? 1000 : 250)) throw new Error('One or more fields are too long.');
  }
  trip.childSeat = body.childSeat === true;
  trip.meetAndGreet = body.meetAndGreet === true;
  const photography = trip.service === 'Photography';
  const charter = ['Hourly chauffeur', 'Chauffeur and photography'].includes(trip.service);
  if (!['Airport transfer', 'Point-to-point', 'Hourly chauffeur', 'Photography', 'Chauffeur and photography'].includes(trip.service)) throw new Error('Choose a service.');
  const occasions = ['Wedding', 'Birthday', 'Anniversary', 'Prom or formal', 'Night out', 'Other event'];
  if (photography && ![...occasions, 'Portraits', 'Events', 'Brand photography', 'Other'].includes(trip.session)) throw new Error('Choose a photography session type.');
  if (!photography && trip.occasion && !occasions.includes(trip.occasion)) throw new Error('Choose a listed occasion.');
  if (!photography && !['Any luxury SUV', 'Cadillac Escalade', 'Chevrolet Suburban'].includes(trip.vehicle)) throw new Error('Choose a vehicle preference.');
  if ((!photography && !/^[1-6]$/.test(trip.passengers)) || !trip.pickup || !trip.name || !trip.phone ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trip.email)) throw new Error('Enter the location and contact details, plus the passenger count for rides.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trip.date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(trip.time) ||
      !Number.isFinite(Date.parse(trip.date)) || new Date(trip.date).toISOString().slice(0,10) !== trip.date ||
      !(serviceStart(trip) > bookings.now())) throw new Error('Choose a future date and time (Eastern Time).');
  if (trip.service === 'Airport transfer' && (!['DCA', 'IAD', 'BWI'].includes(trip.airport) ||
      !['Arrival', 'Departure'].includes(trip.direction))) throw new Error('Choose an airport and direction.');
  if (trip.service === 'Point-to-point' && !trip.dropoff) throw new Error('Enter a drop-off address.');
  if (charter && (!/^\d+$/.test(trip.hours) || Number(trip.hours) < 3 || Number(trip.hours) > 24))
    throw new Error('Choose between 3 and 24 hours.');
  return trip;
}

// Square signs: base64(HMAC-SHA256(signature key, notification URL + raw body)).
function validSquareSignature(raw, signature) {
  const url = env.SQUARE_WEBHOOK_URL || (env.PUBLIC_ORIGIN ? env.PUBLIC_ORIGIN + '/api/square/webhook' : '');
  if (!env.SQUARE_WEBHOOK_SIGNATURE_KEY || !url || typeof signature !== 'string') return false;
  const expected = createHmac('sha256', env.SQUARE_WEBHOOK_SIGNATURE_KEY).update(url + raw).digest();
  const given = Buffer.from(signature, 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const recent = new Map();
function rateLimited(req) {
  const ip = (env.TRUST_PROXY === 'true' && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress;
  const time = Date.now();
  const hits = (recent.get(ip) || []).filter(at => time - at < 600000);
  hits.push(time);
  recent.set(ip, hits);
  return hits.length > Number(env.RATE_LIMIT || 20);
}
setInterval(() => recent.clear(), 3600000).unref();

const cents = value => Number.isInteger(value) && value >= 100 && value <= 10000000;
const staffRoutes = {
  approve: async (id, body, user) => cents(body.total) ? bookings.approve(id, body.total, user) : {error: 'Enter a total between $1 and $100,000.', status: 400},
  collect: (id, body, user) => bookings.collectBalance(id, user, body.method === 'link'),
  cancel: (id, body, user) => bookings.cancel(id, user, {refund: body.refund, noShow: body.noShow === true}),
  decline: (id, body, user) => bookings.cancel(id, user, {decline: true}),
  reschedule: (id, body, user) => bookings.reschedule(id, String(body.date || ''), String(body.time || ''), user, body.override === true),
  complete: async (id, body, user) => {
    const row = bookings.getRequest(id);
    if (!row) return {error: 'Request not found.', status: 404};
    if (row.status !== 'Confirmed') return {error: 'Only confirmed bookings can be completed.', status: 409};
    db.prepare(`UPDATE requests SET status = 'Completed' WHERE id = ?`).run(id);
    audit(user, id, 'Status changed', 'Confirmed \u2192 Completed');
    broadcast(id);
    return {ok: true};
  }
};

const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (env.PUBLIC_ORIGIN?.startsWith('https:')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const json = (status, value) => {
    res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
    res.end(JSON.stringify(value));
  };
  try {
    if (req.method === 'GET' && path === '/healthz') {
      db.prepare('SELECT 1').get();
      return json(200, {ok: true});
    }
    if (req.method === 'GET' && path === '/api/config') {
      return json(200, {
        vehicles: VEHICLES,
        pricing: getPricing(),
        maps: {
          configured: mapsConfigured(),
          provider: routeProvider(),
          browserKey: env.GOOGLE_MAPS_BROWSER_KEY || null
        },
        square: cardRequired()
          ? {applicationId: env.SQUARE_APPLICATION_ID, locationId: env.SQUARE_LOCATION_ID, environment: env.SQUARE_ENVIRONMENT} : null
      });
    }
    if (req.method === 'POST' && path === '/api/route') {
      const body = await readBody(req).catch(() => null);
      if (!body || !['Airport transfer', 'Point-to-point'].includes(body.service)) {
        return json(400, {error: 'Invalid route request.'});
      }
      const route = await lookupRoute({
        service: body.service,
        airport: typeof body.airport === 'string' ? body.airport.trim() : '',
        direction: typeof body.direction === 'string' ? body.direction.trim() : 'Arrival',
        pickup: typeof body.pickup === 'string' ? body.pickup.trim().slice(0, 250) : '',
        dropoff: typeof body.dropoff === 'string' ? body.dropoff.trim().slice(0, 250) : '',
        date: typeof body.date === 'string' ? body.date.trim() : '',
        time: typeof body.time === 'string' ? body.time.trim() : ''
      });
      if (!route) return json(400, {error: 'Enter pickup and destination addresses.'});
      return json(200, route);
    }
    if (req.method === 'POST' && path === '/api/square/webhook') {
      const raw = await readRaw(req);
      if (!validSquareSignature(raw, req.headers['x-square-hmacsha256-signature'])) return json(401, {error: 'Invalid signature.'});
      let event;
      try { event = JSON.parse(raw); } catch { return json(400, {error: 'Invalid JSON.'}); }
      return json(200, {result: await bookings.squareEvent(event)});
    }
    let user = null;
    if (path === '/staff' || path.startsWith('/api/staff/')) {
      res.setHeader('Cache-Control', 'no-store');
      if (!env.CONCIERGE_PASSWORD && !hasStaffAccounts()) return json(503, {error: 'Set CONCIERGE_PASSWORD or add a staff account to enable staff access.'});
      user = staffUser(req);
      if (!user) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Concierge", charset="UTF-8"');
        return json(401, {error: 'Staff sign-in required.'});
      }
    }
    if (['POST', 'PATCH', 'PUT'].includes(req.method)) {
      const proto = (env.TRUST_PROXY === 'true' && req.headers['x-forwarded-proto']?.split(',')[0].trim()) || 'http';
      const origin = env.PUBLIC_ORIGIN || proto + '://' + req.headers.host;
      if (req.headers.origin && req.headers.origin !== origin) return json(403, {error: 'Invalid origin.'});
      if (!req.headers['content-type']?.startsWith('application/json')) return json(415, {error: 'Expected JSON.'});
    }
    if (req.method === 'POST' && path === '/api/requests') {
      if (rateLimited(req)) return json(429, {error: 'Too many requests. Please call or try again later.'});
      let trip, body;
      try {
        body = await readBody(req);
        trip = validate(body);
        if (typeof body.token !== 'string' || !/^[a-f0-9-]{36}$/.test(body.token)) throw new Error('Reload the page and try again.');
      } catch (error) {
        return json(400, {error: error instanceof SyntaxError ? 'Invalid request.' : error.message});
      }
      const id = 'CB-' + hash(body.token).toString('hex').slice(0,16).toUpperCase();
      if (db.prepare('SELECT 1 FROM requests WHERE id = ?').get(id)) return json(200, {id, duplicate: true});
      let card = {};
      if (cardRequired()) {
        if (body.consent !== true) return json(400, {error: 'Please agree to the payment authorization and cancellation policy.'});
        if (typeof body.cardToken !== 'string' || !body.cardToken) return json(400, {error: 'Enter your card details.'});
        card = await bookings.saveCard(id, trip, body.cardToken, typeof body.verificationToken === 'string' ? body.verificationToken : '');
        if (card.error) return json(402, {error: 'Your card could not be saved: ' + card.error});
      }
      const route = await lookupRoute(trip);
      if (route) {
        trip.miles = route.miles;
        trip.minutes = route.minutes;
        trip.routeSource = route.source;
        trip.trafficAware = route.trafficAware;
      }
      const quote = quoteForBooking(trip, bookings.now());
      const plan = quote?.plan;
      const result = db.prepare(`INSERT OR IGNORE INTO requests (id, created, trip, customer_id, card_id, card_label, consent, total, deposit, due_now, balance_due)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, new Date().toISOString(), JSON.stringify(trip), card.customerId || null,
        card.cardId || null, card.label || null, card.cardId ? new Date().toISOString() : null,
        quote?.total ?? null, plan?.deposit ?? null, plan?.dueNow ?? null, plan?.balanceDue ?? null);
      if (!result.changes) return json(200, {id, duplicate: true});
      audit('client', id, 'Request received', trip.service + (quote ? ` · locked price ${bookings.usd(quote.total)}` : '') + (card.label ? ' · card saved: ' + card.label : ''));
      broadcast(id);
      void bookings.intakeEmails(bookings.getRequest(id)).catch(console.error);
      return json(201, {id, cardSaved: Boolean(card.cardId), quote});
    }
    if (req.method === 'GET' && path === '/api/staff/events') {
      res.writeHead(200, {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'});
      res.write('retry: 5000\n\n');
      listeners.add(res);
      req.on('close', () => listeners.delete(res));
      return;
    }
    if (req.method === 'GET' && path === '/api/staff/pricing') {
      return json(200, getPricing());
    }
    if (req.method === 'PUT' && path === '/api/staff/pricing') {
      const body = await readBody(req).catch(() => null);
      if (!body) return json(400, {error: 'Invalid JSON.'});
      const updated = savePricing(body);
      audit(user, null, 'Pricing updated', `Deposit ${Math.round(updated.depositRate * 100)}%`);
      broadcast(null);
      return json(200, updated);
    }
    if (req.method === 'GET' && path === '/api/staff/requests') {
      const rows = db.prepare('SELECT id FROM requests ORDER BY created DESC').all();
      return json(200, {user, square: squareReady(), requests: rows.map(({id}) => bookings.dashboardRow(bookings.getRequest(id)))});
    }
    const action = /^\/api\/staff\/requests\/(CB-[A-F0-9]{16})\/([a-z]+)$/.exec(path);
    if (req.method === 'POST' && action && Object.hasOwn(staffRoutes, action[2])) {
      const body = await readBody(req).catch(() => ({}));
      if (!bookings.getRequest(action[1])) return json(404, {error: 'Request not found.'});
      const result = await staffRoutes[action[2]](action[1], body || {}, user);
      return json(result.error ? result.status || 400 : 200, result);
    }
    if (req.method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path];
      let content;
      try { content = readFileSync(new URL('public/' + file, import.meta.url)); }
      catch (error) { if (error.code === 'ENOENT') return json(404, {error: 'Not found.'}); throw error; }
      if (type === 'video/mp4') {
        res.setHeader('Accept-Ranges', 'bytes');
        if (req.headers.range) {
          const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
          const start = range?.[1] ? Number(range[1]) : Math.max(0, content.length - Number(range?.[2]));
          const end = range?.[1] && range[2] ? Math.min(Number(range[2]), content.length - 1) : content.length - 1;
          if (!range || (!range[1] && !range[2]) || start > end) {
            res.writeHead(416, {'Content-Range': 'bytes */' + content.length});
            return res.end();
          }
          res.writeHead(206, {
            'Content-Type': type, 'Content-Length': end - start + 1,
            'Content-Range': `bytes ${start}-${end}/${content.length}`
          });
          return res.end(content.subarray(start, end + 1));
        }
      }
      res.writeHead(200, {'Content-Type': type, 'Content-Length': content.length});
      return res.end(content);
    }
    json(404, {error: 'Not found.'});
  } catch (error) {
    console.error(error);
    if (!res.headersSent) json(500, {error: 'Something went wrong. Please try again.'});
  }
});

let schedulerBusy = false;
async function tick() {
  if (schedulerBusy) return;
  schedulerBusy = true;
  try { await bookings.runScheduler(); } catch (error) { console.error('Scheduler', error); } finally { schedulerBusy = false; }
}
setInterval(tick, Number(env.SCHEDULER_INTERVAL_MS || 15 * 60000)).unref();

server.listen(Number(env.PORT || 3000), env.HOST || '127.0.0.1', function () {
  console.log('Listening on http://' + this.address().address + ':' + this.address().port);
  void tick();
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  for (const res of listeners) res.end();
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
});
