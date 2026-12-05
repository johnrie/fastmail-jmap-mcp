#!/usr/bin/env node
import { createServer, type IncomingMessage } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AccountRegistry } from "./accounts.js";
import { configPath, loadConfig, type Config } from "./config.js";
import { registerCalendarTools } from "./tools/calendar.js";
import { registerMailTools } from "./tools/mail.js";
import { isReminderList, listName, registerReminderTools } from "./tools/reminders.js";

const log = (...a: unknown[]) => console.error("[fastmail-mcp]", ...a); // stdout is the MCP channel in stdio mode

function buildServer(cfg: Config, reg: AccountRegistry): McpServer {
  const server = new McpServer(
    { name: "fastmail-jmap-mcp", version: "0.1.0" },
    {
      instructions:
        `Fastmail access for ${reg.names().length} account(s): ${reg.names().join(", ")} (default "${reg.defaultName}"). ` +
        "Every tool takes an optional `account`. Apple Reminders lists stored on these accounts are read and changed with the *_reminder tools, live, no Mac needed. Mailboxes and labels are the same thing in Fastmail; refer to them by role " +
        '("inbox", "archive", "trash"), full path or id. Prefer save_draft over send_email unless the user explicitly asks to send.',
    },
  );
  registerMailTools(server, reg);
  if (reg.all().some((a) => a.calendarsEnabled)) {
    const tz = cfg.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    registerCalendarTools(server, reg, tz);
    registerReminderTools(server, reg, tz);
  }
  return server;
}

async function check(reg: AccountRegistry) {
  let failed = false;
  for (const a of reg.all()) {
    try {
      const s = await a.jmap.getSession();
      const mbs = await a.mailboxes(true);
      const inbox = mbs.find((m) => m.role === "inbox");
      const caps = Object.keys(s.primaryAccounts).map((c) => c.replace(/^urn:ietf:params:jmap:|^https:\/\/www\.fastmail\.com\/dev\//, ""));
      console.log(`✓ ${a.name} (${s.username}) — ${mbs.length} mailboxes, inbox unread ${inbox?.unreadEmails ?? "?"}; scopes: ${caps.join(", ")}`);
      if (a.calendarsEnabled) {
        const cals = await (await a.caldav()).fetchCalendars();
        const name = (c: (typeof cals)[number]) => (typeof c.displayName === "string" ? c.displayName : c.url);
        const lists = cals.filter(isReminderList);
        console.log(`  ✓ CalDAV — ${cals.length - lists.length} calendars: ${cals.filter((c) => !isReminderList(c)).map(name).join(", ")}`);
        console.log(`  ✓ Reminders — ${lists.length} lists${lists.length ? `: ${lists.map(listName).join(", ")}` : " (turn on Reminders for this account in Apple's Internet Accounts)"}`);
      } else {
        console.log("  – calendars not configured (no appPassword)");
      }
    } catch (e) {
      failed = true;
      console.log(`✗ ${a.name}: ${(e as Error).message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

function bearerOk(req: IncomingMessage, expected: string): boolean {
  const got = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  // Hash both sides so lengths match for timingSafeEqual.
  const h = (s: string) => createHash("sha256").update(s).digest();
  return got.length > 0 && timingSafeEqual(h(got), h(expected));
}

async function serveHttp(cfg: Config, reg: AccountRegistry) {
  const token = process.env.MCP_HTTP_TOKEN;
  if (!token || token.length < 32) {
    throw new Error("HTTP mode requires MCP_HTTP_TOKEN (at least 32 chars; e.g. `openssl rand -hex 32`).");
  }
  const host = process.env.MCP_HTTP_HOST ?? "127.0.0.1";
  const port = Number(process.env.MCP_HTTP_PORT ?? 3333);

  const http = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      return;
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (!bearerOk(req, token)) {
      log(`401 from ${req.socket.remoteAddress}`);
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (req.method !== "POST") {
      // Stateless server: no SSE stream / sessions to resume.
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 4 * 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(c);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const server = buildServer(cfg, reg);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      log("request error", e);
      if (!res.headersSent) res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "bad request" }));
    }
  });
  http.listen(port, host, () => log(`HTTP MCP listening on http://${host}:${port}/mcp`));
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const cfg = loadConfig();
  const reg = new AccountRegistry(cfg);
  log(`config ${configPath()}; accounts: ${reg.names().join(", ")}`);

  if (args.has("--check")) return check(reg);
  if (args.has("--http") || process.env.MCP_TRANSPORT === "http") return serveHttp(cfg, reg);

  const server = buildServer(cfg, reg);
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  log(e instanceof Error ? e.message : e);
  process.exit(1);
});
