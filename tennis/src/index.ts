import { BookingCache } from './booking-cache.js';
import { loadOptions, validateConfig, getEffectiveIntervalMs, providerEnabled, type AddonOptions, type ProviderKey } from './utils/config.js';
import { createServer, globalState } from './server.js';
import { PollingManager } from './polling.js';
import { CourtProviderManager } from './providers/manager.js';
import { HomeAssistantNotifier } from './notifications.js';
import { BookingReminderManager } from './booking-reminders.js';
import { HoldService, confirmPagePath } from './holds.js';
import { matchingSlots } from './providers/matching.js';
import { scanDatePlan, scanDateBounds } from './utils/scan-dates.js';
import { CalendarSync, HomeAssistantCalendarApi } from './calendar-sync.js';
import type { Booking, TimeSlot } from './providers/types.js';
import type { ProviderErrorInfo } from './providers/manager.js';

// Booking fetches are network-heavy (BT does an HTML scrape with login), so the
// shared HTTP cache refreshes hourly. A cheap in-memory tick re-evaluates the cached
// bookings against the current time every 30 min so threshold crossings are
// detected promptly between fetches.
const BOOKING_TICK_INTERVAL_MS = 30 * 60 * 1000;

let options = loadOptions();
console.log('[TennisRadar] Configuration loaded:', {
  scan_windows: options.scan_windows,
  seb: {scan: options.seb_enabled, hold: options.seb_auto_hold, every_seconds: options.seb_poll_interval_seconds},
  baltic_tennis: {scan: options.baltic_tennis_enabled, hold: options.baltic_tennis_auto_hold, every_seconds: options.baltic_tennis_poll_interval_seconds},
  debug: options.debug,
});

const configWarnings = validateConfig(options);
if (configWarnings.length > 0) {
  console.warn('[TennisRadar] Config warnings:', configWarnings.map(w => w.message).join('; '));
}

const notifier = new HomeAssistantNotifier();
const reminderManager = new BookingReminderManager();
const calendarApi = new HomeAssistantCalendarApi();
const calendarSync = new CalendarSync(calendarApi);
let providerManager = new CourtProviderManager(options);
function createBookingCache(): BookingCache {
  const manager = providerManager;
  return new BookingCache(() => manager.fetchBookings(scanDatePlan(options).selected.at(-1)));
}
let bookingCache = createBookingCache();
// Courts the radar finds are held here until the user confirms and pays on the add-on page.
const holds = new HoldService(() => options, {
  get: () => bookingCache.get(),
  invalidate: () => { bookingCache = createBookingCache(); void refetchBookingsAndTick(); },
});
let configRevision = 0;

// Track which providers we've already sent error notifications for
const notifiedErrors = new Set<string>();

let cachedBookings: Booking[] = [];
let cachedBookingsAt: Date | null = null;

async function tickBookingReminders(): Promise<void> {
  if (cachedBookings.length === 0) return;
  try {
    const due = reminderManager.check(cachedBookings);
    if (due.length === 0) return;
    console.log(`[BookingReminders] Sending ${due.length} reminder(s) from cache (${cachedBookings.length} booking(s))`);
    for (const r of due) {
      await notifier.sendBookingReminder(
        r.booking,
        r.threshold,
        r.hoursUntil,
        options.notify_device || undefined,
      );
    }
  } catch (err) {
    console.error('[BookingReminders] Tick failed:', err);
  }
}

async function refetchBookingsAndTick(): Promise<void> {
  const cache = bookingCache;
  try {
    const { bookings, errors } = await cache.get();
    if (cache !== bookingCache) return;
    if (errors.length > 0) {
      console.warn('[BookingReminders] Some providers failed to return bookings:', errors.join('; '));
    }
    cachedBookings = bookings;
    cachedBookingsAt = new Date();
    console.log(`[BookingReminders] Cached ${bookings.length} booking(s) at ${cachedBookingsAt.toISOString()}`);
    void syncCalendar();
  } catch (err) {
    console.error('[BookingReminders] Fetch failed (keeping previous cache):', err);
  }
  await tickBookingReminders();
}

/** Mirror upcoming bookings into the chosen Home Assistant calendar (e.g. one linked to Google Calendar). */
async function syncCalendar(): Promise<void> {
  const entityId = options.calendar_entity.trim();
  if (!entityId) return;
  const {bookings, fetched = []} = await bookingCache.get();
  // The booking lookup covers at least five months ahead, and every selected day.
  const fiveMonths = scanDateBounds(new Date(), 5).lastDate;
  const latestSelected = scanDatePlan(options).selected.at(-1) ?? '';
  await calendarSync.sync(entityId, bookings, fetched, latestSelected > fiveMonths ? latestSelected : fiveMonths)
    .catch(error => console.error('[CalendarSync] Sync failed:', error));
}

let bookingFetchTimer: ReturnType<typeof setInterval> | null = null;
let bookingTickTimer: ReturnType<typeof setInterval> | null = null;

function startBookingTimers(): void {
  if (bookingFetchTimer) clearInterval(bookingFetchTimer);
  if (bookingTickTimer) clearInterval(bookingTickTimer);
  const revision = configRevision;
  const refresh = async () => {
    await refetchBookingsAndTick();
    if (revision === configRevision) {
      bookingFetchTimer = setTimeout(() => void refresh(), Math.max(1, bookingCache.refreshInMs));
    }
  };
  void refresh();
  bookingTickTimer = setInterval(() => void tickBookingReminders(), BOOKING_TICK_INTERVAL_MS);
}

function stopBookingTimers(): void {
  if (bookingFetchTimer) clearInterval(bookingFetchTimer);
  if (bookingTickTimer) clearInterval(bookingTickTimer);
  bookingFetchTimer = null;
  bookingTickTimer = null;
}

const PROVIDERS: ProviderKey[] = ['SEB', 'BT'];
const slotsByProvider: Record<ProviderKey, TimeSlot[]> = {SEB: [], BT: []};
const statsByProvider: Partial<Record<ProviderKey, {durationMs: number; datesChecked: number; totalSlots: number; at: string}>> = {};

/** Days you already have a court on (either venue) are not scanned. Uses the hourly booking cache. */
async function bookedDates(): Promise<string[]> {
  return (await bookingCache.get()).bookings.map(booking => booking.date);
}

function publishResults(): void {
  globalState.latestResults = PROVIDERS.flatMap(key => slotsByProvider[key]);
  const providerBreakdown: Record<string, number> = {};
  for (const slot of globalState.latestResults) providerBreakdown[slot.provider] = (providerBreakdown[slot.provider] ?? 0) + 1;
  const stats = PROVIDERS.map(key => statsByProvider[key]).filter(stat => !!stat);
  globalState.lastPollTime = stats.map(stat => stat.at).sort().at(-1) ?? null;
  globalState.pollStats = {
    durationMs: Math.max(0, ...stats.map(stat => stat.durationMs)),
    datesChecked: Math.max(0, ...stats.map(stat => stat.datesChecked)),
    totalSlots: globalState.latestResults.length,
    providerBreakdown,
  };
}

/** One venue's check. Each venue runs on its own interval. */
async function scan(key: ProviderKey) {
  const revision = configRevision;
  const manager = providerManager;
  const plan = scanDatePlan(options, new Date(), await bookedDates());
  if (revision !== configRevision) return;
  const dates = key === 'BT' ? plan.btDates : plan.dates;
  const start = Date.now();
  const scanning = providerEnabled(options, key).scan && manager.isScanning(key);
  const result = scanning && dates.length ? await manager.checkAll(dates, key) : {slots: [], errors: globalState.providerErrors as ProviderErrorInfo[]};
  if (revision !== configRevision) return; // Discard results from replaced settings.
  slotsByProvider[key] = result.slots.filter(slot => slot.provider === key && dates.includes(slot.date));
  statsByProvider[key] = {durationMs: Date.now() - start, datesChecked: dates.length, totalSlots: slotsByProvider[key].length, at: new Date().toISOString()};
  publishResults();
  const errors = result.errors;
  globalState.providerErrors = errors;
  globalState.disabledProviders = [];
  for (const name of notifiedErrors) if (!errors.some(error=>error.provider===name)) notifiedErrors.delete(name);
  for (const error of errors) {
    if (error.failures >= 3 && !notifiedErrors.has(error.provider)) {
      notifiedErrors.add(error.provider);
      await notifier.sendError(`Tennis Radar: ${error.provider} is temporarily unavailable after ${error.failures} failures. ${error.error}. Automatic retries continue.`,options.notify_device || undefined);
    }
  }
  const matching = matchingSlots(slotsByProvider[key], options);
  await alertOrHold(key, matching);
  if (scanning) console.log(`[TennisRadar] ${key} scan: ${dates.length} dates, ${matching.length} matching slots${plan.booked.length ? `, ${plan.booked.length} booked day(s) skipped` : ''}.`);
}

/**
 * When holding is on for this venue, hold the soonest matching court and notify the user to
 * confirm it. While a hold waits for the user, that venue sends no other holds or alerts.
 * Falls back to a plain alert when nothing could be held (or holding is off for the venue).
 */
async function alertOrHold(key: ProviderKey, matching: ReturnType<typeof matchingSlots>): Promise<void> {
  if (!matching.length) return;
  const holdEnabled = providerEnabled(options, key).hold;
  if (holdEnabled && holds.active) return;
  const hold = holdEnabled ? await holds.autoHold(matching).catch(error => { console.error('[Holds] Auto-hold failed:', error); return undefined; }) : undefined;
  if (hold) {
    try {
      await notifier.sendHoldNotification(hold, confirmPagePath(), options.notify_device || undefined, matching.length - 1);
    } catch (error) {
      console.error('[Holds] Could not notify about the hold:', error);
    }
    return;
  }
  await notifier.sendCourtAlert(matching,options.notify_device || undefined);
}

const pollers: Record<ProviderKey, PollingManager> = Object.fromEntries(PROVIDERS.map(key => {
  const poller: PollingManager = new PollingManager(async () => {
    await scan(key);
    poller.updateInterval(getEffectiveIntervalMs(options, key));
  }, {intervalMs: getEffectiveIntervalMs(options, key)});
  return [key, poller];
})) as Record<ProviderKey, PollingManager>;
const pollAll = () => { for (const key of PROVIDERS) pollers[key].requestPoll(); };

function onConfigChange(newOptions: AddonOptions) {
  console.log('[TennisRadar] Config updated, reloading providers...');
  configRevision++;
  options = newOptions;
  globalState.latestResults = [];
  providerManager.disposeAll();
  providerManager = new CourtProviderManager(options);
  bookingCache = createBookingCache();
  cachedBookings = [];
  holds.configure();
  globalState.providerErrors = [];
  globalState.disabledProviders = [];
  notifiedErrors.clear();
  slotsByProvider.SEB = []; slotsByProvider.BT = [];
  for (const key of PROVIDERS) pollers[key].updateInterval(getEffectiveIntervalMs(options, key));
  pollAll();
  startBookingTimers();
}

function onResumeProviders() {
  providerManager.resumeAll();
  globalState.providerErrors = [];
  globalState.disabledProviders = [];
  notifiedErrors.clear();
  pollAll();
  console.log('[TennisRadar] All providers resumed via UI');
}

createServer({
  port: 8099,
  getScanStatus: () => Object.fromEntries(PROVIDERS.map(key => [key, pollers[key].getStatus()])),
  getBookedDates: bookedDates,
  testNotification: async () => {
    if (!options.notify_device.trim()) throw new Error('Save a mobile notification device first.');
    await notifier.sendMobilePush(options.notify_device, 'Tennis Radar test', 'Phone notifications are working. Court alerts are sent when selected dates have matching availability.');
  },
  getOptions: () => options,
  getCalendarSync: () => options.calendar_entity.trim() && calendarSync.status?.entityId === options.calendar_entity.trim() ? calendarSync.status : null,
  listCalendars: () => calendarApi.listCalendars(),
  onConfigChange,
  onResumeProviders,
  fetchBookings: () => bookingCache.get(),
  holds,
});
for (const key of PROVIDERS) pollers[key].start();
startBookingTimers();

const shutdown = async (signal: string) => {
  console.log(`[TennisRadar] Received ${signal}, shutting down...`);
  configRevision++;
  stopBookingTimers();
  await Promise.all(PROVIDERS.map(key => pollers[key].stop()));
  providerManager.disposeAll();
  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
