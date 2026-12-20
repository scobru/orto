/**
 * Orto <-> Freenet sync. SQLite stays the primary store; Freenet is only a replication channel for the
 * (already end-to-end encrypted) rows of `records`. Zero npm dependencies: node:crypto + node:sqlite + the `fdev` CLI
 * (the node's own tool) as transport.
 *
 * Identity (like FreeTunes): a local Ed25519 key made here, exportable/importable as 64 hex chars.
 * The contract (contracts/vault) is addressed by owner pubkey || salt, so the same key on another device finds the same vault.
 *
 * Wire format (must match contracts/vault/src/lib.rs): state and delta are the same plain JSON,
 *   { records: { "<coll>:<soul>": { data, updated_at, deleted, sig, cert: null } }, updated_at }
 * and every record is signed on its own: ed25519 over `orto1|<params hex>|<key>|<updated_at>|<deleted>|<data>`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PUBLIC_BLOG_SALT, toBase58 } from './orto.js';

export { PUBLIC_BLOG_SALT };

const here = path.dirname(fileURLToPath(import.meta.url));
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SYNC_COLLS = ['vault', 'projects', 'calendar', 'tasks', 'bookmarks', 'contacts', 'secrets', 'feeds', 'files', 'shares']; // encrypted ones; public `posts` are not replicated
const WASM = () => {
  if (process.env.ORTO_VAULT_WASM && fs.existsSync(process.env.ORTO_VAULT_WASM)) return process.env.ORTO_VAULT_WASM;
  const p1 = path.join(here, 'contracts', 'orto_vault.wasm');
  if (fs.existsSync(p1)) return p1;
  const p2 = path.join(here, 'contracts', 'vault', 'build', 'freenet', 'orto_vault');
  if (fs.existsSync(p2)) return p2;
  return p1;
};

const keyFromSecret = (hex) => {
  if (!/^[0-9a-f]{64}$/i.test(hex || '')) throw new Error('The key must be 64 hexadecimal characters.');
  const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(hex, 'hex')]), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).subarray(12);
  return { priv, pub };
};

/** Identity file lives next to the database: <data>/freenet-identity.json (keep it private, back it up). */
export function identityFile(dataDir) { return path.join(dataDir, 'freenet-identity.json'); }

export function loadIdentity(dataDir) {
  try { return JSON.parse(fs.readFileSync(identityFile(dataDir), 'utf8')); } catch (_) { return null; }
}
const saveIdentity = (dataDir, id) => fs.writeFileSync(identityFile(dataDir), JSON.stringify(id, null, 2), { mode: 0o600 });

/** Create a new identity, or import one from its 64-hex secret (the same secret on another device = the same vault). */
export function createIdentity(dataDir, secretHex, salt) {
  const secret = (secretHex || crypto.randomBytes(32).toString('hex')).replace(/\s/g, '').toLowerCase();
  const { pub } = keyFromSecret(secret);
  const id = { secret, pub: pub.toString('hex'), salt: salt || crypto.createHash('sha256').update('orto-vault-v1|' + secret).digest().subarray(0, 16).toString('hex'), lastPush: 0, lastPull: 0 };
  saveIdentity(dataDir, id); // salt derived from the secret: importing the key on a new device finds the same contract with no extra data
  return id;
}

// Viso sign-in: id.deleg = { persona, appPath, cert } (what the browser keeps in `orto_viso_session`); the vault then belongs to the persona and `secret` is the app key the cert names (contracts/vault: persona || salt || app path)
const owner = (id) => id.deleg ? id.deleg.persona + '' : id.pub;
const tail = (id) => id.deleg ? Buffer.from(id.deleg.appPath, 'utf8').toString('hex') : '';
export const paramsHex = (id) => owner(id) + id.salt + tail(id);
export const blogParamsHex = (id) => owner(id) + PUBLIC_BLOG_SALT + tail(id);
export const blogKey = (id) => toBase58(Buffer.from(owner(id), 'hex'));

/** Make the stored identity a Viso delegate: `deleg` = { persona (hex), appPath, cert }, the cert must name this app key. */
export function setDelegation(dataDir, id, deleg) {
  if (!/^[0-9a-f]{64}$/i.test(deleg?.persona || '') || typeof deleg.appPath !== 'string' || !deleg.cert) throw new Error('Bad Viso delegation: expected { persona, appPath, cert }');
  if (!String(deleg.cert.challenge || '').startsWith(`wd1.${id.pub}.`)) throw new Error('This Viso delegation names a different app key than the secret in ORTO_FREENET_SYNC');
  deleg = { persona: deleg.persona.toLowerCase(), appPath: deleg.appPath, cert: deleg.cert };
  id.deleg = deleg;
  id.salt = crypto.createHash('sha256').update('orto-vault-v1|viso|' + deleg.persona).digest().subarray(0, 16).toString('hex');
  saveIdentity(dataDir, id);
  return id;
}

/** One record, signed using an already-parsed keypair and hex parameters. */
function signWithKey(priv, pHex, key, data, updated_at, deleted = false, cert = null) {
  const sig = crypto.sign(null, Buffer.from(`orto1|${pHex}|${key}|${updated_at}|${deleted}|${data}`), priv).toString('hex');
  return { data, updated_at, deleted, sig, cert };
}

/** One record, signed for the contract of this identity. */
export function signRecord(id, key, data, updated_at, deleted = false) {
  const { priv } = keyFromSecret(id.secret);
  return signWithKey(priv, paramsHex(id), key, data, updated_at, deleted, id.deleg?.cert ?? null);
}

const rowKey = (r) => `${r.coll}:${r.soul}`;
const MAX_RECORD_DATA_BYTES = 2 * 1024 * 1024;
const vaultable = (key, data, deleted = false) => /^[^\s|\x00-\x1f\x7f]{1,160}$/.test(key) && key.includes(':') && (deleted || (typeof data === 'string' && Buffer.byteLength(data, 'utf8') <= MAX_RECORD_DATA_BYTES));
const unwrapCipher = (raw) => {
  if (typeof raw === 'string' && raw.startsWith('{')) {
    try {
      const o = JSON.parse(raw);
      if (o && typeof o === 'object' && typeof o.data === 'string') return o.data;
    } catch (_) {}
  }
  return String(raw ?? '');
};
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

/** Rows changed after `since` (or differing from `remote`), as a delta of signed records (null when there is nothing to send). */
export function buildDelta(db, id, userId, since = id.lastPush, remote = null) {
  const collPlaceholders = SYNC_COLLS.map(() => '?').join(',');
  const rows = remote
    ? db.prepare(`SELECT coll, soul, data, updated_at FROM records WHERE user_id = ? AND coll IN (${collPlaceholders})`).all(userId, ...SYNC_COLLS)
    : db.prepare(`SELECT coll, soul, data, updated_at FROM records WHERE user_id = ? AND updated_at > ? AND coll IN (${collPlaceholders})`).all(userId, since, ...SYNC_COLLS);
  const tombRows = hasTombstones(db)
    ? (remote
      ? db.prepare(`SELECT coll, soul, updated_at FROM tombstones WHERE user_id = ? AND coll IN (${collPlaceholders})`).all(userId, ...SYNC_COLLS)
      : db.prepare(`SELECT coll, soul, updated_at FROM tombstones WHERE user_id = ? AND updated_at > ? AND coll IN (${collPlaceholders})`).all(userId, since, ...SYNC_COLLS))
    : [];
  const remoteMap = remote?.records || null;
  const entries = [];
  for (const r of rows) {
    const k = rowKey(r);
    const data = unwrapCipher(r.data);
    if (!vaultable(k, data, false)) continue;
    if (remoteMap && remoteMap[k] && r.updated_at <= remoteMap[k].updated_at) continue;
    entries.push({ k, data, updated_at: r.updated_at, deleted: false });
  }
  for (const t of tombRows) {
    const k = rowKey(t);
    if (!vaultable(k, '', true)) continue;
    if (remoteMap && remoteMap[k] && t.updated_at <= remoteMap[k].updated_at) continue;
    entries.push({ k, data: '', updated_at: t.updated_at, deleted: true });
  }
  if (!entries.length) return null;
  const { priv } = keyFromSecret(id.secret);
  const pHex = paramsHex(id);
  const records = Object.fromEntries(entries.map((e) => [e.k, signWithKey(priv, pHex, e.k, e.data, e.updated_at, e.deleted, id.deleg?.cert ?? null)]));
  const ts = Math.max(...entries.map((e) => e.updated_at));
  return { signed: JSON.stringify({ records, updated_at: ts }), ts, count: entries.length };
}

/** Every synced row and deletion of a user, still encrypted, as a state applyState() takes: server-to-server sync (/api/sync). */
export function exportState(db, userId) {
  const ph = SYNC_COLLS.map(() => '?').join(','), records = {};
  for (const r of db.prepare(`SELECT coll, soul, data, updated_at FROM records WHERE user_id = ? AND coll IN (${ph})`).all(userId, ...SYNC_COLLS))
    records[rowKey(r)] = { data: r.data, updated_at: r.updated_at, deleted: false };
  if (hasTombstones(db)) for (const t of db.prepare(`SELECT coll, soul, updated_at FROM tombstones WHERE user_id = ? AND coll IN (${ph})`).all(userId, ...SYNC_COLLS))
    records[rowKey(t)] ??= { data: '', updated_at: t.updated_at, deleted: true };
  return { records };
}

/** Last-write-wins merge of a vault state into SQLite. Returns how many rows were written. */
export function applyState(db, userId, vault) {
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

// ── transport: the node's own CLI ───────────────────────────────────────────────────────────────────────────
function findFdev() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const winFdev = path.join(process.env.LOCALAPPDATA, 'freenet', 'bin', 'fdev.exe');
    if (fs.existsSync(winFdev)) return winFdev;
  }
  return 'fdev';
}
export function fdevNodeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return undefined;
  try {
    const u = new URL(s.includes('://') ? s : `ws://${s}`);
    if (u.protocol === 'http:') u.protocol = 'ws:';
    else if (u.protocol === 'https:') u.protocol = 'wss:';
    if (!u.pathname || u.pathname === '/') u.pathname = '/v1/contract/command';
    u.searchParams.set('encodingProtocol', 'native'); // fdev decodes bincode, node defaults to Flatbuffers without this
    return u.toString();
  } catch (_) {
    return s;
  }
}
const fdev = (args, opts = {}) => {
  const nodeUrl = fdevNodeUrl(process.env.FREENET_NODE_URL || process.env.ORTO_FREENET_NODE);
  const env = nodeUrl ? { ...process.env, FREENET_NODE_URL: nodeUrl } : process.env;
  return execFileSync(findFdev(), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, env, ...opts });
};
const withTmp = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orto-'));
  const tmp = (name, content) => {
    const f = path.join(dir, name);
    if (content !== undefined) fs.writeFileSync(f, content);
    return f;
  };
  try { return fn(tmp); } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
};

/** Public blog posts changed after `since` (or differing from `remote`), signed for the public blog vault contract. */
export function buildBlogDelta(db, id, userId, since = id.lastBlogPush || 0, remote = null) {
  const rows = remote
    ? db.prepare("SELECT soul, data, updated_at FROM records WHERE user_id = ? AND coll = 'posts'").all(userId)
    : db.prepare("SELECT soul, data, updated_at FROM records WHERE user_id = ? AND coll = 'posts' AND updated_at > ?").all(userId, since);
  const tombRows = hasTombstones(db)
    ? (remote
      ? db.prepare("SELECT soul, updated_at FROM tombstones WHERE user_id = ? AND coll = 'posts'").all(userId)
      : db.prepare("SELECT soul, updated_at FROM tombstones WHERE user_id = ? AND coll = 'posts' AND updated_at > ?").all(userId, since))
    : [];
  const remoteMap = remote?.records || null;
  const entries = [];
  for (const r of rows) {
    const k = `posts:${r.soul}`;
    let data = '';
    try {
      const parsed = JSON.parse(String(r.data ?? ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      data = JSON.stringify(parsed);
    } catch (_) { continue; }
    if (!vaultable(k, data, false)) continue;
    if (remoteMap && remoteMap[k] && r.updated_at <= remoteMap[k].updated_at) continue;
    entries.push({ k, data, updated_at: r.updated_at, deleted: false });
  }
  for (const t of tombRows) {
    const k = `posts:${t.soul}`;
    if (!vaultable(k, '', true)) continue;
    if (remoteMap && remoteMap[k] && t.updated_at <= remoteMap[k].updated_at) continue;
    entries.push({ k, data: '', updated_at: t.updated_at, deleted: true });
  }
  if (!entries.length) return null;
  const { priv } = keyFromSecret(id.secret);
  const pHex = blogParamsHex(id);
  const records = Object.fromEntries(entries.map((e) => [e.k, signWithKey(priv, pHex, e.k, e.data, e.updated_at, e.deleted, id.deleg?.cert ?? null)]));
  const ts = Math.max(...entries.map((e) => e.updated_at));
  return { signed: JSON.stringify({ records, updated_at: ts }), ts, count: entries.length };
}

/** Last-write-wins merge of a public blog vault state into SQLite `posts` (and `tombstones`). Returns how many rows were written. */
export function applyBlogState(db, userId, vault) {
  const get = db.prepare("SELECT updated_at FROM records WHERE user_id = ? AND coll = 'posts' AND soul = ?");
  const put = db.prepare("INSERT INTO records VALUES (?, 'posts', ?, ?, ?) ON CONFLICT (user_id, coll, soul) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at");
  const del = db.prepare("DELETE FROM records WHERE user_id = ? AND coll = 'posts' AND soul = ?");
  const withTombs = hasTombstones(db);
  const getTomb = withTombs ? db.prepare("SELECT updated_at FROM tombstones WHERE user_id = ? AND coll = 'posts' AND soul = ?") : null;
  const putTomb = withTombs ? db.prepare("INSERT INTO tombstones VALUES (?, 'posts', ?, ?) ON CONFLICT (user_id, coll, soul) DO UPDATE SET updated_at = excluded.updated_at") : null;
  const delTomb = withTombs ? db.prepare("DELETE FROM tombstones WHERE user_id = ? AND coll = 'posts' AND soul = ?") : null;
  let n = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [k, r] of Object.entries(vault.records || {})) {
      if (!k.startsWith('posts:') || !r) continue;
      const soul = k.slice(6);
      if (!soul) continue;
      const cur = get.get(userId, soul);
      const curTomb = getTomb ? getTomb.get(userId, soul) : null;
      const curTs = Math.max(cur ? cur.updated_at : -1, curTomb ? curTomb.updated_at : -1);
      if (curTs >= r.updated_at) continue;
      if (r.deleted) {
        del.run(userId, soul);
        if (putTomb) putTomb.run(userId, soul, r.updated_at);
      } else {
        let parsed = null;
        try { parsed = JSON.parse(String(r.data ?? '')); } catch (_) { continue; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        put.run(userId, soul, JSON.stringify(parsed), r.updated_at);
        if (delTomb) delTomb.run(userId, soul);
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

/** Instance id (base58) of this identity's vault contract (or public blog contract when `pHex` is passed). */
export function contractId(id, pHex = paramsHex(id)) {
  return withTmp((tmp) => {
    const out = fdev(['execute', 'get-contract-id', '--code', WASM(), '--parameters', tmp('params.bin', Buffer.from(pHex, 'hex'))]);
    const m = out.match(/[1-9A-HJ-NP-Za-km-z]{43,44}/);
    if (!m) throw new Error('Could not read the contract id from fdev: ' + out.trim());
    return m[0];
  });
}

const emptyState = () => JSON.stringify({ records: {}, updated_at: 0 });

export function publish(id, cid, pHex = paramsHex(id)) {
  return withTmp((tmp) => {
    fdev(['execute', 'put', '--code', WASM(), '--parameters', tmp('params.bin', Buffer.from(pHex, 'hex')), 'contract', '--state', tmp('state.json', emptyState())]);
    return cid || contractId(id, pHex);
  });
}

export function fetchVault(id, cid = contractId(id)) {
  return withTmp((tmp) => {
    const out = tmp('get.json');
    fdev(['execute', 'get', cid, '-o', out]);
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  });
}

/** One round: pull what others wrote, then push what changed here (private vault + public blog vault). SQLite is touched only through applyState/applyBlogState. */
export function sync(db, dataDir, userId) {
  const id = loadIdentity(dataDir);
  if (!id) throw new Error('No Freenet identity yet: run `freenet-identity --new` (or `--import <key>`).');
  const cid = contractId(id);
  const res = { pulled: 0, pushed: 0, blogPulled: 0, blogPushed: 0 };
  let exists = true;
  let remoteVault = null;
  try {
    remoteVault = fetchVault(id, cid);
    res.pulled = applyState(db, userId, remoteVault);
  } catch (e) { exists = false; if (!/not found|NotFound/i.test(String(e.stderr || e.message))) throw e; }
  if (!exists) { publish(id, cid); id.lastPush = 0; remoteVault = { records: {}, updated_at: 0 }; } // a new (or re-keyed) vault is empty: send every row
  const d = buildDelta(db, id, userId, id.lastPush, remoteVault);
  if (d) {
    withTmp((tmp) => { fdev(['execute', 'update', cid, tmp('delta.json', d.signed)]); });
    res.pushed = d.count;
    id.lastPush = d.ts;
  }
  const bHex = blogParamsHex(id);
  const blogCid = contractId(id, bHex);
  let blogExists = true;
  let remoteBlog = null;
  try {
    remoteBlog = fetchVault(id, blogCid);
    res.blogPulled = applyBlogState(db, userId, remoteBlog);
  } catch (e) { blogExists = false; if (!/not found|NotFound/i.test(String(e.stderr || e.message))) throw e; }
  const bd = buildBlogDelta(db, id, userId, blogExists ? (id.lastBlogPush || 0) : 0, blogExists ? remoteBlog : { records: {}, updated_at: 0 });
  if (bd) {
    if (!blogExists) { publish(id, blogCid, bHex); id.lastBlogPush = 0; }
    withTmp((tmp) => { fdev(['execute', 'update', blogCid, tmp('blog-delta.json', bd.signed)]); });
    res.blogPushed = bd.count;
    id.lastBlogPush = bd.ts;
  }
  id.lastPull = Date.now();
  saveIdentity(dataDir, id);
  return res;
}
