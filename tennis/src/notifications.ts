import type { Booking, TimeSlot } from './providers/types.js';
import type { ReminderThreshold } from './booking-reminders.js';
import type { Hold } from './holds.js';

export interface NotificationAction {
  action: string;
  title: string;
  uri?: string;
}

export class HomeAssistantNotifier {
  private token = process.env.SUPERVISOR_TOKEN ?? '';
  private baseUrl = 'http://supervisor/core/api';
  private notifiedSlots = new Map<string, number>(); // slotKey -> timestamp
  private deduplicationTtlMs = 60 * 60 * 1000; // 1 hour

  private async callService(domain: string, service: string, data: Record<string, unknown>): Promise<void> {
    if (!this.token) {
      console.warn('[Notifier] No SUPERVISOR_TOKEN — logging instead:', JSON.stringify(data));
      throw new Error('Home Assistant notification delivery requires SUPERVISOR_TOKEN');
    }

    const res = await fetch(`${this.baseUrl}/services/${domain}/${service}`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: {
        'Authorization': `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`HA API ${res.status}: ${body}`);
    }
  }

  async sendPersistentNotification(message: string, title: string, id?: string): Promise<void> {
    await this.callService('persistent_notification', 'create', {
      message,
      title,
      ...(id && { notification_id: id }),
    });
  }

  async sendMobilePush(deviceId: string, title: string, message: string, actions?: NotificationAction[], openPath?: string): Promise<void> {
    const data: Record<string, unknown> = { title, message };
    if (actions || openPath) {
      // `url` (iOS) and `clickAction` (Android) open a path when the notification itself is tapped.
      data.data = { tag: 'tennis-court-radar', ...(actions ? {actions} : {}), ...(openPath ? {url: openPath, clickAction: openPath} : {}) };
    }
    await this.callService('notify', `mobile_app_${deviceId.trim().replace(/^(notify\.)?mobile_app_/, '')}`, data);
  }

  async sendError(message: string, deviceId?: string): Promise<void> {
    const title = 'Tennis Radar Error';
    try {
      await this.sendPersistentNotification(message, title, 'tennis_court_error');
      console.log('[Notifier] Error notification sent');
    } catch (err) {
      console.error('[Notifier] Failed to send error notification:', err);
    }
    if (deviceId) {
      try {
        await this.sendMobilePush(deviceId, title, message);
        console.log(`[Notifier] Error push sent to ${deviceId}`);
      } catch (err) {
        console.error('[Notifier] Failed to send error push:', err);
      }
    }
  }

  async sendCourtAlert(slots: TimeSlot[], deviceId?: string): Promise<void> {
    const destination = deviceId?.trim().replace(/^(notify\.)?mobile_app_/, '') || 'persistent';
    const deliveryKey = (slot: TimeSlot) => `${destination}:${this.slotKey(slot)}`;
    // Only suppress slots successfully delivered to this destination.
    this.pruneExpired();
    const newSlots = slots.filter(s => {
      const key = deliveryKey(s);
      return !this.notifiedSlots.has(key);
    });

    if (newSlots.length === 0) {
      console.log('[Notifier] All matching slots already notified recently, skipping.');
      return;
    }

    const lines = newSlots.slice(0, 10).map(s =>
      `${s.courtName} ${s.startTime} ${s.date} [${s.provider}]`,
    );
    const title = `🎾 ${newSlots.length} court(s) found`;
    const message = lines.join('\n');

    let delivered = false;
    try {
      await this.sendPersistentNotification(message, title, 'tennis_court_alert');
      if (!deviceId) delivered = true;
      console.log(`[Notifier] Persistent notification sent: ${newSlots.length} slot(s)`);
    } catch (err) {
      console.error('[Notifier] Failed to send persistent notification:', err);
    }

    if (deviceId) {
      try {
        await this.sendMobilePush(deviceId, title, message, [
          { action: 'URI', title: 'Open Booking Site', uri: newSlots.some(s => s.provider === 'SEB') ? 'https://book.sebarena.lt/' : 'https://savitarna.baltictennis.lt/reservation/short' },
          { action: 'DISMISS_TENNIS', title: 'Dismiss' },
        ]);
        delivered = true;
        console.log(`[Notifier] Mobile push sent to ${deviceId}`);
      } catch (err) {
        console.error('[Notifier] Failed to send mobile push:', err);
      }
    }

    if (!delivered) return;

    // Mark slots only after successful delivery
    const now = Date.now();
    for (const s of newSlots) {
      this.notifiedSlots.set(deliveryKey(s), now);
    }
  }

  /** A court was held for the user; tapping opens the add-on page where they confirm and pay. */
  async sendHoldNotification(hold: Hold, openPath: string, deviceId?: string, otherMatches = 0): Promise<void> {
    const day = new Date(`${hold.date}T12:00:00Z`).toLocaleDateString('en-GB', {weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC'});
    const minutesLeft = Math.max(1, Math.round((Date.parse(hold.expiresAt) - Date.now()) / 60_000));
    const venue = hold.provider === 'SEB' ? 'SEB Arena' : 'Baltic Tennis';
    const price = hold.totalEur != null ? ` · €${hold.totalEur.toFixed(2)}` : '';
    const title = `🎾 Held: ${hold.courtName} ${day} ${hold.startTime}–${hold.endTime}`;
    const message = `${venue}${price}. Tap to confirm within ${minutesLeft} min. Nothing is paid until you confirm.${otherMatches ? ` ${otherMatches} more matching slot${otherMatches === 1 ? '' : 's'} also free.` : ''}`;
    const results = await Promise.allSettled([
      this.sendPersistentNotification(`${message}\n\n[Confirm booking](${openPath})`, title, 'tennis_court_hold'),
      ...(deviceId ? [this.sendMobilePush(deviceId, title, message, [{action: 'URI', title: 'Confirm booking', uri: openPath}], openPath)] : []),
    ]);
    results.forEach(result => { if (result.status === 'rejected') console.error('[Notifier] Hold notification failed:', result.reason); });
    if (results.every(result => result.status === 'rejected')) throw new Error('Hold notification could not be delivered');
  }

  async sendBookingReminder(
    booking: Booking,
    threshold: ReminderThreshold,
    hoursUntil: number,
    deviceId?: string,
  ): Promise<void> {
    const title = `\u{1F3BE} Booking in ${threshold.label}`;
    const hoursRounded = Math.round(hoursUntil);
    const message =
      `${booking.courtName} on ${booking.date} at ${booking.startTime}\u2013${booking.endTime} ` +
      `(${booking.provider}) \u2014 ~${hoursRounded}h away`;
    const id = `tennis_booking_reminder_${threshold.name}_${booking.provider}_${booking.date}_${booking.startTime}`;

    try {
      await this.sendPersistentNotification(message, title, id);
      console.log(`[Notifier] Booking reminder (${threshold.name}) sent: ${booking.provider} ${booking.date} ${booking.startTime}`);
    } catch (err) {
      console.error('[Notifier] Failed to send booking reminder:', err);
    }

    if (deviceId) {
      try {
        await this.sendMobilePush(deviceId, title, message);
        console.log(`[Notifier] Booking reminder push sent to ${deviceId}`);
      } catch (err) {
        console.error('[Notifier] Failed to send booking reminder push:', err);
      }
    }
  }

  private slotKey(slot: TimeSlot): string {
    return `${slot.provider}:${slot.courtId}:${slot.date}:${slot.startTime}`;
  }

  private pruneExpired(): void {
    const cutoff = Date.now() - this.deduplicationTtlMs;
    for (const [key, ts] of this.notifiedSlots) {
      if (ts < cutoff) this.notifiedSlots.delete(key);
    }
  }
}
