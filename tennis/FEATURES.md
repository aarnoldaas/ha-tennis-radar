# Tennis Radar — Features

Home Assistant add-on that scans tennis court availability across multiple booking systems (SEB Arena, Baltic Tennis) and surfaces matching slots via the web UI and Home Assistant notifications.

This repository contains only the Tennis Radar add-on.

## Conventions

- Runs as a standalone Home Assistant add-on (amd64, aarch64)
- Web ingress on port 8099
- Persistent data storage at `/data` inside the container
- Supervisor API access for Home Assistant notifications and calendar sync (REST and WebSocket)
- Build pipeline: esbuild bundles backend to `dist/bundle.cjs` and frontend to content-hashed `public/app-[HASH].{js,css}` assets; server discovers the hashed filenames at startup
- Container dependency installation uses `--legacy-peer-deps` to bypass npm's automatic peer-resolution `edgesOut` crash. Required runtime peers are direct dependencies; test-runner peers are not needed for bundling. Local development installation keeps normal peer resolution.

## Court Availability Monitoring

- **Scan startup and diagnostics** — saving settings and retrying connections trigger immediate scans; changes during a scan queue one fresh scan without overlap. Missing or expired selected dates produce a visible warning. Scan details show the scanned days, how many were skipped because you have a court, and each venue's state and next check.
- **Notification test** — Settings can send a test push to the saved device without court availability or booking actions, and displays HA acceptance or the delivery error.
- **Per-venue scanning** — SEB Arena and Baltic Tennis each have their own **Scan** switch, **Hold matching courts** switch and **Check every (seconds)** interval (10–3600 s, default 60 s), and each runs its own scan loop. A venue with scanning off sends no availability requests (its login is still used for bookings and balances). Saving settings or retrying connections checks both venues immediately
- **Multi-provider support** — query multiple tennis court systems simultaneously
- **Date scanning** — check only explicitly selected dates, from **today** up to **6 months** ahead (SEB's booking horizon; its price list in the capture ran to 2027-06-01). Each selected day is checked on each venue's interval. No selection means no scanning; past and out-of-window dates are ignored. There is no automatic fallback and no separate future schedule or recurring weekdays (removed in 1.55.0; old `seb_future_*` settings are dropped on load)
- **Shared booking cache** — the bookings page, auto-hold (overlap check), hold actions and reminders share one network refresh per hour, including simultaneous requests, covering all configured providers through the latest selected date. Failed lookups are also cached for an hour. Startup, settings changes, payments and cancellations refresh immediately. External bookings and cancellations may take up to one hour to appear.
- **Booked days are not scanned** — a selected day you already have a court on (at either venue, from the booking cache) is skipped by both venues and shown in the calendar. It is scanned again once the booking is cancelled (immediately when cancelled in the add-on; within the hour when cancelled on the venue site). If the booking lookup fails, all selected days are scanned
- **Baltic Tennis window** — Baltic Tennis only receives selected dates within the next **14 days**; later dates are checked at SEB only. A scan with no Baltic Tennis dates does not contact it.
- **SEB request speed** — SEB answers one date in about 1 s but eight dates in about 4 s (measured from a book.sebarena.lt capture). Scans therefore send **one date per request, up to 4 in parallel**. Baltic Tennis calendar pages are fetched **up to 3 dates in parallel**, sharing one login. Each request retains its 20-second timeout. With many selected dates each check sends one SEB request per date, so Settings suggests a longer check interval above 20 dates. Changing settings clears old results.
- **Container date compatibility** — assemble machine-readable dates from named Intl parts instead of parsing locale-formatted text. Supports English-only ICU runtimes for scanning, reminder cleanup and booking freshness checks.
- **Calendar boundary** — date selection uses Europe/Vilnius dates and a 6-calendar-month horizon, clamped to the last day of the target month.
- **Time windows** — up to three windows (earliest start – latest finish, e.g. 17:00–21:00 and 07:00–09:00). Each selected day uses one window, and courts on that day must fit inside it. A day whose window is cleared is not scanned and is shown struck through. 1.57 settings move to window 1 (the old start/end), every old date on window 1, and the old hold switch and interval copied to both venues
- **Duration filtering** — minimum booking duration (30–180 minutes)
- **Today** — today can be selected (since 1.59.0). Only the part of its window from the next half hour (Europe/Vilnius) counts, so courts that already started are never alerted or held; once the window has passed, today finds nothing. Auto-hold also never holds a start time in the past
- **Slot merging** — consecutive 30-minute slots merged into continuous blocks

## Providers

### SEB Arena

- Queries the Teniso Pasaulis API for court availability
- Session token authentication
- Fetches court name, surface type, price, and slot status
- Retrieves user's existing bookings (next 6 months, extended through the latest selected date when needed) with pricing and order line IDs (`sab_id`). Back-to-back lines are merged into one booking that keeps every ID
- Price quotes per length (`POST /v1/timeInfoBatch`), account credit (`GET /v1/credit`), cart holds, payment from credit and cancellation (`POST /v1/cancelOrder` with `sabID`)
- SEB can split one booking into several cart rows by price band (for example a 90-minute night booking is a 60 + 30 minute pair). Payment accepts contiguous rows that exactly cover the booked court and time

### Baltic Tennis

- Scrapes the Baltic Tennis booking portal
- Username/password authentication with CSRF form tokens, all response cookies, and automatic session renewal
- Shared in-flight login prevents polling and booking requests from racing; HTTP login failures are reported explicitly
- Parses Lithuanian calendar format
- Retrieves user's upcoming bookings with price and duration

### Provider Management

- Enable/disable providers independently for radar polling — credentials remain active for bookings even when a provider is excluded from the radar
- Provider failures never disable radar polling: per-provider exponential retry delays from 30 seconds to 5 minutes, retried on the next scheduled poll after the delay
- One-click reset of retry delays; successful requests clear the error and failure count
- Concurrent fetching across providers

## Hold and Confirm

- **Auto-hold** (each venue's "Hold matching courts" switch, on by default) — when a venue's scan finds matching courts, the radar holds the **soonest** date and time for the preferred session length, starting at the earliest matching time. Ties go to SEB court 21 → 1, then Baltic Tennis. Days that already have a booking at either venue are skipped, so a booked day never gets a second court held. If a court cannot be held it tries the next match (up to 3), then falls back to a plain alert. A venue with holding off only sends court alerts. Because each venue scans on its own interval, the soonest-first choice is made within the venue whose scan found the courts Holding costs nothing; the venue keeps the court for about 10 minutes
- **One hold at a time** — while a hold waits for the user (or a payment runs), venues with holding on send no new holds or court alerts; a venue with holding off keeps sending alerts
- **Ignored holds** — a hold that expires, fails or is released unpaid puts that exact court and time on a **1-hour cooldown**, so a court is not blocked from other players every 10 minutes. Other matching slots can still be held
- **Notification** — "🎾 Held: <court> <day> <time>" with venue, price, minutes left and how many other matches are free. Tapping the phone notification (`url` / `clickAction`) or its **Confirm booking** button opens the add-on panel at `/hassio/ingress/<slug>`; the slug comes from the container `HOSTNAME`. The persistent HA notification carries the same link. There is no direct-pay button: paying always happens on the page
- **Confirm page** — the add-on's start page (Find a court) shows the held court at the top with a live countdown, price, the venue balance and two actions: **Confirm and pay** (SEB account credit or Baltic Tennis balance) and **Release court**. Releasing a Baltic Tennis hold removes it from the venue cart; SEB has no release request, so its hold just expires. Outcomes (booked, expired, failed, uncertain, released) stay visible for an hour
- **Payment safety** — payment requires the confirmed total to equal the cart total to the cent, and only one booking action runs at a time. SEB pays only a cart whose contiguous rows exactly cover the held court and time, for the account, with no other items (SEB may split a booking by price band, e.g. 60 + 30 minutes). Baltic Tennis pays its whole account cart, so it pays only when the cart holds exactly the held court at the confirmed price with no balance shortfall. Payment intent is saved before the request; an interrupted or uncertain payment is shown as such and never retried
- **Saved holds** — holds are stored in `/data/holds.json` (last 7 days) so a restart keeps a waiting hold and never loses an uncertain payment. A waiting hold also survives setting changes; only a change to that venue's login ends it, because the hold sits in the old account's cart
- **Cancel** — My bookings lists upcoming bookings at both venues with account balances. SEB bookings cancel whole: every order line of a merged booking after one confirmation, with per-line failures reported. Baltic Tennis bookings show Cancel while the site still allows it (until 48 hours before the start), otherwise they link to the site. Order IDs are checked against current bookings first; a cancelled booking's hold shows Cancelled
- **Live auto-hold check (2026-11-26)** — on the real SEB account the first scan held Centrinis (CC), 2026-12-29 17:30–19:00 (90 min). SEB filled in the cart total (€63.00, split into 60 + 30 minute rows) only a moment after the court was added, so the hold re-reads the cart until the total appears and the page fills in a missing price. The confirm page showed the hold with countdown and price after a restart; Release court left credit and bookings unchanged. Phone notification delivery was not part of this local run
- **No grid view** — the earlier Book a court grid and its background two-week refresh were removed (1.57.0). Courts are only fetched by the radar scan
- **Baltic Tennis requests** — holding, paying, releasing and cancelling use the requests recorded from the live site on 2026-11-26: lengths and prices from `GET /ajax/getCourtDurationList`; hold with `POST /reservation/PutIntoCart` (`iCourtId`, `sDate`, `sStartTime`, `sDuration`, `sPastaba`, CSRF; no price is sent, the site prices it); release with `POST /cart/remove/{item}`; pay from the account balance with `POST /reservation/MakeReservation`; cancel with `POST /reservation/CancelReservation` (`iSaleId`). Because MakeReservation pays the whole account cart, payment requires the cart to hold exactly the held court at the confirmed price with no balance shortfall. Removing a Baltic Tennis hold releases it on the site. Bookings carry their sale ID only while the site still offers cancelling (until 48 hours before the start); later bookings link to the site instead
- **Live verification (2026-11-26, local run against SEB and Baltic Tennis, before the grid was removed)** — availability loaded without errors: SEB about 0.8 s per day (22 courts), Baltic Tennis about 1.6 s per day (4 courts). SEB cycle on SEB 04, 2026-12-03 07:00–07:30: hold (cart €14.00) → pay from credit (order 4341727) → cancel (credit restored immediately). Baltic Tennis cycle recorded on the live site on Hard 3, 2026-12-02 10:00–10:30: cart €17.00 (10-minute hold) → pay from balance (€79.00 → €62.00, sale 214753) → cancel (balance restored to €79.00 immediately). A background add-on login did not sign the user out of the Baltic Tennis website. The same Baltic Tennis cycle then ran through the add-on itself (Hard 3, 2026-12-02 10:00–10:30): hold (cart item, €17.00) → pay (balance €79.00 → €62.00, sale 214755) → cancel (balance back to €79.00, hold shown as Cancelled). The site writes its CSRF token as a JavaScript literal with `=` escaped as `\x3D`; the add-on decodes it as the browser does, otherwise the site answers HTTP 400 "CSRF raktas negali būti patikrintas"

## Notifications

- **Home Assistant persistent notifications** in the HA notification panel
- **Delivery retries** — failed pushes are retried on the next scan instead of being suppressed for an hour; changing the destination allows fresh alerts. Both device names and full `notify.mobile_app_*` service names are accepted. HA requests time out after 20 seconds.
- **Mobile push notifications** to a configured device. Plain court alerts have Open Booking Site / Dismiss; held courts have Confirm booking, which opens the add-on page
- **Deduplication** — suppresses duplicate alerts for the same slot within 1 hour
- **Error alerts** after 3 consecutive provider failures, once per outage; automatic retries continue
- **Booking reminders** — automatic reminders at 168 hours (1 week), 72 hours (3 days) and 49 hours before each existing booking, using Europe/Vilnius time including daylight-saving changes. Bookings are fetched from providers every hour and cached in memory; a lightweight in-memory tick re-evaluates the cache every 30 minutes so threshold crossings fire promptly without re-hitting the network. Each `(booking, threshold)` fires at most once with state persisted to `/data/booking-reminders.json` so restarts don't resend. If the addon comes online late, only the most-imminent applicable threshold fires.

## Calendar Sync

- **Bookings in a calendar** — Settings → **Calendar** picks a Home Assistant calendar entity (`calendar_entity`, empty = off). The add-on keeps one event per upcoming booking at either venue in it. To see bookings in **Google Calendar**, add HA's Google Calendar integration with read-write access and pick that calendar (a separate "Tennis" Google calendar is recommended). Any HA calendar that can create events works, such as Local Calendar
- **Events** — title "🎾 Tennis · <court>", location "<venue>, Vilnius", start and end with the Europe/Vilnius offset (daylight saving included), and a description with venue, time, length, price and a marker `[tennis-radar:<provider|court|date|time>]`
- **When** — after every booking cache refresh: hourly, at startup, after saving settings, and right after paying or cancelling in the add-on. Bookings made or cancelled on a venue site appear within the hour
- **Adding** — via the `calendar.create_event` service. Events are listed with `GET /api/calendars/<entity>` and matched by marker, so a restart never duplicates. Calendars such as Google in HA may list a new event only after their own refresh, so each created booking is also remembered for 3 hours in `/data/calendar-sync.json`
- **Removing** — over the WebSocket API (`calendar/event/delete`, which HA offers only there). Only events carrying the marker are removed — never your own events — and only when: the booking is gone from a venue whose bookings were read successfully (a failed lookup removes nothing), the booking has not started, and its date is within the booking lookup range (at least 5 months ahead, and every selected day). Extra copies of one booking are removed too. If the calendar cannot delete events, the problem is shown in Settings and the event stays
- **Status** — Settings shows how many upcoming bookings are in the calendar, when it last synced, how many events were added and removed, and any errors (calendar missing, no write access, delete refused)

## Web UI

Single-page application with persistent sidebar (desktop, 220px) and bottom tab bar (mobile). Forest-green dark theme, lime accents, DM Sans typography, and tabular numeric data. Responsive court illustration and accessible navigation with visible connection status.

Navigation: **Tennis Radar** (Find a court, My bookings) + **Settings**. On phones the bottom tabs are Courts, Bookings, Settings.

### Courts Screen
- Held court waiting for confirmation at the top (see Hold and Confirm), with countdown, price, balance, Confirm and pay, Release court
- Available slots grouped by date with cards showing court name, time range, duration, provider
- Summary of matching time slots, with venue and date filters and a clear-filters recovery action
- Search preferences shortcut; separate loading, first-scan, empty, filtered-empty, and stale connection states
- Collapsible scan statistics and booking setup details

### Bookings Screen
- User's existing bookings from all providers with configured credentials, grouped by date — bookings are returned regardless of whether the provider is enabled for radar polling
- Back-to-back bookings on the same court (where one ends exactly when the next begins) are merged into a single combined session — duration is summed and price is summed when the format is parseable
- Court name, time, duration, provider, price, status
- SEB credit and Baltic Tennis balance, Cancel where the venue allows it (see Hold and Confirm)
- Manual refresh button, error handling for fetch failures

### Settings Screen
- **01 / What times suit you?** — three numbered, colour-coded time windows (start, finish, Clear) with inline validation (both times, start before end; at least one window), and the minimum session length
- **02 / Which days?** — a month calendar (one month on phones, two side by side on wider screens, with month navigation) from today up to 6 months ahead. Each tap moves a day to its next window: off → 1 → 2 → 3 → off, skipping windows that are not set. Days show their window colour and number; a legend lists the windows. Days you already have a court on get a yellow dot (and a striped fill when selected), with the booking in the tooltip and screen-reader label. Days beyond the Baltic Tennis window have a dashed border. Selected days appear as removable chips with their window times ("booked" when skipped). Summary of days scanned and skipped, Clear all, and a load hint for many days
- **Provider cards** — SEB Arena and Baltic Tennis, each with a **Scan** switch in the header, **Hold matching courts** and **Check every (seconds)** (disabled while scanning is off), and the credential fields (always shown, since bookings and balances use them)
- **Calendar** — picker of Home Assistant calendar entities (text field when they cannot be listed), Google Calendar setup guidance, and the last sync result
- **Notifications** — mobile notification device guidance and a test push
- **Advanced options** — collapsible debug logging toggle
- Persistent draft when changing app tabs, discard action, disabled unchanged saves, loading/retry feedback, and reload/close warning for unsaved edits
- Save bar stays above mobile navigation; inputs are locked while saving
- Session token is masked; calendar days are buttons with pressed state and full date labels for screen readers

### Status & Errors
- Status badge in sidebar: Running / Issues / Error / Loading
- Configuration warnings (invalid times, missing credentials, no providers enabled)
- Provider error banner from the first failure, automatic retry time, and a retry-delay reset button; incomplete availability is distinguished from no matching courts

## Resilience

- Exponential backoff on polling failures (max 5 minutes), without permanently stopping after repeated errors
- Provider requests time out after 20 seconds so a stalled API cannot hang polling
- Provider isolation — one failure doesn't affect others
- Automatic session reconnection (Baltic Tennis)
- Graceful shutdown on SIGTERM/SIGINT

## Configuration

- Persistent config stored in `/data/config.json`
- Falls back to HA add-on options, then defaults
- Validates settings and returns warnings to UI
- Legacy key migration (teniso_pasaulis → seb; 1.57 `scan_dates`, `preferred_start_time`/`preferred_end_time`, `auto_hold`, `poll_interval_seconds` → `scan_days`, `scan_windows`, `seb_/baltic_tennis_auto_hold`, `seb_/baltic_tennis_poll_interval_seconds`)

## API Endpoints

- `GET /api/status` — per-venue scan status (`scanStatus.SEB`, `scanStatus.BT`), scan plan (`selected`, `dates`, `btDates`, `booked`), available slots, provider stats, config warnings, last calendar sync (`calendarSync`)
- `GET /api/calendars` — Home Assistant calendar entities (`entity_id`, `name`) for the calendar picker
- `GET /api/bookings` — user's existing court bookings from all providers
- `GET /api/config`, `POST /api/config` — read/update configuration
- `POST /api/resume` — re-enable disabled providers
- `GET /api/holds` — held courts (waiting and recent outcomes)
- `POST /api/holds/:id/pay` (`{confirmedTotalEur}`), `POST /api/holds/:id/release`
- `GET /api/balances` — SEB credit and Baltic Tennis balance, each with its own error
- `POST /api/bookings/cancel` (`{orderIds}`) — cancel all lines of one booking

## Tech Stack

- **Frontend**: React 18, TypeScript, Mantine UI v7, esbuild
- **Backend**: Fastify, Node.js 20+
- **Deployment**: Docker (Alpine Linux), s6-overlay, port 8099
- **Design tokens**: DM Sans + JetBrains Mono, warm dark theme, amber/gold accent, CSS custom properties
- **Cache control**: all responses include no-cache headers; content-hashed bundle filenames (`app-[HASH].js`) ensure fresh assets after deploys
