import { BookingCache } from './booking-cache.js';
import { loadOptions, validateConfig, getEffectiveIntervalMs, type AddonOptions } from './utils/config.js';
import { createServer, globalState } from './server.js';
import { PollingManager } from './polling.js';
import { CourtProviderManager } from './providers/manager.js';
import { HomeAssistantNotifier } from './notifications.js';
import { BookingReminderManager } from './booking-reminders.js';
import { HoldService, confirmPagePath } from './holds.js';
import { matchingSlots } from './providers/matching.js';
import { scanDatePlan } from './utils/scan-dates.js';
import type { Booking } from './providers/types.js';

// Booking fetches are network-heavy (BT does an HTML scrape with login), so the
// shared HTTP cache refreshes hourly. A cheap in-memory tick re-evaluates the cached
// bookings against the current time every 30 min so threshold crossings are
// detected promptly between fetches.
const BOOKING_TICK_INTERVAL_MS = 30 * 60 * 1000;

let options = loadOptions();
console.log('[TennisRadar] Configuration loaded:', {
  poll_interval_seconds: options.poll_interval_seconds,
  preferred_start_time: options.preferred_start_time,
  preferred_end_time: options.preferred_end_time,
  seb_enabled: options.seb_enabled,
  baltic_tennis_enabled: options.baltic_tennis_enabled,
  debug: options.debug,
});

const configWarnings = validateConfig(options);
if (configWarnings.length > 0) {
  console.warn('[TennisRadar] Config warnings:', configWarnings.map(w => w.message).join('; '));
}

const notifier = new HomeAssistantNotifier();
const reminderManager = new BookingReminderManager();
let providerManager = new CourtProviderManager(options);
function createBookingCache(): BookingCache {
  const manager = providerManager;
  return new BookingCache(() => manager.fetchBookings(scanDatePlan(options).dates.at(-1)));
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
  } catch (err) {
    console.error('[BookingReminders] Fetch failed (keeping previous cache):', err);
  }
  await tickBookingReminders();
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

async function scan() {
  const revision = configRevision;
  const manager = providerManager;
  const {dates} = scanDatePlan(options);
  const start = Date.now();
  const result = manager.hasActiveProviders && dates.length ? await manager.checkAll(dates) : {slots: [], errors: []};
  if (revision !== configRevision) return; // Discard results from replaced settings.
  globalState.lastPollTime = new Date().toISOString();
  globalState.latestResults = result.slots.filter(slot => dates.includes(slot.date));
  const errors = result.errors;
  globalState.providerErrors = errors;
  globalState.disabledProviders = [];
  const providerBreakdown: Record<string, number> = {};
  for (const slot of globalState.latestResults) providerBreakdown[slot.provider]=(providerBreakdown[slot.provider]??0)+1;
  globalState.pollStats = {durationMs:Date.now()-start,datesChecked:dates.length,totalSlots:globalState.latestResults.length,providerBreakdown};
  for (const name of notifiedErrors) if (!errors.some(error=>error.provider===name)) notifiedErrors.delete(name);
  for (const error of errors) {
    if (error.failures >= 3 && !notifiedErrors.has(error.provider)) {
      notifiedErrors.add(error.provider);
      await notifier.sendError(`Tennis Radar: ${error.provider} is temporarily unavailable after ${error.failures} failures. ${error.error}. Automatic retries continue.`,options.notify_device || undefined);
    }
  }
  const matching = matchingSlots(result.slots,options);
  await alertOrHold(matching);
  console.log(`[TennisRadar] Scan: ${dates.length} dates, ${matching.length} matching slots.`);
}

/**
 * With auto-hold on, hold the soonest matching court and notify the user to confirm it.
 * While a hold waits for the user, no other holds or alerts are sent. Falls back to a
 * plain alert when nothing could be held (or auto-hold is off).
 */
async function alertOrHold(matching: ReturnType<typeof matchingSlots>): Promise<void> {
  if (!matching.length) return;
  if (options.auto_hold && holds.active) return;
  const hold = options.auto_hold ? await holds.autoHold(matching).catch(error => { console.error('[Holds] Auto-hold failed:', error); return undefined; }) : undefined;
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

const poller = new PollingManager(async () => {
  await scan();
  poller.updateInterval(getEffectiveIntervalMs(options));
}, {intervalMs:getEffectiveIntervalMs(options)});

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
  poller.updateInterval(getEffectiveIntervalMs(options));
  poller.requestPoll();
  startBookingTimers();
}

function onResumeProviders() {
  providerManager.resumeAll();
  globalState.providerErrors = [];
  globalState.disabledProviders = [];
  notifiedErrors.clear();
  poller.requestPoll();
  console.log('[TennisRadar] All providers resumed via UI');
}

createServer({
  port: 8099,
  getScanStatus: () => poller.getStatus(),
  testNotification: async () => {
    if (!options.notify_device.trim()) throw new Error('Save a mobile notification device first.');
    await notifier.sendMobilePush(options.notify_device, 'Tennis Radar test', 'Phone notifications are working. Court alerts are sent when selected dates have matching availability.');
  },
  getOptions: () => options,
  onConfigChange,
  onResumeProviders,
  fetchBookings: () => bookingCache.get(),
  holds,
});
poller.start();
startBookingTimers();

const shutdown = async (signal: string) => {
  console.log(`[TennisRadar] Received ${signal}, shutting down...`);
  configRevision++;
  stopBookingTimers();
  await poller.stop();
  providerManager.disposeAll();
  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
