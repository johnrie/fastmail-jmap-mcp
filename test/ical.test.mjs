// Offline check of the iCalendar handling the calendar tools rely on.
// Usage: node test/ical.test.mjs
import assert from "node:assert/strict";
import ICAL from "ical.js";

// 1. The DTSTART/DTEND lines we generate parse back correctly.
let p = ICAL.Property.fromString("DTSTART;TZID=America/Los_Angeles:20261125T140000");
assert.equal(p.getParameter("tzid"), "America/Los_Angeles");
assert.equal(p.getFirstValue().toString(), "2026-11-25T14:00:00");
p = ICAL.Property.fromString("DTSTART;VALUE=DATE:20261125");
assert.equal(p.getFirstValue().isDate, true);
p = ICAL.Property.fromString("DTSTART:20261125T220000Z");
assert.equal(p.getFirstValue().toJSDate().toISOString(), "2026-11-25T22:00:00.000Z");
console.log("✓ date property lines round-trip");

// 2. A Fastmail-style recurring event (VTIMEZONE + one moved occurrence) expands correctly across DST.
const ics = [
  "BEGIN:VCALENDAR", "VERSION:2.0",
  "BEGIN:VTIMEZONE", "TZID:America/New_York",
  "BEGIN:STANDARD", "DTSTART:19701101T020000", "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU", "TZOFFSETFROM:-0400", "TZOFFSETTO:-0500", "END:STANDARD",
  "BEGIN:DAYLIGHT", "DTSTART:19700308T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0400", "END:DAYLIGHT",
  "END:VTIMEZONE",
  "BEGIN:VEVENT", "UID:u1", "DTSTART;TZID=America/New_York:20250106T090000", "DTEND;TZID=America/New_York:20250106T093000",
  "RRULE:FREQ=WEEKLY;BYDAY=MO", "SUMMARY:Standup", "END:VEVENT",
  "BEGIN:VEVENT", "UID:u1", "RECURRENCE-ID;TZID=America/New_York:20261116T090000",
  "DTSTART;TZID=America/New_York:20261116T110000", "DTEND;TZID=America/New_York:20261116T113000", "SUMMARY:Standup (moved)", "END:VEVENT",
  "END:VCALENDAR", "",
].join("\r\n");
const comp = new ICAL.Component(ICAL.parse(ics));
for (const v of comp.getAllSubcomponents("vtimezone")) ICAL.TimezoneService.register(v);
const vs = comp.getAllSubcomponents("vevent");
const master = vs.find((v) => !v.hasProperty("recurrence-id"));
const ev = new ICAL.Event(master);
vs.filter((v) => v !== master).forEach((x) => ev.relateException(x));
const s = new Date("2026-10-26T00:00:00Z"), e = new Date("2026-11-25T00:00:00Z");
const got = [];
const it = ev.iterator();
for (let i = 0, n = it.next(); n && i < 20000; i++, n = it.next()) {
  const d = ev.getOccurrenceDetails(n);
  if (d.startDate.toJSDate() >= e) break;
  if (d.endDate.toJSDate() > s) got.push(`${d.item.summary}@${d.startDate.toJSDate().toISOString()}`);
}
assert.deepEqual(got, [
  "Standup@2026-10-26T13:00:00.000Z", // EDT (UTC-4)
  "Standup@2026-11-02T14:00:00.000Z", // EST (UTC-5) after DST ends Nov 1
  "Standup@2026-11-09T14:00:00.000Z",
  "Standup (moved)@2026-11-16T16:00:00.000Z",
  "Standup@2026-11-23T14:00:00.000Z",
]);
console.log("✓ recurrence expansion with VTIMEZONE, DST and moved occurrence");
