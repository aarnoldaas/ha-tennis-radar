import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SebProvider } from '../src/providers/seb.js';
import { loadOptions } from '../src/utils/config.js';
import type { TimeSlot } from '../src/providers/types.js';

const slot: TimeSlot = {courtId:'145',courtName:'SEB 21',date:'2026-09-16',startTime:'13:00',endTime:'14:00',durationMinutes:60,status:'available',provider:'SEB'};
const options = () => ({...loadOptions(),seb_enabled:true,seb_session_token:'test-token',preferred_duration_minutes:60});
const cart = () => ({status:{status:1,expiration:'2026-09-09 18:54:11'},system:{current_date_time:'2026-09-09 18:47:54'},inside:{items:[],court_reservations:[{service_id:145,client_id:79957,from:'2026-09-16 13:00:00',till:'2026-09-16 14:00:00',quantity:1}]},total:{total:'36.00'}});
let dir: string;
beforeEach(() => {dir=mkdtempSync(join(tmpdir(),'tennis-credit-')); vi.useFakeTimers();vi.setSystemTime(new Date('2026-09-09T12:00:00Z'));});
afterEach(() => {rmSync(dir,{recursive:true,force:true});vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();});

it('uses the live-observed account-credit request after checking the exact cart and saving intent', async () => {
  const saved = vi.fn();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({status:'success',data:{subject:79957}}))
    .mockResolvedValueOnce(Response.json({status:'success',data:cart()}))
    .mockImplementationOnce(async (_url, options) => {
      expect(saved).toHaveBeenCalledWith(36);
      expect(Object.fromEntries(options.body.entries())).toEqual({session_token:'test-token'});
      return Response.json({status:'success',data:true});
    });
  vi.stubGlobal('fetch',fetch);
  expect(await new SebProvider('test-token').checkoutWithCredit('test-cart',slot,100,saved)).toBe(36);
  expect(fetch.mock.calls[2][0]).toBe('https://ws.tenisopasaulis.lt/api/v2/carts/test-cart/user_account_order');
  expect(fetch.mock.calls[2][1].method).toBe('POST');
});

it.each(['over-limit','invalid-price','wrong-court','wrong-client','wrong-time','extra-item','multiple-courts','expired','paid'])('does not pay an unsafe cart: %s', async reason => {
  const data = cart();
  if (reason==='over-limit') data.total.total='100.01';
  if (reason==='invalid-price') data.total.total='';
  if (reason==='wrong-court') data.inside.court_reservations[0].service_id=146;
  if (reason==='wrong-client') data.inside.court_reservations[0].client_id=1;
  if (reason==='wrong-time') data.inside.court_reservations[0].from='2026-09-17 13:00:00';
  if (reason==='extra-item') (data.inside.items as unknown[]).push({id:1});
  if (reason==='multiple-courts') data.inside.court_reservations.push({...data.inside.court_reservations[0]});
  if (reason==='expired') data.status.expiration='2026-09-09 18:00:00';
  if (reason==='paid') data.status.status=5;
  const fetch=vi.fn().mockResolvedValueOnce(Response.json({status:'success',data:{subject:79957}})).mockResolvedValueOnce(Response.json({status:'success',data}));
  vi.stubGlobal('fetch',fetch);
  const saved=vi.fn();
  await expect(new SebProvider('test-token').checkoutWithCredit('cart',slot,100,saved)).rejects.toThrow();
  expect(saved).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
});
