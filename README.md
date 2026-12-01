# URL Scheduler

A web application for managing campaign URLs, resolving redirect chains through country-specific Bright Data proxies, scheduling bulk resolution jobs, and reviewing resolution, usage, timing, and activity reports.

## Features

- Create, edit, search, filter, import, export, and refresh campaign URLs.
- Resolve a URL in a selected country and inspect its final destination and country verification result.
- Import scheduled URL jobs from CSV or XLSX, then pause, resume, cancel, or reschedule jobs and review their results.
- Import campaigns through a persistent server-side queue; progress, results, and country verification survive page navigation and server restarts.
- Review campaign import history with pagination, URL-level status and failure details, redirect-chain inspection, CSV export, and configurable 10-second default auto-refresh.
- Pause, resume, or cancel campaign imports from Import History; the Campaigns progress panel also provides a Cancel Import action. Cancelled URLs retain a cancelled status and the account username that requested cancellation.
- Delete a completed or cancelled import and its URL records; imported rows are removed from the Campaigns browser cache and synchronized to open Campaigns tabs in that browser.
- Inspect the captured redirect chain for each campaign or scheduled result and include it in CSV/XLSX exports.
- Review request-level resolution attempts, failure reasons, regional outcomes, and timing statistics.
- Manage users and role assignments through the admin interface.
- Responsive dashboard UI with shared navigation and role-aware menu items.
- Shared confirmation dialog for delete, pause, and cancel actions, plus a consistent page loader on application pages.
- Optional browser connection reuse, configurable concurrency and navigation timeout, and structured resolution logs.

## Requirements

- Node.js 18 or later and npm.
- MySQL 8 or a compatible MySQL server. Create the database before starting the app; the app creates and updates its tables on startup.
- A Bright Data account with a Scraping Browser zone and proxy credentials. Add a country proxy entry for each country the app should use.

## Run locally

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create a `.env` file in the project root. Add the required settings shown below and replace the sample values with your own credentials.

   ```env
   PORT=8080
   NODE_ENV=development
   SECRET_SESSION_KEY=replace-with-a-long-random-secret
   ALLOWED_ORIGINS=http://localhost:8080

   MYSQL_HOST=127.0.0.1
   MYSQL_PORT=3306
   MYSQL_USER=url_scheduler
   MYSQL_PASSWORD=replace-with-your-database-password
   MYSQL_DB=url_scheduler

   BRIGHTDATA_API_KEY=replace-with-your-api-key
   BRIGHTDATA_ZONE=replace-with-your-zone-name
   BRIGHTDATA_PASSWORD=replace-with-your-zone-password
   BRIGHTDATA_US_PROXY=brd-customer-CUSTOMER_ID-zone-ZONE_NAME-country-us
   # Add the countries you need, for example:
   # BRIGHTDATA_CA_PROXY=brd-customer-CUSTOMER_ID-zone-ZONE_NAME-country-ca
   # BRIGHTDATA_GB_PROXY=brd-customer-CUSTOMER_ID-zone-ZONE_NAME-country-gb

   # Optional: create the first Admin account when the database has no users.
   ADMIN_NAME=Admin
   ADMIN_USERNAME=admin
   ADMIN_EMAIL=admin@example.com
   ADMIN_PASSWORD_HASH=replace-with-a-bcrypt-hash
   ```

   Generate a bcrypt hash for the initial admin password with:

   ```bash
   node -e "console.log(require('bcrypt').hashSync('replace-this-password', 10))"
   ```

   `ALLOWED_ORIGINS` must contain the exact browser origin, including scheme and port. For a local server on port 8080, use `http://localhost:8080`. If you access it through `http://127.0.0.1:8080`, add that origin too, comma separated. Keep `.env` private and do not commit credentials.

3. Start the app:

   ```bash
   npm run dev
   ```

   Or run the production server with `npm start`. Both commands start the web server and its scheduled-job worker. Open [http://localhost:8080](http://localhost:8080).

The server requires a reachable MySQL database, a `SECRET_SESSION_KEY`, and `ALLOWED_ORIGINS`. If there are no users yet, it creates the initial Admin only when `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH` are set. Otherwise, register an account at `/signup` and approve it through an Admin account.

## Deploying to a Node.js host

This app can run on a Node.js host that supports a persistent, long-running web process. Choose a host that does not suspend the process while jobs are due and that permits outbound HTTPS/WebSocket connections to Bright Data and a network connection to MySQL. A serverless function or sleeping web service is unsuitable: the scheduled-job and campaign-import workers run in the Node server process.

### 1. Provision the services

- Create a MySQL 8 (or compatible) database reachable from the Node host. The application creates and upgrades its tables during startup, so its database user needs permission to create tables and indexes and alter the schema, as well as normal read/write/delete permissions.
- Configure a Bright Data Scraping Browser zone and enable the country zones the app will use. Allow the Node host to connect to Bright Data over HTTPS/WebSocket.
- Deploy the repository to a persistent Node.js service with Node.js 18 or later. Keep one application instance for this version. The job and import workers are embedded in the server, and startup recovery currently resets interrupted processing batches; multiple replicas can interfere with that recovery behavior.
- Attach a domain and HTTPS using the host's reverse proxy or load balancer. The app trusts one proxy hop and uses secure session cookies in production.

### 2. Configure production environment variables

Set these in the host's secret/environment-variable settings. Do not commit `.env` or paste real credentials into deployment logs.

```env
NODE_ENV=production
PORT=8080
SECRET_SESSION_KEY=<long-random-secret>
ALLOWED_ORIGINS=https://your-app.example.com

MYSQL_HOST=<reachable-mysql-host>
MYSQL_PORT=3306
MYSQL_USER=<database-user>
MYSQL_PASSWORD=<database-password>
MYSQL_DB=<database-name>

BRIGHTDATA_API_KEY=<bright-data-api-key>
BRIGHTDATA_ZONE=<scraping-browser-zone>
BRIGHTDATA_PASSWORD=<scraping-browser-password>
BRIGHTDATA_US_PROXY=<US-proxy-zone-identifier>
# Add one variable for each configured country, e.g. BRIGHTDATA_GB_PROXY.
```

`ALLOWED_ORIGINS` must exactly match the public origin, including `https://` and any non-default port. Add additional trusted browser origins as a comma-separated list only when needed. `PORT` is usually supplied by the host; the example shows the local default. Set `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH` to bootstrap the first Admin only when the database has no users. See [Run locally](#run-locally) for creating the password hash. Set the remaining options from the [Configuration reference](#configuration-reference) as needed.

### 3. Build and start the service

Use the host's install/build command:

```bash
npm install
npm start
```

The start command is `node server.js`. Startup connects to MySQL, applies schema upgrades, and starts the HTTP app, scheduled-job worker, and durable campaign-import worker. Configure the host to restart the service on failure and retain its logs. Do not start a second copy of the application merely to run the scheduled jobs; they are already part of the server process.

### 4. Verify the live app

After deployment, sign in as Admin and verify the following using the real production domain:

1. Check `/ping`, then sign in and open Campaigns.
2. Resolve a test URL through a configured country proxy and review the final URL and country match result.
3. Import a small CSV, navigate away and back, then confirm the import continues and its progress appears under Campaigns → Import History.
4. Create a scheduled job a few minutes in the future. Confirm that it runs, that Job Results show redirect chains and proxy-country verification, and that the reports load.
5. If using accounts beyond Admin, verify their role-specific pages and actions.

The app does not need a local Chrome installation for URL resolution; it connects to the configured Bright Data browser service. Keep outbound access and the Bright Data credentials available to the running Node process.

Scheduled jobs, job results, import history, and resolution records are stored in MySQL. The Campaigns page also keeps its current campaign list in the browser's local storage; campaign rows are therefore specific to that browser profile. Imports are queued and persisted server-side, but a fully shared Campaigns list across different browsers/devices requires moving those campaign records to a database-backed API.

### Optional monthly cleanup service

Run `node db-monthly-wipe.js` as a separate, single-instance long-running process only if monthly cleanup is desired. Set `DB_WIPE_ENABLED=true` for that process; it is disabled by default. Start with `WIPE_DRY_RUN=true` and review its logs before enabling actual cleanup. The script is independent of `npm start` and must have the same MySQL environment variables as the web service.

## Country proxy setup

The country dropdown is populated from proxy environment variables that are configured. Each entry uses the two-letter ISO country code in the variable name and proxy zone string, for example `BRIGHTDATA_US_PROXY` and `BRIGHTDATA_CA_PROXY`. The app uses `BRIGHTDATA_PASSWORD` to connect to the configured Bright Data Scraping Browser proxy. The requested country and detected exit country are reported when country verification is available; a verification lookup may be unavailable even when navigation resolves successfully.

Use only countries enabled in the Bright Data zone. `BRIGHTDATA_API_KEY` and `BRIGHTDATA_ZONE` are used for Bright Data usage analytics.

## User roles

| Role | Access |
| --- | --- |
| **Admin** | All application pages and reports, campaign and scheduler tools, user management, and signup approvals. Admin activity reports can include all users. |
| **Coordinator** | Scheduled jobs, job results, Activity logs for their own account, and My Account. |
| **Analytics** | Usage Analytics, Resolution Stats, Timing Stats, and My Account. |
| **Subscriber** | Campaigns, Activity logs for their own account, and My Account. |

The User Management page also includes this access guide for admins assigning roles.

## Main pages

- **Campaigns:** `/` — manage campaign URLs and run URL resolutions.
- **Import History:** `/campaign-imports` — monitor imports, inspect individual URLs and redirect chains, export results, pause/resume/cancel active imports, and delete completed or cancelled history.
- **Scheduled jobs:** `/scheduler/schedule.html` — upload and manage scheduled jobs.
- **Job results:** `/scheduler/scheduled-results.html` — review resolved and failed rows, redirect chains, and requested-versus-actual proxy country checks with IP and verification details.
- **Activity logs:** `/dashboard.html` — view and filter activity records.
- **Usage Analytics:** `/analytics/stats.html` — review Bright Data usage by date and export usage data.
- **Resolution Stats:** `/resolution-stats/resolutions.html` — inspect successful and failed attempts by region and examine failed URL details.
- **Timing Stats:** `/time-stats/time-stats.html` — review resolution durations by date.
- **User Management:** `/user-management.html` — Admin-only user and role management.
- **Signup approvals:** `/signup-requests.html` — Admin-only registration approvals.

## Scheduled jobs and data retention

The server worker checks for due jobs every 10 seconds. A job can be paused, resumed, cancelled, or rescheduled from the scheduled jobs interface. When a control request arrives during processing, the current URL attempt is allowed to finish before the worker reaches a control checkpoint. Resuming continues from saved progress.

Campaign file imports are accepted into a database-backed background queue. The campaign page shows processed, resolved, failed, and remaining counts and restores the latest batch when you return. Navigation does not stop an accepted import. Import History refreshes its table every 10 seconds by default; each user can select Off, 10, 15, or 30 seconds, or one minute, and that preference is saved in the browser. The page also provides a manual refresh button.

Imports can be paused, resumed, or cancelled. A URL already being resolved may finish its network request when pause or cancellation is requested. On cancellation, all unfinished URL rows are marked cancelled, and late results cannot overwrite that status. The cancellation record includes the cancelling account's username. Deleting an import removes its stored URL details and associated campaign rows. Campaign rows are browser-local, so cache removal synchronizes across open Campaigns tabs in the same browser profile.

The resolver records the HTTP(S) navigation URLs in order, and both the campaign table and scheduled results table show the chain in a collapsible cell. Campaign CSV and scheduled result CSV/XLSX exports include the chain. Scheduled CSV/XLSX results and per-job CSV exports preserve the input URL sequence; the results table also shows each result's Job ID and source URL position. The Scheduled Jobs page provides a per-job export action after results are available. Final URL cells are kept compact with the full destination available on hover/open. A URL counts as resolved only when it ends at a valid HTTP(S) destination that differs from the submitted URL. Country verification unavailability is recorded separately and does not discard a valid changed destination; a confirmed country mismatch remains a failed resolution while retaining the last valid changed redirect URL when available. Application delete, pause, and cancel actions use a shared confirmation dialog; authenticated application pages use the shared page loader.

The optional monthly cleanup is a separate process. To run it, set `DB_WIPE_ENABLED=true` and start it in its own terminal:

```bash
node db-monthly-wipe.js
```

It checks daily at 23:59 in `Asia/Kolkata` by default and performs cleanup only on the final day of the month. A full monthly wipe clears rows from every base table in the configured database except `users`. The scheduled-job cutoff is midnight at the start of the next calendar month in `WIPE_TIMEZONE`, converted to UTC. Jobs at or after that cutoff are retained, including jobs scheduled for the first day of the next month. Pending, processing, and paused jobs are retained regardless of date; their associated scheduled-result rows are retained too. Older non-active jobs and their results are removed. The wipe uses a transaction and clears session rows, so users will need to sign in again after cleanup.

Use `WIPE_DRY_RUN=true` first and review per-table counts, scheduled-job counts, and the exact UTC cutoff in the logs. `FORCE_WIPE=true` bypasses the last-day check, but it does not remove the scheduled-job cutoff safeguards. `WIPE_ONLY_TABLE` limits cleanup to a known table; selecting `scheduled_jobs` deletes old non-active jobs, while selecting `scheduled_results` deletes results for old non-active jobs and retains their parent jobs. Cleanup options include `WIPE_TIMEZONE`, `WIPE_HOUR`, `WIPE_MINUTE`, `WIPE_DRY_RUN`, `FORCE_WIPE`, and `WIPE_ONLY_TABLE`. Review `db-monthly-wipe.js` before enabling cleanup in production.

Resolution attempt reports include the most recent 31 days during normal operation. When the full monthly cleanup is enabled, it clears the attempts table along with other non-user tables. Resolution summary statistics reset daily at midnight according to the server's local timezone.

## Configuration reference

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` | No | Web server port; defaults to `8080`. |
| `NODE_ENV` | No | Set to `production` for production cookie behavior. |
| `SECRET_SESSION_KEY` | Yes | Secret used to sign session cookies. |
| `ALLOWED_ORIGINS` | Yes | Comma-separated exact browser origins allowed by CORS. |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DB` | Yes | MySQL connection settings (`MYSQL_PORT` defaults to `3306`). |
| `BRIGHTDATA_PASSWORD` | Yes for resolution | Password for Bright Data proxy/Scraping Browser access. |
| `BRIGHTDATA_<COUNTRY>_PROXY` | Per country | Bright Data proxy zone identifier, e.g. `BRIGHTDATA_US_PROXY`. |
| `BRIGHTDATA_API_KEY`, `BRIGHTDATA_ZONE` | For usage analytics | Bright Data API key and zone name. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH` | Optional | Bootstrap the first Admin account when the user table is empty. `ADMIN_NAME` and `ADMIN_EMAIL` are optional profile fields. |
| `BROWSER_REUSE_ENABLED` | No | Defaults to `false`; `true` reuses browser connections isolated by country. |
| `NAVIGATION_TIMEOUT` | No | First navigation timeout in milliseconds (default `45000`, capped at 180,000). |
| `SLOW_URL_RETRY_ENABLED` | No | Retry timeout and selected transient connection failures once by default; set to `false` to disable. |
| `SLOW_URL_MAX_RETRIES` | No | Slow-URL retry count (default `1`, capped at one retry). |
| `SLOW_URL_RETRY_TIMEOUT` | No | Retry timeout in milliseconds (default `90000`, capped at 180,000). Retry uses a fresh browser connection through the requested country's proxy. |
| `RESOLUTION_CONCURRENCY` | No | Scheduled worker resolution concurrency (default `3`, bounded to 1–8). |
| `MAX_ACTIVE_RESOLUTIONS` | No | Maximum concurrent resolutions per server process (default `12`). |
| `MAX_ACTIVE_PER_REGION` | No | Maximum concurrent resolutions per country (default `3`). |
| `ENABLE_RATE_LIMIT`, `RATE_LIMIT` | No | Enable resolver endpoint rate limiting (enabled by default); request limit defaults to 100 per five minutes. |

## API overview

All endpoints below are served by the Node.js application. Endpoints that operate on user data require a valid session; Admin-only and Admin/Coordinator endpoint restrictions are noted. For exact response shapes, refer to the route implementation in `server.js`.

### URL resolution

```http
GET /resolve?url=<URL>&region=<COUNTRY_CODE>&uaType=<desktop|mobile|random>
GET /resolve-multiple?url=<URL>&regions=<COUNTRY_CODES>&uaType=<desktop|mobile|random>
```

`region` defaults to `US`; `uaType` defaults to `random`. The response includes the final URL, requested and detected country details when available, country match, request ID, duration, and any error information.

Navigation attempts emit structured JSON logs with request ID, URL host, requested country, attempt number, timeout, duration, navigation stage, HTTP status when available, failure code, outcome, and final browser URL. When verification fails, the resolver selects the last valid HTTP(S) redirect-chain URL as the fallback; internal browser URLs such as `about:blank` and `chrome-error://` are never returned as destinations. If the chain contains no valid HTTP(S) URL, the destination is reported as not resolved.

Slow navigation retries are enabled by default for timeouts and selected transient connection failures. Each URL gets its configured normal timeout first (45 seconds by default) and at most one retry in a fresh browser session for the same requested country (90 seconds by default). Configure with `NAVIGATION_TIMEOUT`, `SLOW_URL_RETRY_ENABLED`, `SLOW_URL_MAX_RETRIES` (maximum 1), and `SLOW_URL_RETRY_TIMEOUT`; timeout values are bounded to 180 seconds. Each attempt and each country-verification lookup is logged separately with the request ID and timing details.

### Campaign imports (authenticated)

```http
POST   /api/campaign-imports
GET    /api/campaign-imports?limit=<SIZE>&offset=<OFFSET>
GET    /api/campaign-imports/:id
PATCH  /api/campaign-imports/:id  { "action": "pause|resume|cancel" }
DELETE /api/campaign-imports/:id
```

Deleting is available for completed or cancelled imports. The Campaigns progress panel can cancel the active import; Import History provides per-import controls and URL-level result details.

### Schedules and results (Admin or Coordinator)

```http
POST   /api/schedule
GET    /api/schedules
PATCH  /api/schedules/:id
POST   /api/schedules/:id/control
DELETE /api/schedules/:id
GET    /api/scheduled-results
GET    /api/schedules/:id/export.csv
PUT    /api/scheduled-results/:id
DELETE /api/scheduled-results/:id
DELETE /api/scheduled-results/all
```

Upload a CSV or XLSX file as `scheduleFile` with a `scheduledAt` timestamp. CSV/XLSX input should include a URL column; optional columns can specify notes/tags, country/region, and user-agent type. Control actions support pausing, resuming, and cancelling jobs.

### Analytics and resolution records

```http
GET /zone-usage?from=<YYYY-MM-DD>&to=<YYYY-MM-DD>
GET /time-stats?start=<YYYY-MM-DD>&end=<YYYY-MM-DD>
GET /api/resolution-stats?from=<YYYY-MM-DD>&to=<YYYY-MM-DD>&region=<COUNTRY_CODE>
GET /api/resolution-attempts?from=<YYYY-MM-DD>&to=<YYYY-MM-DD>&region=<COUNTRY_CODE>
GET /api/regions
```

The stats pages present these data with date and region filters. Failed attempts include a failure reason and request details where available.

### Authentication and account

```http
POST /login
POST /api/auth/register
GET  /api/auth/me
PUT  /api/auth/me
GET  /logout
```

New registrations require Admin approval. An Admin may also create users directly through User Management.

### Users (authenticated; mutations are Admin-only)

```http
GET    /api/users?q=<SEARCH>&page=<PAGE>&pageSize=<SIZE>
POST   /api/users
PUT    /api/users/:id
DELETE /api/users/:id
POST   /api/users/:id/approve
POST   /api/users/:id/reject
```

`GET /api/users` returns all safe user-profile fields to Admins, with pagination. For non-Admin authenticated roles it is scoped to the signed-in user only. Password hashes are never included in these responses.

### Activity logs

```http
GET  /api/activities?page=<PAGE>&pageSize=<SIZE>&action=<ACTION>&username=<USERNAME>&from=<DATE>&to=<DATE>
POST /api/activities
```

Non-Admin users see their own activity records; Admins can review activity across users.

### Health and utilities

```http
GET /ping
GET /system-info
GET /puppeteer-status
GET /ip
```

## Development scripts

```bash
npm run dev  # Start server with nodemon
npm start     # Start production server
```

## Tech stack

- Node.js, Express, and MySQL
- Puppeteer Core and Bright Data Scraping Browser
- HTML, CSS, and JavaScript frontend
- CSV/XLSX import and export support

## License

See the repository's `LICENSE` file if present.
