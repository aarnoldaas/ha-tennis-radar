import type { ICourtProvider, TimeSlot, Booking, CourtInfo, DetailedAvailability } from './types.js';
import { normalizeSebPlaces } from './seb-places.js';
import { mapLimit } from '../utils/concurrency.js';

/** SEB answers one date in ~1 s but eight dates in ~4 s (measured from book.sebarena.lt). */
export const SEB_PARALLEL_DATES = 4;

export interface SebQuote {
  durationMinutes: number;
  priceEur: number;
  listPriceEur: number;
}

export interface SebCart {
  code: string;
  expiresAt: string;      // venue wall-clock "YYYY-MM-DD HH:mm:ss"
  serverNow: string;      // venue wall-clock at SEB
  expiresInSeconds: number;
  totalEur: number;
  rows: { courtId: string; from: string; till: string; priceEur: number }[];
}

export interface SebCredit {
  availableEur: number;
  heldEur: number;
}

const toMinutes = (time: string) => { const [h, m] = time.split(':').map(Number); return h * 60 + m; };
const fromMinutes = (value: number) => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
const wallClockSeconds = (value: string) => Date.parse(`${value.replace(' ', 'T')}Z`) / 1000;

export class SebProvider implements ICourtProvider {
  readonly name = 'SEB Arena';
  readonly key = 'SEB' as const;

  private readonly salePoint = 11;
  private readonly places: number[];
  private readonly sessionToken: string;

  /** Availability is fetched one date per request, up to SEB_PARALLEL_DATES at a time. */
  constructor(sessionToken: string, places?: number[]) {
    this.sessionToken = sessionToken;
    this.places = normalizeSebPlaces(places);
  }

  private async cartRequest(path: string, method = 'GET', fields?: Record<string, string>): Promise<any> {
    const body = fields ? new FormData() : undefined;
    for (const [key, value] of Object.entries(fields ?? {})) body!.set(key, value);
    const response = await fetch(`https://ws.tenisopasaulis.lt/api${path}`, {
      method, body, signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`SEB cart API returned HTTP ${response.status}`);
    const result = await response.json() as any;
    if (result?.status !== 'success') {
      const reason = typeof result?.data?.message === 'string' ? `: ${result.data.message}` : '';
      throw new Error(`SEB cart API rejected the request${reason}`);
    }
    return result.data;
  }

  private async requireUser(): Promise<string> {
    const user = await this.cartRequest('/v1/checkToken', 'POST', {session_token: this.sessionToken});
    if (!user?.subject) throw new Error('SEB session expired — update the session token in Settings');
    return String(user.subject);
  }

  async addToCart(slot: TimeSlot, onCartCreated: (code: string) => void): Promise<{ cartCode: string; warning?: string }> {
    const subject = await this.requireUser();
    const cart = await this.cartRequest('/v2/basic-carts', 'POST', {sellPoint: String(this.salePoint)});
    if (typeof cart?.code !== 'string' || !cart.code) throw new Error('SEB did not return a cart code');
    // Save before the mutation: an HTTP timeout can leave the court in this cart.
    onCartCreated(cart.code);
    const path = `/v2/carts/${encodeURIComponent(cart.code)}`;
    await this.cartRequest(`${path}/court-reservations-add`, 'POST', {
      courtID: slot.courtId,
      date: slot.date,
      time: `${slot.startTime}:00`,
      durationMins: String(slot.durationMinutes),
      clientID: subject,
    });
    try {
      await this.cartRequest(`${path}/resume`, 'PUT');
      return {cartCode: cart.code};
    } catch {
      return {cartCode: cart.code, warning: 'Court added, but refreshing the cart expiry failed. Check the cart promptly.'};
    }
  }

  async getCart(code: string): Promise<SebCart> {
    const cart = await this.cartRequest(`/v2/carts/${encodeURIComponent(code)}`);
    const rows = Array.isArray(cart?.inside?.court_reservations) ? cart.inside.court_reservations : [];
    const expiresAt = String(cart?.status?.expiration ?? '');
    const serverNow = String(cart?.system?.current_date_time ?? '');
    return {
      code,
      expiresAt,
      serverNow,
      expiresInSeconds: expiresAt && serverNow ? Math.max(0, wallClockSeconds(expiresAt) - wallClockSeconds(serverNow)) : 0,
      totalEur: Number(cart?.total?.total ?? NaN),
      rows: rows.map((row: any) => ({courtId: String(row.service_id), from: String(row.from), till: String(row.till), priceEur: Number(row.price)})),
    };
  }

  /**
   * Pay only an exact cart for one court and time range. SEB may split a booking into
   * several price-band rows (a 90-minute night booking is a 60 + 30 minute pair), so
   * rows must be contiguous, for the same court and account, and cover the slot exactly.
   * The caller persists the attempt in `beforePayment` before the charge is requested.
   */
  async checkoutWithCredit(code: string, slot: TimeSlot, maxPriceEur: number, beforePayment: (amount: number) => void): Promise<number> {
    if (!Number.isFinite(maxPriceEur) || maxPriceEur <= 0 || maxPriceEur > 500) throw new Error('Invalid payment limit');
    const subject = await this.requireUser();
    const cart = await this.cartRequest(`/v2/carts/${encodeURIComponent(code)}`);
    const rows = Array.isArray(cart?.inside?.court_reservations) ? [...cart.inside.court_reservations] : [];
    rows.sort((a: any, b: any) => String(a.from).localeCompare(String(b.from)));
    const contiguous = rows.every((row: any, index: number) => index === 0 || row.from === rows[index - 1].till);
    if (!rows.length || !contiguous || rows.some((row: any) => String(row.service_id) !== slot.courtId
      || String(row.client_id) !== subject || Number(row.quantity) !== 1)
      || rows[0].from !== `${slot.date} ${slot.startTime}:00` || rows.at(-1).till !== `${slot.date} ${slot.endTime}:00`) {
      throw new Error('Cart does not match the selected court, time and account');
    }
    if (Object.entries(cart.inside).some(([key, value]) => key !== 'court_reservations' && (!Array.isArray(value) || value.length > 0))) {
      throw new Error('Cart contains additional items; automatic payment stopped');
    }
    if (cart.status?.status !== 1 || typeof cart.status.expiration !== 'string'
      || typeof cart.system?.current_date_time !== 'string' || cart.status.expiration <= cart.system.current_date_time) {
      throw new Error('Cart expired or is no longer available for payment');
    }
    const amountText = String(cart.total?.total ?? '');
    if (!/^\d+(\.\d{1,2})?$/.test(amountText)) throw new Error('SEB did not return a valid checkout price');
    const amount = Number(amountText);
    if (amount <= 0 || Math.round(amount * 100) > Math.round(maxPriceEur * 100)) {
      throw new Error(`Cart price €${amount.toFixed(2)} exceeds the allowed €${maxPriceEur.toFixed(2)} or is invalid`);
    }
    beforePayment(amount);
    const paid = await this.cartRequest(`/v2/carts/${encodeURIComponent(code)}/user_account_order`, 'POST', {session_token: this.sessionToken});
    if (paid !== true) throw new Error('SEB did not confirm payment');
    return amount;
  }

  /** Cancel one paid order line. SEB returns the money to account credit immediately. */
  async cancelOrder(orderId: string): Promise<void> {
    if (!/^\d+$/.test(orderId)) throw new Error('Invalid SEB order ID');
    await this.cartRequest('/v1/cancelOrder', 'POST', {sessionToken: this.sessionToken, sabID: orderId});
  }

  async getCredit(): Promise<SebCredit> {
    const data = await this.cartRequest(`/v1/credit?sessionToken=${encodeURIComponent(this.sessionToken)}`);
    const available = Number(data?.availableBalance ?? data?.balance);
    if (!Number.isFinite(available)) throw new Error('SEB returned an invalid credit balance');
    return {availableEur: available, heldEur: Number(data?.restrictedcash ?? 0) || 0};
  }

  /** Exact prices for every bookable length starting at `startTime`. */
  async quote(courtId: string, date: string, startTime: string): Promise<SebQuote[]> {
    const response = await fetch('https://ws.tenisopasaulis.lt/api/v1/timeInfoBatch', {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({time: startTime, courts: [Number(courtId)], date, salePoint: this.salePoint, sessionToken: this.sessionToken}),
    });
    if (!response.ok) throw new Error(`SEB price API returned ${response.status}`);
    const result = await response.json() as any;
    if (!Array.isArray(result?.data)) throw new Error('SEB returned an invalid price response');
    const court = result.data.find((entry: any) => String(entry.courtID) === courtId);
    return (court?.aviableDurations ?? []).map((option: any) => ({
      durationMinutes: Number(option.duration_min),
      priceEur: Number(option.price_with_discount ?? option.price),
      listPriceEur: Number(option.price),
    })).filter((option: SebQuote) => option.durationMinutes > 0 && Number.isFinite(option.priceEur));
  }

  async getBookings(throughDate?: string): Promise<Booking[]> {
    const today = new Date().toISOString().slice(0, 10);
    // Fetch bookings for the next 6 months
    const future = new Date();
    future.setMonth(future.getMonth() + 6);
    const defaultTo = future.toISOString().slice(0, 10);
    // Also check existing bookings on explicitly selected dates beyond six months.
    const to = throughDate && throughDate > defaultTo ? throughDate : defaultTo;

    console.log(`[SEB] Fetching bookings from ${today} to ${to}`);
    const url = `https://ws.tenisopasaulis.lt/api/v1/orders?sessionToken=${encodeURIComponent(this.sessionToken)}&from=${today}&to=${to}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });

    if (!response.ok) {
      throw new Error(`SEB Arena bookings API returned ${response.status}`);
    }

    const result = await response.json() as any;
    return this.parseBookings(result);
  }

  private parseBookings(result: any): Booking[] {
    const bookings: Booking[] = [];
    const list = result?.data?.results;
    if (!Array.isArray(list)) throw new Error('SEB Arena returned an invalid bookings response');

    for (const order of list) {
      // sasi_galiojanuo = "2026-04-01 19:30:00", iki = "2026-04-01 20:30:00"
      const from = order.sasi_galiojanuo ?? '';
      const to = order.iki ?? '';
      if (!from || !to) continue;

      const date = from.slice(0, 10);
      const startTime = from.slice(11, 16);
      const endTime = to.slice(11, 16);
      const courtName = order.pasl_pavadinimas ?? 'Unknown';
      const price = order.kaina;
      const surface = order.pv_pavadinimas ?? '';

      bookings.push({
        courtName: surface ? `${courtName} (${surface})` : courtName,
        date,
        startTime,
        endTime,
        durationMinutes: toMinutes(endTime) - toMinutes(startTime),
        price: price != null ? `${price} €` : undefined,
        provider: 'SEB',
        ...(order.sab_id != null ? {orderIds: [String(order.sab_id)]} : {}),
      });
    }

    console.log(`[SEB] Found ${bookings.length} booking(s)`);
    return bookings;
  }

  async getAvailability(dates: string[]): Promise<TimeSlot[]> {
    return (await this.getAvailabilityDetailed(dates)).slots;
  }

  async getAvailabilityDetailed(dates: string[]): Promise<DetailedAvailability> {
    return mergeDetailed(await mapLimit(dates, SEB_PARALLEL_DATES, date => this.fetchBatch([date])));
  }

  private async fetchBatch(dates: string[]): Promise<DetailedAvailability> {
    console.log(`[SEB] Fetching courts for ${dates.length} date(s): ${dates.join(', ')}, salePoint ${this.salePoint}, ${this.places.length} place(s)`);

    const response = await fetch('https://ws.tenisopasaulis.lt/api/v1/placeInfoBatch', {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        places: this.places,
        dates,
        salePoint: this.salePoint,
        sessionToken: this.sessionToken,
        excludeInfoUrl: true,
      }),
    });

    if (!response.ok) {
      console.error(`[SEB] HTTP ${response.status} for dates ${dates.join(', ')}`);
      throw new Error(`SEB Arena API returned ${response.status}`);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await response.json() as any;

    const parsed = this.parseResponse(result);
    console.log(`[SEB] Found ${parsed.slots.length} available slot(s) for ${dates.length} date(s)`);
    return parsed;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private parseResponse(result: any): DetailedAvailability {
    const slots: TimeSlot[] = [];
    const courts = new Map<string, CourtInfo>();

    // Structure: { data: [ { place: N, data: [[ { courtID, courtName, date, timetable: { "HH:MM:SS": { from, to, status } } } ]] } ] }
    const places = result?.data;
    if (!Array.isArray(places)) throw new Error('SEB Arena returned an invalid availability response');

    for (const placeEntry of places) {
      if (!placeEntry?.data) continue;

      for (const courtGroup of placeEntry.data) {
        if (!Array.isArray(courtGroup)) continue;

        for (const court of courtGroup) {
          if (!court?.timetable) continue;

          const courtId = String(court.courtID ?? '');
          const courtName = court.courtName ?? `Court ${courtId}`;
          const date = court.date ?? '';
          if (!courts.has(courtId)) courts.set(courtId, {courtId, courtName, provider: 'SEB'});

          // Collect all 30-min entries sorted by time
          const entries: { from: string; to: string; status: TimeSlot['status'] }[] = [];
          for (const [, slot] of Object.entries(court.timetable)) {
            const s = slot as any;
            if (!s?.from) continue;
            entries.push({
              from: s.from.slice(0, 5),
              to: s.to.slice(0, 5),
              status: this.mapStatus(s.status),
            });
          }
          entries.sort((a, b) => a.from.localeCompare(b.from));

          // Merge consecutive free slots into continuous blocks
          let blockStart: string | null = null;
          let blockEnd: string | null = null;
          const flush = () => {
            if (blockStart === null) return;
            slots.push({
              courtId, courtName, date,
              startTime: blockStart,
              endTime: blockEnd!,
              durationMinutes: toMinutes(blockEnd!) - toMinutes(blockStart),
              status: 'available',
              provider: 'SEB',
            });
            blockStart = null;
            blockEnd = null;
          };

          for (const entry of entries) {
            if (entry.status !== 'available') { flush(); continue; }
            if (blockStart !== null && entry.from === blockEnd) { blockEnd = entry.to; continue; }
            flush();
            blockStart = entry.from;
            blockEnd = entry.to;
          }
          flush();
        }
      }
    }

    return {courts: [...courts.values()], slots};
  }

  private mapStatus(s: unknown): TimeSlot['status'] {
    const str = String(s ?? '').toLowerCase();
    if (['free', 'available', 'laisva'].includes(str)) return 'available';
    if (['blocked', 'maintenance', 'closed'].includes(str)) return 'blocked';
    return 'booked';
  }
}

export function mergeDetailed(results: DetailedAvailability[]): DetailedAvailability {
  const courts = new Map<string, CourtInfo>();
  for (const result of results) for (const court of result.courts) if (!courts.has(court.courtId)) courts.set(court.courtId, court);
  return {courts: [...courts.values()], slots: results.flatMap(result => result.slots)};
}

/** End time `minutes` after `startTime`, as HH:mm. */
export function addMinutes(startTime: string, minutes: number): string {
  return fromMinutes(toMinutes(startTime) + minutes);
}
