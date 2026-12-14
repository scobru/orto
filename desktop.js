// Desktop launcher: starts a local Orto server (data in the OS user folder) and opens the browser.
// Used by the executables from .github/workflows/desktop.yml (sea.cjs); also: node desktop.js
// Server commands work here too, on the same data: Orto freenet-identity --new | freenet-sync | backup <folder>
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const home = os.homedir(), p = process.platform;
const dataDir = process.env.ORTO_DATA ||= (p === 'win32' ? path.join(process.env.APPDATA || home, 'Orto')
  : p === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Orto')
  : path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'orto'));

if (/^(freenet-|remote-|backup$)/.test(process.argv[2] || '')) { // hand the command to server.js's own CLI (it checks argv[1])
  process.argv[1] = fileURLToPath(new URL('./server.js', import.meta.url));
  await import('./server.js');
} else {
  const { createServer } = await import('./server.js');
  const { loadIdentity } = await import('./freenet-sync.js');
  const port = Number(process.env.PORT || 8787), url = `http://127.0.0.1:${port}`;
  const open = () => spawn(p === 'win32' ? 'cmd' : p === 'darwin' ? 'open' : 'xdg-open',
    p === 'win32' ? ['/c', 'start', '', url] : [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();

  // Two optional syncs, each on once set up:
  // - with another Orto server, e.g. your VPS (Orto remote-login https://your-server --user <name>), over HTTPS;
  // - with Freenet (Orto freenet-identity --new): needs fdev and a running Freenet node. The account is the only one in
  //   this data folder, or ORTO_FREENET_USER when there are several.
  // shortcut: fdev runs synchronously, so the local UI waits while a Freenet sync runs; move to a worker if that bites.
  const lastErr = {};
  const run = async (what, fn) => {
    try { const r = await fn(); if (r?.pulled || r?.pushed) console.log(what + ' sync:', JSON.stringify(r)); lastErr[what] = ''; }
    catch (e) { if (e.message !== lastErr[what]) console.warn(what + ' sync skipped:', (lastErr[what] = e.message)); }
  };
  const syncAll = async () => {
    await run('Server', () => server.remoteSync());
    if (loadIdentity(dataDir)) await run('Freenet', () => server.freenetSync(process.env.ORTO_FREENET_USER));
  };

  const server = createServer({ dataDir });
  server.on('error', (e) => { // port taken: most likely Orto is already running, just open it
    if (e.code !== 'EADDRINUSE') throw e;
    console.log(`Port ${port} in use, opening ${url}`); open(); setTimeout(() => process.exit(0), 500);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`Orto on ${url}\nData: ${dataDir}\nClose this window to stop it.`);
    open();
    syncAll(); setInterval(syncAll, Number(process.env.ORTO_SYNC_MIN || process.env.ORTO_FREENET_SYNC_MIN || 5) * 60000).unref();
  });
}
