// Manage individual staff logins.
// Usage: npm run staff -- list | add <name> [password] | passwd <name> [password] | disable <name> | enable <name>
import { randomBytes } from 'node:crypto';
import { db, hashPassword, audit } from '../db.js';

const [command, username, given] = process.argv.slice(2);
const valid = name => /^[a-z0-9._-]{2,40}$/.test(name || '');
const password = given || randomBytes(12).toString('base64url');

if (command === 'list') {
  const rows = db.prepare('SELECT username, active, created FROM staff ORDER BY username').all();
  if (!rows.length) console.log('No staff accounts yet. The shared CONCIERGE_PASSWORD login stays active until you add one.');
  for (const row of rows) console.log(`${row.username}\t${row.active ? 'active' : 'disabled'}\t${row.created}`);
} else if (['add', 'passwd'].includes(command) && valid(username)) {
  if (password.length < 12) { console.error('Use a password of at least 12 characters.'); process.exit(1); }
  if (command === 'add') {
    const result = db.prepare('INSERT OR IGNORE INTO staff (username, password, created) VALUES (?, ?, ?)')
      .run(username, hashPassword(password), new Date().toISOString());
    if (!result.changes) { console.error('That username already exists.'); process.exit(1); }
  } else if (!db.prepare('UPDATE staff SET password = ? WHERE username = ?').run(hashPassword(password), username).changes) {
    console.error('No such user.'); process.exit(1);
  }
  audit('admin-cli', null, command === 'add' ? 'Staff account added' : 'Password changed', username);
  console.log(`${username} saved.${given ? '' : ' Password: ' + password}`);
} else if (['disable', 'enable'].includes(command) && valid(username)) {
  const changes = db.prepare('UPDATE staff SET active = ? WHERE username = ?').run(command === 'enable' ? 1 : 0, username).changes;
  if (!changes) { console.error('No such user.'); process.exit(1); }
  audit('admin-cli', null, 'Staff account ' + command + 'd', username);
  console.log(`${username} ${command}d. Takes effect within one minute.`);
} else {
  console.log('Usage: npm run staff -- list | add <name> [password] | passwd <name> [password] | disable <name> | enable <name>\nUsernames: 2-40 lowercase letters, digits, dot, dash or underscore.');
  process.exit(command ? 1 : 0);
}
