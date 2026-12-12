import { useState, useEffect, useCallback, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import {
  MantineProvider,
  createTheme,
  Group,
  Stack,
  SimpleGrid,
  Center,
  Badge,
  Card,
  Paper,
  Text,
  Title,
  Button,
  TextInput,
  NumberInput,
  PasswordInput,
  Switch,
  Checkbox,
  Alert,
  Loader,
  Select,
  SegmentedControl,
} from '@mantine/core';
import '@mantine/core/styles.css';
import './custom.css';
import { SEB_PLACE_OPTIONS } from '../providers/seb-places.js';
import { HoldsPanel, BookingsPanel } from './holds.js';
import { ScanDatePicker } from './date-picker.js';
import { isConfiguredWindow, type ScanWindow } from '../utils/scan-dates.js';

const BASE = (window as any).INGRESS_PATH || '';

// ════════════════════════════════════════════════════════════
// Types
// ════════════════════════════════════════════════════════════
interface TimeSlot {
  courtId: string;
  courtName: string;
  date: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  provider: string;
}

interface Config {
  scan_windows: ScanWindow[];
  scan_days: Record<string, number>;
  preferred_duration_minutes: number;
  notify_device: string;
  calendar_entity: string;
  seb_enabled: boolean;
  seb_auto_hold: boolean;
  seb_poll_interval_seconds: number;
  seb_session_token: string;
  seb_places: number[];
  baltic_tennis_enabled: boolean;
  baltic_tennis_auto_hold: boolean;
  baltic_tennis_poll_interval_seconds: number;
  baltic_tennis_username: string;
  baltic_tennis_password: string;
  debug: boolean;
}

// ════════════════════════════════════════════════════════════
// API functions
// ════════════════════════════════════════════════════════════
async function fetchStatus() {
  const res = await fetch(`${BASE}/api/status`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchConfig(): Promise<Config> {
  const res = await fetch(`${BASE}/api/config`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function saveConfig(config: Config): Promise<boolean> {
  const res = await fetch(`${BASE}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  const result = await res.json();
  if (!res.ok || !result.success) throw new Error(`Request failed (${res.status})`);
  return true;
}

async function resumeProviders(): Promise<boolean> {
  const res = await fetch(`${BASE}/api/resume`, { method: 'POST' });
  const result = await res.json();
  if (!res.ok || !result.success) throw new Error(`Request failed (${res.status})`);
  return true;
}

// ════════════════════════════════════════════════════════════
// Helpers
// ════════════════════════════════════════════════════════════
function formatDate(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
}

// ════════════════════════════════════════════════════════════
// Navigation config
// ════════════════════════════════════════════════════════════
type NavPage = 'tennis-courts' | 'tennis-bookings' | 'settings';

interface NavItem {
  page: NavPage;
  label: string;
  icon: string;
}

interface NavGroup {
  label: string;
  icon: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Tennis Radar',
    icon: '🎾',
    items: [
      { page: 'tennis-courts', label: 'Find a court', icon: '◉' },
      { page: 'tennis-bookings', label: 'My bookings', icon: '▤' },
    ],
  },
  {
    label: 'Settings',
    icon: '⚙',
    items: [
      { page: 'settings', label: 'Settings', icon: '⚙' },
    ],
  },
];

function getInitialPage(): NavPage {
  const params = new URLSearchParams(window.location.search);
  const screen = params.get('screen');
  if (screen === 'settings') return 'settings';
  if (screen === 'tennis-bookings') return 'tennis-bookings';
  return 'tennis-courts';
}

// ════════════════════════════════════════════════════════════
// Components
// ════════════════════════════════════════════════════════════

function SlotTable({ slots, hasErrors = false }: { slots: TimeSlot[]; hasErrors?: boolean }) {
  if (!slots || slots.length === 0) {
    return (
      <Center py={48}>
        <Stack align="center" gap="xs">
          <Text size="2.5rem" opacity={0.7}>&#127934;</Text>
          <Text fw={600} size="md">{hasErrors ? 'Availability temporarily incomplete' : 'No courts available'}</Text>
          <Text size="sm" c="dimmed" maw={300} ta="center">
            {hasErrors ? 'Some providers could not be checked. Automatic retries continue.' : "No courts matching your preferences were found. We'll keep checking!"}
          </Text>
        </Stack>
      </Center>
    );
  }

  const byDate: Record<string, TimeSlot[]> = {};
  for (const slot of slots) {
    if (!byDate[slot.date]) byDate[slot.date] = [];
    byDate[slot.date].push(slot);
  }

  return (
    <Stack gap="lg">
      <Group gap="xs" align="baseline">
        <Text size="2rem" fw={700} className="lh-mono" style={{ color: 'var(--lh-accent)' }} lh={1}>{slots.length}</Text>
        <Text size="sm" c="dimmed" fw={500}>
          matching time slot{slots.length !== 1 ? 's' : ''}
        </Text>
      </Group>
      {Object.entries(byDate).sort().map(([date, dateSlots]) => (
        <Stack key={date} gap="sm">
          <Group
            justify="space-between"
            pb={6}
            style={{ borderBottom: '1px solid var(--lh-border)' }}
          >
            <Text fw={600} size="sm" c="dimmed">{formatDate(date)}</Text>
            <Badge size="sm" variant="default" radius="xl">
              {dateSlots.length} slot{dateSlots.length !== 1 ? 's' : ''}
            </Badge>
          </Group>
          <SimpleGrid cols={{ base: 1, xs: 2, sm: 3 }} spacing="sm">
            {dateSlots
              .sort((a, b) => a.startTime.localeCompare(b.startTime))
              .map((s, i) => (
                <Paper key={i} withBorder p="sm" radius="md" className={`slot-card ${s.provider === 'SEB' ? 'lh-provider-seb' : 'lh-provider-baltic'}`}>
                  <Group justify="space-between" mb={4}>
                    <Text className="lh-mono" fw={600} size="sm">
                      {s.startTime} &ndash; {s.endTime}
                    </Text>
                    <Badge size="xs" variant="light" color="gray" radius="xl">
                      {s.durationMinutes} min
                    </Badge>
                  </Group>
                  <Group justify="space-between">
                    <Text size="xs" c="dimmed" truncate>
                      {s.courtName}
                    </Text>
                    <Badge size="xs" variant="dot" color="yellow">
                      {s.provider === 'BT' ? 'Baltic Tennis' : 'SEB Arena'}
                    </Badge>
                  </Group>
                </Paper>
              ))}
          </SimpleGrid>
        </Stack>
      ))}
    </Stack>
  );
}

function CourtsPanel({ status, onSettings, onRefresh }: { status: any; onSettings: () => void; onRefresh: () => void }) {
  const [provider, setProvider] = useState('All venues');
  const [date, setDate] = useState<string | null>(null);
  const slots: TimeSlot[] = status?.availableSlots ?? [];
  const dates = [...new Set(slots.map(slot => slot.date))].sort();
  const visible = slots.filter(slot => (provider === 'All venues' || slot.provider === provider) && (!date || slot.date === date));
  return (
    <>
      <HoldsPanel onChanged={onRefresh} />
      <Paper className="search-hero" p="xl" radius="lg" mb="xl" withBorder>
        <div className="court-art" aria-hidden="true"><i /><b /></div>
        <div className="hero-copy">
          <Text className="eyebrow">YOUR NEXT SESSION</Text>
          <Title order={2}>More tennis.<br />Less checking.</Title>
          <Text c="dimmed" size="sm" mt="sm" maw={360}>Your radar keeps looking for courts that fit your schedule. Find your next time on court below.</Text>
          <Button variant="light" mt="lg" onClick={onSettings}>Edit search preferences ↗</Button>
        </div>
      </Paper>
      <Group justify="space-between" mb="lg" className="results-toolbar">
        <SegmentedControl aria-label="Filter by venue" value={provider} onChange={setProvider} data={[{ value: 'All venues', label: 'All venues' }, { value: 'SEB', label: 'SEB Arena' }, { value: 'BT', label: 'Baltic Tennis' }]} />
        <Select aria-label="Filter by date" placeholder="All dates" clearable value={date} onChange={setDate} data={dates.map(value => ({ value, label: formatDate(value) }))} />
      </Group>
      {!status ? <Center py={48}><Stack align="center"><Loader size="sm" /><Text c="dimmed">Loading your radar…</Text></Stack></Center>
        : status.scanDates && !status.scanDates.dates.length ? <Paper p="xl" withBorder ta="center"><Text fw={600}>{status.scanDates.booked?.length ? 'You have a court on every selected day' : 'No scan days selected'}</Text><Text c="dimmed" size="sm">{status.scanDates.booked?.length ? 'Days you already have a court on are not scanned. Select more days in Settings to keep looking.' : 'Select days in Settings and save to start scanning.'}</Text><Button mt="md" onClick={onSettings}>Choose days</Button></Paper>
        : !status.lastPoll && slots.length === 0 ? <Paper p="xl" withBorder ta="center"><Text fw={600}>Waiting for the first scan</Text><Text c="dimmed" size="sm">Results will appear automatically when the scan finishes.</Text></Paper>
        : slots.length > 0 && visible.length === 0 ? <Paper p="xl" withBorder ta="center"><Text fw={600}>No slots match these filters</Text><Button mt="md" variant="light" onClick={() => { setProvider('All venues'); setDate(null); }}>Clear filters</Button></Paper>
        : <SlotTable slots={visible} hasErrors={status?.providerErrors?.length > 0} />}
      {status?.lastPoll && slots.length === 0 && <Center><Button variant="light" onClick={onSettings}>Adjust dates or times</Button></Center>}
      <details className="scan-details"><summary>Scan details & how holding works</summary>
        <Text size="sm" mt="sm">Scanned days: {status?.scanDates?.dates?.length ? `${status.scanDates.dates.length} (${status.scanDates.dates[0]} – ${status.scanDates.dates.at(-1)}); Baltic Tennis gets ${status.scanDates.btDates.length}` : 'none — scanning off'}{status?.scanDates?.booked?.length ? `; ${status.scanDates.booked.length} skipped because you have a court` : ''}.</Text>
        {status?.scanStatus && ['SEB', 'BT'].map(key => {
          const scanner = status.scanStatus[key];
          return scanner && <Text key={key} size="sm">{key === 'SEB' ? 'SEB Arena' : 'Baltic Tennis'}: {scanner.inProgress ? 'checking now' : scanner.running ? 'scheduled' : 'stopped'}{scanner.nextPoll ? `; next check ${new Date(scanner.nextPoll).toLocaleTimeString()}` : ''}.</Text>;
        })}
        <Text size="sm" mt="sm">When a court matches at a venue with holding on, the radar holds the soonest one for you and sends a notification. Tap it to open this page, then confirm and pay, or release the court. Unconfirmed holds expire after about 10 minutes and that slot is skipped for an hour.</Text>
      {status?.lastPoll && (
        <Group gap={4} mt="md" wrap="wrap">
          <Text size="xs" c="dimmed">
            Last checked: {new Date(status.lastPoll).toLocaleTimeString()}
          </Text>
          {status.pollStats && (
            <>
              <Text size="xs" c="dimmed" opacity={0.4}>|</Text>
              <Text size="xs" c="dimmed">
                {status.pollStats.datesChecked} date
                {status.pollStats.datesChecked !== 1 ? 's' : ''} checked
              </Text>
              <Text size="xs" c="dimmed" opacity={0.4}>|</Text>
              <Text size="xs" c="dimmed">
                {status.totalSlots} total / {(status.availableSlots ?? []).length} matching
              </Text>
              <Text size="xs" c="dimmed" opacity={0.4}>|</Text>
              <Text size="xs" c="dimmed">{status.pollStats.durationMs}ms</Text>
              {Object.keys(status.pollStats.providerBreakdown ?? {}).length > 0 && (
                <>
                  <Text size="xs" c="dimmed" opacity={0.4}>|</Text>
                  <Text size="xs" c="dimmed">
                    {Object.entries(status.pollStats.providerBreakdown)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join(', ')}
                  </Text>
                </>
              )}
            </>
          )}
        </Group>
      )}
      </details>
    </>
  );
}

/** Per-venue switches: hold matches automatically, and how often this venue is checked. */
function ProviderScanControls({hold, interval, scanning, onHold, onInterval}: {
  hold: boolean; interval: number; scanning: boolean; onHold: (value: boolean) => void; onInterval: (value: number) => void;
}) {
  return (
    <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
      <Switch label="Hold matching courts" disabled={!scanning}
        description={scanning ? 'Hold the soonest match (about 10 minutes) and notify you to confirm. Off: only notify.' : 'Turn on scanning to find courts here.'}
        checked={scanning && hold} onChange={e => onHold(e.currentTarget.checked)} />
      <NumberInput label="Check every (seconds)" description="60–120 s keeps the load on the venue low." min={10} max={3600} disabled={!scanning}
        value={interval} onChange={v => onInterval(typeof v === 'number' ? v : interval)} size="sm" />
    </SimpleGrid>
  );
}

interface CalendarSyncStatus { entityId: string; at: string; created: number; deleted: number; inCalendar: number; errors: string[] }

function SettingsPanel({ onSaved, calendarSync }: { onSaved: () => void; calendarSync: CalendarSyncStatus | null }) {
  const [config, setConfig] = useState<Config | null>(null);
  const [saved, setSaved] = useState<Config | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const [pushResult, setPushResult] = useState<{ok: boolean; message: string} | null>(null);
  const [saveResult, setSaveResult] = useState<'ok' | 'error' | null>(null);
  const dirty = JSON.stringify(config) !== JSON.stringify(saved);
  const load = useCallback(async () => {
    setLoadError(false);
    try { const value = await fetchConfig(); setConfig(value); setSaved(value); }
    catch { setLoadError(true); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const update = useCallback((key: keyof Config, value: any) => {
    setSaveResult(null);
    setConfig(prev => (prev ? { ...prev, [key]: value } : prev));
  }, []);
  const [booked, setBooked] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    fetch(`${BASE}/api/bookings`).then(res => res.ok ? res.json() : {bookings: []}).then(result => {
      const map = new Map<string, string>();
      for (const booking of result.bookings ?? []) {
        const text = `${booking.courtName} ${booking.startTime}–${booking.endTime}`;
        map.set(booking.date, map.has(booking.date) ? `${map.get(booking.date)}, ${text}` : text);
      }
      setBooked(map);
    }).catch(() => undefined);
  }, []);
  const [calendars, setCalendars] = useState<{entity_id: string; name: string}[] | null>(null);
  const [calendarsError, setCalendarsError] = useState<string | null>(null);
  useEffect(() => {
    fetch(`${BASE}/api/calendars`).then(async res => {
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || `HTTP ${res.status}`);
      setCalendars(result);
    }).catch(error => setCalendarsError(error instanceof Error ? error.message : 'Calendars could not be listed'));
  }, []);
  const windowError = (window: ScanWindow) => (window.start || window.end) && !isConfiguredWindow(window) ? 'Set both times, start before end.' : undefined;
  const invalidTime = !!config && (config.scan_windows.some(window => !!windowError(window)) || !config.scan_windows.some(isConfiguredWindow));
  const setWindow = (index: number, patch: Partial<ScanWindow>) => {
    if (!config) return;
    update('scan_windows', config.scan_windows.map((window, i) => i === index ? {...window, ...patch} : window));
  };
  const handleSave = async () => {
    if (!config || invalidTime) return;
    setSaving(true);
    setSaveResult(null);
    try { await saveConfig(config); setSaved(config); setSaveResult('ok'); onSaved(); }
    catch { setSaveResult('error'); }
    setSaving(false);
  };
  if (loadError) return <Alert color="red" title="Settings could not be loaded"><Button variant="light" color="red" onClick={load} mt="sm">Try again</Button></Alert>;
  if (!config) return <Center py="xl"><Loader size="sm" /></Center>;
  return (
    <Stack gap="lg" className="settings-form">
      <fieldset disabled={saving} className="settings-fields">
      <Card withBorder radius="md" className="lh-card-accent">
        <Card.Section withBorder inheritPadding py="xs">
          <Text fw={600} size="sm">01 / What times suit you?</Text>
        </Card.Section>
        <Card.Section inheritPadding py="md">
          <Text size="xs" c="dimmed" mb="sm">Set up to three time windows. In the calendar below, tap a day to scan it in window 1, tap again for window 2, then 3, then off.</Text>
          <Stack gap="xs">
            {config.scan_windows.map((window, index) => (
              <div key={index} className="window-row">
                <span className={`dp-key dp-w${index + 1}`}><b>{index + 1}</b></span>
                <TextInput label={index === 0 ? 'Earliest start' : undefined} aria-label={`Window ${index + 1} earliest start`} type="time" size="sm"
                  value={window.start} onChange={e => setWindow(index, {start: e.currentTarget.value})} error={windowError(window)} />
                <TextInput label={index === 0 ? 'Latest finish' : undefined} aria-label={`Window ${index + 1} latest finish`} type="time" size="sm"
                  value={window.end} onChange={e => setWindow(index, {end: e.currentTarget.value})} />
                <Button size="sm" variant="subtle" color="gray" aria-label={`Clear window ${index + 1}`} disabled={!window.start && !window.end}
                  onClick={() => setWindow(index, {start: '', end: ''})}>Clear</Button>
              </div>
            ))}
          </Stack>
          {!config.scan_windows.some(isConfiguredWindow) && <Text size="xs" c="red" mt="xs">Set at least one time window.</Text>}
          <NumberInput
            mt="md"
            maw={260}
            label="Minimum session (minutes)"
            min={30}
            max={180}
            step={30}
            value={config.preferred_duration_minutes}
            onChange={v => update('preferred_duration_minutes', typeof v === 'number' ? v : config.preferred_duration_minutes)}
            size="sm"
          />
        </Card.Section>
      </Card>

      <Card withBorder radius="md">
        <Card.Section withBorder inheritPadding py="xs">
          <Text fw={600} size="sm">02 / Which days?</Text>
        </Card.Section>
        <Card.Section inheritPadding py="md">
          <Text size="xs" c="dimmed" mb="sm">Pick any day from today up to about six months ahead (SEB's booking horizon). Today only looks for times that have not started yet. Each venue checks the selected days on its own interval.</Text>
          <ScanDatePicker value={config.scan_days ?? {}} windows={config.scan_windows} booked={booked} onChange={days => update('scan_days', days)} />
        </Card.Section>
      </Card>

      <Card withBorder radius="md">
        <Card.Section withBorder inheritPadding py="xs">
          <Group justify="space-between" wrap="nowrap">
            <Text fw={600} size="sm">SEB Arena</Text>
            <Switch
              aria-label="Scan SEB Arena"
              label="Scan"
              labelPosition="left"
              checked={config.seb_enabled}
              onChange={e => update('seb_enabled', e.currentTarget.checked)}
              size="sm"
            />
          </Group>
        </Card.Section>
        <Card.Section inheritPadding py="md">
            <Stack gap="sm">
              <ProviderScanControls
                hold={config.seb_auto_hold} interval={config.seb_poll_interval_seconds} scanning={config.seb_enabled}
                onHold={value => update('seb_auto_hold', value)} onInterval={value => update('seb_poll_interval_seconds', value)} />
              <PasswordInput
                label="Session token"
                value={config.seb_session_token}
                onChange={e => update('seb_session_token', e.currentTarget.value)}
                autoComplete="off"
                size="sm"
              />
              <Stack gap={4}>
                <Text size="sm" fw={500}>Court groups</Text>
                <Text size="xs" c="dimmed">Which SEB / Bernardinų sodas court types to scan</Text>
                {SEB_PLACE_OPTIONS.map(place => (
                  <Checkbox
                    key={place.id}
                    label={
                      <div><Text size="sm">{place.label}</Text><Text size="xs" c="dimmed">{place.description}</Text></div>
                    }
                    checked={config.seb_places.includes(place.id)}
                    onChange={e => {
                      const next = e.currentTarget.checked
                        ? [...config.seb_places, place.id]
                        : config.seb_places.filter(id => id !== place.id);
                      update('seb_places', next.sort((a, b) => a - b));
                    }}
                    size="sm"
                  />
                ))}
              </Stack>
            </Stack>
          </Card.Section>
      </Card>

      <Card withBorder radius="md">
        <Card.Section withBorder inheritPadding py="xs">
          <Group justify="space-between" wrap="nowrap">
            <Text fw={600} size="sm">Baltic Tennis</Text>
            <Switch
              aria-label="Scan Baltic Tennis"
              label="Scan"
              labelPosition="left"
              checked={config.baltic_tennis_enabled}
              onChange={e => update('baltic_tennis_enabled', e.currentTarget.checked)}
              size="sm"
            />
          </Group>
        </Card.Section>
        <Card.Section inheritPadding py="md">
            <ProviderScanControls
              hold={config.baltic_tennis_auto_hold} interval={config.baltic_tennis_poll_interval_seconds} scanning={config.baltic_tennis_enabled}
              onHold={value => update('baltic_tennis_auto_hold', value)} onInterval={value => update('baltic_tennis_poll_interval_seconds', value)} />
            <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" mt="sm">
              <TextInput
                label="Username"
                placeholder="email@example.com"
                value={config.baltic_tennis_username}
                onChange={e => update('baltic_tennis_username', e.currentTarget.value)}
                autoComplete="off"
                size="sm"
              />
              <PasswordInput
                label="Password"
                value={config.baltic_tennis_password}
                onChange={e => update('baltic_tennis_password', e.currentTarget.value)}
                autoComplete="off"
                size="sm"
              />
            </SimpleGrid>
            <Text size="xs" c="dimmed" mt="xs">Baltic Tennis is checked for the next 14 days only.</Text>
          </Card.Section>
      </Card>

      <Card withBorder radius="md">
        <Text fw={600} mb={4}>Calendar</Text>
        <Text size="xs" c="dimmed" mb="md">
          Add your bookings to a Home Assistant calendar. To see them in Google Calendar, add the Google Calendar integration in Home Assistant with read-write access and pick that calendar here
          (a separate “Tennis” calendar in Google keeps them apart). Events are added within the hour, or right after you book here, and removed when a booking is cancelled.
        </Text>
        {calendars && calendars.length > 0 ? (
          <Select
            maw={420}
            label="Calendar"
            placeholder="Off — don't add bookings to a calendar"
            data={[
              ...calendars.map(calendar => ({value: calendar.entity_id, label: `${calendar.name} (${calendar.entity_id})`})),
              ...(config.calendar_entity && !calendars.some(calendar => calendar.entity_id === config.calendar_entity)
                ? [{value: config.calendar_entity, label: `${config.calendar_entity} (not found)`}] : []),
            ]}
            value={config.calendar_entity || null}
            onChange={value => update('calendar_entity', value ?? '')}
            clearable
            searchable
            size="sm"
          />
        ) : (
          <TextInput
            maw={420}
            label="Calendar entity"
            placeholder="calendar.tennis"
            description={calendarsError ? `Calendars could not be listed (${calendarsError}). Type the entity ID.` : calendars ? 'No calendars found in Home Assistant. Add the Google Calendar integration first.' : undefined}
            value={config.calendar_entity}
            onChange={e => update('calendar_entity', e.currentTarget.value.trim())}
            size="sm"
          />
        )}
        {config.calendar_entity && calendarSync && calendarSync.entityId === saved?.calendar_entity && (
          <Alert mt="sm" color={calendarSync.errors.length ? 'red' : 'green'} title={calendarSync.errors.length ? 'Calendar sync problem' : undefined}>
            {calendarSync.errors.length
              ? calendarSync.errors.slice(0, 3).join(' · ')
              : `${calendarSync.inCalendar} upcoming booking${calendarSync.inCalendar === 1 ? '' : 's'} in your calendar.`}
            <Text size="xs" c="dimmed" mt={4}>Last synced {new Date(calendarSync.at).toLocaleString('en-GB')}{calendarSync.created || calendarSync.deleted ? ` · added ${calendarSync.created}, removed ${calendarSync.deleted}` : ''}.</Text>
          </Alert>
        )}
      </Card>

      <Card withBorder radius="md">
        <Text fw={600} mb="md">Notifications</Text>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
            <TextInput
              label="Mobile notification device"
              placeholder="e.g. iphone"
              description="Device suffix from your Home Assistant mobile_app notification service. Leave blank for HA notifications only."
              value={config.notify_device}
              onChange={e => update('notify_device', e.currentTarget.value)}
              size="sm"
            />
        </SimpleGrid>
        <Button mt="md" variant="light" loading={testingPush} disabled={dirty || !config.notify_device.trim()} onClick={async () => {
          setTestingPush(true); setPushResult(null);
          try {
            const response = await fetch(`${BASE}/api/notifications/test`, {method: 'POST'});
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Notification delivery failed');
            setPushResult({ok: true, message: 'Home Assistant accepted the test push. Check your phone.'});
          } catch (error) { setPushResult({ok: false, message: error instanceof Error ? error.message : 'Notification test failed'}); }
          finally { setTestingPush(false); }
        }}>Send test notification</Button>
        <Text size="xs" c="dimmed" mt="xs">Save your device first, then test delivery without waiting for an available court.</Text>
        {pushResult && <Alert mt="sm" color={pushResult.ok ? 'green' : 'red'}>{pushResult.message}</Alert>}
        <details className="scan-details"><summary>Advanced options</summary><Switch mt="md" label="Debug logging" description="Include detailed diagnostics in add-on logs." checked={config.debug} onChange={e => update('debug', e.currentTarget.checked)} /></details>
      </Card>
      </fieldset>
      <Group justify="space-between" className="save-bar">
        <div role="status" aria-live="polite">
          <Text size="sm" fw={600}>{saveResult === 'ok' ? 'Preferences saved' : dirty ? 'You have unsaved changes' : 'Your preferences are up to date'}</Text>
          <Text size="xs" c={saveResult === 'error' ? 'red' : 'dimmed'}>{saveResult === 'error' ? 'Could not save. Your edits are still here. Try again.' : 'Saved changes apply to the radar immediately.'}</Text>
        </div>
        <Group gap="xs">
          {dirty && <Button variant="default" disabled={saving} onClick={() => { setConfig(saved); setSaveResult(null); }}>Discard</Button>}
          <Button onClick={handleSave} loading={saving} disabled={!dirty || invalidTime}>Save preferences</Button>
        </Group>
      </Group>
    </Stack>
  );
}

function Sidebar({ activePage, onNavigate, statusBadge }: {
  activePage: NavPage;
  onNavigate: (page: NavPage) => void;
  statusBadge: React.ReactNode;
}) {
  return (
    <nav className="lh-sidebar">
      <div className="lh-sidebar-brand">
        <span className="brand-mark" aria-hidden="true">◉</span><h3>Tennis Radar</h3><Text size="xs" c="dimmed" mt={6}>Make time for your game.</Text>
      </div>

      {NAV_GROUPS.map(group => (
        <div key={group.label} className="lh-sidebar-section">
          <div className="lh-sidebar-section-label">
            <span className="lh-nav-icon">{group.icon}</span> {group.label}
            {group.label === 'Tennis Radar' && (
              <span style={{ marginLeft: 8, display: 'inline-flex' }}>{statusBadge}</span>
            )}
          </div>
          {group.items.map(item => (
            <button
              key={item.page}
              aria-current={activePage === item.page ? 'page' : undefined}
              className={`lh-nav-item ${activePage === item.page ? 'lh-nav-item-active' : ''}`}
              onClick={() => onNavigate(item.page)}
            >
              <span className="lh-nav-icon">{item.icon}</span>
              {item.label}
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}

function BottomTabs({ activePage, onNavigate }: {
  activePage: NavPage;
  onNavigate: (page: NavPage) => void;
}) {
  const tabs: { icon: string; label: string; defaultPage: NavPage }[] = [
    { icon: '◉', label: 'Courts', defaultPage: 'tennis-courts' },
    { icon: '▤', label: 'Bookings', defaultPage: 'tennis-bookings' },
    { icon: '⚙', label: 'Settings', defaultPage: 'settings' },
  ];

  return (
    <div className="lh-bottom-tabs">
      <div className="lh-bottom-tabs-inner">
        {tabs.map(tab => (
          <button
            key={tab.defaultPage}
            aria-current={activePage === tab.defaultPage ? 'page' : undefined}
            className={`lh-bottom-tab ${activePage === tab.defaultPage ? 'lh-bottom-tab-active' : ''}`}
            onClick={() => onNavigate(tab.defaultPage)}
          >
            <span className="lh-bottom-tab-icon">{tab.icon}</span>
            {tab.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function App() {
  const [page, setPage] = useState<NavPage>(getInitialPage);
  const [status, setStatus] = useState<any>(null);
  const [error, setError] = useState(false);
  const [resumeError, setResumeError] = useState(false);
  const [resuming, setResuming] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const data = await fetchStatus();
      setStatus(data);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 10_000);
    return () => clearInterval(id);
  }, [refresh]);

  const navigate = useCallback((newPage: NavPage) => {
    setPage(newPage);
    const url = new URL(window.location.href);
    url.searchParams.delete('screen');
    if (newPage === 'settings') url.searchParams.set('screen', 'settings');
    else if (newPage === 'tennis-bookings') url.searchParams.set('screen', 'tennis-bookings');
    window.history.replaceState({}, '', url.toString());
  }, []);

  const handleResume = useCallback(async () => {
    setResuming(true);
    setResumeError(false);
    try {
      await resumeProviders();
      await refresh();
    } catch {
      setResumeError(true);
    }
    setResuming(false);
  }, [refresh]);

  const configWarnings: { field: string; message: string }[] = status?.configWarnings ?? [];
  const providerErrors: { provider: string; date: string; error: string; time: string; nextRetryAt?: string }[] = status?.providerErrors ?? [];
  const disabledProviders: string[] = status?.disabledProviders ?? [];
  const hasIssues = configWarnings.length > 0 || providerErrors.length > 0 || disabledProviders.length > 0;

  const statusBadge = error ? (
    <span className="lh-status-dot lh-status-dot-red" />
  ) : hasIssues ? (
    <span className="lh-status-dot lh-status-dot-yellow" />
  ) : status ? (
    <span className="lh-status-dot lh-status-dot-green" />
  ) : null;

  const pageTitle = useMemo(() => {
    for (const group of NAV_GROUPS) {
      for (const item of group.items) {
        if (item.page === page) return item.label;
      }
    }
    return '';
  }, [page]);

  const renderContent = () => {
    const tennisWarnings = page !== 'settings' && (
      <>
        {configWarnings.length > 0 && (
          <Alert color="yellow" variant="light" title="Configuration issues" mb="md">
            <ul style={{ margin: 0, paddingLeft: 16 }}>
              {configWarnings.map((w, i) => (
                <li key={i}>{w.message}</li>
              ))}
            </ul>
          </Alert>
        )}
        {(providerErrors.length > 0 || disabledProviders.length > 0) && (
          <Alert color="red" variant="light" title="Provider connection issues" mb="md">
            <ul style={{ margin: 0, paddingLeft: 16 }}>
              {providerErrors.map((e, i) => (
                <li key={i}>
                  {e.provider}: {e.error}
                  {e.nextRetryAt && ` — automatic retry after ${new Date(e.nextRetryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
                </li>
              ))}
              {disabledProviders
                .filter(name => !providerErrors.some(e => e.provider === name))
                .map((name, i) => (
                  <li key={`d-${i}`}>{name}: disabled due to previous error</li>
                ))}
            </ul>
            <Text size="sm" mt="xs">Affected providers will retry automatically. Results may be incomplete.</Text>
            <Button
              variant="light"
              color="red"
              size="xs"
              mt="sm"
              onClick={handleResume}
              loading={resuming}
            >
              Retry connections
            </Button>
          </Alert>
        )}
      </>
    );

    switch (page) {
      case 'tennis-courts':
        return <>{tennisWarnings}<CourtsPanel status={status} onSettings={() => navigate('settings')} onRefresh={refresh} /></>;
      case 'tennis-bookings':
        return <>{tennisWarnings}<BookingsPanel /></>;
      case 'settings':
        return null;
      default:
        return null;
    }
  };

  return (
    <div style={{ display: 'flex', minHeight: '100vh' }}>
      <div style={{ width: 220, flexShrink: 0 }} className="lh-sidebar-wrapper">
        <Sidebar activePage={page} onNavigate={navigate} statusBadge={statusBadge} />
      </div>

      <div style={{ flex: 1, minWidth: 0 }}>
        <main className="lh-content">
          <Group justify="space-between" mb="lg">
            <div><Text className="eyebrow">TENNIS RADAR</Text><Title order={1} size="h2">{pageTitle}</Title><Text c="dimmed" size="sm" mt={4}>{page === 'settings' ? 'Set your schedule. Let the radar do the searching.' : page === 'tennis-bookings' ? 'All your upcoming time on court, in one place.' : 'A good game starts with an open court.'}</Text></div>
            <Badge variant="light" color={error ? 'red' : hasIssues ? 'yellow' : 'teal'} size="lg">{error ? 'Connection lost' : hasIssues ? 'Needs attention' : status ? 'Radar online' : 'Connecting'}</Badge>
          </Group>
          {error && <Alert color="red" title="Cannot reach your radar" mb="md">{status ? 'Showing the last received results. They may be out of date.' : 'Check your connection. We will keep trying automatically.'}<Button variant="light" color="red" size="xs" ml="sm" onClick={refresh}>Try again</Button></Alert>}
          {resumeError && <Alert color="red" mb="md">Could not retry connections. Please try again.</Alert>}
          {renderContent()}
          <div hidden={page !== 'settings'}><SettingsPanel onSaved={refresh} calendarSync={status?.calendarSync ?? null} /></div>
        </main>
      </div>

      <BottomTabs activePage={page} onNavigate={navigate} />
    </div>
  );
}

const theme = createTheme({
  primaryColor: 'teal',
  defaultRadius: 'md',
  fontFamily: "'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif",
  headings: {
    fontFamily: "'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif",
    fontWeight: '700',
  },
  colors: {
    yellow: [
      '#fff9e6', '#fff0bf', '#ffe699', '#ffd966', '#ffcc33',
      '#f5a623', '#d48c1a', '#a87216', '#7a5310', '#4d340a',
    ],
  },
  other: {
    fontMono: "'JetBrains Mono', 'Fira Code', monospace",
  },
});

function mount() {
  const root = document.getElementById('app');
  const app = (
    <MantineProvider theme={theme} defaultColorScheme="dark">
      <App />
    </MantineProvider>
  );
  if (root) {
    createRoot(root).render(app);
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      createRoot(document.getElementById('app')!).render(app);
    });
  }
}
mount();
