import { afterEach, expect, it, vi } from 'vitest';
import { scanDateBounds, scanDatePlan } from '../src/utils/scan-dates.js';
import { SebProvider } from '../src/providers/seb.js';
import { BalticTennisProvider } from '../src/providers/baltic-tennis.js';
import { CourtProviderManager } from '../src/providers/manager.js';
import { loadOptions } from '../src/utils/config.js';
const now=new Date('2026-09-09T12:00:00Z');
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();});

it('scans only selected dates from tomorrow up to six months ahead', () => {
  const plan=scanDatePlan({scan_dates:['2026-09-01','2026-09-09','2026-09-10','2026-09-23','2026-09-23','2026-11-20','2027-03-09','2027-03-10']},now);
  expect(plan.dates).toEqual(['2026-09-10','2026-09-23','2026-11-20','2027-03-09']);
  expect(plan.lastDate).toBe('2027-03-09');
  expect(plan.btDates).toEqual(['2026-09-10','2026-09-23']);
});
it('does not scan without a selection and uses Vilnius calendar boundaries', () => {
  expect(scanDatePlan({scan_dates:[]},now).dates).toEqual([]);
  expect(scanDateBounds(new Date('2026-09-09T22:30:00Z')).today).toBe('2026-09-10');
  expect(scanDateBounds(new Date('2026-08-31T12:00:00Z')).lastDate).toBe('2027-02-28');
});
it('clamps the horizon at month-end and across leap years', () => {
  expect(scanDateBounds(new Date('2026-01-31T12:00:00Z'), 1).lastDate).toBe('2026-02-28');
  expect(scanDateBounds(new Date('2028-01-31T12:00:00Z'), 1).lastDate).toBe('2028-02-29');
  expect(scanDateBounds(new Date('2028-02-29T12:00:00Z'), 12).lastDate).toBe('2029-02-28');
});
it('fetches availability one date per request, at most four at a time', async () => {
  let active=0;let maxActive=0;
  const fetch=vi.fn().mockImplementation(async()=>{active++;maxActive=Math.max(maxActive,active);await new Promise(r=>setTimeout(r,5));active--;return Response.json({data:[]});});
  vi.stubGlobal('fetch',fetch);
  const dates=Array.from({length:10},(_,i)=>`2027-01-${String(i+1).padStart(2,'0')}`);
  expect(await new SebProvider('test').getAvailability(dates)).toEqual([]);
  expect(fetch.mock.calls.map(([,init])=>JSON.parse(init.body).dates)).toEqual(dates.map(date=>[date]));
  expect(maxActive).toBe(4);
});
it('sends far dates to SEB only and skips Baltic Tennis when none are in its window', async () => {
  const bounds=scanDateBounds();
  const near=bounds.day(3), far=bounds.day(60);
  const seb=vi.spyOn(SebProvider.prototype,'getAvailability').mockResolvedValue([]);
  const bt=vi.spyOn(BalticTennisProvider.prototype,'getAvailability').mockResolvedValue([]);
  const manager=new CourtProviderManager({...loadOptions(),seb_enabled:true,seb_session_token:'t',baltic_tennis_enabled:true,baltic_tennis_username:'u',baltic_tennis_password:'p'});
  await manager.checkAll([near,far]);
  expect(seb).toHaveBeenCalledWith([near,far]);
  expect(bt).toHaveBeenCalledWith([near]);
  bt.mockClear();
  expect((await manager.checkAll([far])).errors).toEqual([]);
  expect(bt).not.toHaveBeenCalled();
});
it('extends the existing booking check to a selected far date', async () => {
  vi.useFakeTimers();vi.setSystemTime(now);
  const fetch=vi.fn().mockResolvedValue(Response.json({data:{results:[]}}));vi.stubGlobal('fetch',fetch);
  await new SebProvider('test').getBookings('2027-05-01');
  expect(new URL(fetch.mock.calls[0][0]).searchParams.get('to')).toBe('2027-05-01');
});
