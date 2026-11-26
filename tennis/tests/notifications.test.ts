import { expect, it, vi } from 'vitest';
import { HomeAssistantNotifier } from '../src/notifications.js';
it('sends a booking-site link without payment actions, and deduplicates repeated notifications', async () => {
  const notifier = new HomeAssistantNotifier();
  vi.spyOn(notifier,'sendPersistentNotification').mockResolvedValue();
  const push = vi.spyOn(notifier,'sendMobilePush').mockResolvedValue();
  const slots = [{courtId:'121',courtName:'SEB 21',date:'2026-09-10',startTime:'17:00',endTime:'18:00',durationMinutes:60,status:'available' as const,provider:'SEB' as const}];
  await notifier.sendCourtAlert(slots,'test-device');
  expect(push.mock.calls[0][3]).toContainEqual({action:'URI',title:'Open Booking Site',uri:'https://book.sebarena.lt/'});
  expect(push.mock.calls[0][3]?.some(action => action.action.startsWith('TENNIS_BOOK_'))).toBe(false);
  await notifier.sendCourtAlert(slots,'test-device');
  expect(push).toHaveBeenCalledTimes(1);
});

const slot = {courtId:'121',courtName:'SEB 21',date:'2026-09-10',startTime:'17:00',endTime:'18:00',durationMinutes:60,status:'available' as const,provider:'SEB' as const};
it('retries failed mobile delivery even when the HA panel notification succeeded', async () => {
  const notifier = new HomeAssistantNotifier();
  vi.spyOn(notifier,'sendPersistentNotification').mockResolvedValue();
  const push = vi.spyOn(notifier,'sendMobilePush').mockRejectedValueOnce(new Error('HA unavailable')).mockResolvedValue();
  await notifier.sendCourtAlert([slot],'iphone');
  await notifier.sendCourtAlert([slot],'iphone');
  await notifier.sendCourtAlert([slot],'iphone');
  expect(push).toHaveBeenCalledTimes(2);
});
it('delivers to a newly configured phone after a panel-only alert and after changing phones', async () => {
  const notifier = new HomeAssistantNotifier();
  vi.spyOn(notifier,'sendPersistentNotification').mockResolvedValue();
  const push = vi.spyOn(notifier,'sendMobilePush').mockResolvedValue();
  await notifier.sendCourtAlert([slot]);
  await notifier.sendCourtAlert([slot],'iphone');
  await notifier.sendCourtAlert([slot],'second_iphone');
  expect(push).toHaveBeenCalledTimes(2);
});
it('retries failed panel-only notifications', async () => {
  const notifier = new HomeAssistantNotifier();
  const panel = vi.spyOn(notifier,'sendPersistentNotification').mockRejectedValueOnce(new Error('offline')).mockResolvedValue();
  await notifier.sendCourtAlert([slot]);
  await notifier.sendCourtAlert([slot]);
  await notifier.sendCourtAlert([slot]);
  expect(panel).toHaveBeenCalledTimes(2);
});
it('accepts device suffixes and full service names without duplicating mobile_app', async () => {
  vi.stubEnv('SUPERVISOR_TOKEN','test');
  const fetch = vi.fn().mockImplementation(async () => Response.json([]));
  vi.stubGlobal('fetch',fetch);
  try {
    const notifier = new HomeAssistantNotifier();
    for (const device of ['iphone','mobile_app_iphone',' notify.mobile_app_iphone ']) {
      await notifier.sendMobilePush(device,'Test','Test');
    }
    expect(fetch.mock.calls.every(([url]) => url === 'http://supervisor/core/api/services/notify/mobile_app_iphone')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});
