// Offline check of the reminder (VTODO) handling. Usage: node test/reminders.test.mjs (after npm run build)
import assert from "node:assert/strict";
import ICAL from "ical.js";
import { buildTodo, completeTodo, describeTodo, instantOf, isReminderList, listName, nextDue, setDue, todoOf } from "../dist/tools/reminders.js";
import { parseIcs, parseWhen } from "../dist/tools/calendar.js";

const TZ = "America/Chicago";
const now = new Date("2026-12-05T18:00:00Z");

// 1. Lists: VTODO-only collections, not event calendars.
assert.equal(isReminderList({ components: ["VTODO"] }), true);
assert.equal(isReminderList({ components: ["VEVENT"] }), false);
assert.equal(isReminderList({ components: ["VEVENT", "VTODO"] }), false);
assert.equal(isReminderList({}), false);
assert.equal(listName({ displayName: "DEFAULT_TASK_CALENDAR_NAME", url: "u" }), "Reminders");
assert.equal(listName({ displayName: "Groceries", url: "u" }), "Groceries");
console.log("✓ reminder lists are VTODO-only collections; Apple's default list reads as Reminders");

// 2. A timed one-off reminder: UTC due, alert at due time, priority, notes.
let ics = buildTodo({ title: "Call the dentist, today", notes: "Line 1\nLine 2", due: parseWhen("2026-12-07T09:30", TZ), priority: "high" }, TZ, now);
let comp = parseIcs(ics);
let t = todoOf(comp);
let r = describeTodo("Reminders", { url: "u" }, t, TZ, now);
assert.equal(r.title, "Call the dentist, today");
assert.equal(r.notes, "Line 1\nLine 2");
assert.equal(r.due, "2026-12-07T15:30:00.000Z");
assert.equal(r.allDay, false);
assert.equal(r.priority, "high");
assert.equal(r.completed, false);
assert.equal(r.overdue, undefined);
assert.equal(t.getAllSubcomponents("valarm").length, 1);
assert.equal(t.getAllSubcomponents("valarm")[0].getFirstPropertyValue("trigger").toJSDate().toISOString(), "2026-12-07T15:30:00.000Z");
console.log("✓ timed reminder: due, alert, priority, notes");

// 3. All-day, overdue, no alert.
r = describeTodo("L", { url: "u" }, todoOf(parseIcs(buildTodo({ title: "x", due: parseWhen("2026-12-04", TZ) }, TZ, now))), TZ, now);
assert.equal(r.due, "2026-12-04");
assert.equal(r.allDay, true);
assert.equal(r.overdue, true);
console.log("✓ all-day reminder and overdue");

// 4. Apple-style monthly repeating reminder: completing records a copy and moves the series on.
ics = buildTodo({ title: "Pay rent", due: parseWhen("2026-12-17", TZ), rrule: "FREQ=MONTHLY;BYMONTHDAY=17" }, TZ, now);
comp = parseIcs(ics);
assert.equal(nextDue(todoOf(comp)).toString(), "2027-01-17");
const done = completeTodo(comp, TZ, now);
assert.equal(done.nextDue, "2027-01-17");
const series = describeTodo("L", { url: "u" }, todoOf(comp), TZ, now);
assert.equal(series.due, "2027-01-17");
assert.equal(series.completed, false);
assert.equal(series.repeats, "FREQ=MONTHLY;BYMONTHDAY=17");
const copy = describeTodo("L", { url: "c" }, todoOf(parseIcs(done.copy)), TZ, now);
assert.equal(copy.completed, true);
assert.equal(copy.due, "2026-12-17");
assert.equal(copy.repeats, undefined);
assert.notEqual(copy.uid, series.uid);
console.log("✓ completing a repeating reminder advances it and keeps a done copy");

// 5. A repeating series with no next occurrence is simply done.
comp = parseIcs(buildTodo({ title: "last", due: parseWhen("2026-12-17", TZ), rrule: "FREQ=MONTHLY;COUNT=1" }, TZ, now));
assert.deepEqual(completeTodo(comp, TZ, now), {});
assert.equal(describeTodo("L", { url: "u" }, todoOf(comp), TZ, now).completed, true);
console.log("✓ a finished series is marked done");

// 6. A timed repeating reminder keeps its wall time across DST (TZID form).
comp = parseIcs(buildTodo({ title: "weekly", due: parseWhen("2027-03-08T09:00", TZ), rrule: "FREQ=WEEKLY" }, TZ, now));
const nd = nextDue(todoOf(comp));
assert.equal(nd.toString(), "2027-03-15T09:00:00");
assert.equal(instantOf(nd, TZ).toISOString(), "2027-03-15T14:00:00.000Z"); // CDT after Mar 14
console.log("✓ repeating timed reminder follows DST");

// 7. Moving the due date moves the alert; clearing it drops both.
comp = parseIcs(buildTodo({ title: "move", due: parseWhen("2026-12-07T09:30", TZ) }, TZ, now));
t = todoOf(comp);
setDue(t, parseWhen("2026-12-08T10:00", TZ), TZ);
assert.equal(instantOf(t.getFirstPropertyValue("due"), TZ).toISOString(), "2026-12-08T16:00:00.000Z");
assert.equal(t.getAllSubcomponents("valarm").length, 1);
assert.equal(t.getAllSubcomponents("valarm")[0].getFirstPropertyValue("trigger").toJSDate().toISOString(), "2026-12-08T16:00:00.000Z");
setDue(t, null, TZ);
assert.equal(t.hasProperty("due"), false);
assert.equal(t.getAllSubcomponents("valarm").length, 0);
console.log("✓ moving and clearing a due date");

// 8. A reminder as Apple writes it (TZID due, relative alarm, X- props) reads correctly.
const apple = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//macOS 27.2//EN",
  "BEGIN:VTODO", "UID:ABC", "DTSTAMP:20261204T120000Z", "SUMMARY:Post-quantum: run the read-only checks",
  "DTSTART;TZID=America/Chicago:20261205T090000", "DUE;TZID=America/Chicago:20261205T090000",
  "PRIORITY:1", "STATUS:NEEDS-ACTION", "X-APPLE-SORT-ORDER:12345",
  "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT0S", "DESCRIPTION:Reminder", "END:VALARM",
  "END:VTODO", "END:VCALENDAR", "",
].join("\r\n");
r = describeTodo("Reminders", { url: "u" }, todoOf(parseIcs(apple)), TZ, now);
assert.equal(r.title, "Post-quantum: run the read-only checks");
assert.equal(r.priority, "high");
assert.equal(r.due, "2026-12-05T15:00:00.000Z");
assert.equal(r.overdue, true);
console.log("✓ Apple-written reminder");
