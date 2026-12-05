/**
 * Reminder tools over CalDAV (VTODO). When a Fastmail account is added to Apple's
 * Internet Accounts with Reminders turned on, Apple Reminders stores that account's
 * lists on Fastmail as VTODO-only calendar collections. Fastmail's web app doesn't
 * show them, but they are ordinary CalDAV objects, so they can be read and changed
 * here without a Mac. Reminder ids are the CalDAV object URLs, like events.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import type { DAVCalendar, DAVCalendarObject } from "tsdav";
import { z } from "zod";
import type { Account, AccountRegistry } from "../accounts.js";
import { handler, truncate } from "../util.js";
import { calName, colorOf, escapeText, fmtUtc, fmtWall, parseIcs, parseWhen, wallInZone, wallToInstant, type When } from "./calendar.js";

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;

const VTODO_FILTER = [
  { "comp-filter": { _attributes: { name: "VCALENDAR" }, "comp-filter": { _attributes: { name: "VTODO" } } } },
];

// Apple uses 1 (high), 5 (medium) and 9 (low); 0 or absent means none.
export const PRIORITY = { high: 1, medium: 5, low: 9, none: 0 } as const;
export type PriorityName = keyof typeof PRIORITY;

export function priorityName(n: number | null | undefined): PriorityName {
  if (!n) return "none";
  if (n <= 4) return "high";
  if (n === 5) return "medium";
  return "low";
}

// ---- lists --------------------------------------------------------------------

/** Apple names an account's default list with this placeholder and shows it as "Reminders". */
const APPLE_DEFAULT_LIST = "DEFAULT_TASK_CALENDAR_NAME";

export function listName(c: DAVCalendar): string {
  const name = calName(c);
  return name === APPLE_DEFAULT_LIST ? "Reminders" : name;
}

export function isReminderList(c: DAVCalendar): boolean {
  return Array.isArray(c.components) && c.components.includes("VTODO") && !c.components.includes("VEVENT");
}

async function reminderLists(acct: Account): Promise<DAVCalendar[]> {
  const dav = await acct.caldav();
  return (await dav.fetchCalendars()).filter(isReminderList);
}

async function resolveList(acct: Account, ref?: string): Promise<DAVCalendar> {
  const lists = await reminderLists(acct);
  if (!lists.length) {
    throw new Error(`"${acct.name}" has no reminder lists. Turn on Reminders for this account in Apple's Internet Accounts first.`);
  }
  if (!ref) return lists.find((c) => listName(c).toLowerCase() === "reminders") ?? lists[0];
  const lc = ref.toLowerCase();
  const hit = lists.find((c) => c.url === ref) ?? lists.find((c) => listName(c).toLowerCase() === lc);
  if (!hit) throw new Error(`No reminder list "${ref}". Available: ${lists.map(listName).join(", ")}`);
  return hit;
}

async function fetchTodoObject(acct: Account, url: string): Promise<{ list: DAVCalendar; obj: DAVCalendarObject }> {
  const lists = await reminderLists(acct);
  const list = lists.find((c) => url.startsWith(c.url));
  if (!list) throw new Error(`Reminder URL ${url} is not in any reminder list of "${acct.name}"`);
  const dav = await acct.caldav();
  const [obj] = await dav.fetchCalendarObjects({ calendar: list, objectUrls: [url], urlFilter: () => true });
  if (!obj?.data) throw new Error(`Reminder ${url} not found`);
  return { list, obj };
}

export function todoOf(comp: Component): Component {
  const todos = comp.getAllSubcomponents("vtodo");
  const master = todos.find((v) => !v.hasProperty("recurrence-id")) ?? todos[0];
  if (!master) throw new Error("Calendar object has no VTODO");
  return master;
}

// ---- reading --------------------------------------------------------------------

function timeOf(todo: Component, prop: string): Time | null {
  const v = todo.getFirstPropertyValue(prop);
  return v instanceof ICAL.Time ? v : null;
}

/**
 * The instant a date-time stands for. ical.js treats a TZID it has no VTIMEZONE for
 * (our own objects carry none) and a floating time as local wall time, so those are
 * resolved here: the TZID's zone, else `tz`.
 */
export function instantOf(t: Time, tz: string): Date {
  const zone = (t as any).zone;
  const floating = !zone || zone === ICAL.Timezone.localTimezone || zone.tzid === "floating";
  if (!floating) return t.toJSDate();
  const named = typeof (t as any).timezone === "string" ? (t as any).timezone : undefined;
  let use = tz;
  if (named) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: named });
      use = named;
    } catch {
      /* unknown zone name: fall back to tz */
    }
  }
  return wallToInstant({ y: t.year, mo: t.month, d: t.day, h: t.hour, mi: t.minute, s: t.second }, use);
}

const localFmt = (tz: string, withTime: boolean) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: tz, weekday: "short", year: "numeric", month: "short", day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit", timeZoneName: "short" } : {}),
  });

export function describeTodo(list: string, obj: { url: string; etag?: string }, todo: Component, tz: string, now = new Date()) {
  const due = timeOf(todo, "due");
  const status = String(todo.getFirstPropertyValue("status") ?? "NEEDS-ACTION").toUpperCase();
  const completed = status === "COMPLETED";
  const completedAt = timeOf(todo, "completed");
  const rrule = todo.getFirstPropertyValue("rrule");
  const notes = todo.getFirstPropertyValue("description");
  let overdue = false;
  if (due && !completed) {
    if (due.isDate) overdue = due.toString() < new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
    else overdue = instantOf(due, tz) < now;
  }
  return {
    list,
    url: obj.url,
    etag: obj.etag,
    uid: String(todo.getFirstPropertyValue("uid") ?? ""),
    title: String(todo.getFirstPropertyValue("summary") ?? ""),
    notes: notes ? truncate(String(notes), 1000) : undefined,
    due: due ? (due.isDate ? due.toString() : instantOf(due, tz).toISOString()) : undefined,
    dueLocal: due ? localFmt(tz, !due.isDate).format(due.isDate ? new Date(`${due.toString()}T12:00:00Z`) : instantOf(due, tz)) : undefined,
    allDay: due ? due.isDate : undefined,
    overdue: overdue || undefined,
    priority: priorityName(Number(todo.getFirstPropertyValue("priority") ?? 0)),
    completed,
    completedAt: completedAt ? completedAt.toJSDate().toISOString() : undefined,
    repeats: rrule ? String(rrule) : undefined,
    link: todo.getFirstPropertyValue("url") ? String(todo.getFirstPropertyValue("url")) : undefined,
  };
}

// ---- writing --------------------------------------------------------------------

/** One-off times are written in UTC; repeating ones with TZID so they follow DST. */
function dueLine(name: "DUE" | "DTSTART", w: When, tz: string, useTzid: boolean): string {
  if (w.allDay) return `${name};VALUE=DATE:${w.date.replace(/-/g, "")}`;
  return useTzid ? `${name};TZID=${tz}:${fmtWall(wallInZone(w.instant, tz))}` : `${name}:${fmtUtc(w.instant)}`;
}

function alarmLines(summary: string, w: When): string[] {
  if (w.allDay) return []; // Apple shows all-day reminders without a timed alert
  return ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(summary)}`, `TRIGGER;VALUE=DATE-TIME:${fmtUtc(w.instant)}`, "END:VALARM"];
}

export interface NewTodo {
  title: string;
  notes?: string;
  due?: When;
  priority?: PriorityName;
  link?: string;
  rrule?: string;
  alert?: boolean;
  uid?: string;
}

export function buildTodo(t: NewTodo, tz: string, now = new Date()): string {
  const uid = t.uid ?? randomUUID().toUpperCase();
  const repeat = Boolean(t.rrule);
  if (t.rrule) {
    ICAL.Recur.fromString(t.rrule); // validate
    if (!t.due) throw new Error("A repeating reminder needs a due date");
  }
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//fastmail-jmap-mcp//EN", "CALSCALE:GREGORIAN",
    "BEGIN:VTODO",
    `UID:${uid}`,
    `DTSTAMP:${fmtUtc(now)}`,
    `CREATED:${fmtUtc(now)}`,
    `LAST-MODIFIED:${fmtUtc(now)}`,
    `SUMMARY:${escapeText(t.title)}`,
    "STATUS:NEEDS-ACTION",
    ...(t.notes ? [`DESCRIPTION:${escapeText(t.notes)}`] : []),
    ...(t.priority && t.priority !== "none" ? [`PRIORITY:${PRIORITY[t.priority]}`] : []),
    ...(t.link ? [`URL:${t.link}`] : []),
    ...(t.due ? [dueLine("DTSTART", t.due, tz, repeat), dueLine("DUE", t.due, tz, repeat)] : []),
    ...(t.rrule ? [`RRULE:${t.rrule}`] : []),
    ...(t.due && t.alert !== false ? alarmLines(t.title, t.due) : []),
    "END:VTODO", "END:VCALENDAR",
  ];
  return new ICAL.Component(ICAL.parse(lines.join("\r\n"))).toString();
}

function touch(todo: Component, now: Date) {
  const stamp = ICAL.Time.fromJSDate(now, true);
  todo.updatePropertyWithValue("dtstamp", stamp);
  todo.updatePropertyWithValue("last-modified", stamp);
  const seq = Number(todo.getFirstPropertyValue("sequence") ?? 0);
  todo.updatePropertyWithValue("sequence", seq + 1);
}

/** Replace DUE/DTSTART (and any absolute-time alarm) with w, or clear them when w is null. */
export function setDue(todo: Component, w: When | null, tz: string) {
  const repeat = todo.hasProperty("rrule");
  const hadAbsoluteAlarm = todo.getAllSubcomponents("valarm").some((a) => {
    const trig = a.getFirstProperty("trigger");
    return trig?.getParameter("value") === "DATE-TIME" || trig?.type === "date-time";
  });
  todo.removeAllProperties("due");
  todo.removeAllProperties("dtstart");
  todo.removeAllProperties("duration");
  for (const a of todo.getAllSubcomponents("valarm")) {
    const trig = a.getFirstProperty("trigger");
    if (trig?.getParameter("value") === "DATE-TIME" || trig?.type === "date-time" || !w) todo.removeSubcomponent(a);
  }
  if (!w) {
    if (repeat) throw new Error("A repeating reminder needs a due date; turn off repeat by deleting and re-adding it");
    return;
  }
  todo.addProperty(ICAL.Property.fromString(dueLine("DTSTART", w, tz, repeat)));
  todo.addProperty(ICAL.Property.fromString(dueLine("DUE", w, tz, repeat)));
  if (hadAbsoluteAlarm) {
    const summary = String(todo.getFirstPropertyValue("summary") ?? "");
    for (const a of new ICAL.Component(ICAL.parse(["BEGIN:VTODO", ...alarmLines(summary, w), "END:VTODO"].join("\r\n"))).getAllSubcomponents("valarm")) {
      todo.addSubcomponent(a);
    }
  }
}

function markDone(todo: Component, now: Date) {
  todo.updatePropertyWithValue("status", "COMPLETED");
  todo.updatePropertyWithValue("completed", ICAL.Time.fromJSDate(now, true));
  todo.updatePropertyWithValue("percent-complete", 100);
}

function markOpen(todo: Component) {
  todo.updatePropertyWithValue("status", "NEEDS-ACTION");
  todo.removeAllProperties("completed");
  todo.removeAllProperties("percent-complete");
}

/** The repeating reminder's next due time after its current one, or null when the series is over. */
export function nextDue(todo: Component): Time | null {
  const rrule = todo.getFirstPropertyValue("rrule") as InstanceType<typeof ICAL.Recur> | null;
  const due = timeOf(todo, "due");
  if (!rrule || !due) return null;
  const base = timeOf(todo, "dtstart") ?? due;
  const it = rrule.iterator(base);
  for (let i = 0, n = it.next(); n && i < 20_000; i++, n = it.next()) {
    if (n.compare(due) > 0) return n;
  }
  return null;
}

/**
 * Complete a reminder the way Apple does. A one-off is marked done. A repeating one
 * gets a completed copy for this occurrence (new UID), and the series moves on to its
 * next due date; if there is no next one, the series itself is marked done.
 * Returns the iCalendar text to store for the copy, if any.
 */
export function completeTodo(comp: Component, tz: string, now = new Date()): { copy?: string; nextDue?: string } {
  const todo = todoOf(comp);
  const next = todo.hasProperty("rrule") ? nextDue(todo) : null;
  if (!next) {
    markDone(todo, now);
    touch(todo, now);
    return {};
  }
  const copyComp = new ICAL.Component(ICAL.parse(comp.toString()));
  for (const extra of copyComp.getAllSubcomponents("vtodo").filter((v) => v.hasProperty("recurrence-id"))) copyComp.removeSubcomponent(extra);
  const copy = todoOf(copyComp);
  copy.removeAllProperties("rrule");
  copy.updatePropertyWithValue("uid", randomUUID().toUpperCase());
  for (const a of copy.getAllSubcomponents("valarm")) copy.removeSubcomponent(a);
  markDone(copy, now);
  touch(copy, now);

  const w: When = next.isDate ? { allDay: true, date: next.toString() } : { allDay: false, instant: instantOf(next, tz) };
  setDue(todo, w, tz);
  markOpen(todo);
  touch(todo, now);
  return { copy: copyComp.toString(), nextDue: w.allDay ? w.date : w.instant.toISOString() };
}

// ---- registration ----------------------------------------------------------------

export function registerReminderTools(server: McpServer, reg: AccountRegistry, defaultTz: string) {
  const names = reg.names() as [string, ...string[]];
  const account = z.enum(names).optional().describe(`Which Fastmail account. Defaults to "${reg.defaultName}".`);
  const tzArg = z.string().optional().describe(`IANA time zone for naive times. Defaults to ${defaultTz}.`);
  const priority = z.enum(["high", "medium", "low", "none"]);
  const whenHelp = 'YYYY-MM-DD (all day), YYYY-MM-DDTHH:MM (in `timezone`), or full ISO 8601 with offset';

  server.registerTool(
    "list_reminder_lists",
    {
      title: "List reminder lists",
      description:
        "List the account's Apple Reminders lists stored on Fastmail (VTODO collections). These are the lists Apple Reminders " +
        "shows under this Fastmail account; changes made here appear on your devices at their next sync, no Mac needed.",
      inputSchema: { account },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: { account?: string }) => {
      const acct = reg.get(a.account);
      return (await reminderLists(acct)).map((c) => ({ name: listName(c), url: c.url, color: colorOf(c.calendarColor) }));
    }),
  );

  server.registerTool(
    "list_reminders",
    {
      title: "List reminders",
      description:
        "List reminders in one or all of the account's reminder lists: open ones first, by due date, then priority. " +
        "Use the returned url as the reminder id for update_reminder, complete_reminder and delete_reminder.",
      inputSchema: {
        account,
        lists: z.array(z.string()).optional().describe("List names or URLs. Default: all"),
        includeCompleted: z.boolean().default(false),
        query: z.string().optional().describe("Case-insensitive text match on title and notes"),
        dueBefore: z.string().optional().describe(`Only reminders due before this (${whenHelp})`),
        timezone: tzArg,
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      const tz = a.timezone ?? defaultTz;
      const all = await reminderLists(acct);
      const lists = a.lists?.length ? await Promise.all(a.lists.map((l: string) => resolveList(acct, l))) : all;
      const dav = await acct.caldav();
      const q = a.query?.toLowerCase();
      const before = a.dueBefore ? parseWhen(a.dueBefore, tz) : null;
      const out: ReturnType<typeof describeTodo>[] = [];
      const fetched = await Promise.all(
        lists.map(async (list: DAVCalendar) => ({
          list,
          objs: await dav.fetchCalendarObjects({ calendar: list, filters: VTODO_FILTER, urlFilter: () => true }),
        })),
      );
      for (const { list, objs } of fetched) {
        for (const obj of objs) {
          if (!obj.data) continue;
          let todo: Component;
          try {
            todo = todoOf(parseIcs(obj.data));
          } catch {
            continue;
          }
          const r = describeTodo(listName(list), obj, todo, tz);
          if (r.completed && !a.includeCompleted) continue;
          if (q && !`${r.title} ${r.notes ?? ""}`.toLowerCase().includes(q)) continue;
          if (before) {
            if (!r.due) continue;
            const cut = before.allDay ? before.date : before.instant.toISOString();
            if (r.due >= cut) continue;
          }
          out.push(r);
        }
      }
      const rank = { high: 0, medium: 1, low: 2, none: 3 };
      out.sort(
        (x, y) =>
          Number(x.completed) - Number(y.completed) ||
          (x.due ?? "9999").localeCompare(y.due ?? "9999") ||
          rank[x.priority] - rank[y.priority] ||
          x.title.localeCompare(y.title),
      );
      return { timezone: tz, count: Math.min(out.length, a.limit), truncated: out.length > a.limit, reminders: out.slice(0, a.limit) };
    }),
  );

  server.registerTool(
    "create_reminder",
    {
      title: "Create reminder",
      description:
        `Add a reminder to a list (default: the list named "Reminders"). due accepts ${whenHelp}; a timed reminder ` +
        "gets an alert at its due time unless alert is false. repeat is an iCalendar RRULE value and needs a due date.",
      inputSchema: {
        account,
        list: z.string().optional(),
        title: z.string().min(1),
        notes: z.string().optional(),
        due: z.string().optional(),
        priority: priority.optional(),
        link: z.string().url().optional(),
        repeat: z.string().optional().describe('e.g. "FREQ=MONTHLY;BYMONTHDAY=17" or "FREQ=WEEKLY;BYDAY=MO"'),
        alert: z.boolean().optional(),
        timezone: tzArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      acct.assertCalendarWritable("create reminders");
      const tz = a.timezone ?? defaultTz;
      const list = await resolveList(acct, a.list);
      const uid = randomUUID().toUpperCase();
      const ics = buildTodo(
        { uid, title: a.title, notes: a.notes, due: a.due ? parseWhen(a.due, tz) : undefined, priority: a.priority, link: a.link, rrule: a.repeat, alert: a.alert },
        tz,
      );
      const dav = await acct.caldav();
      const filename = `${uid}.ics`;
      const res = await dav.createCalendarObject({ calendar: list, iCalString: ics, filename });
      if (!res.ok) throw new Error(`CalDAV create failed: ${res.status} ${await res.text()}`);
      return { created: true, list: listName(list), url: new URL(filename, list.url).href, uid, title: a.title };
    }),
  );

  server.registerTool(
    "update_reminder",
    {
      title: "Update reminder",
      description:
        "Change a reminder (by url from list_reminders). Pass an empty string to clear notes, due or link. " +
        "completed: false reopens a completed reminder; to complete one use complete_reminder. A repeating reminder's change applies to the series.",
      inputSchema: {
        account,
        url: z.string().url(),
        title: z.string().optional(),
        notes: z.string().optional(),
        due: z.string().optional(),
        priority: priority.optional(),
        link: z.string().optional(),
        completed: z.literal(false).optional(),
        timezone: tzArg,
        etag: z.string().optional().describe("If given, the update fails if the reminder changed since it was read"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      acct.assertCalendarWritable("update reminders");
      const tz = a.timezone ?? defaultTz;
      const { list, obj } = await fetchTodoObject(acct, a.url);
      const comp = parseIcs(obj.data);
      const todo = todoOf(comp);
      if (a.title !== undefined) {
        if (!a.title) throw new Error("title can't be empty");
        todo.updatePropertyWithValue("summary", a.title);
      }
      for (const [field, prop] of [["notes", "description"], ["link", "url"]] as const) {
        if (a[field] === undefined) continue;
        if (a[field] === "") todo.removeAllProperties(prop);
        else todo.updatePropertyWithValue(prop, a[field]);
      }
      if (a.priority !== undefined) {
        if (a.priority === "none") todo.removeAllProperties("priority");
        else todo.updatePropertyWithValue("priority", PRIORITY[a.priority as PriorityName]);
      }
      if (a.due !== undefined) setDue(todo, a.due === "" ? null : parseWhen(a.due, tz), tz);
      if (a.completed === false) markOpen(todo);
      touch(todo, new Date());
      const dav = await acct.caldav();
      const res = await dav.updateCalendarObject({ calendarObject: { url: obj.url, data: comp.toString(), etag: a.etag ?? obj.etag } });
      if (res.status === 412) throw new Error("Reminder changed on the server since it was read; fetch it again and retry.");
      if (!res.ok) throw new Error(`CalDAV update failed: ${res.status} ${await res.text()}`);
      return { updated: true, ...describeTodo(listName(list), { url: obj.url }, todo, tz) };
    }),
  );

  server.registerTool(
    "complete_reminder",
    {
      title: "Complete reminder",
      description:
        "Mark a reminder done (by url). A repeating reminder works like Apple Reminders: this occurrence is recorded as done " +
        "and the reminder moves on to its next due date.",
      inputSchema: { account, url: z.string().url(), timezone: tzArg, etag: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      acct.assertCalendarWritable("complete reminders");
      const tz = a.timezone ?? defaultTz;
      const { list, obj } = await fetchTodoObject(acct, a.url);
      const comp = parseIcs(obj.data);
      const title = String(todoOf(comp).getFirstPropertyValue("summary") ?? "");
      const { copy, nextDue: next } = completeTodo(comp, tz);
      const dav = await acct.caldav();
      if (copy) {
        const uid = String(todoOf(parseIcs(copy)).getFirstPropertyValue("uid"));
        const made = await dav.createCalendarObject({ calendar: list, iCalString: copy, filename: `${uid}.ics` });
        if (!made.ok) throw new Error(`CalDAV create failed: ${made.status} ${await made.text()}`);
      }
      const res = await dav.updateCalendarObject({ calendarObject: { url: obj.url, data: comp.toString(), etag: a.etag ?? obj.etag } });
      if (res.status === 412) throw new Error("Reminder changed on the server since it was read; fetch it again and retry.");
      if (!res.ok) throw new Error(`CalDAV update failed: ${res.status} ${await res.text()}`);
      return { completed: true, url: obj.url, title, ...(next ? { repeats: true, nextDue: next } : {}) };
    }),
  );

  server.registerTool(
    "delete_reminder",
    {
      title: "Delete reminder",
      description: "Delete a reminder by url (a repeating reminder is deleted with all its future occurrences).",
      inputSchema: { account, url: z.string().url(), etag: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    handler(async (a: { account?: string; url: string; etag?: string }) => {
      const acct = reg.get(a.account);
      acct.assertCalendarWritable("delete reminders");
      const { obj } = await fetchTodoObject(acct, a.url);
      const title = todoOf(parseIcs(obj.data)).getFirstPropertyValue("summary");
      const dav = await acct.caldav();
      const res = await dav.deleteCalendarObject({ calendarObject: { url: obj.url, etag: a.etag ?? obj.etag } });
      if (res.status === 412) throw new Error("Reminder changed on the server since it was read; fetch it again and retry.");
      if (!res.ok) throw new Error(`CalDAV delete failed: ${res.status} ${await res.text()}`);
      return { deleted: true, url: obj.url, title };
    }),
  );
}
