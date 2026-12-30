const list = document.querySelector('#requests');
const message = document.querySelector('#message');
const refresh = document.querySelector('#refresh');
const live = document.querySelector('#live');
const usd = cents => new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'}).format((cents || 0) / 100);
const when = value => value ? new Date(value).toLocaleString('en-US', {timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short'}) + ' ET' : '';
const closed = ['Cancelled', 'No-show', 'Declined', 'Completed'];

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function details(pairs, className = 'detail-list') {
  const info = element('dl', undefined, className);
  for (const [key, value] of pairs) {
    if (value === '' || value == null) continue;
    const cell = element('div');
    cell.append(element('dt', key), element('dd', String(value)));
    info.append(cell);
  }
  return info;
}

async function act(row, action, body, status) {
  status.textContent = 'Working\u2026';
  try {
    const res = await fetch(`/api/staff/requests/${row.id}/${action}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {})
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error);
    status.textContent = result.url ? 'Payment link sent to the client: ' + result.url : result.paid ? 'Card charged.' : 'Saved.';
    load(true);
  } catch (error) {
    status.textContent = error.message;
  }
}

function button(label, onClick, kind = 'small') {
  const node = element('button', label, 'button ' + kind);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function render(row) {
  const trip = row.trip, m = row.money;
  const card = element('article', undefined, 'request-card');
  card.dataset.id = row.id;
  const head = element('div', undefined, 'card-head');
  head.append(element('h3', trip.service + ' \u00b7 ' + row.id), element('span', row.status, 'badge badge-' + row.status.toLowerCase().replace(/\W+/g, '-')));
  card.append(head);
  card.append(details([
    ['Client', trip.name], ['Email', trip.email], ['Phone', trip.phone],
    ['Requested time (Eastern)', trip.date + ' ' + trip.time + (row.reschedules ? ' (rescheduled)' : '')],
    [trip.service === 'Photography' ? 'Session location' : trip.direction === 'Arrival' ? 'Drop-off address' : 'Pickup address', trip.pickup],
    ['Session type', trip.session], ['Occasion', trip.occasion],
    ['Drop-off', trip.dropoff], ['Airport', trip.airport], ['Direction', trip.direction],
    ['Distance / time', trip.miles ? `${trip.miles} mi · ${trip.minutes} min (${trip.routeSource === 'google' ? (trip.trafficAware ? 'Google live traffic' : 'Google') : trip.routeSource === 'osrm' ? 'OpenStreetMap road route' : 'DMV estimate'})` : ''],
    ['Flight', trip.flight], ['Hours', trip.hours], ['Vehicle', trip.vehicle],
    ['Passengers', trip.passengers], ['Notes', trip.notes],
    ['Card on file', row.card_label ? row.card_label + (row.card_saved ? '' : ' (removed)') : 'None'],
    ['Staff alert', row.notification]
  ]));

  const status = element('p');
  status.setAttribute('role', 'status');
  const panel = element('section', undefined, 'money');
  panel.append(element('h4', 'Payments'));
  if (m.total != null) {
    panel.append(details([
      ['Booking total', usd(m.total)], ['Deposit', m.deposit ? usd(m.deposit) : 'Paid in full at confirmation'],
      ['Received', usd(m.paid)], ['Refunded', m.refunded ? usd(m.refunded) : ''],
      ['Outstanding', usd(m.outstanding)], ['Balance due', when(m.balanceDue)]
    ], 'detail-list money-grid'));
  }
  const controls = element('div', undefined, 'controls');
  if (row.status === 'New') {
    const form = element('form', undefined, 'inline');
    const input = element('input');
    Object.assign(input, {type: 'number', min: '1', max: '100000', step: '0.01', required: true, placeholder: 'Final total (USD)', value: m.total != null ? (m.total / 100).toFixed(2) : ''});
    const label = element('label', 'Final total');
    label.append(input);
    const go = element('button', row.card_saved ? 'Approve & charge' : 'Approve & send payment link', 'button small');
    form.append(label, go);
    form.addEventListener('submit', event => {
      event.preventDefault();
      act(row, 'approve', {total: Math.round(Number(input.value) * 100)}, status);
    });
    controls.append(form, button('Decline', () => confirm('Decline this request? The client will be notified.') && act(row, 'decline', {}, status), 'small quiet'));
  }
  if (['Awaiting payment', 'Confirmed'].includes(row.status) && m.outstanding) {
    if (row.card_saved) controls.append(button(row.status === 'Confirmed' ? 'Charge balance now' : 'Retry saved card', () => act(row, 'collect', {}, status)));
    controls.append(button('Send payment link', () => act(row, 'collect', {method: 'link'}, status), 'small quiet'));
  }
  if (row.status === 'Confirmed') controls.append(button('Mark completed', () => act(row, 'complete', {}, status), 'small quiet'));
  panel.append(controls);

  if (!closed.includes(row.status)) {
    const tools = element('details', undefined, 'tools');
    tools.append(element('summary', 'Cancel or reschedule'));
    if (row.policy) tools.append(element('p', `Policy now: ${row.policy.rule} \u2192 refund ${usd(row.policy.refund)} of ${usd(m.net)} paid.`));
    const cancelForm = element('form', undefined, 'inline');
    const refund = element('input');
    Object.assign(refund, {type: 'number', min: '0', step: '0.01', max: (m.net / 100).toFixed(2), value: ((row.policy?.refund ?? m.net) / 100).toFixed(2)});
    const refundLabel = element('label', 'Refund (USD)');
    refundLabel.append(refund);
    cancelForm.append(refundLabel, element('button', 'Cancel booking', 'button small'));
    cancelForm.addEventListener('submit', event => {
      event.preventDefault();
      const cents = Math.round(Number(refund.value) * 100);
      if (confirm(`Cancel ${row.id} and refund ${usd(cents)}?`)) act(row, 'cancel', {refund: cents}, status);
    });
    tools.append(cancelForm);
    if (row.status === 'Confirmed') tools.append(button('Mark no-show (no refund)', () => confirm('Close as no-show with no refund?') && act(row, 'cancel', {noShow: true, refund: 0}, status), 'small quiet'));
    const moveForm = element('form', undefined, 'inline');
    const date = element('input'); date.type = 'date'; date.required = true; date.value = trip.date;
    const time = element('input'); time.type = 'time'; time.required = true; time.value = trip.time;
    const dl = element('label', 'New date'); dl.append(date);
    const tl = element('label', 'Time (ET)'); tl.append(time);
    moveForm.append(dl, tl, element('button', 'Reschedule', 'button small'));
    const note = element('p', row.reschedule ? row.reschedule + ' An override will be recorded.' : 'Complimentary reschedule available.', 'fine');
    moveForm.addEventListener('submit', event => {
      event.preventDefault();
      const override = Boolean(row.reschedule);
      if (!override || confirm(row.reschedule + ' Reschedule anyway as an override?')) act(row, 'reschedule', {date: date.value, time: time.value, override}, status);
    });
    tools.append(note, moveForm);
    panel.append(tools);
  }
  panel.append(status);

  if (m.payments.length) {
    const table = element('table', undefined, 'ledger');
    const headRow = element('tr');
    for (const h of ['Date', 'Type', 'Method', 'Amount', 'Status', '']) headRow.append(element('th', h));
    table.append(element('thead')).append(headRow);
    const body = element('tbody');
    for (const p of m.payments) {
      const tr = element('tr');
      tr.append(element('td', when(p.created)), element('td', p.kind), element('td', p.method),
        element('td', (p.kind === 'refund' ? '\u2212' : '') + usd(p.amount)), element('td', p.status));
      const extra = element('td');
      if (p.url && p.status === 'Awaiting payment') {
        const a = element('a', 'Link'); a.href = p.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; extra.append(a);
      } else if (p.status === 'Failed' && p.detail) extra.textContent = p.detail;
      tr.append(extra);
      body.append(tr);
    }
    table.append(body);
    panel.append(table);
  }
  card.append(panel);

  const log = element('details', undefined, 'history');
  log.append(element('summary', `History (${row.history.length}) \u00b7 Emails (${row.emails.length})`));
  const items = element('ul');
  for (const entry of row.history) items.append(element('li', `${when(entry.at)} \u00b7 ${entry.actor} \u00b7 ${entry.action}${entry.detail ? ' \u00b7 ' + entry.detail : ''}`));
  for (const mail of row.emails) items.append(element('li', `${when(mail.at)} \u00b7 email ${mail.kind} to ${mail.recipient} \u00b7 ${mail.status}`));
  log.append(items);
  card.append(log);
  return card;
}

let pending = false;
// Avoid wiping out something staff are typing; reload once they leave the field.
const busy = () => list.contains(document.activeElement) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName);
list.addEventListener('focusout', () => setTimeout(() => { if (pending && !busy()) load(); }, 0));

async function load(force = false) {
  if (!force && busy()) { pending = true; return; }
  pending = false;
  refresh.disabled = true;
  try {
    const res = await fetch('/api/staff/requests');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    const open = new Set([...list.querySelectorAll('details[open]')].map(node => node.closest('.request-card').dataset.id + node.className));
    const statuses = new Map([...list.querySelectorAll('.request-card')].map(node => [node.dataset.id, node.querySelector('[role=status]')?.textContent]));
    list.replaceChildren(...data.requests.map(row => {
      const card = render(row);
      for (const d of card.querySelectorAll('details')) if (open.has(row.id + d.className)) d.open = true;
      const s = card.querySelector('[role=status]');
      if (s && statuses.get(row.id)) s.textContent = statuses.get(row.id);
      return card;
    }));
    message.textContent = (data.requests.length ? data.requests.length + ' request(s), newest first.' : 'No booking requests yet.') +
      ' Signed in as ' + data.user + '.' + (data.square ? '' : ' Square is not configured: payments are disabled.');
  } catch (error) {
    message.textContent = error.message;
  } finally {
    refresh.disabled = false;
  }
}

function connect() {
  const events = new EventSource('/api/staff/events');
  events.addEventListener('open', () => { live.textContent = 'Live updates on'; live.dataset.on = 'true'; });
  events.addEventListener('change', () => load());
  events.addEventListener('error', () => { live.textContent = 'Reconnecting\u2026'; live.dataset.on = 'false'; });
}

refresh.addEventListener('click', () => load(true));
load().then(connect);
setInterval(() => load(), 120000);

// ---- Editable Pricing & Rates panel ----
const pricingForm = document.querySelector('#pricing-form');
const pricingStatus = document.querySelector('#pricing-status');
const pricingPanel = document.querySelector('#pricing-panel');
let loadedPricing = null;

function dollarField(labelText, path, centsVal, step = '0.01') {
  const label = element('label', labelText);
  const input = element('input');
  Object.assign(input, {type: 'number', step, min: '0', value: (centsVal / 100).toFixed(step === '1' ? 0 : 2)});
  input.dataset.path = path;
  input.dataset.scale = '100';
  label.append(input);
  return label;
}
function pctField(labelText, path, rateVal) {
  const label = element('label', labelText);
  const input = element('input');
  Object.assign(input, {type: 'number', step: '1', min: '0', max: '100', value: Math.round(rateVal * 100)});
  input.dataset.path = path;
  input.dataset.scale = '0.01';
  label.append(input);
  return label;
}
function renderPricingEditor(p) {
  loadedPricing = p;
  pricingForm.replaceChildren();
  const top = element('div', undefined, 'pricing-grid');
  top.append(
    pctField('Deposit (%) across all services', 'depositRate', p.depositRate),
    dollarField('Escalade pkg upgrade ($/hr)', 'escaladeHourlyUpgrade', p.escaladeHourlyUpgrade),
    dollarField('Photography only ($/hr)', 'photographyHourly', p.photographyHourly),
    dollarField('Child safety seat ($)', 'extras.childSeat', p.extras.childSeat),
    dollarField('Meet-and-greet ($)', 'extras.meetAndGreet', p.extras.meetAndGreet)
  );
  pricingForm.append(top);
  for (const [id, v] of Object.entries(p.vehicles)) {
    const sec = element('div', undefined, 'pricing-section');
    sec.append(element('h4', id));
    const g = element('div', undefined, 'pricing-grid');
    g.append(
      dollarField('Base fare ($)', `vehicles.${id}.base`, v.base),
      dollarField('Per mile ($)', `vehicles.${id}.perMile`, v.perMile),
      dollarField('Per minute ($)', `vehicles.${id}.perMinute`, v.perMinute),
      dollarField('Minimum fare ($)', `vehicles.${id}.minFare`, v.minFare),
      dollarField('Hourly rate ($)', `vehicles.${id}.hourly`, v.hourly),
      dollarField('Additional stop ($)', `vehicles.${id}.extraStop`, v.extraStop),
      dollarField('Extra wait ($/min)', `vehicles.${id}.waitPerMin`, v.waitPerMin)
    );
    sec.append(g);
    pricingForm.append(sec);
  }
  const airSec = element('div', undefined, 'pricing-section');
  airSec.append(element('h4', 'Airport minimums'));
  const ag = element('div', undefined, 'pricing-grid');
  for (const [code, vals] of Object.entries(p.airportMinimums)) {
    for (const [id, cents] of Object.entries(vals)) {
      ag.append(dollarField(`${code} · ${id.includes('Escalade') ? 'Escalade' : 'Suburban'} ($)`, `airportMinimums.${code}.${id}`, cents));
    }
  }
  airSec.append(ag);
  pricingForm.append(airSec);
  const surSec = element('div', undefined, 'pricing-section');
  surSec.append(element('h4', 'Peak & holiday surcharges (highest % applies)'));
  const sg = element('div', undefined, 'pricing-grid');
  sg.append(
    pctField('Morning rush 6–9 AM (%)', 'surcharges.morningRush', p.surcharges.morningRush),
    pctField('Evening rush 3–7 PM (%)', 'surcharges.eveningRush', p.surcharges.eveningRush),
    pctField('Late night 11 PM–5 AM (%)', 'surcharges.lateNight', p.surcharges.lateNight),
    pctField('Major holidays (%)', 'surcharges.majorHoliday', p.surcharges.majorHoliday),
    pctField('Same-day within 4 hrs (%)', 'surcharges.sameDay', p.surcharges.sameDay)
  );
  surSec.append(sg);
  pricingForm.append(surSec);
  const pkgSec = element('div', undefined, 'pricing-section');
  pkgSec.append(element('h4', 'Photography & transportation packages'));
  const pg = element('div', undefined, 'pricing-grid');
  for (const [name, pkg] of Object.entries(p.packages)) {
    pg.append(dollarField(`${name} (${pkg.hours}h SUV + ${pkg.photoHours}h photo)`, `packages.${name}.price`, pkg.price));
  }
  pkgSec.append(pg);
  pricingForm.append(pkgSec);
  const save = element('button', 'Save rates', 'button small');
  save.type = 'submit';
  pricingForm.append(save);
}

pricingPanel?.addEventListener('toggle', async () => {
  if (!pricingPanel.open || loadedPricing) return;
  pricingStatus.textContent = 'Loading rates…';
  try {
    const res = await fetch('/api/staff/pricing');
    if (!res.ok) throw new Error('Could not load rates.');
    renderPricingEditor(await res.json());
    pricingStatus.textContent = '';
  } catch (e) { pricingStatus.textContent = e.message; }
});

pricingForm?.addEventListener('submit', async event => {
  event.preventDefault();
  pricingStatus.textContent = 'Saving…';
  const next = structuredClone(loadedPricing);
  for (const input of pricingForm.querySelectorAll('[data-path]')) {
    const parts = input.dataset.path.split('.');
    const scale = Number(input.dataset.scale);
    let obj = next;
    for (let i = 0; i < parts.length - 1; i++) obj = obj[parts[i]];
    obj[parts[parts.length - 1]] = scale === 100 ? Math.round(Number(input.value) * 100) : Number(input.value) * scale;
  }
  try {
    const res = await fetch('/api/staff/pricing', {
      method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(next)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not save.');
    renderPricingEditor(data);
    pricingStatus.textContent = 'Rates saved. Live booking quotes now use these numbers.';
  } catch (e) { pricingStatus.textContent = e.message; }
});
