import { afterEach, expect, it, vi } from 'vitest';
import { scanDateBounds, scanDatePlan } from '../src/utils/scan-dates.js';
import { SebProvider } from '../src/providers/seb.js';
import { BalticTennisProvider } from '../src/providers/baltic-tennis.js';
import { CourtProviderManager } from '../src/providers/manager.js';
import { loadOptions } from '../src/utils/config.js';
import { matchingSlots } from '../src/providers/matching.js';
import { nextWindow } from '../src/frontend/date-picker.js';
const now=new Date('2026-09-09T12:00:00Z');
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();});

const windows=[{start:'07:00',end:'09:00'},{start:'',end:''},{start:'18:00',end:'21:00'}];
const days=(dates:string[],window=1)=>({scan_windows:windows,scan_days:Object.fromEntries(dates.map(date=>[date,window]))});
it('scans only selected dates from today up to six months ahead', () => {
  const plan=scanDatePlan(days(['2026-09-01','2026-09-08','2026-09-09','2026-09-10','2026-09-23','2026-09-23','2026-11-20','2027-03-09','2027-03-10']),now);
  expect(plan.dates).toEqual(['2026-09-09','2026-09-10','2026-09-23','2026-11-20','2027-03-09']);
  expect(plan.lastDate).toBe('2027-03-09');
  expect(plan.btDates).toEqual(['2026-09-09','2026-09-10','2026-09-23']);
});
it('offers only times that have not started yet today', () => {
  const options={...loadOptions(),preferred_duration_minutes:60,scan_windows:[{start:'08:00',end:'22:00'},{start:'',end:''},{start:'',end:''}],scan_days:{'2026-09-09':1,'2026-09-10':1}};
  const free=(date:string)=>({courtId:'1',courtName:'SEB 01',date,startTime:'08:00',endTime:'22:00',durationMinutes:840,status:'available' as const,provider:'SEB' as const});
  // 15:10 in Vilnius (UTC+3): today starts at the next half hour; tomorrow is untouched.
  expect(matchingSlots([free('2026-09-09'),free('2026-09-10')],options,new Date('2026-09-09T12:10:00Z')).map(slot=>[slot.date,slot.startTime,slot.endTime]))
    .toEqual([['2026-09-09','15:30','22:00'],['2026-09-10','08:00','22:00']]);
  expect(matchingSlots([free('2026-09-09')],options,new Date('2026-09-09T11:59:00Z'))[0].startTime).toBe('15:00');
  expect(matchingSlots([free('2026-09-09')],options,new Date('2026-09-09T18:30:00Z'))).toEqual([]);
});
it('skips days you already have a court on and days whose window is not set', () => {
  const plan=scanDatePlan({scan_windows:windows,scan_days:{'2026-09-10':1,'2026-09-11':2,'2026-09-12':3,'2026-09-13':1}},now,['2026-09-13','2026-10-01']);
  expect(plan).toMatchObject({selected:['2026-09-10','2026-09-12','2026-09-13'],dates:['2026-09-10','2026-09-12'],btDates:['2026-09-10','2026-09-12'],booked:['2026-09-13']});
});
it('matches each day against its own time window', () => {
  const options={...loadOptions(),preferred_duration_minutes:60,scan_windows:windows,scan_days:{'2026-09-10':1,'2026-09-12':3}};
  const free=(date:string)=>({courtId:'1',courtName:'SEB 01',date,startTime:'06:00',endTime:'22:00',durationMinutes:960,status:'available' as const,provider:'SEB' as const});
  expect(matchingSlots([free('2026-09-10'),free('2026-09-12'),free('2026-09-13')],options).map(slot=>[slot.date,slot.startTime,slot.endTime]))
    .toEqual([['2026-09-10','07:00','09:00'],['2026-09-12','18:00','21:00']]);
});
it('cycles a day through the set windows and then off', () => {
  expect([undefined,1,3].map(current=>nextWindow(current,windows))).toEqual([1,3,undefined]);
  expect(nextWindow(undefined,[{start:'',end:''},{start:'10:00',end:'12:00'},{start:'',end:''}])).toBe(2);
});
it('does not scan without a selection and uses Vilnius calendar boundaries', () => {
  expect(scanDatePlan(days([]),now).dates).toEqual([]);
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
  seb.mockClear();
  await manager.checkAll([near],'BT');
  expect(seb).not.toHaveBeenCalled();
  expect(bt).toHaveBeenCalledWith([near]);
});
it('extends the existing booking check to a selected far date', async () => {
  vi.useFakeTimers();vi.setSystemTime(now);
  const fetch=vi.fn().mockResolvedValue(Response.json({data:{results:[]}}));vi.stubGlobal('fetch',fetch);
  await new SebProvider('test').getBookings('2027-05-01');
  expect(new URL(fetch.mock.calls[0][0]).searchParams.get('to')).toBe('2027-05-01');
});
