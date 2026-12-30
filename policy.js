// Booking payment and cancellation policy. Amounts are integer cents. Times are epoch milliseconds.
export const CHAUFFEUR = ['Airport transfer', 'Point-to-point', 'Hourly chauffeur'];
export const isChauffeur = service => CHAUFFEUR.includes(service);
export const DEPOSIT_RATE = 0.30; // photography and event packages
export const RIDE_LATE_FEE_RATE = 0.25; // kept on chauffeur cancellations with 24-48 hours' notice
const HOUR = 3600e3, DAY = 24 * HOUR;
export const BALANCE_LEAD = 7 * DAY; // event balance due 7 days before
export const REMINDER_LEAD = 3 * DAY; // reminder 3 days before the balance is due

function zoneOffset(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(ms).map(part => [part.type, part.value]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - ms;
}

/** Service start as an instant, from an Eastern date ("2027-01-31") and time ("18:00"). */
export function serviceStart(trip) {
  const guess = Date.parse(`${trip.date}T${trip.time}:00Z`);
  return guess - zoneOffset(guess - zoneOffset(guess));
}

export const depositFor = total => Math.round(total * DEPOSIT_RATE);

/** What to collect when staff approve a booking at `total`. */
export function paymentPlan(trip, total, now) {
  if (isChauffeur(trip.service)) return {kind: 'full', dueNow: total, deposit: 0, balanceDue: null};
  const deadline = serviceStart(trip) - BALANCE_LEAD;
  if (now >= deadline) return {kind: 'full', dueNow: total, deposit: depositFor(total), balanceDue: null};
  return {kind: 'deposit', dueNow: depositFor(total), deposit: depositFor(total), balanceDue: new Date(deadline).toISOString()};
}

/** Refund owed under the cancellation policy. `net` = amount paid minus amount already refunded. */
export function policyRefund(trip, total, net, now, noShow = false) {
  const hours = (serviceStart(trip) - now) / HOUR;
  let keep, rule;
  if (noShow || hours < 24) { keep = net; rule = noShow ? 'No-show: no refund' : 'Under 24 hours: no refund'; }
  else if (isChauffeur(trip.service)) {
    if (hours >= 48) { keep = 0; rule = '48+ hours: full refund'; }
    else { keep = Math.round(total * RIDE_LATE_FEE_RATE); rule = '24-48 hours: 25% of fare kept'; }
  } else {
    const deposit = depositFor(total);
    if (hours >= 14 * 24) { keep = 0; rule = '14+ days: full refund'; }
    else if (hours >= 7 * 24) { keep = Math.round(deposit / 2); rule = '7-13 days: 50% of deposit refunded'; }
    else { keep = deposit; rule = 'Under 7 days: deposit kept'; }
  }
  return {refund: Math.max(0, net - keep), rule};
}

/** One complimentary reschedule with sufficient notice: 48 hours for rides, 7 days for events. */
export function rescheduleCheck(trip, reschedules, now) {
  if (reschedules >= 1) return 'The complimentary reschedule has already been used.';
  const notice = isChauffeur(trip.service) ? 48 * HOUR : 7 * DAY;
  if (serviceStart(trip) - now < notice) return isChauffeur(trip.service)
    ? 'Rides can be rescheduled with at least 48 hours\u2019 notice.'
    : 'Photography and event bookings can be rescheduled with at least 7 days\u2019 notice.';
  return null;
}
