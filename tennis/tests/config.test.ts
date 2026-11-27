import { expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanDatePlan } from '../src/utils/scan-dates.js';

async function withConfig(saved: object, test: (config: typeof import('../src/utils/config.js'), dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(),'tennis-config-'));
  vi.stubEnv('DATA_DIR',dir);
  vi.resetModules();
  try {
    writeFileSync(join(dir,'config.json'),JSON.stringify(saved));
    await test(await import('../src/utils/config.js'), dir);
  } finally {vi.unstubAllEnvs(); vi.resetModules(); rmSync(dir,{recursive:true,force:true});}
}

it('moves 1.57 settings to time windows, per-day windows and per-venue switches', () => withConfig({
  scan_dates:['2027-02-10','bad'],preferred_start_time:'18:00',preferred_end_time:'22:00',auto_hold:false,poll_interval_seconds:15,
  night_poll_interval_seconds:900,seb_future_weekdays:[1,5],seb_future_interval_hours:2,seb_future_months:3,
}, ({loadOptions,saveOptions,validateConfig,getEffectiveIntervalMs}, dir) => {
  const options = loadOptions();
  for (const key of ['scan_dates','preferred_start_time','preferred_end_time','auto_hold','poll_interval_seconds','night_poll_interval_seconds','seb_future_weekdays','seb_future_interval_hours','seb_future_months']) {
    expect(options).not.toHaveProperty(key);
  }
  expect(options.scan_windows).toEqual([{start:'18:00',end:'22:00'},{start:'',end:''},{start:'',end:''}]);
  expect(options.scan_days).toEqual({'2027-02-10':1});
  expect(options).toMatchObject({seb_auto_hold:false,baltic_tennis_auto_hold:false,seb_poll_interval_seconds:15,baltic_tennis_poll_interval_seconds:15});
  expect(getEffectiveIntervalMs(options,'SEB')).toBe(15_000);
  expect(getEffectiveIntervalMs({...options,baltic_tennis_poll_interval_seconds:3},'BT')).toBe(10_000);
  expect(scanDatePlan(options,new Date('2026-09-09T12:00:00Z')).dates).toEqual(['2027-02-10']);
  expect(scanDatePlan(options,new Date('2026-06-09T12:00:00Z')).dates).toEqual([]);
  saveOptions(options);
  expect(JSON.parse(readFileSync(join(dir,'config.json'),'utf8'))).toMatchObject({scan_days:{'2027-02-10':1}});
  expect(validateConfig(options).some(w => w.field === 'notify_device')).toBe(true);
  expect(validateConfig({...options,scan_days:{}}).some(w => w.field === 'scan_days')).toBe(true);
  expect(validateConfig({...options,scan_windows:[{start:'',end:''},{start:'',end:''},{start:'',end:''}]}).some(w => w.field === 'scan_windows')).toBe(true);
}));

it('keeps independent per-venue settings and normalizes windows and days on save', () => withConfig({}, ({loadOptions,mergeOptions}) => {
  const merged = mergeOptions(loadOptions(), {
    seb_enabled:true,seb_auto_hold:false,seb_poll_interval_seconds:90,baltic_tennis_enabled:false,baltic_tennis_poll_interval_seconds:300,
    scan_windows:[{start:'07:00',end:'09:00'},{start:'25:00',end:'26:00'}] as any,
    scan_days:{'2027-01-05':2,'2027-01-06':4,'nope':1} as any,
  });
  expect(merged).toMatchObject({seb_auto_hold:false,seb_poll_interval_seconds:90,baltic_tennis_enabled:false,baltic_tennis_poll_interval_seconds:300,baltic_tennis_auto_hold:true});
  expect(merged.scan_windows).toEqual([{start:'07:00',end:'09:00'},{start:'',end:''},{start:'',end:''}]);
  expect(merged.scan_days).toEqual({'2027-01-05':2});
}));
