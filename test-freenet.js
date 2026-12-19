// Test suite for Orto in Freenet native mode (mode: 'freenet')
import assert from 'node:assert/strict';
import { Orto, fetchPublicBlog, fromBase58 } from './orto.js';

const clients = [];
const createClient = (opts = {}) => {
  const c = new Orto({ mode: 'freenet', ...opts });
  clients.push(c);
  return c;
};

try {
  console.log('0. Viso key=v1: sealed #esk= decrypts with WebCrypto (vector from viso docs)');
  {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('./web/index.html', import.meta.url), 'utf8');
    // The Freenet key must never be written into the URL (address bar, history, copy-paste)
    assert.ok(!/['"`]#sk=['"`]\s*\+/.test(src), 'web must not build a #sk=<key> hash');
    assert.ok(src.includes("if (k === 'orto_freenet_secret') continue;"), '#v= state must exclude the Freenet key');
    const block = src.split('// viso-esk:begin')[1].split('// viso-esk:end')[0];
    const store = new Map();
    const safeStore = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    const { visoNewEpk, visoOpenEsk } = new Function('safeStore', 'crypto', 'localStorage', block + '; return { visoNewEpk, visoOpenEsk };')(safeStore, globalThis.crypto, safeStore); // page storage that survives navigation
    const hexOf = (b) => Buffer.from(b).toString('hex');
    // Viso side, as the Rust seal_app_secret does it
    const ourEpk = await visoNewEpk();
    const eph = await crypto.subtle.generateKey('X25519', true, ['deriveBits']);
    const vEpk = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
    const ours = await crypto.subtle.importKey('raw', Buffer.from(ourEpk, 'hex'), 'X25519', false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: ours }, eph.privateKey, 256);
    const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const challenge = `wd1.${'ab'.repeat(32)}.${ourEpk}`;
    const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.concat([vEpk, Buffer.from(ourEpk, 'hex')]), info: new TextEncoder().encode('viso connect v1 app secret') }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const secret = Buffer.alloc(32, 0x42);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12), additionalData: new TextEncoder().encode(challenge) }, key, secret));
    const esk = `${hexOf(vEpk)}.${hexOf(ct)}`, saved = store.get('orto_viso_epriv');
    // a challenge that does not carry our epk, or another sign-in's challenge, must not open it
    await assert.rejects(() => visoOpenEsk(esk, `wd1.${'ab'.repeat(32)}.${'00'.repeat(32)}`), /different request/);
    store.set('orto_viso_epriv', saved);
    await assert.rejects(() => visoOpenEsk(esk, `wd1.${'cd'.repeat(32)}.${ourEpk}`)); // right nonce, wrong signed challenge: AAD mismatch
    store.set('orto_viso_epriv', saved);
    assert.equal(await visoOpenEsk(esk, challenge), secret.toString('hex'));
    assert.equal(store.has('orto_viso_epriv'), false, 'private key is single use');
    await assert.rejects(() => visoOpenEsk(esk, challenge), /no pending/);
    // the HKDF step matches the known-answer vector in viso's docs
    const kat = await crypto.subtle.importKey('raw', Buffer.alloc(32, 1), 'HKDF', false, ['deriveBits']);
    const katKey = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.concat([Buffer.alloc(32, 2), Buffer.alloc(32, 3)]), info: new TextEncoder().encode('viso connect v1 app secret') }, kat, 256);
    assert.equal(hexOf(katKey), '19d4be8a0f28c60650e355bd8db0549ca0db302e5330c0c7353725981de879d2');

    // Sandbox navigation resets safeStore (window.name/localStorage), so the one-time private key must survive via identity delegate fallback
    const dStore = new Map();
    const { visoNewEpk: epkWithDel, visoOpenEsk: openWithDel } = new Function(
      'safeStore', 'crypto', 'nodeKeepSoon', 'nodeKeep', 'nodeRead', 'NODE_VISO_EPRIV', 'localStorage',
      block + '; return { visoNewEpk, visoOpenEsk };'
    )(
      safeStore, globalThis.crypto,
      async (k, v) => { dStore.set(k, v); return true; },
      async (k, v) => { if (v) dStore.set(k, v); else dStore.delete(k); return true; },
      async (k) => dStore.get(k) ?? null,
      'orto-viso-epriv',
      { getItem() { throw new Error('sandboxed'); } }
    );
    const dEpk = await epkWithDel();
    const dOurs = await crypto.subtle.importKey('raw', Buffer.from(dEpk, 'hex'), 'X25519', false, []);
    const dShared = await crypto.subtle.deriveBits({ name: 'X25519', public: dOurs }, eph.privateKey, 256);
    const dIkm = await crypto.subtle.importKey('raw', dShared, 'HKDF', false, ['deriveKey']);
    const dChallenge = `wd1.${'ef'.repeat(32)}.${dEpk}`;
    const dKey = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.concat([vEpk, Buffer.from(dEpk, 'hex')]), info: new TextEncoder().encode('viso connect v1 app secret') }, dIkm, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const dCt = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12), additionalData: new TextEncoder().encode(dChallenge) }, dKey, secret));
    const dEsk = `${hexOf(vEpk)}.${hexOf(dCt)}`;
    store.clear(); // simulate full-page navigation wiping page storage / window.name
    assert.equal(await openWithDel(dEsk, dChallenge), secret.toString('hex'), 'opens via identity delegate when page storage was cleared');
    assert.equal(dStore.has('orto-viso-epriv'), false, 'delegate private key copy is burned after single use');
    await assert.rejects(() => openWithDel(dEsk, dChallenge), /no pending/);

    // sandboxed page and the node did not keep the key: refuse to start instead of failing after the round trip to Viso
    const { visoNewEpk: epkNoNode } = new Function('safeStore', 'crypto', 'nodeKeepSoon', 'localStorage', block + '; return { visoNewEpk };')(
      safeStore, globalThis.crypto, async () => false, { getItem() { throw new Error('sandboxed'); } });
    await assert.rejects(() => epkNoNode(), /did not save/);
    // a slow read is not taken as missing, so the node copy is not burned
    dStore.set('orto-viso-epriv', 'x'); store.clear();
    const { visoOpenEsk: openSlow } = new Function('safeStore', 'crypto', 'nodeKeep', 'nodeRead', 'NODE_VISO_EPRIV', block + '; return { visoOpenEsk };')(
      safeStore, globalThis.crypto, async (k, v) => { if (!v) dStore.delete(k); return true; }, async () => null, 'orto-viso-epriv');
    await assert.rejects(() => openSlow(dEsk, dChallenge), /no pending/);
    assert.equal(dStore.get('orto-viso-epriv'), 'x', 'node copy kept when the read came back empty');
  }

  console.log('1. Freenet mode: login and identity derivation');
  const orto1 = createClient();
  const pair1 = await orto1.login('fn_testidentity123', 'secret-key-64-hex-value-for-testing-freenet-identity-derivation');
  assert.equal(pair1.pub, 'fn_testidentity123');
  assert.equal(orto1.pub, 'fn_testidentity123');
  assert.ok(orto1.key, 'AES-GCM key derived');

  console.log('2. Freenet mode: writeVaultNote and readVaultNotes round trip');
  const orto2 = createClient();
  await orto2.login('fn_user_notes_test', 'secret-pass-for-notes-roundtrip');
  const os2 = orto2.personal();
  const note1 = await os2.writeVaultNote({ title: 'Nota Freenet 1', body: 'Contenuto segreto', cat: 'ideas', pinned: false });
  assert.ok(note1.soul.startsWith('vault-'));
  const note2 = await os2.writeVaultNote({ title: 'Nota Freenet 2 Pinned', body: 'Contenuto importante', cat: 'work', pinned: true });
  assert.ok(note2.soul.startsWith('vault-'));
  const notes = await os2.readVaultNotes();
  assert.equal(notes.length, 2);
  assert.equal(notes[0].title, 'Nota Freenet 2 Pinned');
  assert.equal(notes[1].title, 'Nota Freenet 1');
  const single = await os2.getVaultNote(note1.soul);
  assert.equal(single.title, 'Nota Freenet 1');
  assert.equal(single.body, 'Contenuto segreto');
  await os2.deleteVaultNote(note1.soul);
  assert.equal((await os2.readVaultNotes()).length, 1);

  console.log('3. Freenet mode: live onVaultNote event listener receives updates');
  const orto3 = createClient();
  await orto3.login('fn_user_events_test', 'secret-pass-for-events');
  const os3 = orto3.personal();
  const eventsReceived = [];
  const unsub3 = os3.onVaultNote((note, soul, isDeleted) => {
    eventsReceived.push({ note, soul, isDeleted });
  });
  const written = await os3.writeVaultNote({ title: 'Nota Live', body: 'Test live event', cat: 'test' });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(eventsReceived.length >= 1);
  const match = eventsReceived.find(e => e.soul === written.soul && !e.isDeleted);
  assert.ok(match, 'Live event for newly written note received');
  assert.equal(match.note.title, 'Nota Live');
  await os3.deleteVaultNote(written.soul);
  await new Promise(r => setTimeout(r, 20));
  const delMatch = eventsReceived.find(e => e.soul === written.soul && e.isDeleted);
  assert.ok(delMatch, 'Live event for deleted note received');
  unsub3();

  console.log('4. Freenet mode: persistence across simulated reload via window.name');
  globalThis.window = { name: '' };
  const s1 = createClient();
  await s1.login('fn_persistent_user', 'secret-key-for-persistence-test');
  const persNote = await s1.personal().writeVaultNote({ title: 'Nota Persistente', body: 'Deve sopravvivere al refresh', cat: 'archive' });
  assert.ok(globalThis.window.name.includes('Nota Persistente') === false, 'State in window.name is encrypted');
  assert.ok(globalThis.window.name.includes('__orto__'), 'window.name holds serialized orto store');
  const s2 = createClient();
  await s2.login('fn_persistent_user', 'secret-key-for-persistence-test');
  const reloaded = await s2.personal().readVaultNotes();
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].soul, persNote.soul);
  assert.equal(reloaded[0].title, 'Nota Persistente');
  assert.equal(reloaded[0].body, 'Deve sopravvivere al refresh');
  delete globalThis.window;

  console.log('5. Freenet mode: P2P spaces and capability invite links');
  const orto5 = createClient();
  await orto5.login('fn_spaces_user', 'secret-key-for-spaces');
  const space = await orto5.createSpace('Mio Spazio P2P');
  assert.ok(space.spaceId.startsWith('sp_'));
  assert.equal(space.spaceName, 'Mio Spazio P2P');
  const spNote = await space.writeVaultNote({ title: 'Nota Condivisa', body: 'Visibile solo nello spazio' });
  assert.equal(spNote.status, 'saved');
  const spaceNotes = await space.readVaultNotes();
  assert.equal(spaceNotes.length, 1);
  assert.equal(spaceNotes[0].title, 'Nota Condivisa');
  const link = await space.createLink('editor');
  assert.ok(link.url.includes('#join=cap.'));
  assert.equal(link.role, 'editor');
  const members = await space.members();
  assert.ok(members.length >= 1);

  console.log('6. Freenet mode: AI settings persistence via safeStore and window.name');
  const ai = await import('./web/classifier.js');
  globalThis.safeStore = {
    _map: new Map(),
    getItem(k) { return this._map.get(k) ?? null; },
    setItem(k, v) { this._map.set(k, String(v)); },
    removeItem(k) { this._map.delete(k); }
  };
  assert.equal(ai.aiEnabled(), false, 'initial AI is false');
  ai.setAiEnabled(true);
  assert.equal(ai.aiEnabled(), true, 'AI is now enabled in safeStore');
  assert.equal(globalThis.safeStore.getItem('orto_ai_tags'), '1');
  ai.setAiEnabled(false);
  assert.equal(ai.aiEnabled(), false, 'AI is disabled');
  assert.equal(globalThis.safeStore.getItem('orto_ai_tags'), null);
  delete globalThis.safeStore;

  console.log('7. Freenet mode: safeStore shared store does not clobber notes across setItem calls');
  const sharedMap = new Map();
  globalThis.safeStore = {
    getItem(k) { return sharedMap.get(k) ?? null; },
    setItem(k, v) { sharedMap.set(k, String(v)); },
    removeItem(k) { sharedMap.delete(k); },
    keys(prefix = '') { return Array.from(sharedMap.keys()).filter(k => k.startsWith(prefix)); }
  };
  const orto7 = createClient();
  await orto7.login('fn_user_safestore', 'secret-pass-safestore');
  const os7 = orto7.personal();
  const n7 = await os7.writeVaultNote({ title: 'Nota Shared Store', body: 'Non deve essere cancellata da safeStore.setItem' });
  // Simulate cache and settings writes (which previously wiped out window.name/memStore)
  globalThis.safeStore.setItem('orto_cache_vault:fn_user_safestore', 'some-cache-blob');
  globalThis.safeStore.setItem('orto_theme', 'dark');
  globalThis.safeStore.setItem('orto_freenet_secret', 'secret-pass-safestore');

  const orto7b = createClient();
  await orto7b.login('fn_user_safestore', 'secret-pass-safestore');
  const reloadedNotes = await orto7b.personal().readVaultNotes();
  assert.equal(reloadedNotes.length, 1);
  assert.equal(reloadedNotes[0].soul, n7.soul);
  assert.equal(reloadedNotes[0].title, 'Nota Shared Store');
  console.log('8. Freenet mode: file and photo upload, listing, range read, and download');
  const orto8 = createClient();
  await orto8.login('fn_user_files', 'secret-pass-files');
  const os8 = orto8.personal();
  const testBytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  const upMeta = await os8.uploadFileChunked(testBytes, 'vacanza.jpg', {
    type: 'image/jpeg',
    thumb: 'data:image/jpeg;base64,abc123thumb',
    album: 'Vacanze 2026'
  });
  assert.ok(upMeta.id, 'File received a valid ID');
  assert.equal(upMeta.name, 'vacanza.jpg');
  assert.equal(upMeta.album, 'Vacanze 2026');
  assert.equal(upMeta.thumb, 'data:image/jpeg;base64,abc123thumb');

  const filesList = await os8.listFiles();
  assert.equal(filesList.length, 1);
  assert.equal(filesList[0].id, upMeta.id);
  assert.equal(filesList[0].name, 'vacanza.jpg');

  const downloaded = await os8.downloadFile(upMeta.id);
  assert.deepEqual(downloaded, testBytes, 'Downloaded bytes match uploaded bytes');

  const rangeBytes = await os8.readFileRange(upMeta.id, 2, 6);
  assert.deepEqual(rangeBytes, testBytes.subarray(2, 6), 'Range read matches byte range');

  await os8.deleteFile(upMeta.id);
  const afterDel = await os8.listFiles();
  assert.equal(afterDel.length, 0, 'File successfully deleted');

  console.log('9. Freenet mode: blog post publish, streaming, read, and delete');
  const orto9 = createClient();
  await orto9.login('fn_user_blog', 'secret-pass-blog');
  const blogEvents = [];
  const unsubBlog = orto9.onPost('fn_user_blog', (post, id, isDeleted) => {
    blogEvents.push({ post, id, isDeleted });
  });

  const pubRes = await orto9.publishBlogPost({
    title: 'Benvenuti su Freenet',
    content: '# Freenet\nUn blog sovrano e peer-to-peer.',
    tags: ['freenet', 'blog', 'crypto']
  });
  assert.ok(pubRes.id.startsWith('post-'), 'Post generated valid id');
  assert.equal(pubRes.status, 'published');

  await new Promise(r => setTimeout(r, 20));
  assert.ok(blogEvents.length >= 1, 'Stream received blog post event');
  const evMatch = blogEvents.find(e => e.id === pubRes.id && !e.isDeleted);
  assert.ok(evMatch, 'Live post event found');
  assert.equal(evMatch.post.title, 'Benvenuti su Freenet');
  assert.equal(evMatch.post.content, '# Freenet\nUn blog sovrano e peer-to-peer.');
  assert.deepEqual(evMatch.post.tags, ['freenet', 'blog', 'crypto']);

  const postsList = await orto9.readBlogPosts('fn_user_blog');
  assert.equal(postsList.length, 1);
  assert.equal(postsList[0].id, pubRes.id);
  assert.equal(postsList[0].title, 'Benvenuti su Freenet');
  assert.equal(postsList[0].content, '# Freenet\nUn blog sovrano e peer-to-peer.');

  const singlePost = await orto9.getBlogPost(pubRes.id, 'fn_user_blog');
  assert.ok(singlePost);
  assert.equal(singlePost.title, 'Benvenuti su Freenet');

  await orto9.deleteBlogPost(pubRes.id);
  await new Promise(r => setTimeout(r, 20));
  const delEv = blogEvents.find(e => e.id === pubRes.id && e.isDeleted);
  assert.ok(delEv, 'Post deletion event streamed');

  const afterDeletePosts = await orto9.readBlogPosts('fn_user_blog');
  assert.equal(afterDeletePosts.length, 0, 'Blog post list is empty after deletion');
  unsubBlog();

  console.log('10. Freenet mode: note linking to calendar events and tasks');
  const orto10 = createClient();
  await orto10.login('fn_user_linking', 'secret-pass-linking');
  const os10 = orto10.personal();

  const noteA = await os10.writeVaultNote({ title: 'Nota di Progetto', body: 'Dettagli architettura' });
  assert.ok(noteA.soul.startsWith('vault-'));

  const evA = await os10.writeCalendarEvent({
    title: 'Review Architettura',
    start: Date.now(),
    links: [{ kind: 'note', soul: noteA.soul }]
  });
  assert.ok(evA.soul.startsWith('cal-'));

  const calEvs = await os10.readCalendarEvents();
  assert.equal(calEvs.length, 1);
  assert.equal(calEvs[0].soul, evA.soul);
  assert.ok(calEvs[0].links && calEvs[0].links.length === 1);
  assert.equal(calEvs[0].links[0].soul, noteA.soul);

  const linkedEvents = await os10.eventsFor({ kind: 'note', soul: noteA.soul });
  assert.equal(linkedEvents.length, 1);
  assert.equal(linkedEvents[0].soul, evA.soul);

  const notesFromEv = await os10.notesForEvent(evA.soul);
  assert.equal(notesFromEv.length, 1);
  assert.equal(notesFromEv[0].soul, noteA.soul);
  assert.equal(notesFromEv[0].title, 'Nota di Progetto');

  const taskA = await os10.writeTask({
    title: 'Completare Specifica',
    links: [{ kind: 'note', soul: noteA.soul }]
  });
  assert.ok(taskA.soul.startsWith('task-'));

  const linkedTasks = await os10.tasksFor({ kind: 'note', soul: noteA.soul });
  assert.equal(linkedTasks.length, 1);
  assert.equal(linkedTasks[0].soul, taskA.soul);

  console.log('11. Freenet mode: self-contained public share links');
  const sh = await os10.shareNote(noteA.soul);
  assert.ok(sh.url.includes('#fshare='));
  const { readShare } = await import('./orto.js');
  const opened = await readShare(sh.url);
  assert.equal(opened.kind, 'note');
  assert.equal(opened.title, 'Nota di Progetto');
  assert.equal((await os10.listShares()).length, 1);
  await os10.unshare(sh.id);
  console.log('12. Freenet mode: chunk-based persistence via FreenetChunks');
  const chunkStore = new Map();
  globalThis.FreenetChunks = {
    putChunk: async (bytes) => {
      const addr = 'ch_' + chunkStore.size + '_' + Math.random().toString(36).slice(2, 8);
      chunkStore.set(addr, new Uint8Array(bytes));
      return addr;
    },
    getChunk: async (addr) => {
      const b = chunkStore.get(addr);
      if (!b) throw new Error('Chunk not found: ' + addr);
      return b;
    }
  };

  const testAudio = new Uint8Array(500);
  for (let i = 0; i < testAudio.length; i++) testAudio[i] = (i * 7) % 256;
  const audioMeta = await os10.uploadFileChunked(testAudio, 'Faso.mp3', { chunkSize: 150, type: 'audio/mpeg' });
  assert.ok(audioMeta.chunked);
  assert.ok(audioMeta.chunked.freenetChunks && audioMeta.chunked.freenetChunks.length === 4, 'Split into 4 data chunks');
  assert.ok(audioMeta.chunked.parityChunks && audioMeta.chunked.parityChunks.length === 2, 'Generated 2 parity shards');
  assert.equal(audioMeta.chunked.fec?.k, 4);
  assert.equal(audioMeta.chunked.fec?.m, 2);
  assert.equal(chunkStore.size, 6, 'All 6 shards (4 data + 2 parity) published to FreenetChunks');

  // Verify range read
  const rangePart = await os10.readFileRange(audioMeta.id, 50, 200, audioMeta);
  assert.deepEqual(rangePart, testAudio.subarray(50, 200));

  // Simulate full browser refresh: new client instance with EMPTY memory
  const ortoReloaded = createClient();
  await ortoReloaded.login('fn_user_linking', 'secret-pass-linking');
  const osReloaded = ortoReloaded.personal();
  assert.ok(!ortoReloaded._memFiles || ortoReloaded._memFiles.size === 0);

  // Download whole file from FreenetChunks
  const downloadedAudio = await osReloaded.downloadFile(audioMeta.id);
  assert.deepEqual(downloadedAudio, testAudio, 'Audio downloaded byte-for-byte across simulated reload');

  // Test Reed-Solomon FEC resilience and auto-healing: delete chunk 1
  const missingAddr = audioMeta.chunked.freenetChunks[1];
  chunkStore.delete(missingAddr);
  assert.equal(chunkStore.has(missingAddr), false, 'Chunk 1 was deleted to simulate node churn');

  // Download whole file again: Reed-Solomon auto-healing must reconstruct and persist the missing chunk
  const healedAudio = await osReloaded.downloadFile(audioMeta.id);
  assert.deepEqual(healedAudio, testAudio, 'Reed-Solomon FEC successfully reconstructed missing chunk on the fly');
  const healedMeta = (await osReloaded.listFiles()).find((f) => f.id === audioMeta.id);
  assert.notEqual(healedMeta.chunked.freenetChunks[1], missingAddr, 'FEC auto-healing updated file metadata record');
  assert.ok(chunkStore.has(healedMeta.chunked.freenetChunks[1]), 'FEC auto-healing persisted healed chunk in chunkStore');

  // Range read covering the healed chunk works seamlessly using refreshed metadata
  const healedRange = await osReloaded.readFileRange(audioMeta.id, 140, 290, healedMeta);
  assert.deepEqual(healedRange, testAudio.subarray(140, 290), 'Range read across healed chunk reconstructed perfectly');

  // Exceeding parity capacity: delete 3 shards (> M=2 parity)
  chunkStore.delete(healedMeta.chunked.freenetChunks[0]);
  chunkStore.delete(healedMeta.chunked.freenetChunks[1]);
  chunkStore.delete(healedMeta.chunked.freenetChunks[2]);
  await assert.rejects(async () => {
    await osReloaded.downloadFile(audioMeta.id);
  }, /Orto FEC: unable to reconstruct missing chunk/);

  delete globalThis.FreenetChunks;

  console.log('13. Freenet mode: personal records replicate through the vault contract');
  // A stand-in for the network: verifies each record signature like contracts/vault and merges last-write-wins.
  const vaults = new Map(), listeners = new Map();
  const hexToU8 = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
  globalThis.FreenetVault = {
    async getVault(params) { return vaults.has(params) ? structuredClone(vaults.get(params)) : null; },
    async pushVault(params, delta, exists) {
      assert.equal(exists, vaults.has(params), 'put the first time, update after');
      const state = vaults.get(params) || { records: {}, updated_at: 0 };
      for (const [k, r] of Object.entries(delta.records)) {
        const signer = r.cert ? r.cert.challenge.split('.')[1] : params.slice(0, 64); // delegated: the app key named in the cert (the contract also checks Viso's signature on it)
        const pub = await crypto.subtle.importKey('raw', hexToU8(signer), { name: 'Ed25519' }, false, ['verify']);
        const msg = `orto1|${params}|${k}|${r.updated_at}|${r.deleted}|${r.data}`;
        assert.ok(await crypto.subtle.verify('Ed25519', pub, hexToU8(r.sig), new TextEncoder().encode(msg)), 'record signed by the vault owner');
        const cur = state.records[k];
        if (!cur || [r.updated_at, r.sig] > [cur.updated_at, cur.sig]) state.records[k] = r;
      }
      vaults.set(params, state);
      for (const fn of listeners.get(params) || []) fn();
    },
    async onVaultUpdate(params, fn) { listeners.set(params, [...(listeners.get(params) || []), fn]); return () => {}; },
  };
  const isolateStorage = (c) => {
    const m = new Map();
    c._safeStorageGet = (k) => m.get(k) ?? null;
    c._safeStorageSet = (k, v) => { m.set(k, String(v)); };
    c._safeStorageRemove = (k) => { m.delete(k); };
    c._safeStorageKeys = (p = '') => [...m.keys()].filter((k) => k.startsWith(p));
    return c;
  };
  const settle = () => new Promise((r) => setTimeout(r, 400)); // the vault push is debounced
  const devA = createClient(), devB = isolateStorage(createClient());
  await devA.login('fn_vault_user', 'vault-pass');
  const noteFromA = await devA.personal().writeVaultNote({ title: 'From A', body: 'replicated' });
  await settle();
  assert.equal(vaults.size, 1, 'one vault for this identity');
  await devB.login('fn_vault_user', 'vault-pass'); // another device: same password, same vault
  await settle();
  const vaultOf = (c) => c._vaults.get(c._vaultPrefix()).params;
  assert.equal(vaultOf(devA), vaultOf(devB));
  assert.equal((await devB.personal().getVaultNote(noteFromA.soul)).body, 'replicated');
  const liveA = [];
  devA.personal().onVaultNote((n, soul, del) => liveA.push({ soul, del, title: n?.title }), true);
  await devB.personal().writeVaultNote({ soul: noteFromA.soul, title: 'Updated from B', body: 'updated' });
  await settle();
  assert.ok(liveA.some((e) => e.soul === noteFromA.soul && !e.del && e.title === 'Updated from B'), 'live personal() listener received vault update');
  await devB.personal().deleteVaultNote(noteFromA.soul);
  await settle();
  assert.equal((await devA.personal().readVaultNotes()).length, 0, 'deletion reached device A');
  assert.ok(liveA.some((e) => e.soul === noteFromA.soul && e.del), 'live personal() listener received vault deletion');
  // blog posts are public and live in their own public blog contract (no login needed to read)
  const post = await devA.publishBlogPost({ title: 'Hello Freenet', content: 'my first post' });
  await settle();
  assert.equal(fromBase58(devA.blogKey).length, 32, 'devA.blogKey is a valid Base58 32-byte key');
  const anonBlog = await fetchPublicBlog(devA.blogKey);
  assert.equal(anonBlog.found, true, 'public blog contract readable without login');
  assert.equal(anonBlog.posts[0]?.title, 'Hello Freenet', 'anonymous reader gets published post');
  const pubBlogEntry = [...vaults.entries()].find(([, st]) => Object.keys(st.records).some((k) => k === `posts:${post.id}`));
  assert.ok(pubBlogEntry, 'public blog contract stores post record');
  assert.ok(Object.keys(pubBlogEntry[1].records).every((k) => k.startsWith('posts:')), 'public blog contract contains zero private records');
  assert.ok(!Object.keys(vaults.get(vaultOf(devA))?.records || {}).some((k) => k.startsWith('posts:')), 'private vault does not leak new posts');
  const keep = new Map(sharedMap);
  sharedMap.clear(); // a fresh visit: the gateway kept nothing
  const devC = createClient(); await devC.login('fn_vault_user', 'vault-pass'); await settle();
  assert.equal((await devC.getBlogPost(post.id))?.content, 'my first post', 'the post came back from the public blog contract');
  for (const [k, v] of keep) if (!sharedMap.has(k)) sharedMap.set(k, v);
  const other = createClient();
  await other.login('fn_vault_other', 'other-pass');
  await settle();
  assert.notEqual(vaultOf(other), vaultOf(devA), 'another user has another vault');

  // a shared space replicates between members who hold its key
  const spaceA = await devA.createSpace('Shared on Freenet');
  const shared = await spaceA.writeVaultNote({ title: 'For the team', body: 'hello' });
  const { url } = await spaceA.createLink('editor');
  await settle();
  const spaceOther = await other.joinLink(url);
  await settle();
  assert.equal(vaultOf(spaceOther), vaultOf(spaceA), 'members derive the same space vault');
  assert.notEqual(vaultOf(spaceA), vaultOf(devA), 'the space is not the personal vault');
  assert.equal((await spaceOther.getVaultNote(shared.soul)).body, 'hello');
  await spaceOther.writeVaultNote({ title: 'Reply', body: 'from the other member' });
  await settle();
  assert.ok((await spaceA.readVaultNotes()).some((n) => n.title === 'Reply'), 'a member write reached the owner');
  assert.equal((await devA.personal().readVaultNotes()).length, 0, 'space notes stay out of personal data');
  // a Viso sign-in: the vault belongs to the persona (params = persona || salt || app path), every record carries the cert
  const persona = 'ab'.repeat(32), appPath = '/v1/contract/web/X/';
  const appSeed = '11'.repeat(32);
  const appKey = await crypto.subtle.importKey('pkcs8', new Uint8Array([...hexToU8('302e020100300506032b657004220420'), ...hexToU8(appSeed)]), { name: 'Ed25519' }, true, ['sign']);
  const appPub = Buffer.from((await crypto.subtle.exportKey('jwk', appKey)).x, 'base64url').toString('hex');
  const cert = { base: 'http://h' + appPath, challenge: `wd1.${appPub}.bb`, ts: 1, sig: 'cd'.repeat(64) };
  const viso = createClient();
  await viso.login('fn_viso', appSeed, { delegation: { persona, appPath, cert } });
  assert.ok(vaultOf(viso).startsWith(persona) && vaultOf(viso).endsWith(Buffer.from(appPath).toString('hex')), 'vault params name persona and app path');
  await viso.personal().writeVaultNote({ title: 'As persona', body: 'x' });
  await settle();
  const sent = Object.values(vaults.get(vaultOf(viso))?.records ?? {});
  assert.ok(sent.length && sent.every((r) => r.cert?.challenge === cert.challenge), 'records are stored with the delegation cert, signed by the app key');
  // Viso persona public blog: published with delegation cert and readable by persona key with zero login
  await viso.publishBlogPost({ title: 'Viso Public', content: 'from persona' });
  await settle();
  const visoPublic = await fetchPublicBlog(viso.blogKey, { appPath });
  assert.equal(visoPublic.found, true, 'Viso public blog found');
  assert.equal(visoPublic.posts[0]?.title, 'Viso Public', 'Viso public blog readable without login');
  // Followed blogs persist E2EE across simulated Freenet reload
  await devA.followBlog(viso.blogKey, { label: 'Viso Author' });
  await settle();
  assert.equal((await devB.readFollowedBlogs()).length, 1, 'followed blogs replicated E2EE to second device');
  assert.equal((await devB.readFollowedBlogs())[0].label, 'Viso Author');
  assert.equal((await devB.readFeeds()).length, 0, 'followed blogs excluded from RSS readFeeds()');
  await devA.unfollowBlog(viso.blogKey);
  await settle();
  assert.equal((await devB.readFollowedBlogs()).length, 0, 'unfollow replicated to second device');

  // the list of your spaces (with their keys) comes back on a fresh visit, encrypted, for a password and a Viso sign-in alike
  const spaceSecret = (await devA.createSpace('Kept on Freenet')).spaceId;
  const visoSpace = (await viso.createSpace('Viso space')).spaceId;
  await settle();
  assert.ok(![...sharedMap.values()].some((v) => v.includes('rawKey')), 'no space key in plain text in browser storage');
  const keepAll = new Map(sharedMap);
  sharedMap.clear();
  const devD = createClient(); await devD.login('fn_vault_user', 'vault-pass');
  const visoAgain = createClient(); await visoAgain.login('fn_viso', appSeed, { delegation: { persona, appPath, cert } });
  await settle();
  assert.ok((await devD.spaces()).some((x) => x.id === spaceSecret), 'the space list came back from the vault');
  assert.ok((await visoAgain.spaces()).some((x) => x.id === visoSpace), 'the space list came back for the Viso persona');
  assert.ok(!(await devD.spaces()).some((x) => x.id === visoSpace), 'one account does not see another account spaces');
  assert.equal((await devD.openSpace(spaceSecret)).spaceName, 'Kept on Freenet', 'its key opens it again');
  for (const [k, v] of keepAll) if (!sharedMap.has(k)) sharedMap.set(k, v);
  delete globalThis.FreenetVault;

  console.log('14. Freenet mode: #fblog link generation and decoding');
  const blogPostData = { id: 'p-test', title: 'Test Title', content: 'Test Content', author: 'scobru', createdAt: 12345 };
  const encodeB64u = (str) => {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const decodeB64u = (str) => {
    const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  };
  const payload = encodeB64u(JSON.stringify(blogPostData));
  const decoded = JSON.parse(decodeB64u(payload));
  assert.equal(decoded.title, 'Test Title');
  assert.equal(decoded.content, 'Test Content');
  const hashRegex = /(?:^|[#&])\/?fblog=([^&]+)/;
  assert.equal(('#fblog=' + payload).match(hashRegex)[1], payload);
  assert.equal(('#/fblog=' + payload).match(hashRegex)[1], payload);
  assert.equal(('#sk=123&fblog=' + payload).match(hashRegex)[1], payload);

  console.log('15. Freenet mode: trash and restore across notes, events, tasks, bookmarks, contacts, secrets');
  const orto15 = createClient();
  await orto15.login('fn_user_trash_test', 'secret-pass-for-trash');
  const os15 = orto15.personal();

  // 1. Vault note
  const liveNoteEvents = [];
  const unsubNote = os15.onVaultNote((n, soul, isDeleted) => liveNoteEvents.push({ n, soul, isDeleted }));
  const n1 = await os15.writeVaultNote({ title: 'To Trash Note', body: 'secret data' });
  assert.equal((await os15.readVaultNotes()).length, 1);
  await os15.trashVaultNote(n1.soul);
  assert.equal((await os15.readVaultNotes()).length, 0);
  assert.equal(await os15.getVaultNote(n1.soul), null);
  const trashedNote = await os15.getVaultNote(n1.soul, { includeTrash: true });
  assert.ok(trashedNote && trashedNote.trash === true);
  assert.equal((await os15.readVaultNotes({ includeTrash: true })).length, 1);
  await new Promise(r => setTimeout(r, 20));
  const trashEv = liveNoteEvents.find(e => e.soul === n1.soul && e.n && e.n.trash === true);
  assert.ok(trashEv && !trashEv.isDeleted, 'Live onVaultNote received trashed note without isDeleted flag');
  await os15.restoreVaultNote(n1.soul);
  assert.equal((await os15.readVaultNotes()).length, 1);
  assert.equal((await os15.getVaultNote(n1.soul)).trash, false);
  unsubNote();

  // 2. Calendar Event
  const ev1 = await os15.writeCalendarEvent({ title: 'Trash Event', start: Date.now() });
  assert.equal((await os15.readCalendarEvents()).length, 1);
  await os15.trashCalendarEvent(ev1.soul);
  assert.equal((await os15.readCalendarEvents()).length, 0);
  assert.equal(await os15.getCalendarEvent(ev1.soul), null);
  assert.equal((await os15.readCalendarEvents({ includeTrash: true })).length, 1);
  await os15.restoreCalendarEvent(ev1.soul);
  assert.equal((await os15.readCalendarEvents()).length, 1);

  // 3. Task
  const tk1 = await os15.writeTask({ title: 'Trash Task' });
  assert.equal((await os15.readTasks()).length, 1);
  await os15.trashTask(tk1.soul);
  assert.equal((await os15.readTasks()).length, 0);
  assert.equal(await os15.getTask(tk1.soul), null);
  assert.equal((await os15.readTasks({ includeTrash: true })).length, 1);
  await os15.restoreTask(tk1.soul);
  assert.equal((await os15.readTasks()).length, 1);

  // 3b. Habit (Freenet vault sync)
  const hb1 = await os15.writeHabit({ name: 'Meditate', days: ['2026-12-18'] });
  assert.equal((await os15.readHabits()).length, 1);
  await os15.trashHabit(hb1.soul);
  assert.equal((await os15.readHabits()).length, 0);
  assert.equal(await os15.getHabit(hb1.soul), null);
  assert.equal((await os15.readHabits({ includeTrash: true })).length, 1);
  await os15.restoreHabit(hb1.soul);
  assert.equal((await os15.readHabits()).length, 1);
  assert.deepEqual((await os15.getHabit(hb1.soul)).days, ['2026-12-18']);

  // 4. Bookmark
  const bm1 = await os15.writeBookmark({ title: 'Trash BM', url: 'https://trash.example' });
  assert.equal((await os15.readBookmarks()).length, 1);
  await os15.trashBookmark(bm1.soul);
  assert.equal((await os15.readBookmarks()).length, 0);
  assert.equal(await os15.getBookmark(bm1.soul), null);
  assert.equal((await os15.readBookmarks({ includeTrash: true })).length, 1);
  await os15.restoreBookmark(bm1.soul);
  assert.equal((await os15.readBookmarks()).length, 1);

  // 5. Contact
  const ct1 = await os15.writeContact({ name: 'Trash Contact', emails: ['trash@example.com'] });
  assert.equal((await os15.readContacts()).length, 1);
  await os15.trashContact(ct1.soul);
  assert.equal((await os15.readContacts()).length, 0);
  assert.equal(await os15.getContact(ct1.soul), null);
  assert.equal((await os15.readContacts({ includeTrash: true })).length, 1);
  await os15.restoreContact(ct1.soul);
  assert.equal((await os15.readContacts()).length, 1);

  // 6. Secret
  const sc1 = await os15.writeSecret({ name: 'Trash Secret', secret: '12345' });
  assert.equal((await os15.readSecrets()).length, 1);
  await os15.trashSecret(sc1.soul);
  assert.equal((await os15.readSecrets()).length, 0);
  assert.equal(await os15.getSecret(sc1.soul), null);
  assert.equal((await os15.readSecrets({ includeTrash: true })).length, 1);
  await os15.restoreSecret(sc1.soul);
  assert.equal((await os15.readSecrets()).length, 1);

  // 7. Project
  const pr1 = await os15.writeProject({ name: 'Trash Project', desc: 'Project details' });
  assert.equal((await os15.readProjects()).length, 1);
  await os15.trashProject(pr1.soul);
  assert.equal((await os15.readProjects()).length, 0);
  assert.equal(await os15.getProject(pr1.soul), null);
  assert.equal((await os15.readProjects({ includeTrash: true })).length, 1);
  await os15.restoreProject(pr1.soul);
  assert.equal((await os15.readProjects()).length, 1);

  console.log('16. Freenet mode: projects CRUD, projectId filtering & linking');
  const prA = await os15.writeProject({ name: 'Alpha Workspace', status: 'active', color: '#c4532f', tags: ['work', 'mvp'] });
  await os15.updateProject(prA.soul, { status: 'on_hold', desc: 'Updated scope' });
  const gotPrA = await os15.getProject(prA.soul);
  assert.equal(gotPrA.name, 'Alpha Workspace');
  assert.equal(gotPrA.status, 'on_hold');
  assert.equal(gotPrA.desc, 'Updated scope');

  const prNote = await os15.writeVaultNote({ title: 'Alpha Spec', body: 'See [[Alpha Plan]]', projectId: prA.soul });
  const prNoteLinked = await os15.writeVaultNote({ title: 'Alpha Plan', body: 'Back to [[Alpha Spec]]' });
  await os15.linkToProject(prA.soul, { kind: 'note', soul: prNoteLinked.soul });
  const prTask = await os15.writeTask({ title: 'Draft Alpha', projectId: prA.soul });
  const prEv = await os15.writeCalendarEvent({ title: 'Alpha Sync', start: Date.now() + 3600000, projectId: prA.soul });

  assert.equal((await os15.readVaultNotes({ projectId: prA.soul })).length, 2);
  assert.equal((await os15.readTasks({ projectId: prA.soul })).length, 1);
  assert.equal((await os15.readCalendarEvents({ projectId: prA.soul })).length, 1);
  assert.equal((await os15.notesForProject(prA.soul)).length, 2);
  assert.equal((await os15.tasksForProject(prA.soul)).length, 1);
  assert.equal((await os15.eventsForProject(prA.soul)).length, 1);
  assert.equal((await os15.projectsFor({ kind: 'note', soul: prNote.soul }))[0].soul, prA.soul);
  assert.equal((await os15.projectsFor({ kind: 'task', soul: prTask.soul }))[0].soul, prA.soul);
  assert.equal((await os15.projectsFor({ kind: 'event', soul: prEv.soul }))[0].soul, prA.soul);

  await os15.unlinkFromProject(prA.soul, { kind: 'note', soul: prNote.soul });
  await os15.unlinkFromProject(prA.soul, { kind: 'note', soul: prNoteLinked.soul });
  assert.equal((await os15.notesForProject(prA.soul)).length, 0);

  console.log('ok - all freenet tests passed');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  clients.forEach(c => c.close());
  process.exit(process.exitCode ?? 0);
}
