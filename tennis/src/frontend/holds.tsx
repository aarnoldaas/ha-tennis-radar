import { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, Group, Loader, Modal, Paper, SimpleGrid, Stack, Text, Title } from '@mantine/core';

const BASE = (window as any).INGRESS_PATH || '';
type ProviderKey = 'SEB' | 'BT';

interface Hold { id: string; provider: ProviderKey; courtName: string; date: string; startTime: string; endTime: string; durationMinutes: number; totalEur: number | null; expiresAt: string; createdAt: string; state: string; message?: string }
interface Booking { courtName: string; date: string; startTime: string; endTime: string; durationMinutes: number; price?: string; provider: ProviderKey; orderIds?: string[] }
type Credit = {availableEur: number; heldEur: number};
type Balances = Partial<Record<ProviderKey, Credit | {error: string}>>;
type Notice = {ok: boolean; text: string};

async function api<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, body === undefined ? undefined : {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  } catch {
    throw new Error('Cannot reach Tennis Radar. Check your connection and try again.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error || `Request failed (HTTP ${response.status})`);
  return data as T;
}

const euro = (value: number) => `€${value.toFixed(2)}`;
const venueName = (key: ProviderKey) => key === 'SEB' ? 'SEB Arena' : 'Baltic Tennis';
const accountName = (key: ProviderKey) => key === 'SEB' ? 'SEB account credit' : 'your Baltic Tennis balance';
const longDay = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', {weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC'});
const creditOf = (balances: Balances | null, key: ProviderKey): Credit | null => {
  const value = balances?.[key];
  return value && !('error' in value) ? value : null;
};

function useClock() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  return now;
}

function useBalances() {
  const [balances, setBalances] = useState<Balances | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setBalances(await api<Balances>('/api/balances')); setError(null); }
    catch (err) { setError(err instanceof Error ? err.message : 'Could not load balances'); }
  }, []);
  return {balances, error, load};
}

function BalanceBadges({balances, error}: {balances: Balances | null; error: string | null}) {
  if (error) return <Badge color="red" variant="light" title={error}>Balances unavailable</Badge>;
  return (
    <Group gap="xs">
      {(Object.keys(balances ?? {}) as ProviderKey[]).map(key => {
        const value = balances![key]!;
        const label = key === 'SEB' ? 'SEB credit' : 'Baltic Tennis balance';
        return 'error' in value
          ? <Badge key={key} color="red" variant="light" title={value.error}>{label} unavailable</Badge>
          : <Badge key={key} color="teal" variant="light">{label} {euro(value.availableEur)}</Badge>;
      })}
    </Group>
  );
}

/**
 * Courts the radar held for you. Opening the add-on from the "court held" notification lands
 * here: confirm and pay, or release the court. Polls while a hold is waiting.
 */
export function HoldsPanel({onChanged}: {onChanged?: () => void}) {
  const [holds, setHolds] = useState<Hold[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const {balances, error: balanceError, load: loadBalances} = useBalances();
  const now = useClock();

  const load = useCallback(async () => {
    try { setHolds((await api<{holds: Hold[]}>('/api/holds')).holds); setLoadError(null); }
    catch (err) { setLoadError(err instanceof Error ? err.message : 'Could not load held courts'); }
  }, []);
  useEffect(() => {
    void load(); void loadBalances();
    const id = setInterval(() => void load(), 5000);
    return () => clearInterval(id);
  }, [load, loadBalances]);

  const done = (next: Notice) => { setNotice(next); void load(); void loadBalances(); onChanged?.(); };
  const waiting = (holds ?? []).filter(hold => hold.state === 'held' || hold.state === 'paying');
  // Show recent outcomes (paid, expired, failed…) for an hour so the result of a tap is visible.
  const recent = (holds ?? []).filter(hold => !waiting.includes(hold) && now - Date.parse(hold.createdAt) < 60 * 60_000);

  if (loadError && !holds) return <Alert color="red" variant="light" title="Held courts could not be loaded" mb="lg">{loadError}</Alert>;
  if (!holds || (!waiting.length && !recent.length && !notice)) return null;

  return (
    <Stack gap="sm" mb="xl">
      {waiting.length > 0 && <Title order={3} size="h4">Confirm your court</Title>}
      {notice && <Alert color={notice.ok ? 'green' : 'red'} variant="light" withCloseButton onClose={() => setNotice(null)} title={notice.ok ? 'Done' : 'Not completed'}>{notice.text}</Alert>}
      {loadError && <Alert color="yellow" variant="light">Live updates paused: {loadError}</Alert>}
      {[...waiting, ...recent].map(hold => <HoldCard key={hold.id} hold={hold} now={now} credit={creditOf(balances, hold.provider)} onDone={done} />)}
      {waiting.length > 0 && <BalanceBadges balances={balances} error={balanceError} />}
    </Stack>
  );
}

function HoldCard({hold, now, credit, onDone}: {hold: Hold; now: number; credit: Credit | null; onDone: (notice: Notice) => void}) {
  const [busy, setBusy] = useState<'pay' | 'release' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const left = Math.max(0, Math.round((Date.parse(hold.expiresAt) - now) / 1000));
  const held = hold.state === 'held' && left > 0;
  const tone = hold.state === 'paid' ? 'green' : ['payment_unknown', 'failed'].includes(hold.state) ? 'red' : held ? 'yellow' : 'gray';
  const status: Record<string, string> = {paid: 'Booked', paying: 'Paying…', payment_unknown: 'Payment uncertain', failed: 'Hold failed', expired: 'Hold expired', released: 'Released', cancelled: 'Cancelled'};
  const short = credit && hold.totalEur != null && credit.availableEur < hold.totalEur;

  const pay = async () => {
    setBusy('pay'); setError(null);
    try {
      const result = await api<Hold>(`/api/holds/${encodeURIComponent(hold.id)}/pay`, {confirmedTotalEur: hold.totalEur});
      onDone({ok: true, text: `${result.courtName}, ${longDay(result.date)} ${result.startTime}–${result.endTime}: ${result.message}`});
    } catch (err) { setError(err instanceof Error ? err.message : 'Payment failed'); }
    finally { setBusy(null); }
  };
  const release = async () => {
    setBusy('release'); setError(null);
    try {
      const {released} = await api<{released: boolean}>(`/api/holds/${encodeURIComponent(hold.id)}/release`, {});
      onDone({ok: true, text: held ? (released ? 'Court released. Nothing was paid.' : 'Released. SEB frees the court when its hold expires. Nothing was paid.') : 'Removed from the list.'});
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not release'); }
    finally { setBusy(null); }
  };

  return (
    <Paper withBorder p="md" radius="md" className={`slot-card hold-${tone}`}>
      <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
        <div>
          <Text fw={700}>{held ? `Held for you · ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left` : status[hold.state] ?? (hold.state === 'held' ? 'Hold expired' : hold.state)}</Text>
          <Text size="lg" className="lh-mono" mt={4}>{hold.startTime}–{hold.endTime}</Text>
          <Text size="sm">{hold.courtName} · {longDay(hold.date)} · {venueName(hold.provider)} · {hold.durationMinutes} min</Text>
          {hold.totalEur != null && <Text size="sm" fw={600} mt={4}>{euro(hold.totalEur)}{held ? ` from ${accountName(hold.provider)}${credit ? ` (available ${euro(credit.availableEur)})` : ''}` : ''}</Text>}
          {hold.message && <Text size="xs" c={tone === 'red' ? 'red' : 'dimmed'} mt={4}>{hold.message}</Text>}
          {short && <Text size="xs" c="red" mt={4}>Your balance is lower than the price. Top up at {venueName(hold.provider)} first.</Text>}
          {error && <Text size="sm" c="red" mt={4}>{error}</Text>}
        </div>
        <Stack gap="xs">
          {held && <Button loading={busy === 'pay'} disabled={hold.totalEur == null || !!busy} onClick={() => void pay()}>Confirm and pay{hold.totalEur != null ? ` ${euro(hold.totalEur)}` : ''}</Button>}
          {held && <Button variant="default" loading={busy === 'release'} disabled={!!busy} onClick={() => void release()}>Release court</Button>}
          {!held && hold.state !== 'paying' && <Button size="xs" variant="subtle" color="gray" disabled={!!busy} onClick={() => void release()}>Dismiss</Button>}
        </Stack>
      </Group>
      {held && <Text size="xs" c="dimmed" mt="sm">Confirming completes a paid booking. {hold.provider === 'BT' ? 'Baltic Tennis allows cancelling until 48 hours before the start.' : "SEB's cancellation rules apply."}</Text>}
    </Paper>
  );
}

/** Upcoming bookings at both venues, with cancel where the venue still allows it. */
export function BookingsPanel() {
  const [bookings, setBookings] = useState<Booking[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [cancelling, setCancelling] = useState<Booking | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const {balances, error: balanceError, load: loadBalances} = useBalances();

  const load = useCallback(async () => {
    try {
      const data = await api<{bookings: Booking[]; errors: string[]}>('/api/bookings');
      setBookings(data.bookings ?? []); setErrors(data.errors ?? []);
    } catch (err) { setErrors([err instanceof Error ? err.message : 'Could not load bookings']); setBookings(current => current ?? []); }
  }, []);
  useEffect(() => { void load(); void loadBalances(); }, [load, loadBalances]);

  const cancel = async () => {
    if (!cancelling?.orderIds) return;
    setBusy(true); setError(null);
    try {
      const {results} = await api<{results: {orderId: string; ok: boolean; error?: string}[]}>('/api/bookings/cancel', {orderIds: cancelling.orderIds});
      const failed = results.filter(result => !result.ok);
      const label = `${cancelling.courtName}, ${longDay(cancelling.date)} ${cancelling.startTime}–${cancelling.endTime}`;
      setNotice(failed.length
        ? {ok: false, text: `${label}: ${results.length - failed.length} of ${results.length} parts cancelled. Failed: ${failed.map(result => `${result.orderId} (${result.error})`).join('; ')}.`}
        : {ok: true, text: `${label} cancelled. ${cancelling.provider === 'SEB' ? 'SEB returns the money to your account credit' : 'Baltic Tennis returns the money to your balance'}.`});
      setCancelling(null);
      void load(); void loadBalances();
    } catch (err) { setError(err instanceof Error ? err.message : 'Cancel failed'); }
    finally { setBusy(false); }
  };

  if (bookings === null) return <Loader size="sm" />;
  return (
    <Stack gap="md">
      <Group justify="space-between"><BalanceBadges balances={balances} error={balanceError} /><Button size="xs" variant="default" onClick={() => { void load(); void loadBalances(); }}>Refresh</Button></Group>
      {notice && <Alert color={notice.ok ? 'green' : 'red'} variant="light" withCloseButton onClose={() => setNotice(null)}>{notice.text}</Alert>}
      {errors.length > 0 && <Alert color="red" variant="light" title="Some bookings could not be loaded">{errors.map(item => <div key={item}>{item}</div>)}</Alert>}
      {bookings.length === 0 ? <Text c="dimmed" size="sm">No upcoming bookings.</Text> : (
        <SimpleGrid cols={{base: 1, xs: 2, sm: 3}} spacing="sm">
          {bookings.map(booking => (
            <Paper key={`${booking.provider}-${booking.date}-${booking.startTime}-${booking.courtName}`} withBorder p="sm" radius="md" className={`slot-card ${booking.provider === 'SEB' ? 'lh-provider-seb' : 'lh-provider-baltic'}`}>
              <Group justify="space-between" mb={4}><Text className="lh-mono" fw={600} size="sm">{booking.startTime}–{booking.endTime}</Text><Badge size="xs" variant="light" color="gray">{booking.durationMinutes} min</Badge></Group>
              <Text size="xs" c="dimmed">{longDay(booking.date)} · {booking.courtName}</Text>
              <Group justify="space-between" mt={6}>
                <Text size="xs" c="dimmed">{venueName(booking.provider)}{booking.price ? ` · ${booking.price}` : ''}</Text>
                {booking.orderIds?.length
                  ? <Button size="compact-xs" variant="subtle" color="red" onClick={() => { setError(null); setCancelling(booking); }}>Cancel</Button>
                  : booking.provider === 'BT' && <Button size="compact-xs" variant="subtle" component="a" href="https://savitarna.baltictennis.lt/user/settings?orders" target="_blank" rel="noreferrer" title="Baltic Tennis no longer offers cancelling within 48 hours of the start">Manage ↗</Button>}
              </Group>
            </Paper>
          ))}
        </SimpleGrid>
      )}
      <Modal opened={!!cancelling} onClose={busy ? () => undefined : () => setCancelling(null)} title="Cancel this booking?" centered>
        {cancelling && (
          <Stack gap="sm">
            <Text size="sm">{cancelling.courtName}, {longDay(cancelling.date)} {cancelling.startTime}–{cancelling.endTime}{cancelling.price ? ` · ${cancelling.price}` : ''}.</Text>
            {(cancelling.orderIds?.length ?? 0) > 1 && <Text size="xs" c="dimmed">This booking is stored as {cancelling.orderIds!.length} parts. All of them will be cancelled.</Text>}
            <Text size="xs" c="dimmed">{cancelling.provider === 'SEB' ? "SEB's cancellation rules apply." : 'Baltic Tennis allows cancelling until 48 hours before the start.'} The court is released for other players.</Text>
            {error && <Alert color="red" variant="light" title="Not cancelled">{error}</Alert>}
            <Group gap="xs"><Button color="red" loading={busy} onClick={() => void cancel()}>Cancel booking</Button><Button variant="default" disabled={busy} onClick={() => setCancelling(null)}>Keep it</Button></Group>
          </Stack>
        )}
      </Modal>
    </Stack>
  );
}
