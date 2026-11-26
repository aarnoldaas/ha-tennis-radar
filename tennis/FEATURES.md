# Tennis Radar — Features

Home Assistant add-on that scans tennis court availability across multiple booking systems (SEB Arena, Baltic Tennis) and surfaces matching slots via the web UI and Home Assistant notifications.

This repository contains only the Tennis Radar add-on.

## Conventions

- Runs as a standalone Home Assistant add-on (amd64, aarch64)
- Web ingress on port 8099
- Persistent data storage at `/data` inside the container
- Supervisor API access for Home Assistant notifications
- Build pipeline: esbuild bundles backend to `dist/bundle.cjs` and frontend to content-hashed `public/app-[HASH].{js,css}` assets; server discovers the hashed filenames at startup
- Container dependency installation uses `--legacy-peer-deps` to bypass npm's automatic peer-resolution `edgesOut` crash. Required runtime peers are direct dependencies; test-runner peers are not needed for bundling. Local development installation keeps normal peer resolution.

## Court Availability Monitoring

- **Scan startup and diagnostics** — saving settings and retrying connections trigger immediate scans; changes during a scan queue one fresh scan without overlap. Missing or expired selected dates produce a visible warning. Scan details show selected dates, active scanning and the next scheduled check.
- **Notification test** — Settings can send a test push to the saved device without court availability or booking actions, and displays HA acceptance or the delivery error.
- **Automatic polling** with configurable interval (10–3600 seconds, default 30s)
- **Multi-provider support** — query multiple tennis court systems simultaneously
- **Date scanning** — check only explicitly selected dates, from tomorrow up to **6 months** ahead (SEB's booking horizon; its price list in the capture ran to 2027-06-01). Every selected date is checked on the one regular interval. No selection means no scanning; past and out-of-window dates are ignored. There is no automatic fallback and no separate future schedule or recurring weekdays (removed in 1.55.0; old `seb_future_*` settings are dropped on load)
- **Shared booking cache** — the bookings page, auto-hold (overlap check), hold actions and reminders share one network refresh per hour, including simultaneous requests, covering all configured providers through the latest selected date. Failed lookups are also cached for an hour. Startup, settings changes, payments and cancellations refresh immediately. External bookings and cancellations may take up to one hour to appear. Dates with existing bookings are still scanned.
- **Baltic Tennis window** — Baltic Tennis only receives selected dates within the next **14 days**; later dates are checked at SEB only. A scan with no Baltic Tennis dates does not contact it.
- **SEB request speed** — SEB answers one date in about 1 s but eight dates in about 4 s (measured from a book.sebarena.lt capture). Scans therefore send **one date per request, up to 4 in parallel**. Baltic Tennis calendar pages are fetched **up to 3 dates in parallel**, sharing one login. Each request retains its 20-second timeout. With many selected dates each check sends one SEB request per date, so Settings suggests a longer check interval above 20 dates. Changing settings clears old results.
- **Container date compatibility** — assemble machine-readable dates from named Intl parts instead of parsing locale-formatted text. Supports English-only ICU runtimes for scanning, reminder cleanup and booking freshness checks.
- **Calendar boundary** — date selection uses Europe/Vilnius dates and a 6-calendar-month horizon, clamped to the last day of the target month.
- **Time preferences** — filter by earliest start time and latest end time
- **Duration filtering** — minimum booking duration (30–180 minutes)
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

- **Auto-hold** (Settings → "Hold matching courts for me", on by default) — when a scan finds matching courts, the radar holds the **soonest** date and time for the preferred session length, starting at the earliest matching time. Ties go to SEB court 21 → 1, then Baltic Tennis. Days that already have a booking at either venue are skipped, so a booked day never gets a second court held. If a court cannot be held it tries the next match (up to 3), then falls back to a plain alert. Holding costs nothing; the venue keeps the court for about 10 minutes
- **One hold at a time** — while a hold waits for the user (or a payment runs), no new holds or court alerts are sent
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
- **Scan dates** — a month calendar (one month on phones, two side by side on wider screens, with month navigation) from tomorrow up to 6 months ahead. Tap days to toggle; selected dates appear as removable chips, grey when beyond the Baltic Tennis window. Clear all, a count of past dates ignored, and a load hint for many dates
- **Playing preferences** — earliest start, latest finish with inline time validation, minimum session duration
- **Notifications & scanning** — "Hold matching courts for me" switch (on by default), one polling interval around the clock, mobile notification device guidance
- **Provider cards** — SEB Arena and Baltic Tennis with always-visible Enabled toggle in the card header; credential fields shown when enabled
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
- Legacy key migration (teniso_pasaulis → seb)

## API Endpoints

- `GET /api/status` — polling status, available slots, provider stats, config warnings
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
