# fastmail-jmap-mcp

[![Tests](https://github.com/johnrie/fastmail-jmap-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/johnrie/fastmail-jmap-mcp/actions/workflows/test.yml)

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives Claude (or any MCP client) access to **several Fastmail accounts at once**: mail and labels over JMAP, and calendars and Apple Reminders lists over CalDAV.

It runs in two modes:

- **Local (stdio):** for Claude Code or Claude Desktop on the same machine. This is the default.
- **Remote (HTTP):** a bearer-token-protected Streamable HTTP endpoint for running on a server or home lab. See [docs/remote-deployment.md](docs/remote-deployment.md).

Sending email is off by default, and every account can be made read-only, so you can decide how much the model is allowed to do. [Design decisions](docs/design-decisions.md) explains why it works this way.

## Requirements

- Node.js 20 or later
- A Fastmail account (any plan with API access)

## Tools

Every tool takes an optional `account`. If you leave it out, the `defaultAccount` is used.

| Area | Tools |
|---|---|
| Accounts | `list_accounts` |
| Mail | `search_emails`, `get_email`, `get_thread`, `update_emails` (read/unread, flag, add/remove labels, move), `delete_emails` (Trash; permanent only if allowed) |
| Labels / mailboxes | `list_mailboxes`, `create_mailbox`, `update_mailbox` (rename/move), `delete_mailbox` |
| Compose | `list_identities`, `save_draft`, `send_email` (only works when `allowSend` is on) |
| Calendars | `list_calendars`, `list_events` (expands recurring events), `create_event`, `update_event`, `delete_event` |
| Reminders | `list_reminder_lists`, `list_reminders`, `create_reminder`, `update_reminder`, `complete_reminder`, `delete_reminder` |

**Reminders** are Apple Reminders lists stored on Fastmail. When a Fastmail account is added to Apple's Internet Accounts with Reminders turned on, Apple keeps that account's lists on Fastmail as task-only CalDAV collections (VTODO). Fastmail's web app doesn't show them, but these tools read and change them directly, and your devices pick the changes up at their next sync. They use the same app password as calendars.

You can refer to a mailbox or label by its role (`inbox`, `archive`, `trash`, `junk`, `sent`, `drafts`), its full path (`Work/Clients`), a unique name, or its id. In Fastmail, labels and folders are the same JMAP object: adding a label means adding a mailbox to the email's `mailboxIds`.

## Credentials

Each account needs:

1. **An API token**, for mail. In Fastmail, go to **Settings → Privacy & Security → Manage API tokens → New API token** and choose **JMAP**. Grant these scopes:
   - **Email**. Turn off read-only if you want to change anything.
   - **Email submission**. Needed for `send_email` and `list_identities`. Drafts work without it.
2. **An app password with CalDAV access**, for calendars. This is optional. Go to **Settings → Privacy & Security → App passwords → New app password** and choose access **Calendars (CalDAV)**. Fastmail API tokens don't expose calendars yet, which is why calendars go over CalDAV.

Keep secrets out of the config file. A secret can be any of these (the `command` form works with the macOS Keychain, `pass`, the 1Password CLI, `systemd-creds` and similar tools):

```jsonc
"token": "fmu1-…"                                    // literal (testing only)
"token": { "env": "FASTMAIL_PERSONAL_TOKEN" }         // environment variable
"token": { "command": "security find-generic-password -s fastmail-mcp -a personal-token -w" }  // any command's stdout
```

For example, to store secrets in the macOS Keychain, run these. Each one prompts for the value, so it never lands in your shell history.

```bash
security add-generic-password -s fastmail-mcp -a personal-token -w
```

```bash
security add-generic-password -s fastmail-mcp -a personal-caldav -w
```

## Safety switches (per account)

| Setting | Default | Effect |
|---|---|---|
| `readOnly` | `false` | Refuses every write: flags, moves, drafts, sends and calendar edits |
| `calendarReadOnly` | `false` | Refuses calendar and reminder writes (create, update, complete, delete) while still allowing mail writes |
| `allowSend` | `false` | `send_email` refuses unless this is `true`. `save_draft` always works. |
| `allowPermanentDelete` | `false` | `delete_emails` can only move mail to Trash |

## Setup

```bash
npm install && npm run build
```

```bash
mkdir -p ~/.config/fastmail-mcp && cp config.example.json ~/.config/fastmail-mcp/config.json
```

Edit `~/.config/fastmail-mcp/config.json`. Then run the check, which verifies every account's token, scopes, mailboxes and CalDAV login:

```bash
npm run check
```

To use a different config location, set `FASTMAIL_MCP_CONFIG=/path/to/config.json`.

### Register with Claude Code

```bash
claude mcp add --scope user fastmail -- node "$(pwd)/dist/index.js"
```

### Register with Claude Desktop

Add this to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "fastmail": { "command": "node", "args": ["/absolute/path/to/fastmail-jmap-mcp/dist/index.js"] }
  }
}
```

## Tests

```bash
npm test
```

The tests run offline. They exercise every mail tool against a mock JMAP server, and check iCalendar parsing and recurrence expansion (including DST and moved occurrences) and the reminder (VTODO) handling: due dates, alerts, priority, and completing a repeating reminder. They do not cover the live round-trip; for that, run `npm run check` against a real account, then optionally:

```bash
node test/live-smoke.mjs [account]         # read-only: counts only, never prints message content
node test/live-write-smoke.mjs [account]   # creates a temporary label and draft, then cleans up
```

## Notes and limits

- One-off events are stored in UTC. Recurring events are stored with a `TZID` so they follow daylight-saving changes. Naive times such as `2026-12-01T14:00` are read in `timezone` from the config, or the system zone if that isn't set.
- `update_event` and `delete_event` act on the **whole series** of a recurring event. Single-occurrence edits are not supported yet.
- `create_event` doesn't invite attendees. If you edit or delete an event that has attendees and you're the organizer, Fastmail may email them.
- Completing a repeating reminder works like Apple Reminders: a completed copy of this occurrence is saved, and the reminder moves on to its next due date. Changes to a repeating reminder apply to the series.
- Reminders can't be moved between lists, and Apple-only features of iCloud reminders (tags, sections, subtasks, images) don't exist on CalDAV lists.
- Attachments are listed with their `blobId`, but there is no download or attach tool yet.

## Unsubscribe helper

`dist/unsub.js` is a separate command-line tool, not an MCP tool. It uses the same config file, so run it where your secrets can be read (for example, from a terminal on the Mac that holds the Keychain entries). Both commands are dry runs unless you add `--apply`.

| Command | What it does |
|---|---|
| `npm run unsub:scan` | Scans the Inbox, finds every sender that sends list mail (has a `List-Unsubscribe` header), and tags the newest message from each with **Consider unsubscribing**. It skips senders already in Consider unsubscribing, unsubscribe, Unsubscribed or Unsubscribe manual, and mail carrying any label listed in the config's `unsub.protectedLabels` (or a sub-label of one). It writes a report to `unsub-scan-<date>.tsv`. |
| `npm run unsub:process` | For each message you labeled **unsubscribe**: if the sender supports RFC 8058 one-click unsubscribe and the message passed DKIM, it POSTs the unsubscribe and relabels the message **Unsubscribed**. Anything else (mailto only, web page only, no DKIM pass, POST failed) goes to **Unsubscribe manual** for you. It never sends email. |

Pass flags after `--`, e.g. `npm run unsub:scan -- --apply` or `npm run unsub:process -- --account work --apply`.

To keep important mail out of the scan, list its labels in the config:

```json
"unsub": { "protectedLabels": ["Receipts", "Finance/Statements"] }
```

## Contributing

Issues and pull requests are welcome. Please run `npm test` before opening a pull request, and never include real tokens, addresses or message content in issues, tests or logs.

## License

[MIT](LICENSE)
