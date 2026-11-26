import { useMemo, useState } from 'react';
import { Badge, Button, CloseButton, Group, Text } from '@mantine/core';
import { scanDateBounds, BT_HORIZON_DAYS } from '../utils/scan-dates.js';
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

function monthDays(key: string): (string | null)[] {
  const [year, month] = key.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1, 1));
  const lead = (first.getUTCDay() + 6) % 7; // Monday-first
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return [...Array(lead).fill(null), ...Array.from({length: count}, (_, i) => `${key}-${String(i + 1).padStart(2, '0')}`)];
}

/** Multi-date calendar from tomorrow through the scan horizon (about six months). */
export function ScanDatePicker({value, onChange}: {value: string[]; onChange: (dates: string[]) => void}) {
  const bounds = useMemo(() => scanDateBounds(), []);
  const firstMonth = monthKey(bounds.tomorrow);
  const lastMonth = monthKey(bounds.lastDate);
  const [month, setMonth] = useState(firstMonth);
  const selected = new Set(value);
  const active = value.filter(date => date >= bounds.tomorrow && date <= bounds.lastDate).sort();
  const expired = value.length - active.length;
  const toggle = (date: string) => onChange(selected.has(date) ? value.filter(d => d !== date) : [...value, date].sort());
  const months = [month, addMonths(month, 1)].filter(key => key <= lastMonth);

  return (
    <div>
      <Group justify="space-between" mb="xs" wrap="nowrap">
        <Button size="compact-sm" variant="subtle" aria-label="Previous month" disabled={month <= firstMonth} onClick={() => setMonth(addMonths(month, -1))}>‹</Button>
        <Text size="xs" c="dimmed" ta="center">Tap days to select · up to {monthLabel(lastMonth)}</Text>
        <Button size="compact-sm" variant="subtle" aria-label="Next month" disabled={addMonths(month, 1) > lastMonth} onClick={() => setMonth(addMonths(month, 1))}>›</Button>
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
                const isSelected = selected.has(date);
                return (
                  <button key={date} type="button" className={`dp-day${isSelected ? ' dp-selected' : ''}${date === bounds.today ? ' dp-today' : ''}${date > bounds.btEnd ? ' dp-seb-only' : ''}`}
                    disabled={!inRange} aria-pressed={isSelected} aria-label={`${chipLabel(date)}${isSelected ? ', selected' : ''}`} onClick={() => toggle(date)}>
                    {Number(date.slice(8))}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <Group justify="space-between" mt="sm" wrap="wrap" gap="xs">
        <Text size="sm" fw={600}>{active.length ? `${active.length} date${active.length === 1 ? '' : 's'} selected` : 'No dates selected — scanning is off'}</Text>
        {value.length > 0 && <Button size="compact-xs" variant="subtle" color="gray" onClick={() => onChange([])}>Clear all</Button>}
      </Group>
      {active.length > 0 && (
        <Group gap={6} mt={6}>
          {active.map(date => (
            <Badge key={date} variant="light" color={date > bounds.btEnd ? 'gray' : 'teal'} radius="sm" pr={2}
              rightSection={<CloseButton size="xs" aria-label={`Remove ${chipLabel(date)}`} onClick={() => toggle(date)} />}>
              {chipLabel(date)}
            </Badge>
          ))}
        </Group>
      )}
      <Text size="xs" c="dimmed" mt="sm">
        Dates use Europe/Vilnius time. Baltic Tennis is checked only for the next {BT_HORIZON_DAYS} days; later dates (grey) are checked at SEB only.
        {expired > 0 && ` ${expired} past date${expired === 1 ? ' is' : 's are'} ignored.`}
        {active.length > 20 && ` Each check sends ${active.length} SEB requests, ${SEB_PARALLEL_HINT} at a time — a longer check interval keeps the load on SEB modest.`}
      </Text>
    </div>
  );
}
