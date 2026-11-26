import { afterEach, describe, expect, it, vi } from 'vitest';
import { BalticTennisProvider } from '../src/providers/baltic-tennis.js';

// Shapes follow the live savitarna.baltictennis.lt pages recorded on 2026-11-26.
const loginForm = `<form action="/user/login"><input type="hidden" name="YII_CSRF_TOKEN" value="csrf-form"><input type="password" name="LoginForm[var_password]"></form>`;
// The live site escapes '=' in the token literal as \x3D (recorded 2026-11-26).
const page = (body: string) => `<html><body><script>var csrfTokenName = 'YII_CSRF_TOKEN'; var csrfToken = 'tok123\\x3D\\x3D';</script>
  <span class="account-balance-value"><span class="account-balance-int">79.00</span> <span>€</span></span>${body}</body></html>`;
const cart = (rows: string[]) => page(`<table><thead><tr><th>Data</th></tr></thead><tbody>${rows.join('')}</tbody></table>
  <div>Bendra suma : <b>${rows.length ? '17.00' : '0.00'} €</b></div><div>Rezervacijoms patvirtinti liko: 07:50 Balanse trūksta: 0.00 €</div>`);
const row = (id: string, time = '10:00 - 10:30', court = 'Hard 3', price = '17.00') =>
  `<tr><td>2026 gruod. 2</td><td>${time}</td><td>0:30</td><td>${court}</td><td>${price}</td><td><a class="remove" href="/cart/remove/${id}?cart=1&YII_CSRF_TOKEN=x">Pašalinti</a></td></tr>`;
const hold = {courtName: 'Hard 3', date: '2026-12-02', startTime: '10:00', endTime: '10:30'};

function site(routes: Record<string, (init?: RequestInit) => Response>) {
  const calls: {path: string; init?: RequestInit}[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace('https://savitarna.baltictennis.lt', '');
    calls.push({path, init});
    if (path === '/user/login' && init?.method !== 'POST') return new Response(loginForm);
    if (path === '/user/login') return new Response(null, {status: 302, headers: {location: '/reservation/short', 'set-cookie': 'PHPSESSID=s1; Path=/'}});
    const route = Object.keys(routes).find(prefix => path.startsWith(prefix));
    if (!route) throw new Error(`unexpected ${path}`);
    return routes[route](init);
  });
  vi.stubGlobal('fetch', fetch);
  return calls;
}
const form = (init?: RequestInit) => Object.fromEntries(new URLSearchParams(String(init?.body)));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Baltic Tennis booking', () => {
  it('reads lengths and prices from getCourtDurationList', async () => {
    site({'/ajax/getCourtDurationList': () => Response.json({status: 200, sHtml: '<option id="0" value="30"> 30 min - 17.00 € </option><option id="1" value="60" selected> 60 min - 34.00 € </option>'})});
    expect(await new BalticTennisProvider('u', 'p').quote('bt-10', '2026-12-02', '10:00')).toEqual([{durationMinutes: 30, priceEur: 17}, {durationMinutes: 60, priceEur: 34}]);
  });
  it('puts a court in the cart with the recorded fields and no price, then finds it in the cart', async () => {
    const calls = site({'/reservation/cart': () => new Response(cart([row('38709')])), '/reservation/PutIntoCart': () => Response.json({})});
    const {item, cart: result} = await new BalticTennisProvider('u', 'p').putIntoCart('bt-10', '2026-12-02', '10:00', 30);
    const put = calls.find(call => call.path === '/reservation/PutIntoCart')!;
    expect(form(put.init)).toEqual({iCourtId: '10', sDate: '2026-12-02', sStartTime: '10:00', sDuration: '30', sPastaba: '', YII_CSRF_TOKEN: 'tok123=='});
    expect(item).toEqual({itemId: '38709', date: '2026-12-02', startTime: '10:00', endTime: '10:30', courtName: 'Hard 3', priceEur: 17});
    expect(result).toMatchObject({totalEur: 17, shortfallEur: 0, expiresInSeconds: 470});
  });
  it('pays an exact single-item cart and saves intent first', async () => {
    const before = vi.fn();
    const calls = site({'/reservation/cart': () => new Response(cart([row('38709')])), '/reservation/MakeReservation': () => { expect(before).toHaveBeenCalled(); return Response.json({message: true, userBalance: '62.00'}); }});
    expect(await new BalticTennisProvider('u', 'p').checkout(hold, 17, before)).toEqual({amountEur: 17, balanceEur: 62});
    expect(form(calls.find(call => call.path === '/reservation/MakeReservation')!.init)).toEqual({YII_CSRF_TOKEN: 'tok123=='});
  });
  it.each([
    ['other items in the cart', [row('1'), row('2', '12:00 - 12:30')], 17, 'other items'],
    ['a different court', [row('1', '10:00 - 10:30', 'Hard 4')], 17, 'does not match'],
    ['a different price', [row('1')], 19, 'not the confirmed €19.00'],
    ['an empty cart', [], 17, 'does not match'],
  ])('never pays with %s', async (_name, rows, confirmed, error) => {
    const calls = site({'/reservation/cart': () => new Response(cart(rows as string[])), '/reservation/MakeReservation': () => Response.json({message: true})});
    const before = vi.fn();
    await expect(new BalticTennisProvider('u', 'p').checkout(hold, confirmed as number, before)).rejects.toThrow(error as string);
    expect(before).not.toHaveBeenCalled();
    expect(calls.some(call => call.path === '/reservation/MakeReservation')).toBe(false);
  });
  it('cancels by sale ID and accepts the BOM-prefixed reply', async () => {
    const calls = site({'/user/settings': () => new Response(page('<div id="section1"></div>')), '/reservation/CancelReservation': () => new Response('﻿{"message":"ok","nargalioja":1}')});
    await new BalticTennisProvider('u', 'p').cancelBooking('214753');
    expect(form(calls.find(call => call.path === '/reservation/CancelReservation')!.init)).toEqual({iSaleId: '214753', YII_CSRF_TOKEN: 'tok123=='});
  });
  it('reports a refused cancellation', async () => {
    site({'/user/settings': () => new Response(page('')), '/reservation/CancelReservation': () => new Response('{"message":"error"}')});
    await expect(new BalticTennisProvider('u', 'p').cancelBooking('214753')).rejects.toThrow('cancellation deadline');
  });
  it('reads the sale ID of cancellable bookings and the balance', async () => {
    const orders = page(`<div id="section1"><table class="table-reservations"><tbody>
      <tr><td>2026 Gruodžio 2 d.</td><td>10:00 - 10:30</td><td>0:30 val.</td><td>Hard 3</td><td>17.00 €</td><td><a href="#atsaukti" onclick="CancelReservation(214753); return false;"></a></td></tr>
      <tr><td>2026 Gruodžio 3 d.</td><td>09:00 - 10:00</td><td>1 val.</td><td>Hard 1</td><td>34.00 €</td><td></td></tr>
    </tbody></table></div>`);
    site({'/user/settings': () => new Response(orders)});
    const provider = new BalticTennisProvider('u', 'p');
    expect((await provider.getBookings()).map(booking => booking.orderIds)).toEqual([['214753'], undefined]);
    expect(await provider.getBalance()).toBe(79);
  });
});
