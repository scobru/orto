#!/usr/bin/env node

/**
 * Orto CLI Runner for Agents and Scripts
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Orto, { DEFAULT_SERVER, normalizeServer, bookmarkSoul, generatePassword, readShare } from './orto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SHORT_ALIASES = {
  n: 'limit',
  p: 'page',
  q: 'query',
  c: 'count',
  t: 'table',
  u: 'user',
  h: 'help',
  f: 'file',
  s: 'soul'
};

function parseArgs(args) {
  const flags = {};
  const isVal = (v) => v !== undefined && (!v.startsWith('-') || /^-\d/.test(v));
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (isVal(next)) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      const raw = arg.slice(1);
      const key = SHORT_ALIASES[raw] || raw;
      const next = args[i + 1];
      if (isVal(next)) {
        flags[key] = next;
        flags[raw] = next;
        i++;
      } else {
        flags[key] = true;
        flags[raw] = true;
      }
    }
  }
  return flags;
}

function loadEnvFile(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq !== -1) {
          const key = trimmed.slice(0, eq).trim();
          let val = trimmed.slice(eq + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (process.env[key] === undefined) {
            process.env[key] = val;
          }
        }
      }
    }
  } catch (_) { }
}

const [, , cmd, ...rest] = process.argv;
const flags = parseArgs(rest);

// Load .env files in priority order:
// 1. Explicit --env flag
if (flags.env) {
  loadEnvFile(path.resolve(flags.env));
}
// 2. Skill folder (.env, .env.local)
loadEnvFile(path.join(__dirname, '.env'));
loadEnvFile(path.join(__dirname, '.env.local'));
// 3. Current working directory (.env, .env.local) if different
if (process.cwd() !== __dirname) {
  loadEnvFile(path.join(process.cwd(), '.env'));
  loadEnvFile(path.join(process.cwd(), '.env.local'));
}

// ORTO_* settings; the old ZENOS_* names still work
const ev = (name) => process.env['ORTO_' + name] || process.env['ZENOS_' + name];

const str = (v) => (typeof v === 'string' ? v : '');

let resolvedFnCreds = null;

function requireCredentials() {
  if (resolvedFnCreds) return resolvedFnCreds;
  const user = str(flags.user) || ev('USER') || ev('USERNAME');
  const pass = str(flags.pass) || ev('PASS') || ev('PASSWORD');
  if (!user || !pass) {
    throw new Error('User and password required: provide --user and --pass flags, or set ORTO_USER and ORTO_PASS in .env file.');
  }
  return { user, pass };
}

// two-factor code (or recovery code) for accounts that have it on
const otp = str(flags.otp) || ev('OTP') || null;

// a bare `--folder` (or --folder '') arrives as `true`: it means "no folder"
const grp = (v) => (v === true ? '' : v);

let activeFreenetRuntime = null;
let activeFreenetClient = null;

function safeExit(code = 0) {
  Promise.resolve(activeFreenetRuntime?.flushVaults(activeFreenetClient, 5000))
    .catch(() => {})
    .finally(() => {
      activeFreenetRuntime?.close();
      process.stdout.write('', () => process.exit(code));
    });
}

function fmtDate(v, n) {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : (n ? d.toISOString().slice(0, n) : d.toISOString());
}

function fmtSize(n) {
  if (!(n >= 0)) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${u[i]}`;
}

function outputResults(items, flags) {
  if (flags.count) {
    console.log(JSON.stringify({ total: items.length }, null, 2));
    return;
  }
  const hasLimit = flags.limit !== undefined;
  const hasPage = flags.page !== undefined;
  const hasOffset = flags.offset !== undefined;

  if (hasLimit || hasPage || hasOffset || flags.table) {
    const limit = hasLimit ? Math.max(1, parseInt(flags.limit, 10) || 20) : (flags.table ? 20 : items.length);
    let offset = 0;
    let page = 1;
    if (hasPage) {
      page = Math.max(1, parseInt(flags.page, 10) || 1);
      offset = (page - 1) * limit;
    } else if (hasOffset) {
      offset = Math.max(0, parseInt(flags.offset, 10) || 0);
      page = Math.floor(offset / limit) + 1;
    }
    const totalPages = Math.ceil(items.length / limit) || 1;
    const displayItems = items.slice(offset, offset + limit);

    if (flags.table) {
      console.log(`\nShowing ${displayItems.length} of ${items.length} items (Page ${page}/${totalPages}):\n`);
      console.table(displayItems.map(item => {
        const row = {};
        if (item.name !== undefined) row.Name = item.name ? item.name.slice(0, 40) : '';
        if (item.kind !== undefined) row.Kind = item.kind || '';
        if (item.username) row.User = item.username.slice(0, 30);
        if (item.emails !== undefined) row.Email = (item.emails || []).join(', ').slice(0, 40);
        if (item.phones !== undefined) row.Phone = (item.phones || []).join(', ').slice(0, 30);
        if (item.title !== undefined) row.Title = item.title ? item.title.slice(0, 40) : '';
        if (item.status !== undefined) row.Status = item.status || '';
        if (item.priority !== undefined) row.Priority = item.priority || '';
        if (item.dueDate !== undefined) row.Due = item.dueDate ? fmtDate(item.dueDate, 10) : '';
        if (item.assignee !== undefined && item.assignee) row.Assignee = item.assignee;
        if (item.folder !== undefined) row.Folder = item.folder || '';
        if (item.album !== undefined) row.Album = item.album || '';
        if (item.playlist !== undefined) row.Playlist = item.playlist || '';
        if (item.url !== undefined) row.URL = item.url ? item.url.slice(0, 50) : '';
        if (item.start !== undefined) row.Start = fmtDate(item.start);
        if (item.cat !== undefined) row.Cat = item.cat;
        if (item.type !== undefined) row.Type = item.type || '';
        if (item.size !== undefined) row.Size = fmtSize(item.size);
        if (item.encrypted !== undefined) row.Enc = item.encrypted ? 'yes' : 'no';
        if (item.addedAt !== undefined) row.Added = fmtDate(item.addedAt, 16).replace('T', ' ');
        if (item.soul !== undefined) row.Soul = item.soul;
        return row;
      }));
      return;
    }

    console.log(JSON.stringify({
      total: items.length,
      page,
      limit,
      totalPages,
      items: displayItems
    }, null, 2));
    return;
  }

  console.log(JSON.stringify(items, null, 2));
}

const TUI_VIEWS = new Set([
  'notes', 'tasks', 'projects', 'calendar', 'bookmarks',
  'feeds', 'contacts', 'secrets', 'files', 'blog', 'garden', 'trash'
]);

async function main() {
  const rawMode = flags.freenet ? 'freenet' : (typeof flags.mode === 'string' ? flags.mode : ev('MODE'));
  const mode = rawMode ? String(rawMode).toLowerCase() : undefined;
  if (mode && mode !== 'server' && mode !== 'freenet') {
    throw new Error('Invalid --mode: must be "server" or "freenet".');
  }
  const freenetNode = typeof flags['freenet-node'] === 'string' ? flags['freenet-node'] : (ev('FREENET_NODE') || undefined);
  const freenetStore = typeof flags['freenet-store'] === 'string' ? flags['freenet-store'] : (ev('FREENET_STORE') || undefined);
  let freenetKey = str(flags.key) || str(flags.sk) || ev('FREENET_KEY') || ev('KEY');
  const visoSeed = str(flags['viso-seed']) || ev('VISO_SEED');
  const visoPersona = str(flags['viso-persona']) || ev('VISO_PERSONA');
  // Wrapped so every resolveFreenetIdentity caller auto-detects it as a persona key
  if (visoPersona) freenetKey = JSON.stringify({ personaSecret: visoPersona });
  const personaIndex = Math.max(0, parseInt(str(flags['persona-index']) || ev('VISO_INDEX') || '0', 10) || 0);
  const delegation = str(flags.delegation) || ev('FREENET_DELEGATION');
  const offline = flags.offline === true;

  if (!flags.help && !flags.h && ((cmd === undefined && process.stdout.isTTY && process.stdin.isTTY) || cmd === 'tui' || TUI_VIEWS.has(cmd))) {
    const { startTui } = await import('./tui/index.js');
    await startTui({
      mode,
      server: typeof flags.server === 'string' ? flags.server : ev('SERVER'),
      freenetNode,
      freenetStore,
      freenetKey,
      visoSeed,
      personaIndex,
      delegation,
      offline,
      user: str(flags.user) || ev('USER') || ev('USERNAME'),
      pass: str(flags.pass) || ev('PASS') || ev('PASSWORD'),
      space: str(flags.space) || ev('SPACE'),
      initialView: cmd === 'tui' ? (typeof flags.view === 'string' ? flags.view : 'notes') : (cmd || 'notes'),
      theme: typeof flags.theme === 'string' ? flags.theme : (ev('THEME') || undefined),
      ascii: flags.ascii === true ? true : undefined,
      mouse: flags['no-mouse'] === true ? false : undefined
    });
    return;
  }

  if (!cmd || cmd === '--help' || cmd === '-h' || flags.help || flags.h) {
    console.log(`
Orto CLI — tools for scripts and agents
Usage:
  # Interactive TUI & Quick Commands
  node cli.js                                          # launch interactive TUI (Server or Freenet)
  node cli.js <notes|tasks|projects|calendar|bookmarks|secrets|garden|trash|...>
  node cli.js tui [--freenet | --mode server|freenet] [--theme dark|light] [--ascii] [--no-mouse]
  node cli.js q "Quick note or #tags" [--task] [--due tomorrow] [--priority high] [--json]
  node cli.js find <query> [--limit 25] [--json]       # fuzzy search across all collections
  node cli.js edit <soul-or-title>                     # open note, task or post in $EDITOR
  node cli.js copy <secret-name-or-soul> [--json]      # copy secret to clipboard without printing it
  node cli.js status [--json]                          # Garden health, overdue tasks & today summary

  # Account
  node cli.js register [--user <user> --pass <pass>]   # create the account on the server (if registration is open)
  node cli.js identity [--user <user> --pass <pass>]   # check login, print username + server

  node cli.js password-change [--user <user> --pass <pass>] --new <new password>   # re-encrypts everything; export first
  node cli.js 2fa [--user <user> --pass <pass>] [--otp <code>] --action <status|setup|enable|disable> [--code <code>]   # two-factor sign-in: setup, then enable --code from your authenticator
  node cli.js export [--user <user> --pass <pass>] --out <backup.json> [--no-files]    # everything decrypted, for backup/migration (keep it safe)
  node cli.js import [--user <user> --pass <pass>] --file <backup.json>                # into this account, on this server

  # Public share links (the key is in the #fragment, the server cannot read them)
  node cli.js share-note   [--user <user> --pass <pass>] --soul <soul>
  node cli.js share-file   [--user <user> --pass <pass>] --id <id>
  node cli.js share-list   [--user <user> --pass <pass>]
  node cli.js share-revoke [--user <user> --pass <pass>] --id <id>
  node cli.js share-read   --url <link> [--out <path>]                                # no login needed

  # Shared spaces: notes, tasks, events, files... shared with other Orto users. Add --space <id> to ANY command below to work inside a space.
  node cli.js space-list    [--user <user> --pass <pass>]                              # your spaces and pending invitations
  node cli.js space-create  [--user <user> --pass <pass>] --name <name>
  node cli.js space-invite  [--user <user> --pass <pass>] --id <id> --to <user> [--role <editor|viewer>]
  node cli.js space-accept  [--user <user> --pass <pass>] --id <id>                    # accept an invitation
  node cli.js space-members [--user <user> --pass <pass>] --id <id>
  node cli.js space-role    [--user <user> --pass <pass>] --id <id> --to <user> --role <editor|viewer>
  node cli.js space-remove  [--user <user> --pass <pass>] --id <id> --to <user>        # also rotates the space key
  node cli.js space-leave   [--user <user> --pass <pass>] --id <id>                    # leave, or decline an invitation
  node cli.js space-link    [--user <user> --pass <pass>] --id <id> [--role <editor|viewer>]   # invite link for any registered user
  node cli.js space-links   [--user <user> --pass <pass>] --id <id>
  node cli.js space-unlink  [--user <user> --pass <pass>] --id <id> --token <token>    # revoke an invite link
  node cli.js space-join    [--user <user> --pass <pass>] --url <invite link>
  node cli.js space-copy    [--user <user> --pass <pass>] --id <id> --coll <vault|calendar|tasks|bookmarks|contacts|secrets|files> --soul <soul>   # your item into the space
  node cli.js space-delete  [--user <user> --pass <pass>] --id <id>                    # for everyone

  # File storage (encrypted client-side unless --plain)
  node cli.js file-upload   [--user <user> --pass <pass>] --file <path> [--plain] [--folder <a/b>] [--album <name>] [--playlist <name>]   # above 4 MB: encrypted chunks, playable while streaming
  node cli.js file-list     [--user <user> --pass <pass>] [--folder <a/b>] [--album <name>] [--playlist <name>] [--table] [--count] [-n <limit> -p <page>]
  node cli.js file-move     [--user <user> --pass <pass>] --id <id> [--folder <a/b>] [--album <name>] [--playlist <name>]   # '' clears
  node cli.js file-download [--user <user> --pass <pass>] --id <id> --out <path>
  node cli.js file-delete   [--user <user> --pass <pass>] --id <id>

  # Contacts (Encrypted)
  node cli.js contact-add    [--user <user> --pass <pass>] --name <name> [--email <a,b>] [--phone <a,b>] [--org <org>] [--notes <text>] [--tags <a,b>] [--pub <orto username>] [--soul <soul>]
  node cli.js contact-get    [--user <user> --pass <pass>] --soul <soul>
  node cli.js contact-read   [--user <user> --pass <pass>] [--query <q>] [--tag <tag>] [--table] [--count] [-n <limit> -p <page>]
  node cli.js contact-delete [--user <user> --pass <pass>] --soul <soul>
  node cli.js contacts-import [--user <user> --pass <pass>] --file <contacts.vcf>
  node cli.js contacts-export [--user <user> --pass <pass>] [--file <out.vcf>] [--query <q>] [--tag <tag>]

  # Secrets: passwords, API keys, notes (Encrypted; values hidden unless --reveal / secret-get)
  node cli.js secret-add      [--user <user> --pass <pass>] --name <name> (--secret <value> | --secret-stdin | --generate [--length 24] [--no-symbols]) [--kind password|api|note] [--username <u>] [--url <url>] [--notes <text>] [--tags <a,b>] [--soul <soul>]
  node cli.js secret-get      [--user <user> --pass <pass>] --soul <soul>        # prints the secret value
  node cli.js secret-read     [--user <user> --pass <pass>] [--query <q>] [--kind <kind>] [--tag <tag>] [--reveal] [--table] [--count]
  node cli.js secrets-import  [--user <user> --pass <pass>] --file <export> [--passphrase <p>]   # CSV from 1Password, Proton Pass, Bitwarden, LastPass, Chrome, Firefox; or a Proton Pass .zip / .pgp (--passphrase, or ORTO_IMPORT_PASSPHRASE, if encrypted)
  node cli.js secret-delete   [--user <user> --pass <pass>] --soul <soul>
  node cli.js secret-generate [--length 24] [--no-symbols]                        # no login needed

  # Vault (Encrypted Notes)
  node cli.js vault-write  [--user <user> --pass <pass>] --title <title> --body <body> [--cat <cat>] [--pinned] [--project <soul>] [--soul <soul>]
  node cli.js vault-get    [--user <user> --pass <pass>] --soul <soul>
  node cli.js vault-read   [--user <user> --pass <pass>] [--cat <cat>] [--project <soul>] [--query <q>] [--pinned]
  node cli.js vault-delete [--user <user> --pass <pass>] --soul <soul>

  # Projects (Encrypted Workspaces)
  node cli.js project-write  [--user <user> --pass <pass>] --name <name> [--desc <desc>] [--status <active|on_hold|completed|archived>] [--color <hex>] [--due <date>] [--tags <t1,t2>] [--soul <soul>]
  node cli.js project-get    [--user <user> --pass <pass>] --soul <soul>
  node cli.js project-read   [--user <user> --pass <pass>] [--status <s>] [--tag <t>] [--query <q>]
  node cli.js project-update [--user <user> --pass <pass>] --soul <soul> [--name <name>] [--desc <desc>] [--status <s>] [--color <hex>] [--due <date>] [--tags <tags>]
  node cli.js project-delete [--user <user> --pass <pass>] --soul <soul>
  node cli.js project-link   [--user <user> --pass <pass>] --project <soul> (--note <soul> | --event <soul> | --task <soul> | --bookmark <soul>)
  node cli.js project-unlink [--user <user> --pass <pass>] --project <soul> (--note <soul> | --event <soul> | --task <soul> | --bookmark <soul>)

  # Calendar (Encrypted Events & Graph Links)
  node cli.js calendar-write      [--user <user> --pass <pass>] --title <title> --start <date> [--end <date>] [--allDay] [--notes <text>] [--location <loc>] [--project <soul>] [--soul <soul>]
  node cli.js calendar-get        [--user <user> --pass <pass>] --soul <soul>
  node cli.js calendar-read       [--user <user> --pass <pass>] [--from <date>] [--to <date>] [--project <soul>]
  node cli.js calendar-delete     [--user <user> --pass <pass>] --soul <soul>
  node cli.js calendar-events-for [--user <user> --pass <pass>] (--note <soul> | --bookmark <soul> | --project <soul>)
  node cli.js calendar-notes-for  [--user <user> --pass <pass>] --event <soul>
  node cli.js event-link          [--user <user> --pass <pass>] --event <soul> (--note <soul> | --bookmark <soul> | --task <soul> | --project <soul>)
  node cli.js event-unlink        [--user <user> --pass <pass>] --event <soul> (--note <soul> | --bookmark <soul> | --task <soul> | --project <soul>)

  # Tasks & Kanban (Encrypted Projects & Tasks)
  node cli.js task-write   [--user <user> --pass <pass>] --title <title> [--status <todo|in_progress|done|blocked>] [--priority <low|medium|high|urgent>] [--desc <desc>] [--due <date>] [--tags <t1,t2>] [--assignee <who>] [--column <col>] [--project <soul>] [--soul <soul>]
  node cli.js task-get     [--user <user> --pass <pass>] --soul <soul>
  node cli.js task-read    [--user <user> --pass <pass>] [--status <s>] [--priority <p>] [--tag <t>] [--project <soul>] [--query <q>]
  node cli.js task-update  [--user <user> --pass <pass>] --soul <soul> [--title <title>] [--status <s>] [--priority <p>] [--desc <desc>] [--due <date>] [--tags <tags>] [--assignee <who>] [--project <soul>]
  node cli.js task-delete  [--user <user> --pass <pass>] --soul <soul>
  node cli.js task-link    [--user <user> --pass <pass>] --task <soul> (--note <soul> | --event <soul> | --bookmark <soul> | --linked-task <soul> | --project <soul>)
  node cli.js task-unlink  [--user <user> --pass <pass>] --task <soul> (--note <soul> | --event <soul> | --bookmark <soul> | --linked-task <soul> | --project <soul>)
  node cli.js tasks-for    [--user <user> --pass <pass>] (--note <soul> | --event <soul> | --bookmark <soul> | --task <soul> | --project <soul>)

  # Bookmarks (Encrypted & Deduplicated)
  node cli.js bookmarks-write  [--user <user> --pass <pass>] --url <url> [--title <title>] [--folder <path>] [--tags <t1,t2>]
  node cli.js bookmarks-get    [--user <user> --pass <pass>] (--soul <soul> | --url <url>)
  node cli.js bookmarks-read   [--user <user> --pass <pass>] [--folder <path>] [--query <q>]
  node cli.js bookmarks-delete [--user <user> --pass <pass>] (--soul <soul> | --url <url>)
  node cli.js bookmarks-import [--user <user> --pass <pass>] --file <export.html>   # Brave/Chrome/Firefox export
  node cli.js bookmarks-export [--user <user> --pass <pass>] [--folder <path>] [--file <out.html>]
  node cli.js bookmarks-update [--user <user> --pass <pass>] --file <changes.json>  # [{soul, title?, folder?, tags?}]

  # Feeds: follow RSS/Atom (the list is encrypted; articles are fetched live through the server)
  node cli.js feed-add    [--user <user> --pass <pass>] --url <feed url> [--title <t>] [--folder <path>] [--no-check]
  node cli.js feed-list   [--user <user> --pass <pass>] [--table] [--count]
  node cli.js feed-read   [--user <user> --pass <pass>] (--soul <soul> | --url <feed url>) [-n <limit> -p <page>] [--table]   # --url works without following it
  node cli.js feed-delete [--user <user> --pass <pass>] (--soul <soul> | --url <feed url>)
  node cli.js feed-import [--user <user> --pass <pass>] --file <subscriptions.opml>
  node cli.js feed-export [--user <user> --pass <pass>] [--file <out.opml>]

  # Blog (public posts)
  node cli.js blog-publish [--user <user> --pass <pass>] --title <title> --content <content> [--tags <tags>] [--id <id>]
  node cli.js blog-get     --id <id> (--alias <username> | --user <user> --pass <pass>)
  node cli.js blog-read    (--alias <username> | --user <user> --pass <pass>)     # public posts need no login
  node cli.js blog-delete  [--user <user> --pass <pass>] --id <id>

Pagination & formatting options (read commands):
  --limit <n>, -n <n>     limit number of returned records (default 20 when paginating)
  --page <n>, -p <n>      page number (1-based, e.g. --page 2 --limit 20)
  --offset <n>            record offset (alternative to --page)
  --count, -c             return total count only (e.g. {"total": 1704})
  --table, -t             format results as an easy-to-read console table

Credentials:
  Flags:     --user <user> --pass <pass> (or -u <user>)
  Env vars:  ORTO_USER and ORTO_PASS (or ORTO_USERNAME / ORTO_PASSWORD), ORTO_OTP (or --otp) for an account with two-factor sign-in
  Files:     .env in skill directory or current working directory (or --env <path>)

Backend & Server (all commands):
  --server <url>          Orto server URL (or ORTO_SERVER); default ${DEFAULT_SERVER}
  --freenet               use Freenet P2P mode (or --mode freenet / ORTO_MODE=freenet)
  --key <64hex|file>      Freenet Ed25519 key, Viso backup/session JSON, or #sk= (or ORTO_FREENET_KEY)
  --viso-seed <64hex|file> Viso master seed for Viso SSO vault derivation (or ORTO_VISO_SEED)
  --viso-persona <key|file> Viso persona private key (Export private key, hex or base58; or ORTO_VISO_PERSONA)
  --persona-index <n>     Viso persona index (default 0; or ORTO_VISO_INDEX)
  --delegation <json|file> Viso delegation certificate JSON (or ORTO_FREENET_DELEGATION)
  --freenet-node <ws-url> Freenet WebSocket URL (or ORTO_FREENET_NODE); default ws://127.0.0.1:7509/v1/contract/command
  --freenet-store <path>  encrypted local Freenet cache path (or ORTO_FREENET_STORE)
  --offline               in Freenet mode, skip node WebSocket sync (local-only)
  Run your own: node server.js   (see README.md)
`);
    process.exit(0);
  }

  const effMode = mode || 'server';
  const server = normalizeServer(typeof flags.server === 'string' ? flags.server : ev('SERVER') || DEFAULT_SERVER);
  const { HUMAN_COMMANDS, runHumanCommand } = await import('./tui/commands.js');
  if (HUMAN_COMMANDS.has(cmd)) {
    await runHumanCommand(cmd, rest, flags, {
      mode: effMode,
      server,
      freenetNode,
      freenetStore,
      freenetKey,
      visoSeed,
      personaIndex,
      delegation,
      offline,
      user: str(flags.user) || ev('USER') || ev('USERNAME'),
      pass: str(flags.pass) || ev('PASS') || ev('PASSWORD'),
      space: str(flags.space) || ev('SPACE')
    });
    safeExit(0);
    return;
  }

  let os;
  if (effMode === 'freenet') {
    const { installFreenetRuntime, resolveFreenetIdentity } = await import('./tui/freenet.js');
    const rawFn = visoSeed || freenetKey;
    if (rawFn) {
      const id = await resolveFreenetIdentity(rawFn, {
        keyMode: visoSeed ? 'viso-seed' : 'auto',
        personaIndex,
        delegationRaw: delegation
      });
      resolvedFnCreds = { user: id.username, pass: id.password, delegation: id.delegation || null };
    }
    activeFreenetRuntime = installFreenetRuntime({ storePath: freenetStore, nodeUrl: freenetNode, connectNode: !offline });
    os = new Orto({ mode: 'freenet' });
    activeFreenetClient = os;
  } else {
    os = new Orto({ server });
  }
  const spaceId = str(flags.space) || ev('SPACE');
  if (effMode === 'freenet' || spaceId) {
    const rawLogin = os.login.bind(os);
    os.login = async (u, p, opts = {}) => {
      const loginOpts = resolvedFnCreds?.delegation && !opts.delegation
        ? { ...opts, delegation: resolvedFnCreds.delegation }
        : opts;
      const pair = await rawLogin(u, p, loginOpts);
      if (effMode === 'freenet' && !offline) {
        await activeFreenetRuntime.waitForVaultSync(os, 15000);
      }
      if (spaceId) { // every command below then reads and writes that shared space instead of your own data
        const v = await os.openSpace(spaceId);
        Object.assign(os, { key: v.key, _space: v._space, _role: v._role, _raw: v._raw, spaceName: v.spaceName });
      }
      return pair;
    };
  }

  switch (cmd) {
    case 'start':
    case 'desktop':
    case 'ui': {
      await import('./desktop.js');
      break;
    }

    case 'register': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { create: true });
      console.log(JSON.stringify({ username: os.username, server }, null, 2));
      process.exit(0);
      break;
    }

    case 'identity': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify({ username: os.username, blog: `${server}/blog/${os.pub}`, server }, null, 2));
      process.exit(0);
      break;
    }

    case '2fa': { // two-factor sign-in: --action status | setup | enable --code <6 digits> | disable --code <code>
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.twoFactor(str(flags.action) || 'status', str(flags.code) || null), null, 2));
      safeExit(0);
      break;
    }

    case 'password-change': {
      if (typeof flags.new !== 'string') throw new Error('--new <new password> is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.changePassword(flags.new), null, 2));
      safeExit(0);
      break;
    }

    case 'export': {
      if (typeof flags.out !== 'string') throw new Error('--out <file.json> is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const dump = await os.exportAll({ files: !flags['no-files'] });
      fs.writeFileSync(flags.out, JSON.stringify(dump), { mode: 0o600 }); // plaintext of everything: owner-only
      console.log(JSON.stringify({ out: flags.out, records: Object.values(dump.collections).flat().length, posts: dump.posts.length, files: Object.keys(dump.files).length }, null, 2));
      safeExit(0);
      break;
    }

    case 'import': {
      if (typeof flags.file !== 'string') throw new Error('--file <backup.json> is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.importAll(JSON.parse(fs.readFileSync(flags.file, 'utf8'))), null, 2));
      safeExit(0);
      break;
    }

    case 'space-list': case 'space-create': case 'space-invite': case 'space-accept': case 'space-members': case 'space-role': case 'space-remove':
    case 'space-leave': case 'space-link': case 'space-links': case 'space-unlink': case 'space-join': case 'space-copy': case 'space-delete': {
      const need = (k) => { if (typeof flags[k] !== 'string') throw new Error(`--${k} is required.`); return flags[k]; };
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      let out;
      if (cmd === 'space-list') out = await os.spaces();
      else if (cmd === 'space-create') { const sp = await os.createSpace(need('name')); out = { id: sp.spaceId, name: sp.spaceName }; }
      else if (cmd === 'space-accept') { const sp = await os.acceptInvite(need('id')); out = { id: sp.spaceId, name: sp.spaceName, role: sp.spaceRole }; }
      else if (cmd === 'space-leave') out = await os.leaveSpace(need('id'));
      else if (cmd === 'space-join') { const sp = await os.joinLink(need('url')); out = { id: sp.spaceId, name: sp.spaceName, role: sp.spaceRole }; }
      else {
        const sp = await os.openSpace(need('id'));
        if (cmd === 'space-invite') out = await sp.invite(need('to'), flags.role || 'editor');
        else if (cmd === 'space-members') out = await sp.members();
        else if (cmd === 'space-role') out = await sp.setRole(need('to'), need('role'));
        else if (cmd === 'space-remove') out = await sp.removeMember(need('to'));
        else if (cmd === 'space-link') out = await sp.createLink(flags.role || 'viewer');
        else if (cmd === 'space-links') out = await sp.listLinks();
        else if (cmd === 'space-unlink') out = await sp.revokeLink(need('token'));
        else if (cmd === 'space-copy') out = await os.copyTo(sp, need('coll'), need('soul'));
        else out = await sp.deleteSpace();
      }
      console.log(JSON.stringify(out, null, 2));
      safeExit(0);
      break;
    }

    case 'share-note':
    case 'share-file': {
      const k = cmd === 'share-note' ? 'soul' : 'id';
      if (typeof flags[k] !== 'string') throw new Error(`--${k} is required.`);
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await (cmd === 'share-note' ? os.shareNote(flags.soul) : os.shareFile(flags.id)), null, 2));
      safeExit(0);
      break;
    }

    case 'share-list': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.listShares(), null, 2));
      safeExit(0);
      break;
    }

    case 'share-revoke': {
      if (typeof flags.id !== 'string') throw new Error('--id is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.unshare(flags.id), null, 2));
      safeExit(0);
      break;
    }

    case 'share-read': {
      if (typeof flags.url !== 'string') throw new Error('--url is required.');
      const r = await readShare(flags.url);
      if (r.kind === 'file') {
        if (typeof flags.out !== 'string') throw new Error('--out <path> is required for a shared file.');
        fs.writeFileSync(flags.out, r.data);
        console.log(JSON.stringify({ kind: 'file', name: r.name, type: r.type, out: flags.out }, null, 2));
      } else console.log(JSON.stringify(r, null, 2));
      safeExit(0);
      break;
    }

    // ─── Vault (Notes) CRUD ───────────────────────────────────────────

    case 'file-upload': {
      if (typeof flags.file !== 'string') throw new Error('--file is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const opts = { folder: grp(flags.folder), album: grp(flags.album), playlist: grp(flags.playlist) };
      // big files go up in encrypted chunks read from disk piece by piece (and can be played while they download); --plain keeps the old single blob
      const res = !flags.plain && fs.statSync(flags.file).size > 4 * 1024 * 1024
        ? await os.uploadFileChunked(await fs.openAsBlob(flags.file), path.basename(flags.file), opts)
        : await os.uploadFile(fs.readFileSync(flags.file), path.basename(flags.file), { encrypt: !flags.plain, ...opts });
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'file-list': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      // thumbs are huge base64 blobs: drop them from the listing
      const files = (await os.listFiles()).map(({ thumb, ...f }) => f)
        .filter((f) => (grp(flags.folder) === undefined || (f.folder || '') === grp(flags.folder) || (f.folder || '').startsWith(grp(flags.folder) + '/'))
          && (grp(flags.album) === undefined || (f.album || '') === grp(flags.album))
          && (grp(flags.playlist) === undefined || (f.playlist || '') === grp(flags.playlist)));
      outputResults(files, flags);
      safeExit(0);
      break;
    }

    case 'file-move': { // --folder / --album set it, '' clears it, leaving a flag out keeps it
      if (typeof flags.id !== 'string') throw new Error('--id is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const { thumb, ...meta } = await os.moveFile(flags.id, { folder: grp(flags.folder), album: grp(flags.album), playlist: grp(flags.playlist) });
      console.log(JSON.stringify(meta, null, 2));
      safeExit(0);
      break;
    }

    case 'file-download': {
      if (typeof flags.id !== 'string' || typeof flags.out !== 'string') throw new Error('--id and --out are required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      fs.writeFileSync(flags.out, await os.downloadFile(flags.id));
      console.log(JSON.stringify({ id: flags.id, out: flags.out }, null, 2));
      safeExit(0);
      break;
    }

    case 'file-delete': {
      if (typeof flags.id !== 'string') throw new Error('--id is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.deleteFile(flags.id), null, 2));
      safeExit(0);
      break;
    }

    case 'vault-write': {
      const title = str(flags.title);
      const body = flags.body !== undefined ? str(flags.body) : str(flags.content);
      if (!title || (flags.body === undefined && flags.content === undefined) || flags.body === true || flags.content === true) {
        throw new Error('--title and --body (or --content) are required.');
      }
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.writeVaultNote({
        title,
        body,
        cat: flags.cat || 'agent',
        pinned: !!flags.pinned,
        projectId: flags.project || '',
        soul: flags.soul
      });
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'vault-get': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const note = await os.getVaultNote(flags.soul);
      if (!note) {
        console.error(JSON.stringify({ error: 'Note not found: ' + flags.soul }));
        process.exit(1);
      }
      console.log(JSON.stringify(note, null, 2));
      process.exit(0);
      break;
    }

    case 'vault-read': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      let notes = flags.project && await os.getProject(flags.project)
        ? await os.notesForProject(flags.project)
        : await os.readVaultNotes({ projectId: flags.project || null });

      if (flags.cat) {
        notes = notes.filter(n => n.cat === flags.cat);
      }
      if (flags.pinned) {
        notes = notes.filter(n => n.pinned);
      }
      if (flags.query) {
        const q = flags.query.toLowerCase();
        notes = notes.filter(n => n.title.toLowerCase().includes(q) || n.body.toLowerCase().includes(q));
      }

      outputResults(notes, flags);
      process.exit(0);
      break;
    }

    case 'vault-delete': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.deleteVaultNote(flags.soul);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    // ─── Calendar CRUD & Links ────────────────────────────────────────

    case 'calendar-write':
    case 'calendar-add': {
      const title = str(flags.title);
      const start = str(flags.start) || str(flags.from);
      if (!title || !start) throw new Error('--title and --start (or --from) are required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.writeCalendarEvent({
        title,
        start,
        end: flags.end || flags.to,
        allDay: !!(flags.allDay || flags['all-day']),
        notes: flags.notes || flags.note || flags.description || '',
        location: flags.location || '',
        color: flags.color || undefined,
        projectId: flags.project || '',
        soul: flags.soul
      });
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'calendar-get': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const ev = await os.getCalendarEvent(flags.soul);
      if (!ev) {
        console.error(JSON.stringify({ error: 'Event not found: ' + flags.soul }));
        process.exit(1);
      }
      console.log(JSON.stringify(ev, null, 2));
      process.exit(0);
      break;
    }

    case 'calendar-read': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const evs = await os.readCalendarEvents({ from: flags.from, to: flags.to, projectId: flags.project || null });
      outputResults(evs, flags);
      process.exit(0);
      break;
    }

    case 'calendar-delete': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.deleteCalendarEvent(flags.soul);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'calendar-events-for': {
      const noteSoul = flags.note;
      const bmSoul = flags.bookmark;
      const taskSoul = flags.task;
      const projSoul = flags.project;
      if (!noteSoul && !bmSoul && !taskSoul && !projSoul) throw new Error('--note, --bookmark, --task, or --project soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const target = noteSoul ? { kind: 'note', soul: noteSoul } : (bmSoul ? { kind: 'bookmark', soul: bmSoul } : (taskSoul ? { kind: 'task', soul: taskSoul } : { kind: 'project', soul: projSoul }));
      const evs = await os.eventsFor(target);
      outputResults(evs, flags);
      process.exit(0);
      break;
    }

    case 'calendar-notes-for': {
      if (!flags.event) throw new Error('--event soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const notes = await os.notesForEvent(flags.event);
      outputResults(notes, flags);
      process.exit(0);
      break;
    }

    case 'event-link':
    case 'event-unlink': {
      if (!flags.event || (!flags.note && !flags.bookmark && !flags.task && !flags.project)) {
        throw new Error('--event and one of --note, --bookmark, --task, or --project are required.');
      }
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const fn = cmd === 'event-link' ? 'linkToEvent' : 'unlinkFromEvent';
      const target = flags.note ? { kind: 'note', soul: flags.note } : (flags.bookmark ? { kind: 'bookmark', soul: flags.bookmark } : (flags.task ? { kind: 'task', soul: flags.task } : { kind: 'project', soul: flags.project }));
      console.log(JSON.stringify(await os[fn](flags.event, target), null, 2));
      safeExit(0);
      break;
    }

    // ─── Contacts ─────────────────────────────────────────────────────
    case 'contact-write':
    case 'contact-add': {
      if (!str(flags.name)) throw new Error('--name is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.writeContact({ soul: flags.soul || null, name: flags.name, emails: flags.email || '', phones: flags.phone || '', org: flags.org || '', notes: flags.notes || '', tags: flags.tags || '', pub: flags.pub || '' });
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'contact-get': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const c = await os.getContact(flags.soul);
      if (!c) {
        console.error(JSON.stringify({ error: 'Contact not found: ' + flags.soul }));
        process.exit(1);
      }
      console.log(JSON.stringify(c, null, 2));
      process.exit(0);
      break;
    }

    case 'contact-read': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      outputResults(await os.readContacts({ query: flags.query, tag: flags.tag }), flags);
      process.exit(0);
      break;
    }

    case 'contact-delete': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.deleteContact(flags.soul), null, 2));
      safeExit(0);
      break;
    }

    case 'contacts-import': {
      if (!flags.file) throw new Error('--file is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.importContactsVcf(fs.readFileSync(flags.file, 'utf8')), null, 2));
      safeExit(0);
      break;
    }

    case 'contacts-export': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const vcf = await os.exportContactsVcf({ query: flags.query, tag: flags.tag });
      if (flags.file) fs.writeFileSync(flags.file, vcf); else process.stdout.write(vcf);
      process.exit(0);
      break;
    }

    // ─── Secrets ──────────────────────────────────────────────────────
    case 'secret-generate': {
      console.log(generatePassword(Number(flags.length) || 24, { symbols: !flags['no-symbols'] }));
      process.exit(0);
      break;
    }

    case 'secret-write':
    case 'secret-add': {
      if (!flags.name) throw new Error('--name is required.');
      // prefer --secret-stdin or --generate: a --secret argument stays in shell history and `ps`
      const secret = flags.generate ? generatePassword(Number(flags.length) || 24, { symbols: !flags['no-symbols'] })
        : flags['secret-stdin'] ? fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '')
        : flags.secret;
      if (!secret || secret === true) throw new Error('--secret, --secret-stdin or --generate is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.writeSecret({ soul: flags.soul || null, name: flags.name, kind: flags.kind || 'password', username: flags.username || '', secret, url: flags.url || '', notes: flags.notes || '', tags: flags.tags || '' });
      console.log(JSON.stringify(flags.generate ? { ...res, generated: secret } : res, null, 2));
      safeExit(0);
      break;
    }

    case 'secret-get': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const sc = await os.getSecret(flags.soul);
      if (!sc) {
        console.error(JSON.stringify({ error: 'Secret not found: ' + flags.soul }));
        process.exit(1);
      }
      console.log(JSON.stringify(sc, null, 2));
      process.exit(0);
      break;
    }

    case 'secret-read': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const list = await os.readSecrets({ query: flags.query, kind: flags.kind, tag: flags.tag });
      outputResults(flags.reveal ? list : list.map(({ secret, ...rest }) => ({ ...rest, secret: '••••••' })), flags);
      process.exit(0);
      break;
    }

    case 'secrets-import': {
      if (!flags.file) throw new Error('--file is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.importSecretsFile(fs.readFileSync(flags.file), { passphrase: str(flags.passphrase) || ev('IMPORT_PASSPHRASE') }), null, 2));
      safeExit(0);
      break;
    }

    case 'secret-delete': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.deleteSecret(flags.soul), null, 2));
      safeExit(0);
      break;
    }

    // ─── Bookmarks CRUD & Tools ───────────────────────────────────────

    case 'bookmarks-write':
    case 'bookmarks-add': {
      if (!str(flags.url)) throw new Error('--url is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const tags = flags.tags ? String(flags.tags).split(',').map(t => t.trim()).filter(Boolean) : [];
      const res = await os.writeBookmark({
        url: flags.url,
        title: flags.title || '',
        folder: flags.folder || '',
        tags
      });
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'bookmarks-get': {
      let soul = flags.soul;
      if (!soul && flags.url) soul = await bookmarkSoul(flags.url);
      if (!soul) throw new Error('--soul or --url is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const bm = await os.getBookmark(soul);
      if (!bm) {
        console.error(JSON.stringify({ error: 'Bookmark not found: ' + soul }));
        process.exit(1);
      }
      console.log(JSON.stringify(bm, null, 2));
      process.exit(0);
      break;
    }

    case 'bookmarks-read': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const marks = await os.readBookmarks({ folder: flags.folder, query: flags.query });
      outputResults(marks, flags);
      process.exit(0);
      break;
    }

    case 'bookmarks-delete': {
      let soul = flags.soul;
      if (!soul && flags.url) soul = await bookmarkSoul(flags.url);
      if (!soul) throw new Error('--soul or --url is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.deleteBookmark(soul);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'bookmarks-import': {
      if (!flags.file) throw new Error('--file is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.importBookmarksHtml(fs.readFileSync(flags.file, 'utf8')), null, 2));
      safeExit(0);
      break;
    }

    case 'bookmarks-export': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const html = await os.exportBookmarksHtml({ folder: flags.folder });
      if (flags.file) fs.writeFileSync(flags.file, html); else process.stdout.write(html);
      process.exit(0);
      break;
    }

    case 'bookmarks-update': {
      if (!flags.file) throw new Error('--file is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.updateBookmarks(JSON.parse(fs.readFileSync(flags.file, 'utf8'))), null, 2));
      safeExit(0);
      break;
    }

    // ─── Feeds ────────────────────────────────────────────────────────

    case 'feed-add': {
      if (!flags.url) throw new Error('--url is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      let url = flags.url, title = flags.title || '';
      if (!flags['no-check']) { const f = await os.findFeed(url); url = f.url; title = title || f.feed.title; } // a web page address works too
      console.log(JSON.stringify(await os.addFeed(url, { title, folder: flags.folder || '' }), null, 2));
      safeExit(0);
      break;
    }

    case 'feed-list': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      outputResults(await os.readFeeds(), flags);
      process.exit(0);
      break;
    }

    case 'feed-read': {
      let url = flags.url;
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      if (!url && flags.soul) url = (await os.readFeeds()).find((f) => f.soul === flags.soul)?.url;
      if (!url) throw new Error('--soul (of a followed feed) or --url is required.');
      const feed = await os.fetchFeed(url);
      const text = (h) => String(h || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      const items = feed.items.map((i) => ({ title: i.title, url: i.link, addedAt: i.date || undefined, summary: text(i.summary || i.content) }));
      outputResults(items, flags);
      process.exit(0);
      break;
    }

    case 'feed-delete': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      let soul = flags.soul;
      if (!soul && flags.url) soul = (await os.readFeeds()).find((f) => f.url === flags.url)?.soul;
      if (!soul) throw new Error('--soul or the --url of a followed feed is required.');
      console.log(JSON.stringify(await os.deleteFeed(soul), null, 2));
      safeExit(0);
      break;
    }

    case 'feed-import': {
      if (!flags.file) throw new Error('--file is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      console.log(JSON.stringify(await os.importFeedsOpml(fs.readFileSync(flags.file, 'utf8')), null, 2));
      safeExit(0);
      break;
    }

    case 'feed-export': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const opml = await os.exportFeedsOpml();
      if (flags.file) fs.writeFileSync(flags.file, opml); else process.stdout.write(opml);
      process.exit(0);
      break;
    }

    // ─── Tasks & Kanban CRUD ──────────────────────────────────────────

    case 'task-write':
    case 'task-add': {
      const title = str(flags.title);
      if (!title) throw new Error('--title is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const tags = flags.tags ? String(flags.tags).split(',').map(t => t.trim()).filter(Boolean) : [];
      const res = await os.writeTask({
        title,
        status: flags.status || 'todo',
        priority: flags.priority || 'medium',
        desc: flags.desc || flags.description || flags.notes || flags.body || '',
        dueDate: flags.due || flags.dueDate || null,
        tags,
        assignee: flags.assignee || '',
        column: flags.column || '',
        projectId: flags.project || '',
        soul: flags.soul
      });
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'task-get': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const tsk = await os.getTask(flags.soul);
      if (!tsk) {
        console.error(JSON.stringify({ error: 'Task not found: ' + flags.soul }));
        process.exit(1);
      }
      console.log(JSON.stringify(tsk, null, 2));
      process.exit(0);
      break;
    }

    case 'task-update': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const patch = {};
      if (flags.title !== undefined) patch.title = flags.title;
      if (flags.status !== undefined) patch.status = flags.status;
      if (flags.priority !== undefined) patch.priority = flags.priority;
      if (flags.desc !== undefined) patch.desc = flags.desc;
      if (flags.description !== undefined) patch.desc = flags.description;
      if (flags.due !== undefined) patch.dueDate = flags.due;
      if (flags.dueDate !== undefined) patch.dueDate = flags.dueDate;
      if (flags.tags !== undefined) patch.tags = String(flags.tags).split(',').map(t => t.trim()).filter(Boolean);
      if (flags.assignee !== undefined) patch.assignee = flags.assignee;
      if (flags.column !== undefined) patch.column = flags.column;
      if (flags.project !== undefined) patch.projectId = flags.project;
      const res = await os.updateTask(flags.soul, patch);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'task-read': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const tasks = await os.readTasks({
        status: flags.status,
        priority: flags.priority,
        tag: flags.tag,
        projectId: flags.project || null,
        query: flags.query
      });
      outputResults(tasks, flags);
      process.exit(0);
      break;
    }

    case 'task-delete': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.deleteTask(flags.soul);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'task-link':
    case 'task-unlink': {
      if (!flags.task || (!flags.note && !flags.event && !flags.bookmark && !flags['linked-task'] && !flags.project)) {
        throw new Error('--task and one of --note, --event, --bookmark, --linked-task, or --project are required.');
      }
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const fn = cmd === 'task-link' ? 'linkToTask' : 'unlinkFromTask';
      const target = flags.note
        ? { kind: 'note', soul: flags.note }
        : (flags.event
          ? { kind: 'event', soul: flags.event }
          : (flags.bookmark
            ? { kind: 'bookmark', soul: flags.bookmark }
            : (flags.project
              ? { kind: 'project', soul: flags.project }
              : { kind: 'task', soul: flags['linked-task'] })));
      console.log(JSON.stringify(await os[fn](flags.task, target), null, 2));
      safeExit(0);
      break;
    }

    case 'tasks-for':
    case 'task-links-for': {
      if (!flags.note && !flags.event && !flags.bookmark && !flags.task && !flags.project) {
        throw new Error('--note, --event, --bookmark, --task, or --project soul is required.');
      }
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const target = flags.note
        ? { kind: 'note', soul: flags.note }
        : (flags.event
          ? { kind: 'event', soul: flags.event }
          : (flags.bookmark
            ? { kind: 'bookmark', soul: flags.bookmark }
            : (flags.project
              ? { kind: 'project', soul: flags.project }
              : { kind: 'task', soul: flags.task })));
      const tsks = await os.tasksFor(target);
      outputResults(tsks, flags);
      process.exit(0);
      break;
    }

    // ─── Blog (public posts) ──────────────────────────────────

    case 'blog-publish':
    case 'blog-write': {
      const title = str(flags.title);
      const content = str(flags.content) || str(flags.body);
      if (!title || !content) {
        throw new Error('--title and --content (or --body) are required.');
      }
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.publishBlogPost({
        title,
        content,
        tags: flags.tags ? String(flags.tags).split(',').map(t => t.trim()) : [],
        id: flags.id
      });

      console.log(JSON.stringify({
        ...res,
        url: `${server}/blog/${os.pub}?post=${res.id}`
      }, null, 2));
      safeExit(0);
      break;
    }

    // public posts need no login: pass --alias <username>, or credentials for your own
    case 'blog-get':
    case 'blog-read': {
      if (cmd === 'blog-get' && !flags.id) throw new Error('--id is required.');
      let author = typeof flags.alias === 'string' ? flags.alias : null;
      const envUser = flags.user || ev('USER') || ev('USERNAME');
      const envPass = flags.pass || ev('PASS') || ev('PASSWORD');
      if (!author && envUser && envPass) {
        await os.login(envUser, envPass);
        author = os.pub;
      }
      if (!author) throw new Error('Must provide --alias <username>, or credentials (--user and --pass, or ORTO_USER and ORTO_PASS in .env).');

      if (cmd === 'blog-read') {
        outputResults(await os.readBlogPosts(author), flags);
        process.exit(0);
      }
      const post = await os.getBlogPost(flags.id, author);
      if (!post) {
        console.error(JSON.stringify({ error: 'Blog post not found: ' + flags.id }));
        process.exit(1);
      }
      console.log(JSON.stringify(post, null, 2));
      process.exit(0);
      break;
    }

    case 'blog-delete': {
      if (!flags.id) throw new Error('--id is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.deleteBlogPost(flags.id);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    // ─── Projects (Encrypted Workspaces) ──────────────────────

    case 'project-write':
    case 'project-add': {
      const name = str(flags.name) || str(flags.title);
      if (!name) throw new Error('--name is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const tags = flags.tags ? String(flags.tags).split(',').map(t => t.trim()).filter(Boolean) : [];
      const res = await os.writeProject({
        name,
        desc: flags.desc || flags.description || '',
        status: flags.status || 'active',
        color: flags.color || '',
        dueDate: flags.due || flags.dueDate || null,
        tags,
        soul: flags.soul
      });
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'project-get': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const proj = await os.getProject(flags.soul);
      if (!proj) {
        console.error(JSON.stringify({ error: 'Project not found: ' + flags.soul }));
        process.exit(1);
      }
      const [notes, tasks, events] = await Promise.all([
        os.notesForProject(flags.soul),
        os.tasksForProject(flags.soul),
        os.eventsForProject(flags.soul)
      ]);
      console.log(JSON.stringify({
        ...proj,
        notes: notes.map(n => ({ soul: n.soul, title: n.title, cat: n.cat, pinned: n.pinned, timestamp: n.timestamp })),
        tasks,
        events
      }, null, 2));
      process.exit(0);
      break;
    }

    case 'project-read': {
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const projects = await os.readProjects({
        status: flags.status,
        tag: flags.tag,
        query: flags.query
      });
      outputResults(projects, flags);
      process.exit(0);
      break;
    }

    case 'project-update': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const patch = {};
      if (flags.name !== undefined) patch.name = flags.name;
      if (flags.title !== undefined) patch.name = flags.title;
      if (flags.desc !== undefined) patch.desc = flags.desc;
      if (flags.description !== undefined) patch.desc = flags.description;
      if (flags.status !== undefined) patch.status = flags.status;
      if (flags.color !== undefined) patch.color = flags.color;
      if (flags.due !== undefined) patch.dueDate = flags.due;
      if (flags.dueDate !== undefined) patch.dueDate = flags.dueDate;
      if (flags.tags !== undefined) patch.tags = String(flags.tags).split(',').map(t => t.trim()).filter(Boolean);
      const res = await os.updateProject(flags.soul, patch);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'project-delete': {
      if (!flags.soul) throw new Error('--soul is required.');
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const res = await os.deleteProject(flags.soul);
      console.log(JSON.stringify(res, null, 2));
      safeExit(0);
      break;
    }

    case 'project-link':
    case 'project-unlink': {
      if (!flags.project || (!flags.note && !flags.event && !flags.task && !flags.bookmark)) {
        throw new Error('--project and one of --note, --event, --task, or --bookmark are required.');
      }
      const { user, pass } = requireCredentials();
      await os.login(user, pass, { otp });
      const fn = cmd === 'project-link' ? 'linkToProject' : 'unlinkFromProject';
      const target = flags.note
        ? { kind: 'note', soul: flags.note }
        : (flags.event
          ? { kind: 'event', soul: flags.event }
          : (flags.task ? { kind: 'task', soul: flags.task } : { kind: 'bookmark', soul: flags.bookmark }));
      console.log(JSON.stringify(await os[fn](flags.project, target), null, 2));
      safeExit(0);
      break;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
  }
}

main().catch(err => {
  console.error(JSON.stringify({ error: err.message }));
  process.exit(1);
});
