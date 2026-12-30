// Thin clients for Square and Resend. Base URLs can be overridden for tests.
const env = process.env;

export const squareReady = () => Boolean(env.SQUARE_ACCESS_TOKEN && env.SQUARE_LOCATION_ID &&
  ['sandbox', 'production'].includes(env.SQUARE_ENVIRONMENT));

export async function square(path, body, method = 'POST') {
  const base = env.SQUARE_API_BASE ||
    (env.SQUARE_ENVIRONMENT === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com');
  try {
    const response = await fetch(base + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + env.SQUARE_ACCESS_TOKEN, 'Content-Type': 'application/json',
        'Square-Version': env.SQUARE_VERSION || '2025-01-23'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) console.error('Square', path, response.status, data.errors?.map(error => error.code));
    return {ok: response.ok, status: response.status, data};
  } catch (error) {
    console.error('Square', path, error.message);
    return {ok: false, status: 0, data: {errors: [{code: 'NETWORK', detail: 'Square was unreachable.'}]}};
  }
}

export const squareError = result => result.data?.errors?.[0]?.detail || result.data?.errors?.[0]?.code || 'Square request failed.';

export const emailReady = () => Boolean(env.EMAIL_API_KEY && env.EMAIL_FROM);

/** Returns 'Sent', 'Failed' or 'Email setup required'. */
export async function sendEmail(idempotencyKey, to, subject, text) {
  if (!emailReady() || !to) return 'Email setup required';
  try {
    const response = await fetch((env.EMAIL_API_BASE || 'https://api.resend.com') + '/emails', {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + env.EMAIL_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey},
      body: JSON.stringify({from: env.EMAIL_FROM, to: [to], subject, text, ...(env.EMAIL_TO ? {reply_to: env.EMAIL_TO} : {})}),
      signal: AbortSignal.timeout(8000)
    });
    return response.ok ? 'Sent' : 'Failed';
  } catch {
    return 'Failed';
  }
}
