import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { bookingKey, bookingStartDate } from './booking-reminders.js';
import { venueDateTime } from './utils/venue-time.js';
import type { Booking } from './providers/types.js';

const DATA_DIR = process.env.DATA_DIR || '/data';
const STATE_PATH = `${DATA_DIR}/calendar-sync.json`;
/** Some calendars (Google in HA) list a new event only after their next refresh. Until then, trust our own record. */
const RECENT_CREATE_MS = 3 * 60 * 60_000;
const MARKER = /\[tennis-radar:([^\]]+)\]/;
const VENUES: Record<Booking['provider'], string> = {SEB: 'SEB Arena', BT: 'Baltic Tennis'};

export interface CalendarEventSummary { uid?: string; description?: string | null }

export interface CalendarApi {
  listEvents(entityId: string, startIso: string, endIso: string): Promise<CalendarEventSummary[]>;
  createEvent(entityId: string, event: NewCalendarEvent): Promise<void>;
  deleteEvent(entityId: string, uid: string): Promise<void>;
}

export interface NewCalendarEvent {
  summary: string;
  description: string;
  location: string;
  start_date_time: string;
  end_date_time: string;
}

export interface CalendarSyncStatus {
  entityId: string;
  at: string;
  created: number;
  deleted: number;
  inCalendar: number;
  errors: string[];
}

/** ISO date-time with the Europe/Vilnius offset, e.g. 2026-12-29T17:30:00+02:00. */
export function vilniusIso(instant: Date): string {
  const {date, time} = venueDateTime(instant);
  const wallClock = Date.parse(`${date}T${time}:00Z`);
  const offset = Math.round((wallClock - Math.floor(instant.getTime() / 60_000) * 60_000) / 60_000);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  return `${date}T${time}:00${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

export function calendarEvent(booking: Booking): NewCalendarEvent | undefined {
  const start = bookingStartDate(booking);
  if (!start) return undefined;
  const end = new Date(start.getTime() + booking.durationMinutes * 60_000);
  const venue = VENUES[booking.provider];
  return {
    summary: `🎾 Tennis · ${booking.courtName}`,
    location: `${venue}, Vilnius`,
    description: [
      `${venue} · ${booking.courtName}`,
      `${booking.startTime}–${booking.endTime} (${booking.durationMinutes} min)${booking.price ? ` · ${booking.price}` : ''}`,
      '',
      `Added by Tennis Radar. It removes this event if the booking is cancelled. [tennis-radar:${bookingKey(booking)}]`,
    ].join('\n'),
    start_date_time: vilniusIso(start),
    end_date_time: vilniusIso(end),
  };
}

/** Start of the booking a key describes (`provider|court|date|time`), or null. */
function keyStart(key: string): Date | null {
  const parts = key.split('|');
  if (parts.length < 4) return null;
  const [provider, date, startTime] = [parts[0], parts.at(-2)!, parts.at(-1)!];
  return bookingStartDate({provider: provider as Booking['provider'], courtName: '', date, startTime, endTime: '', durationMinutes: 0});
}

/**
 * Keeps one calendar event per upcoming booking in a Home Assistant calendar entity. Events it adds
 * carry a marker in their description, so it only ever deletes its own events, and only for venues
 * whose bookings were read successfully.
 */
export class CalendarSync {
  /** Booking key → when we created its event. */
  private recent = new Map<string, number>();
  private running: Promise<CalendarSyncStatus> | undefined;
  status: CalendarSyncStatus | null = null;

  constructor(private api: CalendarApi, private statePath = STATE_PATH, private now = () => Date.now()) {
    this.load();
  }

  /**
   * Runs one sync at a time; a call during a run waits for that run, then syncs again.
   * `fetched`: venues whose bookings were read. `deleteThrough`: last date the booking lookup surely covers;
   * events after it are never removed.
   */
  sync(entityId: string, bookings: Booking[], fetched: Booking['provider'][], deleteThrough: string): Promise<CalendarSyncStatus> {
    const run = (this.running ?? Promise.resolve()).catch(() => undefined)
      .then(() => this.syncOnce(entityId, bookings, fetched, deleteThrough));
    this.running = run.finally(() => { if (this.running === run) this.running = undefined; }) as Promise<CalendarSyncStatus>;
    return run;
  }

  private async syncOnce(entityId: string, bookings: Booking[], fetched: Booking['provider'][], deleteThrough: string): Promise<CalendarSyncStatus> {
    const now = this.now();
    const status: CalendarSyncStatus = {entityId, at: new Date(now).toISOString(), created: 0, deleted: 0, inCalendar: 0, errors: []};
    for (const [key, at] of this.recent) if (now - at > RECENT_CREATE_MS) this.recent.delete(key);

    const lastBooking = bookings.map(booking => booking.date).sort().at(-1) ?? '';
    const endDate = lastBooking > deleteThrough ? lastBooking : deleteThrough;
    const endIso = new Date(Date.parse(`${endDate}T00:00:00Z`) + 2 * 86_400_000).toISOString();
    let events: CalendarEventSummary[];
    try {
      events = await this.api.listEvents(entityId, new Date(now).toISOString(), endIso);
    } catch (error) {
      status.errors.push(`Could not read ${entityId}: ${errorText(error)}`);
      return this.finish(status);
    }

    const ours = new Map<string, string[]>();
    for (const event of events) {
      const key = event.description?.match(MARKER)?.[1];
      if (key) ours.set(key, [...(ours.get(key) ?? []), event.uid ?? '']);
    }

    const upcoming = bookings.filter(booking => {
      const start = bookingStartDate(booking);
      return start && start.getTime() + booking.durationMinutes * 60_000 > now;
    });
    const wanted = new Set(upcoming.map(bookingKey));
    for (const booking of upcoming) {
      const key = bookingKey(booking);
      if (ours.has(key) || this.recent.has(key)) continue;
      const event = calendarEvent(booking);
      if (!event) continue;
      try {
        await this.api.createEvent(entityId, event);
        this.recent.set(key, now);
        status.created++;
      } catch (error) {
        status.errors.push(`Could not add ${booking.courtName} ${booking.date} ${booking.startTime}: ${errorText(error)}`);
      }
    }

    for (const [key, uids] of ours) {
      const provider = key.split('|')[0] as Booking['provider'];
      const start = keyStart(key);
      // Keep the first copy of a wanted booking; remove extra copies and cancelled bookings that have not started.
      const covered = fetched.includes(provider) && !!start && start.getTime() > now && key.split('|').at(-2)! <= deleteThrough;
      const remove = wanted.has(key) ? uids.slice(1) : covered ? uids : [];
      for (const uid of remove) {
        if (!uid) { status.errors.push(`An event for ${key} has no ID and cannot be removed.`); continue; }
        try {
          await this.api.deleteEvent(entityId, uid);
          status.deleted++;
        } catch (error) {
          status.errors.push(`Could not remove the event for ${key.split('|').slice(1).join(' ')}: ${errorText(error)}`);
        }
      }
      if (!wanted.has(key)) this.recent.delete(key);
    }
    status.inCalendar = upcoming.length;
    return this.finish(status);
  }

  private finish(status: CalendarSyncStatus): CalendarSyncStatus {
    this.status = status;
    this.save();
    if (status.created || status.deleted) console.log(`[CalendarSync] ${status.entityId}: added ${status.created}, removed ${status.deleted}`);
    if (status.errors.length) console.warn(`[CalendarSync] ${status.errors.join('; ')}`);
    return status;
  }

  private load(): void {
    if (!existsSync(this.statePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.statePath, 'utf-8')) as {recent?: Record<string, number>};
      for (const [key, at] of Object.entries(raw.recent ?? {})) if (Number.isFinite(at)) this.recent.set(key, at);
    } catch (error) {
      console.warn('[CalendarSync] Failed to load state, starting fresh:', error);
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.statePath), {recursive: true});
      writeFileSync(this.statePath, JSON.stringify({recent: Object.fromEntries(this.recent)}, null, 2));
    } catch (error) {
      console.warn('[CalendarSync] Failed to save state:', error);
    }
  }
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Home Assistant calendar access through the Supervisor proxy. */
export class HomeAssistantCalendarApi implements CalendarApi {
  constructor(private token = process.env.SUPERVISOR_TOKEN ?? '', private baseUrl = 'http://supervisor/core') {}

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.token) throw new Error('Home Assistant access requires SUPERVISOR_TOKEN');
    const response = await fetch(`${this.baseUrl}/api${path}`, {
      ...init,
      signal: AbortSignal.timeout(20_000),
      headers: {Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json'},
    });
    if (!response.ok) throw new Error(`HA API ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return response;
  }

  /** Calendar entities, for the Settings picker. */
  async listCalendars(): Promise<{entity_id: string; name: string}[]> {
    return (await this.request('/calendars')).json();
  }

  async listEvents(entityId: string, startIso: string, endIso: string): Promise<CalendarEventSummary[]> {
    const query = new URLSearchParams({start: startIso, end: endIso});
    return (await this.request(`/calendars/${encodeURIComponent(entityId)}?${query}`)).json();
  }

  async createEvent(entityId: string, event: NewCalendarEvent): Promise<void> {
    await this.request('/services/calendar/create_event', {method: 'POST', body: JSON.stringify({entity_id: entityId, ...event})});
  }

  /** Deleting events is only offered over the WebSocket API (`calendar/event/delete`). */
  async deleteEvent(entityId: string, uid: string): Promise<void> {
    if (!this.token) throw new Error('Home Assistant access requires SUPERVISOR_TOKEN');
    const socket = new WebSocket(`${this.baseUrl.replace(/^http/, 'ws')}/websocket`);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Home Assistant did not answer in time')), 20_000);
        socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Home Assistant WebSocket connection failed')); });
        socket.addEventListener('message', message => {
          const data = JSON.parse(String(message.data));
          if (data.type === 'auth_required') socket.send(JSON.stringify({type: 'auth', access_token: this.token}));
          else if (data.type === 'auth_invalid') { clearTimeout(timer); reject(new Error('Home Assistant rejected the add-on token')); }
          else if (data.type === 'auth_ok') socket.send(JSON.stringify({id: 1, type: 'calendar/event/delete', entity_id: entityId, uid}));
          else if (data.type === 'result' && data.id === 1) {
            clearTimeout(timer);
            if (data.success) resolve();
            else reject(new Error(data.error?.message ?? 'Home Assistant refused to delete the event'));
          }
        });
      });
    } finally {
      socket.close();
    }
  }
}
