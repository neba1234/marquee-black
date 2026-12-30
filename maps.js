// Free door-to-door distance & drive time via OpenStreetMap (Nominatim) + OSRM.
// No API key or credit card required. If GOOGLE_MAPS_API_KEY is later set, Google Maps takes priority.
import { estimateRoute as estimateFallback } from './pricing.js';
import { serviceStart } from './policy.js';

const env = process.env;
const AIRPORT_INFO = {
  DCA: { address: 'Ronald Reagan Washington National Airport (DCA), Arlington, VA 22202', lat: 38.8512, lon: -77.0402 },
  IAD: { address: 'Washington Dulles International Airport (IAD), Dulles, VA 20166', lat: 38.9531, lon: -77.4565 },
  BWI: { address: 'Baltimore/Washington International Thurgood Marshall Airport (BWI), Baltimore, MD 21240', lat: 39.1774, lon: -76.6684 }
};

const geocodeCache = new Map();
const routeCache = new Map();
const GEOCODE_TTL_MS = 24 * 60 * 60 * 1000;
const ROUTE_TTL_MS = 10 * 60 * 1000;
const UA = 'MarqueeBlackWebsite/1.0 (local chauffeur booking)';

export const mapsConfigured = () => true; // OpenStreetMap/OSRM is always ready with no key
export const routeProvider = () => env.GOOGLE_MAPS_API_KEY ? 'google' : 'osrm';

function resolveEndpoints(trip) {
  if (trip.service === 'Airport transfer') {
    const info = AIRPORT_INFO[trip.airport] || { address: trip.airport };
    return trip.direction === 'Arrival'
      ? { origin: info.address, originCoords: info.lat ? info : null, destination: trip.pickup, destCoords: null }
      : { origin: trip.pickup, originCoords: null, destination: info.address, destCoords: info.lat ? info : null };
  }
  return { origin: trip.pickup, originCoords: null, destination: trip.dropoff, destCoords: null };
}

async function geocode(address) {
  const key = address.trim().toLowerCase();
  const cached = geocodeCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const base = env.NOMINATIM_API_BASE || 'https://nominatim.openstreetmap.org';
  const params = new URLSearchParams({ q: address, format: 'json', limit: '1', countrycodes: 'us' });
  const res = await fetch(`${base}/search?${params}`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data) || !data.length) return null;
  const value = { lat: Number(data[0].lat), lon: Number(data[0].lon), label: data[0].display_name };
  geocodeCache.set(key, { value, expires: Date.now() + GEOCODE_TTL_MS });
  if (geocodeCache.size > 500) geocodeCache.delete(geocodeCache.keys().next().value);
  return value;
}

async function osrmRoute(trip, origin, destination, originCoords, destCoords) {
  const [from, to] = await Promise.all([
    originCoords ? Promise.resolve(originCoords) : geocode(origin),
    destCoords ? Promise.resolve(destCoords) : geocode(destination)
  ]);
  if (!from || !to) return null;

  const base = env.OSRM_API_BASE || 'https://router.project-osrm.org';
  const url = `${base}/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
  const data = await res.json();
  const route = data.routes?.[0];
  if (data.code !== 'Ok' || !route) return null;

  const miles = Math.max(0.5, Math.round((route.distance / 1609.344) * 10) / 10);
  const minutes = Math.max(5, Math.round(route.duration / 60));
  return {
    miles,
    minutes,
    origin: from.label || origin,
    destination: to.label || destination,
    source: 'osrm',
    trafficAware: false,
    estimated: false
  };
}

async function googleRoute(trip, origin, destination) {
  const startMs = serviceStart(trip);
  const futureSec = Number.isFinite(startMs) && startMs > Date.now()
    ? Math.floor(startMs / 1000)
    : Math.floor(Date.now() / 1000) + 300;
  const bucketSec = Math.round(futureSec / 900) * 900;
  const base = env.GOOGLE_MAPS_API_BASE || 'https://maps.googleapis.com';
  const params = new URLSearchParams({
    origins: origin, destinations: destination, mode: 'driving', units: 'imperial',
    departure_time: String(bucketSec), traffic_model: 'best_guess', key: env.GOOGLE_MAPS_API_KEY
  });
  const res = await fetch(`${base}/maps/api/distancematrix/json?${params}`, { signal: AbortSignal.timeout(8000) });
  const data = await res.json().catch(() => ({}));
  const el = data.rows?.[0]?.elements?.[0];
  if (!res.ok || data.status !== 'OK' || el?.status !== 'OK') return null;
  const miles = Math.max(0.5, Math.round((el.distance.value / 1609.344) * 10) / 10);
  const trafficSeconds = el.duration_in_traffic?.value;
  const minutes = Math.max(5, Math.round((trafficSeconds || el.duration?.value) / 60));
  return {
    miles, minutes,
    origin: data.origin_addresses?.[0] || origin,
    destination: data.destination_addresses?.[0] || destination,
    source: 'google',
    trafficAware: Boolean(trafficSeconds),
    estimated: false
  };
}

/** Returns { miles, minutes, origin, destination, source: 'google'|'osrm'|'estimate', trafficAware, estimated }. */
export async function lookupRoute(trip) {
  if (!['Airport transfer', 'Point-to-point'].includes(trip.service)) return null;
  const { origin, originCoords, destination, destCoords } = resolveEndpoints(trip);
  if (!origin || !destination) return null;

  const provider = routeProvider();
  const cacheKey = `${provider}|${origin.toLowerCase()}|${destination.toLowerCase()}`;
  const hit = routeCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.value;

  try {
    const result = provider === 'google'
      ? await googleRoute(trip, origin, destination)
      : await osrmRoute(trip, origin, destination, originCoords, destCoords);
    if (result) {
      routeCache.set(cacheKey, { value: result, expires: Date.now() + ROUTE_TTL_MS });
      if (routeCache.size > 500) routeCache.delete(routeCache.keys().next().value);
      return result;
    }
  } catch (error) {
    console.error(`Route lookup (${provider}) failed:`, error.message);
  }

  const est = estimateFallback(trip);
  return { ...est, origin, destination, source: 'estimate', trafficAware: false };
}
