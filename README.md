# fastmail-jmap-mcp

An MCP server that gives Claude access to **several Fastmail accounts at once**: mail and labels over JMAP, calendars over CalDAV.

- **Phase 1 (this):** runs locally over stdio for Claude Code or Claude Desktop.
- **Phase 2:** the same binary runs as an HTTP server on a Raspberry Pi. See [docs/PHASE2.md](docs/PHASE2.md).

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

Keep secrets out of the config file. A secret can be any of these:

```jsonc
"token": "fmu1-…"                                    // literal (testing only)
"token": { "env": "FASTMAIL_PERSONAL_TOKEN" }         // environment variable
"token": { "command": "security find-generic-password -s fastmail-mcp -a personal-token -w" }  // any command's stdout
```

To store secrets in the macOS Keychain, run these. Each one prompts for the value, so it never lands in your shell history.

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

The tests run offline. They exercise every mail tool against a mock JMAP server, and check iCalendar parsing and recurrence expansion (including DST and moved occurrences) and the reminder (VTODO) handling: due dates, alerts, priority, and completing a repeating reminder. They do not cover the live CalDAV round-trip; use `npm run check` against a real account for that.

## Notes and limits

- One-off events are stored in UTC. Recurring events are stored with a `TZID` so they follow daylight-saving changes. Naive times such as `2026-12-01T14:00` are read in `timezone` from the config, or the system zone if that isn't set.
- `update_event` and `delete_event` act on the **whole series** of a recurring event. Single-occurrence edits are not supported yet.
- `create_event` doesn't invite attendees. If you edit or delete an event that has attendees and you're the organizer, Fastmail may email them.
- Completing a repeating reminder works like Apple Reminders: a completed copy of this occurrence is saved, and the reminder moves on to its next due date. Changes to a repeating reminder apply to the series.
- Reminders can't be moved between lists, and Apple-only features of iCloud reminders (tags, sections, subtasks, images) don't exist on CalDAV lists.
- Attachments are listed with their `blobId`, but there is no download or attach tool yet.

## Unsubscribe helper

`dist/unsub.js` is a separate command, not an MCP tool. Run it from Terminal on the Mac so it can read the Keychain. Both commands are dry runs unless you add `--apply`.

| Command | What it does |
|---|---|
| `npm run unsub:scan` | Scans the Inbox, finds every sender that sends list mail (has a `List-Unsubscribe` header), and tags the newest message from each with **Consider unsubscribing**. It skips senders already in Consider unsubscribing, unsubscribe, Unsubscribed or Unsubscribe manual, and mail with a protected label (receipts, statements, account notices). It writes a report to `unsub-scan-<date>.tsv`. |
| `npm run unsub:process` | For each message you labeled **unsubscribe**: if the sender supports RFC 8058 one-click unsubscribe and the message passed DKIM, it POSTs the unsubscribe and relabels the message **Unsubscribed**. Anything else (mailto only, web page only, no DKIM pass, POST failed) goes to **Unsubscribe manual** for you. It never sends email. |

Pass flags after `--`, e.g. `npm run unsub:scan -- --apply` or `npm run unsub:process -- --account professional --apply`.
