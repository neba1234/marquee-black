const form = document.querySelector('#booking');
const fields = form.elements;
const feedback = document.querySelector('#feedback');
const stepper = document.querySelector('#stepper');
const vehicleGrid = document.querySelector('#vehicle-options');
const reviewSummary = document.querySelector('#review-summary');
const confirmBox = document.querySelector('#confirm-box');
const confirmPayBtn = document.querySelector('#confirm-pay');

let token = crypto.randomUUID();
let currentStep = 1;
let card = null, payments = null;
let vehicles = [];
let pricing = null;
let activeRoute = null;

const usd = cents => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format((cents || 0) / 100);
const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

// DMV hub coordinates (matches server pricing.js for instant client-side estimates)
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
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.sqrt(h));
}
const findHub = text => DMV_HUBS.find(h => h.match.test(String(text || ''))) || null;

function estimateRoute() {
  if (activeRoute && Number.isFinite(activeRoute.miles) && Number.isFinite(activeRoute.minutes)) {
    return activeRoute;
  }
  const service = fields.service.value;
  const from = service === 'Airport transfer' ? fields.airport.value : fields.pickup.value;
  const to = service === 'Airport transfer' ? fields.pickup.value : fields.dropoff.value;
  const a = findHub(from), b = findHub(to);
  if (a && b && a !== b) {
    const miles = Math.max(5, Math.round(haversineMiles(a, b) * 1.28 * 10) / 10);
    const minutes = Math.max(15, Math.round(miles * (miles > 40 ? 1.2 : 1.9)));
    return { miles, minutes, source: 'estimate', trafficAware: false };
  }
  return { miles: 15, minutes: 35, source: 'estimate', trafficAware: false };
}

function routeBadge(route) {
  if (!route) return '';
  if (route.source === 'google') {
    return `${route.miles} mi · ${route.minutes} min${route.trafficAware ? ' (live traffic)' : ''}`;
  }
  if (route.source === 'osrm') {
    return `${route.miles} mi · ${route.minutes} min (road route)`;
  }
  return `~${route.miles} mi · ~${route.minutes} min est.`;
}

function easternStart(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;
  const guess = Date.parse(`${dateStr}T${timeStr}:00Z`);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(guess).map(p => [p.type, p.value]));
  return guess - (Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - guess);
}

function formatWhen() {
  const ms = easternStart(fields.date.value, fields.time.value);
  if (!ms) return '';
  return new Date(ms).toLocaleString('en-US', {
    timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
    year: 'numeric', hour: 'numeric', minute: '2-digit'
  }) + ' ET';
}

function applicableSurcharge() {
  if (!pricing?.surcharges || !fields.date.value || !fields.time.value) return null;
  const startMs = easternStart(fields.date.value, fields.time.value);
  if (!Number.isFinite(startMs)) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23'
  }).formatToParts(startMs).map(p => [p.type, p.value]));
  const hour = Number(parts.hour);
  const weekday = !['Sat', 'Sun'].includes(parts.weekday);
  const candidates = [];
  if (['01-01', '07-04', '12-24', '12-25', '12-31'].includes(fields.date.value.slice(5))) candidates.push({ rate: pricing.surcharges.majorHoliday, label: 'Major holiday' });
  if (hour >= 23 || hour < 5) candidates.push({ rate: pricing.surcharges.lateNight, label: 'Late night (11 PM–5 AM)' });
  if (weekday && hour >= 6 && hour < 9) candidates.push({ rate: pricing.surcharges.morningRush, label: 'Morning rush (weekdays 6–9 AM)' });
  if (weekday && hour >= 15 && hour < 19) candidates.push({ rate: pricing.surcharges.eveningRush, label: 'Evening rush (weekdays 3–7 PM)' });
  if (startMs - Date.now() <= 4 * 3600e3 && startMs > Date.now()) candidates.push({ rate: pricing.surcharges.sameDay, label: 'Same-day booking (within 4 hrs)' });
  candidates.sort((a, b) => b.rate - a.rate);
  return candidates[0]?.rate > 0 ? candidates[0] : null;
}

function calculatePriceForVehicle(vehicleId) {
  if (!pricing) return null;
  const service = fields.service.value;
  const vRates = pricing.vehicles?.[vehicleId] || pricing.vehicles?.['Chevrolet Suburban'];
  const lines = [];
  let subtotal = 0;
  let route = null;

  if (service === 'Airport transfer' || service === 'Point-to-point') {
    route = estimateRoute();
    const dist = Math.round(route.miles * vRates.perMile);
    const time = Math.round(route.minutes * vRates.perMinute);
    const calc = vRates.base + dist + time;
    const minFare = service === 'Airport transfer' ? (pricing.airportMinimums[fields.airport.value]?.[vehicleId] ?? vRates.minFare) : vRates.minFare;
    lines.push({ label: 'Base fare', amount: vRates.base });
    lines.push({ label: `Distance (~${route.miles} mi × ${usd(vRates.perMile)})`, amount: dist });
    lines.push({ label: `Travel time (~${route.minutes} min × ${usd(vRates.perMinute)})`, amount: time });
    if (calc < minFare) {
      lines.push({ label: `${service === 'Airport transfer' ? fields.airport.value + ' airport' : 'Minimum fare'} adjustment`, amount: minFare - calc });
      subtotal = minFare;
    } else {
      subtotal = calc;
    }
    const sur = applicableSurcharge();
    if (sur) {
      const fee = Math.round(subtotal * sur.rate);
      lines.push({ label: `${sur.label} (+${Math.round(sur.rate * 100)}%)`, amount: fee });
      subtotal += fee;
    }
  } else if (service === 'Hourly chauffeur') {
    const hours = Math.max(3, Math.min(24, Number(fields.hours.value) || 3));
    subtotal = vRates.hourly * hours;
    lines.push({ label: `${hours} hours × ${usd(vRates.hourly)}/hr`, amount: subtotal });
    const sur = applicableSurcharge();
    if (sur) {
      const fee = Math.round(subtotal * sur.rate);
      lines.push({ label: `${sur.label} (+${Math.round(sur.rate * 100)}%)`, amount: fee });
      subtotal += fee;
    }
  } else if (service === 'Photography') {
    const hours = Math.max(1, Math.min(12, Number(fields.photoHours?.value) || 1));
    subtotal = pricing.photographyHourly * hours;
    lines.push({ label: `Photography only (${hours} hr${hours > 1 ? 's' : ''})`, amount: subtotal });
  } else if (service === 'Chauffeur and photography') {
    const occasion = fields.occasion.value || 'Other event';
    const pkg = pricing.packages[occasion] || pricing.packages['Other event'];
    const hours = Math.max(pkg.hours, Math.min(24, Number(fields.hours.value) || pkg.hours));
    const extraHours = Math.max(0, hours - pkg.hours);
    subtotal = pkg.price;
    lines.push({ label: `${occasion} package (${pkg.hours} hrs SUV + ${pkg.photoHours} hr${pkg.photoHours > 1 ? 's' : ''} photo)`, amount: pkg.price });
    if (vehicleId === 'Cadillac Escalade') {
      const up = hours * pricing.escaladeHourlyUpgrade;
      lines.push({ label: `Escalade upgrade (${hours} hrs × ${usd(pricing.escaladeHourlyUpgrade)}/hr)`, amount: up });
      subtotal += up;
    }
    if (extraHours > 0) {
      const amt = extraHours * vRates.hourly;
      lines.push({ label: `Additional ${extraHours} hr(s) × ${usd(vRates.hourly)}/hr`, amount: amt });
      subtotal += amt;
    }
  }

  const stops = Math.max(0, Math.min(10, Number(fields.extraStops?.value) || 0));
  if (stops > 0 && service !== 'Photography') {
    const amt = stops * vRates.extraStop;
    lines.push({ label: `Additional stop${stops > 1 ? 's' : ''} (${stops} × ${usd(vRates.extraStop)})`, amount: amt });
    subtotal += amt;
  }
  if (fields.childSeat?.checked && service !== 'Photography') {
    lines.push({ label: 'Child safety seat', amount: pricing.extras.childSeat });
    subtotal += pricing.extras.childSeat;
  }
  if (fields.meetAndGreet?.checked && service === 'Airport transfer') {
    lines.push({ label: 'Meet-and-greet service', amount: pricing.extras.meetAndGreet });
    subtotal += pricing.extras.meetAndGreet;
  }

  const depositRate = pricing.depositRate ?? 0.30;
  const deposit = Math.round(subtotal * depositRate);
  return { total: subtotal, deposit, depositRate, balance: subtotal - deposit, lines, route };
}

function getPlan(price) {
  const ms = easternStart(fields.date.value, fields.time.value);
  const deadline = ms ? ms - 7 * 864e5 : null;
  if (!deadline || Date.now() >= deadline) return { kind: 'full', dueNow: price.total, balanceDue: null };
  return { kind: 'deposit', dueNow: price.deposit, balanceDue: deadline };
}

function routeText() {
  const service = fields.service.value;
  if (service === 'Airport transfer') {
    return fields.direction.value === 'Arrival'
      ? `${fields.airport.value} Airport → ${fields.pickup.value}`
      : `${fields.pickup.value} → ${fields.airport.value} Airport`;
  }
  if (service === 'Point-to-point') return `${fields.pickup.value} → ${fields.dropoff.value}`;
  if (service === 'Hourly chauffeur') return `${fields.pickup.value} (${fields.hours.value} hrs as directed)`;
  if (service === 'Photography') return `${fields.session.value} session (${fields.photoHours?.value || 1} hr) at ${fields.pickup.value}`;
  return `${fields.occasion.value} · ${fields.pickup.value} (${fields.hours.value} hrs)`;
}

function updateFields() {
  const service = fields.service.value;
  const photography = service === 'Photography';
  for (const label of form.querySelectorAll('[data-service]')) {
    const input = label.querySelector('input, select');
    label.hidden = !label.dataset.service.split('|').includes(service);
    if (input) {
      input.disabled = label.hidden;
      input.required = !label.hidden && !['flight', 'ride_occasion', 'meetAndGreet', 'extraStops', 'childSeat'].includes(input.name);
    }
  }
  for (const label of form.querySelectorAll('[data-ride]')) {
    label.hidden = photography;
    for (const el of label.querySelectorAll('input, select')) el.disabled = photography;
  }
  const airport = service === 'Airport transfer';
  document.querySelector('#pickup-label').textContent = photography
    ? 'Session location'
    : airport && fields.direction.value === 'Arrival' ? 'Drop-off address' : 'Pickup address';
  document.querySelector('#to-step-2').textContent = photography ? 'See Package Price →' : 'See Prices & Vehicles →';
}

function renderStep2() {
  const service = fields.service.value;
  const photography = service === 'Photography';
  document.querySelector('#sum-service').textContent = service === 'Airport transfer' ? 'One Way' : service === 'Hourly chauffeur' ? `${fields.hours.value} Hrs` : service;
  document.querySelector('#sum-route').textContent = routeText();
  document.querySelector('#sum-when').textContent = formatWhen();

  if (photography) {
    const price = calculatePriceForVehicle('Chevrolet Suburban');
    vehicleGrid.innerHTML = price ? `
      <div class="veh-card selected" aria-pressed="true" style="cursor:default">
        <img src="/wedding-ai.jpg" alt="Event photography">
        <div><h4>${esc(fields.session.value)} Photography</h4><p class="meta">${fields.photoHours?.value || 1} hour(s) · Edited online gallery</p><p class="meta">30% deposit: ${usd(price.deposit)}</p></div>
        <div class="price-col"><span class="price-val">${usd(price.total)}</span><span class="price-sub">Fixed package</span></div>
      </div>` : '<p class="fine">Loading pricing…</p>';
    document.querySelector('#to-step-3').textContent = 'Continue to Your Details →';
    return;
  }

  document.querySelector('#to-step-3').textContent = 'Reserve Vehicle & Lock In Rate →';
  const selected = fields.vehicle.value || 'Chevrolet Suburban';
  vehicleGrid.innerHTML = vehicles.map(v => {
    const price = calculatePriceForVehicle(v.id);
    const active = selected === v.id;
    const distLine = price?.route ? `${routeBadge(price.route)} · ` : '';
    return `<button type="button" class="veh-card${active ? ' selected' : ''}" data-veh="${esc(v.id)}" aria-pressed="${active}">
      ${v.badge ? `<span class="veh-badge">${esc(v.badge)}</span>` : ''}
      <img src="${esc(v.image)}" alt="${esc(v.name)}">
      <div><h4>${esc(v.name)}</h4><p class="meta">Up to ${esc(v.passengers)} passengers · ${v.luggage} bags</p><p class="meta">${distLine}${esc(v.models)}</p></div>
      <div class="price-col"><span class="price-val">${price ? usd(price.total) : '—'}</span><span class="price-sub">${price ? `${Math.round(price.depositRate * 100)}% deposit: ${usd(price.deposit)}` : 'Estimated'}</span></div>
    </button>`;
  }).join('');
}

vehicleGrid.addEventListener('click', event => {
  const btn = event.target.closest('[data-veh]');
  if (!btn) return;
  fields.vehicle.value = btn.dataset.veh;
  for (const el of vehicleGrid.querySelectorAll('[data-veh]')) {
    const active = el.dataset.veh === btn.dataset.veh;
    el.setAttribute('aria-pressed', active);
    el.classList.toggle('selected', active);
  }
});

function renderStep4() {
  const service = fields.service.value;
  const photography = service === 'Photography';
  const vehObj = vehicles.find(v => v.id === fields.vehicle.value);
  const price = calculatePriceForVehicle(fields.vehicle.value || 'Chevrolet Suburban');
  if (!price) return;
  const plan = getPlan(price);
  const dateDisplay = easternStart(fields.date.value, fields.time.value);
  const dStr = dateDisplay ? new Date(dateDisplay).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) : fields.date.value;
  const tStr = dateDisplay ? new Date(dateDisplay).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }) + ' ET' : fields.time.value;

  const linesHtml = price.lines.map(l => `<div class="fare-line"><span>${esc(l.label)}</span><span>${usd(l.amount)}</span></div>`).join('');
  const planHtml = plan.kind === 'deposit'
    ? `<div class="plan-note"><b>${Math.round(price.depositRate * 100)}% deposit due:</b> ${usd(plan.dueNow)}<br>Remaining balance of <b>${usd(price.total - plan.dueNow)}</b> due ${new Date(plan.balanceDue).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' })}.</div>`
    : `<div class="plan-note">Service is within 7 days — full total of <b>${usd(price.total)}</b> is due to confirm.</div>`;

  reviewSummary.innerHTML = `
    <div class="review-head">
      <div><h4>${esc(fields.name.value)}</h4><p>${esc(fields.phone.value)} · ${esc(fields.email.value)}</p></div>
      <span class="pill-tag">${esc(service === 'Airport transfer' ? 'One Way' : service)}</span>
    </div>
    <dl class="review-grid">
      <div><dt>Date</dt><dd>${esc(dStr)}</dd></div>
      <div><dt>Pickup Time</dt><dd>${esc(tStr)}</dd></div>
      <div><dt>${photography ? 'Session' : 'Vehicle'}</dt><dd>${esc(photography ? fields.session.value : (vehObj?.name || fields.vehicle.value))}</dd></div>
      ${photography ? '' : `<div><dt>Passengers</dt><dd>${esc(fields.passengers.value)}</dd></div>`}
    </dl>
    <div class="route-line"><div><b>${esc(routeText())}</b></div>${price.route ? `<div class="fine">${esc(routeBadge(price.route))}</div>` : ''}${fields.flight.value ? `<div class="fine">Flight: ${esc(fields.flight.value)}</div>` : ''}${fields.notes.value ? `<div class="fine">Notes: ${esc(fields.notes.value)}</div>` : ''}</div>
    <div class="fare-lines">${linesHtml}</div>
    <div class="fare-total"><span>Total</span><span class="amt">${usd(price.total)}</span></div>
    ${planHtml}`;

  const btnAmount = plan.kind === 'deposit' ? usd(plan.dueNow) + ' Deposit' : usd(price.total);
  confirmPayBtn.textContent = `Confirm & Pay ${btnAmount}`;
}

function go(step) {
  currentStep = step;
  for (const panel of form.querySelectorAll('[data-step]')) {
    panel.hidden = Number(panel.dataset.step) !== step;
  }
  stepper.hidden = step === 5;
  for (const li of stepper.querySelectorAll('[data-step-ind]')) {
    const n = Number(li.dataset.stepInd);
    li.classList.toggle('active', n === step);
    li.classList.toggle('done', n < step);
  }
  if (step === 2) renderStep2();
  if (step === 4) renderStep4();
  document.querySelector('#reserve').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function validateStep1() {
  const err = document.querySelector('#err-1');
  err.textContent = '';
  const service = fields.service.value;
  if (service === 'Photography' && !fields.session.value) return (err.textContent = 'Choose a photography session type.'), false;
  if (!fields.pickup.value.trim()) return (err.textContent = service === 'Photography' ? 'Enter the session location.' : 'Enter the address.'), false;
  if (service === 'Point-to-point' && !fields.dropoff.value.trim()) return (err.textContent = 'Enter the drop-off address.'), false;
  if (!fields.date.value || !fields.time.value) return (err.textContent = 'Choose a date and time.'), false;
  const ms = easternStart(fields.date.value, fields.time.value);
  if (!ms || ms <= Date.now()) return (err.textContent = 'Choose a future date and time (Eastern Time).'), false;
  if (['Hourly chauffeur', 'Chauffeur and photography'].includes(service)) {
    const h = Number(fields.hours.value);
    if (!Number.isInteger(h) || h < 3 || h > 24) return (err.textContent = 'Choose between 3 and 24 hours.'), false;
  }
  return true;
}

function validateStep3() {
  const err = document.querySelector('#err-3');
  err.textContent = '';
  if (!fields.name.value.trim()) return (err.textContent = 'Enter your full name.'), false;
  if (!fields.phone.value.trim()) return (err.textContent = 'Enter your phone number.'), false;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email.value.trim())) return (err.textContent = 'Enter a valid email address.'), false;
  return true;
}

const step2Btn = document.querySelector('#to-step-2');
step2Btn.addEventListener('click', async () => {
  if (!validateStep1()) return;
  const service = fields.service.value;
  activeRoute = null;
  if (['Airport transfer', 'Point-to-point'].includes(service)) {
    const prev = step2Btn.textContent;
    step2Btn.disabled = true;
    step2Btn.textContent = 'Calculating route & traffic…';
    try {
      const res = await fetch('/api/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service,
          airport: fields.airport.value,
          direction: fields.direction.value,
          pickup: fields.pickup.value,
          dropoff: fields.dropoff.value,
          date: fields.date.value,
          time: fields.time.value
        })
      });
      if (res.ok) activeRoute = await res.json();
    } catch { /* fall back gracefully */ }
    finally {
      step2Btn.disabled = false;
      step2Btn.textContent = prev;
    }
  }
  go(2);
});
document.querySelector('#to-step-3').addEventListener('click', () => go(3));
document.querySelector('#to-step-4').addEventListener('click', () => { if (validateStep3()) go(4); });
form.addEventListener('click', event => {
  const back = event.target.closest('[data-go]');
  if (back) go(Number(back.dataset.go));
});

fields.service.addEventListener('change', updateFields);
fields.direction.addEventListener('change', updateFields);
document.querySelector('#photo-request')?.addEventListener('click', () => {
  fields.service.value = 'Photography';
  updateFields();
  go(1);
});
document.querySelector('#cards')?.addEventListener('click', event => {
  const choice = event.target.closest('[data-pick]')?.dataset.pick;
  if (!choice) return;
  const occasions = { 'Weddings': 'Wedding', 'Corporate Events': 'Corporate event', 'Birthdays': 'Birthday', 'Proms & Formals': 'Prom or formal', 'Anniversaries': 'Anniversary', 'Big Nights Out': 'Night out' };
  const hours = { 'Weddings': 8, 'Corporate Events': 5, 'Proms & Formals': 4, 'Anniversaries': 3, 'Big Nights Out': 4, 'Birthdays': 3 };
  fields.service.value = 'Chauffeur and photography';
  fields.occasion.value = occasions[choice] || 'Other event';
  fields.hours.value = hours[choice] || 3;
  updateFields();
  go(1);
});

fields.date.min = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }).format(new Date());
updateFields();

async function setupPlaces(browserKey) {
  if (!browserKey) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(browserKey)}&libraries=places`;
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
  const opts = { componentRestrictions: { country: 'us' }, fields: ['formatted_address'] };
  for (const name of ['pickup', 'dropoff']) {
    if (!fields[name]) continue;
    const ac = new window.google.maps.places.Autocomplete(fields[name], opts);
    ac.addListener('place_changed', () => {
      const place = ac.getPlace();
      if (place?.formatted_address) fields[name].value = place.formatted_address;
    });
  }
}

async function init() {
  const config = await fetch('/api/config').then(r => r.json()).catch(() => ({}));
  vehicles = config.vehicles || [];
  pricing = config.pricing || null;
  if (config.maps?.browserKey) setupPlaces(config.maps.browserKey).catch(() => {});
  if (!config.square) return;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = config.square.environment === 'production' ? 'https://web.squarecdn.com/v1/square.js' : 'https://sandbox.web.squarecdn.com/v1/square.js';
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
  payments = window.Square.payments(config.square.applicationId, config.square.locationId);
  card = await payments.card();
  await card.attach('#card-container');
  document.querySelector('#pay').hidden = false;
  document.querySelector('#pay-footnote').textContent = 'Card details are sent securely to Square and never stored on our servers.';
  fields.consent.required = true;
}
init().catch(error => {
  console.error(error);
  feedback.textContent = 'Card entry is unavailable right now. Please refresh, or contact us to book.';
});

async function cardTokens() {
  if (!card) return {};
  const billingContact = { givenName: fields.name.value, email: fields.email.value, phone: fields.phone.value };
  const result = await card.tokenize({ intent: 'STORE', customerInitiated: true, sellerKeyedIn: false, billingContact });
  if (result.status !== 'OK') throw new Error(result.errors?.[0]?.message || 'Check your card details and try again.');
  let verificationToken;
  if (!result.verificationToken && payments.verifyBuyer) {
    try { verificationToken = (await payments.verifyBuyer(result.token, { intent: 'STORE', billingContact })).token; } catch { /* optional */ }
  }
  return { cardToken: result.token, verificationToken: result.verificationToken || verificationToken };
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (currentStep !== 4) return;
  confirmPayBtn.disabled = true;
  feedback.textContent = card ? 'Securing your card…' : 'Locking in your reservation…';
  try {
    const tokens = await cardTokens();
    const raw = Object.fromEntries(new FormData(form));
    const service = raw.service;
    const payload = {
      service,
      airport: raw.airport || '',
      direction: raw.direction || '',
      flight: raw.flight || '',
      pickup: raw.pickup || '',
      dropoff: raw.dropoff || '',
      date: raw.date || '',
      time: raw.time || '',
      hours: raw.hours || '',
      photoHours: raw.photoHours || '1',
      extraStops: raw.extraStops || '0',
      childSeat: Boolean(fields.childSeat?.checked),
      meetAndGreet: Boolean(fields.meetAndGreet?.checked),
      vehicle: service === 'Photography' ? '' : (raw.vehicle || 'Chevrolet Suburban'),
      passengers: service === 'Photography' ? '' : (raw.passengers || '1'),
      session: raw.session || '',
      occasion: service === 'Chauffeur and photography' ? (raw.occasion || '') : (raw.ride_occasion || ''),
      name: raw.name || '',
      email: raw.email || '',
      phone: raw.phone || '',
      notes: raw.notes || '',
      ...tokens,
      consent: Boolean(fields.consent?.checked),
      token
    };
    const response = await fetch('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    const quote = result.quote;
    confirmBox.innerHTML = `
      <h3>Reservation Locked In</h3>
      <p>Your estimated price has been saved and sent to our concierge dashboard for approval.</p>
      <div class="confirm-ref">${esc(result.id)}</div>
      ${quote ? `<p style="margin:0 auto 12px"><b>Total: ${usd(quote.total)}</b>` +
        (quote.plan.kind === 'deposit'
          ? ` · ${Math.round(quote.depositRate * 100)}% deposit: ${usd(quote.plan.dueNow)} (balance ${usd(quote.balance)} due before service)`
          : ' · Full amount due to confirm') + '</p>' : ''}
      <p class="fine" style="margin:0 auto 20px">${result.cardSaved
        ? 'Your card is saved securely with Square and will be charged once confirmed.'
        : 'No card was charged yet — online payment checkout will be connected next.'}</p>
      <button type="button" class="btn gold" id="new-booking">Book another trip</button>`;
    confirmBox.querySelector('#new-booking').addEventListener('click', () => {
      token = crypto.randomUUID();
      form.reset();
      updateFields();
      go(1);
    });
    feedback.textContent = '';
    go(5);
  } catch (error) {
    feedback.textContent = error.message || 'Please try again.';
  } finally {
    confirmPayBtn.disabled = false;
  }
});
