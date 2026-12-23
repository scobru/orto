---
name: orto
description: "Use when interacting with a self-hosted Orto server: read, write, search and sync encrypted notes (Vault), calendar events, tasks, bookmarks, contacts, secrets and files, and publish public blog posts. Works through the orto CLI/SDK against an Orto server (SQLite)."
---

# Orto Agent Skill (self-hosted)

Orto is a self-hosted personal workspace: one Node server (`server.js`, SQLite + upload folder) and a CLI/SDK. All private data is AES-GCM encrypted on the client with a key derived from the user's login, so the server stores only ciphertext.

Apps (collections): `vault` notes, `calendar`, `tasks`, `bookmarks`, `contacts`, `secrets`, `files`, and the public `posts` blog.

## Setup

```bash
node cli.js register --user <u> --pass <p> --server http://host:8787   # first time only
```
Server URL: `--server` or `ORTO_SERVER` (default `https://orto.scobrudot.dev`). Credentials: `--user/--pass`, or `ORTO_USER`/`ORTO_PASS` in `.env` (see `.env.example`). Run the server with `npm start` (Node >= 22.5).

Rules for agents:
1. Username is case-insensitive, the password is case-sensitive; never alter the user's credentials. There is no password recovery except the recovery key the user downloaded in Settings (`login(name, null, {recoveryKey})`, then `changePassword`).
2. Never print or store the password in notes, logs or commits.
3. Registration may be closed (`ORTO_REGISTRATION=closed`): ask the user for an existing account.
4. Read commands accept `--count`, `--limit/-n`, `--page/-p`, `--offset`, `--table/-t` so large collections do not flood the context.
5. Bulk rewrites (e.g. reorganising bookmarks) have no undo: run `bookmarks-export --file backup.html` first, show the user the plan, then apply.

## Commands

```
Orto CLI — tools for scripts and agents
Usage:
  # Interactive TUI & Quick Commands
  node cli.js                                          # launch interactive TUI
  node cli.js <notes|tasks|projects|calendar|bookmarks|secrets|garden|trash|...>
  node cli.js tui [--freenet | --mode server|freenet] [--theme dark|light] [--ascii] [--no-mouse]   # explicit TUI launch
  node cli.js q "Quick note or #tags" [--task] [--due tomorrow] [--priority high] [--json]
  node cli.js find <query> [--limit 25] [--json]       # fuzzy search across all collections
  node cli.js edit <soul-or-title>                     # open note, task or post in $EDITOR
  node cli.js copy <secret-name-or-soul> [--json]      # copy secret to clipboard without printing it
  node cli.js status [--json]                          # Garden health, overdue tasks & today summary

  # Account
  node cli.js register [--user <user> --pass <pass>]   # create the account on the server (if registration is open)
  node cli.js identity [--user <user> --pass <pass>]   # check login, print username + server

  # File storage (encrypted client-side unless --plain)
  node cli.js file-upload   [--user <user> --pass <pass>] --file <path> [--plain] [--folder <a/b>] [--album <name>] [--playlist <name>]   # above 4 MB: encrypted chunks, playable while streaming
  node cli.js file-list     [--user <user> --pass <pass>] [--folder <a/b>] [--album <name>] [--playlist <name>] [--table]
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
  # Attach a file to a note: file-upload it, then put `[name](#orto-file=<id>)` (or `![name](#orto-file=<id>)` for an image) in the body; the web app shows it
  # Link notes to each other with `[[Note Title]]` or `[[Note Title|Label]]` in the body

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

  # Feeds: follow RSS/Atom (list encrypted; articles fetched live through the server, never stored)
  node cli.js feed-add    [--user <user> --pass <pass>] --url <feed or site url> [--title <t>] [--folder <path>] [--no-check]   # a site address finds its feed
  node cli.js feed-list   [--user <user> --pass <pass>] [--table] [--count]
  node cli.js feed-read   [--user <user> --pass <pass>] (--soul <soul> | --url <feed url>) [-n <limit> -p <page>] [--table]   # --url works without following
  node cli.js feed-delete [--user <user> --pass <pass>] (--soul <soul> | --url <feed url>)
  node cli.js feed-import [--user <user> --pass <pass>] --file <subscriptions.opml>
  node cli.js feed-export [--user <user> --pass <pass>] [--file <out.opml>]

  # Account, backup, sharing
  node cli.js password-change [--user <user> --pass <pass>] --new <new password>   # re-encrypts everything; export first
  node cli.js 2fa [--user <user> --pass <pass>] [--otp <code>] --action <status|setup|enable|disable> [--code <code>]   # two-factor sign-in: setup, then enable --code from your authenticator
  node cli.js export [--user <user> --pass <pass>] --out <backup.json> [--no-files]   # plaintext of everything: store safely
  node cli.js import [--user <user> --pass <pass>] --file <backup.json>
  node cli.js share-note   [--user <user> --pass <pass>] --soul <soul>    # prints a public link; key is in the #fragment
  node cli.js share-file   [--user <user> --pass <pass>] --id <id>
  node cli.js share-list | share-revoke --id <id>  [--user <user> --pass <pass>]
  node cli.js share-read   --url <link> [--out <path>]                      # no login needed

  # Shared spaces (notes, tasks, events, files shared with other Orto users; add --space <id> or ORTO_SPACE=<id> to ANY command to work inside one)
  node cli.js space-list | space-create --name <name>  [--user <user> --pass <pass>]
  node cli.js space-invite --id <id> --to <user> [--role editor|viewer] | space-accept --id <id> | space-leave --id <id>
  node cli.js space-members --id <id> | space-role --id <id> --to <user> --role <role> | space-remove --id <id> --to <user>   # remove rotates the key
  node cli.js space-link --id <id> [--role editor|viewer] | space-links --id <id> | space-unlink --id <id> --token <t> | space-join --url <link>
  node cli.js space-copy --id <id> --coll <vault|tasks|calendar|files|...> --soul <soul> | space-delete --id <id>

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

Credentials & Backend:
  Flags:     --user <user> --pass <pass> (or -u <user>), --freenet / --mode freenet, --key <64hex|file>, --viso-seed <64hex|file>, --persona-index <n>, --delegation <json|file>, --freenet-node <ws-url>, --freenet-store <path>, --offline
  Env vars:  ORTO_USER and ORTO_PASS (or ORTO_USERNAME / ORTO_PASSWORD), ORTO_OTP (or --otp) for an account with two-factor sign-in, ORTO_MODE, ORTO_FREENET_KEY, ORTO_VISO_SEED, ORTO_VISO_INDEX, ORTO_FREENET_DELEGATION, ORTO_FREENET_NODE, ORTO_FREENET_STORE
  Files:     .env in skill directory or current working directory (or --env <path>)
```

## MCP (clients without a shell)

This skill needs a shell. For Claude Desktop and other MCP clients run the local MCP server instead: `npx -y -p github:scobru/orto orto-mcp` with `ORTO_SERVER`, `ORTO_USER`, `ORTO_PASS` in its environment (on Windows put `cmd /c` before `npx`; with `claude mcp add` pass `-s user` to have it in every folder; same data and encryption as the CLI; `ORTO_MCP_READONLY=1` for read-only, `ORTO_MCP_SECRETS=1` to expose secrets). Tool names mirror the commands above (`note_write`, `task_update`, `feed_read`, `file_read`, `share_note`, `space_invite`, `delete`, ...); `README.md` lists them all.

## SDK

```js
import Orto from './orto.js';
const os = new Orto({ server });
await os.login(user, pass);                       // { create: true } registers
await os.writeVaultNote({ title, body, cat });
await os.readTasks({ status: 'todo' });
await os.uploadFile(bytes, 'name.ext');           // encrypted client-side, small files
await os.uploadFileChunked(blobOrBytes, 'movie.mp4', { folder: 'Videos' });  // big files: encrypted 1 MiB chunks, constant memory, playable while streaming
await os.readFileRange(id, 0, 65536);             // only the chunks that cover these bytes
await os.moveFile(id, { playlist: 'Road trip' }); // folder (a/b), album (photos) or playlist (media); '' clears
await os.publishBlogPost({ title, content, tags });
```
Files can be organised with a `folder` (nests with `/`), an `album` (Photos view) or a `playlist` (Media view): names kept inside the encrypted index entry, so the server learns nothing; `fileGroups()`, `addFileGroup(kind, name)`, `renameFileGroup(kind, from, to)` manage empty ones. The web app's *Media* section plays music and video from files uploaded in chunks. Sharing, export/import and `changePassword` are in `llm.txt` too; server backup is `node server.js backup <folder>`. Full method list: `llm.txt`. Live updates: `os.onVaultNote/onTask/...(cb)` (server-sent events); call `os.close()` to end the stream before exiting.

## Public blog

Posts are plaintext. Anyone can read `GET <server>/api/u/<username>/posts` or open `<server>/blog/<username>`. Do not publish secrets there.
