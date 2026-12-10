'use strict';
/* Import a backup into the server database.
   Usage: node tools/import.js <backup.json[.gz]> [users.json]
   - backup: the system's backup file (from the old system's "تنزيل نسخة احتياطية كاملة" or this server's backups)
   - users.json (optional): array of user documents {u, name, role, salt, hash, active, mustChange}
   Existing documents with the same id are replaced; nothing else is deleted. */
const fs = require('node:fs');
const zlib = require('node:zlib');
const [, , file, usersFile] = process.argv;
if (!file) { console.error('usage: node tools/import.js <backup.json[.gz]> [users.json]'); process.exit(1); }
process.env.DATA_DIR = process.env.DATA_DIR || require('node:path').join(__dirname, '..', 'data');
const { writeDoc, db } = require('../server.js');
let raw = fs.readFileSync(file); if (file.endsWith('.gz')) raw = zlib.gunzipSync(raw);
const d = JSON.parse(raw.toString('utf8'));
if (d.app !== 'alharam-invoices') { console.error('not an Al Haram backup file'); process.exit(1); }
const ID = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
let n = 0;
db.exec('BEGIN');
const put = (col, rows) => { for (const r of rows || []) { const { id, ...x } = r; if (!ID.test(String(id))) { console.warn('skip id', col, id); continue; } writeDoc(col, id, x, 'import'); n++; } };
put('customers', d.customers); put('invoices', d.invoices); put('lpos', d.lpos); put('vouchers', d.vouchers); put('bankstmts', d.bankstmts); put('recons', d.recons); put('cheques', d.cheques); put('templates', d.chequeTemplates);
if (d.settings) { const s = { ...d.settings }; delete s.users; writeDoc('settings', 'main', s, 'import'); n++; }
for (const [k, v] of Object.entries(d.counters || {})) { writeDoc('counters', k, v, 'import'); n++; }
for (const [k, v] of Object.entries(d.meta || {})) { writeDoc('meta', k, v, 'import'); n++; }
if (d.chequeConfig) { writeDoc('config', 'main', d.chequeConfig, 'import'); n++; }
const users = usersFile ? JSON.parse(fs.readFileSync(usersFile, 'utf8')) : (d.users || []).filter(u => u.hash);
for (const u of users) { const id = String(u.u || u.id).toLowerCase(); const x = { ...u }; delete x.id; x.u = id; writeDoc('users', id, x, 'import'); n++; }
db.exec('COMMIT');
console.log(`imported ${n} documents (${(d.invoices || []).length} invoices, ${(d.customers || []).length} customers, ${(d.cheques || []).length} cheques, ${users.length} users)`);
process.exit(0);
