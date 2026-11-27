import { useMemo, useState } from 'react';
import { Badge, Button, CloseButton, Group, Text } from '@mantine/core';
import { scanDateBounds, isConfiguredWindow, BT_HORIZON_DAYS, type ScanWindow } from '../utils/scan-dates.js';
import { SEB_PARALLEL_DATES as SEB_PARALLEL_HINT } from '../providers/seb.js';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const monthKey = (date: string) => date.slice(0, 7);
const addMonths = (key: string, delta: number) => {
  const [year, month] = key.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const monthLabel = (key: string) => new Date(`${key}-01T12:00:00Z`).toLocaleDateString('en-GB', {month: 'long', year: 'numeric', timeZone: 'UTC'});
const chipLabel = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', {weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC'});
export const windowLabel = (window: ScanWindow) => `${window.start}–${window.end}`;
const WINDOW_COLORS = ['teal', 'violet', 'orange'];

function monthDays(key: string): (string | null)[] {
  const [year, month] = key.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1, 1));
  const lead = (first.getUTCDay() + 6) % 7; // Monday-first
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return [...Array(lead).fill(null), ...Array.from({length: count}, (_, i) => `${key}-${String(i + 1).padStart(2, '0')}`)];
}

/** Off → window 1 → window 2 → window 3 → off, skipping windows that are not set. */
export function nextWindow(current: number | undefined, windows: ScanWindow[]): number | undefined {
  const configured = windows.map((window, index) => isConfiguredWindow(window) ? index + 1 : 0).filter(Boolean);
  return configured.find(number => number > (current ?? 0));
}

/**
 * Month calendar from tomorrow through the scan horizon (about six months). Each tap moves a day
 * to its next time window. Days you already have a court on are marked and not scanned.
 */
export function ScanDatePicker({value, windows, booked, onChange}: {
  value: Record<string, number>;
  windows: ScanWindow[];
  /** Date → short description of your booking that day. */
  booked: Map<string, string>;
  onChange: (days: Record<string, number>) => void;
}) {
  const bounds = useMemo(() => scanDateBounds(), []);
  const firstMonth = monthKey(bounds.tomorrow);
  const lastMonth = monthKey(bounds.lastDate);
  const [month, setMonth] = useState(firstMonth);
  const selectedDates = Object.keys(value).sort();
  const active = selectedDates.filter(date => date >= bounds.tomorrow && date <= bounds.lastDate);
  const expired = selectedDates.length - active.length;
  const unset = active.filter(date => !isConfiguredWindow(windows[value[date] - 1]));
  const bookedSelected = active.filter(date => booked.has(date));
  const scanned = active.filter(date => !booked.has(date) && isConfiguredWindow(windows[value[date] - 1]));
  const anyWindow = windows.some(isConfiguredWindow);
  const set = (date: string, number: number | undefined) => {
    const next = {...value};
    if (number) next[date] = number; else delete next[date];
    onChange(next);
  };
  const months = [month, addMonths(month, 1)].filter(key => key <= lastMonth);

  return (
    <div>
      <Group justify="space-between" mb="xs" wrap="nowrap">
        <Button size="compact-sm" variant="subtle" aria-label="Previous month" disabled={month <= firstMonth} onClick={() => setMonth(addMonths(month, -1))}>‹</Button>
        <Text size="xs" c="dimmed" ta="center">{anyWindow ? 'Tap a day again to switch its time window' : 'Set a time window above first'} · up to {monthLabel(lastMonth)}</Text>
        <Button size="compact-sm" variant="subtle" aria-label="Next month" disabled={addMonths(month, 1) > lastMonth} onClick={() => setMonth(addMonths(month, 1))}>›</Button>
      </Group>
      <Group gap="xs" mb="sm" justify="center" className="dp-legend">
        {windows.map((window, index) => isConfiguredWindow(window) && (
          <span key={index} className={`dp-key dp-w${index + 1}`}><b>{index + 1}</b> {windowLabel(window)}</span>
        ))}
        <span className="dp-key dp-key-booked"><i /> You have a court</span>
      </Group>
      <div className="dp-months">
        {months.map(key => (
          <div key={key} className="dp-month">
            <Text fw={600} size="sm" ta="center" mb={6}>{monthLabel(key)}</Text>
            <div className="dp-grid" role="group" aria-label={monthLabel(key)}>
              {WEEKDAYS.map(day => <span key={day} className="dp-weekday">{day.slice(0, 2)}</span>)}
              {monthDays(key).map((date, index) => {
                if (!date) return <span key={`blank-${index}`} />;
                const inRange = date >= bounds.tomorrow && date <= bounds.lastDate;
                const number = value[date];
                const window = number ? windows[number - 1] : undefined;
                const bookedText = booked.get(date);
                const state = !number ? 'not scanned' : bookedText ? `window ${number}, not scanned: you have a court` : isConfiguredWindow(window) ? `window ${number}, ${windowLabel(window)}` : `window ${number} is not set`;
                return (
                  <button key={date} type="button"
                    className={`dp-day${number ? ` dp-selected dp-w${number}` : ''}${number && !isConfiguredWindow(window) ? ' dp-unset' : ''}${bookedText ? ' dp-booked' : ''}${date === bounds.today ? ' dp-today' : ''}${date > bounds.btEnd ? ' dp-seb-only' : ''}`}
                    disabled={!inRange || (!number && !anyWindow)} aria-pressed={!!number}
                    aria-label={`${chipLabel(date)}, ${state}${bookedText ? ` (${bookedText})` : ''}`}
                    title={bookedText ? `You have a court: ${bookedText}` : undefined}
                    onClick={() => set(date, nextWindow(number, windows))}>
                    {Number(date.slice(8))}
                    {number ? <small>{number}</small> : null}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <Group justify="space-between" mt="sm" wrap="wrap" gap="xs">
        <Text size="sm" fw={600}>
          {scanned.length ? `${scanned.length} day${scanned.length === 1 ? '' : 's'} scanned` : 'No days scanned — scanning is off'}
          {bookedSelected.length > 0 && ` · ${bookedSelected.length} skipped (you have a court)`}
        </Text>
        {selectedDates.length > 0 && <Button size="compact-xs" variant="subtle" color="gray" onClick={() => onChange({})}>Clear all</Button>}
      </Group>
      {active.length > 0 && (
        <Group gap={6} mt={6}>
          {active.map(date => {
            const window = windows[value[date] - 1];
            const bookedText = booked.get(date);
            return (
              <Badge key={date} variant="light" color={bookedText || !isConfiguredWindow(window) ? 'gray' : WINDOW_COLORS[value[date] - 1]} radius="sm" pr={2}
                className={bookedText ? 'dp-chip-booked' : undefined}
                rightSection={<CloseButton size="xs" aria-label={`Remove ${chipLabel(date)}`} onClick={() => set(date, undefined)} />}>
                {chipLabel(date)} · {bookedText ? 'booked' : isConfiguredWindow(window) ? windowLabel(window) : `window ${value[date]} not set`}
              </Badge>
            );
          })}
        </Group>
      )}
      <Text size="xs" c="dimmed" mt="sm">
        Dates use Europe/Vilnius time. Days you already have a court on (either venue) are not scanned; they are scanned again if you cancel.
        Baltic Tennis is checked only for the next {BT_HORIZON_DAYS} days; later dates (dashed) are checked at SEB only.
        {unset.length > 0 && ` ${unset.length} day${unset.length === 1 ? ' uses a window' : 's use windows'} that ${unset.length === 1 ? 'is' : 'are'} not set and ${unset.length === 1 ? 'is' : 'are'} not scanned.`}
        {expired > 0 && ` ${expired} past date${expired === 1 ? ' is' : 's are'} ignored.`}
        {scanned.length > 20 && ` Each SEB check sends ${scanned.length} requests, ${SEB_PARALLEL_HINT} at a time — a longer SEB check interval keeps the load modest.`}
      </Text>
    </div>
  );
}
