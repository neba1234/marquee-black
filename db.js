import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const dbPath = process.env.DB_PATH || 'data/reservations.sqlite';
mkdirSync(dirname(dbPath), { recursive: true });
export const db = new DatabaseSync(dbPath);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, created TEXT NOT NULL, trip TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'New', notification TEXT NOT NULL DEFAULT 'Pending'
);
CREATE TABLE IF NOT EXISTS checkouts (
  request_id TEXT PRIMARY KEY, amount INTEGER NOT NULL, url TEXT
);
CREATE TABLE IF NOT EXISTS staff (
  username TEXT PRIMARY KEY, password TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  request_id TEXT, action TEXT NOT NULL, detail TEXT
);
CREATE TABLE IF NOT EXISTS webhook_events (event_id TEXT PRIMARY KEY, received TEXT NOT NULL);`);
for (const column of ['order_id TEXT', 'link_id TEXT', 'payment_id TEXT', 'payment_status TEXT',
  'paid_amount INTEGER', 'refunded_amount INTEGER', 'payment_updated TEXT']) {
  try { db.exec('ALTER TABLE checkouts ADD COLUMN ' + column); } catch { /* already exists */ }
}
db.exec(`CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL, kind TEXT NOT NULL, method TEXT NOT NULL,
  amount INTEGER NOT NULL, status TEXT NOT NULL, square_id TEXT, order_id TEXT, url TEXT, actor TEXT,
  detail TEXT, created TEXT NOT NULL, updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_request ON payments (request_id);
CREATE INDEX IF NOT EXISTS payments_order ON payments (order_id);
CREATE INDEX IF NOT EXISTS payments_square ON payments (square_id);
CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, recipient TEXT, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, updated TEXT NOT NULL
);`);
for (const column of ['receipt TEXT', 'total INTEGER', 'deposit INTEGER', 'due_now INTEGER', 'balance_due TEXT',
  'customer_id TEXT', 'card_id TEXT', 'card_label TEXT', 'consent TEXT', 'reminder_sent TEXT', 'balance_attempted TEXT',
  'reschedules INTEGER NOT NULL DEFAULT 0', 'updated TEXT']) {
  try { db.exec('ALTER TABLE requests ADD COLUMN ' + column); } catch { /* already exists */ }
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + scryptSync(password, salt, 32).toString('hex');
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

export function audit(actor, requestId, action, detail = '') {
  db.prepare('INSERT INTO audit (at, actor, request_id, action, detail) VALUES (?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), actor, requestId, action, detail);
}
