import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CalendarSync, calendarEvent, vilniusIso, type CalendarApi, type CalendarEventSummary } from '../src/calendar-sync.js';
import type { Booking } from '../src/providers/types.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tennis-calendar-')); });
afterEach(() => rmSync(dir, {recursive: true, force: true}));

const now = Date.parse('2026-12-12T10:00:00Z');
const seb: Booking = {provider: 'SEB', courtName: 'SEB 21', date: '2026-12-29', startTime: '17:30', endTime: '19:00', durationMinutes: 90, price: '€63.00'};
const bt: Booking = {provider: 'BT', courtName: 'Court 3', date: '2026-12-20', startTime: '08:00', endTime: '09:00', durationMinutes: 60};

/** An in-memory calendar that stores created events with their description, like HA returns them. */
function fakeCalendar(initial: CalendarEventSummary[] = []) {
  let next = initial.length;
  const events = [...initial];
  const api: CalendarApi & {events: CalendarEventSummary[]} = {
    events,
    listEvents: vi.fn(async () => events.map(event => ({...event}))),
    createEvent: vi.fn(async (_entity, event) => { events.push({uid: `u${++next}`, description: event.description}); }),
    deleteEvent: vi.fn(async (_entity, uid) => { events.splice(events.findIndex(event => event.uid === uid), 1); }),
  };
  return api;
}

it('formats event times in Vilnius time across daylight-saving changes', () => {
  expect(vilniusIso(new Date('2026-12-29T15:30:00Z'))).toBe('2026-12-29T17:30:00+02:00');
  expect(vilniusIso(new Date('2026-07-01T15:30:00Z'))).toBe('2026-07-01T18:30:00+03:00');
  expect(calendarEvent(seb)).toMatchObject({start_date_time: '2026-12-29T17:30:00+02:00', end_date_time: '2026-12-29T19:00:00+02:00', location: 'SEB Arena, Vilnius'});
  expect(calendarEvent(seb)!.description).toContain('[tennis-radar:SEB|SEB 21|2026-12-29|17:30]');
});

it('adds each booking once, also before the calendar lists the new event and after a restart', async () => {
  const api = fakeCalendar();
  const sync = new CalendarSync(api, join(dir, 'state.json'), () => now);
  expect(await sync.sync('calendar.tennis', [seb, bt], ['SEB', 'BT'], '2027-05-12')).toMatchObject({created: 2, deleted: 0, errors: []});
  expect(await sync.sync('calendar.tennis', [seb, bt], ['SEB', 'BT'], '2027-05-12')).toMatchObject({created: 0, deleted: 0});
  // The calendar has not refreshed yet: our own record prevents a duplicate.
  api.events.length = 0;
  const restarted = new CalendarSync(api, join(dir, 'state.json'), () => now + 60_000);
  expect((await restarted.sync('calendar.tennis', [seb, bt], ['SEB', 'BT'], '2027-05-12')).created).toBe(0);
  expect(api.createEvent).toHaveBeenCalledTimes(2);
});

it('removes cancelled bookings and duplicates, but only its own events at venues that answered', async () => {
  const api = fakeCalendar();
  const sync = new CalendarSync(api, join(dir, 'state.json'), () => now);
  await sync.sync('calendar.tennis', [seb, bt], ['SEB', 'BT'], '2027-05-12');
  api.events.push({uid: 'mine', description: 'Dentist'}, {uid: 'dup', description: api.events[0].description});
  // Baltic Tennis failed to answer: its booking stays. SEB answered without the booking: it is cancelled.
  expect(await sync.sync('calendar.tennis', [], ['SEB'], '2027-05-12')).toMatchObject({deleted: 2, errors: []});
  expect(api.events.map(event => event.uid).sort()).toEqual(['mine', 'u2']);
  expect(api.events.find(event => event.uid === 'u2')!.description).toContain('Court 3');
});

it('never removes events after the booking lookup range or that already started, and reports failures', async () => {
  const later = {...seb, date: '2027-06-01'};
  const started = {...bt, date: '2026-12-12', startTime: '11:00', endTime: '12:00'};
  const api = fakeCalendar([
    {uid: 'a', description: calendarEvent(later)!.description},
    {uid: 'b', description: calendarEvent(started)!.description},
  ]);
  const sync = new CalendarSync(api, join(dir, 'state.json'), () => now);
  expect((await sync.sync('calendar.tennis', [], ['SEB', 'BT'], '2027-05-12')).deleted).toBe(0);
  api.listEvents = vi.fn().mockRejectedValue(new Error('HA API 404: Entity not found'));
  expect((await sync.sync('calendar.nope', [seb], ['SEB'], '2027-05-12')).errors[0]).toContain('Could not read calendar.nope');
});
