// Offline smoke test: runs the MCP server against a mock JMAP endpoint and exercises the mail tools.
// Usage: npm run build && node test/mock-jmap.test.mjs
import { createServer } from "node:http";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const mailboxes = [
  { id: "mI", name: "Inbox", parentId: null, role: "inbox", totalEmails: 2, unreadEmails: 1 },
  { id: "mA", name: "Archive", parentId: null, role: "archive", totalEmails: 0, unreadEmails: 0 },
  { id: "mT", name: "Trash", parentId: null, role: "trash", totalEmails: 0, unreadEmails: 0 },
  { id: "mJ", name: "Spam", parentId: null, role: "junk", totalEmails: 0, unreadEmails: 0 },
  { id: "mD", name: "Drafts", parentId: null, role: "drafts", totalEmails: 0, unreadEmails: 0 },
  { id: "mS", name: "Sent", parentId: null, role: "sent", totalEmails: 0, unreadEmails: 0 },
  { id: "mW", name: "Work", parentId: null, role: null, totalEmails: 0, unreadEmails: 0 },
  { id: "mC", name: "Clients", parentId: "mW", role: null, totalEmails: 0, unreadEmails: 0 },
];
const emails = {
  e1: { id: "e1", threadId: "t1", mailboxIds: { mI: true }, keywords: {}, receivedAt: "2026-11-20T10:00:00Z",
        from: [{ name: "Alice", email: "alice@x.com" }], to: [{ name: null, email: "me@example.com" }], subject: "Lunch?",
        preview: "Want lunch", hasAttachment: false, messageId: ["<m1@x>"], references: null,
        textBody: [{ partId: "1", type: "text/html" }], bodyValues: { 1: { value: "<p>Want <b>lunch</b>?</p><br>Thu" } }, attachments: [] },
  e2: { id: "e2", threadId: "t1", mailboxIds: { mI: true, mW: true }, keywords: { $seen: true }, receivedAt: "2026-11-21T10:00:00Z",
        from: [{ name: null, email: "me@example.com" }], to: [{ email: "alice@x.com" }], subject: "Re: Lunch?", preview: "Sure",
        hasAttachment: true, messageId: ["<m2@x>"], textBody: [{ partId: "1", type: "text/plain" }], bodyValues: { 1: { value: "Sure" } },
        attachments: [{ name: "menu.pdf", type: "application/pdf", size: 1234, blobId: "b1" }] },
};
const calls = [];

function resolveRefs(args, responses) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (!k.startsWith("#")) { out[k] = v; continue; }
    const src = responses.find((r) => r[2] === v.resultOf)[1];
    out[k.slice(1)] = v.path === "/ids" ? src.ids : src.list.flatMap((x) => x.emailIds);
  }
  return out;
}

const api = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, "Bearer test-token");
  const send = (o) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(o));
  if (req.url === "/session" || req.url === "/session-nosub") {
    const base = `http://127.0.0.1:${api.address().port}`;
    return send({ apiUrl: `${base}/api`, downloadUrl: `${base}/dl/{accountId}/{blobId}`, uploadUrl: `${base}/up`, username: "me@example.com",
      state: "s1", capabilities: {}, accounts: {},
      primaryAccounts: req.url === "/session" ? { "urn:ietf:params:jmap:mail": "A1", "urn:ietf:params:jmap:submission": "A1" } : { "urn:ietf:params:jmap:mail": "A1" } });
  }
  let body = ""; for await (const c of req) body += c;
  const { using, methodCalls } = JSON.parse(body);
  assert.ok(using.includes("urn:ietf:params:jmap:core"));
  const responses = [];
  for (const [name, rawArgs, id] of methodCalls) {
    const args = resolveRefs(rawArgs, responses);
    calls.push([name, args]);
    let r;
    switch (name) {
      case "Mailbox/get": r = { list: mailboxes }; break;
      case "Email/query": r = { ids: Object.keys(emails), total: 2, position: 0 }; break;
      case "Email/get": r = { list: args.ids.filter((i) => emails[i]).map((i) => emails[i]), notFound: args.ids.filter((i) => !emails[i]) }; break;
      case "Thread/get": r = { list: [{ id: "t1", emailIds: ["e2", "e1"] }] }; break;
      case "Identity/get": r = { list: [{ id: "id1", name: "Me", email: "me@example.com" }] }; break;
      case "Email/set": r = { created: args.create ? { d: { id: "new1", threadId: "t9" } } : undefined,
                              updated: args.update ? Object.fromEntries(Object.keys(args.update).map((k) => [k, null])) : undefined,
                              destroyed: args.destroy }; break;
      case "Mailbox/set": r = { created: args.create ? { n: { id: "mNew" } } : undefined, updated: args.update, destroyed: args.destroy }; break;
      case "EmailSubmission/set": r = { created: { s: { id: "sub1" } } }; break;
      default: r = null; responses.push(["error", { type: "unknownMethod" }, id]); continue;
    }
    responses.push([name, r, id]);
  }
  send({ methodResponses: responses, sessionState: "s1" });
});
await new Promise((ok) => api.listen(0, "127.0.0.1", ok));
const port = api.address().port;

const dir = mkdtempSync(join(tmpdir(), "fmcp-"));
const cfgPath = join(dir, "config.json");
writeFileSync(cfgPath, JSON.stringify({
  defaultAccount: "personal",
  accounts: {
    personal: { email: "me@example.com", token: { env: "FM_TEST_TOKEN" }, allowSend: true, jmapSessionUrl: `http://127.0.0.1:${port}/session` },
    work: { email: "w@example.com", token: { command: "echo test-token" }, readOnly: true, jmapSessionUrl: `http://127.0.0.1:${port}/session` },
    cal: { email: "c@example.com", token: { command: "echo test-token" }, appPassword: "unused", calendarReadOnly: true, jmapSessionUrl: `http://127.0.0.1:${port}/session` },
    nosub: { email: "login@example.com", token: { command: "echo test-token" }, jmapSessionUrl: `http://127.0.0.1:${port}/session-nosub` },
  },
}));

const client = new Client({ name: "test", version: "1" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  env: { ...process.env, FASTMAIL_MCP_CONFIG: cfgPath, FM_TEST_TOKEN: "test-token" }, stderr: "ignore",
}));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return { isError: r.isError, text, json: r.isError ? undefined : JSON.parse(text) };
};
const last = (name) => calls.filter((c) => c[0] === name).at(-1)[1];
let n = 0; const ok = (msg) => console.log(`✓ ${++n} ${msg}`);

let r = await call("list_mailboxes");
assert.ok(r.json.some((m) => m.path === "Work/Clients")); ok("list_mailboxes builds nested paths");

r = await call("search_emails", { from: "alice", unread: true, limit: 5 });
assert.equal(r.json.total, 2);
assert.deepEqual(last("Email/query").filter.conditions, [{ inMailboxOtherThan: ["mJ", "mT"] }, { from: "alice" }, { notKeyword: "$seen" }]);
assert.deepEqual(r.json.emails[1].labels.sort(), ["Inbox", "Work"]); ok("search_emails filter + back-reference + labels");

r = await call("search_emails", { mailbox: "work/clients", after: "2026-11-01" });
assert.deepEqual(last("Email/query").filter.conditions[0], { inMailbox: "mC" });
assert.match(last("Email/query").filter.conditions[1].after, /^2026-11-01T\d\d:00:00Z$/); ok("mailbox path resolution + UTCDate");

r = await call("get_email", { ids: ["e1", "nope"] });
assert.equal(r.json.emails[0].body, "Want lunch?\n\nThu");
assert.deepEqual(r.json.notFound, ["nope"]); ok("get_email converts HTML body to text");

r = await call("get_thread", { threadId: "t1" });
assert.deepEqual(r.json.emails.map((e) => e.id), ["e1", "e2"]);
assert.equal(r.json.emails[1].attachments[0].name, "menu.pdf"); ok("get_thread sorted oldest first with attachments");

r = await call("update_emails", { ids: ["e1"], markRead: true, addLabels: ["Clients"], removeLabels: ["inbox"] });
assert.deepEqual(last("Email/set").update.e1, { "keywords/$seen": true, "mailboxIds/mC": true, "mailboxIds/mI": null }); ok("update_emails label patch");

r = await call("update_emails", { ids: ["e1", "e2"], moveTo: "archive" });
assert.deepEqual(last("Email/set").update.e2, { mailboxIds: { mA: true } }); ok("update_emails moveTo by role");

r = await call("delete_emails", { ids: ["e1"] });
assert.deepEqual(last("Email/set").update.e1, { mailboxIds: { mT: true } }); ok("delete_emails → Trash");

r = await call("delete_emails", { ids: ["e1"], permanent: true });
assert.ok(r.isError && /allowPermanentDelete/.test(r.text)); ok("permanent delete blocked by default");

r = await call("update_emails", { account: "work", ids: ["e1"], markRead: true });
assert.ok(r.isError && /read-only/.test(r.text)); ok("readOnly account refuses writes");

r = await call("create_mailbox", { name: "Receipts", parent: "Work" });
assert.deepEqual(last("Mailbox/set").create.n, { name: "Receipts", parentId: "mW" }); ok("create_mailbox nested");

r = await call("delete_mailbox", { mailbox: "inbox" });
assert.ok(r.isError && /system mailbox/.test(r.text)); ok("delete_mailbox refuses system mailboxes");

r = await call("save_draft", { inReplyTo: "e1", body: "Yes!" });
let em = last("Email/set").create.d;
assert.equal(em.subject, "Re: Lunch?");
assert.deepEqual(em.to, [{ name: "Alice", email: "alice@x.com" }]);
assert.deepEqual(em.inReplyTo, ["<m1@x>"]);
assert.deepEqual(em.mailboxIds, { mD: true }); ok("save_draft reply threading");

r = await call("send_email", { to: ["Bob <bob@y.com>"], subject: "Hi", body: "Hello", htmlBody: "<p>Hello</p>" });
const sub = last("EmailSubmission/set");
assert.equal(sub.create.s.identityId, "id1");
assert.deepEqual(sub.onSuccessUpdateEmail["#s"], { "mailboxIds/mD": null, "mailboxIds/mS": true, "keywords/$draft": null });
assert.ok(last("Email/set").create.d.htmlBody); ok("send_email submission + move to Sent");

r = await call("send_email", { account: "work", to: ["a@b.com"], body: "x" });
assert.ok(r.isError); ok("send blocked on account without allowSend/readOnly");

r = await call("search_emails", { account: "nope" });
assert.ok(r.isError); ok("unknown account rejected");

r = await call("create_event", { account: "cal", summary: "x", start: "2026-12-01" });
assert.ok(r.isError && /Calendars for "cal" are read-only/.test(r.text)); ok("calendarReadOnly blocks calendar writes");
r = await call("update_emails", { account: "cal", ids: ["e1"], flagged: true });
assert.ok(!r.isError); ok("calendarReadOnly still allows mail writes");

r = await call("save_draft", { account: "nosub", inReplyTo: "e1", from: "Me <alias@example.com>", body: "Hi" });
assert.ok(!r.isError, r.text);
assert.deepEqual(last("Email/set").create.d.from, [{ name: "Me", email: "alias@example.com" }]); ok("draft uses given From without sending permission");
r = await call("save_draft", { account: "nosub", to: ["a@b.com"], body: "Hi" });
assert.deepEqual(last("Email/set").create.d.from, [{ name: null, email: "login@example.com" }]); ok("draft defaults to login address without sending permission");

await client.close();
api.close();
console.log(`\nAll ${n} checks passed.`);
