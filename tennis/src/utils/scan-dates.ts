import { venueDateTime } from './venue-time.js';

/** How far ahead dates can be selected. SEB's price list (booking horizon) runs about six months. */
export const SCAN_HORIZON_MONTHS = 6;
/** Baltic Tennis only receives selected dates this close; its calendar range beyond that is unknown. */
export const BT_HORIZON_DAYS = 14;
/** Each selected day is scanned in one of this many configurable time windows. */
export const SCAN_WINDOW_COUNT = 3;

export interface ScanWindow { start: string; end: string }

export const isConfiguredWindow = (window?: ScanWindow): window is ScanWindow =>
  !!window && /^\d{2}:\d{2}$/.test(window.start) && /^\d{2}:\d{2}$/.test(window.end) && window.start < window.end;

/** The time window a selected day is scanned in, or undefined when the day is off or its window is not set. */
export function windowForDate(options: {scan_days: Record<string, number>; scan_windows: ScanWindow[]}, date: string): ScanWindow | undefined {
  const number = options.scan_days[date];
  const window = number ? options.scan_windows[number - 1] : undefined;
  return isConfiguredWindow(window) ? window : undefined;
}

/** Calendar dates use the courts' timezone, independent of the host timezone. */
export function scanDateBounds(now = new Date(), months = SCAN_HORIZON_MONTHS) {
  const today = venueDateTime(now).date;
  const base = new Date(`${today}T12:00:00Z`);
  const day = (offset: number) => {const date = new Date(base); date.setUTCDate(date.getUTCDate()+offset); return date.toISOString().slice(0,10);};
  const end = new Date(base);
  const originalDay = end.getUTCDate();
  end.setUTCDate(1); end.setUTCMonth(end.getUTCMonth()+months+1); end.setUTCDate(0);
  end.setUTCDate(Math.min(originalDay,end.getUTCDate()));
  return {today,tomorrow:day(1),btEnd:day(BT_HORIZON_DAYS),lastDate:end.toISOString().slice(0,10),day};
}

/**
 * Which selected days are scanned. `selected` are days from tomorrow through the horizon whose
 * window is set; `dates` leaves out days you already have a court on (`booked`). Baltic Tennis
 * only gets `btDates`, the scanned days inside its booking window.
 */
export function scanDatePlan(options: {scan_days: Record<string, number>; scan_windows: ScanWindow[]}, now = new Date(), bookedDates: Iterable<string> = []) {
  const bounds = scanDateBounds(now);
  const booked = new Set(bookedDates);
  const selected = Object.keys(options.scan_days)
    .filter(date => date >= bounds.tomorrow && date <= bounds.lastDate && windowForDate(options, date)).sort();
  const dates = selected.filter(date => !booked.has(date));
  return {
    selected,
    dates,
    btDates: dates.filter(date => date <= bounds.btEnd),
    booked: selected.filter(date => booked.has(date)),
    lastDate: bounds.lastDate,
  };
}
