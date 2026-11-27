import type { FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { providerEnabled, type AddonOptions } from './utils/config.js';
import type { Booking, TimeSlot } from './providers/types.js';
import { SebProvider } from './providers/seb.js';
import { BalticTennisProvider } from './providers/baltic-tennis.js';
import { bookingSlot } from './providers/matching.js';
import { venueDateTime } from './utils/venue-time.js';

/** A court that was held but not paid is not held again for this long. */
export const HOLD_COOLDOWN_MS = 60 * 60_000;
/** Matching courts tried per scan before falling back to a plain alert. */
const MAX_HOLD_ATTEMPTS = 3;

type ProviderKey = 'SEB' | 'BT';
type BookingResult = { bookings: Booking[]; errors: string[] };

export interface Hold {
  id: string;               // SEB cart code, or bt-<cart item id>
  provider: ProviderKey;
  itemId?: string;          // Baltic Tennis cart item, used to release the hold
  courtId: string;
  courtName: string;
  date: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  totalEur: number | null;
  createdAt: string;
  expiresAt: string;        // ISO instant
  state: 'held' | 'paying' | 'paid' | 'failed' | 'payment_unknown' | 'expired' | 'released' | 'cancelled';
  paymentAttempted?: boolean;
  message?: string;
}

export class HoldError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const slotKey = (slot: {provider: string; courtId: string; date: string; startTime: string}) => `${slot.provider}|${slot.courtId}|${slot.date}|${slot.startTime}`;
const courtNumber = (slot: TimeSlot) => Number(slot.courtName.match(/^SEB\s*0?(\d{1,2})(?:\D|$)/i)?.[1] ?? 0);
const venue = (key: ProviderKey) => key === 'SEB' ? 'SEB' : 'Baltic Tennis';
const account = (key: ProviderKey) => key === 'SEB' ? 'SEB account credit' : 'your Baltic Tennis balance';

/**
 * Holds courts the radar found, so the user only has to confirm and pay. One hold at a
 * time; an unpaid hold's slot is skipped for an hour so a court is not blocked repeatedly.
 */
export class HoldService {
  private holds = new Map<string, Hold>();
  private cooldown = new Map<string, number>();
  private seb: SebProvider | null = null;
  private bt: BalticTennisProvider | null = null;
  private busy = false;
  private credentials: Record<ProviderKey, string> = {SEB: '', BT: ''};

  constructor(
    private getOptions: () => AddonOptions,
    private bookings: { get: () => Promise<BookingResult>; invalidate: () => void },
    private path = `${process.env.DATA_DIR || '/data'}/holds.json`,
    private now: () => number = Date.now,
  ) {
    this.load();
    this.configure();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8'));
      if (!Array.isArray(saved)) return;
      for (const hold of saved as Hold[]) {
        // A restart during payment leaves the result unknown; never retry it automatically.
        if (hold.state === 'paying') { hold.state = hold.paymentAttempted ? 'payment_unknown' : 'held'; }
        this.holds.set(hold.id, hold);
      }
    } catch {
      console.warn('[Holds] Could not read saved holds; starting empty.');
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.path), {recursive: true});
      const recent = [...this.holds.values()].filter(hold => this.now() - Date.parse(hold.createdAt) < 7 * 24 * 60 * 60_000);
      writeFileSync(`${this.path}.tmp`, JSON.stringify(recent), {mode: 0o600});
      renameSync(`${this.path}.tmp`, this.path);
    } catch (error) {
      console.error('[Holds] Could not save holds:', message(error));
    }
  }

  /**
   * Rebuild venue clients at startup and after settings change. A waiting hold survives both,
   * unless that venue's login changed: the hold belongs to the old account's cart.
   */
  configure(): void {
    const options = this.getOptions();
    const previous = this.credentials;
    this.credentials = {SEB: options.seb_session_token, BT: `${options.baltic_tennis_username}\n${options.baltic_tennis_password}`};
    this.seb = options.seb_session_token ? new SebProvider(options.seb_session_token, options.seb_places) : null;
    this.bt = options.baltic_tennis_username && options.baltic_tennis_password
      ? new BalticTennisProvider(options.baltic_tennis_username, options.baltic_tennis_password) : null;
    const started = !previous.SEB && !previous.BT;
    for (const hold of this.holds.values()) {
      if (hold.state === 'held' && !started && previous[hold.provider] !== this.credentials[hold.provider]) {
        this.endUnpaid(hold, 'failed', `${venue(hold.provider)} login changed. This hold was not paid and will expire on its own.`);
      }
    }
    this.save();
  }

  private client(key: ProviderKey): SebProvider | BalticTennisProvider {
    const client = key === 'SEB' ? this.seb : this.bt;
    if (!client) throw new HoldError(400, key === 'SEB' ? 'Add your SEB session token in Settings.' : 'Add your Baltic Tennis login in Settings.');
    return client;
  }

  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (this.busy) throw new HoldError(409, 'Another booking action is still running. Wait for it to finish.');
    this.busy = true;
    try { return await action(); } finally { this.busy = false; }
  }

  private endUnpaid(hold: Hold, state: 'expired' | 'released' | 'failed', text: string): void {
    hold.state = state;
    hold.message = text;
    this.cooldown.set(slotKey(hold), this.now() + HOLD_COOLDOWN_MS);
  }

  private expire(): void {
    let changed = false;
    for (const hold of this.holds.values()) {
      if (hold.state === 'held' && Date.parse(hold.expiresAt) <= this.now()) {
        this.endUnpaid(hold, 'expired', `The ${venue(hold.provider)} hold expired before you confirmed. Nothing was paid.`);
        changed = true;
      }
    }
    for (const [key, until] of this.cooldown) if (until <= this.now()) this.cooldown.delete(key);
    if (changed) this.save();
  }

  /** A hold waiting for the user (or a payment in progress) blocks new holds and alerts. */
  get active(): Hold | undefined {
    this.expire();
    return [...this.holds.values()].find(hold => hold.state === 'held' || hold.state === 'paying');
  }

  list(): Hold[] {
    this.expire();
    return [...this.holds.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
  }

  /**
   * Hold the soonest matching court for the preferred session length, at venues with holding
   * switched on, skipping days that already have a booking. Ties prefer SEB court 21 → 1, then Baltic Tennis. Returns undefined when nothing could be held.
   */
  async autoHold(matching: TimeSlot[]): Promise<Hold | undefined> {
    const options = this.getOptions();
    if (this.active || this.busy) return undefined;
    const length = options.preferred_duration_minutes;
    const {bookings} = await this.bookings.get();
    // A day you already booked (at either venue) is done; don't hold a second court on it.
    const bookedDates = new Set(bookings.map(booking => booking.date));
    const now = venueDateTime(new Date(this.now()));
    const candidates = matching
      .filter(slot => slot.status === 'available' && slot.durationMinutes >= length && providerEnabled(options, slot.provider).hold && (slot.provider === 'SEB' ? this.seb : this.bt))
      .map(slot => bookingSlot(slot, length))
      .filter(slot => !this.cooldown.has(slotKey(slot)) && !bookedDates.has(slot.date) && `${slot.date} ${slot.startTime}` > `${now.date} ${now.time}`)
      .sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime)
        || (a.provider === b.provider ? courtNumber(b) - courtNumber(a) : a.provider === 'SEB' ? -1 : 1));
    for (const slot of candidates.slice(0, MAX_HOLD_ATTEMPTS)) {
      try {
        return await this.exclusive(() => this.hold(slot));
      } catch (error) {
        console.warn(`[Holds] Could not hold ${slot.courtName} ${slot.date} ${slot.startTime}: ${message(error)}`);
        this.cooldown.set(slotKey(slot), this.now() + HOLD_COOLDOWN_MS);
      }
    }
    return undefined;
  }

  private async hold(slot: TimeSlot): Promise<Hold> {
    const base = {provider: slot.provider, courtId: slot.courtId, courtName: slot.courtName, date: slot.date, startTime: slot.startTime,
      endTime: slot.endTime, durationMinutes: slot.durationMinutes, state: 'held' as const, createdAt: new Date(this.now()).toISOString()};
    let hold: Hold | undefined;
    try {
      if (slot.provider === 'BT') {
        const {cart, item} = await (this.client('BT') as BalticTennisProvider).putIntoCart(slot.courtId, slot.date, slot.startTime, slot.durationMinutes);
        hold = {...base, id: `bt-${item.itemId}`, itemId: item.itemId, totalEur: Number.isFinite(item.priceEur) ? item.priceEur : null,
          expiresAt: new Date(this.now() + (cart.expiresInSeconds ?? 600) * 1000).toISOString()};
        if (cart.items.length > 1) hold.message = 'Your Baltic Tennis cart also has other items. Remove them on the site before confirming.';
        this.holds.set(hold.id, hold);
      } else {
        const seb = this.client('SEB') as SebProvider;
        const added = await seb.addToCart(slot, code => {
          hold = {...base, id: code, totalEur: null, expiresAt: new Date(this.now() + 10 * 60_000).toISOString()};
          this.holds.set(code, hold);
          this.save();
        });
        const cart = await this.readSebCart(seb, added.cartCode);
        hold!.totalEur = cart && Number.isFinite(cart.totalEur) ? cart.totalEur : null;
        if (cart && cart.expiresInSeconds > 0) hold!.expiresAt = new Date(this.now() + cart.expiresInSeconds * 1000).toISOString();
        if (added.warning) hold!.message = added.warning;
      }
      console.log(`[Holds] Holding ${hold!.courtName} ${hold!.date} ${hold!.startTime}–${hold!.endTime} for €${hold!.totalEur ?? '?'} until ${hold!.expiresAt}`);
      return hold!;
    } catch (error) {
      if (hold) this.endUnpaid(hold, 'failed', `${message(error)}. A temporary ${venue(slot.provider)} cart may still hold this court until it expires. Nothing was paid.`);
      throw error;
    } finally {
      this.save();
    }
  }

  /** SEB fills in the cart total a moment after the court is added (its own site re-reads the cart too). */
  private async readSebCart(seb: SebProvider, code: string, attempts = 4) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 750));
      const cart = await seb.getCart(code).catch(() => undefined);
      if (cart && cart.rows.length && Number.isFinite(cart.totalEur) && cart.totalEur > 0) return cart;
    }
    return undefined;
  }

  /** Fill in a waiting SEB hold's price if it was not known when the court was held. */
  async fillMissingPrices(): Promise<void> {
    if (!this.seb || this.busy) return;
    const missing = [...this.holds.values()].filter(hold => hold.state === 'held' && hold.provider === 'SEB' && hold.totalEur === null);
    for (const hold of missing) {
      const cart = await this.readSebCart(this.seb, hold.id, 1);
      if (cart) { hold.totalEur = cart.totalEur; this.save(); }
    }
  }

  /** Pay a hold from the venue account. `confirmedTotalEur` must equal the price the user confirmed. */
  pay(id: string, confirmedTotalEur: unknown): Promise<Hold> {
    return this.exclusive(async () => {
      this.expire();
      const hold = this.holds.get(id);
      if (!hold) throw new HoldError(404, 'This hold is no longer known. Wait for the radar to hold a court again.');
      const client = this.client(hold.provider);
      if (hold.state !== 'held') throw new HoldError(409, hold.state === 'expired' ? 'This hold expired. Nothing was paid.' : `This hold is ${hold.state.replace('_', ' ')} and cannot be paid.`);
      const confirmed = Number(confirmedTotalEur);
      if (!Number.isFinite(confirmed) || confirmed <= 0) throw new HoldError(400, 'Confirm the price before paying.');
      if (hold.totalEur !== null && Math.round(hold.totalEur * 100) !== Math.round(confirmed * 100)) {
        throw new HoldError(409, `The cart total is €${hold.totalEur.toFixed(2)}, not the confirmed €${confirmed.toFixed(2)}. Review the price and confirm again.`);
      }
      hold.state = 'paying';
      hold.message = undefined;
      this.save();
      try {
        let amount: number;
        if (hold.provider === 'BT') {
          amount = (await (client as BalticTennisProvider).checkout(hold, confirmed, () => { hold.paymentAttempted = true; this.save(); })).amountEur;
        } else {
          const slot: TimeSlot = {courtId: hold.courtId, courtName: hold.courtName, date: hold.date, startTime: hold.startTime, endTime: hold.endTime,
            durationMinutes: hold.durationMinutes, status: 'available', provider: 'SEB'};
          amount = await (client as SebProvider).checkoutWithCredit(hold.id, slot, confirmed, () => { hold.paymentAttempted = true; this.save(); });
        }
        hold.state = 'paid';
        hold.totalEur = amount;
        hold.message = `Booked and paid €${amount.toFixed(2)} from ${account(hold.provider)}.`;
        return hold;
      } catch (error) {
        if (hold.paymentAttempted) {
          hold.state = 'payment_unknown';
          hold.message = `${message(error)}. The payment result is uncertain. Check My bookings and ${account(hold.provider)} before trying again.`;
        } else if (/expired|empty/i.test(message(error))) {
          this.endUnpaid(hold, 'expired', `${message(error)}. Nothing was paid.`);
        } else {
          hold.state = 'held';
          hold.message = `${message(error)}. Nothing was paid.`;
        }
        throw new HoldError(502, hold.message!);
      } finally {
        if (hold.paymentAttempted) this.bookings.invalidate();
        this.save();
      }
    });
  }

  /** Give the court back. Baltic Tennis removes it from the cart; SEB has no release request, so its hold just expires. */
  release(id: string): Promise<{released: boolean}> {
    return this.exclusive(async () => {
      const hold = this.holds.get(id);
      if (!hold) return {released: false};
      if (hold.state === 'paying') throw new HoldError(409, 'Payment is still running.');
      let released = false;
      if (hold.state === 'held') {
        if (hold.provider === 'BT' && hold.itemId) {
          try { await (this.client('BT') as BalticTennisProvider).removeFromCart(hold.itemId); released = true; }
          catch (error) { throw new HoldError(502, `Could not remove the court from the Baltic Tennis cart: ${message(error)}`); }
        }
        this.endUnpaid(hold, 'released', released ? 'Released. Nothing was paid.' : 'Released here. SEB frees the court when its hold expires. Nothing was paid.');
      } else {
        this.holds.delete(id);
      }
      this.save();
      return {released};
    });
  }

  /** Cancel every order line of one booking. IDs are checked against the current bookings first. */
  cancel(orderIds: unknown): Promise<{results: {orderId: string; ok: boolean; error?: string}[]}> {
    return this.exclusive(async () => {
      if (!Array.isArray(orderIds) || !orderIds.length || orderIds.some(id => typeof id !== 'string' || !/^\d+$/.test(id))) {
        throw new HoldError(400, 'Choose a booking to cancel.');
      }
      const {bookings, errors} = await this.bookings.get();
      const known = new Map(bookings.flatMap(booking => (booking.orderIds ?? []).map(id => [id, booking] as const)));
      if ((orderIds as string[]).some(id => !known.has(id))) {
        throw new HoldError(409, errors.length ? `Bookings could not be checked (${errors.join('; ')}). Refresh and try again.` : 'This booking was already cancelled or changed. Refresh My bookings.');
      }
      for (const id of orderIds as string[]) this.client(known.get(id)!.provider);
      const results: {orderId: string; ok: boolean; error?: string}[] = [];
      try {
        for (const orderId of orderIds as string[]) {
          const provider = known.get(orderId)!.provider;
          try {
            if (provider === 'SEB') await (this.client('SEB') as SebProvider).cancelOrder(orderId);
            else await (this.client('BT') as BalticTennisProvider).cancelBooking(orderId);
            results.push({orderId, ok: true});
          } catch (error) { results.push({orderId, ok: false, error: message(error)}); }
        }
        // A paid hold for a fully cancelled booking must not keep saying "Booked".
        for (const booking of new Set((orderIds as string[]).map(id => known.get(id)!))) {
          if (!(booking.orderIds ?? []).every(id => results.some(result => result.orderId === id && result.ok))) continue;
          for (const hold of this.holds.values()) {
            if (hold.state === 'paid' && hold.provider === booking.provider && hold.date === booking.date && booking.courtName.startsWith(hold.courtName)
              && hold.startTime >= booking.startTime && hold.endTime <= booking.endTime) {
              hold.state = 'cancelled';
              hold.message = `Cancelled. ${booking.provider === 'SEB' ? 'SEB returned the payment to your account credit' : 'Baltic Tennis returned the payment to your balance'}.`;
            }
          }
        }
      } finally {
        this.bookings.invalidate();
        this.save();
      }
      return {results};
    });
  }

  /** Account money at each connected venue; one venue failing does not hide the other. */
  async balances(): Promise<Partial<Record<ProviderKey, {availableEur: number; heldEur: number} | {error: string}>>> {
    const result: Partial<Record<ProviderKey, {availableEur: number; heldEur: number} | {error: string}>> = {};
    await Promise.all([
      this.seb && this.seb.getCredit().then(credit => { result.SEB = credit; }, error => { result.SEB = {error: `Could not load SEB credit: ${message(error)}`}; }),
      this.bt && this.bt.getBalance().then(balance => { result.BT = {availableEur: balance, heldEur: 0}; }, error => { result.BT = {error: `Could not load Baltic Tennis balance: ${message(error)}`}; }),
    ]);
    return result;
  }
}

export function registerHoldRoutes(app: FastifyInstance, holds: HoldService): void {
  const handle = (run: (request: any) => unknown) => async (request: any, reply: any) => {
    try { return await run(request); }
    catch (error) {
      const status = error instanceof HoldError ? error.statusCode : 500;
      if (status >= 500) console.error('[Holds] Request failed:', message(error));
      return reply.code(status).send({error: message(error)});
    }
  };
  app.get('/api/holds', handle(async () => { await holds.fillMissingPrices(); return {holds: holds.list(), serverNow: new Date().toISOString()}; }));
  app.get('/api/balances', handle(() => holds.balances()));
  app.post('/api/holds/:id/pay', handle(request => holds.pay(request.params.id, request.body?.confirmedTotalEur)));
  app.post('/api/holds/:id/release', handle(request => holds.release(request.params.id)));
  app.post('/api/bookings/cancel', handle(request => holds.cancel(request.body?.orderIds)));
}

/** Path that opens this add-on's panel in the Home Assistant app (Supervisor sets HOSTNAME to the slug with dashes). */
export function confirmPagePath(): string {
  const slug = (process.env.HOSTNAME || 'local-tennis-radar').replace(/-/g, '_');
  return `/hassio/ingress/${slug}`;
}

