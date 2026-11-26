// Read-only live smoke test against the default account, or the one named as the first argument. Prints counts only, no message content.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
const client = new Client({ name: "live-smoke", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], stderr: "ignore" }));
const account = process.argv[2]; // optional: node test/live-smoke.mjs professional
const call = async (name, args = {}) => {
  const t0 = Date.now(); const r = await client.callTool({ name, arguments: account && name !== "list_accounts" ? { account, ...args } : args });
  return { ms: Date.now() - t0, err: r.isError ? r.content[0].text : undefined, json: r.isError ? undefined : JSON.parse(r.content[0].text) };
};
let r = await call("list_accounts"); console.log("list_accounts:", r.err ?? r.json.map((a) => `${a.account} readOnly=${a.readOnly} calendars=${a.calendars}`).join("; "));
r = await call("list_mailboxes"); console.log(`list_mailboxes: ${r.err ?? `${r.json.length} mailboxes, roles: ${r.json.filter((m) => m.role).map((m) => m.role).join(", ")}`} (${r.ms}ms)`);
r = await call("search_emails", { mailbox: "inbox", unread: true, limit: 5 }); console.log(`search unread inbox: ${r.err ?? `total=${r.json.total}, returned=${r.json.returned}`} (${r.ms}ms)`);
const first = r.json?.emails?.[0];
r = await call("search_emails", { text: "invoice", after: "2026-01-01", limit: 3 }); console.log(`search text+date: ${r.err ?? `total=${r.json.total}`} (${r.ms}ms)`);
if (first) {
  r = await call("get_email", { ids: [first.id] }); const e = r.json?.emails?.[0];
  console.log(`get_email: ${r.err ?? `body ${e.body.length} chars, ${e.attachments.length} attachments, labels=${e.labels.length}`} (${r.ms}ms)`);
  r = await call("get_thread", { threadId: first.threadId }); console.log(`get_thread: ${r.err ?? `${r.json.emails.length} emails`} (${r.ms}ms)`);
  r = await call("update_emails", { ids: [first.id], markRead: true }); console.log(`write blocked: ${r.err ? "yes — " + r.err : "NO (unexpected)"}`);
}
r = await call("list_calendars"); console.log(`list_calendars: ${r.err ?? r.json.length}`);
r = await call("list_events", { limit: 500 }); console.log(`list_events next 14 days: ${r.err ?? `${r.json.count} occurrences, ${r.json.events.filter((e) => e.recurring).length} recurring, ${r.json.events.filter((e) => e.allDay).length} all-day, tz=${r.json.timezone}`} (${r.ms}ms)`);
r = await call("list_events", { start: "2026-01-01", end: "2026-12-31", query: "birthday", limit: 500 }); console.log(`list_events 2026 "birthday": ${r.err ?? r.json.count} (${r.ms}ms)`);
r = await call("create_event", { summary: "x", start: "2026-12-01" }); console.log(`calendar write blocked: ${r.err ? "yes" : "NO (unexpected)"}`);
await client.close();
