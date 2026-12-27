/**
 * Orto (formerly ZenOS) client SDK — talks to a self-hosted Orto server (server.js, SQLite + file uploads).
 * Works in Node >= 18 and in browsers: fetch + WebCrypto only, no dependencies.
 *
 * Everything private is AES-GCM encrypted on the client with a key derived from username + password
 * (PBKDF2). The server only stores ciphertext; it authenticates you with a second, independent key
 * derived from the same login, so it can never decrypt your data. Only blog posts are public.
 */

import { ml_kem768 } from './ml-kem768.js';

const env = (globalThis.process && globalThis.process.env) || {};
export const DEFAULT_SERVER = 'https://orto.scobrudot.dev';

/** Normalize a server URL: trims it and drops the trailing slash. '' means same origin (browser). */
export function normalizeServer(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch (_) { throw new Error('Invalid server URL: ' + raw); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Server URL must be http(s): ' + raw);
  return u.origin + u.pathname.replace(/\/$/, '');
}

// base64 without Buffer so it works in browsers too
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b) => { const s = atob(b), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }; // a plain loop: Uint8Array.from with a callback is ~25x slower on the multi-MB cache blob

/** Compatibility no-op (the old build kept a graph cache on disk). */
export function flushStorage() {}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unEnt = (t) => t.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (m, d, h, n) => d ? String.fromCodePoint(+d) : h ? String.fromCodePoint(parseInt(h, 16)) : (ENT[n.toLowerCase()] ?? m));

/**
 * Parse a Netscape bookmarks export (Brave / Chrome / Firefox "Export bookmarks" HTML).
 * Returns [{ url, title, folder, addedAt, tags }]; folder is a "A/B" path, addedAt is ms.
 * Only http(s) URLs are kept (drops javascript:, chrome:, file: ...).
 */
export function parseBookmarksHtml(html) {
  const decode = (t) => unEnt(String(t || '').replace(/<[^>]*>/g, '')).trim();
  const out = [];
  const stack = [];
  let pending = null;
  const re = /<A\b([^>]*)>([\s\S]*?)<\/A>|<H3\b[^>]*>([\s\S]*?)<\/H3>|<(\/?)DL\b[^>]*>/gi;
  for (let m; (m = re.exec(html));) {
    if (m[3] !== undefined) pending = decode(m[3]);
    else if (m[4] !== undefined) {
      if (m[4]) stack.pop();
      else { stack.push(pending); pending = null; }
    } else {
      const href = /\bHREF\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[1]);
      const url = href && decode(href[1] ?? href[2]);
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const added = /\bADD_DATE\s*=\s*(?:"(\d+)"|'(\d+)'|(\d+))/i.exec(m[1]);
      const tags = /\bTAGS\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[1]);
      const addedSec = added && Number(added[1] ?? added[2] ?? added[3]);
      out.push({ url, title: decode(m[2]) || url, folder: stack.filter(Boolean).join('/'), addedAt: addedSec ? addedSec * 1000 : Date.now(), tags: tags ? decode(tags[1] ?? tags[2]).split(',').map(t => t.trim()).filter(Boolean) : [] });
    }
  }
  return out;
}

/**
 * Serialise bookmarks to a Netscape bookmarks HTML file that Brave, Chrome and Firefox can import
 * (the inverse of parseBookmarksHtml). Folders become nested <DL> blocks; tags go in a TAGS attribute.
 */
export function bookmarksToHtml(bookmarks) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const root = { dirs: new Map(), items: [] };
  for (const b of bookmarks) {
    let node = root;
    for (const part of (b.folder || '').split('/').filter(Boolean)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), items: [] });
      node = node.dirs.get(part);
    }
    node.items.push(b);
  }
  const block = (node, pad) => [
    ...Array.from(node.dirs).sort(([a], [b]) => a.localeCompare(b)).flatMap(([name, d]) =>
      [`${pad}<DT><H3>${esc(name)}</H3>`, `${pad}<DL><p>`, ...block(d, pad + '    '), `${pad}</DL><p>`]),
    ...node.items.sort((a, b) => a.addedAt - b.addedAt).map(b =>
      `${pad}<DT><A HREF="${esc(b.url)}" ADD_DATE="${Math.floor((b.addedAt || Date.now()) / 1000)}"${(b.tags || []).length ? ` TAGS="${esc(b.tags.join(','))}"` : ''}>${esc(b.title || b.url)}</A>`)
  ];
  return ['<!DOCTYPE NETSCAPE-Bookmark-file-1>', '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">', '<TITLE>Bookmarks</TITLE>', '<H1>Bookmarks</H1>', '<DL><p>', ...block(root, '    '), '</DL><p>', ''].join('\n');
}

/** vCard 3.0 parsing/export for contacts (Google/Apple/Outlook "export contacts"). Returns [{ name, emails, phones, org, notes, tags }]. */
export function parseVcf(text) {
  const unfold = text.replace(/\r?\n[ \t]/g, '');
  const un = (v) => v.replace(/\\n/gi, '\n').replace(/\\([,;\\:])/g, '$1').trim();
  const out = [];
  for (const m of unfold.matchAll(/BEGIN:VCARD([\s\S]*?)END:VCARD/gi)) {
    const c = { name: '', emails: [], phones: [], org: '', notes: '', tags: [] };
    for (const line of m[1].split(/\r?\n/)) {
      const i = line.indexOf(':'); if (i < 0) continue;
      const key = line.slice(0, i).split(';')[0].toUpperCase(), val = un(line.slice(i + 1));
      if (key === 'FN') c.name = val;
      else if (key === 'EMAIL' && val) c.emails.push(val);
      else if (key === 'TEL' && val) c.phones.push(val);
      else if (key === 'ORG') c.org = val.replace(/;+/g, ' ').trim();
      else if (key === 'NOTE') c.notes = val;
      else if (key === 'CATEGORIES') c.tags = val.split(',').map(t => t.trim()).filter(Boolean);
    }
    if (c.name || c.emails.length || c.phones.length) out.push({ ...c, name: c.name || c.emails[0] || c.phones[0] });
  }
  return out;
}

export function contactsToVcf(list) {
  const esc = (v) => String(v || '').replace(/[\\,;]/g, '\\$&').replace(/\n/g, '\\n');
  return list.map(c => ['BEGIN:VCARD', 'VERSION:3.0', 'FN:' + esc(c.name),
    ...(c.emails || []).map(e => 'EMAIL:' + esc(e)), ...(c.phones || []).map(t => 'TEL:' + esc(t)),
    ...(c.org ? ['ORG:' + esc(c.org)] : []), ...(c.notes ? ['NOTE:' + esc(c.notes)] : []),
    ...((c.tags || []).length ? ['CATEGORIES:' + c.tags.map(esc).join(',')] : []), 'END:VCARD'].join('\r\n')).join('\r\n') + '\r\n';
}

/** RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  for (const [, quoted, plain, sep] of text.replace(/^\uFEFF/, '').matchAll(/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/gy)) {
    row.push(quoted !== undefined ? quoted.replace(/""/g, '"') : plain);
    if (sep !== ',') { if (row.some(Boolean)) rows.push(row); row = []; }
  }
  return rows;
}

/** One login/note row -> writeSecret() inputs, see parseSecretsCsv. */
function secretsFromRow(r) {
  const pick = (...names) => names.map(n => r[n]).find(Boolean) || '';
  const url = pick('url', 'login_uri').replace(/^http:\/\/sn$/, ''); // LastPass marks secure notes with http://sn
  const notes = pick('notes', 'note', 'extra');
  const password = pick('password', 'login_password');
  const user = pick('username', 'login_username'), email = pick('email');
  const name = pick('name', 'title') || url.replace(/^\w+:\/\/(www\.)?/, '').split('/')[0] || user || email || 'Imported';
  const base = { name, username: user || email, url, tags: pick('tags', 'vault', 'folder', 'grouping').split(/[,;]/).map(t => t.trim()).filter(Boolean) };
  const extraNotes = user && email && user !== email ? [notes, 'Email: ' + email].filter(Boolean).join('\n') : notes;
  const out = [];
  if (password) out.push({ ...base, kind: 'password', secret: password, notes: extraNotes });
  else if (notes) out.push({ ...base, kind: 'note', secret: notes });
  const totp = pick('totp', 'otpauth', 'login_totp');
  if (totp) out.push({ ...base, name: name + ' (TOTP)', kind: 'api', secret: totp });
  if (r.fields) out.push({ ...base, name: name + ' (fields)', kind: 'note', secret: r.fields });
  return out;
}

/**
 * Parse a password manager CSV export (1Password, Proton Pass, Bitwarden, LastPass, Chrome / Brave, Firefox).
 * Returns writeSecret() inputs. TOTP seeds and custom fields become their own records, so they stay hidden
 * like any secret (notes are shown in lists). Rows with neither a password nor a note are left out.
 */
export function parseSecretsCsv(text) {
  const [head = [], ...rows] = parseCsv(text);
  const keys = head.map(h => h.trim().toLowerCase());
  if (!keys.some(k => k === 'password' || k === 'login_password')) throw new Error('Not a password CSV: no "password" column.');
  return rows.flatMap(row => secretsFromRow(Object.fromEntries(keys.map((k, i) => [k, row[i] || '']))));
}

/** Parse the data.json of a Proton Pass export. Same output as parseSecretsCsv, plus custom fields, SSH keys and the trash state. */
function parseProtonPass(text) {
  const { vaults } = JSON.parse(text);
  if (!vaults || typeof vaults !== 'object') throw new Error('Not a Proton Pass export: no vaults.');
  const lines = (v, label = '') => {
    if (Array.isArray(v)) return v.flatMap(x => lines(x, label));
    if (v && typeof v === 'object') {
      if ('fieldName' in v) return Object.values(v.data || {}).filter(Boolean).map(x => v.fieldName + ': ' + (typeof x === 'object' ? JSON.stringify(x) : x));
      return Object.entries(v).flatMap(([k, x]) => lines(x, k));
    }
    return v ? [label + ': ' + v] : [];
  };
  return Object.values(vaults).flatMap(vault => (vault.items || []).flatMap(({ data, aliasEmail, state }) => {
    const { type, metadata = {}, extraFields = [] } = data, c = data.content || {};
    const row = { name: metadata.name, note: metadata.note, vault: vault.name };
    if (type === 'login') {
      Object.assign(row, { url: (c.urls || []).join(', '), email: c.itemEmail ?? c.username, username: c.itemUsername, password: c.password, totp: c.totpUri, fields: lines(extraFields).join('\n') });
    } else if (type === 'wifi') {
      Object.assign(row, { username: c.ssid, password: c.password, fields: lines([c.sections, extraFields]).join('\n') });
    } else {
      const { cardType, ...rest } = c; // a bare enum number
      row.email = aliasEmail;
      row.note = [...lines([rest, extraFields]), metadata.note].filter(Boolean).join('\n');
    }
    return secretsFromRow(row).map(s => ({ ...s, trash: state === 2 }));
  }));
}

// ─── OpenPGP, only what a passphrase-encrypted Proton Pass export needs (RFC 9580: SKESK v4, iterated S2K, AES-CFB, SEIPD v1) ───
const PGP_HASH = { 8: 'SHA-256', 9: 'SHA-384', 10: 'SHA-512' }, PGP_AES = { 7: 16, 8: 24, 9: 32 };

function* pgpPackets(b) {
  for (let p = 0; p < b.length;) {
    const h = b[p++], parts = [];
    if (!(h & 0x80)) throw new Error('Damaged PGP file.');
    const isNew = h & 0x40, tag = isNew ? h & 0x3f : (h >> 2) & 15;
    for (let more = true; more;) {
      let len; more = false;
      const be = (n) => { let v = 0; while (n--) v = v * 256 + b[p++]; return v; };
      if (!isNew) len = (h & 3) === 3 ? b.length - p : be(1 << (h & 3));
      else if ((len = b[p++]) >= 192 && len < 224) len = ((len - 192) << 8) + b[p++] + 192;
      else if (len === 255) len = be(4);
      else if (len >= 224) { len = 2 ** (len & 31); more = true; } // partial length: another chunk follows
      if (!(p + len <= b.length)) throw new Error('Damaged PGP file.');
      parts.push(b.subarray(p, p += len));
    }
    yield { tag, body: concatBytes(...parts) };
  }
}

/** AES-CFB with a zero IV. WebCrypto has no CFB: one zero block in CTR mode is E(counter), the block cipher CFB needs. */
async function pgpCfbDecrypt(rawKey, data) {
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-CTR', false, ['encrypt']);
  const out = data.slice(), zero = new Uint8Array(16);
  const block = async (i) => {
    const counter = i ? data.subarray(i - 16, i) : zero;
    const e = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, key, zero));
    for (let j = 0; j < 16 && i + j < out.length; j++) out[i + j] ^= e[j];
  };
  for (let i = 0; i < data.length; i += 16 * 1024) {
    const batch = [];
    for (let k = i; k < Math.min(data.length, i + 16 * 1024); k += 16) batch.push(block(k));
    await Promise.all(batch);
  }
  return out;
}

/** Armored OpenPGP message + passphrase -> the bytes inside. */
async function pgpDecrypt(armored, passphrase) {
  const body = /-----BEGIN PGP MESSAGE-----\r?\n(?:[^\r\n]+\r?\n)*\s*?\r?\n([A-Za-z0-9+/=\s]+?)(?:\r?\n=[A-Za-z0-9+/]{4})?\s*-----END PGP MESSAGE-----/.exec(armored);
  if (!body) throw new Error('Damaged PGP file.');
  const packets = [...pgpPackets(fromB64(body[1].replace(/\s/g, '')))];
  const sk = packets.find(p => p.tag === 3)?.body, enc = packets.find(p => p.tag === 18)?.body;
  if (!sk || !enc || sk[0] !== 4 || !PGP_AES[sk[1]] || sk[2] !== 3 || !PGP_HASH[sk[3]] || enc[0] !== 1) throw new Error('This kind of PGP encryption is not supported.');
  const salted = new Uint8Array([...sk.subarray(4, 12), ...new TextEncoder().encode(passphrase)]);
  const feed = new Uint8Array(Math.max(salted.length, (16 + (sk[12] & 15)) << ((sk[12] >> 4) + 6)));
  feed.set(salted);
  for (let n = salted.length; n < feed.length; n *= 2) feed.copyWithin(n, 0, Math.min(n, feed.length - n));
  let algo = sk[1], key = new Uint8Array(await crypto.subtle.digest(PGP_HASH[sk[3]], feed)).slice(0, PGP_AES[algo]);
  if (sk.length > 13) { // the passphrase wraps a session key
    const s = await pgpCfbDecrypt(key, sk.subarray(13));
    algo = s[0]; key = s.slice(1);
  }
  const wrong = () => new Error('Wrong passphrase, or a damaged file.');
  if (key.length !== PGP_AES[algo]) throw wrong();
  const plain = await pgpCfbDecrypt(key, enc.subarray(1));
  const sha1 = new Uint8Array(await crypto.subtle.digest('SHA-1', plain.subarray(0, -20)));
  if (plain.length < 40 || !sha1.every((x, i) => x === plain[plain.length - 20 + i])) throw wrong();
  const lit = pgpPackets(plain.subarray(18, -22)).next().value;
  if (lit?.tag !== 11) throw new Error('This kind of PGP encryption is not supported.');
  return lit.body.slice(6 + lit.body[1]); // format, name length, name, date
}

function parseOrtoSecrets(data) {
  if (!['orto-export', 'zenos-export'].includes(data?.format)) return null;
  const list = Array.isArray(data.collections?.secrets) ? data.collections.secrets : [];
  return list
    .filter(s => s && String(s.name || '').trim() && s.secret !== undefined && s.secret !== null && s.secret !== '')
    .map(s => ({
      name: String(s.name).trim(),
      kind: ['password', 'api', 'note'].includes(s.kind) ? s.kind : 'password',
      username: s.username || '',
      secret: String(s.secret),
      url: s.url || '',
      notes: s.notes || '',
      tags: asList(s.tags).map(t => t.replace(/^#/, '')),
      createdAt: s.createdAt || Date.now(),
      trash: !!s.trash
    }));
}

/**
 * Parse any supported password export: a CSV, a Proton Pass ZIP / PGP / JSON export, or an Orto backup ZIP / JSON export.
 * Bytes in, writeSecret() inputs out. An encrypted export without `passphrase` throws an error with code 'PASSPHRASE_REQUIRED'.
 */
export async function parseSecretsFile(bytes, { passphrase = '' } = {}) {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] < 5) {
    const files = await readZip(bytes);
    const name = ['data.pgp', 'data.json'].map(n => [...files.keys()].find(k => k === n || k.endsWith('/' + n))).find(Boolean);
    if (name) return parseSecretsFile(files.get(name), { passphrase });
    if (files.has('orto-backup.json')) return parseSecretsFile(files.get('orto-backup.json'), { passphrase });
    for (const [entryName, val] of files) {
      if (!entryName.toLowerCase().endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(val));
        const ortoSecrets = parseOrtoSecrets(parsed);
        if (ortoSecrets !== null) return ortoSecrets;
      } catch (_) {}
    }
    throw new Error('Not a Proton Pass or Orto backup export: no data.pgp, data.json, or orto-backup.json in the ZIP.');
  }
  const text = new TextDecoder().decode(bytes).trimStart();
  if (text.startsWith('-----BEGIN PGP MESSAGE-----')) {
    if (!passphrase) throw Object.assign(new Error('This export is encrypted: its passphrase is required.'), { code: 'PASSPHRASE_REQUIRED' });
    return parseSecretsFile(await pgpDecrypt(text, passphrase));
  }
  if (text.startsWith('{')) {
    const parsed = JSON.parse(text);
    const ortoSecrets = parseOrtoSecrets(parsed);
    if (ortoSecrets !== null) return ortoSecrets;
    return parseProtonPass(text);
  }
  return parseSecretsCsv(text);
}

/** Random password from the platform CSPRNG. `symbols:false` for sites that reject them. */
export function generatePassword(length = 20, { symbols = true } = {}) {
  const set = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789' + (symbols ? '!@#$%^&*-_=+?' : '');
  const max = 256 - (256 % set.length); // rejection sampling: no modulo bias
  let out = '';
  while (out.length < length) for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) if (b < max && out.length < length) out += set[b % set.length];
  return out;
}

// what an event, task, or project can point at; the link lives inside the encrypted record, so there is one source of truth
const LINK_KINDS = ['note', 'bookmark', 'event', 'task', 'project'];

// ─── Feeds (RSS 2.0, RSS 1.0 and Atom) ─────────────────────────────────────────────────────────
// A small tolerant reader, no XML library: fine for the regular shape of feeds. Text fields can hold HTML: sanitize before showing.
const xmlText = (t) => /<!\[CDATA\[/.test(t) ? t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, x) => x) : unEnt(t);
const tagText = (b, tag) => { const m = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>', 'i').exec(b); return m ? xmlText(m[1]).trim() : ''; };
const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1].toLowerCase(), unEnt(m[2] ?? m[3])]));
const atomLink = (b) => { const l = [...b.matchAll(/<link\b[^>]*>/gi)].map((m) => attrs(m[0])).find((a) => a.href && (!a.rel || a.rel === 'alternate')); return l ? l.href : ''; };
const httpUrl = (u) => (/^https?:\/\//i.test(u) ? u : '');

/** feed XML -> { title, link, items: [{ id, title, link, date (ms or null), summary, content }] }, newest first, at most 100 items. */
export function parseFeed(xml) {
  xml = String(xml || '');
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new Error('Not an RSS or Atom feed');
  const blocks = [...xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map((m) => m[2]);
  const head = xml.replace(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi, '');
  const items = blocks.map((b) => {
    const link = httpUrl(atomLink(b) || tagText(b, 'link') || tagText(b, 'guid'));
    const t = Date.parse(tagText(b, 'pubDate') || tagText(b, 'published') || tagText(b, 'updated') || tagText(b, 'dc:date'));
    return { id: tagText(b, 'guid') || tagText(b, 'id') || link, title: tagText(b, 'title') || link || '(untitled)', link, date: Number.isNaN(t) ? null : t,
      summary: tagText(b, 'description') || tagText(b, 'summary'), content: tagText(b, 'content:encoded') || tagText(b, 'content') };
  }).filter((i) => i.id);
  return { title: tagText(head, 'title'), link: httpUrl(atomLink(head) || tagText(head, 'link')), items: items.sort((a, b) => (b.date || 0) - (a.date || 0)).slice(0, 100) };
}

/** OPML (the standard list of subscriptions) -> [{ url, title, folder }]; outline groups become folders. */
export function parseOpml(xml) {
  const out = [], stack = [];
  for (const m of String(xml || '').matchAll(/<outline\b[^>]*?(\/?)>|<\/outline>/gi)) {
    if (m[0][1] === '/') { stack.pop(); continue; }
    const a = attrs(m[0]), url = httpUrl(a.xmlurl || '');
    if (url) out.push({ url, title: a.title || a.text || '', folder: stack.filter(Boolean).join('/') });
    if (!m[1]) stack.push(url ? '' : (a.title || a.text || '').replace(/\//g, '-'));
  }
  return out;
}

const escXml = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function feedsToOpml(feeds) {
  const line = (f) => `<outline type="rss" text="${escXml(f.title || f.url)}" title="${escXml(f.title || f.url)}" xmlUrl="${escXml(f.url)}"/>`;
  const folders = [...new Set(feeds.map((f) => f.folder || ''))].sort();
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0"><head><title>Orto feeds</title></head><body>\n`
    + folders.map((d) => { const l = feeds.filter((f) => (f.folder || '') === d).map(line).join('\n'); return d ? `<outline text="${escXml(d)}">\n${l}\n</outline>` : l; }).join('\n') + `\n</body></opml>\n`;
}

export async function bookmarkSoul(url) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return 'bm-' + [...new Uint8Array(h)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ─── Zero-dependency ZIP (Store writer, Store+Deflate reader, UTF-8) ─────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const dosDateTime = (ms) => {
  const d = new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now());
  const yr = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff,
    date: (((yr - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff
  };
};

/** Build a collision-free relative ZIP path preserving subfolders. */
export function zipSafePath(folder, name, used, suffix = '') {
  const cleanSeg = (s) => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  const dirs = String(folder || '').split(/[\\/]+/).map(cleanSeg).filter((s) => s && s !== '.' && s !== '..');
  const baseRaw = String(name || '').split(/[\\/]+/).pop() || 'file';
  const base = cleanSeg(baseRaw).replace(/^\.+$/, 'file') || 'file';
  const dirPrefix = dirs.length ? dirs.join('/') + '/' : '';
  let candidate = dirPrefix + base;
  if (!used.has(candidate.toLowerCase())) { used.add(candidate.toLowerCase()); return candidate; }
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  const tag = suffix ? String(suffix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) : '';
  if (tag) {
    candidate = `${dirPrefix}${stem} (${tag})${ext}`;
    if (!used.has(candidate.toLowerCase())) { used.add(candidate.toLowerCase()); return candidate; }
  }
  for (let i = 2; ; i++) {
    candidate = `${dirPrefix}${stem} (${i})${ext}`;
    if (!used.has(candidate.toLowerCase())) { used.add(candidate.toLowerCase()); return candidate; }
  }
}

/** Package `[{ name, data (Uint8Array|string), mtime? }]` into an uncompressed (Store) ZIP Blob. */
export function buildZip(entries) {
  if (entries.length > 0xffff) throw new Error('Too many files for a single ZIP archive');
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = enc.encode(String(entry.name || 'file').replace(/^\/+/, ''));
    const data = entry.data instanceof Uint8Array ? entry.data : enc.encode(String(entry.data ?? ''));
    if (data.length >= 0xffffffff || offset + 30 + nameBytes.length + data.length >= 0xffffffff) {
      throw new Error('Archive exceeds 4 GB ZIP limit');
    }
    const crc = crc32(data);
    const { time, date } = dosDateTime(entry.mtime);
    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true); // UTF-8 filename
    ldv.setUint16(8, 0, true); // Store
    ldv.setUint16(10, time, true);
    ldv.setUint16(12, date, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, data.length, true);
    ldv.setUint32(22, data.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    parts.push(lh, data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, time, true);
    cdv.setUint16(14, date, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, data.length, true);
    cdv.setUint32(24, data.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += lh.length + data.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  if (offset + cdSize + 22 >= 0xffffffff) throw new Error('Archive exceeds 4 GB ZIP limit');
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, offset, true);
  return new Blob([...parts, ...central, eocd], { type: 'application/zip' });
}

/** Read a ZIP Blob/ArrayBuffer/Uint8Array (Store & Deflate) into a Map<path, Uint8Array>. */
export async function readZip(input) {
  const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(await input.arrayBuffer());
  if (bytes.length < 22) throw new Error('Invalid ZIP file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22, min = Math.max(0, bytes.length - 65557); i >= min; i--) {
    if (dv.getUint32(i, true) === 0x06054b50 && dv.getUint16(i + 20, true) === bytes.length - (i + 22)) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP archive (missing central directory)');
  const total = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOff = dv.getUint32(eocd + 16, true);
  if (cdOff + cdSize > eocd) throw new Error('Corrupt ZIP central directory');
  const dec = new TextDecoder();
  const out = new Map();
  let pos = cdOff;
  for (let i = 0; i < total; i++) {
    if (pos + 46 > eocd || dv.getUint32(pos, true) !== 0x02014b50) throw new Error('Corrupt ZIP entry');
    const flags = dv.getUint16(pos + 8, true);
    const method = dv.getUint16(pos + 10, true);
    const crc = dv.getUint32(pos + 16, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOff = dv.getUint32(pos + 42, true);
    const name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, '/');
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (flags & 1) throw new Error('Encrypted ZIP archives are not supported: ' + name);
    if (localOff + 30 > cdOff || dv.getUint32(localOff, true) !== 0x04034b50) throw new Error('Corrupt local header: ' + name);
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > cdOff) throw new Error('Truncated ZIP entry: ' + name);
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = comp.slice();
    else if (method === 8) {
      if (typeof DecompressionStream !== 'function') throw new Error('Deflate decompression is not supported in this environment');
      data = new Uint8Array(await new Response(new Blob([comp]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    } else {
      throw new Error(`Unsupported ZIP compression (${method}) for ${name}`);
    }
    if (data.length !== uncompSize || crc32(data) !== crc) throw new Error('CRC mismatch in ZIP entry: ' + name);
    out.set(name, data);
  }
  return out;
}


/**
 * username + password -> { key (AES-GCM, never leaves the client), auth (sent to the server as the login secret) }.
 * 512 PBKDF2 bits split in two so the server's login secret says nothing about the encryption key.
 */
export async function deriveKeys(username, password) {
  const name = String(username ?? '').trim().toLowerCase();
  if (!name || !password) throw new Error('Username and password are required');
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 210000, salt: enc.encode('zenos:v1:' + name) /* the pre-rename name: part of the key derivation, never change it or every login stops opening its data */ }, base, 512));
  return keysFromBits(name, bits);
}

async function keysFromBits(name, bits) {
  const vaultSecret = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...new TextEncoder().encode('orto-vault-v1|'), ...bits.slice(0, 32)])))); // Freenet vault identity (Ed25519 seed)
  return { name, key: await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']), auth: toB64(bits.slice(32)), vaultSecret, recovery: RK + toB64u(bits) };
}

/**
 * Recovery key: the 512 PBKDF2 bits themselves, so it opens the account like the password does (and is as secret).
 * It belongs to the current password: a password change makes a new one.
 */
const RK = 'orto-rk1.';
function keysFromRecovery(username, recoveryKey) {
  const name = String(username ?? '').trim().toLowerCase(), s = String(recoveryKey ?? '').trim();
  let bits = null; try { if (s.startsWith(RK)) bits = fromB64u(s.slice(RK.length)); } catch (_) {}
  if (!name || bits?.length !== 64) throw new Error('Username and a recovery key (orto-rk1.…) are required');
  return keysFromBits(name, bits);
}

const asList = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map(x => String(x).trim()).filter(Boolean);
const matches = (words, ...fields) => { const hay = fields.flat().join(' ').toLowerCase(); return words.every(w => hay.includes(w)); };
const words = (query) => (query ? query.toLowerCase().split(/\s+/).filter(Boolean) : []);
const checkLinks = (links) => {
  if (links !== undefined && !(Array.isArray(links) && links.every(l => LINK_KINDS.includes(l?.kind) && typeof l.soul === 'string'))) {
    throw new Error(`links must be [{ kind: "${LINK_KINDS.join('|')}", soul }]`);
  }
};

/** What contracts/vault accepts (is_valid_key, MAX_RECORD_DATA_BYTES): anything else would make it refuse the whole update. */
const utf8Len = (s) => new TextEncoder().encode(s).length;
const vaultable = (key, rec) => /^[^\s|\x00-\x1f\x7f]{1,160}$/.test(key) && key.includes(':') && (rec.deleted || (typeof rec.data === 'string' && utf8Len(rec.data) <= 2 * 1024 * 1024));
const COLLECTIONS = ['vault', 'projects', 'calendar', 'tasks', 'bookmarks', 'contacts', 'secrets', 'feeds', 'files', 'shares', 'habits']; // encrypted ones; `posts` is public
const PRIVATE_VAULT_COLLS = [...COLLECTIONS, 'spaces']; // `spaces`: one encrypted record, the list of your Freenet spaces
const BLOG_VAULT_COLLS = ['posts']; // public posts live in their own contract instance so private metadata never leaks
const toVault = (coll, rec) => rec && coll === 'posts' && !rec.deleted ? { ...rec, data: JSON.stringify(rec) } : rec;
const toB64u = (u8) => toB64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (b) => { const s = b.replace(/-/g, '+').replace(/_/g, '/'); return fromB64(s + '='.repeat((4 - s.length % 4) % 4)); };
const aesKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
const seal = async (key, value) => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(value))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return 'e1.' + toB64(out);
};
const unseal = async (key, cipher) => {
  if (typeof cipher !== 'string' || !cipher.startsWith('e1.')) throw new Error('Not an Orto ciphertext');
  const raw = fromB64(cipher.slice(3));
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, key, raw.subarray(12))));
};
// Shared spaces. A space has one random AES key; each member holds it wrapped for their own public key:
// - Hybrid v2 (default): pub "pq1.<p256_b64>.<mlkem768_ek_b64u>", wrapped "w2.<ephP256_b64>.<mlkem768_ct_b64u>.<e1 ciphertext>"
//   with HKDF-SHA256(ssP256 || ssMlKem768, salt = ephP256 || mlkem768Ct, info = "orto-space-wrap-v2") -> AES-256-GCM.
// - Legacy v1: pub "<p256_b64>", wrapped "w1.<ephP256_b64>.<e1 ciphertext>" (ECDH P-256 only, still unwrapped for pre-migration spaces).
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const KEM_EK_LEN = 1184;
const KEM_CT_LEN = 1088;
const WRAP_V2_INFO = new TextEncoder().encode('orto-space-wrap-v2');
const concatBytes = (...parts) => { const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of parts) { out.set(x, at); at += x.length; } return out; };
const parsePub = (pub) => {
  const s = String(pub ?? '');
  if (s.startsWith('pq1.')) {
    const parts = s.split('.');
    if (parts.length !== 3) throw new Error('Malformed hybrid public key');
    const kek = fromB64u(parts[2]);
    if (kek.length !== KEM_EK_LEN) throw new Error('Malformed ML-KEM-768 public key');
    return { p256: parts[1], kek };
  }
  return { p256: s, kek: null };
};
const deriveHybridWrapKey = async (ssP256, ssPq, ephRaw, kemCt) => {
  const ikm = await crypto.subtle.importKey('raw', concatBytes(ssP256, ssPq), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: concatBytes(ephRaw, kemCt), info: WRAP_V2_INFO },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
};
const wrapFor = async (pub, payload) => {
  const { p256, kek } = parsePub(pub);
  const peerKey = await crypto.subtle.importKey('raw', fromB64(p256), ECDH, false, []);
  if (kek) {
    const eph = await crypto.subtle.generateKey(ECDH, true, ['deriveBits']);
    const ephRaw = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
    const ssP256 = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peerKey }, eph.privateKey, 256));
    const { cipherText: kemCt, sharedSecret: ssPq } = ml_kem768.encapsulate(kek);
    const k = await deriveHybridWrapKey(ssP256, ssPq, ephRaw, kemCt);
    return 'w2.' + toB64(ephRaw) + '.' + toB64u(kemCt) + '.' + await seal(k, payload);
  }
  const eph = await crypto.subtle.generateKey(ECDH, true, ['deriveKey']);
  const k = await crypto.subtle.deriveKey({ name: 'ECDH', public: peerKey }, eph.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  return 'w1.' + toB64(new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey))) + '.' + await seal(k, payload);
};
const unwrap = async (kpOrPriv, wrapped) => {
  const priv = kpOrPriv?.priv ?? kpOrPriv;
  const kemDk = kpOrPriv?.kemDk ?? null;
  const s = String(wrapped);
  if (s.startsWith('w2.')) {
    const [, ephB64, kemCtB64u, ...rest] = s.split('.');
    if (!kemDk || !ephB64 || !kemCtB64u) throw new Error('ML-KEM-768 private key required');
    const ephRaw = fromB64(ephB64), kemCt = fromB64u(kemCtB64u);
    if (kemCt.length !== KEM_CT_LEN) throw new Error('Malformed ML-KEM-768 ciphertext');
    const peerKey = await crypto.subtle.importKey('raw', ephRaw, ECDH, false, []);
    const ssP256 = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peerKey }, priv, 256));
    const ssPq = ml_kem768.decapsulate(kemCt, kemDk);
    const k = await deriveHybridWrapKey(ssP256, ssPq, ephRaw, kemCt);
    return unseal(k, rest.join('.'));
  }
  const [, eph, ...rest] = s.split('.');
  const k = await crypto.subtle.deriveKey({ name: 'ECDH', public: await crypto.subtle.importKey('raw', fromB64(eph), ECDH, false, []) }, priv, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  return unseal(k, rest.join('.'));
};
/** Short text to compare out of band (call, chat) before trusting someone's public key: the server hands out the keys, so it could swap one. */
export async function fingerprint(pub) {
  const { p256, kek } = parsePub(pub);
  const raw = kek ? concatBytes(fromB64(p256), kek) : fromB64(p256);
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', raw))].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
  return h.replace(/(.{4})(?=.)/g, '$1 ');
}
const SPACE_ROLES = ['editor', 'viewer'];

// folder: "a/b" nests; album and playlist: flat. Trimmed, no empty parts, at most 100 chars.
const groupName = (kind, s) => { const parts = String(s ?? '').split('/').map((x) => x.trim()).filter(Boolean); return (kind === 'folder' ? parts.join('/') : parts.join('-')).slice(0, 100); };

// Chunked files (big files, media you can play while it downloads): the blob is chunk 0, chunk 1, ... back to back, each
// `iv(12) | AES-GCM(chunk) | tag(16)`, so chunk i sits at byte i * (size + 28) and can be fetched on its own with a Range request.
// The authenticated data binds a chunk to its place: file nonce, index and chunk count, so chunks cannot be swapped, dropped
// or taken from another file. {size, n, nonce} live in the encrypted index entry. web/sw.js has the same decryption: keep in sync.
export const CHUNK = 1 << 20;
const GCM = 28;
const chunkAad = (nonce, i, n) => { const a = new Uint8Array(nonce.length + 8); a.set(nonce); const v = new DataView(a.buffer); v.setUint32(nonce.length, i); v.setUint32(nonce.length + 4, n); return a; };
async function sealChunk(key, plain, nonce, i, n) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: chunkAad(nonce, i, n) }, key, plain));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return out;
}
const openChunk = async (key, bytes, nonce, i, n) => new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: chunkAad(nonce, i, n) }, key, bytes.subarray(12)));
const chunkLen = (m, i) => (i < m.chunked.n - 1 ? m.chunked.size : m.size - (m.chunked.n - 1) * m.chunked.size) + GCM; // stored length of chunk i
const chunked = async (items, fn, n = 20) => { for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn)); };

async function getFecEngine() {
  if (typeof globalThis !== 'undefined' && globalThis.FreenetChunks?.encodeFEC) {
    return globalThis.FreenetChunks;
  }
  try {
    return await import('freenet-blob');
  } catch (_) {
    return null;
  }
}

/**
 * Open a public share link (`<server>/s/<id>#<key>`), no login needed. The key is the part after `#`: it never reaches the server.
 * @returns {Promise<{kind:'note', title, body, cat} | {kind:'file', name, type, data:Uint8Array}>}
 */
export async function readShare(link) {
  const u = new URL(link);
  const fm = /^#fshare=([^~]+)~(.+)$/.exec(u.hash); // Freenet: the ciphertext travels inside the link, no server involved
  if (fm) {
    const p = await unseal(await aesKey(fromB64u(fm[2])), fm[1]);
    return p.kind === 'file' ? { ...p, data: fromB64(p.data) } : p;
  }
  const id = u.pathname.split('/').pop();
  if (!/^[a-f0-9]{32}$/.test(id) || !u.hash.slice(1)) throw new Error('Not an Orto share link');
  const r = await fetch(`${u.origin}/api/s/${id}`);
  if (!r.ok) throw Object.assign(new Error((await r.json().catch(() => ({}))).error || 'HTTP ' + r.status), { status: r.status });
  const cipher = String((r.headers.get('content-type') || '').startsWith('application/json') ? (await r.json()).data : await r.text());
  const p = await unseal(await aesKey(fromB64u(u.hash.slice(1))), cipher);
  return p.kind === 'file' ? { ...p, data: fromB64(p.data) } : p;
}

export const PUBLIC_BLOG_SALT = '6f72746f2d7075626c69632d626c6f67'; // ASCII "orto-public-blog" (16 bytes)
export const DEFAULT_ORTO_APP_PATH = '/v1/contract/web/9eBjDkH6ZXA6ehUyWBBjT6Xg4tQE4ALZjSsgXERds4yZ/';

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const hexToBytes = (h) => Uint8Array.from(String(h || '').match(/../g) ?? [], (b) => parseInt(b, 16));

/** Encode bytes using the Bitcoin/Freenet Base58 alphabet. */
export function toBase58(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const d = [];
  for (const byte of u8) {
    let carry = byte;
    for (let i = 0; i < d.length; i++) { carry += d[i] << 8; d[i] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { d.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = '';
  for (const byte of u8) { if (byte) break; out += '1'; }
  return out + d.reverse().map((x) => B58_ALPHABET[x]).join('');
}

/** Decode a Base58 string into raw bytes. */
export function fromBase58(str) {
  const s = String(str || '').trim();
  let n = 0n;
  for (const c of s) {
    const i = B58_ALPHABET.indexOf(c);
    if (i < 0) throw new Error('Invalid Base58 string');
    n = n * 58n + BigInt(i);
  }
  let h = n === 0n ? '' : n.toString(16);
  if (h.length % 2) h = '0' + h;
  const body = h ? hexToBytes(h) : new Uint8Array(0);
  const zeros = s.length - s.replace(/^1+/, '').length;
  if (!zeros) return body;
  const out = new Uint8Array(zeros + body.length);
  out.set(body, zeros);
  return out;
}

const safeDec = (s) => { try { return decodeURIComponent(s); } catch (_) { return s; } };

/**
 * Parse a blog address (Web username, `user@server`, `/blog/<user>` URL, `#blog=<key>[/<postId>]`,
 * Freenet Base58 32-byte key, or 64-char hex pubkey) into a canonical target descriptor.
 */
export function parseBlogTarget(input, { defaultServer = '', preferFreenet = false } = {}) {
  let raw = String(input ?? '').trim();
  if (!raw) throw new Error('Blog address required');
  let postId = null;

  const hashOrQueryBlog = /(?:^|[#&?])\/?blog=([^&#]+)/i.exec(raw);
  if (hashOrQueryBlog) {
    raw = hashOrQueryBlog[1].trim();
    if (!/^https?:/i.test(raw)) {
      const slash = raw.indexOf('/');
      if (slash >= 0) {
        postId = safeDec(raw.slice(slash + 1)) || null;
        raw = safeDec(raw.slice(0, slash)).trim();
      } else {
        raw = safeDec(raw).trim();
      }
    } else {
      raw = safeDec(raw).trim();
    }
  }

  if (/^https?:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch (_) { throw new Error('Invalid blog address'); }
    const nested = /(?:^|[#&])\/?blog=([^&]+)/i.exec(u.hash || '') || [null, u.searchParams.get('blog')];
    if (nested[1]) return parseBlogTarget('#blog=' + nested[1], { defaultServer, preferFreenet });
    const bm = /^\/blog\/([^/]+)/.exec(u.pathname);
    if (bm) {
      const user = safeDec(bm[1]).trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.-]{1,31}$/.test(user)) throw new Error('Invalid blog address');
      const server = normalizeServer(u.origin);
      return { id: 'web:' + server + ':' + user, kind: 'web', user, server, postId: u.searchParams.get('post') || postId };
    }
    const uParam = u.searchParams.get('user');
    if (uParam) {
      const user = uParam.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.-]{1,31}$/.test(user)) throw new Error('Invalid blog address');
      const server = normalizeServer(u.origin);
      return { id: 'web:' + server + ':' + user, kind: 'web', user, server, postId: u.searchParams.get('post') || postId };
    }
    throw new Error('Invalid blog address');
  }

  if (/^[0-9a-f]{64}$/i.test(raw)) {
    const pubHex = raw.toLowerCase();
    const key = toBase58(hexToBytes(pubHex));
    return { id: 'fn:' + pubHex, kind: 'freenet', key, pubHex, postId };
  }

  if (/^[1-9A-HJ-NP-Za-km-z]{32,45}$/.test(raw)) {
    try {
      const bytes = fromBase58(raw);
      if (bytes.length === 32) {
        const pubHex = hex(bytes);
        const key = toBase58(bytes);
        return { id: 'fn:' + pubHex, kind: 'freenet', key, pubHex, postId };
      }
    } catch (_) {}
  }

  const remoteMatch = /^@?([a-z0-9][a-z0-9_.-]{1,31})@(.+)$/i.exec(raw);
  if (remoteMatch) {
    const user = remoteMatch[1].toLowerCase();
    const srvRaw = remoteMatch[2].trim();
    const server = normalizeServer(/^https?:\/\//i.test(srvRaw) ? srvRaw : 'https://' + srvRaw);
    return { id: 'web:' + server + ':' + user, kind: 'web', user, server, postId };
  }

  const localMatch = /^@?([a-z0-9][a-z0-9_.-]{1,31})$/i.exec(raw);
  if (localMatch) {
    if (preferFreenet && !defaultServer && globalThis.location?.port === '7509') {
      throw new Error('Paste a Freenet blog key (Base58) or full https://server/blog/user URL');
    }
    const user = localMatch[1].toLowerCase();
    const server = defaultServer ? normalizeServer(defaultServer) : '';
    return { id: 'web:' + server + ':' + user, kind: 'web', user, server, postId };
  }

  throw new Error('Invalid blog address');
}

const normPublicPost = (rec, authorPub) => ({
  id: String(rec.id || rec.soul || ''),
  title: String(rec.title || ''),
  content: String(rec.content || ''),
  tags: asList(rec.tags),
  authorAlias: String(rec.authorAlias || authorPub),
  authorPub,
  createdAt: Number(rec.createdAt) || Number(rec.updatedAt) || 0,
  updatedAt: Number(rec.updatedAt) || 0
});

/**
 * Fetch a public Orto blog without authentication, from either a Web server (same-origin or CORS)
 * or Freenet (checking both direct Ed25519 and Viso-delegated public blog vault parameters).
 */
export async function fetchPublicBlog(targetInput, { server = '', appPath = '' } = {}) {
  const target = typeof targetInput === 'object' && targetInput?.kind
    ? targetInput
    : parseBlogTarget(targetInput, { defaultServer: server });

  if (target.kind === 'freenet') {
    const FV = globalThis.FreenetVault;
    if (!FV) throw new Error('Freenet node unavailable');
    const resolvedAppPath = appPath
      || globalThis.location?.pathname?.match(/^(\/v[12]\/contract\/web\/[^/]+\/)/)?.[1]
      || DEFAULT_ORTO_APP_PATH;
    const directParams = target.pubHex + PUBLIC_BLOG_SALT;
    const visoParams = target.pubHex + PUBLIC_BLOG_SALT + hex(new TextEncoder().encode(resolvedAppPath));
    const [vDirect, vViso] = await Promise.all([FV.getVault(directParams), FV.getVault(visoParams)]);
    const merged = new Map();
    for (const st of [vDirect, vViso]) {
      for (const [k, r] of Object.entries(st?.records || {})) {
        if (!k.startsWith('posts:') || !r) continue;
        const cur = merged.get(k);
        if (!cur || r.updated_at > cur.updated_at || (r.updated_at === cur.updated_at && String(r.sig || '') > String(cur.sig || ''))) {
          merged.set(k, r);
        }
      }
    }
    const posts = [];
    for (const [k, r] of merged) {
      if (r.deleted) continue;
      let parsed = null;
      try { parsed = JSON.parse(r.data); } catch (_) { continue; }
      if (!parsed || (!parsed.title && !parsed.content)) continue;
      posts.push(normPublicPost({ ...parsed, soul: k.slice(6), updatedAt: r.updated_at }, target.key));
    }
    posts.sort((a, b) => b.createdAt - a.createdAt);
    const shortKey = target.key.slice(0, 10);
    const alias = posts[0]?.authorAlias || '';
    const title = alias && !alias.startsWith('fn_') ? alias : shortKey;
    return { target, found: !!(vDirect || vViso), title, handle: shortKey, posts, rssUrl: null };
  }

  const base = target.server ? normalizeServer(target.server) : (server ? normalizeServer(server) : '');
  const r = await fetch(`${base}/api/u/${encodeURIComponent(target.user)}/posts`);
  if (!r.ok) throw Object.assign(new Error(r.status === 404 ? `Blog "${target.user}" not found` : `HTTP ${r.status}`), { status: r.status });
  const raw = await r.json();
  const posts = (Array.isArray(raw) ? raw : [])
    .filter((p) => p && !p.deleted)
    .map((p) => normPublicPost(p, target.user))
    .sort((a, b) => b.createdAt - a.createdAt);
  let host = '';
  try { if (base) host = new URL(base).host; } catch (_) {}
  const handle = host ? `@${target.user}@${host}` : `@${target.user}`;
  const title = posts[0]?.authorAlias || target.user;
  return {
    target,
    found: true,
    title,
    handle,
    posts,
    rssUrl: `${base}/blog/${encodeURIComponent(target.user)}/feed.xml`,
    publicUrl: `${base}/blog/${encodeURIComponent(target.user)}`
  };
}

export class Orto {
  /**
   * @param {{server?:string, token?:string}} options  server: Orto server URL (env ORTO_SERVER; '' = same origin in a browser)
   */
  constructor(options = {}) {
    const fallback = globalThis.window ? '' : DEFAULT_SERVER;
    this.server = normalizeServer(options.server ?? env.ORTO_SERVER ?? env.ZENOS_SERVER ?? fallback);
    this.mode = options.mode || ((globalThis.location && (globalThis.location.pathname.includes('/v1/contract/') || globalThis.location.port === '7509')) ? 'freenet' : 'server');
    this.token = options.token || null;
    this.key = null;
    this.username = null;
    this.pair = null; // { pub }: kept so older callers can read pair.pub
  }

  /** Public handle of the user: the lowercase username (used in blog URLs). */
  get pub() { return this.username; }
  fingerprint(pub) { return fingerprint(pub); }

  /**
   * Derive keys and sign in. `create: true` registers the account first (if the server allows it).
   * Throws an Error with `.status` 404 when the user does not exist yet, and one with `.otpRequired` when the account has
   * two-factor sign-in and `otp` (a 6-digit code or a recovery code) is missing.
   * `recoveryKey` (from recoveryKey()) signs in without the password; then call changePassword() to set a new one.
   */
  async login(username, password, { create = false, delegation = null, otp = null, recoveryKey = null } = {}) {
    this._closed = false;
    this._kpc = null;
    this._vaults = null;
    this._views = new Set();
    this._memFiles?.clear();
    const { name, key, auth, vaultSecret, recovery } = await (recoveryKey && !create ? keysFromRecovery(username, recoveryKey) : deriveKeys(username, password));
    this._recovery = recovery;
    if (this.mode === 'freenet') {
      const token = 'fn-' + name;
      Object.assign(this, { key, token, username: name, pair: { pub: name }, _auth: auth });
      await this._vaultStart(delegation ? password : vaultSecret, delegation).catch((e) => console.warn('[Freenet] vault sync off:', e));
      return this.pair;
    }
    const { token } = await this._json('POST', create ? '/register' : '/login', { name, auth, ...(otp && { otp: String(otp) }) })
      .catch((e) => { throw Object.assign(e, { otpRequired: e.status === 401 && e.message === 'Two-factor code required' }); });
    Object.assign(this, { key, token, username: name, pair: { pub: name }, _auth: auth });
    await this._kp().catch(() => {}); // the key pair that lets others invite you to shared spaces (not available on the demo account)
    return this.pair;
  }

  /** Stop the live-update stream (call before exiting a long-lived script). */
  close() {
    this._closed = true;
    this._abort?.abort();
    if (this._base?._views) this._base._views.delete(this);
    if (!this._base && this._vaults) {
      for (const v of this._vaults.values()) {
        clearTimeout(v.timer);
        try { v.unsub?.(); } catch (_) {}
      }
      this._vaults.clear();
    }
  }

  // ─── transport ──────────────────────────────────────────────────────

  _initMemStore() {
    if (this._memStore) return;
    this._memStore = new Map();
    if (typeof globalThis.window !== 'undefined' && globalThis.window.name) {
      try {
        const raw = globalThis.window.name;
        if (raw.startsWith('{"__orto__"') || raw.includes('"__orto__":true')) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.__orto__ && parsed.data) {
            for (const [k, v] of Object.entries(parsed.data)) {
              this._memStore.set(k, String(v));
            }
          }
        }
      } catch (_) {}
    }
  }

  _persistNameStore() {
    if (typeof globalThis.window === 'undefined') return;
    try {
      if (!this._memStore) return;
      const data = {};
      for (const [k, v] of this._memStore) {
        if (!k.startsWith('orto_blob:') && !k.startsWith('orto_freenet_links_')) data[k] = v;
      }
      globalThis.window.name = JSON.stringify({ __orto__: true, data });
    } catch (_) {}
  }

  _safeStorageGet(k) {
    if (typeof globalThis.safeStore !== 'undefined' && typeof globalThis.safeStore.getItem === 'function') {
      return globalThis.safeStore.getItem(k);
    }
    this._initMemStore();
    try {
      const v = localStorage.getItem(k);
      if (v !== null) return v;
    } catch (_) {}
    return this._memStore.get(k) ?? null;
  }
  _safeStorageSet(k, v) {
    if (typeof globalThis.safeStore !== 'undefined' && typeof globalThis.safeStore.setItem === 'function') {
      globalThis.safeStore.setItem(k, v);
      return;
    }
    this._initMemStore();
    const strVal = String(v);
    this._memStore.set(k, strVal);
    this._persistNameStore();
    try { localStorage.setItem(k, strVal); } catch (_) {}
  }
  _safeStorageRemove(k) {
    if (typeof globalThis.safeStore !== 'undefined' && typeof globalThis.safeStore.removeItem === 'function') {
      globalThis.safeStore.removeItem(k);
      return;
    }
    this._initMemStore();
    this._memStore.delete(k);
    this._persistNameStore();
    try { localStorage.removeItem(k); } catch (_) {}
  }
  _safeStorageKeys(prefix = '') {
    if (typeof globalThis.safeStore !== 'undefined' && typeof globalThis.safeStore.keys === 'function') {
      return globalThis.safeStore.keys(prefix);
    }
    this._initMemStore();
    const set = new Set(this._memStore.keys());
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k) set.add(k);
      }
    } catch (_) {}
    return Array.from(set).filter(k => k.startsWith(prefix));
  }

  async _withFileDb(mode, fn) {
    if (typeof globalThis.indexedDB === 'undefined') return null;
    const db = await new Promise((res) => {
      const req = indexedDB.open('orto_files_db', 1);
      req.onupgradeneeded = () => { try { req.result.createObjectStore('files'); } catch (_) {} };
      req.onsuccess = () => res(req.result);
      req.onerror = () => res(null);
      req.onblocked = () => res(null);
    });
    if (!db) return null;
    try {
      return await new Promise((res) => {
        const tx = db.transaction('files', mode);
        let val = null;
        tx.oncomplete = () => { try { db.close(); } catch (_) {} res(val); };
        tx.onerror = () => { try { db.close(); } catch (_) {} res(null); };
        tx.onabort = () => { try { db.close(); } catch (_) {} res(null); };
        fn(tx.objectStore('files'), (v) => { val = v; });
      });
    } catch (_) {
      try { db.close(); } catch (_) {}
      return null;
    }
  }

  async _localStorePutFile(id, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!this._memFiles) this._memFiles = new Map();
    this._memFiles.set(id, u8);
    await this._withFileDb('readwrite', (store) => store.put(u8, id));
    if (u8.length <= 4 * 1024 * 1024) {
      try { this._safeStorageSet('orto_blob:' + id, toB64(u8)); } catch (_) {}
    }
  }

  async _localStoreGetFile(id) {
    if (!this._memFiles) this._memFiles = new Map();
    if (this._memFiles.has(id)) return this._memFiles.get(id);
    const raw = await this._withFileDb('readonly', (store, set) => {
      const req = store.get(id);
      req.onsuccess = () => set(req.result || null);
    });
    if (raw) {
      const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      this._memFiles.set(id, u8);
      return u8;
    }
    try {
      const b64 = this._safeStorageGet('orto_blob:' + id);
      if (b64) {
        const u8 = fromB64(b64);
        this._memFiles.set(id, u8);
        return u8;
      }
    } catch (_) {}
    return null;
  }

  async _localStoreDeleteFile(id) {
    if (this._memFiles) this._memFiles.delete(id);
    try { this._safeStorageRemove('orto_blob:' + id); } catch (_) {}
    await this._withFileDb('readwrite', (store) => store.delete(id));
  }

  // ─── Freenet vault: encrypted records replicated through contracts/vault ───
  // One vault for your own data (stored in the contracts/vault contract under your identity key) and one per
  // shared space, signed with a key derived from the space key.

  /** Local storage prefix of this view's records (yours, or a space's): the same one _localStore uses. */
  _vaultPrefix() { return `orto_rec:${this.username || 'local'}:${this._space ? `sp:${this._space}:` : ''}`; }

  /** `deleg` = { persona, appPath, cert } (Viso sign-in): the vault belongs to the persona and `secretHex` is the app key the cert names. */
  async _vaultStart(secretHex, deleg = null) {
    const FV = globalThis.FreenetVault, base = this._base || this, prefix = this._vaultPrefix();
    base._vaults ??= new Map();
    if (!FV || !secretHex || base._vaults.has(prefix)) return;
    const seed = Uint8Array.from(secretHex.match(/../g), (b) => parseInt(b, 16));
    const pkcs8 = new Uint8Array([...Uint8Array.from('302e020100300506032b657004220420'.match(/../g), (b) => parseInt(b, 16)), ...seed]);
    const priv = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
    const pub = hex(fromB64u((await crypto.subtle.exportKey('jwk', priv)).x));
    const salt = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(deleg ? 'orto-vault-v1|viso|' + deleg.persona : 'orto-vault-v1|' + secretHex))).slice(0, 16));
    const params = deleg ? deleg.persona + salt + hex(new TextEncoder().encode(deleg.appPath)) : pub + salt; // contracts/vault: persona || salt || app path
    const v = { FV, params, cert: deleg?.cert ?? null, priv, exists: false, readyDone: false, ready: null, pending: new Map(), timer: null, prefix, colls: PRIVATE_VAULT_COLLS, legacyReadPosts: !this._space, owner: this, syncing: Promise.resolve(), flushing: Promise.resolve(), unsub: null };
    base._vaults.set(prefix, v);
    v.unsub = await FV.onVaultUpdate(v.params, () => this._vaultSync(v).catch(() => {}));
    v.ready = this._vaultSync(v).catch((e) => console.warn('[Freenet] vault sync failed:', e));
    if (!this._space) {
      const ownerHex = deleg ? deleg.persona : pub;
      base.blogPubHex = ownerHex;
      base.blogKey = toBase58(hexToBytes(ownerHex));
      const blogKeyPrefix = prefix + 'posts:';
      if (!base._vaults.has(blogKeyPrefix)) {
        const blogParams = deleg ? deleg.persona + PUBLIC_BLOG_SALT + hex(new TextEncoder().encode(deleg.appPath)) : pub + PUBLIC_BLOG_SALT;
        const blogV = { FV, params: blogParams, cert: deleg?.cert ?? null, priv, exists: false, readyDone: false, ready: null, pending: new Map(), timer: null, prefix, colls: BLOG_VAULT_COLLS, legacyReadPosts: false, owner: this, syncing: Promise.resolve(), flushing: Promise.resolve(), unsub: null };
        base._vaults.set(blogKeyPrefix, blogV);
        blogV.unsub = await FV.onVaultUpdate(blogV.params, () => this._vaultSync(blogV).catch(() => {}));
        // Chain after private vault ready so legacy posts:* pulled from older private vaults migrate automatically,
        // and no empty public blog contract is published when there are no posts.
        blogV.ready = Promise.resolve(v.ready).then(() => this._vaultSync(blogV)).catch((e) => console.warn('[Freenet] blog sync failed:', e));
      }
    }
  }

  /** Pull what other devices wrote (newer wins), then push local records the network lacks or holds older. */
  _vaultSync(v) {
    const run = async () => {
      const net = await v.FV.getVault(v.params);
      v.exists = net !== null;
      v.readyDone = true;
      const remote = net?.records || {};
      const base = this._base || this;
      const subs = new Set();
      for (const s of base._subs || []) subs.add(s);
      for (const s of v.owner?._subs || []) subs.add(s);
      for (const view of base._views || []) {
        if (!view._closed && view._vaultPrefix() === v.prefix) {
          for (const s of view._subs || []) subs.add(s);
        }
      }
      for (const [k, r] of Object.entries(remote)) {
        const i = k.indexOf(':');
        if (i <= 0) continue;
        const coll = k.slice(0, i), soul = k.slice(i + 1);
        if (!v.colls.includes(coll) && !(v.legacyReadPosts && coll === 'posts')) continue;
        const raw = this._safeStorageGet(v.prefix + k);
        let cur = null;
        if (raw) { try { cur = JSON.parse(raw); } catch (_) {} }
        if (cur && cur.updatedAt >= r.updated_at) continue;
        let rec = r.deleted ? { soul, deleted: true, updatedAt: r.updated_at } : { soul, data: r.data, encrypted: true, updatedAt: r.updated_at };
        if (coll === 'posts' && !r.deleted) try { rec = { ...JSON.parse(r.data), soul, updatedAt: r.updated_at }; } catch (_) { continue; }
        this._safeStorageSet(v.prefix + k, JSON.stringify(rec));
        for (const s of subs) if (s.coll === coll || (coll === 'spaces' && s.coll === '_spaces')) try { s.handle(r.deleted ? { coll, soul, deleted: true } : { coll, record: rec, soul }); } catch (_) {}
      }
      for (const k of this._safeStorageKeys(v.prefix)) {
        const key = k.slice(v.prefix.length), i = key.indexOf(':'), coll = i > 0 ? key.slice(0, i) : '';
        if (!v.colls.includes(coll)) continue; // keys of shared spaces start with "sp:"
        let parsed = null;
        try { parsed = JSON.parse(this._safeStorageGet(k) || 'null'); } catch (_) {}
        const rec = toVault(coll, parsed);
        if (rec && vaultable(key, rec) && (!remote[key] || rec.updatedAt > remote[key].updated_at)) v.pending.set(key, rec);
      }
      await this._vaultFlush(v);
    };
    return (v.syncing = v.syncing.then(run, run));
  }

  _vaultQueue(coll, soul, rec) {
    const mapKey = coll === 'posts' ? this._vaultPrefix() + 'posts:' : this._vaultPrefix();
    const v = (this._base || this)._vaults?.get(mapKey);
    rec = toVault(coll, rec);
    if (!v || !v.colls.includes(coll) || !vaultable(`${coll}:${soul}`, rec)) return;
    v.pending.set(`${coll}:${soul}`, rec);
    clearTimeout(v.timer);
    v.timer = setTimeout(() => this._vaultFlush(v).catch(() => {}), 300); // one update for a burst of edits
  }

  _vaultFlush(v) {
    const run = async () => {
      if (!v.readyDone && v.ready) await v.ready;
      if (!v.pending.size || this._closed) return;
      const batch = new Map(v.pending), records = {};
      for (const [key, rec] of batch) {
        const r = { data: rec.deleted ? '' : rec.data, updated_at: Math.floor(rec.updatedAt), deleted: !!rec.deleted };
        const msg = `orto1|${v.params}|${key}|${r.updated_at}|${r.deleted}|${r.data}`; // must match contracts/vault record_msg
        records[key] = { ...r, sig: hex(new Uint8Array(await crypto.subtle.sign('Ed25519', v.priv, new TextEncoder().encode(msg)))), cert: v.cert };
      }
      try {
        await v.FV.pushVault(v.params, { records, updated_at: Math.max(...Object.values(records).map((r) => r.updated_at)) }, v.exists);
        v.exists = true;
        for (const [key, rec] of batch) if (v.pending.get(key) === rec) v.pending.delete(key);
      } catch (e) {
        console.warn('[Freenet] vault push failed, retrying:', e);
        clearTimeout(v.timer);
        if (!this._closed) v.timer = setTimeout(() => this._vaultFlush(v).catch(() => {}), 10000);
      }
    };
    return (v.flushing = v.flushing.then(run, run));
  }

  async _localStore(method, path, body, headers) {
    const spacePrefix = this._space ? `sp:${this._space}:` : '';
    const prefix = `orto_rec:${this.username || 'local'}:${spacePrefix}`;
    const ok = (json) => ({
      ok: true,
      status: 200,
      json: async () => json,
      arrayBuffer: async () => new Uint8Array(),
      body: (async function* () {})()
    });

    const m = path.match(/^\/c\/([^/?]+)(?:\/([^/?]+))?/);
    if (m) {
      const coll = m[1], soul = m[2] ? decodeURIComponent(m[2]) : null;
      if (method === 'GET' && !soul) {
        const out = [];
        const keys = this._safeStorageKeys(`${prefix}${coll}:`);
        for (const k of keys) {
          const val = this._safeStorageGet(k);
          if (val) {
            try { const r = JSON.parse(val); if (!r.deleted) out.push(r); } catch (_) {}
          }
        }
        return ok(out);
      }
      if (method === 'GET' && soul) {
        const raw = this._safeStorageGet(`${prefix}${coll}:${soul}`);
        const rec = raw && JSON.parse(raw);
        if (!rec || rec.deleted) { const err = new Error('Not found'); err.status = 404; throw err; }
        return ok(rec);
      }
      if (method === 'PUT' && soul) {
        let prevTs = 0;
        try { prevTs = Number(JSON.parse(this._safeStorageGet(`${prefix}${coll}:${soul}`) || 'null')?.updatedAt) || 0; } catch (_) {}
        const nextTs = Math.max(body?.updatedAt || 0, Date.now(), prevTs + 1);
        const rec = { soul, ...body, updatedAt: nextTs };
        this._safeStorageSet(`${prefix}${coll}:${soul}`, JSON.stringify(rec));
        this._vaultQueue(coll, soul, rec);
        if (this._subs) {
          for (const s of this._subs) {
            if (s.coll === coll || (coll === 'spaces' && s.coll === '_spaces')) {
              try { s.handle({ coll, record: rec, soul, data: rec.data, updated_at: rec.updatedAt }); } catch (_) {}
            }
          }
        }
        return ok({ status: 'saved' });
      }
      if (method === 'DELETE' && soul) {
        let prevTs = 0;
        try { prevTs = Number(JSON.parse(this._safeStorageGet(`${prefix}${coll}:${soul}`) || 'null')?.updatedAt) || 0; } catch (_) {}
        const nextTs = Math.max(Date.now(), prevTs + 1);
        const tomb = { soul, deleted: true, updatedAt: nextTs }; // kept, so an older copy from the network cannot bring it back
        this._safeStorageSet(`${prefix}${coll}:${soul}`, JSON.stringify(tomb));
        this._vaultQueue(coll, soul, tomb);
        if (this._subs) {
          for (const s of this._subs) {
            if (s.coll === coll) {
              try { s.handle({ coll, soul, deleted: true, updated_at: nextTs }); } catch (_) {}
            }
          }
        }
        return ok({ status: 'deleted' });
      }
    }

    const uMatch = path.match(/^\/u\/([^/?]+)(?:\/([^/?]+))?/);
    if (uMatch) {
      const username = decodeURIComponent(uMatch[1]).toLowerCase();
      const sub = uMatch[2];
      if (!sub && method === 'GET') {
        return ok({ name: username, pub: username });
      }
      if (sub === 'posts' && method === 'GET') {
        const out = [];
        const userPrefix = `orto_rec:${username}:`;
        const keys = this._safeStorageKeys(`${userPrefix}posts:`);
        for (const k of keys) {
          const val = this._safeStorageGet(k);
          if (val) {
            try { const p = JSON.parse(val); if (!p.deleted) out.push(p); } catch (_) {}
          }
        }
        return ok(out);
      }
    }

    if (path === '/files/begin' && method === 'POST') {
      const id = 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
      if (!this._fileUploads) this._fileUploads = new Map();
      this._fileUploads.set(id, []);
      return ok({ id });
    }

    const appendMatch = path.match(/^\/files\/([^/?]+)\/append$/);
    if (appendMatch && method === 'PUT') {
      const id = decodeURIComponent(appendMatch[1]);
      if (!this._fileUploads) this._fileUploads = new Map();
      let chunks = this._fileUploads.get(id);
      if (!chunks) { chunks = []; this._fileUploads.set(id, chunks); }
      const chunkBytes = body instanceof Uint8Array ? body : (body ? new Uint8Array(await (body.arrayBuffer?.() ?? [])) : new Uint8Array(0));
      chunks.push(chunkBytes);
      const size = chunks.reduce((acc, c) => acc + c.length, 0);
      return ok({ size });
    }

    const finishMatch = path.match(/^\/files\/([^/?]+)\/finish/);
    if (finishMatch && method === 'POST') {
      const id = decodeURIComponent(finishMatch[1]);
      const chunks = this._fileUploads?.get(id) || [];
      this._fileUploads?.delete(id);
      const total = chunks.reduce((acc, c) => acc + c.length, 0);
      const all = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) { all.set(c, offset); offset += c.length; }
      await this._localStorePutFile(id, all);
      return ok({ id, size: total });
    }

    if (path === '/files' && method === 'POST') {
      const id = 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
      const fileBytes = body instanceof Uint8Array ? body : (body ? new Uint8Array(await (body.arrayBuffer?.() ?? [])) : new Uint8Array(0));
      await this._localStorePutFile(id, fileBytes);
      return ok({ id, size: fileBytes.length });
    }

    const fileMatch = path.match(/^\/files\/([^/?]+)$/);
    if (fileMatch) {
      const id = decodeURIComponent(fileMatch[1]);
      if (method === 'GET') {
        const bytes = await this._localStoreGetFile(id);
        if (!bytes) {
          const err = new Error('File not found'); err.status = 404; throw err;
        }
        const rangeHeader = headers?.['Range'] || headers?.['range'] || (typeof headers?.get === 'function' ? headers.get('range') : null);
        if (rangeHeader) {
          const rm = rangeHeader.match(/bytes=(\d*)-(\d*)/);
          if (rm && (rm[1] || rm[2])) {
            let start = rm[1] ? parseInt(rm[1], 10) : Math.max(0, bytes.length - parseInt(rm[2], 10));
            let end = rm[1] ? (rm[2] ? parseInt(rm[2], 10) : bytes.length - 1) : bytes.length - 1;
            if (bytes.length === 0 || start >= bytes.length || start > end) {
              const err = new Error('Range not satisfiable'); err.status = 416; throw err;
            }
            end = Math.min(end, bytes.length - 1);
            const slice = bytes.subarray(start, end + 1);
            return {
              ok: true,
              status: 206,
              headers: {
                get: (h) => {
                  const k = h.toLowerCase();
                  if (k === 'content-range') return `bytes ${start}-${end}/${bytes.length}`;
                  if (k === 'accept-ranges') return 'bytes';
                  if (k === 'content-length') return String(slice.length);
                  return null;
                }
              },
              arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
              json: async () => ({})
            };
          }
        }
        return {
          ok: true,
          status: 200,
          headers: {
            get: (h) => {
              const k = h.toLowerCase();
              if (k === 'accept-ranges') return 'bytes';
              if (k === 'content-length') return String(bytes.length);
              return null;
            }
          },
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          json: async () => ({})
        };
      }
      if (method === 'DELETE') {
        await this._localStoreDeleteFile(id);
        return ok({ status: 'deleted' });
      }
    }

    if (path.startsWith('/feed?')) { // RSS relay: no server, so go direct and fall back to public CORS proxies
      const target = decodeURIComponent(path.split('url=')[1] || '');
      const tries = [target, 'https://api.allorigins.win/raw?url=' + encodeURIComponent(target), 'https://corsproxy.io/?' + encodeURIComponent(target)];
      for (const u of tries) {
        try {
          const r = await fetch(u);
          if (!r.ok) continue;
          const text = await r.text();
          if (/<(rss|feed|rdf:RDF|opml)/i.test(text)) return { ok: true, status: 200, text: async () => text, json: async () => ({}) };
        } catch (_) {}
      }
      const err = new Error('Cannot fetch feed (blocked by CORS or offline)'); err.status = 502; throw err;
    }
    if (path.startsWith('/events')) {
      return { ok: true, status: 200, body: (async function* () {})() };
    }
    if (path.startsWith('/sp')) return ok([]);
    if (path.startsWith('/keys')) return ok({});
    if (path.startsWith('/shares')) return ok([]);

    return ok({});
  }

  async _fetch(method, path, body, signal, headers) {
    if (this.mode === 'freenet') {
      return await this._localStore(method, path, body, headers);
    }
    const isBytes = body instanceof Uint8Array;
    if (this._space && /^\/(c|files|events)(\/|\?|$)/.test(path)) path = '/sp/' + this._space + path; // a space view: same calls, the space's data
    const isIdempotentPut = method === 'PUT' && /^(\/sp\/[^/]+)?\/c\/[^/]+\/[^/]+$/.test(path);
    const retryable = ((method === 'GET' && !/^(\/sp\/[^/]+)?\/events(\/|\?|$)/.test(path)) || isIdempotentPut) && !signal?.aborted;
    let r;
    for (let attempt = 0; ; attempt++) {
      try {
        r = await fetch(this.server + '/api' + path, {
          method, signal,
          headers: { ...(this.token && { Authorization: 'Bearer ' + this.token }), ...(body !== undefined && !isBytes && { 'Content-Type': 'application/json' }), ...headers },
          body: body === undefined ? undefined : isBytes ? body : JSON.stringify(body)
        });
        break;
      } catch (e) {
        if (signal?.aborted || !retryable || attempt >= 2) {
          throw new Error(`${method} /api${path}: ${e?.message || 'network error'}`, { cause: e });
        }
        await new Promise((res) => setTimeout(res, 250 * (attempt + 1)));
      }
    }
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status });
    }
    return r;
  }

  async _json(method, path, body) { return (await this._fetch(method, path, body)).json(); }

  // ─── encryption ─────────────────────────────────────────────────────

  _needKey() { if (!this.key) throw new Error('Not authenticated. Call login() first.'); }

  /** Any JSON value -> "e1.<base64 iv+ciphertext>" (AES-GCM-256). */
  async encrypt(value) { this._needKey(); return seal(this.key, value); }

  async decrypt(cipher) { this._needKey(); return unseal(this.key, cipher); }

  // ─── generic encrypted collection ──────────────────────────────────

  _newSoul(prefix) { return prefix + Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(1))[0].toString(36); }

  /** Encrypt `obj` whole and store it as record `coll/soul`. */
  async put(coll, soul, obj) {
    await this._json('PUT', `/c/${coll}/${encodeURIComponent(soul)}`, { data: await this.encrypt(obj), encrypted: true });
    return { soul, status: 'saved' };
  }

  async _dec(rec) {
    if (!rec || typeof rec.data !== 'string') return null;
    try { return { soul: rec.soul, ...(await this.decrypt(rec.data)), updatedAt: rec.updatedAt }; } catch (_) { return null; }
  }

  async _get(coll, soul) {
    if (!soul) throw new Error('soul is required.');
    try { return await this._dec(await this._json('GET', `/c/${coll}/${encodeURIComponent(soul)}`)); }
    catch (e) { if (e.status === 404) return null; throw e; }
  }

  /** Every decryptable record of a collection. */
  async _readAll(coll) {
    this._needKey();
    return (await Promise.all((await this._json('GET', '/c/' + coll)).map(r => this._dec(r)))).filter(Boolean);
  }

  async _del(coll, soul) {
    this._needKey();
    await this._json('DELETE', `/c/${coll}/${encodeURIComponent(soul)}`);
    return { soul, status: 'deleted' };
  }

  _stream() {
    if (this._subs) return;
    this._subs = new Set();
    this._abort = new AbortController();
    if (this.mode === 'freenet') return;
    (async () => {
      let delay = 2000, lastSync = 0;
      for (let first = true; !this._closed; first = false) {
        const openedAt = Date.now();
        try {
          const r = await this._fetch('GET', '/events', undefined, this._abort.signal);
          if (!first && Date.now() - lastSync >= 5000) {
            lastSync = Date.now();
            chunked([...this._subs], (s) => s.sync().catch(() => {}), 3).catch(() => {}); // missed events while offline
          }
          const dec = new TextDecoder(); let buf = '';
          for await (const chunk of r.body) {
            buf += dec.decode(chunk, { stream: true });
            for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
              const m = /^data: (.*)$/m.exec(buf.slice(0, i)); buf = buf.slice(i + 2);
              if (m) {
                delay = 2000;
                const e = JSON.parse(m[1]); for (const s of this._subs) if (s.coll === e.coll) s.handle(e);
              }
            }
            if (Date.now() - openedAt >= 10000) delay = 2000;
          }
          if (Date.now() - openedAt >= 10000) delay = 2000;
        } catch (_) {}
        if (!this._closed) {
          const wait = delay;
          delay = Math.min(delay * 2, 30000);
          await new Promise(r => setTimeout(r, wait));
        }
      }
    })();
  }

  /** Re-sync every active subscription (e.g. after a bulk import, without waiting for SSE). */
  async syncSubscriptions() {
    if (!this._subs?.size) return;
    await chunked([...this._subs], (s) => s.sync().catch(() => {}), 3);
  }

  /**
   * Live decrypted updates of a collection: callback(entry, soul, isDeleted).
   * Replays every existing record first, then follows changes (from this or any other client).
   * @returns {() => void} unsubscribe
   */
  /** `known(soul, updatedAt)` -> true skips the initial download's record (no decrypt, no callback): the caller already has that version cached. */
  _on(coll, callback, keep = () => true, plain = false, known = null, listed = null) {
    if (!plain) this._needKey();
    const emit = async (rec) => { const v = plain ? rec : await this._dec(rec); if (v && keep(v) && !this._closed) callback(v, rec.soul, false); }; // after close() nothing reaches the app (it may have switched to another space)
    const sync = async () => {
      const recs = await this._json('GET', '/c/' + coll);
      if (listed) listed(new Set(recs.map((r) => r.soul))); // lets the caller drop cached records deleted elsewhere
      await Promise.all(recs.map((rec) => (known && rec.updatedAt != null && known(rec.soul, rec.updatedAt) ? null : emit(rec))));
    };
    const sub = { coll, sync, handle: (e) => (e.deleted ? (this._closed || callback(null, e.soul, true)) : emit(e.record)) };
    this._stream();
    this._subs.add(sub);
    sync().catch(() => {});
    return () => this._subs.delete(sub);
  }

  // ─── Vault (encrypted notes) ─────────────────────────────────────

  async writeVaultNote({ title, body, cat = 'general', pinned = false, soul = null, trash = false, projectId = '', links = undefined }) {
    this._needKey();
    checkLinks(links);
    const noteSoul = soul || this._newSoul('vault-');
    const timestamp = Date.now();
    await this.put('vault', noteSoul, {
      title, body, cat, pinned: !!pinned, trash: !!trash,
      projectId: projectId ? String(projectId).trim() : '',
      ...(links !== undefined && { links }),
      timestamp
    });
    return { soul: noteSoul, status: 'saved', timestamp, trash: !!trash };
  }

  async _projLinked(projectId, kind) {
    if (!projectId) return null;
    const p = await this._get('projects', projectId);
    return new Set(!p || p.trash ? [] : (p.links || []).filter(l => l.kind === kind).map(l => l.soul));
  }

  /** Decrypted notes (trashed ones skipped by default), pinned first then newest. `timeoutMs` kept for API compatibility. */
  async readVaultNotes({ includeTrash = false, projectId = null } = {}) {
    const linked = await this._projLinked(projectId, 'note');
    const notes = (await this._readAll('vault')).filter(n =>
      (includeTrash || !n.trash)
      && n.title !== undefined
      && (!projectId || n.projectId === projectId || linked.has(n.soul) || (n.links || []).some(l => l.kind === 'project' && l.soul === projectId))
    );
    return notes.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.timestamp - a.timestamp);
  }

  async getVaultNote(soul, { includeTrash = false } = {}) {
    const n = await this._get('vault', soul);
    return n && (includeTrash || !n.trash) && n.title !== undefined ? n : null;
  }

  deleteVaultNote(soul) { return this._del('vault', soul); }

  async trashVaultNote(soul) {
    const n = await this.getVaultNote(soul, { includeTrash: true });
    if (!n) throw new Error('Note not found: ' + soul);
    return this.writeVaultNote({ ...n, soul, trash: true });
  }

  async restoreVaultNote(soul) {
    const n = await this.getVaultNote(soul, { includeTrash: true });
    if (!n) throw new Error('Note not found: ' + soul);
    return this.writeVaultNote({ ...n, soul, trash: false });
  }

  onVaultNote(callback, listed, known = null) {
    return this._on('vault', (n, soul, deleted) => callback(n && { ...n, id: soul }, soul, deleted), (n) => n.title !== undefined || n.trash, false, known, listed);
  }

  // ─── Calendar ───────────────────────────────────────────────────────

  /** @param {{title:string, start:number|string, end?:number|string, allDay?:boolean, notes?:string, location?:string, projectId?:string, links?:{kind:string, soul:string}[], soul?:string, trash?:boolean}} event */
  async writeCalendarEvent({ soul = null, ...event }) {
    this._needKey();
    if (!event.title || event.start == null) throw new Error('title and start are required');
    const start = new Date(event.start).getTime();
    if (Number.isNaN(start)) throw new Error('Invalid start date');
    const end = event.end != null ? new Date(event.end).getTime() : start;
    checkLinks(event.links);
    const eventSoul = soul || this._newSoul('cal-');
    delete event.updatedAt;
    const trash = !!event.trash;
    const projectId = event.projectId !== undefined ? String(event.projectId || '').trim() : undefined;
    const r = await this.put('calendar', eventSoul, { ...event, ...(projectId !== undefined && { projectId }), start, end, trash });
    return { ...r, updatedAt: Date.now() };
  }

  async getCalendarEvent(soul, { includeTrash = false } = {}) {
    const ev = await this._get('calendar', soul);
    return ev && (includeTrash || !ev.trash) ? ev : null;
  }

  async trashCalendarEvent(soul) {
    const ev = await this.getCalendarEvent(soul, { includeTrash: true });
    if (!ev) throw new Error('Event not found: ' + soul);
    return this.writeCalendarEvent({ ...ev, soul, trash: true });
  }

  async restoreCalendarEvent(soul) {
    const ev = await this.getCalendarEvent(soul, { includeTrash: true });
    if (!ev) throw new Error('Event not found: ' + soul);
    return this.writeCalendarEvent({ ...ev, soul, trash: false });
  }

  async linkToEvent(eventSoul, { kind = 'note', soul }) {
    const ev = await this.getCalendarEvent(eventSoul);
    if (!ev) throw new Error('Event not found: ' + eventSoul);
    const links = ev.links || [];
    if (!links.some(l => l.kind === kind && l.soul === soul)) links.push({ kind, soul });
    return this.writeCalendarEvent({ ...ev, soul: eventSoul, links });
  }

  async unlinkFromEvent(eventSoul, { kind = 'note', soul }) {
    const ev = await this.getCalendarEvent(eventSoul);
    if (!ev) throw new Error('Event not found: ' + eventSoul);
    return this.writeCalendarEvent({ ...ev, soul: eventSoul, links: (ev.links || []).filter(l => !(l.kind === kind && l.soul === soul)) });
  }

  async eventsFor({ kind = 'note', soul }) {
    return (await this.readCalendarEvents()).filter(e => (e.links || []).some(l => l.kind === kind && l.soul === soul));
  }

  async notesForEvent(eventSoul) {
    const ev = await this.getCalendarEvent(eventSoul);
    if (!ev) throw new Error('Event not found: ' + eventSoul);
    const wanted = new Set((ev.links || []).filter(l => l.kind === 'note').map(l => l.soul));
    return (await this.readVaultNotes()).filter(n => wanted.has(n.soul));
  }

  /** Events overlapping [from, to] (ms or date string), by start time. Filtering is client-side: times are encrypted. */
  async readCalendarEvents({ from = null, to = null, projectId = null, includeTrash = false } = {}) {
    const lo = from != null ? new Date(from).getTime() : -Infinity;
    const hi = to != null ? new Date(to).getTime() : Infinity;
    const linked = await this._projLinked(projectId, 'event');
    return (await this._readAll('calendar')).filter(ev =>
      (includeTrash || !ev.trash)
      && ev.end >= lo && ev.start <= hi
      && (!projectId || ev.projectId === projectId || linked.has(ev.soul) || (ev.links || []).some(l => l.kind === 'project' && l.soul === projectId))
    ).sort((a, b) => a.start - b.start);
  }

  deleteCalendarEvent(soul) { return this._del('calendar', soul); }
  onCalendarEvent(callback, known = null) { return this._on('calendar', callback, () => true, false, known); }

  // ─── Files (stored on the server's disk, encrypted client-side by default) ──

  /**
   * Upload bytes. Encrypted by default (AES-GCM with your key); the server only sees a blob.
   * The whole file is held in memory while encrypting, so keep uploads to what a browser tab can handle.
   * An encrypted index entry (name, size) is kept in the `files` collection for listFiles().
   * `type` (MIME) and `thumb` (small data: URL) are stored in the encrypted index entry; the web app's Photos view uses them.
   * @returns {Promise<{id:string, name:string, size:number, encrypted:boolean, addedAt:number}>}
   */
  async uploadFile(data, name, { encrypt = true, type, thumb, addedAt, folder, album, playlist } = {}) {
    this._needKey();
    if (this.mode === 'freenet' && typeof globalThis !== 'undefined' && globalThis.FreenetChunks) {
      return this.uploadFileChunked(data, name, { type, thumb, addedAt, folder, album, playlist });
    }
    const body = encrypt ? new TextEncoder().encode(await this.encrypt(toB64(data))) : data;
    const { id } = await (await this._fetch('POST', '/files', body)).json();
    const meta = { id, name, size: data.length, encrypted: encrypt, addedAt: addedAt ?? Date.now(), ...(type && { type }), ...(thumb && { thumb }),
      ...(groupName('folder', folder) && { folder: groupName('folder', folder) }), ...(groupName('album', album) && { album: groupName('album', album) }), ...(groupName('playlist', playlist) && { playlist: groupName('playlist', playlist) }) };
    await this.put('files', id, meta);
    return meta;
  }

  async listFiles() {
    return (await this._readAll('files')).filter(f => f.id).sort((a, b) => b.addedAt - a.addedAt);
  }

  // Folders (Files view, "a/b" nests) and albums (Photos view, flat) are names kept in the encrypted index entry of each file
  // (`folder`, `album`). Empty ones are remembered in one extra record of the `files` collection (soul `_groups`, no `id`, so
  // listFiles() skips it).

  async fileGroups() {
    const r = await this._get('files', '_groups');
    return { folders: r?.folders || [], albums: r?.albums || [], playlists: r?.playlists || [] };
  }

  /** @param {'folder'|'album'|'playlist'} kind @returns {Promise<string>} the normalized name */
  async addFileGroup(kind, name) {
    this._needKey();
    name = groupName(kind, name);
    if (!name) throw new Error('name is required');
    const g = await this.fileGroups(), key = kind + 's';
    if (!g[key].includes(name)) await this.put('files', '_groups', { ...g, [key]: [...g[key], name].sort() });
    return name;
  }

  /** Rename a folder (and everything below it) or an album. An empty `to` removes it: its files just lose the folder/album. */
  async renameFileGroup(kind, from, to) {
    this._needKey();
    const key = kind + 's';
    to = groupName(kind, to);
    from = groupName(kind, from);
    if (!from) throw new Error('name is required');
    const under = (n) => n === from || (kind === 'folder' && n.startsWith(from + '/'));
    const swap = (n) => (to ? to + n.slice(from.length) : '');
    const g = await this.fileGroups();
    const names = [...new Set([...g[key].filter((n) => !under(n)), ...g[key].filter(under).map(swap).filter(Boolean)])].sort();
    await this.put('files', '_groups', { ...g, [key]: names });
    let moved = 0;
    for (const f of await this.listFiles()) if (f[kind] && under(f[kind])) { await this.moveFile(f.id, { [kind]: swap(f[kind]) }); moved++; }
    return { name: to, moved };
  }

  /** Set (or, with '', clear) a file's folder and/or album. Leave a field undefined to keep it. */
  async moveFile(id, { folder, album, playlist } = {}) {
    this._needKey();
    const m = await this._get('files', id);
    if (!m?.id) throw new Error('No such file');
    const { soul, updatedAt, ...meta } = m;
    for (const [k, v] of [['folder', folder], ['album', album], ['playlist', playlist]]) {
      if (v === undefined) continue;
      const name = groupName(k, v);
      if (name) meta[k] = name; else delete meta[k];
    }
    await this.put('files', id, meta);
    return meta;
  }

  /**
   * Upload a Blob/File/Uint8Array in encrypted chunks (see CHUNK above): memory stays at a couple of chunks whatever the size,
   * and the file can be played or read piece by piece with readFileRange(). `onProgress(0..1)`.
   * @returns {Promise<object>} the index entry: {id, name, size, encrypted, chunked: {size, n, nonce}, addedAt, ...}
   */
  async uploadFileChunked(data, name, { type, thumb, addedAt, folder, album, playlist, chunkSize = CHUNK, onProgress, fec = true } = {}) {
    this._needKey();
    const blob = data instanceof Blob ? data : new Blob([data]);
    const size = blob.size, n = Math.max(1, Math.ceil(size / chunkSize)), nonce = crypto.getRandomValues(new Uint8Array(16));
    const fnChunks = this.mode === 'freenet' && typeof globalThis !== 'undefined' && globalThis.FreenetChunks ? globalThis.FreenetChunks : null;
    let chunkAddrs = null;
    let parityAddrs = null;
    let fecMeta = null;
    let id;

    if (fnChunks) {
      const fecEngine = fec ? await getFecEngine() : null;

      if (fecEngine && fecEngine.encodeFEC) {
        const fullBytes = new Uint8Array(await blob.arrayBuffer());
        const fecRes = fecEngine.encodeFEC(fullBytes, { shardSize: chunkSize });
        const total = fecRes.totalShards;
        chunkAddrs = [];
        parityAddrs = [];

        for (let i = 0; i < total; i++) {
          const shard = fecRes.shards[i];
          const body = await sealChunk(this.key, shard.data, nonce, i, total);
          const addr = await fnChunks.putChunk(body);
          if (i < fecRes.k) {
            chunkAddrs.push(addr);
          } else {
            parityAddrs.push(addr);
          }
          onProgress?.((i + 1) / total);
        }

        fecMeta = {
          enabled: true,
          k: fecRes.k,
          m: fecRes.m,
          total: fecRes.totalShards,
          shardSize: fecRes.shardSize,
          originalSize: fecRes.originalSize,
        };
        id = 'fn_' + chunkAddrs[0].slice(0, 16) + '_' + Date.now().toString(36);

        const g = { folder: groupName('folder', folder), album: groupName('album', album), playlist: groupName('playlist', playlist) };
        const meta = {
          id, name, size, encrypted: true,
          chunked: {
            size: fecRes.shardSize,
            n: fecRes.k,
            nonce: toB64(nonce),
            freenetChunks: chunkAddrs,
            ...(parityAddrs.length > 0 && { parityChunks: parityAddrs }),
            fec: fecMeta,
          },
          addedAt: addedAt ?? Date.now(),
          ...(type && { type }),
          ...(thumb && { thumb }),
          ...Object.fromEntries(Object.entries(g).filter(([, v]) => v))
        };
        await this.put('files', id, meta);
        return meta;
      }

      chunkAddrs = [];
      for (let i = 0; i < n; i++) {
        const plain = new Uint8Array(await blob.slice(i * chunkSize, (i + 1) * chunkSize).arrayBuffer());
        const body = await sealChunk(this.key, plain, nonce, i, n);
        const addr = await fnChunks.putChunk(body);
        chunkAddrs.push(addr);
        onProgress?.((i + 1) / n);
      }
      id = 'fn_' + chunkAddrs[0].slice(0, 16) + '_' + Date.now().toString(36);
    } else {
      const { id: tmp } = await this._json('POST', '/files/begin');
      let sent = 0;
      for (let i = 0; i < n; i++) {
        const plain = new Uint8Array(await blob.slice(i * chunkSize, (i + 1) * chunkSize).arrayBuffer());
        const body = await sealChunk(this.key, plain, nonce, i, n);
        await this._fetch('PUT', `/files/${tmp}/append`, body, undefined, { 'X-Offset': String(sent) });
        sent += body.length;
        onProgress?.((i + 1) / n);
      }
      const fin = await this._json('POST', `/files/${tmp}/finish`);
      id = fin.id;
    }

    const g = { folder: groupName('folder', folder), album: groupName('album', album), playlist: groupName('playlist', playlist) };
    const meta = { id, name, size, encrypted: true, chunked: { size: chunkSize, n, nonce: toB64(nonce), ...(chunkAddrs && { freenetChunks: chunkAddrs }) }, addedAt: addedAt ?? Date.now(), ...(type && { type }), ...(thumb && { thumb }),
      ...Object.fromEntries(Object.entries(g).filter(([, v]) => v)) };
    await this.put('files', id, meta);
    return meta;
  }

  /** Plaintext bytes [start, end) of a chunked file, fetching only the chunks that cover them (what playback and seeking use). */
  async readFileRange(id, start, end, meta) {
    this._needKey();
    meta ??= await this._get('files', id);
    if (!meta?.chunked) return (await this.downloadFile(id, { meta })).subarray(start, end);
    const { size: P, n, nonce, freenetChunks, parityChunks, fec } = meta.chunked, nonceBytes = fromB64(nonce);
    const effectiveChunkSize = fec?.enabled ? (fec.shardSize || P) : P;
    end = Math.min(end, meta.size);
    if (start >= end) return new Uint8Array(0);
    const first = Math.floor(start / effectiveChunkSize), last = Math.floor((end - 1) / effectiveChunkSize);

    const fnChunks = typeof globalThis !== 'undefined' && globalThis.FreenetChunks ? globalThis.FreenetChunks : null;
    if (freenetChunks && Array.isArray(freenetChunks) && fnChunks) {
      const fecEngine = fec?.enabled ? await getFecEngine() : null;
      const totalShards = fec?.enabled ? (fec.total ?? (freenetChunks.length + (parityChunks?.length ?? 0))) : n;
      const allShardsList = fec?.enabled ? [...freenetChunks, ...(parityChunks ?? [])] : freenetChunks;

      const out = new Uint8Array(end - start);
      const indices = Array.from({ length: last - first + 1 }, (_, k) => first + k);
      const plains = new Array(indices.length);
      let metaDirty = false;
      await chunked(indices, async (i) => {
        let plain = null;
        try {
          const encryptedChunk = await fnChunks.getChunk(freenetChunks[i]);
          plain = await openChunk(this.key, encryptedChunk, nonceBytes, i, totalShards);
        } catch (fetchErr) {
          if (fec?.enabled && fecEngine?.regenerateShard) {
            const available = [];
            const candidates = allShardsList.map((_, sIdx) => sIdx).filter((sIdx) => sIdx !== i);
            await chunked(candidates, async (sIdx) => {
              if (available.length >= fec.k) return;
              try {
                const sEnc = await fnChunks.getChunk(allShardsList[sIdx]);
                const sPlain = await openChunk(this.key, sEnc, nonceBytes, sIdx, totalShards);
                if (available.length < fec.k) available.push({ index: sIdx, data: sPlain });
              } catch (_) {}
            }, 4);
            if (available.length < fec.k) {
              throw new Error(`Orto FEC: unable to reconstruct missing chunk ${i} (${available.length}/${fec.k} available)`);
            }
            plain = fecEngine.regenerateShard(available.slice(0, fec.k), i, fec);
            try {
              const healedBody = await sealChunk(this.key, plain, nonceBytes, i, totalShards);
              const healedAddr = await fnChunks.putChunk(healedBody);
              if (healedAddr && healedAddr !== freenetChunks[i]) {
                freenetChunks[i] = healedAddr;
                metaDirty = true;
              }
            } catch (_) {}
          } else {
            throw fetchErr;
          }
        }
        plains[i - first] = plain;
      }, 4);
      if (metaDirty && (!this._space || this._role !== 'viewer')) {
        const { soul: _s, updatedAt: _u, ...cleanMeta } = meta;
        await this.put('files', id, cleanMeta).catch(() => {});
      }
      for (let i = first; i <= last; i++) {
        const plain = plains[i - first];
        const a = Math.max(start, i * effectiveChunkSize), b = Math.min(end, i * effectiveChunkSize + plain.length);
        out.set(plain.subarray(a - i * effectiveChunkSize, b - i * effectiveChunkSize), a - start);
      }
      return out;
    }

    const from = first * (P + GCM), to = last * (P + GCM) + chunkLen(meta, last);
    const whole = first === 0 && last === n - 1;
    const bytes = new Uint8Array(await (await this._fetch('GET', '/files/' + encodeURIComponent(id), undefined, undefined, whole ? undefined : { Range: `bytes=${from}-${to - 1}` })).arrayBuffer());
    const out = new Uint8Array(end - start);
    let at = 0;
    for (let i = first; i <= last; i++) {
      const plain = await openChunk(this.key, bytes.subarray(at, at + chunkLen(meta, i)), nonceBytes, i, n);
      at += chunkLen(meta, i);
      const a = Math.max(start, i * P), b = Math.min(end, i * P + plain.length);
      out.set(plain.subarray(a - i * P, b - i * P), a - start);
    }
    return out;
  }

  // Re-encrypt a chunked file with `newKey`, chunk by chunk, and swap it in place. Safe to run twice: a file already on the new key is left alone.
  async _rekeyChunked(id, meta, oldKey, newKey) {
    const { n, nonce, freenetChunks, parityChunks, fec } = meta.chunked, nonceBytes = fromB64(nonce), P = meta.chunked.size;
    const fnChunks = typeof globalThis !== 'undefined' && globalThis.FreenetChunks ? globalThis.FreenetChunks : null;
    if (freenetChunks && Array.isArray(freenetChunks) && fnChunks) {
      const totalShards = fec?.enabled ? (fec.total ?? (freenetChunks.length + (parityChunks?.length ?? 0))) : n;
      const allShards = fec?.enabled ? [...freenetChunks, ...(parityChunks ?? [])] : freenetChunks;
      const firstChunk = await fnChunks.getChunk(allShards[0]);
      try { await openChunk(newKey, firstChunk, nonceBytes, 0, totalShards); return false; } catch (_) {}
      const newAddrs = [];
      const newParityAddrs = [];
      for (let i = 0; i < allShards.length; i++) {
        const enc = await fnChunks.getChunk(allShards[i]);
        const plain = await openChunk(oldKey, enc, nonceBytes, i, totalShards);
        const body = await sealChunk(newKey, plain, nonceBytes, i, totalShards);
        const addr = await fnChunks.putChunk(body);
        if (i < freenetChunks.length) newAddrs.push(addr);
        else newParityAddrs.push(addr);
      }
      meta.chunked.freenetChunks = newAddrs;
      if (newParityAddrs.length) meta.chunked.parityChunks = newParityAddrs;
      await this.put('files', id, meta);
      return true;
    }
    const get = async (i) => new Uint8Array(await (await this._fetch('GET', '/files/' + encodeURIComponent(id), undefined, undefined, { Range: `bytes=${i * (P + GCM)}-${i * (P + GCM) + chunkLen(meta, i) - 1}` })).arrayBuffer());
    try { await openChunk(newKey, await get(0), nonceBytes, 0, n); return false; } catch (_) { } // already done
    const { id: tmp } = await this._json('POST', '/files/begin');
    let sent = 0;
    for (let i = 0; i < n; i++) {
      const body = await sealChunk(newKey, await openChunk(oldKey, await get(i), nonceBytes, i, n), nonceBytes, i, n);
      await this._fetch('PUT', `/files/${tmp}/append`, body, undefined, { 'X-Offset': String(sent) });
      sent += body.length;
    }
    await this._json('POST', `/files/${tmp}/finish?replace=${encodeURIComponent(id)}`);
    return true;
  }

  /** @returns {Promise<Uint8Array>} the file, decrypted if it was uploaded encrypted. Pass the index entry as `meta` to save a lookup. */
  async downloadFile(id, { encrypted, meta } = {}) {
    this._needKey();
    if (meta === undefined && encrypted === undefined) meta = await this._get('files', id);
    if (meta?.chunked) return this.readFileRange(id, 0, meta.size, meta);
    encrypted ??= meta?.encrypted ?? false;
    const buf = new Uint8Array(await (await this._fetch('GET', '/files/' + encodeURIComponent(id))).arrayBuffer());
    return encrypted ? fromB64(await this.decrypt(new TextDecoder().decode(buf))) : buf;
  }

  async deleteFile(id) {
    this._needKey();
    await this._json('DELETE', '/files/' + encodeURIComponent(id)).catch((e) => { if (e.status !== 404) throw e; });
    return this._del('files', id);
  }

  // ─── Public share links ─────────────────────────────────────────────
  // A random key per share encrypts the item; the link is <server>/s/<id>#<key>. The server stores ciphertext only and the
  // #fragment is never sent to it. Revoke with unshare(). Your own list of links is an encrypted `shares` record.

  async _share(kind, ref, title, payload, bytes) {
    this._needKey();
    const raw = crypto.getRandomValues(new Uint8Array(32)), key = toB64u(raw);
    const cipher = await seal(await aesKey(raw), payload);
    if (this.mode === 'freenet') { // no server to host it: the link itself carries the encrypted item (cannot be revoked once handed out)
      if (cipher.length > 1.5 * 1024 * 1024) throw new Error('Too large for a Freenet link (max ~1 MB)');
      const id = toB64u(crypto.getRandomValues(new Uint8Array(12)));
      await this.put('shares', id, { id, kind, ref, title, key, cipher, createdAt: Date.now() });
      return { id, kind, title, url: this._shareUrl(id, key, cipher) };
    }
    const { id } = await (await this._fetch('POST', '/s', bytes ? new TextEncoder().encode(cipher) : { data: cipher })).json();
    await this.put('shares', id, { id, kind, ref, title, key, createdAt: Date.now() });
    return { id, kind, title, url: this._shareUrl(id, key) };
  }

  _shareUrl(id, key, cipher) {
    if (this.mode === 'freenet') return `${String(globalThis.location?.href || 'http://127.0.0.1:7509/').split('#')[0]}#fshare=${cipher}~${key}`;
    return `${this.server || globalThis.location?.origin || ''}/s/${id}#${key}`; }

  /** Public read-only link to one note. */
  async shareNote(soul) {
    const n = await this.getVaultNote(soul);
    if (!n) throw new Error('Note not found: ' + soul);
    return this._share('note', soul, n.title, { kind: 'note', title: n.title, body: n.body, cat: n.cat });
  }

  /** Public link to one file (re-encrypted with the share key; the original stays private). */
  async shareFile(id) {
    const f = await this._get('files', id);
    if (!f) throw new Error('File not found: ' + id);
    const data = await this.downloadFile(id);
    return this._share('file', id, f.name, { kind: 'file', name: f.name, type: f.type || 'application/octet-stream', data: toB64(data) }, true);
  }

  async listShares() {
    return (await this._readAll('shares')).filter(x => x.id && x.key)
      .map(({ key, cipher, ...x }) => ({ ...x, url: this._shareUrl(x.id, key, cipher) })).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Revoke a link: the ciphertext is deleted from the server (Freenet: only removed from your list, the link itself stays valid). */
  async unshare(id) {
    this._needKey();
    if (this.mode !== 'freenet') await this._json('DELETE', '/s/' + encodeURIComponent(id)).catch((e) => { if (e.status !== 404) throw e; });
    return this._del('shares', id);
  }

  // ─── Shared spaces ──────────────────────────────────────────────────
  // A space is a shared set of notes, tasks, events, files... under its own random key. openSpace() returns a *view* of this client:
  // the same methods (writeVaultNote, uploadFile, onTask...) but on the space's data. Members hold the key wrapped for their public key,
  // invite links carry it in the #fragment, so the server never sees it. Roles: owner, editor (read + write), viewer (read).

  /** Your hybrid P-256 + ML-KEM-768 key pair for spaces, made at first login (auto-upgrades legacy P-256 keys in place while preserving P-256 so existing w1 spaces stay readable). */
  async _kp() {
    if (this._base) return this._base._kp();
    if (this._kpc) return this._kpc;
    this._needKey();
    const makeHybrid = async () => {
      const kp = await crypto.subtle.generateKey(ECDH, true, ['deriveKey', 'deriveBits']);
      const p256Pub = toB64(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)));
      const p256Priv = toB64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)));
      const kem = ml_kem768.keygen();
      return {
        pub: 'pq1.' + p256Pub + '.' + toB64u(kem.publicKey),
        privPayload: { v: 2, p256: p256Priv, kem: toB64u(kem.secretKey) },
        priv: kp.privateKey,
        kemDk: kem.secretKey,
      };
    };
    const loadStored = async (pub, sealedPriv, saveUpgraded) => {
      const dec = await this.decrypt(sealedPriv);
      if (dec && typeof dec === 'object' && dec.v === 2 && typeof dec.p256 === 'string' && typeof dec.kem === 'string') {
        const priv = await crypto.subtle.importKey('pkcs8', fromB64(dec.p256), ECDH, false, ['deriveKey', 'deriveBits']);
        return { pub, priv, kemDk: fromB64u(dec.kem) };
      }
      const priv = await crypto.subtle.importKey('pkcs8', fromB64(dec), ECDH, false, ['deriveKey', 'deriveBits']);
      if (!String(pub).startsWith('pq1.')) {
        const kem = ml_kem768.keygen();
        const nextPub = 'pq1.' + pub + '.' + toB64u(kem.publicKey);
        const nextPriv = await this.encrypt({ v: 2, p256: dec, kem: toB64u(kem.secretKey) });
        try {
          await saveUpgraded(nextPub, nextPriv);
          return { pub: nextPub, priv, kemDk: kem.secretKey };
        } catch (e) {
          if (e?.status !== 400 && e?.status !== 409) throw e;
        }
      }
      return { pub, priv, kemDk: null };
    };
    if (this.mode === 'freenet') {
      const stored = this._safeStorageGet('orto_ecdh_kp');
      if (stored) {
        try {
          const parsed = JSON.parse(stored);
          return (this._kpc = await loadStored(parsed.pub, parsed.priv, (pub, priv) => {
            this._safeStorageSet('orto_ecdh_kp', JSON.stringify({ pub, priv }));
          }));
        } catch (_) {}
      }
      const h = await makeHybrid();
      this._safeStorageSet('orto_ecdh_kp', JSON.stringify({ pub: h.pub, priv: await this.encrypt(h.privPayload) }));
      return (this._kpc = { pub: h.pub, priv: h.priv, kemDk: h.kemDk });
    }
    for (let tries = 0; ; tries++) {
      const me = await this._json('GET', '/keys');
      if (me.pub && me.priv) {
        return (this._kpc = await loadStored(me.pub, me.priv, async (pub, priv) => {
          await this._json('POST', '/keys', { pub, priv });
        }));
      }
      const h = await makeHybrid();
      try { await this._json('POST', '/keys', { pub: h.pub, priv: await this.encrypt(h.privPayload) }); }
      catch (e) { if (e.status === 409 && tries < 2) continue; throw e; } // another device was first: use its keys
      return (this._kpc = { pub: h.pub, priv: h.priv, kemDk: h.kemDk });
    }
  }

  _spaceOnly() { if (!this._space) throw new Error('Open a space first: openSpace(id)'); }
  _spaceOwner() { this._spaceOnly(); if (this._role !== 'owner') throw new Error('Only the owner of the space can do that'); }

  // Freenet: the list of your spaces (with their keys) is one record of your vault, encrypted with your key, so it is
  // private and comes back on every visit and device. shortcut: the whole list is last-write-wins, two devices joining at once may drop one join.
  async _fnSpaces() {
    const base = this._base || this, k = base._vaultPrefix() + 'spaces:list', raw = base._safeStorageGet(k);
    if (raw) { const r = JSON.parse(raw); return r.deleted ? [] : base.decrypt(r.data); }
    let old = []; // before: plain JSON under one key shared by every account in this browser
    try { old = JSON.parse(base._safeStorageGet('orto_freenet_spaces') || '[]'); } catch (_) {}
    if (old.length) { await base._fnSaveSpaces(old); base._safeStorageRemove('orto_freenet_spaces'); }
    return old;
  }

  async _fnSaveSpaces(list) {
    const base = this._base || this, rec = { soul: 'list', data: await base.encrypt(list), encrypted: true, updatedAt: Date.now() };
    base._safeStorageSet(base._vaultPrefix() + 'spaces:list', JSON.stringify(rec));
    base._vaultQueue('spaces', 'list', rec);
    for (const s of base._subs || []) if (s.coll === '_spaces') try { s.handle({}); } catch (_) {}
  }

  /** Your spaces and pending invitations: [{id, name, role, status: 'active'|'pending', invitedBy, createdAt}]. */
  async spaces() {
    const kp = await this._kp();
    if (this.mode === 'freenet') {
      let list = [];
      list = await this._fnSpaces();
      return Promise.all(list.map(async (m) => {
        let name = m.name;
        if (!name && m.wrapped) {
          try { const p = await unwrap(kp, m.wrapped); name = p.name; } catch (_) { name = '(unreadable)'; }
        }
        return {
          id: m.id,
          name: name || m.id,
          role: m.role || 'owner',
          status: m.status || 'active',
          invitedBy: m.invitedBy || 'P2P',
          createdAt: m.createdAt || Date.now()
        };
      }));
    }
    return Promise.all((await this._json('GET', '/sp')).map(async (m) => ({ id: m.id, name: (await unwrap(kp, m.wrapped).catch(() => ({}))).name || '(unreadable)', role: m.role, status: m.status, invitedBy: m.invitedBy, createdAt: m.createdAt })));
  }

  async createSpace(name) {
    name = String(name ?? '').trim().slice(0, 80);
    if (!name) throw new Error('name is required');
    const kp = await this._kp();
    if (this.mode === 'freenet') {
      const id = 'sp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const wrapped = await wrapFor(kp.pub, { name, key: toB64u(raw) });
      let list = [];
      list = await this._fnSpaces();
      list.push({ id, name, role: 'owner', status: 'active', wrapped, rawKey: toB64u(raw), createdAt: Date.now() });
      await this._fnSaveSpaces(list);
      return this.openSpace(id);
    }
    const { id } = await this._json('POST', '/sp', { wrapped: await wrapFor(kp.pub, { name, key: toB64u(crypto.getRandomValues(new Uint8Array(32))) }) });
    return this.openSpace(id);
  }

  /** @returns a view of this client on space `id` (an owner's interrupted key rotation is finished first) */
  async openSpace(id) {
    const base = this._base || this, kp = await base._kp();
    if (base.mode === 'freenet') {
      let list = [];
      list = await base._fnSpaces();
      const m = list.find((x) => String(x.id) === String(id));
      if (!m) throw new Error('No such space: ' + id);
      let raw;
      if (m.rawKey) {
        raw = fromB64u(m.rawKey);
      } else if (m.wrapped) {
        const p = await unwrap(kp, m.wrapped);
        raw = fromB64u(p.key);
      } else {
        throw new Error('Space key missing');
      }
      const v = Object.create(base);
      Object.assign(v, {
        key: await aesKey(raw),
        _raw: raw,
        _prevRaw: null,
        _prev: null,
        _base: base,
        _space: m.id,
        _role: m.role || 'owner',
        spaceId: m.id,
        spaceName: m.name,
        spaceRole: m.role || 'owner',
        _subs: null,
        _abort: null,
        _closed: false
      });
      (base._views ??= new Set()).add(v);
      // every member holding the space key derives the same vault identity, so they all read and write it
      const secret = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...new TextEncoder().encode('orto-space-v1|'), ...raw]))));
      await v._vaultStart(secret).catch((e) => console.warn('[Freenet] space sync off:', e));
      return v;
    }
    const m = (await base._json('GET', '/sp')).find((x) => x.id === Number(id));
    if (!m) throw new Error('No such space: ' + id);
    if (m.status !== 'active') throw new Error('Accept the invitation first');
    const p = await unwrap(kp, m.wrapped), raw = fromB64u(p.key), prevRaw = p.prev ? fromB64u(p.prev) : null;
    const v = Object.create(base);
    Object.assign(v, { key: await aesKey(raw), _raw: raw, _prevRaw: prevRaw, _prev: prevRaw && await aesKey(prevRaw), _base: base, _space: m.id, _role: m.role, spaceId: m.id, spaceName: p.name, spaceRole: m.role, _subs: null, _abort: null, _closed: false });
    (base._views ??= new Set()).add(v);
    if (prevRaw && m.role === 'owner') await v.rotateKey();
    return v;
  }

  /** Accept an invitation, then open the space. */
  async acceptInvite(id) {
    const base = this._base || this;
    if (base.mode === 'freenet') {
      let list = [];
      list = await base._fnSpaces();
      const m = list.find(x => String(x.id) === String(id));
      if (m) { m.status = 'active'; await base._fnSaveSpaces(list); }
      return this.openSpace(id);
    }
    await this._json('POST', `/sp/${Number(id)}/accept`);
    return this.openSpace(id);
  }

  /** Decline an invitation, or leave a space you do not own. */
  async leaveSpace(id) {
    const base = this._base || this;
    if (base.mode === 'freenet') {
      let list = [];
      list = await base._fnSpaces();
      list = list.filter((x) => String(x.id) !== String(id));
      await base._fnSaveSpaces(list);
      return { left: id };
    }
    return this._json('DELETE', `/sp/${Number(id)}/members/${encodeURIComponent((this._base || this).username)}`);
  }

  /** Called when your invitations or memberships change (also once at the start). */
  onSpaces(callback) {
    const base = this._base || this, sub = { coll: '_spaces', sync: async () => callback(), handle: () => callback() };
    base._stream();
    base._subs.add(sub);
    callback();
    return () => base._subs.delete(sub);
  }

  /** A view on your own data with its own event stream, independent of the others: what an app switches to when it leaves a space. */
  personal() {
    const base = this._base || this;
    const v = Object.assign(Object.create(base), { _base: base, _subs: null, _abort: null, _closed: false });
    (base._views ??= new Set()).add(v);
    return v;
  }

  // Everything below runs on a space view.

  /** [{name, role, status, fingerprint}] */
  async members() {
    this._spaceOnly();
    const base = this._base || this;
    if (base.mode === 'freenet') {
      let membersList = [];
      try { membersList = JSON.parse(base._safeStorageGet(`orto_freenet_members_${this._space}`) || '[]'); } catch (_) {}
      const kp = await base._kp();
      const meFp = await fingerprint(kp.pub);
      return [
        { name: 'You (' + meFp + ')', role: this._role, status: 'active', fingerprint: meFp },
        ...membersList
      ];
    }
    return Promise.all((await this._json('GET', `/sp/${this._space}/members`)).map(async ({ pub, ...m }) => ({ ...m, fingerprint: pub ? await fingerprint(pub) : null })));
  }

  /** Invite a registered user or a public key. */
  async invite(userOrPubkey, role = 'editor') {
    this._spaceOwner();
    const target = String(userOrPubkey ?? '').trim();
    if (!target) throw new Error('Public key is required');
    if (!SPACE_ROLES.includes(role)) throw new Error('role must be editor or viewer');
    const base = this._base || this;
    if (base.mode === 'freenet') {
      const wrapped = await wrapFor(target, { name: this.spaceName, key: toB64u(this._raw), role });
      const fp = await fingerprint(target);
      const url = `${globalThis.location?.origin || ''}${globalThis.location?.pathname || ''}#join=dir.${toB64u(new TextEncoder().encode(JSON.stringify({ id: this.spaceId, w: wrapped })))}`;
      let membersList = [];
      try { membersList = JSON.parse(base._safeStorageGet(`orto_freenet_members_${this._space}`) || '[]'); } catch (_) {}
      membersList.push({ name: target.slice(0, 10) + '…', role, status: 'invited', fingerprint: fp, pub: target });
      base._safeStorageSet(`orto_freenet_members_${this._space}`, JSON.stringify(membersList));
      return { user: target.slice(0, 10) + '…', role, fingerprint: fp, inviteUrl: url };
    }
    const name = target.toLowerCase();
    const who = await this._json('GET', '/u/' + encodeURIComponent(name));
    if (!who.pub) throw new Error(name + ' has to sign in once with an up-to-date Orto before they can be invited');
    await this._json('POST', `/sp/${this._space}/members`, { user: name, role, wrapped: await wrapFor(who.pub, { name: this.spaceName, key: toB64u(this._raw) }) });
    return { user: name, role, fingerprint: await fingerprint(who.pub) };
  }

  setRole(user, role) {
    this._spaceOwner();
    if (!SPACE_ROLES.includes(role)) throw new Error('role must be editor or viewer');
    const base = this._base || this;
    if (base.mode === 'freenet') return { user, role };
    return this._json('PUT', `/sp/${this._space}/members/${encodeURIComponent(String(user).trim().toLowerCase())}`, { role });
  }

  /** Remove a member and rotate the key, so what they kept (or the server's backups) cannot open what is written from now on. */
  async removeMember(user) {
    this._spaceOwner();
    const base = this._base || this;
    if (base.mode === 'freenet') {
      let membersList = [];
      try { membersList = JSON.parse(base._safeStorageGet(`orto_freenet_members_${this._space}`) || '[]'); } catch (_) {}
      membersList = membersList.filter(m => m.name !== user && m.fingerprint !== user);
      base._safeStorageSet(`orto_freenet_members_${this._space}`, JSON.stringify(membersList));
      return { removed: user };
    }
    await this._json('DELETE', `/sp/${this._space}/members/${encodeURIComponent(String(user).trim().toLowerCase())}`);
    await this.rotateKey();
    return { removed: user };
  }

  /**
   * New space key: wrapped for yourself first (with the old one next to it), data re-encrypted, then wrapped for everyone else.
   * Interrupted? openSpace() finishes it. Other members open the space again to pick up the new key.
   */
  async rotateKey() {
    this._spaceOwner();
    const base = this._base || this;
    if (base.mode === 'freenet') return;
    const kp = await this._kp(), put = async (name, pub, raw, prev) => this._json('PUT', `/sp/${this._space}/members/${encodeURIComponent(name)}`, { wrapped: await wrapFor(pub, { name: this.spaceName, key: toB64u(raw), ...(prev && { prev: toB64u(prev) }) }) });
    if (!this._prevRaw) {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      await put(this.username, kp.pub, raw, this._raw);
      Object.assign(this, { _prev: this.key, _prevRaw: this._raw, key: await aesKey(raw), _raw: raw });
    }
    await this._rekeyAll(this._prev, this.key);
    for (const m of await this._json('GET', `/sp/${this._space}/members`)) if (m.name !== this.username && m.pub) await put(m.name, m.pub, this._raw);
    await put(this.username, kp.pub, this._raw);
    Object.assign(this, { _prev: null, _prevRaw: null });
  }

  /** Delete the space and everything in it, for everyone. */
  async deleteSpace() {
    this._spaceOwner();
    const base = this._base || this;
    if (base.mode === 'freenet') {
      let list = [];
      list = await base._fnSpaces();
      list = list.filter((x) => String(x.id) !== String(this._space));
      await base._fnSaveSpaces(list);
      return { deleted: this._space };
    }
    return this._json('DELETE', `/sp/${this._space}`);
  }

  // Invite link: <server>/app#join=<token>.<name and key>. Any registered user who opens it joins with the link's role; the key lives in
  // the #fragment, the server never sees it. Revoke it with revokeLink() (members who already joined stay).
  _joinUrl(token) { return `${this.server || globalThis.location?.origin || ''}/app#join=${token}.${toB64u(new TextEncoder().encode(JSON.stringify({ n: this.spaceName, k: toB64u(this._raw) })))}`; }

  async createLink(role = 'viewer') {
    this._spaceOwner();
    if (!SPACE_ROLES.includes(role)) throw new Error('role must be editor or viewer');
    const base = this._base || this;
    if (base.mode === 'freenet') {
      const token = 'lnk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const payload = toB64u(new TextEncoder().encode(JSON.stringify({ id: this.spaceId, n: this.spaceName, k: toB64u(this._raw), r: role })));
      const url = `${globalThis.location?.origin || ''}${globalThis.location?.pathname || ''}#join=cap.${token}.${payload}`;
      let links = [];
      try { links = JSON.parse(base._safeStorageGet(`orto_freenet_links_${this._space}`) || '[]'); } catch (_) {}
      links.push({ token, role, url });
      base._safeStorageSet(`orto_freenet_links_${this._space}`, JSON.stringify(links));
      return { token, role, url };
    }
    const { token } = await this._json('POST', `/sp/${this._space}/links`, { role });
    return { token, role, url: this._joinUrl(token) };
  }

  async listLinks() {
    this._spaceOwner();
    const base = this._base || this;
    if (base.mode === 'freenet') {
      let links = [];
      try { links = JSON.parse(base._safeStorageGet(`orto_freenet_links_${this._space}`) || '[]'); } catch (_) {}
      return links;
    }
    return (await this._json('GET', `/sp/${this._space}/links`)).map((l) => ({ ...l, url: this._joinUrl(l.token) }));
  }

  revokeLink(token) {
    this._spaceOwner();
    const base = this._base || this;
    if (base.mode === 'freenet') {
      let links = [];
      try { links = JSON.parse(base._safeStorageGet(`orto_freenet_links_${this._space}`) || '[]'); } catch (_) {}
      links = links.filter((x) => x.token !== token);
      base._safeStorageSet(`orto_freenet_links_${this._space}`, JSON.stringify(links));
      return { revoked: token };
    }
    return this._json('DELETE', `/sp/${this._space}/links/${encodeURIComponent(token)}`);
  }

  /** Join through an invite link (you must be signed in). @returns the space view */
  async joinLink(link) {
    const base = this._base || this;
    const hash = (/#join=([^#]*)$/.exec(String(link).trim()) || [])[1] || String(link).trim().replace(/^#join=/, '');
    if (!hash) throw new Error('Not an Orto invite link');

    const kp = await base._kp();

    // 1. Direct Public-Key wrapped invite: dir.<base64url>
    if (hash.startsWith('dir.')) {
      const rawPayload = hash.slice(4);
      let data;
      try { data = JSON.parse(new TextDecoder().decode(fromB64u(rawPayload))); } catch (_) {}
      if (!data?.w) throw new Error('Invalid direct invite payload');
      const unwrapped = await unwrap(kp, data.w);
      if (!unwrapped?.key) throw new Error('Could not decrypt invite: this invite was encrypted for a different public key');
      const spaceId = data.id || ('sp_' + Date.now().toString(36));
      let list = [];
      list = await base._fnSpaces();
      if (!list.some(x => String(x.id) === String(spaceId))) {
        list.push({ id: spaceId, name: unwrapped.name || 'Shared Space', role: unwrapped.role || 'editor', status: 'active', rawKey: unwrapped.key, createdAt: Date.now() });
        await base._fnSaveSpaces(list);
      }
      return base.openSpace(spaceId);
    }

    // 2. Open Capability link: cap.<token>.<payload>
    if (hash.startsWith('cap.')) {
      const parts = hash.split('.');
      const payloadB64 = parts[2] || parts[1];
      let p;
      try { p = JSON.parse(new TextDecoder().decode(fromB64u(payloadB64))); } catch (_) {}
      if (!p?.k || !p?.id) throw new Error('Invalid capability invite link');
      let list = [];
      list = await base._fnSpaces();
      if (!list.some(x => String(x.id) === String(p.id))) {
        list.push({ id: p.id, name: p.n || 'Shared Space', role: p.r || 'viewer', status: 'active', rawKey: p.k, createdAt: Date.now() });
        await base._fnSaveSpaces(list);
      }
      return base.openSpace(p.id);
    }

    // 3. Fallback: legacy server link
    const [token, payload] = hash.split('.');
    let p; try { p = JSON.parse(new TextDecoder().decode(fromB64u(payload))); } catch (_) {}
    if (!token || !p?.k) throw new Error('Invalid invite link');
    if (base.mode === 'freenet') {
      const spaceId = 'sp_' + Date.now().toString(36);
      let list = [];
      list = await base._fnSpaces();
      list.push({ id: spaceId, name: p.n || 'Shared Space', role: 'editor', status: 'active', rawKey: p.k, createdAt: Date.now() });
      await base._fnSaveSpaces(list);
      return base.openSpace(spaceId);
    }
    const { id } = await base._json('POST', '/sp/join/' + encodeURIComponent(token), { wrapped: await wrapFor(kp.pub, { name: String(p?.n || 'Shared space'), key: p.k }) });
    return base.openSpace(id);
  }

  /** Copy a record (`coll`: vault, calendar, tasks, bookmarks, contacts, secrets, feeds) or a file (`coll` 'files') from this client or space view into `dest` (another view, or the client itself for the way back). */
  async copyTo(dest, coll, soul) {
    if (!COLLECTIONS.includes(coll) || coll === 'shares') throw new Error('Cannot copy from ' + coll);
    const r = await this._get(coll, soul);
    if (!r) throw new Error('Not found: ' + soul);
    if (coll === 'files') {
      if (!r.id) throw new Error('Not a file: ' + soul);
      const { name, type, thumb, addedAt, folder, album, playlist } = r;
      return dest.uploadFileChunked(new Blob([await this.downloadFile(soul, { meta: r })]), name, { type, thumb, addedAt, folder, album, playlist });
    }
    const { soul: _s, updatedAt, ...rest } = r;
    return dest.put(coll, soul, rest);
  }

  // ─── Account: password, export, import ──────────────────────────────

  async _openEither(cipher, oldKey, newKey) {
    for (const [key, fresh] of [[oldKey, false], [newKey, true]]) { try { return { v: await unseal(key, cipher), fresh }; } catch (_) {} }
    return null;
  }

  /** Re-encrypt every file and record from `oldKey` to `newKey`. Safe to run twice: what is already on the new key is left alone. */
  async _rekeyAll(oldKey, newKey) {
    const open = (cipher) => this._openEither(cipher, oldKey, newKey);
    const recs = async (coll) => (await this._json('GET', '/c/' + coll)).filter(r => typeof r.data === 'string');
    await chunked(await recs('files'), async (r) => { // file contents first
      const meta = await open(r.data);
      if (!meta?.v.encrypted || meta.fresh) return; // the entry is converted after its contents: a fresh one is done
      if (meta.v.chunked) { await this._rekeyChunked(r.soul, meta.v, oldKey, newKey); return; }
      const blob = await open(new TextDecoder().decode(new Uint8Array(await (await this._fetch('GET', '/files/' + encodeURIComponent(r.soul))).arrayBuffer())));
      if (blob && !blob.fresh) await this._fetch('PUT', '/files/' + encodeURIComponent(r.soul), new TextEncoder().encode(await seal(newKey, blob.v)));
    }, 5);
    for (const coll of COLLECTIONS) {
      await chunked(await recs(coll), async (r) => {
        const o = await open(r.data);
        if (o && !o.fresh) await this._json('PUT', `/c/${coll}/${encodeURIComponent(r.soul)}`, { data: await seal(newKey, o.v), encrypted: true });
      });
    }
  }

  /**
   * Change the password. Your key comes from it, so every encrypted record and file is re-encrypted first, then the login secret
   * is swapped and all other sessions are signed out. Safe to re-run with the same passwords if it was interrupted (already
   * converted items are skipped, and the old password keeps working until the last step). Export first anyway.
   */
  async changePassword(newPassword) {
    this._needKey();
    if (this.mode === 'freenet') throw new Error('Password change is not supported in Freenet mode (password derives vault identity)');
    if (this._space) throw new Error('Change the password on your own account, not on a space');
    const next = await deriveKeys(this.username, newPassword);
    await this._json('POST', '/password', { auth: this._auth, newAuth: next.auth, check: true }); // fail now (wrong session, demo account...) rather than after re-encrypting
    await this._rekeyAll(this.key, next.key);
    const me = await this._json('GET', '/keys'); // the sealed private key of the shared spaces moves to the new key too
    if (me.priv) { const o = await this._openEither(me.priv, this.key, next.key); if (o && !o.fresh) await this._json('POST', '/keys', { pub: me.pub, priv: await seal(next.key, o.v) }); }
    await this._json('POST', '/password', { auth: this._auth, newAuth: next.auth });
    const oldKey = this.key;
    Object.assign(this, { key: next.key, _auth: next.auth, _recovery: next.recovery });
    // The other sessions are out only now: convert what they wrote with the old key while the first pass ran.
    try { await this._rekeyAll(oldKey, next.key); }
    catch (e) { return { status: 'changed', warning: `Password changed, but the final check failed (${e.message}): items saved from another device during the change may be unreadable` }; }
    return { status: 'changed' };
  }

  /** The recovery key of this account (see login's `recoveryKey`). Keep it offline: it opens your data like the password. */
  recoveryKey() {
    this._needKey();
    if (this._space) throw new Error('The recovery key belongs to your own account, not to a space');
    return this._recovery;
  }

  /**
   * Two-factor sign-in for this account. 'status' -> { enabled, recoveryLeft }; 'setup' -> { secret, uri } for an authenticator app;
   * 'enable' with a code from it -> { recovery } (10 one-time codes, shown only now; other sessions are signed out);
   * 'disable' with a code or a recovery code. Codes protect the sign-in, not the encryption, which still comes from the password.
   */
  twoFactor(action = 'status', otp = null) {
    return action === 'status' ? this._json('GET', '/2fa') : this._json('POST', '/2fa', { auth: this._auth, action, otp });
  }

  /**
   * Everything decrypted as one JSON-able object (notes, events, tasks, bookmarks, contacts, secrets, file index, blog posts and,
   * unless `files: false`, file contents as base64). Plain text: keep it somewhere safe. Share links are not included.
   */
  async exportAll({ files = true, onProgress, onError } = {}) {
    this._needKey();
    const out = { format: 'orto-export', version: 1, user: this.username, exportedAt: Date.now(), collections: {}, files: {}, posts: this._space ? [] : await this._json('GET', '/c/posts') }; // a space has no public posts
    for (const coll of COLLECTIONS.filter(c => c !== 'shares')) out.collections[coll] = await this._readAll(coll);
    if (files) {
      const list = out.collections.files.filter(f => f.id);
      let done = 0;
      await chunked(list, async (f) => {
        try { out.files[f.id] = toB64(await this.downloadFile(f.id, { meta: f })); }
        catch (err) { onError?.({ id: f.id, name: f.name, error: err }); }
        finally { onProgress?.({ done: ++done, total: list.length, name: f.name }); }
      }, 5);
    }
    return out; // see exportZip() for streaming files as real decrypted files in a ZIP archive
  }

  /**
   * Export everything into a ZIP Blob containing `orto-backup.json` (metadata + all collections) and, unless `files: false`,
   * the decrypted files under `files/<folder>/...`. Avoids Base64 overhead and keeps real files accessible.
   */
  async exportZip({ files = true, onProgress } = {}) {
    const manifest = await this.exportAll({ files: false });
    manifest.filePaths = {};
    const entries = [];
    const used = new Set();
    const failed = [];
    if (files) {
      const list = manifest.collections.files.filter(f => f.id);
      let done = 0;
      await chunked(list, async (f) => {
        try {
          const bytes = await this.downloadFile(f.id, { meta: f });
          const relPath = zipSafePath(f.folder ? `files/${f.folder}` : 'files', f.name, used, f.id);
          entries.push({ name: relPath, data: bytes, mtime: f.addedAt });
          manifest.filePaths[f.id] = relPath;
        } catch (err) {
          failed.push({ id: f.id, name: f.name, error: err?.message || String(err) });
        } finally {
          onProgress?.({ done: ++done, total: list.length, name: f.name });
        }
      }, 4);
      entries.sort((a, b) => a.name.localeCompare(b.name));
    }
    entries.unshift({ name: 'orto-backup.json', data: JSON.stringify(manifest, null, 2), mtime: manifest.exportedAt });
    return { blob: buildZip(entries), fileCount: Object.keys(manifest.filePaths).length, failed, manifest };
  }

  /** Load an exportAll() result into this account (same souls overwrite; files with the same name, size and date are skipped). */
  async importAll(data, { readFile, onProgress } = {}) {
    this._needKey();
    if (!['orto-export', 'zenos-export'].includes(data?.format)) throw new Error('Not an Orto export');
    const done = { records: 0, posts: 0, files: 0, failed: [] };
    const putAll = (items, write, countKey, coll) => chunked(items || [], async (item) => {
      const { soul, updatedAt, ...rest } = item || {};
      const id = soul || this._newSoul(coll === 'secrets' ? 'sc-' : coll.slice(0, 2) + '-');
      try {
        await write(id, rest);
        done[countKey]++;
      } catch (err) {
        done.failed.push({ coll, soul: id, error: err?.message || String(err) });
      }
    }, 5);
    for (const coll of COLLECTIONS.filter(c => c !== 'files' && c !== 'shares')) {
      await putAll(data.collections?.[coll], (soul, rest) => this.put(coll, soul, rest), 'records', coll);
    }
    if (!this._space) {
      await putAll(data.posts, (soul, rest) => this._json('PUT', `/c/posts/${encodeURIComponent(soul)}`, rest), 'posts', 'posts');
    }
    const sig = (f) => `${f.name}|${f.size}|${f.addedAt}`; // new ids are assigned on upload, so match files by content metadata
    const have = new Set((await this.listFiles()).map(sig));
    const fileList = (data.collections?.files || []).filter(f => f.id && !have.has(sig(f)));
    let fileDone = 0;
    for (const f of fileList) {
      try {
        let bytes = null;
        if (data.files?.[f.id]) bytes = fromB64(data.files[f.id]);
        else if (readFile && data.filePaths?.[f.id]) {
          const raw = await readFile(data.filePaths[f.id]);
          if (raw) bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        }
        if (!bytes) continue;
        const opts = { encrypt: f.encrypted !== false, type: f.type, thumb: f.thumb, addedAt: f.addedAt, folder: f.folder, album: f.album, playlist: f.playlist };
        if (f.chunked) await this.uploadFileChunked(bytes, f.name, opts);
        else await this.uploadFile(bytes, f.name, opts);
        done.files++;
      } catch (err) {
        done.failed.push({ coll: 'files', soul: f.id, name: f.name, error: err?.message || String(err) });
      } finally {
        onProgress?.({ done: ++fileDone, total: fileList.length, name: f.name });
      }
    }
    const groups = (data.collections?.files || []).find((r) => r.soul === '_groups'); // empty folders and albums
    if (groups) {
      const cur = await this.fileGroups();
      await this.put('files', '_groups', Object.fromEntries(['folders', 'albums', 'playlists'].map((k) => [k, [...new Set([...cur[k], ...(groups[k] || [])])].sort()])));
    }
    return done;
  }

  /** Load an exportZip() archive into this account. */
  async importZip(zipInput, { onProgress } = {}) {
    const entries = await readZip(zipInput);
    let manifestBytes = entries.get('orto-backup.json');
    if (!manifestBytes) {
      for (const [name, val] of entries) {
        if (!name.toLowerCase().endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(new TextDecoder().decode(val));
          if (['orto-export', 'zenos-export'].includes(parsed?.format)) { manifestBytes = val; break; }
        } catch (_) {}
      }
    }
    if (!manifestBytes) throw new Error('Not an Orto backup ZIP (missing orto-backup.json)');
    const data = JSON.parse(new TextDecoder().decode(manifestBytes));
    return this.importAll(data, { readFile: (p) => entries.get(p) ?? entries.get(String(p).replace(/^\/+/, '')), onProgress });
  }

  // ─── Bookmarks ──────────────────────────────────────────────────────

  /** Soul is derived from the URL, so saving or importing the same URL twice updates one record. */
  async writeBookmark({ url, title = '', folder = '', tags = [], addedAt = Date.now(), trash = false }) {
    this._needKey();
    if (!/^https?:\/\//i.test(url || '')) throw new Error('url must be http(s)');
    return this.put('bookmarks', await bookmarkSoul(url), { url, title: title || url, folder, tags, addedAt, trash: !!trash });
  }

  async importBookmarksHtml(html) {
    const results = [];
    const items = parseBookmarksHtml(html);
    for (let i = 0; i < items.length; i += 100) results.push(...await Promise.allSettled(items.slice(i, i + 100).map(b => this.writeBookmark(b))));
    return { imported: results.filter(r => r.status === 'fulfilled').length, failed: results.filter(r => r.status === 'rejected').length };
  }

  /** Bookmarks, newest first; `folder` = path prefix, `query` = space-separated keywords that must all match. */
  async readBookmarks({ folder = null, query = null, includeTrash = false } = {}) {
    const w = words(query);
    return (await this._readAll('bookmarks'))
      .filter(bm => (includeTrash || !bm.trash) && bm.url && (!folder || bm.folder === folder || bm.folder.startsWith(folder + '/')) && matches(w, bm.title, bm.url, bm.folder, bm.tags || []))
      .sort((a, b) => b.addedAt - a.addedAt);
  }

  /** Apply many edits at once: each `{ soul, title?, folder?, tags? }`; omitted fields, `url` and `addedAt` are kept. */
  async updateBookmarks(changes) {
    const bySoul = new Map((await this.readBookmarks({ includeTrash: true })).map(b => [b.soul, b]));
    const missing = [], jobs = [];
    for (const { soul, ...patch } of changes) {
      const cur = bySoul.get(soul);
      if (!cur) { missing.push(soul); continue; }
      const { title = cur.title, folder = cur.folder, tags = cur.tags, trash = cur.trash } = patch;
      jobs.push({ ...cur, title, folder, tags, trash });
    }
    let updated = 0, failed = 0;
    for (let i = 0; i < jobs.length; i += 50) {
      const res = await Promise.allSettled(jobs.slice(i, i + 50).map(({ soul, updatedAt, ...bm }) => this.writeBookmark(bm)));
      updated += res.filter(r => r.status === 'fulfilled').length;
      failed += res.filter(r => r.status === 'rejected').length;
    }
    return { updated, missing, failed };
  }

  async updateBookmark(soul, patch) {
    const r = await this.updateBookmarks([{ soul, ...patch }]);
    if (r.missing.length) throw new Error('Bookmark not found: ' + soul);
    if (r.failed) throw new Error('Update failed');
    return { soul, status: 'updated' };
  }

  async exportBookmarksHtml({ folder = null } = {}) { return bookmarksToHtml(await this.readBookmarks({ folder })); }
  async getBookmark(soul, { includeTrash = false } = {}) { const b = await this._get('bookmarks', soul); return b && (includeTrash || !b.trash) && b.url ? b : null; }
  async trashBookmark(soul) {
    const b = await this.getBookmark(soul, { includeTrash: true });
    if (!b) throw new Error('Bookmark not found: ' + soul);
    return this.writeBookmark({ ...b, soul, trash: true });
  }
  async restoreBookmark(soul) {
    const b = await this.getBookmark(soul, { includeTrash: true });
    if (!b) throw new Error('Bookmark not found: ' + soul);
    return this.writeBookmark({ ...b, soul, trash: false });
  }
  deleteBookmark(soul) { return this._del('bookmarks', soul); }
  onBookmark(callback, known) { return this._on('bookmarks', callback, (b) => /^https?:\/\//i.test(b.url), false, known); }

  // ─── Contacts ───────────────────────────────────────────────────────

  /** `pub` is an optional Orto username, so a contact can be an Orto user too. */
  async writeContact({ soul = null, name, emails = [], phones = [], org = '', notes = '', tags = [], pub = '', addedAt = Date.now(), trash = false }) {
    if (!name || !String(name).trim()) throw new Error('name is required.');
    return this.put('contacts', soul || this._newSoul('ct-'), { name: String(name).trim(), emails: asList(emails), phones: asList(phones), org, notes, tags: asList(tags).map(t => t.replace(/^#/, '')), pub, addedAt, trash: !!trash });
  }

  async getContact(soul, { includeTrash = false } = {}) { const c = await this._get('contacts', soul); return c && (includeTrash || !c.trash) ? c : null; }
  async trashContact(soul) {
    const c = await this.getContact(soul, { includeTrash: true });
    if (!c) throw new Error('Contact not found: ' + soul);
    return this.writeContact({ ...c, soul, trash: true });
  }
  async restoreContact(soul) {
    const c = await this.getContact(soul, { includeTrash: true });
    if (!c) throw new Error('Contact not found: ' + soul);
    return this.writeContact({ ...c, soul, trash: false });
  }

  async readContacts({ query = null, tag = null, includeTrash = false } = {}) {
    const w = words(query);
    return (await this._readAll('contacts'))
      .filter(c => (includeTrash || !c.trash) && (!tag || (c.tags || []).includes(tag.replace(/^#/, ''))) && matches(w, c.name, c.org, c.notes, c.pub, c.emails || [], c.phones || [], c.tags || []))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  deleteContact(soul) { return this._del('contacts', soul); }
  onContact(callback) { return this._on('contacts', callback); }

  async importContactsVcf(text) {
    const r = await Promise.allSettled(parseVcf(text).map(c => this.writeContact(c)));
    return { imported: r.filter(x => x.status === 'fulfilled').length, failed: r.filter(x => x.status === 'rejected').length };
  }

  async exportContactsVcf(opts) { return contactsToVcf(await this.readContacts(opts)); }

  // ─── Secrets: passwords, API keys, notes ────────────────────────────

  async writeSecret({ soul = null, name, kind = 'password', username = '', secret, url = '', notes = '', tags = [], createdAt = Date.now(), trash = false }) {
    if (!name || !String(name).trim()) throw new Error('name is required.');
    if (secret === undefined || secret === null || secret === '') throw new Error('secret is required.');
    return this.put('secrets', soul || this._newSoul('sc-'), { name: String(name).trim(), kind, username, secret: String(secret), url, notes, tags: asList(tags).map(t => t.replace(/^#/, '')), createdAt, trash: !!trash });
  }

  async getSecret(soul, { includeTrash = false } = {}) { const s = await this._get('secrets', soul); return s && (includeTrash || !s.trash) ? s : null; }
  async trashSecret(soul) {
    const s = await this.getSecret(soul, { includeTrash: true });
    if (!s) throw new Error('Secret not found: ' + soul);
    return this.writeSecret({ ...s, soul, trash: true });
  }
  async restoreSecret(soul) {
    const s = await this.getSecret(soul, { includeTrash: true });
    if (!s) throw new Error('Secret not found: ' + soul);
    return this.writeSecret({ ...s, soul, trash: false });
  }

  /** `query` matches name/username/url/notes/tags, never the secret value itself. */
  async readSecrets({ query = null, kind = null, tag = null, includeTrash = false } = {}) {
    const w = words(query);
    return (await this._readAll('secrets'))
      .filter(x => (includeTrash || !x.trash) && (!kind || x.kind === kind) && (!tag || (x.tags || []).includes(tag.replace(/^#/, ''))) && matches(w, x.name, x.username, x.url, x.notes, x.tags || []))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Import a password manager CSV. Entries already here (same name, username, url and value) are skipped, trashed ones too. */
  async importSecretsCsv(text) { return this._importSecrets(parseSecretsCsv(text)); }
  /** Same for any supported export file, as bytes: see parseSecretsFile. */
  async importSecretsFile(bytes, opts) { return this._importSecrets(await parseSecretsFile(bytes, opts)); }
  async _importSecrets(items) {
    const key = s => JSON.stringify([s.name.trim(), s.username, s.url, s.secret]);
    const seen = new Set((await this.readSecrets({ includeTrash: true })).map(key));
    const fresh = items.filter(s => !seen.has(key(s)) && seen.add(key(s)));
    const results = [];
    for (let i = 0; i < fresh.length; i += 100) results.push(...await Promise.allSettled(fresh.slice(i, i + 100).map(s => this.writeSecret(s))));
    const failed = results.filter(r => r.status === 'rejected').length;
    return { imported: fresh.length - failed, skipped: items.length - fresh.length, failed };
  }

  deleteSecret(soul) { return this._del('secrets', soul); }

  // ─── Feeds: RSS/Atom subscriptions (the list is encrypted; articles are fetched live) ─────────────

  /** Subscribe to a feed URL. The same URL twice is one subscription. Does not fetch: use fetchFeed() for the title. */
  async addFeed(url, { title = '', folder = '' } = {}) {
    if (!httpUrl(url)) throw new Error('A feed needs an http(s) URL.');
    const soul = (await bookmarkSoul(url)).replace('bm-', 'fd-'), old = await this._get('feeds', soul);
    return this.put('feeds', soul, { url, title: title || old?.title || '', folder: folder || old?.folder || '', addedAt: old?.addedAt || Date.now(), readAt: old?.readAt || 0 });
  }
  async readFeeds() { return (await this._readAll('feeds')).filter((f) => f.url).sort((a, b) => (a.folder || '').localeCompare(b.folder || '') || (a.title || a.url).localeCompare(b.title || b.url)); }
  /** Everything up to `readAt` (default now) counts as read in the unread badge. */
  async markFeedRead(soul, readAt = Date.now()) { const f = await this._get('feeds', soul); if (!f) throw new Error('Unknown feed.'); const { soul: _s, updatedAt, ...rec } = f; return this.put('feeds', soul, { ...rec, readAt }); }
  /** Rename a feed or move it to another folder ('' = no folder). */
  async updateFeed(soul, { title, folder } = {}) {
    const f = await this._get('feeds', soul);
    if (!f) throw new Error('Unknown feed.');
    const { soul: _s, updatedAt, ...rec } = f;
    return this.put('feeds', soul, { ...rec, ...(title !== undefined && { title }), ...(folder !== undefined && { folder }) });
  }
  deleteFeed(soul) { return this._del('feeds', soul); }
  onFeed(callback) { return this._on('feeds', callback, (f) => f.url); }
  /** Fetch and parse any feed through the server (browsers cannot, CORS). See parseFeed for the shape. */
  async fetchFeed(url) { return parseFeed(await (await this._fetch('GET', '/feed?url=' + encodeURIComponent(url))).text()); }
  /** Like fetchFeed, but also accepts a web page that advertises its feed (<link rel="alternate" type="application/rss+xml">). -> { url, feed } */
  async findFeed(url) {
    const text = await (await this._fetch('GET', '/feed?url=' + encodeURIComponent(url))).text();
    try { return { url, feed: parseFeed(text) }; } catch (_) { /* not a feed: look for the one the page points at */ }
    const link = [...text.matchAll(/<link\b[^>]*>/gi)].map((m) => attrs(m[0])).find((a) => /alternate/i.test(a.rel || '') && /rss|atom/i.test(a.type || '') && a.href);
    if (!link) throw new Error('No RSS or Atom feed found at that address');
    const found = new URL(link.href, url).href;
    return { url: found, feed: await this.fetchFeed(found) };
  }
  async importFeedsOpml(xml) {
    const r = await Promise.allSettled(parseOpml(xml).map((f) => this.addFeed(f.url, f)));
    return { imported: r.filter((x) => x.status === 'fulfilled').length, failed: r.filter((x) => x.status === 'rejected').length };
  }
  async exportFeedsOpml() { return feedsToOpml(await this.readFeeds()); }
  onSecret(callback) { return this._on('secrets', callback); }

  // ─── Tasks & Kanban ─────────────────────────────────────────────────

  /**
   * @param {{soul?:string, title:string, status?:string, priority?:string, desc?:string, dueDate?:number|string|null,
   *          tags?:string[]|string, assignee?:string, column?:string, links?:{kind:string, soul:string}[], createdAt?:number, completedAt?:number|null, trash?:boolean}} task
   */
  async writeTask({ soul = null, ...task }) {
    this._needKey();
    if (!task.title) throw new Error('title is required');
    const status = task.status || 'todo';
    let dueDate = null;
    if (task.dueDate != null && task.dueDate !== '') {
      dueDate = new Date(task.dueDate).getTime();
      if (Number.isNaN(dueDate)) throw new Error('Invalid dueDate');
    }
    checkLinks(task.links);
    const now = Date.now();
    let completedAt = task.completedAt !== undefined ? task.completedAt : null;
    if (status === 'done' && !completedAt) completedAt = now;
    const taskSoul = soul || this._newSoul('task-');
    const trash = !!task.trash;
    await this.put('tasks', taskSoul, {
      title: task.title.trim(), status, priority: task.priority || 'medium', desc: task.desc || task.description || '', dueDate,
      tags: asList(task.tags), assignee: task.assignee || '', column: task.column || status,
      projectId: task.projectId ? String(task.projectId).trim() : '',
      links: task.links || [],
      createdAt: task.createdAt != null ? Number(task.createdAt) : now, completedAt, trash
    });
    return { soul: taskSoul, status: 'saved', updatedAt: now, trash };
  }

  async getTask(soul, { includeTrash = false } = {}) { const t = await this._get('tasks', soul); return t && (includeTrash || !t.trash) && t.title ? t : null; }

  async updateTask(soul, patch) {
    const cur = await this.getTask(soul, { includeTrash: true });
    if (!cur) throw new Error('Task not found: ' + soul);
    const next = { ...cur, ...patch, soul };
    if (patch?.status && patch.status !== 'done' && patch.completedAt === undefined) next.completedAt = null;
    return this.writeTask(next);
  }

  async trashTask(soul) {
    const t = await this.getTask(soul, { includeTrash: true });
    if (!t) throw new Error('Task not found: ' + soul);
    return this.writeTask({ ...t, soul, trash: true });
  }

  async restoreTask(soul) {
    const t = await this.getTask(soul, { includeTrash: true });
    if (!t) throw new Error('Task not found: ' + soul);
    return this.writeTask({ ...t, soul, trash: false });
  }

  /** Open tasks first, then by priority, due date, last update. */
  async readTasks({ status = null, priority = null, tag = null, projectId = null, query = null, includeTrash = false } = {}) {
    const q = query ? query.toLowerCase() : null, same = (a, b) => (a || '').toLowerCase() === b.toLowerCase();
    const ORDER = { urgent: 0, high: 1, medium: 2, low: 3 };
    const linked = await this._projLinked(projectId, 'task');
    return (await this._readAll('tasks'))
      .filter(t => (includeTrash || !t.trash) && t.title
        && (!status || same(t.status, status))
        && (!priority || same(t.priority, priority))
        && (!tag || (t.tags || []).some(x => same(x, tag)))
        && (!projectId || t.projectId === projectId || linked.has(t.soul) || (t.links || []).some(l => l.kind === 'project' && l.soul === projectId))
        && (!q || (t.title + ' ' + (t.desc || '') + ' ' + (t.assignee || '')).toLowerCase().includes(q)))
      .sort((a, b) =>
        (a.status === 'done') - (b.status === 'done')
        || (ORDER[a.priority?.toLowerCase()] ?? 2) - (ORDER[b.priority?.toLowerCase()] ?? 2)
        || (a.dueDate && b.dueDate ? a.dueDate - b.dueDate : !!b.dueDate - !!a.dueDate)
        || (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  deleteTask(soul) { return this._del('tasks', soul); }
  onTask(callback, known = null) { return this._on('tasks', callback, () => true, false, known); }

  async linkToTask(taskSoul, { kind = 'note', soul }) {
    const t = await this.getTask(taskSoul);
    if (!t) throw new Error('Task not found: ' + taskSoul);
    const links = t.links || [];
    if (!links.some(l => l.kind === kind && l.soul === soul)) links.push({ kind, soul });
    return this.writeTask({ ...t, soul: taskSoul, links });
  }

  async unlinkFromTask(taskSoul, { kind = 'note', soul }) {
    const t = await this.getTask(taskSoul);
    if (!t) throw new Error('Task not found: ' + taskSoul);
    return this.writeTask({ ...t, soul: taskSoul, links: (t.links || []).filter(l => !(l.kind === kind && l.soul === soul)) });
  }

  async tasksFor({ kind = 'note', soul }) {
    return (await this.readTasks()).filter(t => (t.links || []).some(l => l.kind === kind && l.soul === soul) || (kind === 'project' && t.projectId === soul));
  }

  // ─── Habits ─────────────────────────────────────────────────────────

  /**
   * @param {{soul?:string, name:string, days?:string[], createdAt?:number, trash?:boolean}} habit
   */
  async writeHabit({ soul = null, ...habit }) {
    this._needKey();
    const name = String(habit.name || '').trim();
    if (!name) throw new Error('name is required');
    const days = [...new Set((Array.isArray(habit.days) ? habit.days : []).map(d => String(d || '').trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(-400);
    const now = Date.now();
    const habitSoul = soul || this._newSoul('hab-');
    const trash = !!habit.trash;
    await this.put('habits', habitSoul, {
      name,
      days,
      createdAt: habit.createdAt != null ? Number(habit.createdAt) : now,
      trash
    });
    return { soul: habitSoul, status: 'saved', updatedAt: now, trash };
  }

  async getHabit(soul, { includeTrash = false } = {}) {
    const h = await this._get('habits', soul);
    return h && (includeTrash || !h.trash) && h.name ? h : null;
  }

  async readHabits({ includeTrash = false } = {}) {
    return (await this._readAll('habits'))
      .filter(h => (includeTrash || !h.trash) && h.name)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async trashHabit(soul) {
    const h = await this.getHabit(soul, { includeTrash: true });
    if (!h) throw new Error('Habit not found: ' + soul);
    return this.writeHabit({ ...h, soul, trash: true });
  }

  async restoreHabit(soul) {
    const h = await this.getHabit(soul, { includeTrash: true });
    if (!h) throw new Error('Habit not found: ' + soul);
    return this.writeHabit({ ...h, soul, trash: false });
  }

  deleteHabit(soul) { return this._del('habits', soul); }
  onHabit(callback, known = null) { return this._on('habits', callback, () => true, false, known); }

  // ─── Projects (Encrypted Workspaces & Link Hubs) ────────────────

  /**
   * Create or replace a project workspace in `projects`.
   * @param {{soul?:string, name:string, desc?:string, status?:string, color?:string, dueDate?:number|string|null,
   *          tags?:string[]|string, links?:{kind:string, soul:string}[], createdAt?:number, trash?:boolean}} project
   */
  async writeProject({ soul = null, ...project }) {
    this._needKey();
    const name = String(project.name || '').trim();
    if (!name) throw new Error('name is required');
    const status = String(project.status || 'active').trim();
    let dueDate = null;
    if (project.dueDate != null && project.dueDate !== '') {
      dueDate = new Date(project.dueDate).getTime();
      if (Number.isNaN(dueDate)) throw new Error('Invalid dueDate');
    }
    checkLinks(project.links);
    const now = Date.now();
    const projSoul = soul || this._newSoul('proj-');
    const trash = !!project.trash;
    await this.put('projects', projSoul, {
      name,
      desc: project.desc || project.description || '',
      status,
      color: project.color || '',
      dueDate,
      tags: asList(project.tags),
      links: project.links || [],
      createdAt: project.createdAt != null ? Number(project.createdAt) : now,
      trash
    });
    return { soul: projSoul, status: 'saved', updatedAt: now, trash };
  }

  async getProject(soul, { includeTrash = false } = {}) {
    const p = await this._get('projects', soul);
    return p && (includeTrash || !p.trash) && p.name ? p : null;
  }

  async updateProject(soul, patch) {
    const cur = await this.getProject(soul, { includeTrash: true });
    if (!cur) throw new Error('Project not found: ' + soul);
    return this.writeProject({ ...cur, ...patch, soul });
  }

  async trashProject(soul) {
    const p = await this.getProject(soul, { includeTrash: true });
    if (!p) throw new Error('Project not found: ' + soul);
    return this.writeProject({ ...p, soul, trash: true });
  }

  async restoreProject(soul) {
    const p = await this.getProject(soul, { includeTrash: true });
    if (!p) throw new Error('Project not found: ' + soul);
    return this.writeProject({ ...p, soul, trash: false });
  }

  /** Active projects first, then on hold, completed, archived, sorted by last update. */
  async readProjects({ status = null, tag = null, query = null, includeTrash = false } = {}) {
    const q = query ? query.toLowerCase() : null;
    const same = (a, b) => (a || '').toLowerCase() === b.toLowerCase();
    const ORDER = { active: 0, on_hold: 1, completed: 2, archived: 3 };
    return (await this._readAll('projects'))
      .filter(p => (includeTrash || !p.trash) && p.name
        && (!status || same(p.status, status))
        && (!tag || (p.tags || []).some(x => same(x, tag)))
        && (!q || (p.name + ' ' + (p.desc || '')).toLowerCase().includes(q)))
      .sort((a, b) =>
        (ORDER[a.status?.toLowerCase()] ?? 1) - (ORDER[b.status?.toLowerCase()] ?? 1)
        || (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  }

  deleteProject(soul) { return this._del('projects', soul); }
  onProject(callback, known = null) { return this._on('projects', callback, () => true, false, known); }

  async linkToProject(projectSoul, { kind = 'note', soul }) {
    const p = await this.getProject(projectSoul);
    if (!p) throw new Error('Project not found: ' + projectSoul);
    checkLinks([{ kind, soul }]);
    const links = p.links || [];
    if (!links.some(l => l.kind === kind && l.soul === soul)) links.push({ kind, soul });
    return this.writeProject({ ...p, soul: projectSoul, links });
  }

  async unlinkFromProject(projectSoul, { kind = 'note', soul }) {
    const p = await this.getProject(projectSoul);
    if (!p) throw new Error('Project not found: ' + projectSoul);
    const res = await this.writeProject({ ...p, soul: projectSoul, links: (p.links || []).filter(l => !(l.kind === kind && l.soul === soul)) });
    if (kind === 'note') {
      const n = await this.getVaultNote(soul, { includeTrash: true });
      if (n && n.projectId === projectSoul) await this.writeVaultNote({ ...n, soul, projectId: '' });
    } else if (kind === 'task') {
      const t = await this.getTask(soul, { includeTrash: true });
      if (t && t.projectId === projectSoul) await this.updateTask(soul, { projectId: '' });
    } else if (kind === 'event') {
      const e = await this.getCalendarEvent(soul, { includeTrash: true });
      if (e && e.projectId === projectSoul) await this.writeCalendarEvent({ ...e, soul, projectId: '' });
    }
    return res;
  }

  async projectsFor({ kind = 'note', soul }) {
    const all = await this.readProjects();
    let itemProjId = '';
    if (kind === 'note') itemProjId = (await this.getVaultNote(soul))?.projectId || '';
    else if (kind === 'task') itemProjId = (await this.getTask(soul))?.projectId || '';
    else if (kind === 'event') itemProjId = (await this.getCalendarEvent(soul))?.projectId || '';
    return all.filter(p => p.soul === itemProjId || (p.links || []).some(l => l.kind === kind && l.soul === soul));
  }

  async notesForProject(projectSoul) {
    const p = await this.getProject(projectSoul);
    if (!p) throw new Error('Project not found: ' + projectSoul);
    const wanted = new Set((p.links || []).filter(l => l.kind === 'note').map(l => l.soul));
    return (await this.readVaultNotes()).filter(n =>
      n.projectId === projectSoul || wanted.has(n.soul) || (n.links || []).some(l => l.kind === 'project' && l.soul === projectSoul)
    );
  }

  async tasksForProject(projectSoul) {
    const p = await this.getProject(projectSoul);
    if (!p) throw new Error('Project not found: ' + projectSoul);
    const wanted = new Set((p.links || []).filter(l => l.kind === 'task').map(l => l.soul));
    return (await this.readTasks()).filter(t =>
      t.projectId === projectSoul || wanted.has(t.soul) || (t.links || []).some(l => l.kind === 'project' && l.soul === projectSoul)
    );
  }

  async eventsForProject(projectSoul) {
    const p = await this.getProject(projectSoul);
    if (!p) throw new Error('Project not found: ' + projectSoul);
    const wanted = new Set((p.links || []).filter(l => l.kind === 'event').map(l => l.soul));
    return (await this.readCalendarEvents()).filter(e =>
      e.projectId === projectSoul || wanted.has(e.soul) || (e.links || []).some(l => l.kind === 'project' && l.soul === projectSoul)
    );
  }

  // ─── Blog (public, plaintext) ───────────────────────────────

  /** Publish (or edit, with the same `id`) a public markdown post. Readable by anyone at /api/u/<username>/posts. */
  async publishBlogPost({ title, content, tags = [], id = null, createdAt = Date.now(), authorAlias = this.username }) {
    if (!this.token) throw new Error('Not authenticated.');
    const postId = id || ('post-' + Date.now());
    await this._json('PUT', `/c/posts/${encodeURIComponent(postId)}`, {
      id: postId, title: title.trim(), content: content.trim(), tags: asList(tags).join(', '),
      authorAlias: String(authorAlias || this.username).trim().slice(0, 60), authorPub: this.pub, createdAt, deleted: false
    });
    return { id: postId, status: 'published', authorPub: this.pub };
  }

  _post(rec, author) {
    return { id: rec.id || rec.soul, title: rec.title || '', content: rec.content || '', tags: asList(rec.tags), authorAlias: rec.authorAlias || author,
      authorPub: author, createdAt: Number(rec.createdAt) || rec.updatedAt, updatedAt: rec.updatedAt };
  }

  /** Posts of `author` (default: you), newest first. No login needed to read other authors. */
  async readBlogPosts(author = null) {
    const name = String(author || this.pub || '').toLowerCase();
    if (!name) throw new Error('Author username required.');
    const list = await this._json('GET', `/u/${encodeURIComponent(name)}/posts`);
    return list.filter(p => !p.deleted).map(p => this._post(p, name)).sort((a, b) => b.createdAt - a.createdAt);
  }

  async getBlogPost(id, author = null) {
    if (!id) throw new Error('Post id is required.');
    return (await this.readBlogPosts(author)).find(p => p.id === id) || null;
  }

  async deleteBlogPost(id) {
    if (!this.token) throw new Error('Not authenticated.');
    if (!id) throw new Error('Post id required.');
    await this._json('DELETE', `/c/posts/${encodeURIComponent(id)}`);
    return { id, status: 'deleted', authorPub: this.pub };
  }

  /** callback(post, id, isDeleted). Your own posts stream live; another author's are polled every 5s. */
  onPost(author, callback) {
    const name = String(author || this.pub || '').toLowerCase();
    if (!name) throw new Error('Author username required.');
    if (name === this.pub && this.token) {
      return this._on('posts', (r, id, deleted) => callback(deleted ? null : this._post(r, name), id, deleted), (r) => !r.deleted, true);
    }
    const seen = new Map();
    const poll = async () => {
      let list; try { list = await this.readBlogPosts(name); } catch (_) { return; }
      const ids = new Set(list.map(p => p.id));
      for (const p of list) if (seen.get(p.id) !== p.updatedAt) { seen.set(p.id, p.updatedAt); callback(p, p.id, false); }
      for (const id of seen.keys()) if (!ids.has(id)) { seen.delete(id); callback(null, id, true); }
    };
    poll();
    const t = setInterval(poll, 5000);
    return () => clearInterval(t);
  }

  writeBlogPost(post) { return this.publishBlogPost(post); }

  /** The username is the blog alias; nothing to register. Kept so older callers keep working. */
  async registerAlias() { return { alias: this.username, pub: this.pub }; }

  /** @returns {Promise<string|null>} the username if that user exists */
  async resolveAlias(alias) {
    if (!alias) throw new Error('Alias is required.');
    try { return (await this._json('GET', '/u/' + encodeURIComponent(alias.trim().toLowerCase()))).name; }
    catch (e) { if (e.status === 404) return null; throw e; }
  }

  // ponytail: single _blogs record LWW in feeds (no url field so RSS ignores it); per-blog souls if high-concurrency multi-device follows matter
  async readFollowedBlogs() {
    const base = this._base || this;
    const r = await base._get('feeds', '_blogs');
    return Array.isArray(r?.blogs) ? r.blogs : [];
  }

  async followBlog(targetInput, { label = '' } = {}) {
    const base = this._base || this;
    base._needKey();
    const parsed = typeof targetInput === 'object' && targetInput?.kind
      ? targetInput
      : parseBlogTarget(targetInput, { defaultServer: base.server, preferFreenet: base.mode === 'freenet' });
    const list = await base.readFollowedBlogs();
    const existing = list.find((b) => b.id === parsed.id);
    const entry = {
      id: parsed.id,
      kind: parsed.kind,
      ...(parsed.kind === 'freenet' ? { key: parsed.key, pubHex: parsed.pubHex } : { user: parsed.user, server: parsed.server || '' }),
      label: String(label || existing?.label || '').trim().slice(0, 80),
      addedAt: existing?.addedAt || Date.now()
    };
    const next = existing ? list.map((b) => (b.id === parsed.id ? entry : b)) : [...list, entry];
    await base.put('feeds', '_blogs', { blogs: next });
    return entry;
  }

  async unfollowBlog(idOrInput) {
    const base = this._base || this;
    base._needKey();
    let parsed = null;
    try { parsed = parseBlogTarget(idOrInput, { defaultServer: base.server, preferFreenet: base.mode === 'freenet' }); } catch (_) {}
    const list = await base.readFollowedBlogs();
    const next = list.filter((b) => b.id !== idOrInput && (!b.key || b.key !== idOrInput) && (!parsed || b.id !== parsed.id));
    await base.put('feeds', '_blogs', { blogs: next });
    return { id: idOrInput, removed: list.length !== next.length };
  }

  onFollowedBlogs(callback) {
    const base = this._base || this;
    return base._on('feeds', (r, soul, del) => {
      if (soul === '_blogs') callback(del ? [] : (Array.isArray(r?.blogs) ? r.blogs : []));
    }, (r) => Array.isArray(r?.blogs));
  }

  fetchBlog(targetInput, opts = {}) {
    return fetchPublicBlog(targetInput, { server: (this._base || this).server, ...opts });
  }
}

export { Orto as ZenOS }; // old name, for existing callers
export default Orto;
