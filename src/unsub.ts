#!/usr/bin/env node
/**
 * Unsubscribe helper for Fastmail.
 *
 *   node dist/unsub.js scan    [--account personal] [--apply]
 *     Scans the Inbox, groups mail by sender, and for every sender that sends
 *     list mail (has a List-Unsubscribe header) tags the NEWEST such message with
 *     "Consider unsubscribing". Senders already tagged, queued or done are skipped,
 *     as is mail carrying a protected label. Dry run unless --apply.
 *
 *   node dist/unsub.js process [--account personal] [--apply]
 *     For each message in the "unsubscribe" label:
 *       - RFC 8058 one-click (List-Unsubscribe-Post + https URL) and DKIM pass
 *           → POSTs the unsubscribe, moves the tag to "Unsubscribed"
 *       - anything else (mailto only, web page, no DKIM pass, POST failed)
 *           → moves the tag to "Unsubscribe manual" for you to handle
 *     Never sends email. Dry run unless --apply.
 */
import { writeFileSync } from "node:fs";
import { AccountRegistry, type Account } from "./accounts.js";
import { loadConfig } from "./config.js";
import { CAP, JmapClient } from "./jmap.js";

const LABEL = {
  consider: "Consider unsubscribing",
  queue: "unsubscribe",
  done: "Unsubscribed",
  manual: "Unsubscribe manual",
};

/** Mail carrying any of these labels (or sub-labels) is never treated as marketing. */
const PROTECTED_PREFIXES = [
  "Online/Account Notices",
  "Receipts",
  "Retail/Receipts & Records",
  "Finance/Statements",
  "Finance/Payment Alerts",
];

const PROPS = [
  "id", "from", "subject", "receivedAt", "mailboxIds",
  "header:List-Unsubscribe:asURLs",
  "header:List-Unsubscribe-Post:asText",
  "header:Authentication-Results:asText",
];

const log = (...a: unknown[]) => console.error(...a);

function args() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const apply = argv.includes("--apply");
  const i = argv.indexOf("--account");
  const account = i >= 0 ? argv[i + 1] : undefined;
  return { cmd, apply, account };
}

async function ensureLabel(acct: Account, path: string, apply: boolean): Promise<string | undefined> {
  const hit = (await acct.mailboxes(true)).find((m) => m.path === path);
  if (hit) return hit.id;
  if (!apply) {
    log(`(would create label "${path}")`);
    return undefined;
  }
  const accountId = await acct.mailAccountId();
  const r = await acct.jmap.request([CAP.mail], [["Mailbox/set", { accountId, create: { n: { name: path, parentId: null } } }, "c"]]);
  acct.invalidateMailboxes();
  return JmapClient.pick(r, "c").created.n.id as string;
}

async function getEmails(acct: Account, ids: string[]): Promise<any[]> {
  const accountId = await acct.mailAccountId();
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const r = await acct.jmap.request([CAP.mail], [["Email/get", { accountId, ids: ids.slice(i, i + 500), properties: PROPS }, "g"]]);
    out.push(...JmapClient.pick(r, "g").list);
  }
  return out;
}

async function queryAll(acct: Account, filter: Record<string, unknown>): Promise<string[]> {
  const accountId = await acct.mailAccountId();
  const ids: string[] = [];
  for (let position = 0; ; position += 1000) {
    const r = await acct.jmap.request([CAP.mail], [
      ["Email/query", { accountId, filter, sort: [{ property: "receivedAt", isAscending: false }], position, limit: 1000 }, "q"],
    ]);
    const q = JmapClient.pick(r, "q");
    ids.push(...q.ids);
    if (q.ids.length < 1000) break;
  }
  return ids;
}

async function setLabels(acct: Account, ids: string[], add: string[], remove: string[]) {
  const accountId = await acct.mailAccountId();
  for (let i = 0; i < ids.length; i += 200) {
    const update: Record<string, Record<string, boolean | null>> = {};
    for (const id of ids.slice(i, i + 200)) {
      const patch: Record<string, boolean | null> = {};
      for (const m of add) patch[`mailboxIds/${m}`] = true;
      for (const m of remove) patch[`mailboxIds/${m}`] = null;
      update[id] = patch;
    }
    await acct.jmap.request([CAP.mail], [["Email/set", { accountId, update }, "s"]]);
  }
}

const sender = (e: any): string => (e.from?.[0]?.email ?? "").toLowerCase();
const hasListUnsub = (e: any): boolean => Array.isArray(e["header:List-Unsubscribe:asURLs"]) && e["header:List-Unsubscribe:asURLs"].length > 0;

async function scan(acct: Account, apply: boolean) {
  const mbs = await acct.mailboxes(true);
  const pathById = new Map(mbs.map((m) => [m.id, m.path]));
  const isProtected = (e: any) =>
    Object.keys(e.mailboxIds ?? {}).some((id) => {
      const p = pathById.get(id) ?? "";
      return PROTECTED_PREFIXES.some((pre) => p === pre || p.startsWith(pre + "/"));
    });

  // Senders already handled anywhere in the account (tagged, queued, done, manual).
  const handled = new Set<string>();
  for (const name of Object.values(LABEL)) {
    const mb = mbs.find((m) => m.path === name);
    if (!mb) continue;
    for (const e of await getEmails(acct, await queryAll(acct, { inMailbox: mb.id }))) handled.add(sender(e));
  }

  const inbox = mbs.find((m) => m.role === "inbox")!;
  log(`Reading ${inbox.totalEmails} inbox messages…`);
  const emails = await getEmails(acct, await queryAll(acct, { inMailbox: inbox.id }));

  // Newest qualifying message per sender (query is newest-first).
  const pick = new Map<string, { e: any; count: number }>();
  for (const e of emails) {
    const s = sender(e);
    if (!s || handled.has(s) || !hasListUnsub(e) || isProtected(e)) continue;
    const cur = pick.get(s);
    if (cur) cur.count++;
    else pick.set(s, { e, count: 1 });
  }

  const rows = [...pick.entries()].sort((a, b) => b[1].count - a[1].count);
  const report = ["count\tsender\tname\tnewest\tsubject", ...rows.map(([s, { e, count }]) =>
    [count, s, e.from?.[0]?.name ?? "", e.receivedAt.slice(0, 10), (e.subject ?? "").replace(/\s+/g, " ")].join("\t"))];
  const reportPath = `unsub-scan-${new Date().toISOString().slice(0, 10)}.tsv`;
  writeFileSync(reportPath, report.join("\n") + "\n");
  log(`${rows.length} new marketing senders (skipped ${handled.size} already handled). Report: ${reportPath}`);

  if (!apply) return log("Dry run. Re-run with --apply to tag them.");
  const consider = await ensureLabel(acct, LABEL.consider, true);
  await setLabels(acct, rows.map(([, v]) => v.e.id), [consider!], []);
  log(`Tagged ${rows.length} messages with "${LABEL.consider}".`);
}

function dkimPass(e: any): boolean {
  return /\bdkim=pass\b/i.test(e["header:Authentication-Results:asText"] ?? "");
}

async function oneClick(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "fastmail-jmap-mcp-unsub/0.1" },
      body: "List-Unsubscribe=One-Click",
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

async function processQueue(acct: Account, apply: boolean) {
  const queueId = await ensureLabel(acct, LABEL.queue, false);
  if (!queueId) return log(`No "${LABEL.queue}" label; nothing to do.`);
  const doneId = await ensureLabel(acct, LABEL.done, apply);
  const manualId = await ensureLabel(acct, LABEL.manual, apply);
  const considerId = (await acct.mailboxes()).find((m) => m.path === LABEL.consider)?.id;

  const emails = await getEmails(acct, await queryAll(acct, { inMailbox: queueId }));
  log(`${emails.length} message(s) in "${LABEL.queue}".`);
  const seen = new Set<string>();
  const done: string[] = [];
  const manual: string[] = [];

  for (const e of emails) {
    const s = sender(e);
    const urls: string[] = e["header:List-Unsubscribe:asURLs"] ?? [];
    const https = urls.find((u) => /^https:\/\//i.test(u));
    const isOneClick = /List-Unsubscribe=One-Click/i.test(e["header:List-Unsubscribe-Post:asText"] ?? "");
    let ok = false;
    let why: string;
    if (seen.has(s)) {
      ok = true;
      why = "same sender already handled this run";
    } else if (!https || !isOneClick) {
      why = urls.length ? `no one-click (${urls.map((u) => u.split(":")[0]).join(", ")})` : "no List-Unsubscribe header";
    } else if (!dkimPass(e)) {
      why = "DKIM did not pass; not trusting the header";
    } else if (!apply) {
      ok = true;
      why = "would POST one-click unsubscribe";
    } else {
      ok = await oneClick(https);
      why = ok ? "one-click unsubscribe accepted" : "one-click POST failed";
    }
    if (ok) seen.add(s);
    (ok ? done : manual).push(e.id);
    console.log(`${ok ? "✓" : "→ manual"}\t${s}\t${why}`);
  }

  if (!apply) return log(`Dry run: ${done.length} one-click, ${manual.length} manual. Re-run with --apply.`);
  const strip = [queueId, ...(considerId ? [considerId] : [])];
  if (done.length) await setLabels(acct, done, [doneId!], strip);
  if (manual.length) await setLabels(acct, manual, [manualId!], strip);
  log(`Unsubscribed ${done.length}; ${manual.length} need you ("${LABEL.manual}").`);
}

async function main() {
  const { cmd, apply, account } = args();
  const acct = new AccountRegistry(loadConfig()).get(account);
  if (apply) acct.assertWritable("change labels");
  if (cmd === "scan") return scan(acct, apply);
  if (cmd === "process") return processQueue(acct, apply);
  log("Usage: node dist/unsub.js scan|process [--account NAME] [--apply]");
  process.exit(2);
}

main().catch((e) => {
  log(`✗ ${(e as Error).message}`);
  process.exit(1);
});
