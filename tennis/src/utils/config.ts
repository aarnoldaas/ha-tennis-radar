import { scanDatePlan, isConfiguredWindow, SCAN_WINDOW_COUNT, type ScanWindow } from './scan-dates.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { normalizeSebPlaces } from '../providers/seb-places.js';

export type { ScanWindow } from './scan-dates.js';
export type ProviderKey = 'SEB' | 'BT';

export interface AddonOptions {
  /** Three time windows a day can be scanned in. A window with empty times is not configured. */
  scan_windows: ScanWindow[];
  /** Selected days: date (YYYY-MM-DD) → window number 1–3. */
  scan_days: Record<string, number>;
  preferred_duration_minutes: number;
  notify_device: string;
  /** Home Assistant calendar entity (e.g. calendar.tennis) that mirrors your bookings. Empty: off. */
  calendar_entity: string;
  /** SEB: scan for courts, hold matches automatically, and how often to check. */
  seb_enabled: boolean;
  seb_auto_hold: boolean;
  seb_poll_interval_seconds: number;
  seb_session_token: string;
  seb_places: number[];
  /** Baltic Tennis: scan for courts, hold matches automatically, and how often to check. */
  baltic_tennis_enabled: boolean;
  baltic_tennis_auto_hold: boolean;
  baltic_tennis_poll_interval_seconds: number;
  baltic_tennis_username: string;
  baltic_tennis_password: string;
  debug: boolean;
}

const DATA_DIR = process.env.DATA_DIR || '/data';
const CONFIG_PATH = `${DATA_DIR}/config.json`;
const EMPTY_WINDOW: ScanWindow = {start: '', end: ''};
const DEFAULT_INTERVAL_SECONDS = 60;
export const MIN_INTERVAL_SECONDS = 10;

const DEFAULTS: AddonOptions = {
  scan_windows: [{start: '17:00', end: '21:00'}, EMPTY_WINDOW, EMPTY_WINDOW],
  scan_days: {},
  preferred_duration_minutes: 60,
  notify_device: '',
  calendar_entity: '',
  seb_enabled: true,
  seb_auto_hold: true,
  seb_poll_interval_seconds: DEFAULT_INTERVAL_SECONDS,
  seb_session_token: '',
  seb_places: [2, 18],
  baltic_tennis_enabled: true,
  baltic_tennis_auto_hold: true,
  baltic_tennis_poll_interval_seconds: DEFAULT_INTERVAL_SECONDS,
  baltic_tennis_username: '',
  baltic_tennis_password: '',
  debug: false,
};

const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/** Exactly three windows; malformed entries become empty (not configured). */
export function normalizeWindows(value: unknown): ScanWindow[] {
  const list = Array.isArray(value) ? value : [];
  return Array.from({length: SCAN_WINDOW_COUNT}, (_, index) => {
    const window = list[index];
    return window && isTime(window.start) && isTime(window.end) ? {start: window.start, end: window.end} : {...EMPTY_WINDOW};
  });
}

export function normalizeDays(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, number] => isDate(entry[0]) && Number.isInteger(entry[1]) && Number(entry[1]) >= 1 && Number(entry[1]) <= SCAN_WINDOW_COUNT)
    .sort(([a], [b]) => a.localeCompare(b)));
}

// Migrate old keys to the current names and drop unknown/legacy fields.
function migrateKeys(obj: Record<string, any>): Record<string, any> {
  const map: Record<string, string> = {
    teniso_pasaulis_enabled: 'seb_enabled',
    teniso_pasaulis_session_token: 'seb_session_token',
  };
  const result = { ...obj };
  for (const [oldKey, newKey] of Object.entries(map)) {
    if (oldKey in result && !(newKey in result)) {
      result[newKey] = result[oldKey];
    }
    delete result[oldKey];
  }
  // 1.57 and earlier: one time range for every selected date, one hold switch and one interval.
  if (!('scan_windows' in result) && isTime(result.preferred_start_time) && isTime(result.preferred_end_time)) {
    result.scan_windows = [{start: result.preferred_start_time, end: result.preferred_end_time}, EMPTY_WINDOW, EMPTY_WINDOW];
  }
  if (!('scan_days' in result) && Array.isArray(result.scan_dates)) {
    result.scan_days = Object.fromEntries(result.scan_dates.filter(isDate).map((date: string) => [date, 1]));
  }
  for (const prefix of ['seb', 'baltic_tennis']) {
    if (typeof result.auto_hold === 'boolean' && !(`${prefix}_auto_hold` in result)) result[`${prefix}_auto_hold`] = result.auto_hold;
    if (Number.isFinite(result.poll_interval_seconds) && !(`${prefix}_poll_interval_seconds` in result)) {
      result[`${prefix}_poll_interval_seconds`] = result.poll_interval_seconds;
    }
  }
  for (const key of ['preferred_start_time', 'preferred_end_time', 'scan_dates', 'auto_hold', 'poll_interval_seconds']) delete result[key];
  if ('scan_windows' in result) result.scan_windows = normalizeWindows(result.scan_windows);
  if ('scan_days' in result) result.scan_days = normalizeDays(result.scan_days);
  delete result['night_poll_interval_seconds'];
  delete result['baltic_tennis_session_token'];
  if ('teniso_pasaulis_places' in result && !('seb_places' in result)) {
    result['seb_places'] = result['teniso_pasaulis_places'];
  }
  delete result['teniso_pasaulis_sale_point'];
  delete result['teniso_pasaulis_places'];
  delete result['seb_sale_point'];
  delete result['baltic_tennis_place_ids'];
  delete result['alpha_vantage_api_key'];
  delete result['anthropic_api_key'];
  delete result['todo_entity_id'];
  // Separate future scanning was removed: dates are now selected individually up to six months ahead.
  delete result['seb_future_weekdays'];
  delete result['seb_future_interval_hours'];
  delete result['seb_future_months'];
  return result;
}

function withDefaults(saved: Record<string, any>): AddonOptions {
  const migrated = migrateKeys(saved);
  return { ...DEFAULTS, ...migrated, seb_places: normalizeSebPlaces(migrated.seb_places ?? DEFAULTS.seb_places) };
}

export function loadOptions(): AddonOptions {
  if (existsSync(CONFIG_PATH)) {
    try {
      return withDefaults(JSON.parse(readFileSync(CONFIG_PATH, 'utf-8')));
    } catch {
      console.warn('[Config] Failed to parse config.json, using defaults');
    }
  }

  try {
    return withDefaults(JSON.parse(readFileSync(`${DATA_DIR}/options.json`, 'utf-8')));
  } catch {
    // No HA options either — use defaults
  }

  return { ...DEFAULTS };
}

/** Merge a settings update, normalizing windows, days and court groups. */
export function mergeOptions(current: AddonOptions, update: Partial<AddonOptions>): AddonOptions {
  return withDefaults({...current, ...update});
}

export interface ConfigWarning {
  field: string;
  message: string;
}

export function validateConfig(opts: AddonOptions): ConfigWarning[] {
  const warnings: ConfigWarning[] = [];

  if (!opts.scan_windows.some(isConfiguredWindow)) {
    warnings.push({field: 'scan_windows', message: 'Set at least one time window in Settings.'});
  }
  opts.scan_windows.forEach((window, index) => {
    if ((window.start || window.end) && !isConfiguredWindow(window)) {
      warnings.push({field: 'scan_windows', message: `Time window ${index + 1}: the start must be before the end.`});
    }
  });

  if (!scanDatePlan(opts).selected.length) {
    warnings.push({field: 'scan_days', message: 'Scanning is off: select days in Settings and save. Past days are not scanned.'});
  }

  if (!opts.notify_device.trim()) {
    warnings.push({ field: 'notify_device', message: 'No mobile notification device configured — alerts appear only in the Home Assistant notification panel' });
  }

  if (opts.calendar_entity.trim() && !/^calendar\.[a-z0-9_]+$/.test(opts.calendar_entity.trim())) {
    warnings.push({ field: 'calendar_entity', message: 'Calendar sync needs a calendar entity such as calendar.tennis' });
  }

  for (const [field, name] of [['seb_poll_interval_seconds', 'SEB Arena'], ['baltic_tennis_poll_interval_seconds', 'Baltic Tennis']] as const) {
    if (!(opts[field] >= MIN_INTERVAL_SECONDS)) {
      warnings.push({ field, message: `${name} check interval must be at least ${MIN_INTERVAL_SECONDS} seconds` });
    }
  }

  if (opts.preferred_duration_minutes < 30) {
    warnings.push({ field: 'preferred_duration_minutes', message: 'Minimum duration must be at least 30 minutes' });
  }

  if (!opts.seb_enabled && !opts.baltic_tennis_enabled) {
    warnings.push({ field: 'providers', message: 'No providers enabled — no courts will be fetched' });
  }

  if (opts.seb_enabled && !opts.seb_session_token) {
    warnings.push({ field: 'seb_session_token', message: 'SEB Arena is enabled but session token is missing' });
  }

  if (opts.seb_enabled && normalizeSebPlaces(opts.seb_places).length === 0) {
    warnings.push({ field: 'seb_places', message: 'SEB Arena is enabled but no court groups are selected' });
  }

  if (opts.baltic_tennis_enabled) {
    if (!opts.baltic_tennis_username || !opts.baltic_tennis_password) {
      warnings.push({ field: 'baltic_tennis_username', message: 'Baltic Tennis is enabled but username or password is missing' });
    }
  }

  return warnings;
}

export function saveOptions(options: AddonOptions): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(migrateKeys(options), null, 2));
}

/** How often one venue is checked. Never faster than the minimum, whatever was saved. */
export function getEffectiveIntervalMs(opts: AddonOptions, provider: ProviderKey): number {
  const seconds = provider === 'SEB' ? opts.seb_poll_interval_seconds : opts.baltic_tennis_poll_interval_seconds;
  return Math.max(MIN_INTERVAL_SECONDS, Number.isFinite(seconds) ? seconds : DEFAULT_INTERVAL_SECONDS) * 1000;
}

export function providerEnabled(opts: AddonOptions, provider: ProviderKey) {
  return provider === 'SEB'
    ? {scan: opts.seb_enabled, hold: opts.seb_enabled && opts.seb_auto_hold}
    : {scan: opts.baltic_tennis_enabled, hold: opts.baltic_tennis_enabled && opts.baltic_tennis_auto_hold};
}
