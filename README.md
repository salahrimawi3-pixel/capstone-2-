# SmartRoute Capstone 2

React and Leaflet frontend, Node.js and Express API, Oracle database, and optional Google Routes traffic estimates. The project uses the team's Capstone Oracle schema and test data.

## 1. Set up Oracle

Use Oracle XE or Oracle Database Free and connect with SQL Developer. Create or use a dedicated Capstone schema in your pluggable database. The common service names are `XEPDB1` for XE and `FREEPDB1` for Oracle Free. Use the actual service name from your installation.

- **Existing Capstone schema:** Run only `database/03_api_fields.sql` once as the Capstone user. It adds the trip timing offset, route plan key and routing source fields.
- **New Capstone schema:** Run `database/01_tables.sql`, `database/02_data.sql`, and `database/03_api_fields.sql` in that order. Use **Run Script (F5)**. The first script drops and recreates the Capstone tables, so reserve it for a new or disposable schema.

If you need to create the Capstone user, run the following as an administrator connected to the PDB. Choose your own password and use it in the Node configuration.

```sql
CREATE USER TrafficPlaner IDENTIFIED BY "ReplaceWithYourLocalPassword";
GRANT CREATE SESSION, CREATE TABLE TO TrafficPlaner;
ALTER USER TrafficPlaner QUOTA 100M ON USERS;
```

## 2. Start Node

Install Node.js 22.12+ or a newer supported LTS version. Open the extracted project in VS Code, then open PowerShell:

```powershell
cd backend
Copy-Item .env.example .env
npm ci
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Edit `backend/.env`. Set `DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING`, and paste the generated value into `SESSION_SECRET`. Leave `GOOGLE_ROUTES_API_KEY` blank to run with estimated routes.

```powershell
npm start
```

Open http://127.0.0.1:3000/api/health. A successful response confirms that Node can query Oracle.

## 3. Start React

Open a second terminal from the extracted project folder:

```powershell
cd frontend
Copy-Item .env.example .env.local
npm ci
npm run dev
```

Open the URL printed by Vite (typically http://localhost:5173). The frontend forwards `/api` requests to the local Node server. For a single-port setup, run `npm run build` in the frontend with `VITE_API_BASE_URL=/api` configured, then open http://127.0.0.1:3000 while Node is running.

## 4. Test a trip

The sample accounts use the shared demo password `Passw0rd!`. Use them only with the local seeded database.

| Role | Sample account |
| --- | --- |
| Administrator | `admin@test.com` |
| Driver for bus 1 | `driver1@test.com` |
| Driver for bus 2 | `driver2@test.com` |
| Parent for Ali and Hadi | `parent1@test.com` |
| Parent for Rami | `parent3@test.com` |

The seed includes an active ride for driver 1 and a planned ride for driver 2. For a fresh same-day end-to-end walkthrough immediately after seeding:

1. Sign in as admin, open **Trips & routes**, choose bus **2**, and use today's date. Keep at least Rami selected.
2. Generate the route, compare manual and optimized orders, then choose **Save & assign trip**. Saving a new plan for the same planned morning trip adds a route version. A trip that has started or closed cannot be replaced.
3. Sign in as **driver2**, choose **Start Trip**, mark Rami picked up, then finish the trip.
4. Sign in as **parent3**, select **Rami**, and view his trip status. You can also use separate browser profiles for simultaneous role sessions.

In the current schema the school serves as the bus start and finish. The driver dashboard prioritizes an active morning trip, then the next planned morning trip. Starting a trip requires today's date in Amman.

## Traffic and maps

With a server-side key for Google Routes API, Node uses the traffic-aware travel-time matrix. It constructs a nearest-neighbor route, improves it with 2-opt, and requests a road polyline for the optimized order. It calculates traffic at request time. A blank key uses distance and duration estimates from Haversine without contacting Google.

The map uses Leaflet for pickup markers and waypoint lines. To display Google's road polyline on a Google map, configure a separate website-restricted Maps JavaScript API key in `frontend/.env.local`. The **Open in Google Maps** directions link works without a frontend key. Automated GPS tracking and in-trip traffic re-routing are future work. The implemented route versions record updates to a planned trip.

## Verification

From the project root, after installing both sets of dependencies:

```powershell
node tests/integration.mjs
```

The integration test exercises the real frontend HTTP client and Node application with an in-memory SQL test adapter. It checks seeded sign-in, CRUD, trip assignment and versions, idempotent saves, role restrictions, pickups, and completion. It also tests Google matrix batching using mocked Google responses. Your live Oracle and Google connections are verified separately on your machine.

The API uses an in-memory session store and a 20-minute route preview cache for local development. Saved trips and pickups live in Oracle and persist across Node restarts. Sessions and unsaved previews expire when the server restarts.

### Routing usage protection and faster driver navigation

Apply `database/12_routing_usage_postgres.sql` to Supabase **before** deploying
the updated backend. The migration adds a private counter table, links the
current planned/active run to its usage scope and allows a fixed-order
algorithm label. It does not remove trips or student data.

Optional Render environment variables (server side only):
- `GOOGLE_MATRIX_EXTRA_ELEMENTS=100` — maximum additional matrix elements
  after the initial optimization of a new run/plan. Set to 0 to disable all
  additional matrix calls for that scope. A legacy active trip can use only
  this extra allowance because its past consumption is unknown.
- `GOOGLE_MATRIX_DAILY_LIMIT=1000` — hard shared daily matrix-element
  reservation limit across this backend, including previews, repeated starts
  and requests that fail after reservation. Day boundaries use Asia/Amman.
  A new initial optimization requiring more than the remaining daily budget
  is refused, not silently presented as optimized.

These limits count reservations, including unsuccessful/partial API batches,
not invoices. They survive restarts and rollbacks. Only an authorized server
administrator can change environment settings. The daily limit does not cap
Google activity outside this backend, nor map loads or single-route requests.
Google Cloud Billing is the source for actual prices/credits; API usage
estimates in Performance analytics assume global first-tier list prices
($0.010 per matrix element or traffic-aware request, $0.015 for traffic
colors); estimates exclude free allowances, credits and discounts.
Discarded plans/failed starts count in the daily total but are not attached
to a saved run. Trips from before this migration lack complete historical usage.

Normal pickup/drop-off and manual road refresh now preserve the last
optimized stop order and use one Compute Routes request (no matrix).
A significant traffic delay can trigger a full reoptimization if the
remaining allowance permits it; otherwise the road is refreshed in the same
order without the matrix. Driver wrong-turn navigation uses the existing
single-leg endpoint, with a 20-second cooldown and 20-attempt limit, plus
adaptive GPS accuracy, sustained movement and separation checks. Browser
reload/missing-leg recovery uses the same bounded endpoint (at most two
automatic recovery attempts for each route version/target). Foreground
GPS and Internet connectivity are still required; road testing is needed
to validate actual detection latency and API consumption.

For a 10-point morning plan (8 students + driver + school), the initial
matrix uses 100 elements; a routine trip uses no further matrix elements.
Previously it used 384 elements when every pickup reoptimized. Under
default limits a run with 100 initial elements can reserve up to 200
elements including congestion-triggered updates, subject to the daily cap.

### Admin audit logs

Apply `database/13_admin_audit_logs_postgres.sql` in Supabase before deploying
this version. The migration preserves existing rows and adds structured events.
The admin sidebar exposes a read-only activity history with Jordan dates, filters,
pagination, before/after operational changes, and a CSV export (up to 5,000 events).
Both list and export require an authenticated admin. The CSV export itself is logged.

New activity covers authentication, account/school/bus/student changes, route
planning, driver trip actions, meaningful reroutes, parent requests and absences.
Historical legacy events are preserved but excluded from the structured view because
old free-text fields may contain private data. Passwords, tokens, exact pickup or
GPS coordinates, raw request bodies, parent messages and contact details are not
copied to the structured event summaries. Successful persistent business changes
and their events commit together; authentication and ephemeral navigation use
best-effort recording so a logging failure does not prevent sign-in or guidance.
Rotate or archive historical logs only through an authorized database process.

Run from the repository root:
```sh
node tests/audit-logs.mjs
node tests/auth-http.mjs
node tests/integration.mjs
node tests/routing-cost.mjs
```

### Five-minute traffic monitoring and single-school operation

- While the driver is actively navigating with the page open, traffic is checked
  five minutes after the last route calculation and then every five minutes.
  The server also rejects premature checks; live GPS updates alone do not
  call the traffic API. A stop confirmation normally refreshes the roads
  in the existing order, so it does not need an immediate extra traffic check.
  The existing matrix allowances, wrong-turn cooldown, and navigation limits
  remain unchanged. Significant congestion may still trigger a budgeted
  full reoptimization. This is not a cap on all Google Maps charges.
- Both pickup and drop-off require a fresh device fix accurate to within
  100 metres before starting. The initial afternoon plan starts at school.
  After starting, an actual drop-off confirmation remains recorded even if
  the next route cannot be calculated. Finish trip is enabled only after
  every included home drop-off is confirmed, even when GPS is unavailable.
- School administration has been removed from the admin UI and mutation API.
  Register new buses against the sole active school already in the database;
  existing buses retain their school assignment. No school or historical data
  is deleted. If multiple active schools exist, resolve that configuration
  with the database administrator before adding buses.
- No new SQL migration is required for this patch, assuming the previous
  routing-usage, audit-log, parent and daily-trip migrations were applied.

### Finish drop-off early and use HTU as the single school

The Finish trip control is available during an active afternoon trip. If any
home drop-offs are still unconfirmed, a confirmation is required. Finishing
does not mark those students as dropped off or absent: the parent view/history
reports an unconfirmed home drop-off, analytics counts the unconfirmed stops,
and the audit log records their count. No GPS or routing API request is needed
to finish. The driver can start another independent run afterwards.

Apply the code patch, deploy both services, and safely finish every active trip
first. Then run `database/14_single_htu_school_postgres.sql` in Supabase SQL
Editor. The migration refuses to run if there is an active trip. It establishes
Al Hussein Technical University (HTU), at 31.972715218162026, 35.83158015093382
(the database may round to six decimal places), as the only active school;
assigns every bus and student to HTU; and cancels unstarted plans that were
calculated for a different school. Completed trip and original school records
are retained. Old planned trips can be recreated against HTU on demand.
Do not rerun the seed script against production. New buses automatically
inherit HTU. The five-minute traffic interval and routing budget are unchanged.
