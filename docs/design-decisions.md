# Design decisions

Giving an AI assistant access to your mailbox makes it a new kind of user on your accounts: one that acts quickly, acts often, and can be talked into things. This server is built around one question: **how much should the model be allowed to do, and who decides?** The answer it gives is that you decide, account by account, and the defaults are the least risky setting.

This page explains the choices behind that answer and the trade-offs they make.

## 1. Safe by default

| Action | Default | Why |
|---|---|---|
| Read mail, calendars, and reminders | On | Reading is the point of the tool, and it changes nothing. |
| Save a draft | On | It's the most useful write, and it's fully reversible: a person still reviews it and presses Send. |
| Send email | **Off** (`allowSend`) | A sent email can't be taken back, and it speaks for you. |
| Permanently delete mail | **Off** (`allowPermanentDelete`) | Deletes go to Trash, where they can be recovered. |
| Delete a system mailbox (Inbox, Sent, Trash, and so on) | Never | No configuration enables it. |

The guards are enforced in the server's code, not left to the model's judgment. Tool descriptions do steer the model ("Prefer save_draft unless the user has clearly asked to send"), but a refusal comes from the server, whatever the prompt says. Every tool also carries MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), so a client can ask for confirmation before a destructive call.

## 2. Permissions per account, not per server

People rarely trust every mailbox equally. You might let the assistant manage your own inbox, keep a shared family account read-only, and allow drafts but never sends on a work account. So every permission is set per account, and they layer:

- `readOnly` refuses every write on that account: mail, labels, drafts, sends, calendars, and reminders.
- `calendarReadOnly` refuses calendar and reminder writes while still allowing mail writes.
- `allowSend` and `allowPermanentDelete` are opt-ins on top of a writable account.

`list_accounts` reports each account's effective permissions, so the model knows what it may do before it tries rather than learning from errors. For defense in depth, the Fastmail API token itself can be scoped down too: a read-only token guards the account even if the config is wrong.

## 3. Secrets never live in the config file

A config file gets copied, backed up, and pasted into bug reports, so it shouldn't hold credentials. Each token or app password can instead be:

- read from an **environment variable**, or
- the output of a **command**, which works with the macOS Keychain, `pass`, the 1Password CLI, `systemd-creds`, and similar tools.

A literal value still works, for testing only. Secrets are fetched only when first needed and kept only in memory. A failed lookup isn't cached, so fixing a Keychain entry doesn't need a restart. The config is checked against a schema at startup, and `npm run check` verifies every account's token, scopes, mailboxes, and CalDAV login before you rely on it.

## 4. Local first; remote is opt-in

By default the server runs over stdio on your own machine, so nothing listens on the network. HTTP mode is there for running one shared instance on a home server, and it's locked down from the start:

- It binds to `localhost` unless told otherwise.
- Every request needs a bearer token of at least 32 characters, compared in constant time.
- The recommended path is private, over Tailscale, with the service sandboxed by systemd (`DynamicUser`, read-only filesystem, no privileges) and secrets stored as encrypted systemd credentials.

Clients that connect from the public internet, such as claude.ai custom connectors, need OAuth. The server doesn't try to be an identity provider; it expects an OAuth-capable proxy or identity provider in front. See [remote-deployment.md](remote-deployment.md).

## 5. Use the protocol where the data is

Mail goes over **JMAP**, Fastmail's modern API, which batches calls and handles labels natively. Calendars go over **CalDAV**, because Fastmail API tokens don't expose calendars yet. Apple Reminders lists come along for free: Apple stores them on Fastmail as CalDAV task lists, which Fastmail's own web app doesn't show. Two protocols mean two credentials, but each account can turn calendars on or off by adding or leaving out its app password.

## 6. Tests prove the guards, not just the features

The offline test suite runs every mail tool against a mock JMAP server. Alongside the happy paths, it checks that the safety rules hold: permanent delete is blocked by default, a read-only account refuses writes, system mailboxes can't be deleted, sending is blocked without `allowSend`, and `calendarReadOnly` blocks calendar writes while still allowing mail. Live smoke tests are separate and opt-in, and they never print message content.

## What's next

These are known gaps, roughly in priority order:

- An **audit log** of every write-tool call (tool, account, and target ids), so you can see what the assistant did and when.
- **Rate limiting**, with a lockout after repeated failed logins in HTTP mode.
- **Token rotation**, and a separate token for each client device.
- Editing a **single occurrence** of a recurring event, and downloading or attaching **attachments**.
