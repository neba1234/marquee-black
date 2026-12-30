// Writes a consistent snapshot of the live database. Safe to run while the server is up.
// Usage: npm run backup [-- <directory>]   (default: BACKUP_DIR or data/backups). Keeps the newest 30.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../db.js';

const dir = process.argv[2] || process.env.BACKUP_DIR || 'data/backups';
mkdirSync(dir, { recursive: true });
const file = join(dir, 'reservations-' + new Date().toISOString().replace(/[:.]/g, '-') + '.sqlite');
db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
const old = readdirSync(dir).filter(name => /^reservations-.*\.sqlite$/.test(name)).sort().slice(0, -30);
for (const name of old) rmSync(join(dir, name));
console.log('Backup written to ' + file);
