import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HoldService, HOLD_COOLDOWN_MS, confirmPagePath } from '../src/holds.js';
import { SebProvider } from '../src/providers/seb.js';
import { BalticTennisProvider } from '../src/providers/baltic-tennis.js';
import { HomeAssistantNotifier } from '../src/notifications.js';
import { mergeConsecutiveBookings } from '../src/providers/manager.js';
import { loadOptions } from '../src/utils/config.js';
import type { Booking, TimeSlot } from '../src/providers/types.js';

const NOW = new Date('2026-11-26T12:00:00Z');
const slot = (extra: Partial<TimeSlot>): TimeSlot => ({courtId: '145', courtName: 'SEB 21', date: '2026-12-02', startTime: '18:00', endTime: '20:00', durationMinutes: 120, status: 'available', provider: 'SEB', ...extra});
const options = (extra = {}) => ({...loadOptions(), seb_auto_hold: true, baltic_tennis_auto_hold: true, preferred_duration_minutes: 60, seb_session_token: 'token', baltic_tennis_username: 'u', baltic_tennis_password: 'p', ...extra});
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tennis-holds-')); vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { rmSync(dir, {recursive: true, force: true}); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function setup(bookings: Booking[] = [], extra = {}) {
  const add = vi.spyOn(SebProvider.prototype, 'addToCart').mockImplementation(async (_slot, save) => { save('CART1'); return {cartCode: 'CART1'}; });
  vi.spyOn(SebProvider.prototype, 'getCart').mockResolvedValue({code: 'CART1', expiresAt: '', serverNow: '', expiresInSeconds: 600, totalEur: 38, rows: [{courtId: '145', from: '', till: '', priceEur: 38}]});
  const put = vi.spyOn(BalticTennisProvider.prototype, 'putIntoCart').mockImplementation(async (_c, date, start) => ({
    cart: {items: [], totalEur: 34, shortfallEur: 0, expiresInSeconds: 590},
    item: {itemId: '38709', date, startTime: start, endTime: '11:00', courtName: 'Hard 3', priceEur: 34}}));
  const store = {get: vi.fn(async () => ({bookings, errors: []})), invalidate: vi.fn()};
  return {add, put, store, holds: new HoldService(() => options(extra), store, join(dir, 'holds.json'))};
}

describe('auto-hold', () => {
  it('holds the soonest matching slot for the preferred length, preferring SEB 21 → 1 on ties', async () => {
    const {add, holds} = setup();
    const hold = await holds.autoHold([
      slot({courtId: '1', courtName: 'SEB 01', date: '2026-12-02', startTime: '18:00'}),
      slot({courtId: '145', courtName: 'SEB 21', date: '2026-12-02', startTime: '18:00'}),
      slot({courtId: 'bt-10', courtName: 'Hard 3', provider: 'BT', date: '2026-12-02', startTime: '18:00'}),
      slot({courtId: '147', courtName: 'Centrinis (CC)', date: '2026-12-01', startTime: '20:00', endTime: '21:00', durationMinutes: 60}),
    ]);
    expect(hold).toMatchObject({courtName: 'Centrinis (CC)', date: '2026-12-01', startTime: '20:00', endTime: '21:00', durationMinutes: 60, totalEur: 38, state: 'held'});
    expect(add).toHaveBeenCalledTimes(1);
    const second = await holds.autoHold([slot({})]);
    expect(second).toBeUndefined(); // one hold at a time
  });
  it('holds Baltic Tennis courts through the venue cart', async () => {
    const {put, holds} = setup();
    const hold = await holds.autoHold([slot({courtId: 'bt-10', courtName: 'Hard 3', provider: 'BT', startTime: '10:00', endTime: '12:00'})]);
    expect(put).toHaveBeenCalledWith('bt-10', '2026-12-02', '10:00', 60);
    expect(hold).toMatchObject({id: 'bt-38709', provider: 'BT', totalEur: 34});
  });
  it('skips days that already have a booking', async () => {
    const booked = setup([{courtName: 'Hard 1', date: '2026-12-02', startTime: '08:00', endTime: '09:00', durationMinutes: 60, provider: 'BT'}]);
    expect(await booked.holds.autoHold([slot({})])).toBeUndefined();
    expect((await booked.holds.autoHold([slot({}), slot({date: '2026-12-03'})]))?.date).toBe('2026-12-03');
  });
  it('holds only at venues with holding on', async () => {
    const off = setup([], {seb_auto_hold: false});
    expect(await off.holds.autoHold([slot({})])).toBeUndefined();
    expect(off.add).not.toHaveBeenCalled();
    // Holding is per venue: Baltic Tennis still holds while SEB only notifies.
    expect((await off.holds.autoHold([slot({}), slot({courtId: 'bt-10', courtName: 'Hard 3', provider: 'BT', startTime: '10:00', endTime: '12:00'})]))?.provider).toBe('BT');
  });
  it('does not hold at a venue that is not scanned', async () => {
    const notScanning = setup([], {seb_enabled: false});
    expect(await notScanning.holds.autoHold([slot({})])).toBeUndefined();
  });
  it('does not hold the same slot again for an hour after it expired unpaid', async () => {
    const {add, holds} = setup();
    await holds.autoHold([slot({})]);
    vi.setSystemTime(NOW.getTime() + 11 * 60_000);
    expect(holds.active).toBeUndefined();
    expect(holds.list()[0].state).toBe('expired');
    expect(await holds.autoHold([slot({})])).toBeUndefined();
    expect(add).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW.getTime() + 11 * 60_000 + HOLD_COOLDOWN_MS + 1);
    expect(await holds.autoHold([slot({})])).toBeDefined();
    expect(add).toHaveBeenCalledTimes(2);
  });
  it('re-reads the SEB cart until the total appears, and fills a missing price later', async () => {
    // Real timers for the re-read delays, but keep the test's date so its court is not in the past.
    vi.useRealTimers();
    vi.useFakeTimers({now: NOW, toFake: ['Date']});
    const {holds} = setup();
    const empty = {code: 'CART1', expiresAt: '', serverNow: '', expiresInSeconds: 600, totalEur: NaN, rows: []};
    const full = {...empty, totalEur: 63, rows: [{courtId: '147', from: '', till: '', priceEur: 63}]};
    const getCart = vi.spyOn(SebProvider.prototype, 'getCart').mockResolvedValueOnce(empty).mockResolvedValueOnce(full);
    expect((await holds.autoHold([slot({})]))?.totalEur).toBe(63);
    expect(getCart).toHaveBeenCalledTimes(2);
    (holds as any).holds.get('CART1').totalEur = null;
    getCart.mockResolvedValue(full);
    await holds.fillMissingPrices();
    expect(holds.list()[0].totalEur).toBe(63);
  });
  it('tries the next match when the first can no longer be held', async () => {
    const {add, holds} = setup();
    add.mockRejectedValueOnce(new Error('SEB cart API rejected the request'));
    const hold = await holds.autoHold([slot({startTime: '18:00'}), slot({courtId: '141', courtName: 'SEB 19', startTime: '19:00', endTime: '20:00', durationMinutes: 60})]);
    expect(hold).toMatchObject({courtName: 'SEB 19', startTime: '19:00'});
  });
});

describe('confirming a hold', () => {
  it('pays only the confirmed price and keeps the hold after a mismatch', async () => {
    const {holds, store} = setup();
    const hold = (await holds.autoHold([slot({})]))!;
    const pay = vi.spyOn(SebProvider.prototype, 'checkoutWithCredit').mockImplementation(async (_c, _s, _m, before) => { before(38); return 38; });
    await expect(holds.pay(hold.id, 30)).rejects.toThrow('not the confirmed €30.00');
    expect(pay).not.toHaveBeenCalled();
    expect((await holds.pay(hold.id, 38)).state).toBe('paid');
    expect(store.invalidate).toHaveBeenCalled();
  });
  it('releases Baltic Tennis holds on the site and starts the cooldown', async () => {
    const {holds} = setup();
    const remove = vi.spyOn(BalticTennisProvider.prototype, 'removeFromCart').mockResolvedValue();
    const hold = (await holds.autoHold([slot({courtId: 'bt-10', courtName: 'Hard 3', provider: 'BT', startTime: '10:00', endTime: '12:00'})]))!;
    expect(await holds.release(hold.id)).toEqual({released: true});
    expect(remove).toHaveBeenCalledWith('38709');
    expect(holds.list()[0].state).toBe('released');
    expect(await holds.autoHold([slot({courtId: 'bt-10', courtName: 'Hard 3', provider: 'BT', startTime: '10:00', endTime: '12:00'})])).toBeUndefined();
  });
  it('keeps holds across a restart and never treats an interrupted payment as unpaid', async () => {
    const {holds} = setup();
    const hold = (await holds.autoHold([slot({})]))!;
    vi.spyOn(SebProvider.prototype, 'checkoutWithCredit').mockImplementation(async (_c, _s, _m, before) => { before(38); throw new Error('Timeout'); });
    await expect(holds.pay(hold.id, 38)).rejects.toThrow('uncertain');
    const saved = JSON.parse(readFileSync(join(dir, 'holds.json'), 'utf8'));
    expect(saved[0]).toMatchObject({state: 'payment_unknown', paymentAttempted: true});
    const restarted = new HoldService(() => options(), {get: async () => ({bookings: [], errors: []}), invalidate: vi.fn()}, join(dir, 'holds.json'));
    expect(restarted.list()[0].state).toBe('payment_unknown');
    await expect(restarted.pay(hold.id, 38)).rejects.toThrow('cannot be paid');
  });
  it('keeps a waiting hold across restarts and setting changes, but not a login change', async () => {
    let current = options();
    const {holds} = setup();
    (holds as any).getOptions = () => current;
    const hold = (await holds.autoHold([slot({})]))!;
    const restarted = new HoldService(() => current, {get: async () => ({bookings: [], errors: []}), invalidate: vi.fn()}, join(dir, 'holds.json'));
    expect(restarted.active?.id).toBe(hold.id);
    current = {...current, seb_poll_interval_seconds: 120};
    restarted.configure();
    expect(restarted.active?.id).toBe(hold.id);
    current = {...current, seb_session_token: 'other-account'};
    restarted.configure();
    expect(restarted.active).toBeUndefined();
    expect(restarted.list()[0].state).toBe('failed');
  });
  it('cancels every part of a merged booking and marks its paid hold cancelled', async () => {
    const merged = mergeConsecutiveBookings([
      {courtName: 'SEB 21 (Vidaus hard)', date: '2026-12-02', startTime: '18:00', endTime: '18:30', durationMinutes: 30, provider: 'SEB', orderIds: ['1']},
      {courtName: 'SEB 21 (Vidaus hard)', date: '2026-12-02', startTime: '18:30', endTime: '19:00', durationMinutes: 30, provider: 'SEB', orderIds: ['2']},
    ]);
    const {holds} = setup();
    const hold = (await holds.autoHold([slot({})]))!;
    vi.spyOn(SebProvider.prototype, 'checkoutWithCredit').mockImplementation(async (_c, _s, _m, before) => { before(38); return 38; });
    await holds.pay(hold.id, 38);
    (holds as any).bookings = {get: async () => ({bookings: merged, errors: []}), invalidate: vi.fn()};
    const cancel = vi.spyOn(SebProvider.prototype, 'cancelOrder').mockResolvedValue();
    expect((await holds.cancel(['1', '2'])).results.every(result => result.ok)).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(holds.list()[0].state).toBe('cancelled');
  });
});

describe('hold notification', () => {
  it('opens the add-on page from the notification and its button, and names the price', async () => {
    vi.stubEnv('HOSTNAME', 'a0d7b954-tennis-radar');
    expect(confirmPagePath()).toBe('/hassio/ingress/a0d7b954_tennis_radar');
    const notifier = new HomeAssistantNotifier();
    const persistent = vi.spyOn(notifier, 'sendPersistentNotification').mockResolvedValue();
    const push = vi.spyOn(notifier, 'sendMobilePush').mockResolvedValue();
    const {holds} = setup();
    const hold = (await holds.autoHold([slot({})]))!;
    await notifier.sendHoldNotification(hold, confirmPagePath(), 'phone', 2);
    const [, title, message, actions, openPath] = push.mock.calls[0];
    expect(title).toBe('🎾 Held: SEB 21 Wed 2 Dec 18:00–19:00');
    expect(message).toContain('€38.00');
    expect(message).toContain('Nothing is paid until you confirm');
    expect(message).toContain('2 more matching slots');
    expect(actions).toEqual([{action: 'URI', title: 'Confirm booking', uri: '/hassio/ingress/a0d7b954_tennis_radar'}]);
    expect(openPath).toBe('/hassio/ingress/a0d7b954_tennis_radar');
    expect(persistent.mock.calls[0][0]).toContain('[Confirm booking](/hassio/ingress/a0d7b954_tennis_radar)');
    vi.unstubAllEnvs();
  });
});
