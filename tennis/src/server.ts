import { scanDatePlan } from './utils/scan-dates.js';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TimeSlot } from './providers/types.js';
import type { AddonOptions } from './utils/config.js';
import { loadOptions, mergeOptions, saveOptions, validateConfig, providerEnabled } from './utils/config.js';
import { matchingSlots } from './providers/matching.js';
import { registerHoldRoutes, type HoldService } from './holds.js';

// Shared state — updated by the polling loop
export interface PollStats {
  durationMs: number;
  datesChecked: number;
  totalSlots: number;
  providerBreakdown: Record<string, number>;
}

export interface ProviderError {
  provider: string;
  date: string;
  error: string;
  time: string;
}

export const globalState: {
  lastPollTime: string | null;
  latestResults: TimeSlot[];
  pollStats: PollStats | null;
  providerErrors: ProviderError[];
  disabledProviders: string[];
} = {
  lastPollTime: null,
  latestResults: [],
  pollStats: null,
  providerErrors: [],
  disabledProviders: [],
};

/** Find a hashed asset file like "app-AB12CD34.js" for a given base name and extension. */
function findAsset(dir: string, base: string, ext: string): string {
  const files = readdirSync(dir);
  const match = files.find(f => f.startsWith(`${base}-`) && f.endsWith(`.${ext}`) && !f.endsWith(`.${ext}.map`));
  return match || `${base}.${ext}`;
}

export function createServer(options: { getCalendarSync?: () => unknown; listCalendars?: () => Promise<{entity_id: string; name: string}[]>; getScanStatus?: () => unknown; getBookedDates?: () => Promise<string[]>; testNotification?: () => Promise<void>; port: number; getOptions: () => AddonOptions; onConfigChange: (opts: AddonOptions) => void; onResumeProviders: () => void; fetchBookings: () => Promise<{ bookings: any[]; errors: string[] }>; holds?: HoldService }) {
  const app = Fastify({ logger: true });
  const appDir = resolve(process.env.APP_DIR || '/app');
  const publicDir = join(appDir, 'public');

  // Discover hashed asset filenames produced by esbuild
  const appJs = findAsset(publicDir, 'app', 'js');
  const appCss = findAsset(publicDir, 'app', 'css');

  // Disable caching on all responses
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    reply.header('Surrogate-Control', 'no-store');
  });

  // Serve static frontend assets (css, js)
  app.register(fastifyStatic, {
    root: publicDir,
    prefix: '/static/',
    decorateReply: true,
    cacheControl: false,
    etag: false,
    lastModified: false,
  });

  const serveIndex = async (request: any, reply: any) => {
    const ingressPath = (request.headers['x-ingress-path'] as string) || '';
    const html = readFileSync(join(publicDir, 'index.html'), 'utf-8')
      .replace(/\{\{INGRESS_PATH\}\}/g, ingressPath)
      .replace(/\{\{APP_JS\}\}/g, appJs)
      .replace(/\{\{APP_CSS\}\}/g, appCss);
    reply.type('text/html').send(html);
  };
  app.get('/', serveIndex);
  app.get('//', serveIndex);

  // API: return current status
  app.get('/api/status', async () => {
    const opts = options.getOptions();
    const dates = scanDatePlan(opts, new Date(), await options.getBookedDates?.().catch(() => []) ?? []);
    const sebActive = providerEnabled(opts, 'SEB').scan && !!opts.seb_session_token && opts.seb_places.length > 0;
    const btActive = providerEnabled(opts, 'BT').scan && !!opts.baltic_tennis_username && !!opts.baltic_tennis_password;
    return {
      running: (sebActive && dates.dates.length > 0) || (btActive && dates.btDates.length > 0),
      scanDates: dates,
      scanStatus: options.getScanStatus?.(),
      lastPoll: globalState.lastPollTime,
      totalSlots: globalState.latestResults.length,
      pollStats: globalState.pollStats,
      configWarnings: validateConfig(opts),
      providerErrors: globalState.providerErrors,
      disabledProviders: globalState.disabledProviders,
      activeHold: options.holds?.active ?? null,
      calendarSync: options.getCalendarSync?.() ?? null,
      availableSlots: matchingSlots(globalState.latestResults, opts),
    };
  });

  app.post('/api/notifications/test', async (_request, reply) => {
    if (!options.testNotification) return reply.code(503).send({error: 'Notification testing unavailable.'});
    try {
      await options.testNotification();
      return {success: true};
    } catch (error) {
      return reply.code(502).send({error: error instanceof Error ? error.message : 'Notification delivery failed.'});
    }
  });

  // API: Home Assistant calendar entities for the calendar sync picker
  app.get('/api/calendars', async (_request, reply) => {
    try {
      return await options.listCalendars?.() ?? [];
    } catch (error) {
      return reply.code(502).send({error: error instanceof Error ? error.message : 'Calendars could not be listed.'});
    }
  });

  // API: get config
  app.get('/api/config', async () => {
    return loadOptions();
  });

  // API: save config
  app.post('/api/config', async (request, reply) => {
    const body = request.body as Partial<AddonOptions>;
    const current = loadOptions();

    if (body.scan_days !== undefined && (typeof body.scan_days !== 'object' || body.scan_days === null || Array.isArray(body.scan_days))) {
      return reply.code(400).send({error: 'Scan days must map YYYY-MM-DD dates to a time window number.'});
    }
    if (body.scan_windows !== undefined && !Array.isArray(body.scan_windows)) {
      return reply.code(400).send({error: 'Time windows must be a list.'});
    }
    const updated: AddonOptions = mergeOptions(current, body);

    saveOptions(updated);
    options.onConfigChange(updated);

    return { success: true };
  });

  // API: fetch bookings on demand
  app.get('/api/bookings', async () => {
    try {
      return await options.fetchBookings();
    } catch (err) {
      return { bookings: [], errors: [err instanceof Error ? err.message : String(err)] };
    }
  });

  // API: resume disabled providers
  app.post('/api/resume', async () => {
    options.onResumeProviders();
    return { success: true };
  });

  if (options.holds) registerHoldRoutes(app, options.holds);

  app.listen({ port: options.port, host: '0.0.0.0' });
  return app;
}
