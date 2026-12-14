# The private test copy of the app (WP-PM-0)

A private copy of CRX Manager on this computer, so an agent can sign in, save and reload on invented
data. It has its own database, login, data and file services in Docker. Nothing here can reach
production, and nothing outside this computer can reach it. The rules are in the mission's WP-PM-0 row
(`docs/plans/2026-10-28-product-master-loop-MISSION.md`, section 5).

## Commands

### Feature-screen walkthroughs

Run `node scripts/local-app/walkthrough.mjs start` from a feature checkout that includes the runner. On first use
it creates that worktree's isolated Docker database, login and storage. Open the printed URL in your browser.
Later starts reuse that checkout's saved database.

Each worktree gets a stable Docker project and three loopback ports derived from its path (10,000 lane slots),
so different feature branches can walk through screens side by side. A lane port on the Fetch "bad ports" list
(such as 10080), which Node's fetch and browsers refuse, moves up 10,000 into an unused band (10080 becomes 20080). The launcher checks for port conflicts
before changing anything and accepts only API/database listeners bound by that checkout's gateway. If its
saved credentials are missing but Docker data remains, it preserves that data and recommends a fresh lane
in a uniquely named checkout. If the new path still collides, choose another name. Do not run
`docker compose down -v` to recover another checkout.

Keep one owner per walkthrough checkout until the owner runs `stop`. A successful `start` reserves the lane
for the manual browser check. Refusals show when the reservation started and the process ID of the completed
`start` command. Stop the lane before running `test`, `seed` or `rebuild` in that checkout. `rebuild` also refuses while
the walkthrough frontend is running. `status` can clear a stale reservation with a notice once the frontend
and all containers for the lane have stopped.

With the frontend stopped, `rebuild` checks the Supabase CLI pair before resetting the verified test database
and regenerates the gateway settings from the current checkout. Stop the lane before retiring its checkout.
If a checkout was moved, use a fresh, uniquely named worktree. Its old settings still belong to the lane at
the original path, where Docker keeps the saved data.

After migrations it also loads `walkthrough-payment-fixtures.sql`: an invented farm, "Test Payment Farm (invented)",
with two open invoices ($300 and $200), so Record Payments has something to pay. Rows that already exist, even if paid
since, are kept on a later `seed`.

Run the focused localhost-only feature proof with, for example,
`node scripts/local-app/walkthrough.mjs test product-unit.spec.ts`. The command accepts one existing
`*.spec.ts` file from `scripts/local-app/e2e/` and checks the checkout's recorded migrations match its test DB.
After a stop, it restarts the saved database, services and frontend. It refuses the sales-only scenario. The product unit proof signs in, creates a liquid product with a gallon
inventory unit, and verifies those choices after reloading it. Close the app with
`node scripts/local-app/walkthrough.mjs stop`. `status` shows the database build and any saved browser proof separately.
The applicator phone proof (`applicator-phone.spec.ts`) removes its invented rows when it ends. If a run is killed
partway, `node scripts/local-app/walkthrough.mjs test applicator-phone-restore.spec.ts` puts the local admin role back,
sets the batch switch back to its value before that run, and removes what that run left (a tank shared with another
local job is kept). If the killed command left its lock behind, clear it first as described under interrupted commands
below. The restore run replaces the saved proof record, so run the applicator phone proof again when one is needed.
The shared `app.mjs` copy, sales gauntlet and document-proof stack retain their existing names, ports, volumes and state.
Each walkthrough's generated login and local keys stay under its ignored
`scripts/local-app/.state/screen-walk/` folder. Browser evidence goes outside the checkout, to a per-checkout
folder under the system temp directory (`crx-local-app-results/`), so the pre-push private-artifact check never
sees it. Each test attempt that starts clears the old proof
(`last-test.json`) before it takes a snapshot. A passing run writes a new record with the spec, tested commit,
whether there were uncommitted changes, a fingerprint of the staged, unstaged and untracked changes, the database
build, result and the path to the run's evidence folder. If the commit or fingerprint changes
during the run, the command exits with an error and leaves no proof record. The Playwright output is still
available for diagnosis.
Keep the checkout unchanged for the entire run. The runner watches for file changes and compares snapshots before and after the test.
At least one browser test must actually pass for the run to count. Use a passed record from a clean checkout
at the candidate commit for PR proof. Keep credentials out of the handoff.

The map-swap proof can opt into one fixed, non-secret Mapbox fixture string without editing any `.env` file: set `CRX_MAP_SWAP_FAKE_MAPBOX_TOKEN=pk.test-not-a-real-token` for the walkthrough `start`, `test`, and `stop` commands. The runner accepts this exact value only in the screen-walk lane, and the browser proof must route `api.mapbox.com` to its local PNG fixture. Unset it afterward. Normal local runs still set the token empty.

#### Docker regression proof for walkthrough reservations and edited checkouts

Use Windows PowerShell 5.1 or PowerShell 7 from the root of an idle, task-owned checkout. The script needs
Docker running on the Windows host, the checkout's dependencies, Playwright Chromium and the matching
Supabase CLI pair described below. Allow about 15 minutes for a first rebuild when needed. Run the script with

```powershell
& .\scripts\local-app\prove-walkthrough-binding.ps1
```

The script refuses a reserved lane or a running app. It uses an invented file and a temporary browser spec
to check that `test` exits with code 3 and names `stop` after a manual `start`. After `stop`, the spec opens
the login page and edits the already-untracked file. Playwright passes, and the runner exits with code 3
and leaves no `last-test.json`. The offline unit test covers fingerprint changes. Once the proof attempts a
start, its cleanup tries to stop the lane whether the checks pass or fail. The script prints `PASS` after the
checks and cleanup succeed.

### Customer-document byte proof (separate test copy, KI-113)

`node scripts/local-app/doc-bytes.mjs rebuild` (about 15 minutes), then
`node scripts/smoke/run-customer-document-bytes-proof.mjs` (add `--negative-control` to show a re-added browser
read policy is caught). Separate Docker project `crx-doc-bytes-proof`, loopback ports app 5219, API 54831,
database gateway 54832; settings under `scripts/local-app/.state/doc-bytes/`. It applies the migrations with psql
(one transaction per file, same ledger rows) instead of the Supabase CLI, and serves today's
`customer-document-files` with host Deno, not the Edge Runtime container. Tear down with
`docker compose -p crx-doc-bytes-proof -f scripts/local-app/compose.yaml --env-file scripts/local-app/.state/doc-bytes/local.env down -v`.

### Chemical sales gauntlet (separate test copy)

Use `node scripts/local-app/sales.mjs rebuild`, then `node scripts/local-app/sales.mjs test` for the
chemical-sales browser journey. This is a separate Docker project (`crx-sales-gauntlet`) with its own
volumes and fixed loopback ports: app 5209, API 54821, database gateway 54822. The launcher does not
touch the shared `crx-local-app` stack. An older checkout without this launcher refuses rather than
interpreting a new option as a rebuild of the default copy. Unknown command options also refuse.

Its ignored settings, generated one-origin gateway config and build manifest live
under `scripts/local-app/.state/sales-gauntlet/`; its browser artifacts go to the temp results folder. The settings contain three invented logins: admin,
sales rep and another sales rep. Default test-copy settings and its one-user check are unchanged.
Never put these generated files or credentials in a PR. The browser profile runs only
`chemical-sales.spec.ts`; the default suite excludes it. Marking a quote sent records its version;
this isolated copy sends no actual email. Stop the task-owned copy afterwards with
`node scripts/local-app/sales.mjs stop`.

The Supabase 2.109.1 installation needs both release executables, `supabase` and `supabase-go`.
A shim reporting 2.109.1 beside an older Go executable is insufficient. Put the complete official
release folder first on this task's PATH, or set `SUPABASE_GO_BINARY` to its matching companion;
the runner rejects a mismatched override. A `SUPABASE_GO_BINARY` already set in your shell wins over
PATH, so point it at the matching companion too (Mason's shell sets it to an older one). On Mason's Windows host, the verified pair is in
`C:\Codex\sales-tools`; other hosts must use their own matching 2.109.1 pair. Before the invoice-brand migration, rebuild initializes
the empty registration catalog through the real generated-admin seed workflow. No numbered business
product is present at that point; business fixtures are seeded after all migrations finish.

Historical migration provers are separate from this latest-schema browser proof: passing a historical
candidate's before/after checks alone does not establish that today's sales workflow passes.

Walkthrough commands (`start`, `rebuild`, `stop`, `seed`, `status`, `test`) share one lock per checkout:
`scripts/local-app/.state/screen-walk/first-start.lock`. It is always that path, because the Docker project is fixed
per checkout; `CRX_LOCAL_APP_STATE_DIR` cannot move it, and `walkthrough.mjs` refuses that variable outright.
`status` is locked too, because it re-seals a running gateway. The other three profiles take no lock.

If a command is interrupted, the lock stays in place because Docker, Supabase, or Playwright subprocesses may still
be running. Confirm the original CLI job and its subprocesses for this checkout have finished before renaming only
`first-start.lock` to a dated `.stale` name. If you cannot establish that, use a fresh checkout and leave the old
lane intact. After clearing a stale lock, run `status` and try `start` when resuming the walkthrough. The launcher
requires `rebuild` only if the build record is missing or mismatched. If its frontend is still running, have the
owner run `stop` first. A successful `stop` clears the `manual-walkthrough` marker. If `stop` fails or is refused,
it clears the marker only after confirming the app port is free and the lane's containers have stopped. If an
unrelated process is listening on the app port, the reservation stays until that process exits. Then run
`status` to clear it once the containers have also stopped. If ownership is
uncertain, leave the old lane intact and use a fresh checkout. A malformed lock is left intact for inspection. A brand-new checkout is
safe only in a new, uniquely named folder: its lane (and Docker project) is derived from the folder path, so it has
its own lock and resources. If the same folder was deleted and recreated while its Docker resources remain, use a new
folder instead; the old lane is preserved for deliberate manual recovery.

Run these from the root of a checkout. They need Docker running, `npm ci` done and Supabase CLI 2.109.1,
the version these steps are proven on.

| Command | What it does |
|---|---|
| `node scripts/local-app/app.mjs rebuild` | Erases the test copy and builds it again from this checkout (about a minute). |
| `node scripts/local-app/app.mjs start` | Starts it at `http://127.0.0.1:5199`. |
| `node scripts/local-app/app.mjs test` | Runs the browser proof: sign in, save a test product, reload, localhost only. |
| `node scripts/local-app/app.mjs status` | Says what is running and which commit and migrations it was built from. |
| `node scripts/local-app/app.mjs seed` | Puts the invented data back without erasing anything. |
| `node scripts/local-app/app.mjs stop` | Stops it and keeps its data. |
| `node scripts/local-app/app.mjs frontend --port 5201` | Runs this checkout's screens on a second port beside the shared copy. Ctrl+C stops it. |
| `node --test scripts/local-app/target.test.mjs` | Runs the refusal tests. Port 5199 must be free. |

Sign in with `LOCAL_TEST_EMAIL` and `LOCAL_TEST_PASSWORD` from `scripts/local-app/.state/local.env`.
That is the admin. The same file holds one login for every other role: `LOCAL_REP_*` (sales rep),
`LOCAL_APPLICATOR_*`, `LOCAL_DRIVER_*` and `LOCAL_OFFICE_*` (`_EMAIL` and `_PASSWORD`). An older file gets them
added by the next command, and `seed` or `rebuild` creates the users. The sales and doc-bytes lanes keep their own users.
That folder is generated, git-ignored and holds local keys only. Never copy it into a PR or a report.

There is one test copy per computer, and the last `rebuild` owns it. `start`, `seed` and `test` refuse a
checkout whose migrations differ from the test database. Before a package's decisive proof,
rebuild from that package's branch and copy the commit and migration count from `status` into the PROOF
line. `.state/build.json` holds the full migration list.

### A second copy of the screens on another port

When another session is using `127.0.0.1:5199`, check your branch's screens with
`node scripts/local-app/app.mjs frontend --port 5201`. Any port from 1024 to 65535 works except 5199, 54721
and 54722, the sales copy's reserved 5209, 54821 and 54822, or the document-proof copy's 5219, 54831 and 54832. It uses the same test database and test user, and listens on `127.0.0.1` only. It runs every check
the other commands run, the 5199 check included. The browser calls `/_sb` on that same port and the frontend
passes the call on to the gateway, so the gateway still lets in only pages from 5199. Live updates do not
pass through, which changes nothing because the test copy has none.

It needs the settings file of the checkout that owns the test database. If your checkout has no
`scripts/local-app/.state/local.env`, copy that one file from the owning checkout's `scripts/local-app/.state/`.
The owner is the checkout whose `rebuild` ran last, usually the newest `local.env`. **Do not run `rebuild` to
get one:** that erases the shared test database under everyone else. The copy stays git-ignored, so keep it
out of PRs and reports like the original. The second copy shows this checkout's screens against the owner's
database, so it proves nothing about migrations this checkout adds.

## What keeps it away from production

- **Every command checks first.** It refuses a shell holding a live address or credential, saved settings
  that point anywhere but the fixed `127.0.0.1` ports or keys this test copy did not sign, a Docker on
  another machine, a frontend on port 5199 that is not wired to this test copy, a stack of the same name
  from somewhere else, and a gateway published beyond loopback. `target.mjs` holds the checks.
- **The frontend serves this checkout and nothing else.** Inside it, keys, `.env` files, `.state`, backups,
  the memory folder and every `.claude` folder return 403. The `.claude` rule is tied to this checkout's own
  path, so a checkout that lives under `.claude/worktrees/` still works and its parent's `.claude` stays out
  of reach because it is outside the checkout.
- **Commands pass on no credentials.** Child programs get a short list of variables, not the whole shell. The only opt-in map test value is the fixed fake string documented above; the frontend server guard verifies that exact value.
- **The frontend never reads a checkout's `.env`.** It sets the Supabase address and key itself, defaults Mapbox and Sentry values to empty, and accepts the documented fake Mapbox fixture string only for the screen-walk proof.
- **The services have no way out.** They sit on a Docker network with no route off it. Only the gateway has
  a second network, which publishes only to `127.0.0.1`, and each start removes its default route.
  `rebuild` proves both are sealed before it restores anything.
- **The browser can reach only the walkthrough services and the USDA raster host.** Playwright sends all other
  non-local requests to a dead proxy, IP addresses included, and the map proof checks the requested hosts.
  Mapbox's fixed fake token is served by a local PNG route. This is separate from the staging config,
  which is unchanged.

We do not use `supabase start`, because it publishes its ports on every network address.

## How a rebuild follows the supported path

It runs the steps in `supabase/baselines/README.md`: the full `restore_order`,
`scripts/decompress-schema-baseline.mjs`, then the `scripts/list-post-baseline-migrations.mjs` list pushed
from a filtered workdir. It never pushes unfiltered. The push stops unless the CLI's dry run matches that
list exactly. Trying that path for real needed these additions, all in the throwaway workdir:

- **No `supabase init`.** CLI 2.109.1 writes a `[local_smtp]` block and then refuses to parse it, so the
  workdir gets a small `config.toml` instead. Its `[db]` port is what lets the CLI skip TLS.
- **Empty stand-ins for the ledger.** The CLI stops on any ledger row that has no file.
- **Each file gets one transaction,** as a live apply does. Some files assume it.
- **Files keep the name live's ledger uses,** because later migrations look for it. The CLI stores what
  follows the version, so a workdir file is named `<version>_<whole file name>`.
- **The walkthrough restores the schema and invented reference fixtures.** KI-85 still needs an active row
  named Main Warehouse. The walkthrough provides its own ID and code. The older local profiles decode the
  baseline with `--with-live-rows` for their migration prerequisites. Never use that flag for a real restore.
- **One-shot data fixes are recorded, never run.** They target live rows and this database has no other
  business rows. Each is recorded at its place in the order, because later migrations check for it and earlier ones
  check that nothing newer exists.
- **One function gets its live line endings** before `20260817120000`, the same fix the real-schema proofs
  use.
- **The login, data and storage services pause during the push,** because some migrations refuse to run
  beside another open transaction.

## What it does not cover

- **No Edge Functions and no live updates.** Email, label lookup, document reading and the like fail, and
  screens wait for no live updates. All of those attempts stay on localhost.
- **No maps and no web fonts.** The Mapbox token is empty and the Google Fonts links are removed, so the page
  uses fallback fonts. List anything visual as owed on the Vercel preview.
- **Other outside sites.** Weather, land-survey and street-map lookups are blocked in the Playwright run. In
  a normal browser they can still go out, carrying only invented locations. None of them is production.
- **Invented data only.** It does not stand in for how a change behaves on real rows.
