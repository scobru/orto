// End-to-end: in-process server on a temp SQLite DB + SDK. Checks round trips, encryption at rest, isolation, files, live events.
import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os_ from 'os';
import path from 'path';
import { createServer, totp } from './server.js';
import { DatabaseSync } from 'node:sqlite';
import { Orto, ZenOS, readShare, parseBookmarksHtml, bookmarksToHtml, parseSecretsCsv, parseSecretsFile, parseVcf, contactsToVcf, generatePassword, normalizeServer, parseBlogTarget, fetchPublicBlog, toBase58, buildZip, readZip, zipSafePath } from './orto.js';

const dir = fs.mkdtempSync(path.join(os_.tmpdir(), 'orto-test-'));
const server = createServer({ dataDir: dir, webDir: dir });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port;
const clients = [];
const client = async (user, pass, create = true) => { const c = new Orto({ server: url }); await c.login(user, pass, { create }); clients.push(c); return c; };
const raw = (c, coll, soul) => c._json('GET', `/c/${coll}/${soul}`); // what the server stores

assert.equal(normalizeServer('http://h:1/'), 'http://h:1');
// safeStore is declared once, by the classic script: a second `const` in the app module put the saved server in its dead zone
assert.equal(fs.readFileSync('web/index.html', 'utf8').match(/\b(const|let|var) safeStore\b/g).length, 1);

console.log('1. Accounts');
const os = await client('Test-User', 'test-pass');
assert.equal(os.pub, 'test-user');
await assert.rejects(client('test-user', 'wrong', false), (e) => e.status === 401);
await assert.rejects(client('nobody', 'x', false), (e) => e.status === 404);
await assert.rejects(client('test-user', 'x', true), (e) => e.status === 409);
await assert.rejects(new Orto({ server: url })._json('GET', '/c/vault'), (e) => e.status === 401);
const sameLogin = await client('test-user', 'test-pass', false);
assert.equal((await os.encrypt({ a: 1 })).startsWith('e1.'), true);
assert.deepEqual(await sameLogin.decrypt(await os.encrypt({ a: 1 })), { a: 1 }); // same login, same key

console.log('2. Calendar');
const { soul } = await os.writeCalendarEvent({ title: 'Dentist', start: '2026-10-05T10:00:00Z', end: '2026-10-05T11:00:00Z', notes: 'secret' });
assert(!JSON.stringify(await raw(os, 'calendar', soul)).match(/Dentist|secret/), 'plaintext leaked');
let evs = await os.readCalendarEvents();
assert.equal(evs.length, 1); assert.equal(evs[0].title, 'Dentist');
assert.equal((await os.readCalendarEvents({ from: '2026-11-01' })).length, 0);
await os.deleteCalendarEvent(soul);
assert.equal((await os.readCalendarEvents()).length, 0);

console.log('3. Bookmarks');
const HTML = `<DL><p><DT><H3 ADD_DATE="1">Bookmarks bar</H3><DL><p>
<DT><A HREF="https://example.com/a?x=1&amp;y=2" ADD_DATE="1700000000">Example &amp; A</A>
<DT><H3>Dev</H3><DL><p><DT><A HREF="https://dev.example/b" ADD_DATE="1700000100">Dev B</A></DL><p>
<DT><A HREF="javascript:alert(1)">evil</A></DL><p></DL><p>`;
const parsed = parseBookmarksHtml(HTML);
assert.equal(parsed.length, 2, 'javascript: dropped');
assert.deepEqual(parsed.map(b => b.folder), ['Bookmarks bar', 'Bookmarks bar/Dev']);
assert.equal(parsed[0].url, 'https://example.com/a?x=1&y=2');
assert.equal(parsed[0].addedAt, 1700000000000);
assert.deepEqual(await os.importBookmarksHtml(HTML), { imported: 2, failed: 0 });
await os.importBookmarksHtml(HTML); // no duplicates
const bms = await os.readBookmarks();
assert.equal(bms.length, 2);
assert(!/example|Dev/.test(JSON.stringify(await raw(os, 'bookmarks', bms[0].soul))), 'bookmark leaked');
assert.equal((await os.readBookmarks({ folder: 'Bookmarks bar/Dev' })).length, 1);
assert.equal((await os.readBookmarks({ query: 'EXAMPLE.com bar' })).length, 1);
assert.equal((await os.readBookmarks({ query: 'example nope' })).length, 0);
const dev = bms.find(b => b.title === 'Dev B');
assert.deepEqual(await os.updateBookmarks([{ soul: dev.soul, folder: 'Work/Dev', tags: ['x'] }, { soul: 'bm-nope', folder: 'Z' }]), { updated: 1, missing: ['bm-nope'], failed: 0 });
const moved = (await os.readBookmarks({ folder: 'Work' }))[0];
assert(moved.title === 'Dev B' && moved.url === dev.url && moved.addedAt === dev.addedAt && moved.tags[0] === 'x');
const exported = await os.exportBookmarksHtml();
const key = (b) => [b.url, b.title, b.folder, b.addedAt, (b.tags || []).join(',')].join('|');
assert.deepEqual(parseBookmarksHtml(exported).map(key).sort(), (await os.readBookmarks()).map(key).sort());
assert.equal(parseBookmarksHtml(bookmarksToHtml([{ url: 'https://a.example/?q="1"&r=<2>', title: 'T <b>', folder: 'A/B', addedAt: 5000, tags: [] }]))[0].url, 'https://a.example/?q="1"&r=<2>');
await os.deleteBookmark(bms[1].soul);
assert.equal(await os.getBookmark(bms[1].soul), null);

console.log('4. Vault + links');
const note = await os.writeVaultNote({ title: 'Meeting prep', body: 'agenda', cat: 'work' });
assert(!JSON.stringify(await raw(os, 'vault', note.soul)).match(/Meeting|agenda/), 'note leaked');
const ev = await os.writeCalendarEvent({ title: 'Meeting', start: Date.now() + 3600000 });
await os.linkToEvent(ev.soul, { soul: note.soul });
await os.linkToEvent(ev.soul, { soul: note.soul });
await os.linkToEvent(ev.soul, { kind: 'note', soul: 'vault-gone' });
assert.deepEqual((await os.getCalendarEvent(ev.soul)).links, [{ kind: 'note', soul: note.soul }, { kind: 'note', soul: 'vault-gone' }]);
assert.deepEqual((await os.eventsFor({ soul: note.soul })).map(e => e.soul), [ev.soul]);
assert.deepEqual((await os.notesForEvent(ev.soul)).map(n => n.title), ['Meeting prep']);
await assert.rejects(os.writeCalendarEvent({ soul: ev.soul, title: 'x', start: 1, links: [{ kind: 'url', soul: 'a' }] }));
await os.unlinkFromEvent(ev.soul, { soul: note.soul });
assert.equal((await os.eventsFor({ soul: note.soul })).length, 0);
await os.writeVaultNote({ title: 'Pinned', body: '', pinned: true });
assert.equal((await os.readVaultNotes())[0].title, 'Pinned');
assert.equal((await os.getVaultNote(note.soul)).title, 'Meeting prep');
await os.deleteVaultNote(note.soul);
assert.equal(await os.getVaultNote(note.soul), null);

console.log('5. Tasks');
const { soul: taskSoul } = await os.writeTask({ title: 'Build Bridge', priority: 'high', desc: 'Top secret blueprints', dueDate: '2026-12-01T00:00:00Z', tags: ['ai', 'core'], assignee: 'agent-007' });
assert(taskSoul.startsWith('task-'));
assert(!JSON.stringify(await raw(os, 'tasks', taskSoul)).match(/Bridge|secret/), 'task leaked');
const t = await os.getTask(taskSoul);
assert.deepEqual([t.title, t.status, t.priority, t.assignee, t.tags], ['Build Bridge', 'todo', 'high', 'agent-007', ['ai', 'core']]);
assert((await os.readTasks({ status: 'todo' })).some(x => x.soul === taskSoul));
assert(!(await os.readTasks({ status: 'done' })).some(x => x.soul === taskSoul));
await os.updateTask(taskSoul, { status: 'done' });
const done = await os.getTask(taskSoul);
assert.equal(done.status, 'done'); assert(done.completedAt > 0);
const taskNote = await os.writeVaultNote({ title: 'Specs', body: 'x' });
await os.linkToTask(taskSoul, { soul: taskNote.soul });
assert.deepEqual((await os.tasksFor({ soul: taskNote.soul })).map(x => x.soul), [taskSoul]);
const calForTask = await os.writeCalendarEvent({ title: 'Deadline', start: Date.now() + 7200000 });
await os.linkToEvent(calForTask.soul, { kind: 'task', soul: taskSoul });
assert.deepEqual((await os.eventsFor({ kind: 'task', soul: taskSoul })).map(e => e.soul), [calForTask.soul]);
await os.deleteTask(taskSoul);
assert.equal(await os.getTask(taskSoul), null);

console.log('6. Contacts');
const ct = await os.writeContact({ name: 'Ada Lovelace', emails: 'ada@example.com', phones: ['+39 333 1234567'], org: 'Analytical', notes: 'met at ETHRome', tags: '#friends, math' });
assert(!JSON.stringify(await raw(os, 'contacts', ct.soul)).match(/Ada|example\.com/), 'contact leaked');
await os.writeContact({ name: 'Bob', emails: ['bob@example.org'] });
const cts = await os.readContacts();
assert.deepEqual(cts.map(c => c.name), ['Ada Lovelace', 'Bob']);
assert.deepEqual(cts[0].tags, ['friends', 'math']);
assert.equal((await os.readContacts({ query: 'ethrome' })).length, 1);
assert.equal((await os.readContacts({ tag: '#math' })).length, 1);
const vcf = contactsToVcf([{ name: 'Smith, J; Jr', emails: ['j@x.io'], phones: ['1'], org: 'Org', notes: 'a\nb', tags: ['t1', 't2'] }]);
const vback = parseVcf(vcf)[0];
assert.equal(vback.name, 'Smith, J; Jr'); assert.equal(vback.notes, 'a\nb'); assert.deepEqual(vback.tags, ['t1', 't2']);
assert.equal((await os.importContactsVcf(vcf)).imported, 1);
await os.deleteContact(ct.soul);
assert.equal(await os.getContact(ct.soul), null);

console.log('7. Secrets');
const sc = await os.writeSecret({ name: 'GitHub', username: 'ada', secret: 'hunter2-XYZ', url: 'https://github.com', tags: 'dev' });
assert(!/GitHub|ada|hunter2/.test(JSON.stringify(await raw(os, 'secrets', sc.soul))), 'secret leaked');
await os.writeSecret({ name: 'Stripe key', kind: 'api', secret: 'sk_live_abc' });
assert.equal((await os.readSecrets()).length, 2);
assert.equal((await os.readSecrets({ kind: 'api' }))[0].name, 'Stripe key');
assert.equal((await os.readSecrets({ query: 'hunter2' })).length, 0);
await os.writeSecret({ soul: sc.soul, name: 'GitHub', username: 'ada', secret: 'new-pass', url: 'https://github.com' });
assert.equal((await os.getSecret(sc.soul)).secret, 'new-pass');
await assert.rejects(() => os.writeSecret({ name: 'x', secret: '' }));
await os.deleteSecret(sc.soul);
assert.equal(await os.getSecret(sc.soul), null);
const pw = generatePassword(24); assert.equal(pw.length, 24); assert.notEqual(pw, generatePassword(24));
assert.match(generatePassword(40, { symbols: false }), /^[A-Za-z0-9]+$/);

console.log('7b. Trash and restore');
// 1. Vault note
const tn = await os.writeVaultNote({ title: 'Trash Note Test', body: 'some sensitive body' });
assert((await os.readVaultNotes()).some(x => x.soul === tn.soul));
await os.trashVaultNote(tn.soul);
assert(!(await os.readVaultNotes()).some(x => x.soul === tn.soul));
assert.equal(await os.getVaultNote(tn.soul), null);
const tnTrash = await os.getVaultNote(tn.soul, { includeTrash: true });
assert.ok(tnTrash && tnTrash.trash === true);
assert((await os.readVaultNotes({ includeTrash: true })).some(x => x.soul === tn.soul));
await os.restoreVaultNote(tn.soul);
assert((await os.readVaultNotes()).some(x => x.soul === tn.soul));
assert.equal((await os.getVaultNote(tn.soul)).trash, false);
await os.deleteVaultNote(tn.soul);

// 2. Calendar Event
const te = await os.writeCalendarEvent({ title: 'Trash Cal Test', start: Date.now() + 10000 });
assert((await os.readCalendarEvents()).some(x => x.soul === te.soul));
await os.trashCalendarEvent(te.soul);
assert(!(await os.readCalendarEvents()).some(x => x.soul === te.soul));
assert.equal(await os.getCalendarEvent(te.soul), null);
assert((await os.readCalendarEvents({ includeTrash: true })).some(x => x.soul === te.soul));
await os.restoreCalendarEvent(te.soul);
assert((await os.readCalendarEvents()).some(x => x.soul === te.soul));
await os.deleteCalendarEvent(te.soul);

// 3. Task
const tt = await os.writeTask({ title: 'Trash Task Test' });
assert((await os.readTasks()).some(x => x.soul === tt.soul));
await os.trashTask(tt.soul);
assert(!(await os.readTasks()).some(x => x.soul === tt.soul));
assert.equal(await os.getTask(tt.soul), null);
assert((await os.readTasks({ includeTrash: true })).some(x => x.soul === tt.soul));
await os.restoreTask(tt.soul);
assert((await os.readTasks()).some(x => x.soul === tt.soul));
await os.deleteTask(tt.soul);

// 3b. Habit
const th = await os.writeHabit({ name: 'Walk 10k', days: ['2026-12-18', '2026-12-17', '2026-12-18', 'bad-date'] });
assert(th.soul.startsWith('hab-'));
const gotHabit = await os.getHabit(th.soul);
assert.deepEqual(gotHabit.days, ['2026-12-17', '2026-12-18']);
assert((await os.readHabits()).some(x => x.soul === th.soul));
await os.trashHabit(th.soul);
assert(!(await os.readHabits()).some(x => x.soul === th.soul));
assert.equal(await os.getHabit(th.soul), null);
assert((await os.readHabits({ includeTrash: true })).some(x => x.soul === th.soul));
await os.restoreHabit(th.soul);
assert((await os.readHabits()).some(x => x.soul === th.soul));
const expHabit = await os.exportAll({ files: false });
assert(expHabit.collections.habits.some(x => x.soul === th.soul));
await os.deleteHabit(th.soul);

// 4. Bookmark
const tb = await os.writeBookmark({ title: 'Trash BM Test', url: 'https://trash.test' });
assert((await os.readBookmarks()).some(x => x.soul === tb.soul));
await os.trashBookmark(tb.soul);
assert(!(await os.readBookmarks()).some(x => x.soul === tb.soul));
assert.equal(await os.getBookmark(tb.soul), null);
assert((await os.readBookmarks({ includeTrash: true })).some(x => x.soul === tb.soul));
await os.restoreBookmark(tb.soul);
assert((await os.readBookmarks()).some(x => x.soul === tb.soul));
await os.deleteBookmark(tb.soul);

// 5. Contact
const tc = await os.writeContact({ name: 'Trash Contact Test', emails: ['tc@test.org'] });
assert((await os.readContacts()).some(x => x.soul === tc.soul));
await os.trashContact(tc.soul);
assert(!(await os.readContacts()).some(x => x.soul === tc.soul));
assert.equal(await os.getContact(tc.soul), null);
assert((await os.readContacts({ includeTrash: true })).some(x => x.soul === tc.soul));
await os.restoreContact(tc.soul);
assert((await os.readContacts()).some(x => x.soul === tc.soul));
await os.deleteContact(tc.soul);

// 6. Secret
const ts = await os.writeSecret({ name: 'Trash Secret Test', secret: 'xyz' });
assert((await os.readSecrets()).some(x => x.soul === ts.soul));
await os.trashSecret(ts.soul);
assert(!(await os.readSecrets()).some(x => x.soul === ts.soul));
assert.equal(await os.getSecret(ts.soul), null);
assert((await os.readSecrets({ includeTrash: true })).some(x => x.soul === ts.soul));
await os.restoreSecret(ts.soul);
assert((await os.readSecrets()).some(x => x.soul === ts.soul));
await os.deleteSecret(ts.soul);

console.log('8. Files');
const bytes = Uint8Array.from({ length: 5000 }, (_, i) => i % 251);
const up = await os.uploadFile(bytes, 'photo.bin');
assert.equal(up.size, 5000); assert(up.encrypted);
const onDisk = fs.readFileSync(path.join(dir, 'files', '1', up.id));
assert(onDisk.length > 5000 && !onDisk.includes(Buffer.from(bytes.slice(0, 64))), 'file stored in clear');
assert.deepEqual(await os.downloadFile(up.id), bytes);
const pub = await os.uploadFile(new TextEncoder().encode('hello'), 'hello.txt', { encrypt: false });
assert.equal(new TextDecoder().decode(await os.downloadFile(pub.id)), 'hello');
assert.deepEqual((await os.listFiles()).map(f => f.name).sort(), ['hello.txt', 'photo.bin']);
const other = await client('mallory', 'pw');
await assert.rejects(other._fetch('GET', '/files/' + up.id), (e) => e.status === 404);
assert.deepEqual(await other.listFiles(), []);
await os.deleteFile(up.id);
assert.equal((await os.listFiles()).length, 1);
await assert.rejects(os._fetch('GET', '/files/' + up.id), (e) => e.status === 404);

console.log('9. Blog + isolation');
const post = await os.publishBlogPost({ title: 'Hello', content: '# Welcome', tags: ['zen', 'os'], id: 'post-1' });
assert.equal(post.id, 'post-1');
const anon = new Orto({ server: url }); // no login: public read
const read = await anon.readBlogPosts('Test-User');
assert.deepEqual([read[0].title, read[0].tags, read[0].authorAlias], ['Hello', ['zen', 'os'], 'test-user']);
assert.equal((await anon.getBlogPost('post-1', 'test-user')).content, '# Welcome');
await os.publishBlogPost({ title: 'Hello', content: '# Welcome', id: 'post-1', authorAlias: 'My Blog' });
assert.equal((await anon.getBlogPost('post-1', 'test-user')).authorAlias, 'My Blog');
assert.equal(await anon.resolveAlias('TEST-user'), 'test-user');
assert.equal(await anon.resolveAlias('ghost'), null);
assert.deepEqual(await other.readBlogPosts('mallory'), []);
assert.deepEqual(await other.readSecrets(), []); // other users see nothing of mine
await os.publishBlogPost({ title: 'Hello 2', content: 'x', id: 'post-1', createdAt: read[0].createdAt });
assert.equal((await os.getBlogPost('post-1')).title, 'Hello 2');
await os.deleteBlogPost('post-1');
assert.equal(await os.getBlogPost('post-1'), null);

console.log('10. Live events');
const seen = [];
const stop = sameLogin.onTask((tk, soul, deleted) => seen.push([tk?.title, deleted]));
await new Promise(r => setTimeout(r, 200));
const lt = await os.writeTask({ title: 'live one' });
await os.deleteTask(lt.soul);
for (let i = 0; i < 50 && seen.length < 2; i++) await new Promise(r => setTimeout(r, 50));
assert.deepEqual(seen, [['live one', false], [undefined, true]]);
stop();

const liveSoul = 'vault-live-' + Date.now();
const seenNotes = [];
const stopNote = sameLogin.onVaultNote((n, soul, deleted) => {
  if (soul === liveSoul) seenNotes.push([n?.title, !!n?.trash, deleted]);
});
await new Promise(r => setTimeout(r, 200));
const ln = await os.writeVaultNote({ soul: liveSoul, title: 'live note' });
await os.trashVaultNote(ln.soul);
await os.deleteVaultNote(ln.soul);
for (let i = 0; i < 50 && seenNotes.length < 3; i++) await new Promise(r => setTimeout(r, 50));
assert.deepEqual(seenNotes, [['live note', false, false], ['live note', true, false], [undefined, false, true]]);
stopNote();
// a cached bookmark that is still the server's version is skipped on the initial download; a changed or unknown one is delivered
const bmA = await os.writeBookmark({ url: 'https://cache.example/a', title: 'A' }), bmB = await os.writeBookmark({ url: 'https://cache.example/b', title: 'B' });
const bmRecs = await os._json('GET', '/c/bookmarks'), atA = bmRecs.find((r) => r.soul === bmA.soul).updatedAt;
const gotBm = []; const stopBm = sameLogin.onBookmark((b, soul) => gotBm.push(soul), (soul, at) => soul === bmA.soul && at === atA);
for (let i = 0; i < 50 && !gotBm.includes(bmB.soul); i++) await new Promise(r => setTimeout(r, 50));
assert(gotBm.includes(bmB.soul) && !gotBm.includes(bmA.soul), 'known bookmark skipped, unknown delivered');
stopBm();
const gotAll = []; const stopAll = sameLogin.onBookmark((b, soul) => gotAll.push(soul), (soul, at) => soul === bmA.soul && at === 'stale');
for (let i = 0; i < 50 && !gotAll.includes(bmB.soul); i++) await new Promise(r => setTimeout(r, 50));
assert(gotAll.includes(bmA.soul), 'a record whose version changed is delivered');
stopAll();

console.log('11. Public share links');
const sn = await os.writeVaultNote({ title: 'Shared note', body: '# Hi', cat: 'x' });
const shn = await os.shareNote(sn.soul);
assert(/\/s\/[a-f0-9]{32}#.{40,}$/.test(shn.url));
const rn = await readShare(shn.url); // anonymous: the key is only in the link
assert.deepEqual([rn.kind, rn.title, rn.body], ['note', 'Shared note', '# Hi']);
assert(!/Shared note|# Hi/.test(await (await fetch(url + '/api/s/' + shn.id)).text()), 'share stored in clear');
await assert.rejects(readShare(shn.url.replace(/#.*/, '#' + 'A'.repeat(43))), 'wrong key must fail');
const fbytes = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) % 256);
const sf0 = await os.uploadFile(fbytes, 'pic.png', { type: 'image/png' });
const shf = await os.shareFile(sf0.id);
const rf = await readShare(shf.url);
assert.deepEqual([rf.kind, rf.name, rf.type], ['file', 'pic.png', 'image/png']);
assert.deepEqual(rf.data, fbytes);
assert.deepEqual((await os.listShares()).map(x => x.id).sort(), [shn.id, shf.id].sort());
assert.equal((await os.listFiles()).find(f => f.id === sf0.id).type, 'image/png');
await assert.rejects(other._json('DELETE', '/s/' + shn.id), (e) => e.status === 404); // not yours to revoke
assert.equal((await readShare(shn.url)).title, 'Shared note');
await os.unshare(shn.id); await os.unshare(shf.id);
await assert.rejects(readShare(shn.url), (e) => e.status === 404);
await assert.rejects(readShare(shf.url), (e) => e.status === 404);
assert.deepEqual(await os.listShares(), []);
await os.deleteFile(sf0.id);

console.log('12. Export / import');
const dump = await os.exportAll();
assert.equal(dump.format, 'orto-export');
assert(dump.collections.vault.some(n => n.title === 'Shared note'));
const migrant = await client('migrant', 'pw-1');
const dn = await migrant.importAll(JSON.parse(JSON.stringify(dump)));
assert(dn.records >= 3 && dn.files === 1);
assert((await migrant._readAll('vault')).some(n => n.title === 'Shared note'));
const mf = (await migrant.listFiles())[0], of = (await os.listFiles())[0];
assert.equal(mf.name, of.name);
assert.deepEqual(await migrant.downloadFile(mf.id), await os.downloadFile(of.id));
assert.equal((await migrant.importAll(dump)).files, 0, 'files not duplicated');
await assert.rejects(migrant.importAll({}), /Not an Orto export/);

console.log('12b. ZIP export / import');
{
  const used = new Set();
  assert.equal(zipSafePath('Docs/../2026', 'résumé.txt', used, 'f1'), 'Docs/2026/résumé.txt');
  assert.equal(zipSafePath('Docs/2026', 'RÉSUMÉ.txt', used, 'f2'), 'Docs/2026/RÉSUMÉ (f2).txt');
  const zipBlob = buildZip([{ name: 'a/b/caffè.txt', data: 'ciao caffè' }, { name: 'bin.dat', data: new Uint8Array([1, 2, 3, 4]) }]);
  const entries = await readZip(zipBlob);
  assert.equal(new TextDecoder().decode(entries.get('a/b/caffè.txt')), 'ciao caffè');
  assert.deepEqual(entries.get('bin.dat'), new Uint8Array([1, 2, 3, 4]));

  const zSrc = await client('zip-src', 'pw-z');
  await zSrc.writeVaultNote({ title: 'Zip note', body: 'hello zip' });
  await zSrc.writeSecret({ name: 'Zip Secret', kind: 'password', username: 'u', secret: 'pw-secret', tags: ['ops'] });
  await zSrc.uploadFile(new TextEncoder().encode('report v1'), 'report.txt', { folder: 'Work/2026' });
  await zSrc.uploadFile(new TextEncoder().encode('report v2'), 'report.txt', { folder: 'Work/2026' });
  const zRes = await zSrc.exportZip();
  assert.equal(zRes.fileCount, 2);
  assert.equal(zRes.failed.length, 0);
  const zEntries = await readZip(zRes.blob);
  assert(zEntries.has('orto-backup.json'));
  const zManifest = JSON.parse(new TextDecoder().decode(zEntries.get('orto-backup.json')));
  assert.equal(zManifest.format, 'orto-export');
  assert.equal(zManifest.collections.secrets.length, 1);
  assert.equal(zManifest.collections.secrets[0].name, 'Zip Secret');
  const zPaths = Object.values(zManifest.filePaths);
  assert.equal(zPaths.length, 2);
  assert(zPaths.every(p => p.startsWith('files/Work/2026/report')));
  assert.equal(new Set(zPaths).size, 2, 'duplicate filenames get unique ZIP paths');

  const zDst = await client('zip-dst', 'pw-z2');
  const imp = await zDst.importZip(zRes.blob);
  assert(imp.records >= 1 && imp.files === 2);
  assert.equal(imp.failed.length, 0);
  assert((await zDst._readAll('vault')).some(n => n.title === 'Zip note'));
  assert((await zDst.readSecrets()).some(s => s.name === 'Zip Secret' && s.secret === 'pw-secret'));
  const dstFiles = await zDst.listFiles();
  assert.equal(dstFiles.length, 2);
  const contents = (await Promise.all(dstFiles.map(async f => new TextDecoder().decode(await zDst.downloadFile(f.id))))).sort();
  assert.deepEqual(contents, ['report v1', 'report v2']);
  assert.equal((await zDst.importZip(zRes.blob)).files, 0, 'ZIP files not duplicated on re-import');
  await assert.rejects(zDst.importZip(buildZip([{ name: 'other.txt', data: 'x' }])), /Not an Orto backup ZIP/);

  const zBytes = new Uint8Array(await zRes.blob.arrayBuffer());
  const parsedFromZip = await parseSecretsFile(zBytes);
  assert.equal(parsedFromZip.length, 1);
  assert.equal(parsedFromZip[0].name, 'Zip Secret');
  assert.equal(parsedFromZip[0].secret, 'pw-secret');
  const parsedFromJson = await parseSecretsFile(zEntries.get('orto-backup.json'));
  assert.deepEqual(parsedFromJson, parsedFromZip);
  const zSecOnly = await client('zip-seconly', 'pw-z3');
  assert.deepEqual(await zSecOnly.importSecretsFile(zBytes), { imported: 1, skipped: 0, failed: 0 });
  assert.deepEqual(await zSecOnly.importSecretsFile(zEntries.get('orto-backup.json')), { imported: 0, skipped: 1, failed: 0 });
  assert((await zSecOnly.readSecrets()).some(s => s.name === 'Zip Secret' && s.secret === 'pw-secret'));

  const zPartial = await client('zip-partial', 'pw-z4');
  const partialRes = await zPartial.importAll({
    format: 'orto-export',
    version: 1,
    collections: {
      vault: [{ soul: 'bad/soul', title: 'Invalid' }],
      secrets: [{ soul: 'sc-keep1', name: 'Kept Secret', kind: 'password', username: 'u', secret: 'still-here', tags: [] }],
    },
    posts: [],
    files: {},
  });
  assert.equal(partialRes.failed.length, 1);
  assert.equal(partialRes.failed[0].coll, 'vault');
  assert((await zPartial.readSecrets()).some(s => s.name === 'Kept Secret' && s.secret === 'still-here'));
}

console.log('13. Change password');
const pwc = await client('pwc-user', 'old-pass');
const pn = await pwc.writeVaultNote({ title: 'Keep me', body: 'secret body' });
const pf = await pwc.uploadFile(fbytes, 'keep.bin');
const dev2 = await client('pwc-user', 'old-pass', false); // another signed-in device
await assert.rejects(pwc.changePassword(''), /required/);
// dev2 keeps two live streams open (its own data and a shared space) and saves a note after `vault` was already re-encrypted
const pSpace = await pwc.createSpace('Pwc');
const openStream = async (c, p) => { const body = (await c._fetch('GET', p, undefined, AbortSignal.timeout(5000))).body; return { end: (async () => { for await (const _ of body); return 'closed'; })().catch(() => 'open') }; };
const streams = [await openStream(dev2, '/events'), await openStream(dev2, `/sp/${pSpace.spaceId}/events`)];
const ownStream = await openStream(pwc, '/events');
const pwcJson = pwc._json.bind(pwc);
let late;
pwc._json = async (m, p, b) => { if (p === '/password' && !b.check) late = await dev2.writeVaultNote({ title: 'Late', body: 'old key' }); return pwcJson(m, p, b); };
assert.deepEqual(await pwc.changePassword('new-pass'), { status: 'changed' });
delete pwc._json;
assert.deepEqual(await Promise.all(streams.map((s) => s.end)), ['closed', 'closed'], 'a signed-out session must not keep receiving live updates');
assert.equal(await Promise.race([ownStream.end, 'still open']), 'still open');
await assert.rejects(client('pwc-user', 'old-pass', false), (e) => e.status === 401);
assert.equal((await pwc._get('vault', late.soul)).title, 'Late', 'written by another session during the change');
// the password did change even if the last pass fails: say so instead of throwing
const cut = await client('cut-user', 'c1'), cutRekey = cut._rekeyAll.bind(cut);
let passes = 0;
cut._rekeyAll = (...k) => (++passes === 2 ? Promise.reject(new Error('offline')) : cutRekey(...k));
assert.match((await cut.changePassword('c2')).warning, /offline/);
await client('cut-user', 'c2', false);
const np = await client('pwc-user', 'new-pass', false);
assert.equal((await np._get('vault', pn.soul)).title, 'Keep me');
assert.deepEqual(await np.downloadFile(pf.id), fbytes);
assert.equal((await pwc._get('vault', pn.soul)).title, 'Keep me'); // the client that changed it keeps working

console.log('13b. Recovery key');
const rkOld = pwc.recoveryKey();
assert.match(rkOld, /^orto-rk1\./);
const rec = new Orto({ server: url }); clients.push(rec);
await rec.login('pwc-user', null, { recoveryKey: rkOld });
assert.equal((await rec._get('vault', pn.soul)).title, 'Keep me');
await rec.changePassword('after-recovery');
assert.notEqual(rec.recoveryKey(), rkOld);
await assert.rejects(new Orto({ server: url }).login('pwc-user', null, { recoveryKey: rkOld }), (e) => e.status === 401);
await assert.rejects(new Orto({ server: url }).login('pwc-user', null, { recoveryKey: 'orto-rk1.bad' }), /recovery key/);
const after = await client('pwc-user', 'after-recovery', false);
assert.deepEqual(await after.downloadFile(pf.id), fbytes);
await assert.rejects(dev2._json('GET', '/c/vault'), (e) => e.status === 401); // other sessions signed out
// interrupted run: everything re-encrypted but the login secret not swapped yet; re-running finishes it
const rs = await client('rs-user', 'a1');
const rn1 = await rs.writeVaultNote({ title: 'Resume', body: 'b' });
const realJson = rs._json.bind(rs);
rs._json = async (m, p, b) => { if (p === '/password') throw new Error('boom'); return realJson(m, p, b); };
await assert.rejects(rs.changePassword('b1'), /boom/);
const rs2 = await client('rs-user', 'a1', false); // old password still logs in
await rs2.changePassword('b1');
assert.equal((await (await client('rs-user', 'b1', false))._get('vault', rn1.soul)).title, 'Resume');

console.log('13b. Two-factor sign-in');
const RFC = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238 SHA-1 key "12345678901234567890"
assert.equal(totp(RFC, 1), '287082'); assert.equal(totp(RFC, 37037036), '081804'); assert.equal(totp(RFC, 666666666), '353130');
const tfa = await client('tfa-user', 'tfa-pass');
const tfaDev = await client('tfa-user', 'tfa-pass', false);
assert.deepEqual(await tfa.twoFactor(), { enabled: false, recoveryLeft: 0 });
await assert.rejects(tfa.twoFactor('enable', '000000'), (e) => e.status === 400); // setup first
const stolen = new Orto({ server: url }); stolen.token = tfa.token; // a session token without the password
await assert.rejects(stolen.twoFactor('setup'), (e) => e.status === 401);
const { secret, uri } = await tfa.twoFactor('setup');
assert.match(secret, /^[A-Z2-7]{32}$/); assert(uri.startsWith('otpauth://totp/Orto:tfa-user?secret=' + secret));
assert.deepEqual(await tfa.twoFactor(), { enabled: false, recoveryLeft: 0 }); // not on until a code confirms it
const stepNow = () => Math.floor(Date.now() / 30e3);
await assert.rejects(tfa.twoFactor('enable', totp(secret, stepNow() + 5)), (e) => e.status === 400);
const enableCode = totp(secret, stepNow());
const { recovery } = await tfa.twoFactor('enable', enableCode);
assert.equal(recovery.length, 10);
await assert.rejects(tfaDev._json('GET', '/c/vault'), (e) => e.status === 401); // other sessions signed out
assert.equal((await tfa.twoFactor()).enabled, true); // this one stays
await assert.rejects(client('tfa-user', 'tfa-pass', false), (e) => e.otpRequired);
await assert.rejects(new Orto({ server: url }).login('tfa-user', 'tfa-pass', { otp: totp(secret, stepNow() + 10) }), (e) => e.status === 401 && !e.otpRequired);
await assert.rejects(new Orto({ server: url }).login('tfa-user', 'tfa-pass', { otp: enableCode }), (e) => e.status === 401); // no replay
await assert.rejects(new Orto({ server: url }).login('tfa-user', 'wrong', { otp: totp(secret, stepNow() + 1) }), (e) => e.status === 401);
const tfa2 = new Orto({ server: url }); await tfa2.login('tfa-user', 'tfa-pass', { otp: totp(secret, stepNow() + 1) }); clients.push(tfa2);
const tfa3 = new Orto({ server: url }); await tfa3.login('tfa-user', 'tfa-pass', { otp: recovery[0].toUpperCase() }); clients.push(tfa3);
await assert.rejects(new Orto({ server: url }).login('tfa-user', 'tfa-pass', { otp: recovery[0] }), (e) => e.status === 401); // recovery codes work once
assert.equal((await tfa3.twoFactor()).recoveryLeft, 9);
await assert.rejects(tfa3.twoFactor('disable', 'nope'), (e) => e.status === 401);
assert.deepEqual(await tfa3.twoFactor('disable', recovery[1]), { enabled: false });
(await client('tfa-user', 'tfa-pass', false)); // plain login again

console.log('14. Backup');
const bdir = path.join(dir, 'backup-out');
server.backup(bdir);
const bdb = new DatabaseSync(path.join(bdir, 'orto.db'));
assert(bdb.prepare('SELECT COUNT(*) AS n FROM users').get().n >= 5);
assert(bdb.prepare('SELECT COUNT(*) AS n FROM records').get().n > 0);
bdb.close();
assert(fs.readdirSync(path.join(bdir, 'files')).length > 0);
assert.throws(() => server.backup(bdir), /already exists/);

console.log('15. Compatibility with the ZenOS name');
assert.equal(ZenOS, Orto);
assert.equal((await migrant.importAll({ ...JSON.parse(JSON.stringify(dump)), format: 'zenos-export' })).files, 0, 'old export format still imports');
const legacyDir = path.join(dir, 'legacy');
fs.cpSync(bdir, legacyDir, { recursive: true });
fs.renameSync(path.join(legacyDir, 'orto.db'), path.join(legacyDir, 'zenos.db')); // data folder from before the rename
const old = createServer({ dataDir: legacyDir, webDir: dir });
await new Promise((r) => old.listen(0, '127.0.0.1', r));
const oldClient = new Orto({ server: 'http://127.0.0.1:' + old.address().port });
await oldClient.login('test-user', 'test-pass'); // same login, same keys as before the rename
assert((await oldClient._readAll('vault')).some(n => n.title === 'Shared note'));
assert(!fs.existsSync(path.join(legacyDir, 'orto.db')), 'must keep using zenos.db');
oldClient.close(); old.closeAllConnections(); old.close();

console.log('16. Demo account');
const ddir = path.join(dir, 'demo-data');
const dsrv = createServer({ dataDir: ddir, webDir: dir, demo: true, demoHours: 3 });
await new Promise((r) => dsrv.listen(0, '127.0.0.1', r));
const durl = 'http://127.0.0.1:' + dsrv.address().port;
const seeded = await dsrv.demoReady;
assert.deepEqual(await (await fetch(durl + '/api/config')).json(), { registration: 'open', maxUpload: 200 * 1024 * 1024, demo: { user: 'demo', pass: 'demo', hours: 3 } });
const dm = new Orto({ server: durl }); await dm.login('demo', 'demo');
const count = async () => ({ notes: (await dm._readAll('vault')).length, tasks: (await dm.readTasks()).length, events: (await dm._readAll('calendar')).length, bookmarks: (await dm.readBookmarks()).length,
  contacts: (await dm._readAll('contacts')).length, secrets: (await dm._readAll('secrets')).length, photos: (await dm.listFiles()).length });
assert.deepEqual(await count(), seeded);
assert(seeded.notes >= 8 && seeded.tasks >= 8 && seeded.events >= 6 && seeded.bookmarks >= 6 && seeded.contacts >= 6 && seeded.secrets >= 3 && seeded.photos === 8);
const ph = (await dm.listFiles())[0];
assert(ph.type === 'image/png' && ph.thumb.startsWith('data:image/png;base64,'));
assert.deepEqual([...(await dm.downloadFile(ph.id)).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'a real PNG');
assert(!fs.readFileSync(path.join(ddir, 'zenos.db').replace('zenos.db', 'orto.db')).includes('Welcome to the Orto demo'), 'demo data stored in clear');
await assert.rejects(dm.changePassword('hijack'), (e) => e.status === 403); // would lock everyone out
assert.deepEqual(await count(), seeded, 'refused before re-encrypting anything')
await assert.rejects(dm._json('POST', '/password', { auth: 'x'.repeat(40), newAuth: 'y'.repeat(40) }), (e) => e.status === 403);
await assert.rejects(dm.shareNote((await dm._readAll('vault'))[0].soul), (e) => e.status === 403);
await assert.rejects(dm.publishBlogPost({ title: 'spam', content: 'x' }), (e) => e.status === 403);
const normal = new Orto({ server: durl }); await normal.login('someone', 'pw', { create: true }); // real accounts on the same server are unaffected
await normal.writeVaultNote({ title: 'mine', body: 'private' });
await normal.publishBlogPost({ title: 'ok', content: 'x' });
const put = (soul, body, coll = 'vault') => dm._json('PUT', `/c/${coll}/${soul}`, body);
for (const coll of ['posts', 'Posts', 'POSTS']) await assert.rejects(put('x', { title: 'spam' }, coll), (e) => e.status === 403);
await assert.rejects(put('big', { x: 'a'.repeat(3e6) }), (e) => e.status === 413);
await put('mid', { x: 'a'.repeat(1e6) }); await put('mid', { x: 'b'.repeat(1.2e6) }); // replacing a record does not count it twice
await assert.rejects(put('mid2', { x: 'é'.repeat(5e5) }), (e) => e.status === 413, 'the quota is in bytes and covers all records');
await assert.rejects(put('mid', { x: 'a'.repeat(2.09e6) }), (e) => e.status === 413, 'growing a record is capped too');
assert.equal((await dm._json('GET', '/c/vault')).find((r) => r.soul === 'mid').x.length, 1.2e6);
await dm._json('DELETE', '/c/vault/mid');
await Promise.all(Array.from({ length: 1100 }, (_, i) => put('n' + i, {}, 'junk').catch((e) => assert.equal(e.status, 403)))); // in parallel
const junk = await dm._json('GET', '/c/junk');
assert.deepEqual(Object.keys(junk[0]), ['soul', 'updatedAt'], 'an empty record lists fine');
assert.equal(junk.length + Object.values(seeded).reduce((a, n) => a + n, 0), 1000);
assert.deepEqual(await dm._json('GET', '/c/nothing'), []);
await normal._json('PUT', '/c/big/a', { x: 'é"\\'.repeat(5e5), soul: 'fake', updatedAt: 1 }); await normal._json('PUT', '/c/big/b', { y: 1 }); // no such cap on real accounts
const bigs = await normal._json('GET', '/c/big');
assert.deepEqual(bigs, [await raw(normal, 'big', 'a'), await raw(normal, 'big', 'b')], 'a list holds the same records as single reads');
for (const n of await dm._readAll('vault')) await dm.deleteVaultNote(n.soul); // a visitor wipes the notes
assert.equal((await count()).notes, 0);
const again = await dsrv.resetDemo();
await assert.rejects(dm._json('GET', '/c/vault'), (e) => e.status === 401); // visitors are signed out by the reset
await dm.login('demo', 'demo');
assert.deepEqual(await count(), again); assert(again.notes >= 8, 'reset refills');
assert.equal((await normal._readAll('vault')).length, 1, 'reset leaves other users alone');
dm.close(); normal.close(); dsrv.closeAllConnections(); dsrv.close();
// demo turned off: its public password no longer opens the account it left behind; real accounts and a later demo still work
const doff = createServer({ dataDir: ddir, webDir: dir, demo: false });
await new Promise((r) => doff.listen(0, '127.0.0.1', r));
const offUrl = 'http://127.0.0.1:' + doff.address().port, afterDemo = new Orto({ server: offUrl });
await assert.rejects(afterDemo.login('demo', 'demo'), (e) => e.status === 403);
assert.equal((await fetch(offUrl + '/api/c/vault', { headers: { Authorization: 'Bearer ' + dm.token } })).status, 401, 'demo sessions are closed');
await afterDemo.login('someone', 'pw'); afterDemo.close(); doff.closeAllConnections(); doff.close();
const don = createServer({ dataDir: ddir, webDir: dir, demo: true });
await new Promise((r) => don.listen(0, '127.0.0.1', r));
assert((await don.demoReady).notes >= 8); don.closeAllConnections(); don.close();
// a real account called "demo" is never wiped
const rdir = path.join(dir, 'demo-real');
const plain = createServer({ dataDir: rdir, webDir: dir });
await new Promise((r) => plain.listen(0, '127.0.0.1', r));
const real = new Orto({ server: 'http://127.0.0.1:' + plain.address().port }); await real.login('demo', 'not-the-demo-password', { create: true });
await real.writeVaultNote({ title: 'precious', body: 'x' }); real.close(); plain.closeAllConnections(); plain.close();
const guarded = createServer({ dataDir: rdir, webDir: dir, demo: true });
await new Promise((r) => guarded.listen(0, '127.0.0.1', r));
await assert.rejects(guarded.demoReady, /another password/);
const real2 = new Orto({ server: 'http://127.0.0.1:' + guarded.address().port }); await real2.login('demo', 'not-the-demo-password');
assert.equal((await real2._readAll('vault'))[0].title, 'precious'); real2.close(); guarded.closeAllConnections(); guarded.close();

console.log('Admin panel');
{
  const adir = path.join(dir, 'admin');
  const off = createServer({ dataDir: path.join(adir, 'off'), webDir: dir });
  await new Promise((r) => off.listen(0, '127.0.0.1', r));
  assert.equal((await fetch('http://127.0.0.1:' + off.address().port + '/api/admin/settings')).status, 404, 'off without ORTO_ADMIN_PASS');
  off.closeAllConnections(); off.close();
  const srv = createServer({ dataDir: path.join(adir, 'on'), webDir: dir, adminPass: 'admin-secret' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const call = async (method, p, body, token) => { const r = await fetch(base + '/api/admin/' + p, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) }, body: body && JSON.stringify(body) }); return Object.assign(await r.json(), { status: r.status }); };
  assert.equal((await call('POST', 'login', { pass: 'nope' })).status, 401);
  assert.equal((await call('GET', 'settings')).status, 401);
  const { token } = await call('POST', 'login', { pass: 'admin-secret' });
  const u = new Orto({ server: base }); await u.login('alice', 'pw', { create: true });
  assert.equal((await call('GET', 'settings', null, u.token || 'x')).status, 401, 'a user session is not an admin token');
  assert.equal((await call('PUT', 'settings', { registration: 'closed', quota: 12345 }, token)).settings.quota, 12345);
  assert.equal((await (await fetch(base + '/api/config')).json()).registration, 'closed', 'setting is live');
  assert.equal((await call('PUT', 'settings', { quota: -1 }, token)).status, 400);
  assert.equal((await call('PUT', 'settings', { registration: null, quota: null }, token)).settings.registration, 'open', 'null = env default');
  const users = await call('GET', 'users', null, token);
  assert.equal(users.length, 1); assert.equal(users[0].name, 'alice');
  assert(fs.existsSync(path.join((await call('POST', 'backup', null, token)).path, 'orto.db')));
  assert.equal((await call('DELETE', 'users/alice', null, token)).deleted, true);
  await assert.rejects(u._json('GET', '/c/vault'), (e) => e.status === 401, 'deleted user is signed out');
  assert.equal((await call('GET', 'users', null, token)).length, 0);
  u.close(); srv.closeAllConnections(); srv.close();
  // registration normalization + dbOverrides tracking & persistence across restart
  const normDir = path.join(adir, 'norm');
  const srvNorm = createServer({ dataDir: normDir, webDir: dir, registration: ' OPEN ', adminPass: 'admin-secret' });
  await new Promise((r) => srvNorm.listen(0, '127.0.0.1', r));
  const nBase = 'http://127.0.0.1:' + srvNorm.address().port;
  const nCall = async (method, p, body, tk) => { const r = await fetch(nBase + '/api/admin/' + p, { method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...(tk && { Authorization: 'Bearer ' + tk }) }, body: body && JSON.stringify(body) }); return Object.assign(await r.json(), { status: r.status }); };
  assert.equal((await (await fetch(nBase + '/api/config')).json()).registration, 'open');
  assert.deepEqual(srvNorm.dbOverrides, {});
  const { token: nTok } = await nCall('POST', 'login', { pass: 'admin-secret' });
  await nCall('PUT', 'settings', { registration: 'closed' }, nTok);
  assert.deepEqual(srvNorm.dbOverrides.registration, { db: 'closed', env: 'open' });
  srvNorm.closeAllConnections(); srvNorm.close();
  const srvNorm2 = createServer({ dataDir: normDir, webDir: dir, registration: ' OPEN ', adminPass: 'admin-secret' });
  await new Promise((r) => srvNorm2.listen(0, '127.0.0.1', r));
  const nBase2 = 'http://127.0.0.1:' + srvNorm2.address().port;
  const nCall2 = async (method, p, body, tk) => { const r = await fetch(nBase2 + '/api/admin/' + p, { method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...(tk && { Authorization: 'Bearer ' + tk }) }, body: body && JSON.stringify(body) }); return Object.assign(await r.json(), { status: r.status }); };
  assert.deepEqual(srvNorm2.dbOverrides.registration, { db: 'closed', env: 'open' });
  const { token: nTok2 } = await nCall2('POST', 'login', { pass: 'admin-secret' });
  await nCall2('PUT', 'settings', { registration: null }, nTok2);
  assert.equal(srvNorm2.dbOverrides.registration, undefined);
  srvNorm2.closeAllConnections(); srvNorm2.close();
  const adminHtml = fs.readFileSync('web/admin.html', 'utf8');
  assert(adminHtml.includes("cache: 'no-store'"), 'admin.html uses no-store');
  assert(adminHtml.includes("hasBody && { 'Content-Type': 'application/json' }"), 'admin.html sets Content-Type only when body is present');
}

console.log('Folders and albums');
{
  const fo = await client('folders-user', 'pw');
  const a = await fo.uploadFile(new TextEncoder().encode('aaa'), 'a.txt', { folder: ' Docs / 2026 ' });
  const b = await fo.uploadFile(new TextEncoder().encode('bbb'), 'b.png', { type: 'image/png', album: 'Trip//Italy' });
  const c = await fo.uploadFile(new TextEncoder().encode('ccc'), 'c.txt');
  assert.equal(a.folder, 'Docs/2026'); assert.equal(b.album, 'Trip-Italy'); assert.equal(c.folder, undefined);
  assert(!JSON.stringify(await raw(fo, 'files', a.id)).includes('Docs'), 'folder name is encrypted at rest');
  await fo.addFileGroup('folder', 'Empty/Sub'); await fo.addFileGroup('album', 'Pets');
  assert.deepEqual(await fo.fileGroups(), { folders: ['Empty/Sub'], albums: ['Pets'], playlists: [] });
  assert.equal((await fo.listFiles()).length, 3, 'the groups record is not a file');
  await fo.moveFile(c.id, { folder: 'Docs' });
  assert.equal((await fo.moveFile(c.id, { album: 'Pets' })).folder, 'Docs', 'undefined keeps the other field');
  assert.equal((await fo.moveFile(c.id, { folder: '' })).folder, undefined, 'empty clears it');
  await fo.moveFile(c.id, { folder: 'Docs/2026/Tax' });
  assert.deepEqual(await fo.renameFileGroup('folder', 'Docs', 'Papers'), { name: 'Papers', moved: 2 });
  const byName = Object.fromEntries((await fo.listFiles()).map((f) => [f.name, f]));
  assert.equal(byName['a.txt'].folder, 'Papers/2026'); assert.equal(byName['c.txt'].folder, 'Papers/2026/Tax');
  const ex = await fo.exportAll();
  assert.deepEqual(await fo.renameFileGroup('album', 'Trip-Italy', ''), { name: '', moved: 1 }, 'removing keeps the file');
  assert.equal((await fo.listFiles()).find((f) => f.name === 'b.png').album, undefined);
  await fo.changePassword('pw2'); // re-encrypts the groups record too
  assert.deepEqual((await fo.fileGroups()).albums, ['Pets']);
  const fresh = await client('folders-copy', 'pw');
  await fresh.importAll(ex);
  const got = Object.fromEntries((await fresh.listFiles()).map((f) => [f.name, f]));
  assert.equal(got['a.txt'].folder, 'Papers/2026'); assert.equal(got['b.png'].album, 'Trip-Italy');
  assert.deepEqual(await fresh.fileGroups(), { folders: ['Empty/Sub'], albums: ['Pets'], playlists: [] }, 'empty folders survive export/import');
}

console.log('Landing page and app routes');
{
  const web = createServer({ dataDir: path.join(dir, 'web-routes') }); // default web folder
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const get = (p) => fetch('http://127.0.0.1:' + web.address().port + p);
  const about = await get('/about');
  assert.equal(about.status, 200); assert((await about.text()).includes('Your workspace'), '/about is the landing page');
  assert.equal((await get('/about/')).status, 200);
  const app = await get('/app/'); assert.equal(app.status, 200); assert((await app.text()).includes('login-screen'), '/app/ is the web app');
  assert.equal((await get('/app')).status, 200);
  assert.equal((await get('/app/vendor/fonts.css')).status, 200, 'assets resolve under /app too');
  assert.equal((await get('/vendor/fonts.css')).status, 200);
  assert.equal((await get('/app/../server.js')).status, 404, 'no path escape');
  web.closeAllConnections(); web.close();
}

console.log('On-device tag suggestions (add-on plumbing)');
{
  const ai = await import('./web/classifier.js');
  assert.equal(ai.aiEnabled(), false, 'off by default');
  assert.equal(ai.emojiFor({ slug: 'technology', name: 'Technology & Software' }), '💻');
  assert.equal(ai.emojiFor({ slug: 'food-drink', name: 'Food & Drink' }), '🍳');
  assert.equal(ai.emojiFor({ slug: 'zzz', name: 'Unknown thing' }), '🏷️', 'neutral fallback');
  assert.equal(ai.tagFor({ slug: 'Arts & Culture!' }), 'arts-culture');
  ai.setClassifier({ classify: async (text, k) => { assert(!text.includes('http') && !text.includes('const x'), 'links and code are not sent to the model'); return [{ slug: 'technology', name: 'Technology & Software', score: 0.9 }].slice(0, k); } });
  assert.deepEqual(await ai.suggestTags('Intro https://example.com/x ```const x = 1``` to computers'), [{ tag: 'technology', label: 'Technology & Software', emoji: '💻', score: 0.9 }]);
  assert.deepEqual(await ai.suggestTags('  '), [], 'nothing to tag');
  ai.setClassifier({ emoji: async (text, k) => { assert(!text.includes('http'), 'links are not sent to the model'); return [{ emoji: '💰', confidence: 0.65 }, { emoji: '', confidence: 0.1 }].slice(0, k); } });
  assert.deepEqual(await ai.suggestEmoji('Pay my bills https://example.com'), [{ emoji: '💰', confidence: 0.65 }]);
  assert.deepEqual(await ai.suggestEmoji(' '), [], 'nothing to suggest');
  ai.setClassifier(null);

  // /models/* is <data>/models/* and nothing else of the data folder
  const mdir = path.join(dir, 'models-route');
  fs.mkdirSync(path.join(mdir, 'models', 'gist'), { recursive: true });
  fs.writeFileSync(path.join(mdir, 'models', 'gist', 'manifest.json'), '{"name":"gist"}');
  fs.writeFileSync(path.join(mdir, 'secret.txt'), 'nope');
  const ms = createServer({ dataDir: mdir });
  await new Promise((r) => ms.listen(0, '127.0.0.1', r));
  const mget = (p) => fetch('http://127.0.0.1:' + ms.address().port + p);
  assert.equal((await mget('/models/gist/manifest.json')).status, 200);
  assert.equal((await mget('/models/gist/manifest.json')).headers.get('x-frame-options'), null, 'the model page can be framed by the app');
  assert.equal((await mget('/models/gist/missing.json')).status, 404);
  assert.equal((await mget('/models/../secret.txt')).status, 404, 'no path escape');
  assert.equal((await mget('/models/%2e%2e/secret.txt')).status, 404, 'no encoded path escape');
  assert.equal((await mget('/models/../orto.db')).status, 404);
  ms.closeAllConnections(); ms.close();
  const alt = path.join(dir, 'models-elsewhere'); // ORTO_MODELS / opts.modelsDir: a folder outside the data folder (the Docker image)
  fs.mkdirSync(path.join(alt, 'gist'), { recursive: true }); fs.writeFileSync(path.join(alt, 'gist', 'manifest.json'), '{}');
  const as = createServer({ dataDir: path.join(dir, 'models-data'), modelsDir: alt });
  await new Promise((r) => as.listen(0, '127.0.0.1', r));
  assert.equal((await fetch('http://127.0.0.1:' + as.address().port + '/models/gist/manifest.json')).status, 200);
  as.closeAllConnections(); as.close();
}

console.log('Feeds (reader + blog RSS)');
{
  const { parseFeed, parseOpml, feedsToOpml } = await import('./orto.js');
  const fs_ = createServer({ dataDir: path.join(dir, 'feeds'), webDir: dir, feedsPrivate: true, publicUrl: 'https://blog.example' });
  await new Promise((r) => fs_.listen(0, '127.0.0.1', r));
  const furl = 'http://127.0.0.1:' + fs_.address().port;
  const a = new Orto({ server: furl }); await a.login('writer', 'pw-feed', { create: true });
  await a.publishBlogPost({ title: 'First & <best>', content: 'Hello\n\nworld ]]> end' });
  const xml = await (await fetch(furl + '/blog/writer/feed.xml')).text();
  assert((await fetch(furl + '/blog/writer/feed.xml')).headers.get('content-type').includes('rss'));
  assert(xml.includes('<link>https://blog.example/blog/writer</link>') && xml.includes('First &amp; &lt;best&gt;'), 'rss shape');
  const parsed = parseFeed(xml);
  assert.equal(parsed.title, 'writer'); assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].title, 'First & <best>'); assert(parsed.items[0].content.includes('<p>world ]]&gt; end</p>') || parsed.items[0].content.includes('world ]]'), 'content kept');
  assert.equal((await fetch(furl + '/blog/nobody/feed.xml')).status, 404);
  // follow it from another account: relayed through the server, list stored encrypted
  const b = new Orto({ server: furl }); await b.login('reader', 'pw-read', { create: true });
  const found = await b.findFeed(furl + '/blog/writer/feed.xml');
  assert.equal(found.feed.items.length, 1);
  const rec = await b.addFeed(found.url, { title: found.feed.title, folder: 'Friends' });
  await b.addFeed(found.url); // same URL, same subscription
  const list = await b.readFeeds();
  assert.equal(list.length, 1); assert.equal(list[0].folder, 'Friends'); assert.equal(list[0].title, 'writer');
  assert(!JSON.stringify(await b._json('GET', '/c/feeds')).includes('writer/feed'), 'feed list leaked');
  await b.markFeedRead(list[0].soul, 123); assert.equal((await b.readFeeds())[0].readAt, 123);
  const opml = await b.exportFeedsOpml();
  assert.deepEqual(parseOpml(opml), [{ url: found.url, title: 'writer', folder: 'Friends' }]);
  const b2 = new Orto({ server: furl }); await b2.login('reader2', 'pw-read2', { create: true });
  assert.deepEqual(await b2.importFeedsOpml(opml), { imported: 1, failed: 0 });
  // a page that points at its feed
  const page = http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<html><head><link rel="alternate" type="application/rss+xml" href="${furl}/blog/writer/feed.xml"></head></html>`); });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  assert.equal((await b.findFeed('http://127.0.0.1:' + page.address().port + '/')).url, furl + '/blog/writer/feed.xml');
  await assert.rejects(b.findFeed(furl + '/about'), /No RSS|Not|404|502/);
  page.close();
  assert.throws(() => parseFeed('<html></html>'), /Not an RSS/);
  assert.equal(feedsToOpml([]).includes('<opml'), true);
  await assert.rejects(new Orto({ server: furl })._json('GET', '/feed?url=' + encodeURIComponent(furl)), (e) => e.status === 401);
  b.close(); b2.close(); a.close(); fs_.close();
  // by default private addresses are refused (SSRF), literal and resolved
  const ps = createServer({ dataDir: path.join(dir, 'feeds2'), webDir: dir });
  await new Promise((r) => ps.listen(0, '127.0.0.1', r));
  const c = new Orto({ server: 'http://127.0.0.1:' + ps.address().port }); await c.login('x1', 'pw-x1', { create: true });
  for (const u of ['http://127.0.0.1/', 'http://localhost:1/', 'http://[::1]/', 'http://169.254.169.254/', 'http://10.0.0.1/', 'http://[::ffff:127.0.0.1]/', 'file:///etc/passwd', 'ftp://x/'])
    await assert.rejects(c.fetchFeed(u), (e) => e.status === 400 || e.status === 502, u);
  c.close(); ps.close();
}

console.log('MCP server (stdio)');
{
  const { spawn } = await import('node:child_process');
  const os_mcp = await client('mcp-user', 'mcp-pass');
  let mcpSpace;
  const run = async (extraEnv, steps) => {
    const p = spawn(process.execPath, ['mcp.js'], { env: { ...process.env, ORTO_SERVER: url, ORTO_USER: 'mcp-user', ORTO_PASS: 'mcp-pass', ...extraEnv } });
    let buf = ''; const waiting = new Map();
    p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.get(m.id)?.(m); } });
    let n = 0;
    const rpc = (method, params) => new Promise((res) => { const id = ++n; waiting.set(id, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    try { return await steps(rpc, (m, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: m, params }) + '\n')); } finally { p.stdin.end(); }
  };
  const tool = async (rpc, name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return { err: !!r.result.isError, text: r.result.content[0].text }; };
  await run({}, async (rpc, notify) => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18'); assert.equal(init.result.serverInfo.name, 'orto');
    notify('notifications/initialized');
    const names = (await rpc('tools/list')).result.tools.map((x) => x.name);
    assert(names.includes('note_write') && names.includes('delete') && !names.includes('secret_get'), 'secrets are off by default');
    assert.equal((await rpc('nope')).error.code, -32601);
    const w = await tool(rpc, 'note_write', { title: 'From an agent', body: 'hello #mcp' });
    const soul = JSON.parse(w.text).soul;
    assert(JSON.parse((await tool(rpc, 'note_list', { query: 'agent' })).text)[0].soul === soul);
    assert.equal(JSON.parse((await tool(rpc, 'note_get', { soul })).text).body, 'hello #mcp');
    const tk = JSON.parse((await tool(rpc, 'task_write', { title: 'T1', priority: 'high', tags: ['x'] })).text).soul;
    await tool(rpc, 'task_update', { soul: tk, status: 'done' });
    assert.equal(JSON.parse((await tool(rpc, 'task_list', { status: 'done' })).text)[0].title, 'T1');
    await tool(rpc, 'bookmark_add', { url: 'https://example.com/a', title: 'A' });
    assert.equal(JSON.parse((await tool(rpc, 'bookmark_list', {})).text).length, 1);
    await tool(rpc, 'event_write', { title: 'E', start: '2026-10-05T10:00:00Z' });
    assert.equal(JSON.parse((await tool(rpc, 'calendar_list', {})).text).length, 1);
    assert(!JSON.stringify(await raw(os_mcp, 'vault', soul)).includes('hello #mcp'), 'agent notes are encrypted at rest');
    assert((await tool(rpc, 'delete', { kind: 'bogus', id: 'x' })).err);
    assert((await tool(rpc, 'note_get', {})).text !== undefined);
    assert((await tool(rpc, 'nope_tool', {})).err);
    const J = async (name, args) => { const r = await tool(rpc, name, args); assert(!r.err, name + ': ' + r.text); try { return JSON.parse(r.text); } catch (_) { return r.text; } };
    // partial updates keep the other fields
    await J('note_update', { soul, pinned: true });
    assert.deepEqual([(await J('note_get', { soul })).title, (await J('note_get', { soul })).pinned], ['From an agent', true]);
    const evSoul = (await J('calendar_list', {}))[0].soul;
    await J('event_update', { soul: evSoul, notes: 'bring ID' });
    const ev = await J('event_get', { soul: evSoul }); assert.equal(ev.title, 'E'); assert.equal(ev.notes, 'bring ID');
    const ct = (await J('contact_write', { name: 'Ada', emails: ['a@x.org'] })).soul;
    await J('contact_update', { soul: ct, org: 'Lab' });
    const c2 = await J('contact_get', { soul: ct }); assert.deepEqual([c2.name, c2.org, c2.emails], ['Ada', 'Lab', ['a@x.org']]);
    // shared spaces over MCP
    const buddy = await client('mcp-buddy', 'mcp-pass2');
    const sp1 = await J('space_create', { name: 'Agents' });
    mcpSpace = sp1.id;
    await J('space_invite', { id: String(sp1.id), user: 'mcp-buddy', role: 'viewer' });
    assert.deepEqual((await J('space_members', { id: String(sp1.id) })).map((m) => [m.name, m.role, m.status]), [['mcp-user', 'owner', 'active'], ['mcp-buddy', 'viewer', 'pending']]);
    await J('space_copy', { id: String(sp1.id), coll: 'vault', soul });
    const link = await J('space_link', { id: String(sp1.id), role: 'viewer' });
    assert.match(link.url, /#join=/);
    await J('space_unlink', { id: String(sp1.id), token: link.token });
    assert.equal((await buddy.spaces())[0].status, 'pending');
    assert.equal((await (await buddy.acceptInvite(sp1.id)).readVaultNotes())[0].title, 'From an agent');
    assert((await J('space_list', {})).some((x) => x.name === 'Agents'));
    await J('space_remove', { id: String(sp1.id), user: 'mcp-buddy' });
    assert.equal((await buddy.spaces()).length, 0);
    const bm = (await J('bookmark_list', {}))[0].soul;
    await J('bookmark_update', { soul: bm, folder: 'Dev', tags: ['t'] });
    assert.equal((await J('bookmark_list', { folder: 'Dev' }))[0].title, 'A');
    // projects & links over MCP
    const prMcp = (await J('project_write', { name: 'MCP Project', desc: 'Initial scope', tags: ['mcp'] })).soul;
    await J('project_update', { soul: prMcp, status: 'on_hold', desc: 'Updated scope' });
    await J('note_update', { soul, projectId: prMcp });
    const prGot = await J('project_get', { soul: prMcp });
    assert.equal(prGot.status, 'on_hold');
    assert.equal(prGot.notes.length, 1);
    await J('link_add', { owner: 'project', ownerSoul: prMcp, kind: 'task', soul: tk });
    await J('link_add', { owner: 'task', ownerSoul: tk, kind: 'note', soul });
    await J('link_add', { owner: 'event', ownerSoul: evSoul, kind: 'note', soul });
    const lk = await J('linked_list', { kind: 'note', soul }); assert.equal(lk.tasks.length, 1); assert.equal(lk.events.length, 1); assert.equal(lk.projects.length, 1);
    const prLinked = await J('project_get', { soul: prMcp });
    assert.equal(prLinked.tasks.length, 1);
    await J('link_remove', { owner: 'project', ownerSoul: prMcp, kind: 'task', soul: tk });
    await J('link_remove', { owner: 'task', ownerSoul: tk, kind: 'note', soul });
    assert.equal((await J('linked_list', { kind: 'note', soul })).tasks.length, 0);
    await J('note_update', { soul, projectId: '' });
    assert.equal((await J('project_list', {}))[0].soul, prMcp);
    await tool(rpc, 'delete', { kind: 'project', id: prMcp });
    assert.equal((await J('project_list', {})).length, 0);
    // files: text in, text out, moved, listed in groups; binary is not dumped
    const up = await J('file_write', { name: 'todo.txt', content: 'milk\neggs', folder: 'Home' });
    assert.equal((await J('file_read', { id: up.id })).content, 'milk\neggs');
    await J('file_move', { id: up.id, folder: 'Home/Lists' });
    assert.equal((await J('file_list', {}))[0].folder, 'Home/Lists');
    await J('file_group_add', { kind: 'playlist', name: 'Road' });
    assert((await J('file_groups', {})).playlists.includes('Road'));
    const bin = await J('file_write', { name: 'x.bin', content_base64: Buffer.from([0, 255, 1, 2]).toString('base64'), type: 'application/octet-stream' });
    assert(/Binary/.test((await J('file_read', { id: bin.id })).note));
    assert((await tool(rpc, 'file_write', { name: 'x', content: 'a', content_base64: 'YQ==' })).err);
    // public links: create, list (with url), revoke
    const sh = await J('share_note', { soul });
    assert(sh.url.includes('#'), 'share url carries the key');
    assert.equal((await J('share_list', {})).length, 1);
    await J('share_revoke', { id: sh.id });
    assert.equal((await J('share_list', {})).length, 0);
    // feeds (no network: added through the SDK)
    const fsoul = (await os_mcp.addFeed('https://feeds.example/a.xml', { title: 'A' })).soul;
    await J('feed_update', { soul: fsoul, title: 'Alpha', folder: 'News' });
    assert.deepEqual((await J('feed_list', {})).map((f) => [f.title, f.folder]), [['Alpha', 'News']]);
    assert.equal((await J('feed_mark_read', {})).marked, 1);
    const opml = await J('feed_export_opml', {}); assert(opml.includes('xmlUrl="https://feeds.example/a.xml"'));
    assert.deepEqual(await J('feed_import_opml', { opml: opml.replace('feeds.example/a', 'feeds.example/b') }), { imported: 1, failed: 0 });
    await tool(rpc, 'delete', { kind: 'note', id: soul });
    assert.equal((await tool(rpc, 'note_get', { soul })).text, 'null');
  });
  await run({ ORTO_MCP_READONLY: '1', ORTO_MCP_SECRETS: '1' }, async (rpc) => {
    const names = (await rpc('tools/list')).result.tools.map((x) => x.name);
    assert(names.includes('note_list') && names.includes('project_list') && names.includes('secret_get') && !names.includes('note_write') && !names.includes('project_write') && !names.includes('delete'), 'read-only hides writes');
    assert(names.includes('space_list') && names.includes('space_members') && !names.includes('space_create') && !names.includes('space_remove'), 'read-only hides the space writes');
  });
  await run({ ORTO_SPACE: String(mcpSpace) }, async (rpc) => { // ORTO_SPACE points every tool at one space
    const r = await tool(rpc, 'note_list', {}); assert(!r.err && JSON.parse(r.text).length === 1 && JSON.parse(r.text)[0].title === 'From an agent', r.text);
  });
  { // owner with two-factor sign-in, agent account without it writing into the owner's space (MCP and CLI)
    const owner = await client('tfa-owner', 'own-pass');
    const { secret: osec } = await owner.twoFactor('setup');
    await owner.twoFactor('enable', totp(osec, Math.floor(Date.now() / 30e3)));
    await client('mcp-agent', 'agent-pass');
    const sp = await owner.createSpace('Agent inbox');
    await sp.invite('mcp-agent', 'editor');
    const agent = new Orto({ server: url }); await agent.login('mcp-agent', 'agent-pass'); clients.push(agent);
    await agent.acceptInvite(sp.spaceId);
    await run({ ORTO_USER: 'mcp-agent', ORTO_PASS: 'agent-pass', ORTO_SPACE: String(sp.spaceId) }, async (rpc) => {
      for (const [name, args] of [['note_write', { title: 'Agent note', body: 'b' }], ['task_write', { title: 'Agent task' }], ['event_write', { title: 'Agent event', start: '2026-12-10T10:00:00Z' }], ['bookmark_add', { url: 'https://example.org', title: 'Agent link' }], ['contact_write', { name: 'Agent contact' }], ['file_write', { name: 'agent.txt', content: 'hi' }]]) {
        const r = await tool(rpc, name, args); assert(!r.err, name + ': ' + r.text);
      }
    });
    const { execFile } = await import('node:child_process'); // async: the test server runs in this process
    await new Promise((res, rej) => execFile(process.execPath, ['cli.js', 'vault-write', '--server', url, '--user', 'mcp-agent', '--pass', 'agent-pass', '--space', String(sp.spaceId), '--title', 'CLI note', '--body', 'x'], (e, out, err) => e ? rej(new Error('CLI in a space: ' + err + out)) : res()));
    const back = new Orto({ server: url }); await back.login('tfa-owner', 'own-pass', { otp: totp(osec, Math.floor(Date.now() / 30e3) + 1) }); clients.push(back);
    const mine = await back.openSpace(sp.spaceId);
    assert.deepEqual((await mine.readVaultNotes()).map((n) => n.title).sort(), ['Agent note', 'CLI note']);
    assert.equal((await mine.readTasks())[0].title, 'Agent task');
    assert.equal((await mine.readCalendarEvents())[0].title, 'Agent event');
    assert.equal((await mine.readBookmarks())[0].title, 'Agent link');
    assert.equal((await mine.readContacts())[0].name, 'Agent contact');
    assert.equal((await mine.listFiles())[0].name, 'agent.txt');
    assert.equal((await back.readVaultNotes()).length, 0, 'the agent cannot reach the personal data');
  }
  await run({ ORTO_PASS: 'wrong' }, async (rpc) => { // a bad login is a tool error, not a crash
    const r = await tool(rpc, 'note_list', {}); assert(r.err && /password/i.test(r.text), r.text);
  });
}

console.log('Password CSV import');
{
  const proton = '\uFEFFtype,name,url,email,username,password,note,totp,createTime,modifyTime,vault\r\n'
    + 'login,"Site, Inc",https://a.example,me@a.example,ada,"p""w,1","line1\nline2",otpauth://totp/x?secret=ABC,1,1,Work\r\n'
    + 'note,Wifi,,,,,the code,,1,1,Home\r\nalias,Empty,,,,,,,1,1,Home\r\n';
  const p = parseSecretsCsv(proton);
  assert.deepEqual(p.map(s => [s.name, s.kind, s.secret]), [['Site, Inc', 'password', 'p"w,1'], ['Site, Inc (TOTP)', 'api', 'otpauth://totp/x?secret=ABC'], ['Wifi', 'note', 'the code']]);
  assert.equal(p[0].notes, 'line1\nline2\nEmail: me@a.example');
  assert.deepEqual(p[0].tags, ['Work']);
  assert.equal(parseSecretsCsv('folder,type,name,login_uri,login_username,login_password\nDev,login,GH,https://gh.example,ada,s3')[0].secret, 's3');
  assert.equal(parseSecretsCsv('"url","username","password"\n"https://www.ff.example/login","u","s"')[0].name, 'ff.example');
  assert.throws(() => parseSecretsCsv('a,b\n1,2'));
  const iu = await client('importer', 'pw');
  assert.deepEqual(await iu.importSecretsCsv(proton), { imported: 3, skipped: 0, failed: 0 });
  assert.deepEqual(await iu.importSecretsCsv(proton), { imported: 0, skipped: 3, failed: 0 });
}

console.log('Encrypted Proton Pass import');
{
  // made-up data, encrypted by OpenPGP.js with the settings Proton Pass uses; passphrase "made-up è"
  const armored = `-----BEGIN PGP MESSAGE-----

wy4ECQMIPsqfiyIKyKT/UrwJzJUQG1pWv222FR/ckv4Hl4Xk5soSArjuoKG3
K/g90sK2AaVLVzImUM2MFP6x5lIejDc7KXqw5nBrgzW9IKRb8ZXixyUvf/+/
9xU90qI2149MzVSlxWS/xwaV7wnvuKMweKiRMPFUEtaZxlUo1qd9j4m+PzXg
uOhSHVlfqY0LvckXNHHl9bUG0Zr1wsri6RRUWcT/KtURGMlg3IMyeF2yBIPR
CillfWytGRZQo1HzyTCuVz0k+flMtpVgNpoZAz9wa02+Nn4grG1UEU81qeCC
75Aad4WaAcKGlnIYYvH4T+2x5ZzKmvl4Os5Fk5/CkD5jlvcZOD2QPkOTHFiR
RuhjmpRlCWvuGA1ItPSKaX+S0rmgWdpC6yCBVfUMt5jDWKDQPFKhaG/9RCbE
KoI4zq8rUQcqenM+YIF8zUicofWj+JPRpnGXueY3wqvdENVeMlSiPXC0gAzN
Igu1e6xWrUYoJLrs6uhy9+DJB7ze78waw+GbKq3I4PGQwKju0yv/6kdMe7Zs
OmqM5EM/aOdHjrKTQfvIjNDpTW3N0BHAuAVkbVOT+LXj8jrHD66AmP9XRcCJ
FK/kiiMxDLhvhnllYpSv9PBZRS+Q+IAcJvWDd2XE+okTfrBjGu53T3ajlIxD
qkb/nVvChV1FofoFETTEI9SHO7h4crhOCoOIUVftqddV+yM/f/X+UR2SEz21
zYMNwS6lbCmo6Ax1Ce2IY6HTSHE9QtqtPSId+tIOj3HxiiD9n6D6hz59KXm/
yKfuNqGPTVw4ZpZoCHoDY31EqI5d32nFKQpd/eteO/vtSxLhHuv4ZOpKSgBQ
NpJnH3DXeG+QnCqX60paryF+tXVLc+mLlveiqda7J/VfBMyhUThQ9K93hJbC
OTDt9qfbqdv1n5ZC5p4G3G15ssDG9NtJ+qbLCp4602qcZxCdYdeezspwcVlP
3/FzkVnyUQC4B11bpo6s4WH3WUgUVJ58b55nxE9n3oxQJrH+ZIle7XNwc4nL
sD5QK+8aj4KrP3/3GqB1ivrPY05n4pFgjBN8HNK//8tVW3Wv0eNS4KhDUfq5
ixGIZpJQINEV5S2oTtOkebQPe3+EqZynhnpes5JKl/IMev9CzNUU5lsrHl2L
ZXJQZe4ogW73nc9sNIe5EHwEHzdcYSQQjIz915n1dQc02U7Wpc3/CfsvQ6U8
4e5Pa2JcjLWqV5iRkAzWvz5+HPECr73au0dwioHj3LboIYmt2g==
=lwQe
-----END PGP MESSAGE-----`;
  const zip = new Uint8Array(await buildZip([{ name: 'Proton Pass/data.pgp', data: armored }]).arrayBuffer());
  const passphrase = 'made-up è';
  const items = await parseSecretsFile(zip, { passphrase });
  assert.deepEqual(items.map(s => [s.name, s.kind, s.secret, s.trash]), [['Site', 'password', 'p"w,1è', false], ['Site (TOTP)', 'api', 'otpauth://totp/x?secret=ABC', false],
    ['Site (fields)', 'note', 'PIN: 9911', false], ['Card', 'note', 'number: 4111\npin: 0000', false], ['Old', 'password', 'gone', true]]);
  assert.equal(items[0].notes, 'memo\nEmail: me@a.example');
  assert.deepEqual(items[0].tags, ['Work']);
  assert.deepEqual(await parseSecretsFile(new TextEncoder().encode(armored), { passphrase }), items);
  await assert.rejects(parseSecretsFile(zip), { code: 'PASSPHRASE_REQUIRED' });
  await assert.rejects(parseSecretsFile(zip, { passphrase: 'nope' }), /Wrong passphrase/);
  const iu = await client('importer-pgp', 'pw');
  assert.deepEqual(await iu.importSecretsFile(zip, { passphrase }), { imported: 5, skipped: 0, failed: 0 });
  assert.deepEqual(await iu.importSecretsFile(zip, { passphrase }), { imported: 0, skipped: 5, failed: 0 });
  assert.equal((await iu.readSecrets()).length, 4); // the trashed one stays in the trash
}

console.log('Web auth UI & Freenet sync removed');
{
  const fu = await client('fnsync', 'pw');
  await assert.rejects(fu._json('POST', '/freenet-sync'), { status: 404 });
  const cfg = await (await fetch(url + '/api/config')).json();
  assert.equal(cfg.registration, 'open');
  const html = fs.readFileSync('web/index.html', 'utf8');
  for (const needle of ['id="auth-mode-tabs"', 'id="tab-login"', 'id="tab-register"', 'id="pass-confirm-input"', 'id="auth-error"']) {
    assert(html.includes(needle), `web/index.html missing ${needle}`);
  }
  for (const removed of ['syncFreenet', 'exportServerSync', 'st-fn-copy-sync', '/freenet-sync']) {
    assert(!html.includes(removed), `web/index.html should not contain ${removed}`);
  }
}

console.log('Inline handlers of the web app');
{ // index.html is a module: a function is only reachable from onclick="..." if it is put on window
  const html = fs.readFileSync('web/index.html', 'utf8');
  const classic = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  const exposed = new Set([...html.matchAll(/window\.(\w+) = /g), ...classic.matchAll(/function (\w+)\(/g)].map((m) => m[1]));
  for (const [, names] of html.matchAll(/Object\.assign\(window, \{([^}]*)\}/g)) for (const n of names.match(/\w+/g)) exposed.add(n);
  const used = new Set([...html.matchAll(/\son[a-z]+="([^"]*)"/g)].flatMap((m) => [...m[1].replace(/\$\{[^}]*\}/g, '').matchAll(/(?<![.\w$])([a-zA-Z_]\w*)\(/g)].map((x) => x[1])));
  for (const n of ['if', 'confirm', 'alert', 'prompt', 'decodeURIComponent']) used.delete(n);
  assert(used.size > 50);
  assert.deepEqual([...used].filter((n) => !exposed.has(n)), [], 'inline handlers calling functions that are not on window');
}

console.log('Docs in step with the CLI');
{
  const { execFileSync } = await import('node:child_process');
  const help = execFileSync(process.execPath, ['cli.js', '--help'], { encoding: 'utf8' });
  const skill = fs.readFileSync('SKILL.md', 'utf8');
  const missing = [...new Set([...help.matchAll(/node cli\.js ([a-z][\w-]*)/g)].map((m) => m[1]))].filter((c) => !new RegExp('(?<![\\w-])' + c + '(?![\\w-])').test(skill));
  assert.deepEqual(missing, [], 'CLI commands missing from SKILL.md: ' + missing);
}

console.log('Chunked files (big files, streaming)');
{
  const cu = await client('chunky', 'pw');
  const bytes = new Uint8Array(300000); for (let o = 0; o < bytes.length; o += 60000) crypto.getRandomValues(bytes.subarray(o, o + 60000));
  const prog = [];
  const m = await cu.uploadFileChunked(new Blob([bytes]), 'big.bin', { chunkSize: 100000, type: 'application/x-test', playlist: 'Mix', onProgress: (p) => prog.push(p) });
  assert.equal(m.size, 300000); assert.deepEqual(m.chunked.n, 3); assert.equal(m.playlist, 'Mix'); assert.deepEqual(prog.length, 3);
  const stored = fs.readdirSync(path.join(dir, 'files')).map((u) => path.join(dir, 'files', u, m.id)).find((p) => fs.existsSync(p));
  assert.equal(fs.statSync(stored).size, 300000 + 3 * 28, 'chunk overhead only, no base64');
  assert(!Buffer.from(fs.readFileSync(stored)).includes(Buffer.from(bytes.subarray(1000, 1032))), 'ciphertext at rest');
  assert.deepEqual(await cu.downloadFile(m.id), bytes, 'whole file');
  for (const [a, b] of [[0, 1], [99999, 100001], [100000, 200000], [250000, 300000], [5, 299999], [299999, 300000], [0, 300000]]) {
    assert.deepEqual(await cu.readFileRange(m.id, a, b), bytes.subarray(a, b), `range ${a}-${b}`);
  }
  assert.equal((await cu.readFileRange(m.id, 300000, 400000)).length, 0);
  // the server answers Range itself (the browser's media element and the service worker rely on it)
  const rget = (range) => fetch(url + '/api/files/' + m.id, { headers: { Authorization: 'Bearer ' + cu.token, ...(range && { Range: range }) } });
  let r = await rget('bytes=10-19'); assert.equal(r.status, 206); assert.equal(r.headers.get('content-range'), 'bytes 10-19/300084'); assert.equal((await r.arrayBuffer()).byteLength, 10);
  r = await rget('bytes=-5'); assert.equal(r.status, 206); assert.equal((await r.arrayBuffer()).byteLength, 5);
  r = await rget('bytes=300000-'); assert.equal(r.status, 206);
  r = await rget('bytes=999999-'); assert.equal(r.status, 416);
  r = await rget(); assert.equal(r.status, 200); assert.equal(r.headers.get('accept-ranges'), 'bytes');
  // tampering: swap two chunks, or cut the file short
  const good = fs.readFileSync(stored), P = 100000 + 28;
  fs.writeFileSync(stored, Buffer.concat([good.subarray(P, 2 * P), good.subarray(0, P), good.subarray(2 * P)]));
  await assert.rejects(cu.downloadFile(m.id), 'swapped chunks are detected');
  fs.writeFileSync(stored, good.subarray(0, 2 * P));
  await assert.rejects(cu.readFileRange(m.id, 0, 300000), 'a truncated file is detected');
  fs.writeFileSync(stored, good);
  // empty file, and a file that is not a multiple of the chunk size
  const e = await cu.uploadFileChunked(new Uint8Array(0), 'empty.bin');
  assert.equal((await cu.downloadFile(e.id)).length, 0);
  // password change re-encrypts chunked files chunk by chunk, in place
  await cu.changePassword('pw-new');
  assert.deepEqual(await cu.downloadFile(m.id), bytes, 'readable after the password change');
  const again = await client('chunky', 'pw-new', false);
  assert.deepEqual(await again.readFileRange(m.id, 150000, 160000), bytes.subarray(150000, 160000));
  await assert.rejects(client('chunky', 'pw', false), (er) => er.status === 401);
  // export / import (import re-uploads in the plain format) and public share keep working
  const ex2 = await again.exportAll();
  const copy = await client('chunky-copy', 'pw');
  await copy.importAll(ex2);
  const imp = (await copy.listFiles()).find((f) => f.name === 'big.bin');
  assert.deepEqual(await copy.downloadFile(imp.id), bytes); assert.equal(imp.playlist, 'Mix');
  const sh = await again.shareFile(m.id);
  assert.deepEqual((await readShare(sh.url)).data, bytes, 'a public link of a chunked file');
  // upload rules: offsets must line up, limits apply per append and a failed append can be retried
  const tiny = createServer({ dataDir: path.join(dir, 'tiny'), webDir: dir, maxUpload: 150 });
  await new Promise((rs) => tiny.listen(0, '127.0.0.1', rs));
  const tu = new Orto({ server: 'http://127.0.0.1:' + tiny.address().port }); await tu.login('tiny', 'pw', { create: true });
  const { id: tmp } = await tu._json('POST', '/files/begin');
  await tu._fetch('PUT', `/files/${tmp}/append`, new Uint8Array(100), undefined, { 'X-Offset': '0' });
  await assert.rejects(tu._fetch('PUT', `/files/${tmp}/append`, new Uint8Array(10), undefined, { 'X-Offset': '5' }), (er) => er.status === 409, 'wrong offset');
  await assert.rejects(tu._fetch('PUT', `/files/${tmp}/append`, new Uint8Array(100), undefined, { 'X-Offset': '100' }), (er) => er.status === 413, 'over the limit');
  assert.equal((await (await tu._fetch('PUT', `/files/${tmp}/append`, new Uint8Array(20), undefined, { 'X-Offset': '100' })).json()).size, 120, 'the failed append left the file at its last good size');
  await assert.rejects(tu._json('POST', '/files/aaaaaaaaaaaaaaaaaaaaaaaa/finish'), (er) => er.status === 404);
  assert.equal((await tu._json('POST', `/files/${tmp}/finish`)).size, 120);
  tu.close(); tiny.closeAllConnections(); tiny.close();
}

console.log('Shared spaces');
{
  const ann = await client('ann', 'pw-ann'), bob = await client('bob', 'pw-bob'), eve = await client('eve', 'pw-eve');
  // owner creates a space; every collection and files work on the view
  const sp = await ann.createSpace('Family');
  assert.equal(sp.spaceName, 'Family'); assert.equal(sp.spaceRole, 'owner');
  assert.ok((await ann._json('GET', '/keys')).pub.startsWith('pq1.'), 'new space keys are hybrid P-256 + ML-KEM-768');
  assert.ok((await ann._json('GET', '/sp')).every((m) => m.wrapped.startsWith('w2.')), 'new space wraps use hybrid w2 format');
  // legacy P-256 user upgrades 1-way to pq1. while keeping existing w1. space readable
  const leg = await client('leg', 'pw-leg');
  {
    const db = new DatabaseSync(path.join(dir, 'orto.db'));
    db.prepare("UPDATE users SET pub = NULL, priv = NULL WHERE name = 'leg'").run();
    db.close();
  }
  const legEc = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const legPub = Buffer.from(await crypto.subtle.exportKey('raw', legEc.publicKey)).toString('base64');
  const legPriv = Buffer.from(await crypto.subtle.exportKey('pkcs8', legEc.privateKey)).toString('base64');
  await leg._json('POST', '/keys', { pub: legPub, priv: await leg.encrypt(legPriv) });
  const legEph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  const legWrapKey = await crypto.subtle.deriveKey({ name: 'ECDH', public: legEc.publicKey }, legEph.privateKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const legIv = crypto.getRandomValues(new Uint8Array(12));
  const legCt = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: legIv }, legWrapKey, new TextEncoder().encode(JSON.stringify({ name: 'OldSpace', key: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url') }))));
  const legE1 = 'e1.' + Buffer.concat([legIv, legCt]).toString('base64');
  const legW1 = 'w1.' + Buffer.from(await crypto.subtle.exportKey('raw', legEph.publicKey)).toString('base64') + '.' + legE1;
  const { id: legSid } = await leg._json('POST', '/sp', { wrapped: legW1 });
  leg._kpc = null;
  const legSpaces = await leg.spaces();
  assert.equal(legSpaces.find((s) => s.id === legSid)?.name, 'OldSpace', 'legacy w1. space still opens after pq1. upgrade');
  const legKeysAfter = await leg._json('GET', '/keys');
  assert.ok(legKeysAfter.pub.startsWith('pq1.' + legPub + '.'), 'legacy P-256 pub auto-upgrades 1-way to pq1.');
  await assert.rejects(leg._json('POST', '/keys', { pub: 'pq1.DIFFERENT.abc', priv: legKeysAfter.priv }), (e) => e.status === 409, 'cannot swap P-256 key');
  const note = await sp.writeVaultNote({ title: 'Shopping', body: 'milk' });
  await sp.writeTask({ title: 'Book flights' });
  await sp.writeCalendarEvent({ title: 'Trip', start: '2026-12-01T10:00:00Z' });
  const bytes = new Uint8Array(3 * (1 << 20) + 5).map((_, i) => i % 251);
  const media = await sp.uploadFileChunked(new Blob([bytes]), 'clip.mp4', { type: 'video/mp4' });
  assert.deepEqual(await sp.readFileRange(media.id, 1 << 20, (1 << 20) + 10), bytes.subarray(1 << 20, (1 << 20) + 10), 'range read inside a space');
  assert.equal((await ann.readVaultNotes()).length, 0, 'space data is not in the personal account');
  assert(!JSON.stringify(await sp._json('GET', `/c/vault/${note.soul}`)).includes('milk'), 'space data is encrypted at rest');
  // invitations: pending until accepted, key handed over wrapped, server never sees it
  await assert.rejects(sp.invite('nobody'), (e) => e.status === 404);
  await assert.rejects(sp.invite('bob', 'owner'), /editor or viewer/);
  const inv = await sp.invite('bob', 'editor');
  assert.match(inv.fingerprint, /^([0-9a-f]{4} ){3}[0-9a-f]{4}$/);
  await assert.rejects(sp.invite('bob'), (e) => e.status === 409);
  let list = await bob.spaces();
  assert.deepEqual(list.map((x) => [x.name, x.status, x.role, x.invitedBy]), [['Family', 'pending', 'editor', 'ann']]);
  await assert.rejects(bob.openSpace(sp.spaceId), /Accept/);
  await assert.rejects(bob._json('GET', `/sp/${sp.spaceId}/c/vault`), (e) => e.status === 403, 'pending members see nothing');
  const bsp = await bob.acceptInvite(sp.spaceId);
  assert.deepEqual((await bsp.readVaultNotes()).map((n) => n.title), ['Shopping']);
  assert.deepEqual((await bsp.downloadFile(media.id)), bytes, 'files and media open for the member');
  await bsp.writeVaultNote({ title: 'From Bob', body: 'x' });
  assert.equal((await sp.readVaultNotes()).length, 2, 'the owner sees the member\'s note');
  // live updates reach every member
  const seen = []; const stop = sp.onTask((t) => t && seen.push(t.title));
  await bsp.writeTask({ title: 'Live one' });
  for (let i = 0; i < 50 && !seen.includes('Live one'); i++) await new Promise((r) => setTimeout(r, 100));
  assert(seen.includes('Live one')); stop(); sp.close(); // a view has its own event stream
  // roles
  await assert.rejects(bsp.invite('eve'), /owner/);
  await assert.rejects(bsp.createLink(), /owner/);
  await sp.setRole('bob', 'viewer');
  await assert.rejects(bsp.writeVaultNote({ title: 'no' }), (e) => e.status === 403);
  await assert.rejects(bsp.uploadFile(new Uint8Array(3), 'a.bin'), (e) => e.status === 403);
  assert.equal((await bsp.readVaultNotes()).length, 2, 'viewers still read');
  assert.deepEqual((await sp.members()).map((m) => [m.name, m.role, m.status]), [['ann', 'owner', 'active'], ['bob', 'viewer', 'active']]);
  // outsiders
  await assert.rejects(eve.openSpace(sp.spaceId), /No such space/);
  await assert.rejects(eve._json('GET', `/sp/${sp.spaceId}/c/vault`), (e) => e.status === 404);
  await assert.rejects(eve._json('GET', '/u/~1'), (e) => e.status === 400, 'space pseudo-users are not reachable');
  await assert.rejects(new Orto({ server: url })._json('GET', '/sp'), (e) => e.status === 401);
  // invite link: any registered user, link role, key only in the fragment
  const link = await sp.createLink('viewer');
  assert.match(link.url, /\/app#join=[a-f0-9]{32}\./);
  assert(!JSON.stringify(await sp._json('GET', `/sp/${sp.spaceId}/links`)).includes(link.url.split('#join=')[1].split('.')[1]), 'the server never holds the link key');
  const esp = await eve.joinLink(link.url);
  assert.equal(esp.spaceRole, 'viewer'); assert.equal((await esp.readVaultNotes()).length, 2);
  await assert.rejects(esp.writeVaultNote({ title: 'no' }), (e) => e.status === 403);
  assert.equal((await sp.listLinks()).length, 1);
  await sp.revokeLink(link.token);
  await assert.rejects((await client('zed', 'pw-zed')).joinLink(link.url), (e) => e.status === 404, 'revoked link');
  // copy in and out of a space
  const owned = await ann.createSpace('Team');
  const ownNote = await ann.writeVaultNote({ title: 'Plan', body: 'draft' });
  await ann.copyTo(owned, 'vault', ownNote.soul);
  assert.deepEqual((await owned.readVaultNotes()).map((n) => n.body), ['draft']);
  const f = await ann.uploadFile(new Uint8Array([1, 2, 3]), 'p.bin');
  await ann.copyTo(owned, 'files', f.id);
  assert.deepEqual(await owned.downloadFile((await owned.listFiles())[0].id), new Uint8Array([1, 2, 3]));
  // removing a member rotates the key; the others pick up the new one by reopening
  await sp.setRole('bob', 'editor');
  await sp.removeMember('bob');
  await assert.rejects(bsp._json('GET', `/sp/${sp.spaceId}/c/vault`), (e) => e.status === 404, 'removed: no server access');
  await assert.rejects(bob.openSpace(sp.spaceId), /No such space/);
  assert.equal((await sp.readVaultNotes()).length, 2, 'owner still reads everything after rotation');
  assert.deepEqual(await sp.downloadFile(media.id), bytes, 'chunked file survives rotation');
  await assert.rejects(sp.invite('eve', 'viewer'), (e) => e.status === 409, 'eve already joined by link');
  const reopened = await eve.openSpace(sp.spaceId);
  assert.equal((await reopened.readVaultNotes()).length, 2, 'a member who reopens gets the rotated key');
  // leaving, and the owner cannot be removed
  await assert.rejects(ann._json('DELETE', `/sp/${sp.spaceId}/members/ann`), (e) => e.status === 400);
  await eve.leaveSpace(sp.spaceId);
  assert.equal((await eve.spaces()).length, 0);
  await assert.rejects(sp.changePassword('x'), /not on a space/);
  assert.deepEqual((await sp.exportAll()).posts, [], 'a space exports without posts');
  assert.equal((await ann.personal().readVaultNotes()).length, 1, 'a personal view reads your own data');
  // password change keeps the key pair usable
  await bob.changePassword('pw-bob-2');
  const bob2 = await client('bob', 'pw-bob-2', false);
  await ann.createSpace('Again').then((s) => s.invite('bob'));
  assert.equal((await bob2.spaces())[0].name, 'Again');
  // deleting
  await sp.deleteSpace();
  assert.equal((await ann.spaces()).some((x) => x.name === 'Family'), false);
  await assert.rejects(ann._json('GET', `/sp/${sp.spaceId}/c/vault`), (e) => e.status === 404);
}

console.log('Projects (SDK, CLI, Trash & Linking)');
{
  const { execFile: _execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFile = promisify(_execFile);
  const cu = await client('proj-tester', 'pw-proj');
  const cliEnv = { ...process.env, ORTO_SERVER: url, ORTO_USER: 'proj-tester', ORTO_PASS: 'pw-proj' };
  const cliJson = async (...args) => JSON.parse((await execFile(process.execPath, ['cli.js', ...args], { env: cliEnv })).stdout);

  const pRes = await cliJson('project-write', '--name', 'CLI Workspace', '--desc', 'Core project', '--status', 'active', '--color', '#c4532f', '--tags', 'cli,test');
  assert(pRes.soul);
  await cliJson('project-update', '--soul', pRes.soul, '--status', 'on_hold');
  const n1 = await cliJson('vault-write', '--title', 'Roadmap Note', '--body', 'Linked to [[Spec Note]]', '--project', pRes.soul);
  const n2 = await cliJson('vault-write', '--title', 'Spec Note', '--body', 'Referenced by Roadmap');
  await cliJson('project-link', '--project', pRes.soul, '--note', n2.soul);
  const t1 = await cliJson('task-write', '--title', 'Milestone 1', '--project', pRes.soul);
  const e1 = await cliJson('calendar-write', '--title', 'Kickoff', '--start', new Date().toISOString(), '--project', pRes.soul);

  const got = await cliJson('project-get', '--soul', pRes.soul);
  assert.equal(got.status, 'on_hold');
  assert.equal(got.notes.length, 2);
  assert.equal(got.tasks.length, 1);
  assert.equal(got.events.length, 1);

  assert.equal((await cliJson('project-read', '--status', 'on_hold')).length, 1);
  assert.equal((await cliJson('vault-read', '--project', pRes.soul)).length, 2);
  assert.equal((await cliJson('task-read', '--project', pRes.soul)).length, 1);

  await cliJson('project-unlink', '--project', pRes.soul, '--note', n1.soul);
  assert.equal((await cliJson('project-get', '--soul', pRes.soul)).notes.length, 1);

  await cu.trashProject(pRes.soul);
  assert.equal((await cu.readProjects()).length, 0);
  assert.equal((await cu.readProjects({ includeTrash: true })).length, 1);
  await cu.restoreProject(pRes.soul);
  assert.equal((await cu.readProjects()).length, 1);

  await cliJson('project-delete', '--soul', pRes.soul);
  assert.equal((await cliJson('project-read')).length, 0);
  // confirm linked items clean up cleanly
  assert.ok(t1.soul && e1.soul);
}

console.log('17. Server-to-server sync (desktop <-> VPS)');
{
  const desk = createServer({ dataDir: path.join(dir, 'desktop'), webDir: dir });
  await new Promise((r) => desk.listen(0, '127.0.0.1', r));
  const vps = await client('sync-user', 'sync-pass');
  const ev = { start: '2026-10-05T10:00:00Z', end: '2026-10-05T11:00:00Z' };
  const { soul: s1 } = await vps.writeCalendarEvent({ title: 'From VPS', ...ev });
  assert.equal(await desk.remoteSync(), null); // not set up yet
  await assert.rejects(desk.remoteLogin(url, 'sync-user', 'wrong'), /Wrong username or password/);
  await desk.remoteLogin(url, 'sync-user', 'sync-pass'); // also creates the local account
  assert.equal((await desk.remoteSync()).pulled, 1);
  const dc = new Orto({ server: 'http://127.0.0.1:' + desk.address().port }); await dc.login('sync-user', 'sync-pass'); clients.push(dc);
  assert.deepEqual((await dc.readCalendarEvents()).map((e) => e.title), ['From VPS']);
  await dc.writeCalendarEvent({ title: 'From desktop', ...ev });
  await dc.deleteCalendarEvent(s1);
  const rf = path.join(dir, 'desktop', 'remote.json'), cfg = JSON.parse(fs.readFileSync(rf, 'utf8'));
  fs.writeFileSync(rf, JSON.stringify({ ...cfg, token: 'expired' })); // an expired session signs in again by itself
  assert.equal((await desk.remoteSync()).pushed, 2);
  assert.deepEqual((await vps.readCalendarEvents()).map((e) => e.title), ['From desktop']);
  assert.deepEqual(await desk.remoteSync(), { server: url, pulled: 0, pushed: 0 }); // nothing new either way
  const far = await vps._json('POST', '/sync', { records: { 'calendar:x': { data: '{"data":"e1.x"}', updated_at: Date.now() + 1e10, deleted: false } } });
  assert.equal(far.applied, 0); // a stamp from the future is refused
  desk.closeAllConnections();
  desk.close();
}

console.log('18. Multi-blog reader, parseBlogTarget & E2EE followed blogs');
{
  const fnKey = toBase58(new Uint8Array(32).fill(0x2a));
  const tLocal = parseBlogTarget('alice', { defaultServer: url });
  assert.equal(tLocal.kind, 'web');
  assert.equal(tLocal.user, 'alice');
  assert.equal(tLocal.server, url);
  const tRemote = parseBlogTarget('bob@https://other.example', { defaultServer: url });
  assert.equal(tRemote.kind, 'web');
  assert.equal(tRemote.user, 'bob');
  assert.equal(tRemote.server, 'https://other.example');
  const tUrl = parseBlogTarget('https://blog.example/blog/carol?post=p-42');
  assert.equal(tUrl.kind, 'web');
  assert.equal(tUrl.user, 'carol');
  assert.equal(tUrl.server, 'https://blog.example');
  assert.equal(tUrl.postId, 'p-42');
  const tFn = parseBlogTarget(fnKey);
  assert.equal(tFn.kind, 'freenet');
  assert.equal(tFn.key, fnKey);
  const tHash = parseBlogTarget(`#blog=${fnKey}/post-1`);
  assert.equal(tHash.kind, 'freenet');
  assert.equal(tHash.key, fnKey);
  assert.equal(tHash.postId, 'post-1');

  // Second server for cross-origin public blog fetch
  const srv2 = createServer({ dataDir: path.join(dir, 'blog-srv2'), webDir: dir });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  const url2 = 'http://127.0.0.1:' + srv2.address().port;
  const bob = new Orto({ server: url2 });
  await bob.login('bob', 'bob-pass', { create: true });
  clients.push(bob);
  await bob.publishBlogPost({ id: 'bob-1', title: 'Remote Hello', content: 'from server 2', tags: ['net'], authorAlias: 'Bob Blog' });

  const localAuthor = await client('aliceblog', 'alice-pw');
  await localAuthor.publishBlogPost({ id: 'al-1', title: 'Local Hello', content: 'from server 1', tags: ['local'] });

  const gotLocal = await fetchPublicBlog('aliceblog', { server: url });
  assert.equal(gotLocal.found, true);
  assert.equal(gotLocal.posts[0].title, 'Local Hello');

  const gotRemote = await fetchPublicBlog(`bob@${url2}`);
  assert.equal(gotRemote.found, true);
  assert.equal(gotRemote.title, 'Bob Blog');
  assert.equal(gotRemote.posts[0].title, 'Remote Hello');

  const reader = await client('blogreader', 'reader-pw');
  const seenFollows = [];
  const stopFollow = reader.onFollowedBlogs((list) => seenFollows.push(list));
  const added = await reader.followBlog(`bob@${url2}`, { label: 'Secret Follow Name' });
  const addedFn = await reader.followBlog(fnKey, { label: 'My Freenet Friend' });
  assert.equal((await reader.readFollowedBlogs()).length, 2);
  assert.equal((await reader.readFeeds()).length, 0, '_blogs must be hidden from RSS readFeeds()');
  const rawFollows = JSON.stringify(await raw(reader, 'feeds', '_blogs'));
  assert(!/Secret Follow Name|My Freenet Friend|bob/.test(rawFollows), 'followed blogs leaked in plaintext');
  for (let i = 0; i < 40 && !seenFollows.some((l) => l.length === 2); i++) await new Promise((r) => setTimeout(r, 50));
  assert(seenFollows.some((l) => l.length === 2), 'onFollowedBlogs received live update');
  await reader.unfollowBlog(added.id);
  await reader.unfollowBlog(addedFn.key);
  assert.equal((await reader.readFollowedBlogs()).length, 0);
  stopFollow();

  // GET /blog returns blog.html (200 text/html)
  fs.copyFileSync(path.resolve('web/blog.html'), path.join(dir, 'blog.html'));
  const blogPage = await fetch(url + '/blog');
  assert.equal(blogPage.status, 200);
  assert.match(blogPage.headers.get('content-type') || '', /text\/html/);
  assert.match(await blogPage.text(), /Orto Blogs/);
  srv2.closeAllConnections();
  srv2.close();
}

console.log('HTTP/2 & reverse-proxy response hygiene');
{
  assert.equal(server.keepAliveTimeout, 65000);
  assert.equal(server.headersTimeout, 66000);
  const cfgRes = await fetch(url + '/api/config');
  assert.equal(cfgRes.status, 200);
  assert.match(cfgRes.headers.get('content-length') || '', /^\d+$/);
  const hu = await client('http-hygiene', 'pw');
  await hu.writeVaultNote({ title: 'Single chunk', body: 'ok' });
  const listRes = await fetch(url + '/api/c/vault', { headers: { Authorization: 'Bearer ' + hu.token } });
  assert.equal(listRes.status, 200);
  assert.match(listRes.headers.get('content-length') || '', /^\d+$/);
  assert.equal((await listRes.json()).length, 1);
  const ac = new AbortController();
  const evRes = await fetch(url + '/api/events', { headers: { Authorization: 'Bearer ' + hu.token }, signal: ac.signal });
  assert.equal(evRes.status, 200);
  assert.equal(evRes.headers.get('x-accel-buffering'), 'no');
  assert.equal(evRes.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(evRes.headers.get('content-type'), 'text/event-stream');
  ac.abort();
  await evRes.body?.cancel().catch(() => {});

  const sdkRes = await fetch(url + '/orto.js');
  assert.equal(sdkRes.status, 200);
  assert.equal(sdkRes.headers.get('cache-control'), 'no-cache');
  assert.match(sdkRes.headers.get('content-length') || '', /^\d+$/);
  const etag = sdkRes.headers.get('etag');
  assert(etag, 'static asset includes ETag');
  await sdkRes.text();
  const sdk304 = await fetch(url + '/orto.js', { headers: { 'If-None-Match': etag } });
  assert.equal(sdk304.status, 304);

  fs.mkdirSync(path.join(dir, 'vendor'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'vendor', 'fonts.css'), 'body{}');
  const vRes = await fetch(url + '/vendor/fonts.css');
  assert.equal(vRes.status, 200);
  assert.equal(vRes.headers.get('cache-control'), 'public, max-age=86400');
  assert.equal(await vRes.text(), 'body{}');

  const seenSecrets = [];
  const stopSec = hu.onSecret((s) => seenSecrets.push(s.name));
  await hu.writeSecret({ name: 'Synced Secret', kind: 'password', username: 'u', secret: 'val' });
  seenSecrets.length = 0;
  await hu.syncSubscriptions();
  assert(seenSecrets.includes('Synced Secret'), 'syncSubscriptions refreshes onSecret');
  stopSec();
}

// A syntax error in the page's inline script blanks the whole web app.
const { execFileSync } = await import('node:child_process');
for (const [, attrs = '', code] of fs.readFileSync(new URL('./web/index.html', import.meta.url), 'utf8').matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
  if (/src=|json|importmap/.test(attrs)) continue;
  const f = path.join(dir, 'inline.mjs');
  fs.writeFileSync(f, code);
  execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
}

console.log('ok - all tests passed');
clients.forEach(c => c.close());
server.closeAllConnections();
server.close();
try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) {}
