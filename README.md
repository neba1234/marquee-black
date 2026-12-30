# Marquee Black

Private chauffeur and photography reservation website for Washington, DC, Maryland, and Virginia.

## Run locally

Use Node.js 24 or later. Copy `.env.example` to `.env`, set `CONCIERGE_PASSWORD`, and run `npm start`. Open http://127.0.0.1:3000 for the client site and `/staff` for the dashboard.

| Command | Purpose |
|---|---|
| `npm start` | Run the server (includes the balance reminder & auto-charge scheduler) |
| `npm test` | End-to-end walkthrough with mock Square & email APIs (ride, photo, combined, failed card fallback, webhook, decline, cancel/refund, reschedule, reminders, auto-balance, duplicates, auth, live updates, restarts) |
| `npm run staff -- add <name>` | Add a staff login (prints a generated password). Also `list`, `passwd`, `disable`, `enable` |
| `npm run backup` | Snapshot the database to `BACKUP_DIR` (keeps 30). Safe while running |

## Booking & payment policy

- **Rides** (airport transfer, point-to-point, hourly chauffeur): card saved at request time (not charged), then **paid in full** when staff approve the booking.
- **Photography & combined event packages**: card saved at request time (not charged), **30% deposit** charged when staff approve, and the **remaining 70% balance** is charged automatically **7 days before** the event (a reminder email goes out **3 days before** the due date). Event bookings made within 7 days of the date are charged in full at approval.
- **If a saved card is declined** (or not present): the server creates a Square payment link and emails it to the client automatically.
- **Cancellations**:
  - Rides: full refund with 48+ hours' notice; 75% refunded (25% kept) with 24–48 hours' notice; no refund under 24 hours or for no-shows.
  - Photography & events: full refund with 14+ days' notice; 50% of deposit refunded with 7–13 days' notice; deposit kept under 7 days; no refund under 24 hours or for no-shows.
  - Staff can override the calculated refund (up to the net paid amount) before confirming cancellation.
- **Rescheduling**: one complimentary reschedule with at least 48 hours' notice (rides) or 7 days (events), subject to availability. Staff can override if needed, and overrides are recorded in the audit log.
- **Declining a request**: no charge is made, the saved card is disabled in Square, and the client is notified.

## Hosting

- Build the included `Dockerfile` on any container host with a persistent volume (Render, Fly.io, Railway, a VPS). Mount the volume at `/data`; the database lives at `/data/reservations.sqlite`.
- Set the variables from `.env.example` in the host's secret settings. `PUBLIC_ORIGIN` must be the exact `https://` domain.
- Point your domain at the host and enable its HTTPS certificate. Use `/healthz` as the health check.
- Schedule `node scripts/backup.js` daily (host cron job), and copy backups off the server (e.g. to S3/R2).
- Run only **one** instance. SQLite, the scheduler, and live dashboard updates assume a single server.

## Staff access

Until the first staff account exists, `concierge` + `CONCIERGE_PASSWORD` signs in. After you add an account with `npm run staff -- add <name>`, the shared login stops working. Each person has their own login. `disable` revokes access within one minute. Every approval, charge, payment link, refund, reschedule, status change, and email is recorded in the request's **History**.

The dashboard updates live: new requests, status changes, and Square payments appear without refreshing.

## Email

Set `EMAIL_API_KEY` (Resend), `EMAIL_FROM` (an address on your verified domain), and `EMAIL_TO` (concierge inbox). Staff get an alert with the reference and dashboard link. Set `CLIENT_RECEIPTS=true` to also email the client a "request received, not yet confirmed" receipt. Confirmation, payment link, balance reminder, receipt, cancellation, decline, and reschedule emails are sent automatically and logged on each request.

## Door-to-door distance & routing

By default, the server uses **OpenStreetMap (Nominatim) + OSRM** for real road mileage and drive time with **no API key or credit card required**. Route and address lookups are cached in memory.

If you later want live traffic duration (`duration_in_traffic`) and address autocomplete:

1. In Google Cloud Console, enable **Distance Matrix API** and create a server-side key. Set `GOOGLE_MAPS_API_KEY` in `.env` (Google Maps automatically takes priority when set).
2. (Optional) Enable **Maps JavaScript API** + **Places API** on a referrer-restricted browser key and set `GOOGLE_MAPS_BROWSER_KEY` for address autocomplete on the booking form.
3. Restart `npm start`. Saved bookings store the exact miles, minutes, and routing source for staff review.

## Square setup (saved cards + automatic charges)

1. In the Square Developer Dashboard, copy your **Application ID**, **Access Token**, and **Location ID**. Set:
   - `SQUARE_ENVIRONMENT=sandbox` (switch to `production` for launch)
   - `SQUARE_APPLICATION_ID`
   - `SQUARE_ACCESS_TOKEN`
   - `SQUARE_LOCATION_ID`
   When `SQUARE_APPLICATION_ID`, `SQUARE_ACCESS_TOKEN`, and `SQUARE_LOCATION_ID` are all set, the booking form loads Square's Web Payments SDK card input and requires consent before submitting. Card details go straight to Square and are never stored on this server.
2. In the Square Developer Dashboard → Webhooks, add a subscription to `https://<your-domain>/api/square/webhook` for **payment.created** and **payment.updated**. Copy its signature key into `SQUARE_WEBHOOK_SIGNATURE_KEY`. The URL must match `PUBLIC_ORIGIN + /api/square/webhook` (or set `SQUARE_WEBHOOK_URL`).
3. For launch, switch to `production` credentials and create a production webhook subscription with its own signature key.
