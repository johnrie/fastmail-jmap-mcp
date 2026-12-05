/**
 * Calendar tools over CalDAV. Fastmail's API tokens don't (yet) expose JMAP Calendars,
 * so calendars use an app password with CalDAV access. Event ids are the CalDAV object URLs.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import type { DAVCalendar, DAVCalendarObject } from "tsdav";
import { z } from "zod";
import type { Account, AccountRegistry } from "../accounts.js";
import { handler, truncate } from "../util.js";

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;

// ---- time helpers -----------------------------------------------------------

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

interface Wall { y: number; mo: number; d: number; h: number; mi: number; s: number }

export function wallInZone(date: Date, tz: string): Wall {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return { y: +parts.year, mo: +parts.month, d: +parts.day, h: +parts.hour, mi: +parts.minute, s: +parts.second };
}

export function wallToInstant(w: Wall, tz: string): Date {
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  let t = asUtc;
  for (let i = 0; i < 2; i++) {
    const back = wallInZone(new Date(t), tz);
    const offset = Date.UTC(back.y, back.mo - 1, back.d, back.h, back.mi, back.s) - t;
    t = asUtc - offset;
  }
  return new Date(t);
}

const pad = (n: number, l = 2) => String(n).padStart(l, "0");
export const fmtWall = (w: Wall) => `${pad(w.y, 4)}${pad(w.mo)}${pad(w.d)}T${pad(w.h)}${pad(w.mi)}${pad(w.s)}`;
export const fmtUtc = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

export type When = { allDay: true; date: string } | { allDay: false; instant: Date };

/** "2026-11-25" → all-day; ISO with offset/Z → that instant; naive "2026-11-25T14:00" → wall time in tz. */
export function parseWhen(input: string, tz: string): When {
  if (DATE_ONLY.test(input)) return { allDay: true, date: input };
  if (HAS_OFFSET.test(input)) {
    const d = new Date(input);
    if (Number.isNaN(d.getTime())) throw new Error(`Invalid date/time "${input}"`);
    return { allDay: false, instant: d };
  }
  const m = input.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) throw new Error(`Invalid date/time "${input}". Use YYYY-MM-DD, YYYY-MM-DDTHH:MM, or full ISO 8601.`);
  return { allDay: false, instant: wallToInstant({ y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +(m[6] ?? 0) }, tz) };
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Recurring events are written with TZID so they follow DST; one-offs are written in UTC. */
function dateLine(name: "DTSTART" | "DTEND", w: When, tz: string, useTzid: boolean): string {
  if (w.allDay) return `${name};VALUE=DATE:${w.date.replace(/-/g, "")}`;
  return useTzid ? `${name};TZID=${tz}:${fmtWall(wallInZone(w.instant, tz))}` : `${name}:${fmtUtc(w.instant)}`;
}

export const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

// ---- calendar helpers ------------------------------------------------------------

/** tsdav returns a color as a string or, when the server wraps it in CDATA, as { _cdata }. */
export function colorOf(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof (v as { _cdata?: unknown })._cdata === "string") return (v as { _cdata: string })._cdata;
  return undefined;
}

export function calName(c: DAVCalendar): string {
  return typeof c.displayName === "string" ? c.displayName : c.url;
}

async function eventCalendars(acct: Account): Promise<DAVCalendar[]> {
  const dav = await acct.caldav();
  const cals = await dav.fetchCalendars();
  // Reminder lists (VTODO-only collections) are handled by tools/reminders.ts.
  return cals.filter((c) => !c.components || c.components.includes("VEVENT"));
}

async function resolveCalendar(acct: Account, ref?: string): Promise<DAVCalendar> {
  const cals = await eventCalendars(acct);
  if (!ref) {
    if (!cals.length) throw new Error("No calendars found");
    return cals[0];
  }
  const lc = ref.toLowerCase();
  const hit = cals.find((c) => c.url === ref) ?? cals.find((c) => calName(c).toLowerCase() === lc);
  if (!hit) throw new Error(`No calendar "${ref}". Available: ${cals.map(calName).join(", ")}`);
  return hit;
}

async function fetchEventObject(acct: Account, url: string): Promise<{ cal: DAVCalendar; obj: DAVCalendarObject }> {
  const cals = await eventCalendars(acct);
  const cal = cals.find((c) => url.startsWith(c.url));
  if (!cal) throw new Error(`Event URL ${url} is not in any calendar of "${acct.name}"`);
  const dav = await acct.caldav();
  const [obj] = await dav.fetchCalendarObjects({ calendar: cal, objectUrls: [url] });
  if (!obj?.data) throw new Error(`Event ${url} not found`);
  return { cal, obj };
}

export function parseIcs(data: string): Component {
  const comp = new ICAL.Component(ICAL.parse(data));
  for (const vtz of comp.getAllSubcomponents("vtimezone")) {
    try {
      ICAL.TimezoneService.register(vtz);
    } catch {
      /* ignore malformed timezones */
    }
  }
  return comp;
}

function masterOf(comp: Component): Component {
  const vevents = comp.getAllSubcomponents("vevent");
  const master = vevents.find((v) => !v.hasProperty("recurrence-id")) ?? vevents[0];
  if (!master) throw new Error("Calendar object has no VEVENT");
  return master;
}

// ---- registration ----------------------------------------------------------------

export function registerCalendarTools(server: McpServer, reg: AccountRegistry, defaultTz: string) {
  const names = reg.names() as [string, ...string[]];
  const account = z.enum(names).optional().describe(`Which Fastmail account. Defaults to "${reg.defaultName}".`);
  const tzArg = z.string().optional().describe(`IANA time zone for naive times, e.g. "America/New_York". Defaults to ${defaultTz}.`);

  const localFmt = (tz: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, weekday: "short", year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZoneName: "short",
    });

  function describeOccurrence(cal: DAVCalendar, obj: DAVCalendarObject, item: any, start: Time, end: Time, recurring: boolean, tz: string) {
    const allDay = start.isDate;
    const fmt = localFmt(tz);
    const ev = item as InstanceType<typeof ICAL.Event>;
    const attendees = ev.attendees.map((p) => ({
      email: String(p.getFirstValue()).replace(/^mailto:/i, ""),
      name: p.getParameter("cn"),
      status: p.getParameter("partstat"),
    }));
    return {
      calendar: calName(cal),
      url: obj.url,
      etag: obj.etag,
      uid: ev.uid,
      summary: ev.summary,
      allDay,
      start: allDay ? start.toString() : start.toJSDate().toISOString(),
      end: allDay ? end.toString() : end.toJSDate().toISOString(),
      when: allDay
        ? `${start.toString()} (all day${end.toString() !== addDays(start.toString(), 1) ? ` until ${end.toString()}, exclusive` : ""})`
        : `${fmt.format(start.toJSDate())} – ${fmt.format(end.toJSDate())}`,
      location: ev.location || undefined,
      description: ev.description ? truncate(ev.description, 1000) : undefined,
      recurring,
      status: ev.component.getFirstPropertyValue("status") ?? undefined,
      organizer: ev.organizer ? String(ev.organizer).replace(/^mailto:/i, "") : undefined,
      attendees: attendees.length ? attendees : undefined,
    };
  }

  server.registerTool(
    "list_calendars",
    {
      title: "List calendars",
      description: "List the account's event calendars (requires an app password configured for the account).",
      inputSchema: { account },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: { account?: string }) => {
      const acct = reg.get(a.account);
      return (await eventCalendars(acct)).map((c) => ({ name: calName(c), url: c.url, color: colorOf(c.calendarColor), description: c.description }));
    }),
  );

  server.registerTool(
    "list_events",
    {
      title: "List calendar events",
      description:
        "List events (recurring events expanded into occurrences) between start and end across one or all calendars, sorted by time. " +
        "Use the returned url as the event id for update_event / delete_event.",
      inputSchema: {
        account,
        start: z.string().optional().describe("Range start (ISO 8601 or YYYY-MM-DD). Default: now"),
        end: z.string().optional().describe("Range end. Default: start + 14 days"),
        calendars: z.array(z.string()).optional().describe("Calendar names or URLs. Default: all"),
        query: z.string().optional().describe("Case-insensitive text match on summary, location, description"),
        timezone: tzArg,
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      const tz = a.timezone ?? defaultTz;
      const toInstant = (s: string) => {
        const w = parseWhen(s, tz);
        return w.allDay ? wallToInstant({ y: +w.date.slice(0, 4), mo: +w.date.slice(5, 7), d: +w.date.slice(8, 10), h: 0, mi: 0, s: 0 }, tz) : w.instant;
      };
      const rangeStart = a.start ? toInstant(a.start) : new Date();
      const rangeEnd = a.end ? toInstant(a.end) : new Date(rangeStart.getTime() + 14 * 86_400_000);
      if (rangeEnd <= rangeStart) throw new Error("end must be after start");

      const all = await eventCalendars(acct);
      const cals = a.calendars?.length ? await Promise.all(a.calendars.map((c: string) => resolveCalendar(acct, c))) : all;
      const dav = await acct.caldav();
      const q = a.query?.toLowerCase();
      const out: ReturnType<typeof describeOccurrence>[] = [];

      const fetched = await Promise.all(
        cals.map(async (cal: DAVCalendar) => ({
          cal,
          objs: await dav.fetchCalendarObjects({
            calendar: cal,
            timeRange: { start: rangeStart.toISOString(), end: rangeEnd.toISOString() },
          }),
        })),
      );
      for (const { cal, objs } of fetched) {
        for (const obj of objs) {
          if (!obj.data) continue;
          let comp: Component;
          try {
            comp = parseIcs(obj.data);
          } catch {
            continue;
          }
          const vevents = comp.getAllSubcomponents("vevent");
          const master = vevents.find((v) => !v.hasProperty("recurrence-id"));
          const exceptions = vevents.filter((v) => v !== master);
          const push = (item: any, s: Time, e: Time, recurring: boolean) => {
            if (s.toJSDate() >= rangeEnd || e.toJSDate() <= rangeStart) return;
            if (q) {
              const hay = `${item.summary ?? ""} ${item.location ?? ""} ${item.description ?? ""}`.toLowerCase();
              if (!hay.includes(q)) return;
            }
            out.push(describeOccurrence(cal, obj, item, s, e, recurring, tz));
          };
          if (!master) {
            for (const v of exceptions) {
              const ev = new ICAL.Event(v);
              push(ev, ev.startDate, ev.endDate, true);
            }
            continue;
          }
          const ev = new ICAL.Event(master);
          for (const x of exceptions) ev.relateException(x);
          if (!ev.isRecurring()) {
            push(ev, ev.startDate, ev.endDate, false);
            continue;
          }
          const it = ev.iterator();
          for (let i = 0, next = it.next(); next && i < 20_000; i++, next = it.next()) {
            const d = ev.getOccurrenceDetails(next);
            if (d.startDate.toJSDate() >= rangeEnd) break;
            push(d.item, d.startDate, d.endDate, true);
          }
        }
      }
      out.sort((x, y) => x.start.localeCompare(y.start));
      return { timezone: tz, count: Math.min(out.length, a.limit), truncated: out.length > a.limit, events: out.slice(0, a.limit) };
    }),
  );

  server.registerTool(
    "create_event",
    {
      title: "Create calendar event",
      description:
        "Create an event. start/end accept YYYY-MM-DD (all-day; end is exclusive and defaults to the next day), " +
        "YYYY-MM-DDTHH:MM (interpreted in `timezone`), or full ISO 8601 with offset. Timed events default to 60 minutes. " +
        "Does not invite attendees.",
      inputSchema: {
        account,
        calendar: z.string().optional().describe("Calendar name or URL. Default: first calendar"),
        summary: z.string().min(1),
        start: z.string(),
        end: z.string().optional(),
        timezone: tzArg,
        location: z.string().optional(),
        description: z.string().optional(),
        rrule: z.string().optional().describe('iCalendar RRULE value, e.g. "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10"'),
        alertMinutesBefore: z.number().int().min(0).max(40_320).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      acct.assertCalendarWritable("create events");
      const tz = a.timezone ?? defaultTz;
      const cal = await resolveCalendar(acct, a.calendar);
      const start = parseWhen(a.start, tz);
      const end: When = a.end
        ? parseWhen(a.end, tz)
        : start.allDay
          ? { allDay: true, date: addDays(start.date, 1) }
          : { allDay: false, instant: new Date(start.instant.getTime() + 3_600_000) };
      if (start.allDay !== end.allDay) throw new Error("start and end must both be dates or both be date-times");
      if (end.allDay && start.allDay && end.date <= start.date) (end as any).date = addDays(start.date, 1);
      if (!end.allDay && !start.allDay && end.instant <= start.instant) throw new Error("end must be after start");
      if (a.rrule) ICAL.Recur.fromString(a.rrule); // validate

      const uid = randomUUID();
      const lines = [
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//fastmail-jmap-mcp//EN", "CALSCALE:GREGORIAN",
        "BEGIN:VEVENT",
        `UID:${uid}`,
        `DTSTAMP:${fmtUtc(new Date())}`,
        dateLine("DTSTART", start, tz, Boolean(a.rrule)),
        dateLine("DTEND", end, tz, Boolean(a.rrule)),
        `SUMMARY:${escapeText(a.summary)}`,
        ...(a.location ? [`LOCATION:${escapeText(a.location)}`] : []),
        ...(a.description ? [`DESCRIPTION:${escapeText(a.description)}`] : []),
        ...(a.rrule ? [`RRULE:${a.rrule}`] : []),
        ...(a.alertMinutesBefore !== undefined
          ? ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(a.summary)}`, `TRIGGER:-PT${a.alertMinutesBefore}M`, "END:VALARM"]
          : []),
        "END:VEVENT", "END:VCALENDAR",
      ];
      // Round-trip through ical.js to validate and fold long lines.
      const ics = new ICAL.Component(ICAL.parse(lines.join("\r\n"))).toString();
      const dav = await acct.caldav();
      const filename = `${uid}.ics`;
      const res = await dav.createCalendarObject({ calendar: cal, iCalString: ics, filename });
      if (!res.ok) throw new Error(`CalDAV create failed: ${res.status} ${await res.text()}`);
      return { created: true, calendar: calName(cal), url: new URL(filename, cal.url).href, uid };
    }),
  );

  server.registerTool(
    "update_event",
    {
      title: "Update calendar event",
      description:
        "Change fields of an existing event (by url from list_events). For recurring events this edits the whole series. " +
        "If only start is changed, the duration is kept. Pass an empty string to clear location/description. " +
        "If the event has attendees and you are the organizer, Fastmail may email them the update.",
      inputSchema: {
        account,
        url: z.string().url(),
        summary: z.string().optional(),
        start: z.string().optional(),
        end: z.string().optional(),
        timezone: tzArg,
        location: z.string().optional(),
        description: z.string().optional(),
        etag: z.string().optional().describe("If given, the update fails if the event changed since it was read"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    handler(async (a: any) => {
      const acct = reg.get(a.account);
      acct.assertCalendarWritable("update events");
      const tz = a.timezone ?? defaultTz;
      const { obj } = await fetchEventObject(acct, a.url);
      const comp = parseIcs(obj.data);
      const master = masterOf(comp);
      const ev = new ICAL.Event(master);
      const recurring = ev.isRecurring();

      for (const [field, prop] of [["summary", "summary"], ["location", "location"], ["description", "description"]] as const) {
        if (a[field] === undefined) continue;
        if (a[field] === "") master.removeAllProperties(prop);
        else master.updatePropertyWithValue(prop, a[field]);
      }

      if (a.start || a.end) {
        const oldStart = ev.startDate;
        const oldEnd = ev.endDate;
        const start: When = a.start
          ? parseWhen(a.start, tz)
          : oldStart.isDate ? { allDay: true, date: oldStart.toString() } : { allDay: false, instant: oldStart.toJSDate() };
        let end: When;
        if (a.end) end = parseWhen(a.end, tz);
        else if (start.allDay) {
          const days = oldStart.isDate ? Math.max(1, Math.round((oldEnd.toJSDate().getTime() - oldStart.toJSDate().getTime()) / 86_400_000)) : 1;
          end = { allDay: true, date: addDays(start.date, days) };
        } else {
          const ms = oldStart.isDate ? 3_600_000 : oldEnd.toJSDate().getTime() - oldStart.toJSDate().getTime();
          end = { allDay: false, instant: new Date(start.instant.getTime() + ms) };
        }
        if (start.allDay !== end.allDay) throw new Error("start and end must both be dates or both be date-times");
        master.removeAllProperties("dtstart");
        master.removeAllProperties("dtend");
        master.removeAllProperties("duration");
        master.addProperty(ICAL.Property.fromString(dateLine("DTSTART", start, tz, recurring)));
        master.addProperty(ICAL.Property.fromString(dateLine("DTEND", end, tz, recurring)));
      }

      const seq = Number(master.getFirstPropertyValue("sequence") ?? 0);
      master.updatePropertyWithValue("sequence", seq + 1);
      master.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
      master.updatePropertyWithValue("last-modified", ICAL.Time.fromJSDate(new Date(), true));

      const dav = await acct.caldav();
      const res = await dav.updateCalendarObject({ calendarObject: { url: obj.url, data: comp.toString(), etag: a.etag ?? obj.etag } });
      if (res.status === 412) throw new Error("Event changed on the server since it was read; fetch it again and retry.");
      if (!res.ok) throw new Error(`CalDAV update failed: ${res.status} ${await res.text()}`);
      return { updated: true, url: obj.url, summary: master.getFirstPropertyValue("summary") };
    }),
  );

  server.registerTool(
    "delete_event",
    {
      title: "Delete calendar event",
      description:
        "Delete an event by url (for recurring events, deletes the whole series). " +
        "If the event has attendees and you are the organizer, Fastmail may email them a cancellation.",
      inputSchema: { account, url: z.string().url(), etag: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    handler(async (a: { account?: string; url: string; etag?: string }) => {
      const acct = reg.get(a.account);
      acct.assertCalendarWritable("delete events");
      const { obj } = await fetchEventObject(acct, a.url);
      const summary = masterOf(parseIcs(obj.data)).getFirstPropertyValue("summary");
      const dav = await acct.caldav();
      const res = await dav.deleteCalendarObject({ calendarObject: { url: obj.url, etag: a.etag ?? obj.etag } });
      if (res.status === 412) throw new Error("Event changed on the server since it was read; fetch it again and retry.");
      if (!res.ok) throw new Error(`CalDAV delete failed: ${res.status} ${await res.text()}`);
      return { deleted: true, url: obj.url, summary };
    }),
  );
}
