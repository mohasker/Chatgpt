'use strict';
/* Al Haram invoicing system — self-hosted server (V.1.0.0)
   Zero external dependencies: Node 22 (node:http + node:sqlite).
   Stores the same collections the web app used on claude.ai (invoices, customers, settings, counters,
   users, audit, meta, cheques, templates, config) as JSON documents in one SQLite file.
   Auth: username + password (PBKDF2-SHA256, same hashes as before), HMAC-signed httpOnly cookie. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = process.env.PUBLIC_DIR || path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 8080;
const KEEP_BACKUPS = Number(process.env.KEEP_BACKUPS) || 30;
const TZ_OFFSET_H = 3; // Asia/Qatar, no DST
for (const d of [DATA, path.join(DATA, 'assets'), path.join(DATA, 'backups')]) fs.mkdirSync(d, { recursive: true });

const SECRET = process.env.SESSION_SECRET || (() => {
  const f = path.join(DATA, '.session-secret');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
})();

/* First-start accounts, used only while the database has no users at all.
   INIT_ADMIN_SALT + INIT_ADMIN_HASH set the admin's own password hash and disables the built-in temporary
   accounts, whose passwords are not secret. Without it the built-in accounts apply (local testing only). */
const DEFAULT_USERS = process.env.INIT_ADMIN_HASH
  ? [{ u: 'admin', name: 'CEO', role: 'admin', active: true, mustChange: false, salt: process.env.INIT_ADMIN_SALT, hash: process.env.INIT_ADMIN_HASH }]
  : JSON.parse(fs.readFileSync(path.join(__dirname, 'default-users.json'), 'utf8'));

/* ---------------- database ---------------- */
const db = new DatabaseSync(path.join(DATA, 'alharam.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS docs(col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, updated_by TEXT, PRIMARY KEY(col,id));
CREATE INDEX IF NOT EXISTS docs_seq ON docs(seq);
CREATE INDEX IF NOT EXISTS docs_col ON docs(col, deleted);`);
const q = {
  get: db.prepare('SELECT data, deleted FROM docs WHERE col=? AND id=?'),
  all: db.prepare("SELECT col, id, data FROM docs WHERE deleted=0 AND col<>'audit'"),
  col: db.prepare('SELECT id, data FROM docs WHERE col=? AND deleted=0'),
  since: db.prepare('SELECT col, id, data, deleted, seq FROM docs WHERE seq>? ORDER BY seq LIMIT 3000'),
  maxSeq: db.prepare('SELECT COALESCE(MAX(seq),0) AS s FROM docs'),
  put: db.prepare(`INSERT INTO docs(col,id,data,seq,deleted,updated_at,updated_by) VALUES(?,?,?,?,0,?,?)
    ON CONFLICT(col,id) DO UPDATE SET data=excluded.data, seq=excluded.seq, deleted=0, updated_at=excluded.updated_at, updated_by=excluded.updated_by`),
  del: db.prepare("UPDATE docs SET deleted=1, data='{}', seq=?, updated_at=?, updated_by=? WHERE col=? AND id=?"),
};
let SEQ = q.maxSeq.get().s;
const nowIso = () => new Date().toISOString();
function readDoc(col, id) { const r = q.get.get(col, id); return r && !r.deleted ? JSON.parse(r.data) : null; }
function writeDoc(col, id, data, by) { SEQ += 1; q.put.run(col, id, JSON.stringify(data), SEQ, nowIso(), by || null); return SEQ; }
function deleteDoc(col, id, by) { SEQ += 1; q.del.run(SEQ, nowIso(), by || null, col, id); return SEQ; }

/* ---------------- users & sessions ---------------- */
function getUser(u) {
  u = String(u || '').trim().toLowerCase();
  const d = readDoc('users', u);
  if (d) return { ...d, u };
  if (q.col.all('users').length) return null; // once real users exist, first-start accounts no longer apply
  const b = DEFAULT_USERS.find(x => x.u === u);
  return b ? { ...b } : null;
}
const hashPw = (pw, salt) => crypto.pbkdf2Sync(String(pw), String(salt), 120000, 32, 'sha256').toString('hex');
const b64u = s => Buffer.from(s).toString('base64url');
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
function makeToken(u, role, days) { const body = b64u(JSON.stringify({ u, r: role, e: Date.now() + days * 864e5 })); return body + '.' + sign(body); }
function readSession(req) {
  const m = /(?:^|;\s*)alh_s=([^;]+)/.exec(req.headers.cookie || ''); if (!m) return null;
  const [body, sig] = m[1].split('.'); if (!body || !sig) return null;
  const a = Buffer.from(sign(body)), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let t; try { t = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (e) { return null; }
  if (!t || t.e < Date.now()) return null;
  const user = getUser(t.u);
  if (!user || user.active === false || user.role !== t.r) return null;
  return { u: user.u, name: user.name || user.u, role: user.role, mustChange: !!user.mustChange };
}
function cookie(res, token, days, secure) {
  const parts = [`alh_s=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (secure) parts.push('Secure');
  if (days === 0) parts.push('Max-Age=0'); else if (days) parts.push(`Max-Age=${Math.round(days * 86400)}`);
  res.setHeader('Set-Cookie', parts.join('; '));
}
const fails = new Map(); // ip -> {n, t}
function tooMany(ip) { const f = fails.get(ip); return f && f.n >= 10 && Date.now() - f.t < 15 * 60e3; }
function noteFail(ip) { const f = fails.get(ip); if (!f || Date.now() - f.t > 15 * 60e3) fails.set(ip, { n: 1, t: Date.now() }); else { f.n++; f.t = Date.now(); } }

/* ---------------- leases (number allocation, contract runs) ---------------- */
const leases = new Map();
function acquire(key, holder, ttl) {
  const l = leases.get(key), now = Date.now();
  if (l && l.until > now && l.holder !== holder) return false;
  leases.set(key, { holder, until: now + Math.min(Math.max(Number(ttl) || 6000, 1000), 60000) }); return true;
}

/* ---------------- backups ---------------- */
function exportAll(withUsers) {
  const col = c => q.col.all(c).map(r => ({ ...JSON.parse(r.data), id: r.id }));
  const settings = readDoc('settings', 'main') || {}; delete settings.users;
  const counters = {}; for (const r of q.col.all('counters')) counters[r.id] = JSON.parse(r.data);
  const meta = {}; for (const r of q.col.all('meta')) meta[r.id] = JSON.parse(r.data);
  const out = { app: 'alharam-invoices', version: 3, appVersion: 'V.1.0.0', exportedAt: nowIso(), settings, counters, meta,
    customers: col('customers'), invoices: col('invoices'), lpos: col('lpos'), vouchers: col('vouchers'), bankstmts: col('bankstmts'), recons: col('recons'), cheques: col('cheques'), chequeTemplates: col('templates'),
    chequeConfig: readDoc('config', 'main') };
  out.users = col('users').map(u => { if (!withUsers) { delete u.hash; delete u.salt; } return u; });
  out.counts = { invoices: out.invoices.length, customers: out.customers.length, cheques: out.cheques.length, chequeTemplates: out.chequeTemplates.length };
  return out;
}
function qatarDate(d = new Date()) { return new Date(d.getTime() + TZ_OFFSET_H * 3600e3).toISOString().slice(0, 10); }
function nightlyBackup(force) {
  const dir = path.join(DATA, 'backups'), day = qatarDate();
  const dbFile = path.join(dir, `alharam-${day}.db`), jsonFile = path.join(dir, `alharam-${day}.json.gz`);
  if (!force && fs.existsSync(jsonFile)) return null;
  try { if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile); db.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`); } catch (e) { console.error('backup db', e.message); }
  fs.writeFileSync(jsonFile, zlib.gzipSync(JSON.stringify(exportAll(true))));
  const files = fs.readdirSync(dir).filter(f => /^alharam-\d{4}-\d{2}-\d{2}\.(db|json\.gz)$/.test(f)).sort();
  const days = [...new Set(files.map(f => f.slice(8, 18)))];
  for (const old of days.slice(0, Math.max(0, days.length - KEEP_BACKUPS))) for (const f of files.filter(x => x.includes(old))) fs.unlinkSync(path.join(dir, f));
  console.log('backup written', day);
  return jsonFile;
}
setInterval(() => { const h = (new Date().getUTCHours() + TZ_OFFSET_H) % 24; if (h >= 2) nightlyBackup(false); }, 10 * 60e3);

/* ---------------- http helpers ---------------- */
const ID_RE = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
const COLS = new Set(['hr', 'labor', 'recons', 'vouchers', 'bankstmts', 'lpos', 'invoices', 'customers', 'settings', 'counters', 'users', 'audit', 'meta', 'cheques', 'templates', 'config']);
function send(res, code, obj, headers) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(headers || {}) }); res.end(b); }
const err = (res, code, c, message) => send(res, code, { code: c, message });
function body(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
}
async function json(req) { const b = await body(req, 4 * 1024 * 1024); if (!b.length) return {}; try { return JSON.parse(b.toString('utf8')); } catch (e) { throw Object.assign(new Error('bad json'), { status: 400 }); } }
const strip = (col, d) => { if (col === 'users') { const x = { ...d }; delete x.hash; delete x.salt; return x; } return d; };
const MIME = { '.pdf': 'application/pdf', '.gif': 'image/gif', '.webp': 'image/webp', '.csv': 'text/csv; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css' };
function serveFile(res, file, cache) {
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) return err(res, 404, 'not_found', 'not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache || 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}
function canWrite(s, col, id, data, existing) {
  if (s.role === 'admin') return true;
  if (col === 'settings') return false;
  if (col === 'users') return id === s.u && (!data || ((data.role || existing?.role) === existing?.role && (data.active ?? existing?.active) === existing?.active));
  return true;
}

/* ---------------- routes ---------------- */
async function api(req, res, url, s) {
  const p = url.pathname, m = req.method;
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https');
  if (p === '/api/login' && m === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (tooMany(ip)) return err(res, 429, 'rate_limited', 'محاولات كثيرة — حاول بعد 15 دقيقة');
    const b = await json(req); const user = getUser(b.u);
    if (!user || user.active === false || !user.salt || hashPw(b.p || '', user.salt) !== user.hash) { noteFail(ip); return err(res, 401, 'bad_login', 'اسم المستخدم أو كلمة المرور غير صحيحة'); }
    fails.delete(ip); const days = b.remember ? 30 : 0.5;
    if (!readDoc('users', user.u)) { const keep = { ...user }; delete keep.builtin; writeDoc('users', user.u, keep, user.u); } // persist a first-start account
    cookie(res, makeToken(user.u, user.role, days), b.remember ? days : null, secure);
    writeDoc('audit', 'a' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), { at: nowIso(), u: user.u, role: user.role, action: 'تسجيل دخول', ref: user.u, detail: ip }, user.u);
    return send(res, 200, { u: user.u, name: user.name || user.u, role: user.role, mustChange: !!user.mustChange });
  }
  /* Mailbox intake: a scheduled job (n8n) posts an email that contains an LPO; it becomes a "new" purchase order
     to review. Protected by INTAKE_TOKEN; the same email (messageId) is never added twice. */
  if (p === '/api/intake/lpo' && m === 'POST') {
    const tok = process.env.INTAKE_TOKEN || '';
    const got = String(req.headers['x-intake-token'] || '');
    if (!tok || got.length !== tok.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(tok))) return err(res, 401, 'unauthenticated', 'bad token');
    const b = await json(req); const msgId = String(b.messageId || '').slice(0, 300);
    if (msgId && q.col.all('lpos').some(r => JSON.parse(r.data).email?.messageId === msgId)) return send(res, 200, { duplicate: true });
    const EXT = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }; const atts = [];
    for (const f of (Array.isArray(b.files) ? b.files : []).slice(0, 6)) {
      const type = String(f.type || '').toLowerCase(); if (!EXT[type] || !f.base64) continue;
      const buf = Buffer.from(String(f.base64), 'base64'); if (!buf.length || buf.length > 20 * 1024 * 1024) continue;
      const id = crypto.randomBytes(16).toString('hex') + EXT[type]; fs.writeFileSync(path.join(DATA, 'assets', id), buf);
      atts.push({ id, url: '/_blob/' + id, name: String(f.name || 'file').slice(0, 200), type, size: buf.length, at: nowIso(), by: 'email', source: 'من البريد' });
    }
    const id = 'lpo-' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const rec = { status: 'new', source: 'email', no: String(b.lpoNo || '').slice(0, 80), customerName: '', lines: [], attachments: atts, date: '',
      email: { from: String(b.from || '').slice(0, 200), subject: String(b.subject || '').slice(0, 300), date: String(b.date || ''), messageId: msgId, text: String(b.text || '').slice(0, 5000) },
      receivedAt: nowIso(), createdAt: nowIso(), createdBy: 'email', history: [{ at: nowIso(), by: 'email', action: 'وصل من البريد: ' + String(b.subject || '').slice(0, 120) }] };
    writeDoc('lpos', id, rec, 'email'); return send(res, 200, { id, attachments: atts.length });
  }
  /* Service endpoints for scheduled jobs (QuickBooks posting queue, dashboard summary). Protected by SVC_TOKEN. */
  if (p.startsWith('/api/svc/')) {
    const tok = process.env.SVC_TOKEN || '';
    const got = String(req.headers['x-svc-token'] || '');
    if (!tok || got.length !== tok.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(tok))) return err(res, 401, 'unauthenticated', 'bad token');
    if (p === '/api/svc/qb-queue' && m === 'GET') {
      const L = q.col.all('vouchers').map(r => ({ ...JSON.parse(r.data), id: r.id })).filter(v => v.status === 'approved' && !(v.qb && v.qb.id))
        .map(v => ({ id: v.id, no: v.no, type: v.type, date: v.date, amount: v.amount, party: v.party, desc: v.desc, ref: v.ref, method: v.method, fund: v.fund, accountId: v.accountId, accountName: v.accountName }));
      const settings = readDoc('settings', 'main') || {}; return send(res, 200, { funds: (settings.qb || {}).funds || { bank: '16', cash: '15' }, vouchers: L });
    }
    if (p === '/api/svc/qb-mark' && m === 'POST') {
      const b = await json(req); const v = readDoc('vouchers', String(b.id || '')); if (!v) return err(res, 404, 'not_found', 'voucher');
      if (v.qb && v.qb.id) return send(res, 200, { already: true, qb: v.qb });
      const qb = { id: String(b.qbId || '').slice(0, 40), type: String(b.qbType || '').slice(0, 30), at: nowIso(), by: 'quickbooks-sync' }; if (!qb.id) return err(res, 400, 'invalid_argument', 'qbId');
      const rec = { ...v, qb, history: [...(v.history || []), { at: nowIso(), by: 'quickbooks-sync', action: 'ترحيل إلى QuickBooks' }].slice(-40) };
      writeDoc('vouchers', String(b.id), rec, 'quickbooks-sync'); return send(res, 200, { ok: true });
    }
    if (p === '/api/svc/summary' && m === 'GET') return send(res, 200, readDoc('meta', 'dashboard') || {});
    return err(res, 404, 'not_found', 'unknown endpoint');
  }
  if (p === '/api/logout' && m === 'POST') { cookie(res, '', 0, secure); return send(res, 200, { ok: true }); }
  if (!s) return err(res, 401, 'unauthenticated', 'سجّل الدخول');
  if (p === '/api/me') return send(res, 200, s);
  if (p === '/api/all' && m === 'GET') return send(res, 200, { seq: SEQ, docs: q.all.all().map(r => ({ c: r.col, id: r.id, d: strip(r.col, JSON.parse(r.data)) })) });
  if (p === '/api/changes' && m === 'GET') {
    const since = Number(url.searchParams.get('since')) || 0; const rows = q.since.all(since);
    return send(res, 200, { seq: rows.length ? rows[rows.length - 1].seq : Math.max(since, SEQ), docs: rows.map(r => r.deleted ? { c: r.col, id: r.id, x: 1 } : { c: r.col, id: r.id, d: strip(r.col, JSON.parse(r.data)) }) });
  }
  let mm = p.match(/^\/api\/q\/([a-z]+)$/);
  if (mm && m === 'GET') {
    const col = mm[1]; if (!COLS.has(col)) return err(res, 400, 'invalid_argument', 'collection');
    let rows = q.col.all(col).map(r => ({ id: r.id, d: strip(col, JSON.parse(r.data)) }));
    const order = url.searchParams.get('order'), dir = url.searchParams.get('dir') === 'desc' ? -1 : 1, limit = Math.min(Number(url.searchParams.get('limit')) || 1000, 1000);
    if (order) rows.sort((a, b) => (String(a.d[order] ?? '') < String(b.d[order] ?? '') ? -1 : String(a.d[order] ?? '') > String(b.d[order] ?? '') ? 1 : 0) * dir);
    return send(res, 200, { docs: rows.slice(0, limit) });
  }
  mm = p.match(/^\/api\/doc\/([a-z]+)(?:\/([^/]+))?$/);
  if (mm) {
    const col = mm[1], id = mm[2] ? decodeURIComponent(mm[2]) : null;
    if (!COLS.has(col) || (id && !ID_RE.test(id))) return err(res, 400, 'invalid_argument', 'path');
    if (m === 'GET' && id) { const d = readDoc(col, id); return send(res, 200, { exists: !!d, d: d ? strip(col, d) : null }); }
    if ((m === 'PUT' && id) || (m === 'POST' && !id)) {
      const b = await json(req); let data = b.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return err(res, 400, 'invalid_argument', 'body');
      const docId = id || ('x' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex'));
      const existing = readDoc(col, docId);
      if (!canWrite(s, col, docId, data, existing)) return err(res, 403, 'invalid_argument', 'لا تملك صلاحية تعديل هذه البيانات');
      if (col === 'users') { data = { ...data, u: docId }; if (!data.hash && existing) { data.hash = existing.hash; data.salt = existing.salt; } if (!data.hash) { const b0 = DEFAULT_USERS.find(x => x.u === docId); if (b0) { data.hash = b0.hash; data.salt = b0.salt; } } }
      const seq = writeDoc(col, docId, data, s.u);
      return send(res, 200, { id: docId, seq, d: strip(col, data) });
    }
    if (m === 'DELETE' && id) {
      if (col === 'users' || col === 'settings') { if (s.role !== 'admin') return err(res, 403, 'invalid_argument', 'admin only'); }
      return send(res, 200, { seq: deleteDoc(col, id, s.u) });
    }
  }
  mm = p.match(/^\/api\/lease\/([A-Za-z0-9_\-/]+)$/);
  if (mm && m === 'POST') { const b = await json(req); return send(res, 200, { acquired: acquire(mm[1], s.u + ':' + (b.holder || ''), b.ttlMs) }); }
  if (p === '/api/assets' && m === 'POST') {
    const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'application/pdf': '.pdf', 'text/csv': '.csv', 'text/plain': '.txt' };
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase(); if (!EXT[type]) return err(res, 400, 'unsupported_type', 'نوع الملف غير مدعوم');
    const buf = await body(req, 20 * 1024 * 1024); const id = crypto.randomBytes(16).toString('hex') + EXT[type];
    fs.writeFileSync(path.join(DATA, 'assets', id), buf); return send(res, 200, { id, url: '/_blob/' + id, sizeBytes: buf.length, contentType: type });
  }
  if (s.role === 'admin') {
    if (p === '/api/backup' && m === 'GET') return send(res, 200, exportAll(false), { 'Content-Disposition': `attachment; filename="Alharam-Backup-${qatarDate()}.json"` });
    if (p === '/api/backups' && m === 'GET') { const dir = path.join(DATA, 'backups'); return send(res, 200, { files: fs.readdirSync(dir).filter(f => f.endsWith('.json.gz')).sort().reverse().map(f => ({ name: f, size: fs.statSync(path.join(dir, f)).size })) }); }
    if (p === '/api/backups/now' && m === 'POST') { const f = nightlyBackup(true); return send(res, 200, { name: path.basename(f) }); }
    mm = p.match(/^\/api\/backups\/(alharam-\d{4}-\d{2}-\d{2}\.json\.gz)$/);
    if (mm && m === 'GET') { const f = path.join(DATA, 'backups', mm[1]); if (!fs.existsSync(f)) return err(res, 404, 'not_found', 'no file'); res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${mm[1]}"` }); return fs.createReadStream(f).pipe(res); }
  }
  return err(res, 404, 'not_found', 'unknown endpoint');
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin'); res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, seq: SEQ });
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'alharam') return err(res, 403, 'csrf', 'bad request');
      return await api(req, res, url, readSession(req));
    }
    let mm = url.pathname.match(/^\/_blob\/([a-f0-9]{32}\.(?:jpg|png|webp|gif|pdf|csv|txt))$/);
    if (mm) { if (!readSession(req)) return err(res, 401, 'unauthenticated', 'login'); return serveFile(res, path.join(DATA, 'assets', mm[1]), 'private, max-age=31536000, immutable'); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return err(res, 405, 'method', 'method');
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    if (rel.includes('..') || rel.includes('\0')) return err(res, 400, 'bad', 'path');
    return serveFile(res, path.join(PUBLIC, rel), /\.(png|ico)$/.test(rel) ? 'public, max-age=86400' : 'no-cache');
  } catch (e) {
    if (!res.headersSent) err(res, e.status || 500, e.status ? 'invalid_argument' : 'unavailable', e.status ? e.message : 'server error');
    if (!e.status) console.error(e);
  }
});
if (require.main === module) {
  server.listen(PORT, () => console.log(`Al Haram invoicing server on :${PORT}, data in ${DATA}`));
  setTimeout(() => nightlyBackup(false), 30e3);
}
module.exports = { server, db, writeDoc, readDoc, exportAll, nightlyBackup };
