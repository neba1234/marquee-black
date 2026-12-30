// Hybrid distance-and-time pricing engine. All money values are integer cents.
import { db } from './db.js';
import { isChauffeur, serviceStart, BALANCE_LEAD } from './policy.js';

export const VEHICLES = [
  {
    id: 'Chevrolet Suburban',
    name: 'Executive SUV',
    models: 'Black Chevrolet Suburban or similar',
    passengers: '1–6',
    luggage: 6,
    badge: 'Most popular',
    image: '/anniversary-ai.jpg',
    description: 'Spacious black SUV ideal for airport transfers, group travel, and evenings out.'
  },
  {
    id: 'Cadillac Escalade',
    name: 'Flagship SUV',
    models: 'Black Cadillac Escalade ESV or similar',
    passengers: '1–6',
    luggage: 6,
    badge: 'Flagship',
    image: '/wedding-ai.jpg',
    description: 'Our premier black SUV for weddings, VIP arrivals, and red-carpet events.'
  }
];

export const DEFAULT_PRICING = {
  depositRate: 0.30, // 30% deposit across all services
  vehicles: {
    'Chevrolet Suburban': { base: 3500, perMile: 325, perMinute: 75, minFare: 11000, hourly: 11500, extraStop: 2000, waitPerMin: 100 },
    'Cadillac Escalade':  { base: 4500, perMile: 375, perMinute: 85, minFare: 13000, hourly: 13500, extraStop: 2500, waitPerMin: 125 }
  },
  airportMinimums: {
    DCA: { 'Chevrolet Suburban': 11500, 'Cadillac Escalade': 13500 },
    IAD: { 'Chevrolet Suburban': 15500, 'Cadillac Escalade': 17500 },
    BWI: { 'Chevrolet Suburban': 17500, 'Cadillac Escalade': 19500 }
  },
  surcharges: {
    morningRush: 0.15,   // Weekdays 6–9 AM
    eveningRush: 0.15,   // Weekdays 3–7 PM
    lateNight: 0.20,     // 11 PM–5 AM
    majorHoliday: 0.25,  // Major US holidays
    sameDay: 0.15        // Booked within 4 hours
  },
  extras: {
    childSeat: 2500,
    meetAndGreet: 3500
  },
  escaladeHourlyUpgrade: 2000, // +$20 per booked vehicle hour on packages
  packages: {
    'Birthday':        { hours: 3, photoHours: 1, price: 59500 },
    'Anniversary':     { hours: 3, photoHours: 1, price: 59500 },
    'Prom or formal':  { hours: 4, photoHours: 2, price: 85000 },
    'Night out':       { hours: 4, photoHours: 2, price: 85000 },
    'Corporate event': { hours: 5, photoHours: 3, price: 115000 },
    'Wedding':         { hours: 8, photoHours: 8, price: 249500 },
    'Other event':     { hours: 4, photoHours: 2, price: 85000 }
  },
  photographyHourly: 25000 // $250/hr starting photography-only
};

// Backwards-compatible alias for imports that read static defaults
export const PRICING = DEFAULT_PRICING;

/** Load live pricing from SQLite settings (merged with defaults so new keys always exist). */
export function getPricing() {
  try {
    const row = db.prepare(`SELECT value FROM settings WHERE key = 'pricing'`).get();
    if (!row) return structuredClone(DEFAULT_PRICING);
    const saved = JSON.parse(row.value);
    return {
      ...structuredClone(DEFAULT_PRICING),
      ...saved,
      vehicles: { ...structuredClone(DEFAULT_PRICING.vehicles), ...(saved.vehicles || {}) },
      airportMinimums: { ...structuredClone(DEFAULT_PRICING.airportMinimums), ...(saved.airportMinimums || {}) },
      surcharges: { ...DEFAULT_PRICING.surcharges, ...(saved.surcharges || {}) },
      extras: { ...DEFAULT_PRICING.extras, ...(saved.extras || {}) },
      packages: { ...structuredClone(DEFAULT_PRICING.packages), ...(saved.packages || {}) }
    };
  } catch {
    return structuredClone(DEFAULT_PRICING);
  }
}

export function savePricing(next) {
  const clean = getPricing();
  if (typeof next.depositRate === 'number' && next.depositRate >= 0 && next.depositRate <= 1) clean.depositRate = next.depositRate;
  if (typeof next.escaladeHourlyUpgrade === 'number' && next.escaladeHourlyUpgrade >= 0) clean.escaladeHourlyUpgrade = Math.round(next.escaladeHourlyUpgrade);
  if (typeof next.photographyHourly === 'number' && next.photographyHourly >= 100) clean.photographyHourly = Math.round(next.photographyHourly);
  for (const [id, v] of Object.entries(next.vehicles || {})) {
    if (!clean.vehicles[id]) continue;
    for (const k of ['base', 'perMile', 'perMinute', 'minFare', 'hourly', 'extraStop', 'waitPerMin']) {
      if (Number.isFinite(v[k]) && v[k] >= 0) clean.vehicles[id][k] = Math.round(v[k]);
    }
  }
  for (const [code, v] of Object.entries(next.airportMinimums || {})) {
    if (!clean.airportMinimums[code]) continue;
    for (const id of Object.keys(clean.airportMinimums[code])) {
      if (Number.isFinite(v[id]) && v[id] >= 0) clean.airportMinimums[code][id] = Math.round(v[id]);
    }
  }
  for (const k of Object.keys(clean.surcharges)) {
    const val = next.surcharges?.[k];
    if (typeof val === 'number' && val >= 0 && val <= 1) clean.surcharges[k] = val;
  }
  for (const k of Object.keys(clean.extras)) {
    const val = next.extras?.[k];
    if (Number.isFinite(val) && val >= 0) clean.extras[k] = Math.round(val);
  }
  for (const [name, pkg] of Object.entries(next.packages || {})) {
    if (!clean.packages[name]) continue;
    if (Number.isFinite(pkg.price) && pkg.price >= 100) clean.packages[name].price = Math.round(pkg.price);
    if (Number.isFinite(pkg.hours) && pkg.hours >= 1 && pkg.hours <= 24) clean.packages[name].hours = Math.round(pkg.hours);
  }
  db.prepare(`INSERT INTO settings (key, value, updated) VALUES ('pricing', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated`)
    .run(JSON.stringify(clean), new Date().toISOString());
  return clean;
}

// Built-in DMV hub coordinates for instant distance/time estimates before a Maps API is connected
const DMV_HUBS = [
  { match: /\bdca\b|reagan|national airport/i, lat: 38.8512, lon: -77.0402 },
  { match: /\biad\b|dulles/i, lat: 38.9531, lon: -77.4565 },
  { match: /\bbwi\b|baltimore\/washington/i, lat: 39.1774, lon: -76.6684 },
  { match: /bethesda/i, lat: 38.9847, lon: -77.0947 },
  { match: /chevy chase/i, lat: 38.9696, lon: -77.0764 },
  { match: /rockville/i, lat: 39.0840, lon: -77.1528 },
  { match: /silver spring/i, lat: 38.9907, lon: -77.0261 },
  { match: /gaithersburg/i, lat: 39.1434, lon: -77.2014 },
  { match: /frederick/i, lat: 39.4143, lon: -77.4105 },
  { match: /alexandria/i, lat: 38.8048, lon: -77.0469 },
  { match: /arlington/i, lat: 38.8816, lon: -77.0910 },
  { match: /tysons|vienna/i, lat: 38.9187, lon: -77.2311 },
  { match: /mclean/i, lat: 38.9339, lon: -77.1773 },
  { match: /reston/i, lat: 38.9586, lon: -77.3570 },
  { match: /fairfax/i, lat: 38.8462, lon: -77.3064 },
  { match: /national harbor/i, lat: 38.7849, lon: -77.0169 },
  { match: /baltimore/i, lat: 39.2904, lon: -76.6122 },
  { match: /richmond/i, lat: 37.5407, lon: -77.4360 },
  { match: /georgetown/i, lat: 38.9076, lon: -77.0723 },
  { match: /washington|\bdc\b|d\.c\.|k st|capitol|dupont|navy yard|pennsylvania ave/i, lat: 38.9072, lon: -77.0369 }
];

function haversineMiles(a, b) {
  const toRad = d => d * Math.PI / 180;
  const R = 3958.8;
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function findHub(text) {
  const s = String(text || '');
  return DMV_HUBS.find(h => h.match.test(s)) || null;
}

/** Estimate driving distance (miles) and duration (minutes) between two text locations. */
export function estimateRoute(trip) {
  if (Number.isFinite(Number(trip.miles)) && Number(trip.miles) > 0 && Number.isFinite(Number(trip.minutes)) && Number(trip.minutes) > 0) {
    return { miles: Number(trip.miles), minutes: Number(trip.minutes), estimated: false };
  }
  let from = trip.pickup, to = trip.dropoff;
  if (trip.service === 'Airport transfer') {
    from = trip.airport;
    to = trip.pickup;
  }
  const a = findHub(from), b = findHub(to);
  if (a && b && a !== b) {
    const straight = haversineMiles(a, b);
    const miles = Math.max(5, Math.round(straight * 1.28 * 10) / 10);
    const minutes = Math.max(15, Math.round(miles * (miles > 40 ? 1.2 : 1.9)));
    return { miles, minutes, estimated: true };
  }
  return { miles: 15, minutes: 35, estimated: true };
}

function isMajorHoliday(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return false;
  const mmdd = dateStr.slice(5);
  return ['01-01', '07-04', '12-24', '12-25', '12-31'].includes(mmdd);
}

/** Returns { rate, label } for the highest applicable percentage surcharge, or null. */
export function applicableSurcharge(trip, pricing, now = Date.now()) {
  if (!trip.date || !trip.time) return null;
  const candidates = [];
  const startMs = serviceStart(trip);
  if (Number.isFinite(startMs)) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23'
    }).formatToParts(startMs).map(p => [p.type, p.value]));
    const hour = Number(parts.hour);
    const weekday = !['Sat', 'Sun'].includes(parts.weekday);
    if (isMajorHoliday(trip.date)) candidates.push({ rate: pricing.surcharges.majorHoliday, label: 'Major holiday' });
    if (hour >= 23 || hour < 5) candidates.push({ rate: pricing.surcharges.lateNight, label: 'Late night (11 PM–5 AM)' });
    if (weekday && hour >= 6 && hour < 9) candidates.push({ rate: pricing.surcharges.morningRush, label: 'Morning rush (weekdays 6–9 AM)' });
    if (weekday && hour >= 15 && hour < 19) candidates.push({ rate: pricing.surcharges.eveningRush, label: 'Evening rush (weekdays 3–7 PM)' });
    if (startMs - now <= 4 * 3600e3 && startMs > now) candidates.push({ rate: pricing.surcharges.sameDay, label: 'Same-day booking (within 4 hrs)' });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.rate - a.rate);
  return candidates[0].rate > 0 ? candidates[0] : null;
}

/** Returns { total, lines, route, surcharge, minimumApplied, deposit, balance } or null. */
export function calculatePrice(trip, pricing = getPricing(), now = Date.now()) {
  const vehicle = trip.vehicle === 'Any luxury SUV' || !trip.vehicle ? 'Chevrolet Suburban' : trip.vehicle;
  const vRates = pricing.vehicles[vehicle] || pricing.vehicles['Chevrolet Suburban'];
  const service = trip.service;
  const extraStops = Math.max(0, Math.min(10, Number(trip.extraStops) || 0));
  const childSeat = Boolean(trip.childSeat);
  const meetAndGreet = Boolean(trip.meetAndGreet);
  const lines = [];
  let subtotal = 0;
  let route = null;
  let minimumApplied = false;
  let surcharge = null;

  if (service === 'Airport transfer' || service === 'Point-to-point') {
    route = estimateRoute(trip);
    const distCharge = Math.round(route.miles * vRates.perMile);
    const timeCharge = Math.round(route.minutes * vRates.perMinute);
    const calculated = vRates.base + distCharge + timeCharge;
    const minFare = service === 'Airport transfer'
      ? (pricing.airportMinimums[trip.airport]?.[vehicle] ?? vRates.minFare)
      : vRates.minFare;
    lines.push({ label: 'Base fare', amount: vRates.base });
    lines.push({ label: `Distance (${route.miles} mi × $${(vRates.perMile / 100).toFixed(2)})`, amount: distCharge });
    lines.push({ label: `Travel time (${route.minutes} min × $${(vRates.perMinute / 100).toFixed(2)})`, amount: timeCharge });
    if (calculated < minFare) {
      minimumApplied = true;
      lines.push({ label: `${service === 'Airport transfer' ? trip.airport + ' airport' : 'Minimum fare'} adjustment`, amount: minFare - calculated });
      subtotal = minFare;
    } else {
      subtotal = calculated;
    }
    surcharge = applicableSurcharge(trip, pricing, now);
    if (surcharge) {
      const fee = Math.round(subtotal * surcharge.rate);
      lines.push({ label: `${surcharge.label} (+${Math.round(surcharge.rate * 100)}%)`, amount: fee });
      subtotal += fee;
    }
  } else if (service === 'Hourly chauffeur') {
    const hours = Math.max(3, Math.min(24, Number(trip.hours) || 3));
    subtotal = vRates.hourly * hours;
    lines.push({ label: `${hours} hours × $${(vRates.hourly / 100).toFixed(0)}/hr`, amount: subtotal });
    surcharge = applicableSurcharge(trip, pricing, now);
    if (surcharge) {
      const fee = Math.round(subtotal * surcharge.rate);
      lines.push({ label: `${surcharge.label} (+${Math.round(surcharge.rate * 100)}%)`, amount: fee });
      subtotal += fee;
    }
  } else if (service === 'Photography') {
    const hours = Math.max(1, Math.min(12, Number(trip.photoHours) || 1));
    subtotal = pricing.photographyHourly * hours;
    lines.push({ label: `Photography only (${hours} hr${hours > 1 ? 's' : ''})`, amount: subtotal });
  } else if (service === 'Chauffeur and photography') {
    const occasion = trip.occasion || 'Other event';
    const pkg = pricing.packages[occasion] || pricing.packages['Other event'];
    const hours = Math.max(pkg.hours, Math.min(24, Number(trip.hours) || pkg.hours));
    const extraHours = Math.max(0, hours - pkg.hours);
    subtotal = pkg.price;
    lines.push({ label: `${occasion} package (${pkg.hours} hrs SUV + ${pkg.photoHours} hr${pkg.photoHours > 1 ? 's' : ''} photo)`, amount: pkg.price });
    if (vehicle === 'Cadillac Escalade') {
      const up = hours * pricing.escaladeHourlyUpgrade;
      lines.push({ label: `Escalade upgrade (${hours} hrs × $${(pricing.escaladeHourlyUpgrade / 100).toFixed(0)}/hr)`, amount: up });
      subtotal += up;
    }
    if (extraHours > 0) {
      const extraAmt = extraHours * vRates.hourly;
      lines.push({ label: `Additional ${extraHours} hr(s) × $${(vRates.hourly / 100).toFixed(0)}/hr`, amount: extraAmt });
      subtotal += extraAmt;
    }
  } else {
    return null;
  }

  // Fixed extras added separately (never compounded with % surcharge)
  if (extraStops > 0 && service !== 'Photography') {
    const amt = extraStops * vRates.extraStop;
    lines.push({ label: `Additional stop${extraStops > 1 ? 's' : ''} (${extraStops} × $${(vRates.extraStop / 100).toFixed(0)})`, amount: amt });
    subtotal += amt;
  }
  if (childSeat && service !== 'Photography') {
    lines.push({ label: 'Child safety seat', amount: pricing.extras.childSeat });
    subtotal += pricing.extras.childSeat;
  }
  if (meetAndGreet && service === 'Airport transfer') {
    lines.push({ label: 'Meet-and-greet service', amount: pricing.extras.meetAndGreet });
    subtotal += pricing.extras.meetAndGreet;
  }

  const deposit = Math.round(subtotal * pricing.depositRate);
  return {
    total: subtotal,
    deposit,
    depositRate: pricing.depositRate,
    balance: subtotal - deposit,
    lines,
    route,
    surcharge,
    minimumApplied
  };
}

export function quoteForBooking(trip, now = Date.now()) {
  const pricing = getPricing();
  const price = calculatePrice(trip, pricing, now);
  if (!price) return null;
  const deadline = serviceStart(trip) - BALANCE_LEAD;
  const withinDeadline = !Number.isFinite(deadline) || now >= deadline;
  const plan = withinDeadline
    ? { kind: 'full', dueNow: price.total, deposit: price.deposit, balanceDue: null }
    : { kind: 'deposit', dueNow: price.deposit, deposit: price.deposit, balanceDue: new Date(deadline).toISOString() };
  return { ...price, plan, isRide: isChauffeur(trip.service) };
}
