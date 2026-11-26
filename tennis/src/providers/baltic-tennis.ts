import * as cheerio from 'cheerio';
import type { ICourtProvider, TimeSlot, Booking, CourtInfo, DetailedAvailability } from './types.js';
import { mapLimit } from '../utils/concurrency.js';

/** Calendar pages are fetched per date; a few in parallel share one login session. */
export const BT_PARALLEL_DATES = 3;

export interface BtQuote { durationMinutes: number; priceEur: number }
export interface BtCartItem { itemId: string; date: string; startTime: string; endTime: string; courtName: string; priceEur: number }
export interface BtCart { items: BtCartItem[]; totalEur: number; shortfallEur: number; expiresInSeconds: number | null }

const euros = (text: string) => { const m = text.replace(/\s/g, '').match(/(\d+(?:[.,]\d{1,2})?)/); return m ? Number(m[1].replace(',', '.')) : NaN; };
const toMinutes = (time: string) => { const [h, m] = time.split(':').map(Number); return h * 60 + m; };
const hhmm = (value: number) => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;

export class BalticTennisProvider implements ICourtProvider {
  readonly name = 'Baltic Tennis';
  readonly key = 'BT' as const;

  private static readonly PLACE_ID = 1;
  private cookies = new Map<string, string>();
  private authenticated = false;
  private loginPromise: Promise<void> | null = null;

  constructor(
    private username: string = '',
    private password: string = '',
  ) {}

  async getAvailability(dates: string[]): Promise<TimeSlot[]> {
    return (await this.getAvailabilityDetailed(dates)).slots;
  }

  async getAvailabilityDetailed(dates: string[]): Promise<DetailedAvailability> {
    const days = await mapLimit(dates, BT_PARALLEL_DATES, async date => {
      // Format date: YYYY-M-DD (no zero-padded month)
      const [year, month, day] = date.split('-');
      const formattedDate = `${year}-${parseInt(month)}-${day}`;

      console.log(`[BalticTennis] Fetching courts for date ${date}`);

      const html = await this.fetchWithAuth(formattedDate, date);
      const parsed = this.parseCalendar(html, date);
      console.log(`[BalticTennis] Parsed ${parsed.slots.length} available slot(s) for date ${date}`);
      return parsed;
    });
    const courts = new Map<string, CourtInfo>();
    for (const day of days) for (const court of day.courts) if (!courts.has(court.courtId)) courts.set(court.courtId, court);
    return {courts: [...courts.values()], slots: days.flatMap(day => day.slots)};
  }

  async getBookings(): Promise<Booking[]> {
    const html = await this.fetchAuthenticated('/user/settings?orders');
    const $ = cheerio.load(html);
    if (!$('#section1').length) {
      throw new Error('Baltic Tennis bookings page has an unexpected format');
    }
    return this.parseBookingsHTML(html);
  }

  private static readonly LT_MONTHS: Record<string, string> = {
    'sausio': '01', 'vasario': '02', 'kovo': '03', 'balandžio': '04',
    'gegužės': '05', 'birželio': '06', 'liepos': '07', 'rugpjūčio': '08',
    'rugsėjo': '09', 'spalio': '10', 'lapkričio': '11', 'gruodžio': '12',
  };

  private parseLithuanianDate(text: string): string {
    // "2026 Kovo 31 d." -> "2026-03-31"
    const m = text.match(/(\d{4})\s+(\S+)\s+(\d{1,2})/);
    if (!m) return '';
    const token = m[2].toLowerCase().replace(/\.$/, '');
    const month = BalticTennisProvider.LT_MONTHS[token]
      ?? Object.entries(BalticTennisProvider.LT_MONTHS).find(([name]) => token.length >= 3 && name.startsWith(token))?.[1];
    if (!month) return '';
    return `${m[1]}-${month}-${m[3].padStart(2, '0')}`;
  }

  // ── Booking actions (recorded from savitarna.baltictennis.lt on 2026-11-26) ──────────

  private static csrf(html: string): string {
    const raw = html.match(/var\s+csrfToken\s*=\s*'([^']+)'/)?.[1];
    if (!raw) throw new Error('Baltic Tennis page has no CSRF token; the site may have changed');
    // The site writes the token as a JS string literal, e.g. '=' as \x3D; send what the browser would.
    return raw.replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})|\\(.)/g, (_, hex, uni, ch) =>
      hex ? String.fromCharCode(parseInt(hex, 16)) : uni ? String.fromCharCode(parseInt(uni, 16)) : ch);
  }

  /** Authenticated form POST used by the site's own scripts. A login redirect means the session expired. */
  private async post(path: string, fields: Record<string, string>, html?: string): Promise<string> {
    await this.login();
    const page = html ?? await this.fetchAuthenticated('/reservation/cart');
    const body = new URLSearchParams({...fields, YII_CSRF_TOKEN: BalticTennisProvider.csrf(page)});
    const response = await this.request(path, {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest', Origin: 'https://savitarna.baltictennis.lt'},
      body: body.toString(),
    });
    const location = response.headers.get('location') || '';
    if (location.includes('/user/login')) { this.authenticated = false; throw new Error('Baltic Tennis session expired — try again'); }
    if (!response.ok && ![302, 303].includes(response.status)) throw new Error(`Baltic Tennis HTTP ${response.status}`);
    return (await response.text()).replace(/^\uFEFF/, '');
  }

  /** Prices for every bookable length at a start time (GET /ajax/getCourtDurationList). */
  async quote(courtId: string, date: string, startTime: string): Promise<BtQuote[]> {
    const id = courtId.replace(/^bt-/, '');
    const text = await this.fetchAuthenticated(`/ajax/getCourtDurationList?iCourtId=${encodeURIComponent(id)}&sDate=${date}&sTime=${encodeURIComponent(startTime)}`);
    let json: any;
    try { json = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('Baltic Tennis returned an invalid price response'); }
    if (json?.status !== 200 || typeof json.sHtml !== 'string') throw new Error('Baltic Tennis has no bookable lengths at this time');
    const $ = cheerio.load(json.sHtml);
    return $('option').map((_, option) => ({durationMinutes: Number($(option).attr('value')), priceEur: euros($(option).text().split('-').slice(1).join('-'))})).get()
      .filter(option => option.durationMinutes > 0 && Number.isFinite(option.priceEur));
  }

  async getCart(): Promise<BtCart> {
    return this.parseCart(await this.fetchAuthenticated('/reservation/cart'));
  }

  private parseCart(html: string): BtCart {
    const $ = cheerio.load(html);
    const items: BtCartItem[] = [];
    $('table tbody tr').each((_, row) => {
      const cells = $(row).find('td');
      const removeHref = $(row).find('a.remove, a[href*="/cart/remove/"]').attr('href') || '';
      const itemId = removeHref.match(/\/cart\/remove\/(\d+)/)?.[1];
      if (cells.length < 5 || !itemId) return;
      const times = $(cells[1]).text().match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/);
      const date = this.parseLithuanianDate($(cells[0]).text().trim());
      if (!times || !date) return;
      items.push({itemId, date, startTime: times[1].padStart(5, '0'), endTime: times[2].padStart(5, '0'), courtName: $(cells[3]).text().trim(), priceEur: euros($(cells[4]).text())});
    });
    const text = $('body').text().replace(/\s+/g, ' ');
    const timer = text.match(/patvirtinti liko:\s*:?\s*(\d{1,2}):(\d{2})/i);
    return {
      items,
      totalEur: euros(text.match(/Bendra suma\s*:\s*([\d.,]+)/i)?.[1] ?? 'x'),
      shortfallEur: euros(text.match(/Balanse trūksta:\s*([\d.,]+)/i)?.[1] ?? '0'),
      expiresInSeconds: timer ? Number(timer[1]) * 60 + Number(timer[2]) : null,
    };
  }

  async getBalance(): Promise<number> {
    const $ = cheerio.load(await this.fetchAuthenticated('/user/settings?orders'));
    const balance = euros($('.account-balance-int').first().text());
    if (!Number.isFinite(balance)) throw new Error('Baltic Tennis balance was not found on the page');
    return balance;
  }

  /** Put one court in the account's cart (POST /reservation/PutIntoCart). The site prices it; no price is sent. */
  async putIntoCart(courtId: string, date: string, startTime: string, durationMinutes: number): Promise<{cart: BtCart; item: BtCartItem}> {
    const id = courtId.replace(/^bt-/, '');
    const reply = await this.post('/reservation/PutIntoCart', {iCourtId: id, sDate: date, sStartTime: startTime, sDuration: String(durationMinutes), sPastaba: ''});
    try {
      const json = JSON.parse(reply);
      if (json?.message === 'maximumReservationTimeExceeded') throw new Error('Baltic Tennis refused: maximum reservation time exceeded for this account');
    } catch (error) { if (error instanceof Error && error.message.startsWith('Baltic Tennis refused')) throw error; }
    const cart = await this.getCart();
    const endTime = hhmm(toMinutes(startTime) + durationMinutes);
    const item = cart.items.find(entry => entry.date === date && entry.startTime === startTime && entry.endTime === endTime);
    if (!item) throw new Error('Baltic Tennis did not add the court to the cart; it may no longer be free');
    return {cart, item};
  }

  async removeFromCart(itemId: string): Promise<void> {
    if (!/^\d+$/.test(itemId)) throw new Error('Invalid Baltic Tennis cart item');
    await this.post(`/cart/remove/${itemId}`, {cart: '1'});
  }

  /**
   * Pay the cart from the account balance (POST /reservation/MakeReservation). That request pays
   * everything in the cart, so the cart must hold exactly the expected court at the confirmed price.
   */
  async checkout(expected: {courtName: string; date: string; startTime: string; endTime: string}, confirmedTotalEur: number, beforePayment: () => void): Promise<{amountEur: number; balanceEur: number | null}> {
    const html = await this.fetchAuthenticated('/reservation/cart');
    const cart = this.parseCart(html);
    const [item] = cart.items;
    if (cart.items.length !== 1 || item.courtName !== expected.courtName || item.date !== expected.date
      || item.startTime !== expected.startTime || item.endTime !== expected.endTime) {
      throw new Error(cart.items.length > 1 ? 'The Baltic Tennis cart has other items; payment stopped so they are not paid too' : 'The Baltic Tennis cart does not match the selected court and time');
    }
    if (Math.round(cart.totalEur * 100) !== Math.round(confirmedTotalEur * 100) || Math.round(item.priceEur * 100) !== Math.round(confirmedTotalEur * 100)) {
      throw new Error(`The cart total is €${cart.totalEur.toFixed(2)}, not the confirmed €${confirmedTotalEur.toFixed(2)}`);
    }
    if (cart.shortfallEur > 0) throw new Error(`Your Baltic Tennis balance is €${cart.shortfallEur.toFixed(2)} short; top up on the site first`);
    beforePayment();
    const reply = await this.post('/reservation/MakeReservation', {}, html);
    let json: any;
    try { json = JSON.parse(reply); } catch { throw new Error('Baltic Tennis returned an unreadable payment response'); }
    if (json?.message !== true) throw new Error(json?.action === 'empty_cart' ? 'The Baltic Tennis cart was empty or expired' : 'Baltic Tennis did not confirm the payment');
    const balance = euros(String(json.userBalance ?? ''));
    return {amountEur: cart.totalEur, balanceEur: Number.isFinite(balance) ? balance : null};
  }

  /** Cancel a paid booking by its sale ID (POST /reservation/CancelReservation). Allowed until the site's cancellation deadline. */
  async cancelBooking(saleId: string): Promise<void> {
    if (!/^\d+$/.test(saleId)) throw new Error('Invalid Baltic Tennis booking ID');
    const page = await this.fetchAuthenticated('/user/settings?orders');
    const reply = await this.post('/reservation/CancelReservation', {iSaleId: saleId}, page);
    let json: any;
    try { json = JSON.parse(reply); } catch { throw new Error('Baltic Tennis returned an unreadable cancel response'); }
    if (String(json?.message).toLowerCase() !== 'ok') throw new Error('Baltic Tennis refused the cancellation (it may be past the cancellation deadline)');
  }

  private parseBookingsHTML(html: string): Booking[] {
    const $ = cheerio.load(html);
    const bookings: Booking[] = [];

    // Only parse upcoming visits (#section1), skip history (#section2)
    $('#section1 table.table-reservations tbody tr').each((_, row) => {
      const cells = $(row).find('td');
      if (cells.length < 5) return;

      // Columns: Data | Laikas | Trukmė | Aikštelė | Kaina | (actions)
      const dateText = $(cells[0]).text().trim();
      const timeText = $(cells[1]).text().trim();
      const courtName = $(cells[3]).text().trim();
      const price = $(cells[4]).text().trim();

      const date = this.parseLithuanianDate(dateText);
      if (!date) return;

      const timeMatch = timeText.match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/);
      if (!timeMatch) return;

      const startTime = timeMatch[1].padStart(5, '0');
      const endTime = timeMatch[2].padStart(5, '0');
      // The cancel control only appears while the booking can still be cancelled.
      const saleId = $(row).find('[onclick*="CancelReservation("]').attr('onclick')?.match(/CancelReservation\((\d+)\)/)?.[1];
      const [sh, sm] = startTime.split(':').map(Number);
      const [eh, em] = endTime.split(':').map(Number);
      const durationMinutes = (eh * 60 + em) - (sh * 60 + sm);

      bookings.push({
        courtName: courtName || 'Unknown',
        date,
        startTime,
        endTime,
        durationMinutes,
        price: price || undefined,
        provider: 'BT',
        ...(saleId ? {orderIds: [saleId]} : {}),
      });
    });

    console.log(`[BalticTennis] Found ${bookings.length} upcoming booking(s)`);
    return bookings;
  }

  private async fetchWithAuth(formattedDate: string, _date: string): Promise<string> {
    return this.fetchAuthenticated(`/reservation/short?sDate=${formattedDate}&iPlaceId=${BalticTennisProvider.PLACE_ID}`);
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(`https://savitarna.baltictennis.lt${path}`, {
      ...init,
      headers: {
        ...init.headers,
        Cookie: [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; '),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0];
      const separator = pair.indexOf('=');
      if (separator > 0) this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    return response;
  }

  private async fetchAuthenticated(path: string): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.login();
      const response = await this.request(path);
      const location = response.headers.get('location') || '';
      const loginRedirect = [301, 302, 303, 307, 308].includes(response.status) && location.includes('/user/login');
      if (!response.ok && !loginRedirect) {
        throw new Error(`Baltic Tennis HTTP ${response.status}`);
      }
      const html = await response.text();
      if (!loginRedirect && !this.isLoginPage(html)) return html;
      this.authenticated = false;
    }
    throw new Error('Baltic Tennis session expired — login failed after re-authentication');
  }

  private isLoginPage(html: string): boolean {
    const $ = cheerio.load(html);
    // Navigation text can mention signing in even on a valid calendar page.
    return $('input[name="LoginForm[var_password]"]').length > 0 ||
      $('form[action*="/user/login"]').length > 0;
  }

  private async login(): Promise<void> {
    if (this.authenticated) return;
    // Availability polling and booking reminders can start together.
    if (!this.loginPromise) {
      this.loginPromise = this.performLogin().finally(() => { this.loginPromise = null; });
    }
    return this.loginPromise;
  }

  private async performLogin(): Promise<void> {
    if (!this.username || !this.password) {
      throw new Error('Baltic Tennis credentials not configured — set username and password in settings');
    }
    this.cookies.clear();
    this.cookies.set('_lang', 'lt');
    const page = await this.request('/user/login');
    if (!page.ok) throw new Error(`Baltic Tennis login page HTTP ${page.status}`);
    const $ = cheerio.load(await page.text());
    const form = $('input[name="LoginForm[var_password]"][type="password"]').closest('form');
    if (!form.length) throw new Error('Baltic Tennis login form was not found');
    const body = new URLSearchParams();
    form.find('input[type="hidden"][name]').each((_, input) => {
      body.set($(input).attr('name')!, $(input).attr('value') || '');
    });
    body.set('LoginForm[var_login]', this.username);
    body.set('LoginForm[var_password]', this.password);
    const response = await this.request('/user/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://savitarna.baltictennis.lt',
        Referer: 'https://savitarna.baltictennis.lt/user/login',
      },
      body: body.toString(),
    });
    if (![302, 303].includes(response.status)) {
      if (!response.ok) throw new Error(`Baltic Tennis login HTTP ${response.status}`);
      throw new Error('Baltic Tennis login failed — check username and password');
    }
    const target = new URL(response.headers.get('location') || '/user/login', 'https://savitarna.baltictennis.lt');
    if (target.origin !== 'https://savitarna.baltictennis.lt' || target.pathname.includes('/user/login') || !this.cookies.get('PHPSESSID')) {
      throw new Error('Baltic Tennis login failed — unexpected redirect or missing session');
    }
    this.authenticated = true;
  }

  private parseCalendar(html: string, date: string): DetailedAvailability {
    const $ = cheerio.load(html);
    const courts: CourtInfo[] = [];
    $('table.rbt-table tbody tr').each((_, row) => {
      const courtName = $(row).find('td').first().find('span').text().trim();
      const courtId = $(row).find('a[data-court]').first().attr('data-court') || '';
      if (courtName && courtId) courts.push({courtId: `bt-${courtId}`, courtName, provider: 'BT'});
    });
    return {courts, slots: this.parseHTML(html, date)};
  }

  private parseHTML(html: string, date: string): TimeSlot[] {
    const $ = cheerio.load(html);

    // Validate the response contains the expected court table
    const table = $('table.rbt-table');
    if (table.length === 0) {
      if (html.length < 100) {
        throw new Error(`Response too short (${html.length} bytes) and contains no court data`);
      }
      throw new Error('Response does not contain court table — unexpected page returned');
    }

    // Each row in rbt-table tbody = one court
    const rows = table.find('tbody tr');

    // Collect 30-min entries per court, then merge consecutive available ones
    const allSlots: TimeSlot[] = [];

    rows.each((_, row) => {
      const cells = $(row).find('td');
      if (cells.length < 2) return;

      // First cell is the court name
      const courtName = $(cells[0]).find('span').text().trim();
      if (!courtName) return;

      // Collect all 30-min slots for this court
      const entries: { time: string; available: boolean; courtId: string }[] = [];

      cells.each((colIdx, cell) => {
        if (colIdx === 0) return; // Skip court name column

        const $cell = $(cell);
        const $link = $cell.find('a');
        const time = $link.attr('data-time');
        const courtId = $link.attr('data-court') || '';
        if (!time) return;

        const available = !$cell.hasClass('past') && !$cell.hasClass('booking-slot-na') &&
          ($cell.hasClass('booking-slot-available') || $cell.hasClass('empty'));
        entries.push({ time, available, courtId });
      });

      // Sort by time
      entries.sort((a, b) => a.time.localeCompare(b.time));

      // Merge consecutive available 30-min slots
      let blockStart: string | null = null;
      let blockEnd: string | null = null;
      let courtId = '';

      for (const entry of entries) {
        if (entry.available) {
          if (blockStart === null) {
            blockStart = entry.time;
            blockEnd = this.addMinutes(entry.time, 30);
            courtId = entry.courtId;
          } else if (entry.time === blockEnd) {
            blockEnd = this.addMinutes(entry.time, 30);
          } else {
            // Gap — flush
            allSlots.push(this.makeSlot(courtId, courtName, date, blockStart, blockEnd!));
            blockStart = entry.time;
            blockEnd = this.addMinutes(entry.time, 30);
            courtId = entry.courtId;
          }
        } else {
          if (blockStart !== null) {
            allSlots.push(this.makeSlot(courtId, courtName, date, blockStart, blockEnd!));
            blockStart = null;
            blockEnd = null;
          }
        }
      }

      // Flush last block
      if (blockStart !== null) {
        allSlots.push(this.makeSlot(courtId, courtName, date, blockStart, blockEnd!));
      }
    });

    return allSlots;
  }

  private makeSlot(courtId: string, courtName: string, date: string, startTime: string, endTime: string): TimeSlot {
    return {
      courtId: `bt-${courtId}`,
      courtName,
      date,
      startTime: startTime.padStart(5, '0'),
      endTime: endTime.padStart(5, '0'),
      durationMinutes: this.diffMinutes(startTime, endTime),
      status: 'available',
      provider: 'BT',
    };
  }

  private addMinutes(time: string, mins: number): string {
    const [h, m] = time.split(':').map(Number);
    const total = h * 60 + m + mins;
    return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  private diffMinutes(a: string, b: string): number {
    const [ah, am] = a.split(':').map(Number);
    const [bh, bm] = b.split(':').map(Number);
    return (bh * 60 + bm) - (ah * 60 + am);
  }
}
