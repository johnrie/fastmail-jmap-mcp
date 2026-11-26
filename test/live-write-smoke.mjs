// Reversible live write test. Creates a temporary label and a draft to yourself, then cleans up
// (the draft ends in Trash). Also confirms send and calendar writes are refused.
// Usage: node test/live-write-smoke.mjs [account]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const account = process.argv[2];
const client = new Client({ name: "live-write-smoke", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], stderr: "ignore" }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: account ? { account, ...args } : args });
  return { err: r.isError ? r.content[0].text : undefined, json: r.isError ? undefined : JSON.parse(r.content[0].text) };
};
const step = (label, r, expectError = false) => {
  const pass = expectError ? Boolean(r.err) : !r.err;
  console.log(`${pass ? "✓" : "✗"} ${label}${r.err ? ` — ${r.err}` : ""}`);
  if (!pass) process.exitCode = 1;
  return r;
};

const accts = (await client.callTool({ name: "list_accounts", arguments: {} })).content[0].text;
const me = JSON.parse(accts).find((a) => a.account === (account ?? JSON.parse(accts).find((x) => x.default).account));
console.log(`Account: ${me.account} (${me.email})`);

step("create label 'MCP test'", await call("create_mailbox", { name: "MCP test" }));
step("rename label to 'MCP test renamed'", await call("update_mailbox", { mailbox: "MCP test", newName: "MCP test renamed" }));
const d = step("save draft to self", await call("save_draft", { to: [me.email], subject: "MCP test draft (safe to delete)", body: "Created by fastmail-jmap-mcp live write test." }));
if (d.json) {
  step("add label to draft", await call("update_emails", { ids: [d.json.draftId], addLabels: ["MCP test renamed"], flagged: true }));
  step("move draft to Trash", await call("delete_emails", { ids: [d.json.draftId] }));
}
step("delete label", await call("delete_mailbox", { mailbox: "MCP test renamed" }));
step("send is refused", await call("send_email", { to: [me.email], subject: "should not send", body: "x" }), true);
step("calendar write is refused", await call("create_event", { summary: "should not exist", start: "2026-12-01" }), true);
step("permanent delete is refused", await call("delete_emails", { ids: ["none"], permanent: true }), true);
await client.close();
