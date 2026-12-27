#!/usr/bin/env node
/**
 * Orto server (formerly ZenOS): your personal workspace on a server you run.
 * One SQLite file (records, users, sessions) + a folder of uploaded blobs, zero npm dependencies.
 * Requires Node >= 22.5 (built-in node:sqlite).
 *
 * The server never sees plaintext of private collections: clients encrypt (AES-GCM) before PUT.
 * Only the `posts` collection (public blog) is stored and served in clear.
 *
 * Backup: node server.js backup <folder>  (database + uploads; restore by stopping the server and using the folder as ORTO_DATA).
 * Env: PORT (8787), HOST (127.0.0.1), ORTO_DATA (./data), ORTO_WEB (./web),
 *      ORTO_REGISTRATION=open|closed (open), ORTO_MAX_UPLOAD bytes (200MB), ORTO_QUOTA bytes per user (5GB)
 *      ORTO_DEMO=1 turns on a public demo account (demo / demo) that is wiped and refilled with random fake data every
 *      ORTO_DEMO_HOURS (3) hours; sharing, the public blog and password change are off for it.
 *      ORTO_ADMIN_PASS (min 8 chars) turns on the admin panel at /admin: settings (registration, upload size, quota) edited
 *      from the browser and saved in the database (they override the env values), user list/removal, backups. Off when unset.
 *      ORTO_MODELS (<data>/models) is the folder served at /models/* (optional on-device add-ons, see scripts/install-gist.mjs).
 *      Pages: / the web app, /about the project landing page, /app the web app (same URLs as the hosted site), /admin the admin panel.
 *      (the old ZENOS_* names still work)
 */
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Orto, deriveKeys } from './orto.js';
import { seedDemo } from './demo.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const NAME = /^[a-z0-9][a-z0-9_.-]{1,31}$/;
const SEG = /^[\w.:-]{1,128}$/;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.mjs': 'text/javascript; charset=utf-8' };

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// Pure SQLite last-write-wins sync helpers for server-to-server sync (/api/sync, remote-sync)
const SYNC_COLLS = ['vault', 'projects', 'calendar', 'tasks', 'bookmarks', 'contacts', 'secrets', 'feeds', 'files', 'shares']; // encrypted ones; public `posts` are not replicated
const rowKey = (r) => `${r.coll}:${r.soul}`;
const wrapForDb = (data) => {
  if (typeof data === 'string' && data.startsWith('{')) {
    try {
      const o = JSON.parse(data);
      if (o && typeof o === 'object' && !Array.isArray(o)) return data;
    } catch (_) {}
  }
  return JSON.stringify({ data: String(data ?? ''), encrypted: true });
};
const hasTombstones = (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tombstones'").get();
function exportState(db, userId) {
  const ph = SYNC_COLLS.map(() => '?').join(','), records = {};
  for (const r of db.prepare(`SELECT coll, soul, data, updated_at FROM records WHERE user_id = ? AND coll IN (${ph})`).all(userId, ...SYNC_COLLS))
    records[rowKey(r)] = { data: r.data, updated_at: r.updated_at, deleted: false };
  if (hasTombstones(db)) for (const t of db.prepare(`SELECT coll, soul, updated_at FROM tombstones WHERE user_id = ? AND coll IN (${ph})`).all(userId, ...SYNC_COLLS))
    records[rowKey(t)] ??= { data: '', updated_at: t.updated_at, deleted: true };
  return { records };
}
function applyState(db, userId, vault) {
  const get = db.prepare('SELECT updated_at FROM records WHERE user_id = ? AND coll = ? AND soul = ?');
  const put = db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, coll, soul) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at');
  const del = db.prepare('DELETE FROM records WHERE user_id = ? AND coll = ? AND soul = ?');
  const withTombs = hasTombstones(db);
  const getTomb = withTombs ? db.prepare('SELECT updated_at FROM tombstones WHERE user_id = ? AND coll = ? AND soul = ?') : null;
  const putTomb = withTombs ? db.prepare('INSERT INTO tombstones VALUES (?, ?, ?, ?) ON CONFLICT (user_id, coll, soul) DO UPDATE SET updated_at = excluded.updated_at') : null;
  const delTomb = withTombs ? db.prepare('DELETE FROM tombstones WHERE user_id = ? AND coll = ? AND soul = ?') : null;
  let n = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [k, r] of Object.entries(vault.records || {})) {
      const i = k.indexOf(':');
      if (i <= 0) continue;
      const coll = k.slice(0, i), soul = k.slice(i + 1);
      if (!SYNC_COLLS.includes(coll)) continue;
      const cur = get.get(userId, coll, soul);
      const curTomb = getTomb ? getTomb.get(userId, coll, soul) : null;
      const curTs = Math.max(cur ? cur.updated_at : -1, curTomb ? curTomb.updated_at : -1);
      if (curTs >= r.updated_at) continue;
      if (r.deleted) {
        del.run(userId, coll, soul);
        if (putTomb) putTomb.run(userId, coll, soul, r.updated_at);
      } else {
        put.run(userId, coll, soul, wrapForDb(r.data), r.updated_at);
        if (delTomb) delTomb.run(userId, coll, soul);
      }
      n++;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }
  return n;
}

// TOTP (RFC 6238: HMAC-SHA1, 30 s steps, 6 digits), for two-factor sign-in
const OTP_REQUIRED = 'Two-factor code required';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32 = (buf) => [...buf].map(b => b.toString(2).padStart(8, '0')).join('').match(/.{1,5}/g).map(x => B32[parseInt(x.padEnd(5, '0'), 2)]).join('');
const unb32 = (s) => Buffer.from(([...s.toUpperCase().replace(/=+$/, '')].map(c => B32.indexOf(c).toString(2).padStart(5, '0')).join('').match(/.{8}/g) || []).map(x => parseInt(x, 2)));
export function totp(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', unb32(secret)).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}
/** The step `code` belongs to (previous, current or next, and later than `last`), or 0. */
const totpStep = (secret, code, last) => {
  const now = Math.floor(Date.now() / 30e3);
  for (const s of [now - 1, now, now + 1]) if (s > last && crypto.timingSafeEqual(Buffer.from(totp(secret, s)), Buffer.from(code))) return s;
  return 0;
};

async function readBody(req, limit) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new HttpError(413, 'Payload too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}
async function readJson(req, limit = 8e6) {
  const raw = (await readBody(req, limit)).toString() || '{}';
  try { const v = JSON.parse(raw); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch (_) {}
  throw new HttpError(400, 'Body must be a JSON object');
}

// settings come from ORTO_*; the old ZENOS_* names still work
const settings = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('ZENOS_')).map(([k, v]) => ['ORTO_' + k.slice(6), v])), ...process.env };

// ── Feeds ──────────────────────────────────────────────────────────────────────────────────────────────────
// Reader: browsers cannot fetch other sites' feeds (CORS), so a logged-in user asks the server to fetch one (GET /api/feed?url=).
// The server only relays the XML; it is parsed in the browser. Private/loopback addresses are refused (SSRF), checked at connect time.
const isPrivateIp = (ip) => {
  const m = /^::(?:ffff:(?:0:)?)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const h = /^::(?:ffff:(?:0:)?)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip); // URL() turns ::ffff:127.0.0.1 into ::ffff:7f00:1
  if (m) ip = m[1]; else if (h) { const n = ((parseInt(h[1], 16) << 16) | parseInt(h[2], 16)) >>> 0; ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'); }
  if (net.isIPv6(ip)) return /^(::1?$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|ff[0-9a-f]{2}:)/i.test(ip);
  return /^(0\.|10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|2(2[4-9]|[3-5]\d)\.)/.test(ip);
};
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch (_) { throw new HttpError(400, 'Bad URL encoding'); } };
const posNum = (v, fallback) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : fallback; };
function pipeFile(file, res, opts) {
  const s = fs.createReadStream(file, opts);
  const cleanup = () => s.destroy();
  res.on('close', cleanup);
  s.on('error', () => {
    res.off('close', cleanup);
    if (!res.headersSent) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Not found' })); }
    else res.destroy();
  });
  s.pipe(res);
}
function fetchFeed(target, { allowPrivate = false, hops = 3, maxBytes = 2e6, timeout = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(target); } catch (_) { return reject(new HttpError(400, 'Bad feed URL')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new HttpError(400, 'Only http(s) feeds'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && net.isIP(host) && isPrivateIp(host)) return reject(new HttpError(400, 'Private addresses are not allowed'));
    const lookup = (h, o, cb) => dns.lookup(h, o, (err, addr, fam) => {
      if (err) return cb(err);
      const list = Array.isArray(addr) ? addr : [{ address: addr, family: fam }];
      if (!allowPrivate && list.some((x) => isPrivateIp(x.address))) return cb(new Error('Private addresses are not allowed'));
      cb(null, addr, fam);
    });
    let settled = false;
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(deadline); fn(v); } };
    const req = (u.protocol === 'https:' ? https : http).get(u, { lookup, timeout, headers: { 'User-Agent': 'Orto feed reader', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5' } }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        if (!hops) return finish(reject, new HttpError(502, 'Too many redirects'));
        let nextUrl;
        try { nextUrl = new URL(r.headers.location, u).href; } catch (_) { return finish(reject, new HttpError(502, 'Bad feed redirect')); }
        clearTimeout(deadline); settled = true;
        return fetchFeed(nextUrl, { allowPrivate, hops: hops - 1, maxBytes, timeout }).then(resolve, reject);
      }
      if (r.statusCode !== 200) { r.resume(); return finish(reject, new HttpError(502, 'Feed answered ' + r.statusCode)); }
      const chunks = []; let n = 0;
      r.on('data', (d) => { n += d.length; if (n > maxBytes) { req.destroy(); finish(reject, new HttpError(502, 'Feed is too big')); } else chunks.push(d); });
      r.on('end', () => finish(resolve, Buffer.concat(chunks)));
      r.on('error', () => finish(reject, new HttpError(502, 'Could not read the feed')));
    });
    const deadline = setTimeout(() => { req.destroy(); finish(reject, new HttpError(504, 'The feed took too long')); }, timeout);
    req.on('timeout', () => { req.destroy(); finish(reject, new HttpError(504, 'The feed took too long')); });
    req.on('error', (e) => finish(reject, e instanceof HttpError ? e : new HttpError(502, /private/i.test(e.message) ? 'Private addresses are not allowed' : 'Could not reach the feed')));
  });
}
const xmlEsc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const cdata = (t) => '<![CDATA[' + String(t).replace(/\]\]>/g, ']]]]><![CDATA[>') + ']]>';

export function createServer(opts = {}) {
  const env = settings;
  const dataDir = path.resolve(opts.dataDir || env.ORTO_DATA || path.join(process.cwd(), 'data'));
  const webDir = path.resolve(opts.webDir || env.ORTO_WEB || path.join(here, 'web'));
  const defaults = {
    registration: String(opts.registration ?? env.ORTO_REGISTRATION ?? 'open').trim().toLowerCase() || 'open',
    maxUpload: posNum(opts.maxUpload ?? env.ORTO_MAX_UPLOAD, 200 * 1024 * 1024),
    quota: posNum(opts.quota ?? env.ORTO_QUOTA, 5 * 1024 ** 3)
  };
  const adminPass = String(opts.adminPass || env.ORTO_ADMIN_PASS || '');
  const adminOn = adminPass.length >= 8;
  const demoOn = opts.demo ?? !['', '0', 'false', undefined].includes(env.ORTO_DEMO);
  const demoHours = posNum(opts.demoHours ?? env.ORTO_DEMO_HOURS, 3);
  const DEMO = { user: 'demo', pass: 'demo', quota: 10 * 1024 ** 2, recordBytes: 2 * 1024 ** 2, maxRecords: 1000, maxFiles: 40 };
  const modelsDir = path.resolve(opts.modelsDir || env.ORTO_MODELS || path.join(dataDir, 'models')); // optional add-ons, served at /models/*
  const feedsPrivate = opts.feedsPrivate ?? ['1', 'true'].includes(env.ORTO_FEEDS_PRIVATE); // let the feed reader reach private addresses (LAN feeds)
  const publicUrl = opts.publicUrl || env.ORTO_PUBLIC_URL || ''; // base of the links in the blog's RSS feed; default: the Host of the request
  const filesDir = path.join(dataDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  // unfinished chunked uploads (see /files/begin) older than a day
  for (const d of fs.readdirSync(filesDir)) {
    try { for (const f of fs.readdirSync(path.join(filesDir, d))) { const p = path.join(filesDir, d, f); if ((f.endsWith('.part') || f.includes('.tmp.')) && Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { force: true }); } } catch (_) { }
  }

  // zenos.db is the file name from before the rename: keep using it if that is what is on disk
  const dbFile = ['orto.db', 'zenos.db'].map(f => path.join(dataDir, f)).find(f => fs.existsSync(f)) || path.join(dataDir, 'orto.db');
  const db = new DatabaseSync(dbFile);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, auth_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS records (user_id INTEGER NOT NULL REFERENCES users(id), coll TEXT NOT NULL, soul TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, coll, soul));
    CREATE TABLE IF NOT EXISTS tombstones (user_id INTEGER NOT NULL REFERENCES users(id), coll TEXT NOT NULL, soul TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, coll, soul));
    CREATE TABLE IF NOT EXISTS files (user_id INTEGER NOT NULL REFERENCES users(id), id TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (user_id, id));
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), file_id TEXT, data TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS members (space_id INTEGER NOT NULL REFERENCES users(id), user_id INTEGER NOT NULL REFERENCES users(id), role TEXT NOT NULL, status TEXT NOT NULL, wrapped TEXT NOT NULL, invited_by INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY (space_id, user_id));
    CREATE TABLE IF NOT EXISTS space_links (token TEXT PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES users(id), role TEXT NOT NULL, created_at INTEGER NOT NULL);
  `);
  // A shared space is a pseudo-user (name "~<hex>", which no login can have): its records and files reuse every per-user query. Members hold the space key, wrapped for their own public key.
  for (const col of ['pub', 'priv']) try { db.exec(`ALTER TABLE users ADD COLUMN ${col} TEXT`); } catch (_) { } // pub: ECDH public key, priv: private key sealed with the user's own key
  // two-factor sign-in: totp = base32 secret (the server must read it to check codes), totp_step = last accepted step (no replay), totp_recovery = JSON of sha256 of unused recovery codes
  for (const col of ['totp TEXT', 'totp_pending TEXT', 'totp_step INTEGER', 'totp_recovery TEXT']) try { db.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch (_) { }
  db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
  // settings saved from the admin panel win over the env defaults
  const cfg = { ...defaults };
  const dbOverrides = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) {
    if (!(r.key in cfg)) continue;
    const val = r.key === 'registration' ? String(r.value).trim().toLowerCase() : Number(r.value);
    cfg[r.key] = val;
    if (val !== defaults[r.key]) dbOverrides[r.key] = { db: val, env: defaults[r.key] };
  }
  const q = {
    userByName: db.prepare('SELECT * FROM users WHERE name = ?'),
    addUser: db.prepare('INSERT INTO users (name, auth_hash, created_at) VALUES (?, ?, ?)'),
    addSession: db.prepare('INSERT INTO sessions VALUES (?, ?, ?)'),
    session: db.prepare('SELECT s.user_id, s.expires, s.token_hash, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'),
    list: db.prepare('SELECT soul, data, updated_at FROM records WHERE user_id = ? AND coll = ?'),
    souls: db.prepare('SELECT soul FROM records WHERE user_id = ? AND coll = ?'),
    get: db.prepare('SELECT soul, data, updated_at FROM records WHERE user_id = ? AND coll = ? AND soul = ?'),
    put: db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, coll, soul) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'),
    del: db.prepare('DELETE FROM records WHERE user_id = ? AND coll = ? AND soul = ?'),
    putTombstone: db.prepare('INSERT INTO tombstones VALUES (?, ?, ?, ?) ON CONFLICT (user_id, coll, soul) DO UPDATE SET updated_at = excluded.updated_at'),
    delTombstone: db.prepare('DELETE FROM tombstones WHERE user_id = ? AND coll = ? AND soul = ?'),
    addFile: db.prepare('INSERT INTO files VALUES (?, ?, ?)'),
    file: db.prepare('SELECT size FROM files WHERE user_id = ? AND id = ?'),
    delFile: db.prepare('DELETE FROM files WHERE user_id = ? AND id = ?'),
    setFileSize: db.prepare('UPDATE files SET size = ? WHERE user_id = ? AND id = ?'),
    addShare: db.prepare('INSERT INTO shares VALUES (?, ?, ?, ?, ?)'),
    share: db.prepare('SELECT user_id, file_id, data FROM shares WHERE id = ?'),
    delShare: db.prepare('DELETE FROM shares WHERE id = ? AND user_id = ?'),
    setAuth: db.prepare('UPDATE users SET auth_hash = ? WHERE id = ?'),
    setTotp: db.prepare('UPDATE users SET totp = ?, totp_pending = ?, totp_step = ?, totp_recovery = ? WHERE id = ?'),
    setTotpStep: db.prepare('UPDATE users SET totp_step = ? WHERE id = ?'),
    setRecovery: db.prepare('UPDATE users SET totp_recovery = ? WHERE id = ?'),
    dropSessions: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
    used: db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE user_id = ?'),
    setKeys: db.prepare('UPDATE users SET pub = ?, priv = ? WHERE id = ?'),
    mySpaces: db.prepare('SELECT m.space_id AS id, m.role, m.status, m.wrapped, m.created_at AS createdAt, (SELECT name FROM users WHERE id = m.invited_by) AS invitedBy FROM members m WHERE m.user_id = ? ORDER BY m.created_at'),
    member: db.prepare('SELECT role, status FROM members WHERE space_id = ? AND user_id = ?'),
    members: db.prepare('SELECT u.name, m.role, m.status, u.pub FROM members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ? ORDER BY m.created_at'),
    memberIds: db.prepare('SELECT user_id FROM members WHERE space_id = ?'),
    addMember: db.prepare('INSERT INTO members VALUES (?, ?, ?, ?, ?, ?, ?)'),
    setMember: db.prepare('UPDATE members SET role = COALESCE(?, role), wrapped = COALESCE(?, wrapped), status = COALESCE(?, status) WHERE space_id = ? AND user_id = ?'),
    delMember: db.prepare('DELETE FROM members WHERE space_id = ? AND user_id = ?'),
    ownedSpaces: db.prepare("SELECT COUNT(*) AS n FROM members WHERE user_id = ? AND role = 'owner'"),
    recordCount: db.prepare('SELECT COUNT(*) AS n FROM records WHERE user_id = ?'),
    recordBytes: db.prepare('SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS n FROM records WHERE user_id = ? AND NOT (coll = ? AND soul = ?)'),
    fileCount: db.prepare('SELECT COUNT(*) AS n FROM files WHERE user_id = ?'),
    addLink: db.prepare('INSERT INTO space_links VALUES (?, ?, ?, ?)'),
    links: db.prepare('SELECT token, role, created_at AS createdAt FROM space_links WHERE space_id = ?'),
    link: db.prepare('SELECT space_id, role FROM space_links WHERE token = ?'),
    delLink: db.prepare('DELETE FROM space_links WHERE token = ? AND space_id = ?')
  };

  // The demo password is public: once the demo is turned off, the account it left behind must not stay open (and without the demo limits).
  const closedDemo = demoOn ? null : db.prepare("SELECT value FROM settings WHERE key = 'demo_auth'").get()?.value;
  if (closedDemo) db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE auth_hash = ?)').run(closedDemo);

  const toRecord = (r) => ({ soul: r.soul, ...JSON.parse(r.data), updatedAt: r.updated_at });
  // A whole collection as a JSON array, read row by row at the client's pace and never parsed: its size cannot exhaust the memory.
  function* listJson(uid, coll) {
    let buf = '[', sep = '';
    for (const { soul } of q.souls.all(uid, coll)) {
      const r = q.get.get(uid, coll, soul);
      if (!r) continue; // deleted meanwhile
      const fields = r.data.trim().slice(1, -1).trim();
      buf += `${sep}{"soul":${JSON.stringify(soul)}${fields && ',' + fields},"updatedAt":${r.updated_at}}`; sep = ',';
      if (buf.length > 65536) { yield buf; buf = ''; }
    }
    yield buf + ']';
  }
  const sendList = (res, uid, coll) => {
    const gen = listJson(uid, coll);
    const first = gen.next();
    if (first.done) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 2 });
      return void res.end('[]');
    }
    const second = gen.next();
    if (second.done) {
      const buf = Buffer.from(first.value);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
      return void res.end(buf);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    function* rest() { yield first.value; yield second.value; yield* gen; }
    return pipeline(Readable.from(rest(), { highWaterMark: 1 }), res).catch((e) => { if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw e; });
  };
  const listeners = new Map(); // user_id -> Set<ServerResponse>
  const emit = (uid, evt) => {
    const set = listeners.get(uid); if (!set) return;
    const msg = 'data: ' + JSON.stringify(evt) + '\n\n';
    for (const res of set) {
      if (res.writableEnded || res.destroyed) { set.delete(res); continue; }
      try { res.write(msg); } catch (_) { set.delete(res); }
    }
    if (!set.size) listeners.delete(uid);
  };
  const closeListeners = (uid, pred = null) => {
    const set = listeners.get(uid); if (!set) return;
    for (const r of [...set]) {
      if (pred && !pred(r)) continue;
      set.delete(r);
      try { r.end(); } catch (_) {}
    }
    if (!set.size) listeners.delete(uid);
  };
  /** End every session of a user (but `keep`, a token hash) and its open live streams, those on shared spaces included. */
  const signOut = (uid, keep = '') => {
    q.dropSessions.run(uid, keep);
    for (const id of [...listeners.keys()]) closeListeners(id, (r) => r._actorId === uid && r._session !== keep);
  };

  // ponytail: in-memory login throttle, resets on restart; put a reverse proxy rate limit in front for more
  const fails = new Map();
  const throttled = (key) => {
    const f = fails.get(key);
    if (!f) return false;
    if (f.until <= Date.now()) { fails.delete(key); return false; }
    return f.n >= 10;
  };
  const failed = (key) => {
    const now = Date.now();
    if (fails.size > 1024) for (const [k, v] of fails) if (v.until <= now) fails.delete(k);
    const prev = fails.get(key);
    const f = prev && prev.until > now ? prev : { n: 0 };
    f.n++; f.until = now + 15 * 60e3; fails.set(key, f);
  };
  const uploadLocks = new Map();
  const withUploadLock = (key, fn) => {
    const prev = uploadLocks.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    uploadLocks.set(key, tail);
    return run.finally(() => { if (uploadLocks.get(key) === tail) uploadLocks.delete(key); });
  };
  const pendingPartStats = (uid) => {
    const dir = path.join(filesDir, String(uid));
    let bytes = 0, count = 0;
    try {
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.part')) { count++; bytes += fs.statSync(path.join(dir, f)).size; }
    } catch (_) {}
    return { bytes, count };
  };

  function authed(req) {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '');
    const s = t && q.session.get(sha(t));
    if (!s || s.expires < Date.now()) throw new HttpError(401, 'Unauthorized');
    return s;
  }
  // A 6-digit code (this, previous or next 30 s step, never one already used) or one unused recovery code, which is then spent.
  const useOtp = (user, otp) => {
    const code = String(otp || '').replace(/\s/g, '').toLowerCase();
    if (/^\d{6}$/.test(code)) {
      const step = totpStep(user.totp, code, user.totp_step || 0);
      if (step) q.setTotpStep.run(step, user.id);
      return !!step;
    }
    const left = JSON.parse(user.totp_recovery || '[]'), i = left.indexOf(sha(code));
    if (!code || i < 0) return false;
    left.splice(i, 1);
    q.setRecovery.run(JSON.stringify(left), user.id);
    return true;
  };
  const passOk = (user, auth) => typeof auth === 'string' && crypto.timingSafeEqual(Buffer.from(sha(sha(auth))), Buffer.from(sha(user.auth_hash)));
  const newSession = (uid) => {
    const token = crypto.randomBytes(32).toString('hex');
    q.addSession.run(sha(token), uid, Date.now() + 30 * 864e5);
    return token;
  };

  // Stream the request body to disk (new file, or replace `id` in place). Written to a temp file first so a failed upload never damages the old blob.
  async function saveUpload(u, req, id = null) {
    const old = id && q.file.get(u.user_id, id);
    const cl = Number(req.headers['content-length'] || 0);
    if (cl > cfg.maxUpload) throw new HttpError(413, 'File too large');
    const limit = demoOn && u.name === DEMO.user ? DEMO.quota : cfg.quota;
    const used = q.used.get(u.user_id).n + pendingPartStats(u.user_id).bytes - (old ? old.size : 0);
    if (used + cl > limit) throw new HttpError(413, 'Storage quota exceeded');
    id = id || crypto.randomBytes(12).toString('hex');
    const dir = path.join(filesDir, String(u.user_id));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, id), tmp = file + '.tmp.' + crypto.randomBytes(4).toString('hex'), out = fs.createWriteStream(tmp);
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > cfg.maxUpload || used + size > limit) throw new HttpError(413, 'File too large');
        if (!out.write(chunk)) await once(out, 'drain');
      }
      out.end(); await once(out, 'finish');
      return await withUploadLock(`${u.user_id}:${id}`, () => {
        const curUsed = q.used.get(u.user_id).n + pendingPartStats(u.user_id).bytes - (old ? old.size : 0);
        if (curUsed + size > limit) throw new HttpError(413, 'Storage quota exceeded');
        if (old && !q.file.get(u.user_id, id)) throw new HttpError(404, 'Not found');
        fs.renameSync(tmp, file);
        if (old) q.setFileSize.run(size, u.user_id, id); else q.addFile.run(u.user_id, id, size);
        return { id, size };
      });
    } catch (e) { out.destroy(); fs.rmSync(tmp, { force: true }); throw e; }
  }
  // Everything of a space (or, for removeUser, of one user) goes; a space's pseudo-user row last, after its members and links.
  function dropSpace(sid) {
    db.exec('BEGIN');
    try {
      for (const t of ['records', 'tombstones', 'shares', 'files']) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(sid);
      for (const t of ['members', 'space_links']) db.prepare(`DELETE FROM ${t} WHERE space_id = ?`).run(sid);
      db.prepare('DELETE FROM users WHERE id = ?').run(sid);
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
    fs.rmSync(path.join(filesDir, String(sid)), { recursive: true, force: true });
    closeListeners(sid);
  }
  const dropFile = (uid, id) => { q.delFile.run(uid, id); fs.rmSync(path.join(filesDir, String(uid), id), { force: true }); };

  // Admin panel API: separate in-memory bearer tokens (12 h), never a user session
  const adminTokens = new Map();
  async function admin(req, json, b, c, d) {
    if (!adminOn) throw new HttpError(404, 'Admin panel is off: set ORTO_ADMIN_PASS (min 8 chars)');
    const now = Date.now();
    if (adminTokens.size > 64) for (const [k, expAt] of adminTokens) if (expAt < now) adminTokens.delete(k);
    if (b === 'login' && req.method === 'POST') {
      const { pass } = await readJson(req, 1e4);
      const key = req.socket.remoteAddress + '|admin';
      if (throttled(key)) throw new HttpError(429, 'Too many attempts, try again later');
      if (typeof pass !== 'string' || !crypto.timingSafeEqual(Buffer.from(sha(pass)), Buffer.from(sha(adminPass)))) { failed(key); throw new HttpError(401, 'Wrong admin password'); }
      fails.delete(key);
      const token = crypto.randomBytes(32).toString('hex');
      adminTokens.set(sha(token), now + 12 * 36e5);
      return json(200, { token });
    }
    const tkHash = sha((req.headers.authorization || '').replace(/^Bearer /, ''));
    const exp = adminTokens.get(tkHash);
    if (!exp || exp < now) { adminTokens.delete(tkHash); throw new HttpError(401, 'Unauthorized'); }

    if (b === 'settings') {
      if (req.method === 'PUT') { // {key: value} sets, {key: null} goes back to the env default
        const body = await readJson(req, 1e4);
        for (const [k, v] of Object.entries(body)) {
          if (!(k in defaults)) throw new HttpError(400, 'Unknown setting: ' + k);
          if (v !== null && (k === 'registration' ? !['open', 'closed'].includes(v) : !(Number.isFinite(v) && v >= 1))) throw new HttpError(400, 'Bad value for ' + k);
        }
        for (const [k, v] of Object.entries(body)) {
          if (v === null) { db.prepare('DELETE FROM settings WHERE key = ?').run(k); cfg[k] = defaults[k]; delete dbOverrides[k]; }
          else {
            db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, String(v));
            cfg[k] = v;
            if (v !== defaults[k]) dbOverrides[k] = { db: v, env: defaults[k] };
            else delete dbOverrides[k];
          }
        }
      }
      return json(200, { settings: cfg, defaults, demo: demoOn, dataDir });
    }
    if (b === 'users' && !c && req.method === 'GET') {
      return json(200, db.prepare(`SELECT u.name, u.created_at AS createdAt,
        (SELECT COUNT(*) FROM records WHERE user_id = u.id) AS records,
        (SELECT COUNT(*) FROM files WHERE user_id = u.id) AS files,
        (SELECT COALESCE(SUM(size), 0) FROM files WHERE user_id = u.id) AS bytes,
        (SELECT COUNT(*) FROM sessions WHERE user_id = u.id AND expires > ?) AS sessions
        FROM users u WHERE u.name NOT LIKE '~%' ORDER BY u.id`).all(Date.now()));
    }
    if (b === 'users' && c) {
      const targetName = String(c).toLowerCase();
      const user = q.userByName.get(targetName);
      if (!user || user.name.startsWith('~')) throw new HttpError(404, 'Unknown user');
      if (d === 'logout' && req.method === 'POST') { signOut(user.id); return json(200, { name: targetName, loggedOut: true }); }
      if (!d && req.method === 'DELETE') { // data is end-to-end encrypted: there is no password reset, only removal
        const owned = db.prepare("SELECT space_id FROM members WHERE user_id = ? AND role = 'owner'").all(user.id);
        for (const m of owned) dropSpace(m.space_id); // the spaces they own go with them
        db.exec('BEGIN');
        try {
          for (const t of ['records', 'tombstones', 'shares', 'files', 'sessions', 'members']) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(user.id);
          db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
          db.exec('COMMIT');
        } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
        fs.rmSync(path.join(filesDir, String(user.id)), { recursive: true, force: true });
        signOut(user.id);
        return json(200, { name: targetName, deleted: true });
      }
    }
    if (b === 'backup' && req.method === 'POST') {
      const out = path.join(dataDir, 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
      return json(200, { path: server.backup(out) });
    }
    throw new HttpError(404, 'Not found');
  }

  async function api(req, res, url) {
    let parts = url.pathname.split('/').slice(2).map(safeDecode); // after /api
    let [a, b, c] = parts;
    const json = (status, body) => {
      const buf = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': buf.length });
      res.end(buf);
    };
    for (const p of parts) if (!SEG.test(p)) throw new HttpError(400, 'Bad path');

    if (a === 'health') return json(200, { ok: true, name: 'orto' });

    if (a === 'config') return json(200, { registration: cfg.registration, maxUpload: cfg.maxUpload, ...(demoOn && { demo: { user: DEMO.user, pass: DEMO.pass, hours: demoHours } }) });

    if ((a === 'register' || a === 'login') && req.method === 'POST') {
      const { name: raw, auth, otp } = await readJson(req, 1e4);
      const name = String(raw || '').trim().toLowerCase();
      if (!NAME.test(name)) throw new HttpError(400, 'Username: 2-32 chars, a-z 0-9 _ . -');
      if (typeof auth !== 'string' || auth.length < 32 || auth.length > 128) throw new HttpError(400, 'Bad auth key');
      const key = req.socket.remoteAddress + '|' + name;
      if (throttled(key)) throw new HttpError(429, 'Too many attempts, try again later');
      const hash = sha(auth);
      if (a === 'register') {
        if (cfg.registration !== 'open') throw new HttpError(403, 'Registration is closed');
        try { q.addUser.run(name, hash, Date.now()); } catch (_) { throw new HttpError(409, 'Username taken'); }
      }
      const user = q.userByName.get(name);
      if (user && user.auth_hash === closedDemo) throw new HttpError(403, 'The demo is off');
      if (!user) { failed(key); throw new HttpError(404, 'Unknown user'); }
      const ok = crypto.timingSafeEqual(Buffer.from(sha(hash)), Buffer.from(sha(user.auth_hash)));
      if (!ok) { failed(key); throw new HttpError(401, 'Wrong username or password'); }
      if (user.totp && !otp) throw new HttpError(401, OTP_REQUIRED);
      if (user.totp && !useOtp(user, otp)) { failed(key); throw new HttpError(401, 'Wrong two-factor code'); }
      fails.delete(key);
      return json(200, { token: newSession(user.id), name });
    }

    // public: author handle + published posts
    if (a === 'u') {
      const user = q.userByName.get(String(b || '').toLowerCase());
      if (!user) throw new HttpError(404, 'Unknown user');
      if (!c) return json(200, { name: user.name, pub: user.pub || null }); // pub: public key to invite this user to a shared space
      if (c === 'posts') return sendList(res, user.id, 'posts');
      throw new HttpError(404, 'Not found');
    }

    // public share: the server only holds ciphertext, the key lives in the link's #fragment
    if (a === 's' && b && req.method === 'GET') {
      const sh = /^[a-f0-9]{32}$/.test(b) && q.share.get(b);
      if (!sh) throw new HttpError(404, 'Not found');
      if (!sh.file_id) return json(200, { data: sh.data });
      const file = path.join(filesDir, String(sh.user_id), sh.file_id);
      if (!fs.existsSync(file)) throw new HttpError(404, 'Not found');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(file).size });
      return void pipeFile(file, res);
    }

    if (a === 'admin') return admin(req, json, b, c, parts[3]);

    let u = authed(req);
    const actorId = u.user_id, session = u.token_hash;

    const isDemo = demoOn && u.name === DEMO.user;
    if (isDemo) { // the demo account is public: no sharing, no public posts, no password change, bounded size
      const off = (a === 'password') || (a === 'sync' && req.method !== 'GET') || (a === '2fa') || (a === 'feed') || (a === 'sp') || (a === 'keys' && req.method !== 'GET') || (a === 's' && req.method !== 'GET') || (a === 'c' && b?.toLowerCase() === 'posts' && req.method !== 'GET');
      const full = a === 'files' && ((req.method === 'POST' && !b) || b === 'begin') && (q.fileCount.get(u.user_id).n + pendingPartStats(u.user_id).count) >= DEMO.maxFiles;
      if (off || full) throw new HttpError(403, 'Not available in the demo');
    }

    if (a === 'sync') { // server-to-server sync (desktop <-> VPS): the whole encrypted state out, a last-write-wins merge in
      if (req.method === 'GET') return json(200, exportState(db, u.user_id));
      if (req.method === 'POST') {
        const { records } = await readJson(req, 256e6), now = Date.now() + 864e5; // a clock a day ahead at most: a bad stamp cannot pin a record forever
        if (!records || typeof records !== 'object') throw new HttpError(400, 'records required');
        const ok = Object.fromEntries(Object.entries(records).filter(([k, r]) => k.length <= 300 && r && Number.isFinite(r.updated_at) && r.updated_at <= now && (r.deleted === true || (typeof r.data === 'string' && r.data.startsWith('{')))));
        return json(200, { applied: applyState(db, u.user_id, { records: ok }) });
      }
      throw new HttpError(405, 'Method not allowed');
    }

    if (a === 'keys') { // the user's ECDH key pair for shared spaces: public in clear, private sealed with their own key (created by the client at login)
      const me = q.userByName.get(u.name);
      if (req.method === 'GET') return json(200, { pub: me.pub || null, priv: me.priv || null });
      if (req.method === 'POST') {
        const { pub, priv } = await readJson(req, 16384);
        if (typeof pub !== 'string' || typeof priv !== 'string' || !priv.startsWith('e1.') || pub.length > 2500 || priv.length > 8000) throw new HttpError(400, 'Bad keys');
        const isPqUpgrade = me.pub && !me.pub.startsWith('pq1.') && pub.startsWith('pq1.' + me.pub + '.') && pub.split('.').length === 3;
        if (me.pub && me.pub !== pub && !isPqUpgrade) throw new HttpError(409, 'Keys already set'); // the P-256 key never changes; only 1-way pq1 upgrade is allowed
        q.setKeys.run(pub, priv, me.id);
        return json(200, { ok: true });
      }
    }

    // Shared spaces: a space is a set of collections and files under its own key, handed to members wrapped for their public key.
    // Roles: owner (everything), editor (read + write), viewer (read). The server enforces roles; it never sees a key.
    if (a === 'sp') {
      const ROLES = ['editor', 'viewer'], wrapOk = (w) => typeof w === 'string' && (w.startsWith('w1.') || w.startsWith('w2.')) && w.length < 6000;
      const poke = (uid) => emit(uid, { coll: '_spaces' });
      if (!b) {
        if (req.method === 'GET') return json(200, q.mySpaces.all(u.user_id));
        if (req.method === 'POST') {
          const { wrapped } = await readJson(req, 1e4);
          if (!wrapOk(wrapped)) throw new HttpError(400, 'Bad key');
          if (q.ownedSpaces.get(u.user_id).n >= 20) throw new HttpError(403, 'Too many spaces');
          const name = '~' + crypto.randomBytes(8).toString('hex');
          q.addUser.run(name, sha(crypto.randomBytes(32).toString('hex')), Date.now());
          const sid = q.userByName.get(name).id;
          q.addMember.run(sid, u.user_id, 'owner', 'active', wrapped, u.user_id, Date.now());
          return json(200, { id: sid });
        }
      }
      if (b === 'join' && c && req.method === 'POST') { // a registered user opens an invite link: the role is the link's, the key came in its #fragment
        const { wrapped } = await readJson(req, 1e4);
        const l = /^[a-f0-9]{32}$/.test(c) && q.link.get(c);
        if (!l) throw new HttpError(404, 'This link was revoked or never existed');
        if (!wrapOk(wrapped)) throw new HttpError(400, 'Bad key');
        const cur = q.member.get(l.space_id, u.user_id);
        if (cur?.status === 'active') return json(200, { id: l.space_id, role: cur.role });
        if (cur) q.setMember.run(l.role, wrapped, 'active', l.space_id, u.user_id);
        else q.addMember.run(l.space_id, u.user_id, l.role, 'active', wrapped, u.user_id, Date.now());
        poke(u.user_id);
        return json(200, { id: l.space_id, role: l.role });
      }
      const sid = /^\d+$/.test(b || '') ? Number(b) : 0, me = sid && q.member.get(sid, u.user_id);
      if (!me) throw new HttpError(404, 'Not found');
      const owner = me.role === 'owner', target = parts[3] && q.userByName.get(String(parts[3]).toLowerCase());
      if (c === 'accept' && req.method === 'POST') {
        if (me.status !== 'pending') throw new HttpError(409, 'Nothing to accept');
        q.setMember.run(null, null, 'active', sid, u.user_id);
        return json(200, { id: sid, role: me.role });
      }
      if (c === 'members' && req.method === 'DELETE' && target && (target.id === u.user_id || owner)) { // decline, leave, or (owner) remove
        const t = q.member.get(sid, target.id);
        if (!t || t.role === 'owner') throw new HttpError(400, 'The owner cannot be removed: delete the space');
        q.delMember.run(sid, target.id);
        closeListeners(sid, (r) => r._actorId === target.id);
        poke(target.id);
        return json(200, { removed: target.name });
      }
      if (me.status !== 'active') throw new HttpError(403, 'Accept the invitation first');
      if (c === 'members' && req.method === 'GET' && !parts[3]) return json(200, q.members.all(sid));
      if (c === 'c' || c === 'files' || c === 'events') { // the data itself: fall through to the normal handlers, acting as the space
        if (me.role === 'viewer' && req.method !== 'GET') throw new HttpError(403, 'Read-only access');
        if (c === 'c' && parts[3] === 'posts') throw new HttpError(400, 'Spaces have no public posts');
        u = { user_id: sid, name: '~' + sid };
        parts = parts.slice(2); [a, b, c] = parts;
      } else {
        if (!owner) throw new HttpError(403, 'Only the owner can do that');
        if (!c && req.method === 'DELETE') { for (const m of q.memberIds.all(sid)) poke(m.user_id); dropSpace(sid); return json(200, { id: sid, deleted: true }); }
        if (c === 'members' && req.method === 'POST') {
          const { user: raw, role, wrapped } = await readJson(req, 1e4), who = q.userByName.get(String(raw || '').trim().toLowerCase());
          if (!who || who.name.startsWith('~')) throw new HttpError(404, 'Unknown user');
          if (!ROLES.includes(role) || !wrapOk(wrapped)) throw new HttpError(400, 'Bad role or key');
          if (q.member.get(sid, who.id)) throw new HttpError(409, 'Already a member');
          q.addMember.run(sid, who.id, role, 'pending', wrapped, u.user_id, Date.now());
          poke(who.id);
          return json(200, { user: who.name, role, status: 'pending' });
        }
        if (c === 'members' && req.method === 'PUT' && target) { // change a role, or hand over a new wrapped key (key rotation)
          const { role, wrapped } = await readJson(req, 1e4), t = q.member.get(sid, target.id);
          if (!t || (role !== undefined && (!ROLES.includes(role) || t.role === 'owner')) || (wrapped !== undefined && !wrapOk(wrapped))) throw new HttpError(400, 'Bad request');
          q.setMember.run(role ?? null, wrapped ?? null, null, sid, target.id);
          poke(target.id);
          return json(200, { user: target.name, role: role ?? t.role });
        }
        if (c === 'links') {
          if (req.method === 'GET') return json(200, q.links.all(sid));
          if (req.method === 'POST') {
            const { role } = await readJson(req, 1e4);
            if (!ROLES.includes(role)) throw new HttpError(400, 'Bad role');
            const token = crypto.randomBytes(16).toString('hex');
            q.addLink.run(token, sid, role, Date.now());
            return json(200, { token, role });
          }
          if (req.method === 'DELETE' && parts[3]) { q.delLink.run(parts[3], sid); return json(200, { token: parts[3], deleted: true }); }
        }
        throw new HttpError(404, 'Not found');
      }
    }

    if (a === 'feed' && req.method === 'GET') { // relay one feed's XML for the reader
      const body = await fetchFeed(url.searchParams.get('url') || '', { allowPrivate: feedsPrivate });
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      return void res.end(body);
    }

    if (a === 'events') { // live updates of the user's own collections (SSE)
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
      res._actorId = actorId; res._session = session;
      res.write(': ok\n\n');
      let set = listeners.get(u.user_id);
      if (!set) listeners.set(u.user_id, set = new Set());
      set.add(res);
      const cleanup = () => {
        clearInterval(beat);
        const s = listeners.get(u.user_id);
        if (s) { s.delete(res); if (!s.size) listeners.delete(u.user_id); }
      };
      const beat = setInterval(() => {
        if (res.writableEnded || res.destroyed) return cleanup();
        try { res.write(': hb\n\n'); } catch (_) { cleanup(); }
      }, 25000);
      beat.unref();
      req.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    if (a === 'c' && b) {
      if (!c) {
        if (req.method === 'GET') return sendList(res, u.user_id, b);
        throw new HttpError(405, 'Method not allowed');
      }
      if (req.method === 'GET') {
        const r = q.get.get(u.user_id, b, c);
        if (!r) throw new HttpError(404, 'Not found');
        return json(200, toRecord(r));
      }
      if (req.method === 'PUT') {
        const body = await readJson(req, isDemo ? DEMO.recordBytes : undefined);
        delete body.soul; delete body.updatedAt;
        const now = Date.now(), data = JSON.stringify(body);
        if (isDemo) { // checked after the body is in, so that parallel requests cannot slip past
          if (!q.get.get(u.user_id, b, c) && q.recordCount.get(u.user_id).n >= DEMO.maxRecords) throw new HttpError(403, 'Not available in the demo');
          if (q.recordBytes.get(u.user_id, b, c).n + Buffer.byteLength(data) > DEMO.recordBytes) throw new HttpError(413, 'Storage quota exceeded');
        }
        q.put.run(u.user_id, b, c, data, now);
        q.delTombstone.run(u.user_id, b, c);
        emit(u.user_id, { coll: b, soul: c, deleted: false, record: { soul: c, ...body, updatedAt: now } });
        return json(200, { soul: c, updatedAt: now });
      }
      if (req.method === 'DELETE') {
        const now = Date.now();
        q.del.run(u.user_id, b, c);
        if (!isDemo) q.putTombstone.run(u.user_id, b, c, now); // the demo never syncs in, and tombstones have no cap
        emit(u.user_id, { coll: b, soul: c, deleted: true });
        return json(200, { soul: c, deleted: true });
      }
    }

    if (a === 'password' && req.method === 'POST') { // the client re-encrypted everything first; this swaps the login secret and signs out every other session
      const { auth, newAuth, check } = await readJson(req, 1e4);
      for (const v of [auth, newAuth]) if (typeof v !== 'string' || v.length < 32 || v.length > 128) throw new HttpError(400, 'Bad auth key');
      const key = req.socket.remoteAddress + '|' + u.name;
      if (throttled(key)) throw new HttpError(429, 'Too many attempts, try again later');
      const user = q.userByName.get(u.name);
      if (!crypto.timingSafeEqual(Buffer.from(sha(sha(auth))), Buffer.from(sha(user.auth_hash)))) { failed(key); throw new HttpError(401, 'Wrong password'); }
      fails.delete(key);
      if (check) return json(200, { ok: true, check: true }); // dry run: lets the client fail before it re-encrypts anything
      q.setAuth.run(sha(newAuth), user.id);
      signOut(user.id, session);
      return json(200, { ok: true });
    }

    if (a === '2fa') { // two-factor sign-in. POST needs the password again: a stolen session alone cannot turn it on or off
      const user = q.userByName.get(u.name);
      if (req.method === 'GET') return json(200, { enabled: !!user.totp, recoveryLeft: JSON.parse(user.totp_recovery || '[]').length });
      if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const { auth, action, otp } = await readJson(req, 1e4);
      const key = req.socket.remoteAddress + '|' + u.name;
      if (throttled(key)) throw new HttpError(429, 'Too many attempts, try again later');
      if (!passOk(user, auth)) { failed(key); throw new HttpError(401, 'Wrong password'); }
      if (action === 'setup') { // new secret, kept aside until a code from it confirms the authenticator has it
        if (user.totp) throw new HttpError(409, 'Two-factor sign-in is already on');
        const secret = b32(crypto.randomBytes(20));
        q.setTotp.run(null, secret, 0, null, user.id);
        return json(200, { secret, uri: `otpauth://totp/Orto:${encodeURIComponent(user.name)}?secret=${secret}&issuer=Orto` });
      }
      if (action === 'enable') {
        const step = user.totp_pending && /^\d{6}$/.test(String(otp || '').trim()) && totpStep(user.totp_pending, String(otp).trim(), 0);
        if (!step) { failed(key); throw new HttpError(400, user.totp_pending ? 'Wrong two-factor code' : 'Run setup first'); }
        const recovery = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex'));
        q.setTotp.run(user.totp_pending, null, step, JSON.stringify(recovery.map(sha)), user.id);
        signOut(user.id, session);
        fails.delete(key);
        return json(200, { enabled: true, recovery });
      }
      if (action === 'disable') {
        if (!user.totp) return json(200, { enabled: false });
        if (!useOtp(user, otp)) { failed(key); throw new HttpError(401, 'Wrong two-factor code'); }
        q.setTotp.run(null, null, null, null, user.id);
        fails.delete(key);
        return json(200, { enabled: false });
      }
      throw new HttpError(400, 'action: setup | enable | disable');
    }

    if (a === 's') {
      if (req.method === 'POST' && !b) { // JSON {data:"e1..."} = text share, raw bytes = file share
        const id = crypto.randomBytes(16).toString('hex');
        if (String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          const { data } = await readJson(req);
          if (typeof data !== 'string' || !data.startsWith('e1.')) throw new HttpError(400, 'data must be ciphertext');
          q.addShare.run(id, u.user_id, null, data, Date.now());
        } else {
          const f = await saveUpload(u, req);
          q.addShare.run(id, u.user_id, f.id, null, Date.now());
        }
        return json(200, { id });
      }
      if (req.method === 'DELETE' && b) {
        const sh = q.share.get(b);
        if (!sh || sh.user_id !== u.user_id) throw new HttpError(404, 'Not found');
        q.delShare.run(b, u.user_id);
        if (sh.file_id) dropFile(u.user_id, sh.file_id);
        return json(200, { id: b, deleted: true });
      }
    }

    // Chunked upload, for big files and playback: begin -> append (X-Offset must equal the bytes stored so far) ... -> finish.
    // The client cuts the file in encrypted chunks (see orto.js uploadFileChunked), so memory stays small on both sides.
    // finish?replace=<id> swaps the new content into an existing file (used to re-encrypt after a password change).
    if (a === 'files' && b === 'begin' && req.method === 'POST') {
      if (pendingPartStats(u.user_id).count >= 16) throw new HttpError(429, 'Too many unfinished uploads');
      const id = crypto.randomBytes(12).toString('hex');
      fs.mkdirSync(path.join(filesDir, String(u.user_id)), { recursive: true });
      fs.writeFileSync(path.join(filesDir, String(u.user_id), id + '.part'), '');
      return json(200, { id });
    }
    if (a === 'files' && /^[a-f0-9]{24}$/.test(b || '') && (c === 'append' || c === 'finish') && ((c === 'append' && req.method === 'PUT') || (c === 'finish' && req.method === 'POST'))) {
      return await withUploadLock(`${u.user_id}:${b}`, async () => {
        const part = path.join(filesDir, String(u.user_id), b + '.part');
        if (!fs.existsSync(part)) throw new HttpError(404, 'Not found');
        const have = fs.statSync(part).size;
        const limit = demoOn && u.name === DEMO.user ? DEMO.quota : cfg.quota;
        if (c === 'append') {
          if (Number(req.headers['x-offset']) !== have) throw new HttpError(409, 'Offset mismatch: ' + have);
          const cl = Number(req.headers['content-length'] || 0);
          const replace = url.searchParams.get('replace');
          const old = replace && /^[a-f0-9]{24}$/.test(replace) ? q.file.get(u.user_id, replace) : null;
          const usedOther = q.used.get(u.user_id).n + Math.max(0, pendingPartStats(u.user_id).bytes - have) - (old ? old.size : 0);
          if (have + cl > cfg.maxUpload || usedOther + have + cl > limit) throw new HttpError(413, have + cl > cfg.maxUpload ? 'File too large' : 'Storage quota exceeded');
          const out = fs.createWriteStream(part, { flags: 'a' });
          let size = have;
          try {
            for await (const chunk of req) {
              size += chunk.length;
              if (size > cfg.maxUpload || usedOther + size > limit) throw new HttpError(413, size > cfg.maxUpload ? 'File too large' : 'Storage quota exceeded');
              if (!out.write(chunk)) await once(out, 'drain');
            }
            out.end(); await once(out, 'finish');
          } catch (e) {
            out.destroy();
            await once(out, 'close').catch(() => {});
            try { fs.truncateSync(part, have); } catch (_) {}
            throw e;
          } // back to the last good size: the client can retry the chunk
          return json(200, { size });
        }
        const size = have, replace = url.searchParams.get('replace');
        if (replace) {
          const old = /^[a-f0-9]{24}$/.test(replace) && q.file.get(u.user_id, replace);
          if (!old) throw new HttpError(404, 'Not found');
          const used = q.used.get(u.user_id).n - old.size;
          if (used + size > limit) throw new HttpError(413, 'Storage quota exceeded');
          const dest = path.join(filesDir, String(u.user_id), replace);
          fs.renameSync(part, dest);
          q.setFileSize.run(size, u.user_id, replace);
          return json(200, { id: replace, size });
        }
        const used = q.used.get(u.user_id).n;
        if (used + size > limit) throw new HttpError(413, 'Storage quota exceeded');
        const dest = path.join(filesDir, String(u.user_id), b);
        fs.renameSync(part, dest);
        try { q.addFile.run(u.user_id, b, size); } catch (e) { fs.rmSync(dest, { force: true }); throw e; }
        return json(200, { id: b, size });
      });
    }

    if (a === 'files') {
      if (req.method === 'POST' && !b) return json(200, await saveUpload(u, req));
      const f = b && q.file.get(u.user_id, b);
      if (!f) throw new HttpError(404, 'Not found');
      if (req.method === 'GET') { // supports one Range: the browser asks for pieces of media, and encrypted chunks are fetched one by one
        const file = path.join(filesDir, String(u.user_id), b), rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (!fs.existsSync(file)) throw new HttpError(404, 'Not found');
        if (rg && (rg[1] || rg[2])) {
          const start = rg[1] === '' ? Math.max(0, f.size - Number(rg[2])) : Number(rg[1]);
          const end = rg[1] === '' || rg[2] === '' ? f.size - 1 : Math.min(Number(rg[2]), f.size - 1);
          if (!(start <= end && start < f.size)) { res.writeHead(416, { 'Content-Type': 'application/json', 'Content-Range': 'bytes */' + f.size }); return res.end(); }
          res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${f.size}`, 'Accept-Ranges': 'bytes' });
          return void pipeFile(file, res, { start, end });
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': f.size, 'Accept-Ranges': 'bytes' });
        return void pipeFile(file, res);
      }
      if (req.method === 'PUT') return json(200, await saveUpload(u, req, b));
      if (req.method === 'DELETE') {
        dropFile(u.user_id, b);
        return json(200, { id: b, deleted: true });
      }
    }
    throw new HttpError(404, 'Not found');
  }

  // /blog/<name>/feed.xml: RSS 2.0 of the public posts (newest 50). Links point at this server (ORTO_PUBLIC_URL, or the Host the request came with).
  function blogFeed(req, res, name) {
    const user = q.userByName.get(name.toLowerCase());
    if (!user || user.name.startsWith('~')) throw new HttpError(404, 'Unknown user');
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').replace(/[^\w.:[\]-]/g, '');
    const rawProto = /^https$/i.test(String(req.headers['x-forwarded-proto'] || '')) ? 'https' : 'http';
    const base = (publicUrl || `${rawProto}://${rawHost || 'localhost'}`).replace(/\/+$/, '');
    const safeUtc = (t) => { const d = new Date(t); return Number.isFinite(d.getTime()) ? d.toUTCString() : new Date(0).toUTCString(); };
    const posts = q.list.all(user.id, 'posts').map(toRecord).filter((p) => !p.deleted && p.title).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 50);
    const home = `${base}/blog/${encodeURIComponent(user.name)}`;
    // hashtags: the Tags field plus every #tag in the text outside code, as in the app and blog.html
    const tagsOf = (p) => {
      const field = (Array.isArray(p.tags) ? p.tags : String(p.tags || '').split(',')).map((t) => String(t).trim().replace(/^#+/, ''));
      const text = String(p.content || '').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').replace(/https?:\/\/\S+/g, '');
      const inText = [...text.matchAll(/(?:^|[\s(])#(\p{L}[\p{L}\p{N}_/-]*)/gu)].map((m) => m[1].replace(/\/+$/, ''));
      return [...new Set([...field, ...inText].map((t) => t.toLowerCase()).filter(Boolean))];
    };
    const para = (t) => String(t || '').split(/\n{2,}/).map((x) => '<p>' + xmlEsc(x.trim()).replace(/\n/g, '<br>') + '</p>').join('');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel>
<title>${xmlEsc(user.name)}</title>
<link>${xmlEsc(home)}</link>
<description>${xmlEsc('Posts by ' + user.name)}</description>
<atom:link href="${xmlEsc(home + '/feed.xml')}" rel="self" type="application/rss+xml"/>
${posts.length ? `<lastBuildDate>${safeUtc(posts[0].createdAt)}</lastBuildDate>` : ''}
${posts.map((p) => {
      const link = `${home}?post=${encodeURIComponent(p.id || p.soul)}`;
      return `<item><title>${xmlEsc(p.title)}</title><link>${xmlEsc(link)}</link><guid isPermaLink="true">${xmlEsc(link)}</guid><pubDate>${safeUtc(p.createdAt)}</pubDate>${tagsOf(p).map((t) => `<category>${xmlEsc(t)}</category>`).join('')}<description>${xmlEsc(String(p.content || '').replace(/\s+/g, ' ').slice(0, 300))}</description><content:encoded>${cdata(para(p.content))}</content:encoded></item>`;
    }).join('\n')}
</channel>
</rss>
`;
    res.writeHead(200, { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'private, max-age=60' });
    res.end(xml);
  }

  function serveStatic(req, res, url) {
    let rel = safeDecode(url.pathname);
    if (rel === '/blog' || rel.startsWith('/blog/')) rel = '/blog.html';
    else if (rel.startsWith('/s/')) rel = '/share.html';
    else if (rel === '/admin') rel = '/admin.html';
    else if (rel === '/about' || rel === '/about/') rel = '/about.html'; // the project landing page
    else if (rel === '/app') rel = '/index.html'; // same URLs as the hosted site: /app is the web app
    else if (rel.startsWith('/app/')) rel = rel.slice(4);
    if (rel.endsWith('/')) rel += 'index.html';
    // /models/* is the models folder (default <data>/models, or ORTO_MODELS): optional add-ons installed by the admin (scripts/install-gist.mjs); nothing else of the data folder is reachable
    const root = rel.startsWith('/models/') ? modelsDir : webDir;
    if (root !== webDir) rel = rel.slice('/models'.length);
    // the SDK and vendored ML-KEM-768 helper live next to this file so the CLI and browser share one copy
    const isRootSdk = (rel === '/orto.js' || rel === '/ml-kem768.js') && root === webDir;
    const file = isRootSdk ? path.join(here, rel.slice(1)) : path.normalize(path.join(root, rel));
    let stat;
    try { stat = fs.statSync(file); } catch (_) {}
    if ((!isRootSdk && !file.startsWith(root + path.sep)) || !stat || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Content-Length': 9 });
      return res.end('Not found');
    }
    const longCache = root !== webDir || rel.startsWith('/vendor/');
    const cacheControl = longCache ? 'public, max-age=86400' : 'no-cache';
    const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
    if (String(req.headers['if-none-match'] || '').split(',').some((t) => t.trim() === etag)) {
      res.writeHead(304, { 'Cache-Control': cacheControl, ETag: etag });
      return void res.end();
    }
    const headers = { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': cacheControl, ETag: etag, 'X-Content-Type-Options': 'nosniff' };
    // the app embeds /models/gist/host.html in a sandboxed iframe (opaque origin, no keys), so only the app's own pages refuse framing
    if (root === webDir) Object.assign(headers, { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
    res.writeHead(200, headers);
    pipeFile(file, res);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*'); // bearer tokens, no cookies: safe to open
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, X-Offset');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    try {
      let url;
      try { url = new URL(req.url, 'http://x'); } catch (_) { throw new HttpError(400, 'Bad URL'); }
      const feed = /^\/blog\/([^/]+)\/feed\.xml$/.exec(url.pathname);
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else if (feed && req.method === 'GET') blogFeed(req, res, safeDecode(feed[1]));
      else serveStatic(req, res, url);
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      if (res.headersSent) return res.end();
      const payload = Buffer.from(JSON.stringify({ error: e.status ? e.message : 'Internal error' }));
      res.writeHead(e.status || 500, { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...(!req.complete && { Connection: 'close' }) });
      res.end(payload);
    }
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on('close', () => db.close());
  // Public demo: wipe the demo account and refill it with random fake data through the normal API (so it is encrypted like real data).
  // Never touches a user named "demo" that has another password: that is a real account.
  if (demoOn) {
    let busy = null;
    const reset = () => busy ||= (async () => {
      const addr = server.address();
      if (!addr) throw new Error('Server is closed');
      const { name, auth } = await deriveKeys(DEMO.user, DEMO.pass);
      let user = q.userByName.get(name);
      if (user && user.auth_hash !== sha(auth)) throw new Error(`a user named "${name}" already exists with another password: not touching it, demo is off`);
      if (!user) { q.addUser.run(name, sha(auth), Date.now()); user = q.userByName.get(name); }
      db.prepare("INSERT OR REPLACE INTO settings VALUES ('demo_auth', ?)").run(user.auth_hash);
      for (const t of ['records', 'tombstones', 'shares', 'files', 'sessions']) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(user.id);
      fs.rmSync(path.join(filesDir, String(user.id)), { recursive: true, force: true });
      const loopHost = net.isIPv6(addr.address) ? (addr.address === '::' ? '127.0.0.1' : `[${addr.address}]`) : (addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address);
      const os = new Orto({ server: `http://${loopHost}:${addr.port}` });
      try { await os.login(DEMO.user, DEMO.pass); return await seedDemo(os, { hours: demoHours }); } finally { os.close(); }
    })().finally(() => { busy = null; });
    server.resetDemo = reset;
    server.once('listening', () => {
      server.demoReady = reset();
      server.demoReady.catch((e) => console.error('demo:', e.message));
      const t = setInterval(() => reset().catch((e) => console.error('demo:', e.message)), demoHours * 36e5);
      t.unref(); server.on('close', () => clearInterval(t));
    });
  }
  // Consistent copy of everything: the database (VACUUM INTO is safe while the server runs) plus the uploads folder.
  // Restore = stop the server and put the copy back as the data folder.
  server.backup = (out) => {
    out = path.resolve(out);
    fs.mkdirSync(out, { recursive: true });
    const copy = path.join(out, 'orto.db');
    if (fs.existsSync(copy)) throw new Error(copy + ' already exists');
    db.prepare('VACUUM INTO ?').run(copy);
    fs.cpSync(filesDir, path.join(out, 'files'), { recursive: true, filter: (f) => !f.endsWith('.part') && !f.includes('.tmp.') });
    return out;
  };
  // Sync with another Orto server (desktop <-> VPS). <data>/remote.json, written by remoteLogin, holds the
  // server URL, the account name, a session and the login secret (it signs in, it cannot decrypt): keep it private.
  const remoteFile = path.join(dataDir, 'remote.json');
  const remoteLogin = async (r, otp) => {
    const res = await fetch(r.server + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: r.name, auth: r.auth, ...(otp && { otp: String(otp) }) }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${r.server}: ${body.error || res.status}`);
    return body.token;
  };
  server.remoteLogin = async (serverUrl, name, password, otp) => {
    const k = await deriveKeys(name, password), r = { server: String(serverUrl).replace(/\/+$/, ''), name: k.name, auth: k.auth };
    if (!/^https:\/\/|^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(r.server)) throw new Error('Server URL must start with https:// (the login secret travels with it)');
    r.token = await remoteLogin(r, otp);
    const local = q.userByName.get(r.name); // same name and password here, so the data decrypts on both sides
    if (!local) q.addUser.run(r.name, sha(r.auth), Date.now());
    else if (!passOk(local, r.auth)) throw new Error(`The local account ${r.name} has another password: use the same one on both servers`);
    fs.writeFileSync(remoteFile, JSON.stringify(r, null, 2), { mode: 0o600 });
    return { server: r.server, name: r.name };
  };
  server.remoteSync = async () => {
    let r;
    try { r = JSON.parse(fs.readFileSync(remoteFile, 'utf8')); } catch (_) { return null; } // not set up
    const user = q.userByName.get(r.name);
    if (!user) throw new Error('Unknown local user ' + r.name + ': run remote-login again');
    const call = async (method, body) => {
      for (let retry = 0; ; retry++) {
        const res = await fetch(r.server + '/api/sync', { method, headers: { authorization: 'Bearer ' + r.token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        if (res.status === 401 && !retry) { // session expired (30 days): sign in again; with two-factor that needs a person
          try { r.token = await remoteLogin(r); } catch (e) { throw new Error(e.message + ' (run remote-login again)'); }
          fs.writeFileSync(remoteFile, JSON.stringify(r, null, 2), { mode: 0o600 });
          continue;
        }
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`${r.server}: ${out.error || res.status}`);
        return out;
      }
    };
    // shortcut: the whole state travels both ways each round; send only rows changed since the last round if accounts grow large
    const pulled = applyState(db, user.id, await call('GET'));
    const { applied: pushed } = await call('POST', exportState(db, user.id));
    return { server: r.server, pulled, pushed };
  };
  server.dataDir = dataDir;
  server.dbOverrides = dbOverrides;

  return server;
}

/** Read a line from the terminal without echoing it (passwords). */
async function askHidden(prompt) {
  const rl = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = (s) => { if (s.includes(prompt)) process.stdout.write(s); }; // shortcut: private readline hook, the usual way to mute it
  try { return await new Promise((ok) => rl.question(prompt, ok)); } finally { rl.close(); process.stdout.write('\n'); }
}

// realpath: npx / npm link start us through a symlink in node_modules/.bin
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  if (/^remote-/.test(process.argv[2] || '')) { // node server.js remote-login <https://server> --user <name> | remote-sync
    const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
    const srv = createServer();
    try {
      if (process.argv[2] === 'remote-login') { // remote-login <https://server> --user <name> [--otp <code>]; password: prompt or ORTO_PASS
        const url = process.argv[3], name = arg('--user');
        if (!url || !name) throw new Error('Usage: remote-login <https://server> --user <name> [--otp <code>]');
        const pass = process.env.ORTO_PASS || await askHidden('Password: ');
        console.log(JSON.stringify(await srv.remoteLogin(url, name, pass, arg('--otp')), null, 2));
      } else if (process.argv[2] === 'remote-sync') {
        console.log(JSON.stringify(await srv.remoteSync() ?? 'Not set up: run remote-login first', null, 2));
      } else throw new Error('Unknown command: ' + process.argv[2]);
    } catch (e) { console.error(e.message); process.exitCode = 1; }
    srv.close(); // closes the database
    process.exit(process.exitCode || 0);
  }
  if (process.argv[2] === 'backup') { // node server.js backup <folder>
    if (!process.argv[3]) { console.error('Usage: node server.js backup <folder>'); process.exit(1); }
    console.log('Backup written to ' + createServer().backup(process.argv[3]));
    process.exit(0);
  }
  const port = Number(process.env.PORT || 8787), host = process.env.HOST || '127.0.0.1';
  const srv = createServer();
  srv.listen(port, host, () => console.log(`Orto server on http://${host}:${port}`));
  const ov = Object.entries(srv.dbOverrides).map(([k, v]) => `${k}=${v.db} (env: ${v.env})`).join(', ');
  if (ov) console.log(`Note: DB settings override env defaults: ${ov} — use /admin > Back to env defaults to reset`);
  if (!(settings.ORTO_ADMIN_PASS || '').length) console.log('Admin panel off (set ORTO_ADMIN_PASS, min 8 chars, to use /admin)');
  if (!['', '0', 'false', undefined].includes(settings.ORTO_DEMO)) console.log('Demo account on: user demo, password demo (reset every ' + (settings.ORTO_DEMO_HOURS || 3) + ' h)');
}
