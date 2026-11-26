import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Account, AccountRegistry } from "../accounts.js";
import { CAP, JmapClient } from "../jmap.js";
import { type EmailAddress, fmtAddrs, handler, htmlToText, parseAddr, toUTCDate, truncate } from "../util.js";

const SUMMARY_PROPS = [
  "id", "threadId", "mailboxIds", "keywords", "receivedAt", "from", "to", "cc", "subject", "preview", "hasAttachment", "size",
];

async function summarize(acct: Account, e: any) {
  return {
    id: e.id,
    threadId: e.threadId,
    receivedAt: e.receivedAt,
    from: fmtAddrs(e.from),
    to: fmtAddrs(e.to),
    cc: fmtAddrs(e.cc),
    subject: e.subject,
    preview: e.preview,
    unread: !e.keywords?.$seen,
    flagged: Boolean(e.keywords?.$flagged),
    answered: Boolean(e.keywords?.$answered),
    draft: Boolean(e.keywords?.$draft),
    hasAttachment: e.hasAttachment,
    labels: await acct.mailboxNames(e.mailboxIds ?? {}),
  };
}

function bodyText(e: any, maxChars: number): string {
  const parts: any[] = e.textBody ?? [];
  const text = parts
    .map((p) => {
      const v = e.bodyValues?.[p.partId]?.value ?? "";
      return p.type === "text/html" ? htmlToText(v) : v;
    })
    .join("\n\n");
  return truncate(text, maxChars);
}

async function fullEmail(acct: Account, e: any, maxChars: number) {
  return {
    ...(await summarize(acct, e)),
    sentAt: e.sentAt,
    replyTo: fmtAddrs(e.replyTo),
    bcc: fmtAddrs(e.bcc),
    messageId: e.messageId?.[0],
    body: bodyText(e, maxChars),
    attachments: (e.attachments ?? []).map((a: any) => ({
      name: a.name,
      type: a.type,
      size: a.size,
      blobId: a.blobId,
    })),
  };
}

const FULL_PROPS = [...SUMMARY_PROPS, "sentAt", "replyTo", "bcc", "messageId", "inReplyTo", "references", "textBody", "bodyValues", "attachments"];

export function registerMailTools(server: McpServer, reg: AccountRegistry) {
  const names = reg.names() as [string, ...string[]];
  const account = z
    .enum(names)
    .optional()
    .describe(`Which Fastmail account. Defaults to "${reg.defaultName}". Use list_accounts to see all.`);
  const ids = (max: number) => z.array(z.string()).min(1).max(max);

  server.registerTool(
    "list_accounts",
    {
      title: "List Fastmail accounts",
      description: "List the configured Fastmail accounts, their email addresses, and which features (send, calendars, read-only) are enabled.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    handler(async () =>
      Promise.all(reg.all().map(async (a) => ({
        account: a.name,
        email: await a.email().catch(() => a.cfg.email ?? "(unavailable)"),
        default: a.name === reg.defaultName,
        readOnly: a.cfg.readOnly,
        calendarReadOnly: a.cfg.readOnly || a.cfg.calendarReadOnly,
        canSend: a.cfg.allowSend && !a.cfg.readOnly,
        calendars: a.calendarsEnabled,
      }))),
    ),
  );

  server.registerTool(
    "list_mailboxes",
    {
      title: "List mailboxes / labels",
      description:
        "List all mailboxes (folders/labels) with their id, full path, role (inbox, sent, trash, archive, junk, drafts) and unread/total counts.",
      inputSchema: { account },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: { account?: string }) => {
      const acct = reg.get(a.account);
      return (await acct.mailboxes(true)).map((m) => ({
        id: m.id,
        path: m.path,
        role: m.role,
        unread: m.unreadEmails,
        total: m.totalEmails,
      }));
    }),
  );

  server.registerTool(
    "search_emails",
    {
      title: "Search emails",
      description:
        "Search an account's email. All filters are combined with AND. Returns summaries (no bodies); use get_email or get_thread for content. " +
        "By default Trash and Junk are excluded unless a mailbox is given.",
      inputSchema: {
        account,
        mailbox: z.string().optional().describe('Mailbox/label: id, role ("inbox", "archive"), full path ("Work/Clients") or unique name'),
        text: z.string().optional().describe("Full-text search across headers and body"),
        from: z.string().optional(),
        to: z.string().optional(),
        subject: z.string().optional(),
        after: z.string().optional().describe("Received on/after this date/time (ISO 8601)"),
        before: z.string().optional().describe("Received before this date/time (ISO 8601)"),
        unread: z.boolean().optional().describe("true = only unread, false = only read"),
        flagged: z.boolean().optional(),
        hasAttachment: z.boolean().optional(),
        includeTrashAndJunk: z.boolean().default(false),
        collapseThreads: z.boolean().default(false).describe("Return one result per thread"),
        limit: z.number().int().min(1).max(100).default(25),
        position: z.number().int().min(0).default(0).describe("Offset for paging"),
      },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      const accountId = await acct.mailAccountId();
      const conds: Record<string, unknown>[] = [];
      if (a.mailbox) conds.push({ inMailbox: (await acct.resolveMailbox(a.mailbox)).id });
      else if (!a.includeTrashAndJunk) {
        const excl = (await acct.mailboxes()).filter((m) => m.role === "trash" || m.role === "junk").map((m) => m.id);
        if (excl.length) conds.push({ inMailboxOtherThan: excl });
      }
      for (const k of ["text", "from", "to", "subject"] as const) if (a[k]) conds.push({ [k]: a[k] });
      if (a.after) conds.push({ after: toUTCDate(a.after) });
      if (a.before) conds.push({ before: toUTCDate(a.before) });
      if (a.unread !== undefined) conds.push(a.unread ? { notKeyword: "$seen" } : { hasKeyword: "$seen" });
      if (a.flagged !== undefined) conds.push(a.flagged ? { hasKeyword: "$flagged" } : { notKeyword: "$flagged" });
      if (a.hasAttachment !== undefined) conds.push({ hasAttachment: a.hasAttachment });
      const filter = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : { operator: "AND", conditions: conds };

      const r = await acct.jmap.request(
        [CAP.mail],
        [
          [
            "Email/query",
            {
              accountId,
              filter,
              sort: [{ property: "receivedAt", isAscending: false }],
              collapseThreads: a.collapseThreads,
              position: a.position,
              limit: a.limit,
              calculateTotal: true,
            },
            "q",
          ],
          ["Email/get", { accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: SUMMARY_PROPS }, "g"],
        ],
      );
      const q = JmapClient.pick(r, "q");
      const list = JmapClient.pick(r, "g").list;
      return {
        total: q.total,
        position: q.position,
        returned: list.length,
        emails: await Promise.all(list.map((e: any) => summarize(acct, e))),
      };
    }),
  );

  server.registerTool(
    "get_email",
    {
      title: "Read emails",
      description: "Fetch one or more emails in full: headers, plain-text body (HTML converted to text) and attachment list.",
      inputSchema: {
        account,
        ids: ids(20).describe("Email ids from search_emails"),
        maxBodyChars: z.number().int().min(200).max(200_000).default(20_000),
      },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: { account?: string; ids: string[]; maxBodyChars: number }) => {
      const acct = reg.get(a.account);
      const accountId = await acct.mailAccountId();
      const r = await acct.jmap.request(
        [CAP.mail],
        [["Email/get", { accountId, ids: a.ids, properties: FULL_PROPS, fetchTextBodyValues: true }, "g"]],
      );
      const g = JmapClient.pick(r, "g");
      return {
        emails: await Promise.all(g.list.map((e: any) => fullEmail(acct, e, a.maxBodyChars))),
        notFound: g.notFound?.length ? g.notFound : undefined,
      };
    }),
  );

  server.registerTool(
    "get_thread",
    {
      title: "Read a thread",
      description: "Fetch every email in a conversation thread, oldest first, with bodies.",
      inputSchema: {
        account,
        threadId: z.string(),
        maxBodyCharsPerEmail: z.number().int().min(200).max(50_000).default(4_000),
      },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: { account?: string; threadId: string; maxBodyCharsPerEmail: number }) => {
      const acct = reg.get(a.account);
      const accountId = await acct.mailAccountId();
      const r = await acct.jmap.request(
        [CAP.mail],
        [
          ["Thread/get", { accountId, ids: [a.threadId] }, "t"],
          [
            "Email/get",
            {
              accountId,
              "#ids": { resultOf: "t", name: "Thread/get", path: "/list/*/emailIds" },
              properties: FULL_PROPS,
              fetchTextBodyValues: true,
            },
            "g",
          ],
        ],
      );
      const list = JmapClient.pick(r, "g").list as any[];
      if (!list.length) throw new Error(`Thread ${a.threadId} not found`);
      list.sort((x, y) => x.receivedAt.localeCompare(y.receivedAt));
      return { threadId: a.threadId, emails: await Promise.all(list.map((e) => fullEmail(acct, e, a.maxBodyCharsPerEmail))) };
    }),
  );

  server.registerTool(
    "update_emails",
    {
      title: "Mark, flag, label or move emails",
      description:
        "Change state of emails: mark read/unread, flag/unflag, add or remove labels, or move to a single mailbox (e.g. \"archive\", \"inbox\"). " +
        "moveTo replaces all current mailboxes/labels (addLabels are kept in addition to it).",
      inputSchema: {
        account,
        ids: ids(500),
        markRead: z.boolean().optional(),
        flagged: z.boolean().optional(),
        addLabels: z.array(z.string()).optional().describe("Mailbox/label references to add"),
        removeLabels: z.array(z.string()).optional().describe("Mailbox/label references to remove (ignored when moveTo is set)"),
        moveTo: z.string().optional().describe("Mailbox reference; the email ends up only here (plus addLabels)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      acct.assertWritable("update emails");
      const accountId = await acct.mailAccountId();
      const patch: Record<string, unknown> = {};
      if (a.markRead !== undefined) patch["keywords/$seen"] = a.markRead ? true : null;
      if (a.flagged !== undefined) patch["keywords/$flagged"] = a.flagged ? true : null;
      const add = await Promise.all((a.addLabels ?? []).map((l: string) => acct.resolveMailbox(l)));
      if (a.moveTo) {
        const dest = await acct.resolveMailbox(a.moveTo);
        patch.mailboxIds = Object.fromEntries([dest, ...add].map((m) => [m.id, true]));
      } else {
        for (const m of add) patch[`mailboxIds/${m.id}`] = true;
        for (const l of a.removeLabels ?? []) patch[`mailboxIds/${(await acct.resolveMailbox(l)).id}`] = null;
      }
      if (!Object.keys(patch).length) throw new Error("Nothing to change");
      const update = Object.fromEntries(a.ids.map((id: string) => [id, patch]));
      const r = await acct.jmap.request([CAP.mail], [["Email/set", { accountId, update }, "s"]]);
      acct.invalidateMailboxes();
      return { updated: Object.keys(JmapClient.pick(r, "s").updated ?? {}).length };
    }),
  );

  server.registerTool(
    "delete_emails",
    {
      title: "Delete emails",
      description:
        "Move emails to Trash. With permanent=true they are destroyed immediately (only if the account allows permanent deletion).",
      inputSchema: { account, ids: ids(500), permanent: z.boolean().default(false) },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    handler(async (a: { account?: string; ids: string[]; permanent: boolean }) => {
      const acct = reg.get(a.account);
      acct.assertWritable("delete emails");
      const accountId = await acct.mailAccountId();
      if (a.permanent) {
        if (!acct.cfg.allowPermanentDelete) {
          throw new Error(`Permanent deletion is disabled for "${acct.name}" (set allowPermanentDelete in config).`);
        }
        const r = await acct.jmap.request([CAP.mail], [["Email/set", { accountId, destroy: a.ids }, "s"]]);
        return { destroyed: JmapClient.pick(r, "s").destroyed?.length ?? 0 };
      }
      const trash = await acct.resolveMailbox("trash");
      const update = Object.fromEntries(a.ids.map((id) => [id, { mailboxIds: { [trash.id]: true } }]));
      const r = await acct.jmap.request([CAP.mail], [["Email/set", { accountId, update }, "s"]]);
      acct.invalidateMailboxes();
      return { movedToTrash: Object.keys(JmapClient.pick(r, "s").updated ?? {}).length };
    }),
  );

  // ---- Mailboxes / labels -------------------------------------------------

  server.registerTool(
    "create_mailbox",
    {
      title: "Create mailbox / label",
      description: "Create a new mailbox (folder/label), optionally nested under a parent.",
      inputSchema: { account, name: z.string().min(1), parent: z.string().optional().describe("Parent mailbox reference") },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler(async (a: { account?: string; name: string; parent?: string }) => {
      const acct = reg.get(a.account);
      acct.assertWritable("create mailboxes");
      const accountId = await acct.mailAccountId();
      const parentId = a.parent ? (await acct.resolveMailbox(a.parent)).id : null;
      const r = await acct.jmap.request([CAP.mail], [["Mailbox/set", { accountId, create: { n: { name: a.name, parentId } } }, "s"]]);
      acct.invalidateMailboxes();
      return { id: JmapClient.pick(r, "s").created.n.id, name: a.name };
    }),
  );

  server.registerTool(
    "update_mailbox",
    {
      title: "Rename / move mailbox",
      description: "Rename a mailbox/label and/or move it under a different parent (parent \"/\" = top level).",
      inputSchema: {
        account,
        mailbox: z.string(),
        newName: z.string().min(1).optional(),
        newParent: z.string().optional().describe('Parent mailbox reference, or "/" for top level'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    handler(async (a: { account?: string; mailbox: string; newName?: string; newParent?: string }) => {
      const acct = reg.get(a.account);
      acct.assertWritable("update mailboxes");
      const accountId = await acct.mailAccountId();
      const mb = await acct.resolveMailbox(a.mailbox);
      const patch: Record<string, unknown> = {};
      if (a.newName) patch.name = a.newName;
      if (a.newParent !== undefined) patch.parentId = a.newParent === "/" ? null : (await acct.resolveMailbox(a.newParent)).id;
      if (!Object.keys(patch).length) throw new Error("Nothing to change");
      await acct.jmap.request([CAP.mail], [["Mailbox/set", { accountId, update: { [mb.id]: patch } }, "s"]]);
      acct.invalidateMailboxes();
      return { updated: mb.id };
    }),
  );

  server.registerTool(
    "delete_mailbox",
    {
      title: "Delete mailbox / label",
      description:
        "Delete a mailbox/label. Fails if it still has child mailboxes. If it contains emails, fails unless deleteEmails=true " +
        "(emails only in this mailbox are then deleted; emails with other labels just lose this one). System mailboxes cannot be deleted.",
      inputSchema: { account, mailbox: z.string(), deleteEmails: z.boolean().default(false) },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    handler(async (a: { account?: string; mailbox: string; deleteEmails: boolean }) => {
      const acct = reg.get(a.account);
      acct.assertWritable("delete mailboxes");
      const accountId = await acct.mailAccountId();
      const mb = await acct.resolveMailbox(a.mailbox);
      if (mb.role) throw new Error(`Refusing to delete system mailbox "${mb.path}" (role ${mb.role})`);
      await acct.jmap.request(
        [CAP.mail],
        [["Mailbox/set", { accountId, destroy: [mb.id], onDestroyRemoveEmails: a.deleteEmails }, "s"]],
      );
      acct.invalidateMailboxes();
      return { deleted: mb.path };
    }),
  );

  // ---- Composing --------------------------------------------------------

  server.registerTool(
    "list_identities",
    {
      title: "List sending identities",
      description: "List the From addresses (identities) this account can send as.",
      inputSchema: { account },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: { account?: string }) => {
      const acct = reg.get(a.account);
      const accountId = await acct.jmap.accountId(CAP.submission);
      const r = await acct.jmap.request([CAP.mail, CAP.submission], [["Identity/get", { accountId }, "i"]]);
      return JmapClient.pick(r, "i").list.map((i: any) => ({ id: i.id, name: i.name, email: i.email }));
    }),
  );

  const composeSchema = {
    account,
    to: z.array(z.string()).optional().describe('Recipients: "Name <a@b.com>" or "a@b.com". Defaults to the original sender when replying.'),
    cc: z.array(z.string()).optional(),
    bcc: z.array(z.string()).optional(),
    subject: z.string().optional().describe('Defaults to "Re: <original subject>" when replying'),
    body: z.string().describe("Plain-text body"),
    htmlBody: z.string().optional().describe("Optional HTML alternative"),
    from: z
      .string()
      .optional()
      .describe(
        "Identity email or id (see list_identities). Defaults to the account's address. For replies, use the address the original was sent to. " +
          "If the token has no sending permission, list_identities is unavailable and this address is used as given for the draft.",
      ),
    inReplyTo: z.string().optional().describe("Email id being replied to; sets threading headers"),
  };
  type ComposeArgs = {
    account?: string; to?: string[]; cc?: string[]; bcc?: string[]; subject?: string;
    body: string; htmlBody?: string; from?: string; inReplyTo?: string;
  };

  async function buildEmail(acct: Account, a: ComposeArgs) {
    const accountId = await acct.mailAccountId();
    let identities: { id: string; name: string; email: string }[];
    if (await acct.jmap.hasCapability(CAP.submission)) {
      const subAccountId = await acct.jmap.accountId(CAP.submission);
      const ir = await acct.jmap.request([CAP.mail, CAP.submission], [["Identity/get", { accountId: subAccountId }, "i"]]);
      identities = JmapClient.pick(ir, "i").list;
    } else {
      // Token without the submission scope: identities can't be listed, but drafts still work.
      // Use the requested From address as given (e.g. the alias a message was sent to), else the login address.
      // Nothing can be sent with such a token, so an unverified From only ever lands in Drafts.
      const given = a.from && a.from.includes("@") ? parseAddr(a.from) : undefined;
      identities = [{ id: "", name: given?.name ?? "", email: given?.email ?? (await acct.email()) }];
    }
    const fromAddr = a.from?.includes("@") ? parseAddr(a.from).email : a.from;
    const want = (fromAddr ?? (await acct.email())).toLowerCase();
    const identity =
      identities.find((i) => i.id === a.from || i.email.toLowerCase() === want) ??
      (a.from ? undefined : identities[0]);
    if (!identity) throw new Error(`No identity matches "${a.from}". Available: ${identities.map((i) => i.email).join(", ")}`);

    let subject = a.subject;
    let to = a.to?.map(parseAddr);
    const headers: Record<string, unknown> = {};
    if (a.inReplyTo) {
      const r = await acct.jmap.request(
        [CAP.mail],
        [["Email/get", { accountId, ids: [a.inReplyTo], properties: ["messageId", "references", "subject", "from", "replyTo"] }, "o"]],
      );
      const orig = JmapClient.pick(r, "o").list[0];
      if (!orig) throw new Error(`Original email ${a.inReplyTo} not found`);
      if (orig.messageId?.length) {
        headers.inReplyTo = orig.messageId;
        headers.references = [...(orig.references ?? []), ...orig.messageId];
      }
      subject ??= /^re:/i.test(orig.subject ?? "") ? orig.subject : `Re: ${orig.subject ?? ""}`;
      to ??= (orig.replyTo?.length ? orig.replyTo : orig.from) as EmailAddress[];
    }
    if (!to?.length) throw new Error("At least one recipient (to) is required");

    const drafts = await acct.resolveMailbox("drafts");
    const email: Record<string, unknown> = {
      mailboxIds: { [drafts.id]: true },
      keywords: { $draft: true, $seen: true },
      from: [{ name: identity.name || null, email: identity.email }],
      to,
      cc: a.cc?.map(parseAddr),
      bcc: a.bcc?.map(parseAddr),
      subject: subject ?? "",
      ...headers,
      bodyValues: { t: { value: a.body }, ...(a.htmlBody ? { h: { value: a.htmlBody } } : {}) },
      textBody: [{ partId: "t", type: "text/plain" }],
      ...(a.htmlBody ? { htmlBody: [{ partId: "h", type: "text/html" }] } : {}),
    };
    return { accountId, identity, email, drafts };
  }

  server.registerTool(
    "save_draft",
    {
      title: "Save draft",
      description: "Compose an email (new or reply) and save it to Drafts without sending. The user can review and send it from Fastmail.",
      inputSchema: composeSchema,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler(async (a: ComposeArgs) => {
      const acct = reg.get(a.account);
      acct.assertWritable("save drafts");
      const { accountId, email, identity } = await buildEmail(acct, a);
      const r = await acct.jmap.request([CAP.mail], [["Email/set", { accountId, create: { d: email } }, "s"]]);
      const created = JmapClient.pick(r, "s").created.d;
      return { draftId: created.id, threadId: created.threadId, from: identity.email, savedTo: "Drafts" };
    }),
  );

  server.registerTool(
    "send_email",
    {
      title: "Send email",
      description:
        "Compose and SEND an email immediately (new or reply). Only works on accounts with allowSend enabled. " +
        "Prefer save_draft unless the user has clearly asked to send.",
      inputSchema: composeSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    handler(async (a: ComposeArgs) => {
      const acct = reg.get(a.account);
      acct.assertWritable("send email");
      if (!acct.cfg.allowSend) throw new Error(`Sending is disabled for "${acct.name}" (set allowSend in config). Use save_draft instead.`);
      const { accountId, email, identity, drafts } = await buildEmail(acct, a);
      const sent = await acct.resolveMailbox("sent");
      const r = await acct.jmap.request(
        [CAP.mail, CAP.submission],
        [
          ["Email/set", { accountId, create: { d: email } }, "e"],
          [
            "EmailSubmission/set",
            {
              accountId,
              create: { s: { emailId: "#d", identityId: identity.id } },
              onSuccessUpdateEmail: {
                "#s": { [`mailboxIds/${drafts.id}`]: null, [`mailboxIds/${sent.id}`]: true, "keywords/$draft": null },
              },
            },
            "sub",
          ],
        ],
      );
      if (a.inReplyTo) {
        await acct.jmap
          .request([CAP.mail], [["Email/set", { accountId, update: { [a.inReplyTo]: { "keywords/$answered": true } } }, "a"]])
          .catch(() => undefined);
      }
      const created = JmapClient.pick(r, "e").created.d;
      return { sent: true, emailId: created.id, from: identity.email, to: fmtAddrs(email.to as EmailAddress[]) };
    }),
  );
}
