// node --test freenet-sync.test.js   (offline: no Freenet node needed)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createIdentity, loadIdentity, buildDelta, applyState, paramsHex, PUBLIC_BLOG_SALT, blogParamsHex, blogKey, buildBlogDelta, applyBlogState, setDelegation, signRecord, fdevNodeUrl } from './freenet-sync.js';

const mkdb = (withTombstones = true) => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records (user_id INTEGER NOT NULL, coll TEXT NOT NULL, soul TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, coll, soul))');
  if (withTombstones) db.exec('CREATE TABLE tombstones (user_id INTEGER NOT NULL, coll TEXT NOT NULL, soul TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, coll, soul))');
  return db;
};
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orto-fs-'));

test('identity: same secret gives the same vault address on another device', () => {
  const a = createIdentity(dir()), b = createIdentity(dir(), a.secret);
  assert.equal(paramsHex(a), paramsHex(b));
  assert.equal(loadIdentity(dir()), null);
});

test('each record is signed over orto1|params|key|ts|deleted|data and verifies with the owner key', () => {
  const id = createIdentity(dir()), db = mkdb();
  const wrapped = JSON.stringify({ data: 'e1.AAAA', encrypted: true });
  db.prepare("INSERT INTO records VALUES (1,'vault','n1',?,1000),(1,'posts','p1','public',1100)").run(wrapped);
  const d = buildDelta(db, id, 1, 0);
  assert.equal(d.count, 1); // public posts are not replicated
  const r = JSON.parse(d.signed).records['vault:n1'];
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(id.pub, 'hex')]);
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.ok(crypto.verify(null, Buffer.from(`orto1|${paramsHex(id)}|vault:n1|1000|false|e1.AAAA`), pub, Buffer.from(r.sig, 'hex')));
  assert.equal(r.cert, null);
  assert.equal(r.data, 'e1.AAAA');
});

test('nothing newer than lastPush: no delta; remote-aware buildDelta catches missing remote keys', () => {
  const id = createIdentity(dir()), db = mkdb();
  db.prepare("INSERT INTO records VALUES (1,'tasks','t1','e1.x',500)").run();
  assert.equal(buildDelta(db, id, 1, 500), null);
  // With remote snapshot missing tasks:t1 (or having older updated_at), buildDelta still emits it
  const d = buildDelta(db, id, 1, 500, { records: {} });
  assert.equal(d.count, 1);
  // When remote already has same updated_at, buildDelta skips it
  assert.equal(buildDelta(db, id, 1, 0, { records: { 'tasks:t1': { updated_at: 500 } } }), null);
});

test('applyState is last-write-wins, wraps for server SQLite, and handles tombstones', () => {
  const db = mkdb();
  db.prepare("INSERT INTO records VALUES (1,'vault','n1','{\"data\":\"local-new\",\"encrypted\":true}',2000),(1,'vault','n2','{\"data\":\"keep\",\"encrypted\":true}',1000)").run();
  const n = applyState(db, 1, { records: {
    'vault:n1': { data: 'remote-old', updated_at: 1500, deleted: false }, // older: ignored
    'vault:n2': { data: '', updated_at: 3000, deleted: true },            // newer tombstone: deletes & records tombstone
    'tasks:t9': { data: 'e1.new', updated_at: 10, deleted: false },       // unknown: inserted wrapped for server.js
    'posts:p1': { data: 'x', updated_at: 99, deleted: false }             // public: refused
  } });
  assert.equal(n, 2);
  const get = (c, s) => db.prepare('SELECT data FROM records WHERE coll=? AND soul=?').get(c, s)?.data;
  const getTomb = (c, s) => db.prepare('SELECT updated_at FROM tombstones WHERE coll=? AND soul=?').get(c, s)?.updated_at;
  assert.equal(JSON.parse(get('vault', 'n1')).data, 'local-new');
  assert.equal(get('vault', 'n2'), undefined);
  assert.equal(getTomb('vault', 'n2'), 3000);
  assert.equal(JSON.parse(get('tasks', 't9')).data, 'e1.new');
  assert.equal(get('posts', 'p1'), undefined);
  // Tombstone delta emission works as well
  const td = buildDelta(db, createIdentity(dir()), 1, 2500);
  assert.equal(td.count, 1);
  assert.equal(JSON.parse(td.signed).records['vault:n2'].deleted, true);
});

test('public blog sync signs posts under blogParamsHex, merges posts & tombstones, keeps private buildDelta clean', () => {
  const id = createIdentity(dir()), db = mkdb();
  assert.equal(blogParamsHex(id), id.pub + PUBLIC_BLOG_SALT);
  assert.ok(blogKey(id).length >= 32 && blogKey(id).length <= 45);
  const postJson = JSON.stringify({ id: 'p1', title: 'Public Post', content: 'hi', tags: 'news', createdAt: 1200 });
  db.prepare("INSERT INTO records VALUES (1,'posts','p1',?,1200),(1,'vault','n1','{\"data\":\"e1.priv\",\"encrypted\":true}',1300)").run(postJson);
  // Private delta still ignores posts
  assert.equal(buildDelta(db, id, 1, 0).count, 1);
  // Public blog delta only contains posts:p1, signed with blogParamsHex(id)
  const bd = buildBlogDelta(db, id, 1, 0);
  assert.equal(bd.count, 1);
  const rec = JSON.parse(bd.signed).records['posts:p1'];
  assert.ok(rec);
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(id.pub, 'hex')]);
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.ok(crypto.verify(null, Buffer.from(`orto1|${blogParamsHex(id)}|posts:p1|1200|false|${postJson}`), pub, Buffer.from(rec.sig, 'hex')));
  // applyBlogState merges new posts & tombstones LWW, ignores private records
  const applied = applyBlogState(db, 1, { records: {
    'posts:p1': { data: '', updated_at: 2000, deleted: true },
    'posts:p2': { data: JSON.stringify({ id: 'p2', title: 'Second', content: 'body' }), updated_at: 2100, deleted: false },
    'vault:evil': { data: 'e1.x', updated_at: 9999, deleted: false }
  } });
  assert.equal(applied, 2);
  assert.equal(db.prepare("SELECT data FROM records WHERE coll='posts' AND soul='p1'").get(), undefined);
  assert.equal(db.prepare("SELECT updated_at FROM tombstones WHERE coll='posts' AND soul='p1'").get().updated_at, 2000);
  assert.equal(JSON.parse(db.prepare("SELECT data FROM records WHERE coll='posts' AND soul='p2'").get().data).title, 'Second');
  assert.equal(db.prepare("SELECT data FROM records WHERE coll='vault' AND soul='evil'").get(), undefined);
});

test('Viso delegation: persona-owned params, cert on every record', () => {
  const d = dir(), id = createIdentity(d);
  const persona = 'ab'.repeat(32);
  setDelegation(d, id, { persona, appPath: '/v1/contract/web/X/', cert: { base: 'b', challenge: `wd1.${id.pub}.n`, ts: 1, sig: 'cd'.repeat(64) } });
  assert.ok(paramsHex(id).startsWith(persona + id.salt));
  assert.ok(paramsHex(id).endsWith(Buffer.from('/v1/contract/web/X/').toString('hex')));
  assert.ok(blogParamsHex(id).startsWith(persona + PUBLIC_BLOG_SALT));
  assert.equal(signRecord(id, 'notes:a', 'x', 1).cert.challenge, `wd1.${id.pub}.n`);
  assert.throws(() => setDelegation(d, id, { persona, appPath: '/', cert: { challenge: 'wd1.other.n' } }), /different app key/);
});


test('fdevNodeUrl ensures ws(s) + /v1/contract/command + encodingProtocol=native', () => {
  assert.equal(fdevNodeUrl(''), undefined);
  assert.equal(fdevNodeUrl('ws://127.0.0.1:7509/v1/contract/command'), 'ws://127.0.0.1:7509/v1/contract/command?encodingProtocol=native');
  assert.equal(fdevNodeUrl('https://fn.example.com'), 'wss://fn.example.com/v1/contract/command?encodingProtocol=native');
  assert.equal(fdevNodeUrl('wss://fn.example.com/sec/v1/contract/command?encodingProtocol=flatbuffers'), 'wss://fn.example.com/sec/v1/contract/command?encodingProtocol=native');
});
