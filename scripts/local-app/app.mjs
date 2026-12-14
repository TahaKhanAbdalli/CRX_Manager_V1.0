#!/usr/bin/env node
// Runs the private test copy of the app. Usage and rules: scripts/local-app/README.md
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_PORT, API_URL, APP_PORT, APP_URL, DB_PORT, DB_URL_PREFIX, DB_URL_SUFFIX, ISSUER, PROJECT, Refused, TEST_EMAIL,
  IS_SALES_GAUNTLET, IS_DOC_BYTES, IS_SCREEN_WALK, PROFILE_NAME, STATE_FOLDER, REP_EMAIL, OTHER_REP_EMAIL, ROLE_LOGINS,
  assertAppPortIsLoopback, assertCleanEnvironment, assertExtraAppPort, assertFinishedBuild, assertFrontendIsOurs, assertLocalDockerEndpoint, assertLocalState, assertLoopbackBindings, assertWalkthroughLaneResourcesAreEmpty, assertOwnedApiDbListeners, assertWalkthroughGatewayIdentity, allTcpListeners, portIsOpen, sameComposePath, testResultsDir,
} from './target.mjs';
import { schemaFingerprint as computeSchemaFingerprint } from './schema-fingerprint.mjs';
import { acquireLaneLock, runWalkthroughCommand } from './lane-lock.mjs';
import { checkoutRevision, watchCheckout } from './checkout-revision.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
// The refusal tests point this at a throwaway copy. Whatever it holds still has to pass the
// checks, and it may only be in the temp folder, where the frontend cannot serve it.
const STATE_DIR = process.env.CRX_LOCAL_APP_STATE_DIR || path.join(HERE, STATE_FOLDER);
const STATE_FILE = path.join(STATE_DIR, 'local.env');
const BUILD_FILE = path.join(STATE_DIR, 'build.json');
const TEST_RECORD_FILE = path.join(STATE_DIR, 'last-test.json');
const MAP_SWAP_FAKE_MAPBOX_TOKEN = 'pk.test-not-a-real-token';
// One lock per checkout, in its canonical state folder, whatever CRX_LOCAL_APP_STATE_DIR says: the Docker project is fixed per checkout.
const FIRST_START_LOCK = path.join(HERE, STATE_FOLDER, 'first-start.lock');
const MANUAL_WALKTHROUGH = path.join(HERE, STATE_FOLDER, 'manual-walkthrough');
const RECOVERY_COMMAND = `node scripts/local-app/${IS_SCREEN_WALK ? 'walkthrough' : IS_SALES_GAUNTLET ? 'sales' : IS_DOC_BYTES ? 'doc-bytes' : 'app'}.mjs rebuild`;
const BASELINE = path.join(ROOT, 'supabase', 'baselines');
const SERVICES = ['auth', 'rest', 'storage', 'gateway'];
const SUPABASE_CLI = '2.109.1';

// Children get only what they need to run, never the caller's whole environment.
const PASSTHROUGH = /^(path|pathext|systemroot|systemdrive|windir|comspec|temp|tmp|home|homedrive|homepath|userprofile|username|appdata|localappdata|programdata|programfiles|programfiles\(x86\)|supabase_go_binary|ms_playwright_browsers_path|crx_local_app_lane)$/i;
function childEnv(extra = {}) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PASSTHROUGH.test(k))),
    ...(PROFILE_NAME ? { CRX_LOCAL_APP_PROFILE: PROFILE_NAME } : {}),
    ...extra };
}

function run(command, args, { input, allowFailure, env, stdio } = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT, env: env ?? childEnv(), input, maxBuffer: 256 * 1024 * 1024, stdio,
  });
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(`${command} ${args[0]} failed\n${result.error?.message ?? ''}${result.stderr ?? ''}${result.stdout ?? ''}`.trim());
  }
  return result;
}
const text = (result) => result.stdout.toString().trim();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readState() {
  if (!existsSync(STATE_FILE)) return null;
  return Object.fromEntries(readFileSync(STATE_FILE, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

function mapSwapFakeMapboxToken() {
  const requested = process.env.CRX_MAP_SWAP_FAKE_MAPBOX_TOKEN;
  if (!requested) return '';
  if (!IS_SCREEN_WALK || requested !== MAP_SWAP_FAKE_MAPBOX_TOKEN) {
    throw new Refused('The map-swap fixture accepts only its fixed fake token in the screen-walk lane.');
  }
  return requested;
}

function signKey(secret, role) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ iss: ISSUER, role, exp: 4102444800 })}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

function createState() {
  const secret = randomBytes(32).toString('hex');
  const password = randomBytes(16).toString('hex');
  const state = {
    LOCAL_API_URL: API_URL,
    LOCAL_APP_URL: APP_URL,
    LOCAL_API_PORT: String(API_PORT),
    LOCAL_DB_PORT: String(DB_PORT),
    LOCAL_DB_PASSWORD: password,
    LOCAL_DB_URL: `${DB_URL_PREFIX}${password}${DB_URL_SUFFIX}`,
    LOCAL_JWT_SECRET: secret,
    LOCAL_ANON_KEY: signKey(secret, 'anon'),
    LOCAL_SERVICE_KEY: signKey(secret, 'service_role'),
    LOCAL_TEST_EMAIL: TEST_EMAIL,
    LOCAL_TEST_PASSWORD: randomBytes(12).toString('hex'),
    ...(IS_SALES_GAUNTLET ? {
      LOCAL_REP_EMAIL: REP_EMAIL, LOCAL_REP_PASSWORD: randomBytes(12).toString('hex'),
      LOCAL_OTHER_REP_EMAIL: OTHER_REP_EMAIL, LOCAL_OTHER_REP_PASSWORD: randomBytes(12).toString('hex'),
    } : {}),
  };
  addRoleLogins(state);
  writeState(state);
  return state;
}

/** Adds a generated login for each role the settings lack. Returns true when it added any. */
function addRoleLogins(state) {
  const missing = ROLE_LOGINS.filter(({ key }) => !(`LOCAL_${key}_EMAIL` in state) && !(`LOCAL_${key}_PASSWORD` in state));
  for (const { key, email } of missing) {
    state[`LOCAL_${key}_EMAIL`] = email;
    state[`LOCAL_${key}_PASSWORD`] = randomBytes(12).toString('hex');
  }
  return missing.length > 0;
}

function writeState(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  // Write then rename, so a crash mid-write never leaves a half-written settings file.
  writeFileSync(`${STATE_FILE}.tmp`, Object.entries(state).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

function gatewayConfig() {
  const gateway = readFileSync(path.join(HERE, 'kong.yml'), 'utf8');
  if (gateway.split('http://127.0.0.1:5199').length !== 4) throw new Refused('The gateway origin template changed.');
  return gateway.replaceAll('http://127.0.0.1:5199', APP_URL);
}

function compose(args, options) {
  return run('docker', ['compose', '-p', PROJECT, '-f', path.join(HERE, 'compose.yaml'), '--env-file', STATE_FILE, ...args], {
    ...options,
    env: childEnv({
      ...(IS_SALES_GAUNTLET || IS_SCREEN_WALK ? { LOCAL_KONG_CONFIG: path.join(STATE_DIR, 'kong.yml') } : {}),
      ...(IS_SCREEN_WALK ? { LOCAL_RESTART_POLICY: 'no' } : {}),
    }),
  });
}

function assertExistingStackIsOurs() {
  const ids = text(run('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${PROJECT}`]));
  if (!ids) return;
  const inspected = JSON.parse(text(run('docker', ['inspect', ...ids.split(/\s+/)])));
  for (const container of inspected) {
    if (!/scripts[\\/]local-app[\\/]compose\.yaml$/.test(container.Config.Labels['com.docker.compose.project.config_files'] ?? '')) {
      throw new Refused(`Another stack is using the name ${PROJECT}. Nothing was changed.`);
    }
    if ((IS_SALES_GAUNTLET || IS_DOC_BYTES || IS_SCREEN_WALK) && !sameComposePath(container.Config.Labels['com.docker.compose.project.config_files'], path.join(HERE, 'compose.yaml'))) {
      const owner = IS_DOC_BYTES ? 'document-proof' : IS_SALES_GAUNTLET ? 'sales' : 'screen-walk';
      throw new Refused(`The ${owner} test stack belongs to another checkout. Nothing was changed.`);
    }
  }
  assertLoopbackBindings(inspected.flatMap((c) => Object.values(c.HostConfig.PortBindings ?? {}).flat()));
}

// `-p tcp` hides IPv6 listeners on Windows, so both families are read.
const allListeners = () => allTcpListeners((family) => text(run('netstat', ['-ano', '-p', family])));

function assertNewScreenWalkLaneIsEmpty() {
  if (!IS_SCREEN_WALK) return;
  const list = (args) => text(run('docker', args));
  assertWalkthroughLaneResourcesAreEmpty({
    containers: list(['ps', '-aq', '--filter', `label=com.docker.compose.project=${PROJECT}`]),
    volumes: list(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`]),
    networks: list(['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`]),
    netstat: allListeners(),
  });
}

// Also runs before the lane lock is written, so a bad override never gets a folder or lock file.
function assertStateDirAllowed() {
  const inside = (folder) => `${path.resolve(STATE_DIR)}${path.sep}`.startsWith(`${path.resolve(folder)}${path.sep}`);
  if (!inside(path.join(HERE, '.state')) && !inside(tmpdir())) {
    throw new Refused('CRX_LOCAL_APP_STATE_DIR may only point at the temp folder.');
  }
}

/** Runs before anything changes. A missing state file is fine only for a first rebuild. */
async function preflight({ needState = true } = {}) {
  assertCleanEnvironment();
  assertStateDirAllowed();
  const state = readState();
  // Settings written before the role logins existed get them added; nothing else in the file changes.
  if (state && addRoleLogins(state)) writeState(state);
  if (!state && needState) {
    throw new Refused(`No test app here yet. Run: ${RECOVERY_COMMAND}, unless another checkout owns it (see the README).`);
  }
  if (state) assertLocalState(state);
  assertLocalDockerEndpoint(text(run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])));
  assertAppPortIsLoopback(allListeners(), APP_PORT);
  await assertFrontendIsOurs(state?.LOCAL_ANON_KEY, { expectedMapboxToken: mapSwapFakeMapboxToken() });
  assertExistingStackIsOurs();
  if (IS_SCREEN_WALK) {
    const gateway = text(run('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', 'label=com.docker.compose.service=gateway']));
    const inspected = gateway ? JSON.parse(text(run('docker', ['inspect', ...gateway.split(/\s+/)]))) : [];
    if (inspected.length > 1) throw new Refused('More than one gateway claims this walkthrough lane. Nothing was changed.');
    const bindings = inspected.length ? assertWalkthroughGatewayIdentity(inspected[0], PROJECT, path.join(HERE, 'compose.yaml')) : [];
    assertOwnedApiDbListeners(allListeners(), bindings);
  }
  if (!state) assertNewScreenWalkLaneIsEmpty();
  // A Docker restart can hand the gateway its route back, so every command takes it away again.
  if (state && text(compose(['ps', '-q', 'gateway']))) sealGateway();
  return state;
}

function psql(sql, { user = 'postgres', args = [] } = {}) {
  return compose(['exec', '-T', 'db', 'psql', '-U', user, '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...args], { input: sql });
}
const scalar = (sql) => text(psql(sql, { args: ['-A', '-t'] }));

async function waitFor(label, probe) {
  for (let i = 0; i < 120; i += 1) {
    if (await probe()) return;
    await wait(1000);
  }
  throw new Error(`${label} did not become ready`);
}
// The gateway's first lookup of the database can miss, so wait for a real Postgres answer.
const databaseAnswers = () => new Promise((resolve) => {
  const request = Buffer.alloc(8);
  request.writeInt32BE(8, 0);
  request.writeInt32BE(80877103, 4); // Postgres' "do you speak TLS?" opener
  const socket = connect({ host: '127.0.0.1', port: DB_PORT }, () => socket.write(request));
  socket.setTimeout(3000);
  socket.once('data', (reply) => { socket.destroy(); resolve(reply.length === 1); });
  socket.once('timeout', () => { socket.destroy(); resolve(false); });
  socket.once('close', () => resolve(false));
  socket.once('error', () => resolve(false));
});
const answers = async (url, headers) => {
  try { return (await fetch(url, { headers, signal: AbortSignal.timeout(3000) })).ok; } catch { return false; }
};

async function startDatabase(state) {
  compose(['up', '-d', 'db']);
  await waitFor('database', () => compose(['exec', '-T', 'db', 'pg_isready', '-U', 'postgres'], { allowFailure: true }).status === 0);
  await wait(1500);
  const roles = ['authenticator', 'supabase_auth_admin', 'supabase_storage_admin'];
  await waitFor('database roles', () => compose(
    ['exec', '-T', 'db', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-X', '-q', '-c', 'SELECT 1'],
    { allowFailure: true },
  ).status === 0);
  psql(roles.map((role) => `ALTER ROLE ${role} WITH PASSWORD '${state.LOCAL_DB_PASSWORD}';`).join('\n'), { user: 'supabase_admin' });
}

// Docker cannot publish a port from a sealed network, so the gateway needs a real one. Without a
// default route it can still answer on its own links, and it cannot start a trip anywhere else.
function sealGateway() {
  compose(['exec', '-T', '-u', 'root', 'gateway', 'sh', '-c', 'ip route del default 2>/dev/null; ! ip route | grep -q ^default']);
}

async function startServices(state) {
  compose(['up', '-d', ...SERVICES]);
  sealGateway();
  await waitFor('database through the gateway', databaseAnswers);
  await waitFor('login service', () => answers(`${API_URL}/auth/v1/health`));
  await waitFor('storage service', () => answers(`${API_URL}/storage/v1/status`));
  await waitFor('data service', () => answers(`${API_URL}/rest/v1/`, { apikey: state.LOCAL_ANON_KEY, Authorization: `Bearer ${state.LOCAL_ANON_KEY}` }));
  assertExistingStackIsOurs();
}

function restoreBaseline() {
  const { restore_order: order } = JSON.parse(readFileSync(path.join(BASELINE, 'manifest.json'), 'utf8'));
  const decoderArgs = ['scripts/decompress-schema-baseline.mjs'];
  if (!IS_SCREEN_WALK) decoderArgs.push('--with-live-rows');
  for (const name of order) {
    // A hosted project already has this ledger table; a local one gets the same shape first.
    if (name.includes('migration_history')) {
      psql('CREATE SCHEMA IF NOT EXISTS supabase_migrations; CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text PRIMARY KEY, name text NOT NULL, statements text[]);');
    }
    const sql = name.endsWith('.br')
      ? run(process.execPath, decoderArgs).stdout
      : readFileSync(path.join(BASELINE, name));
    psql(sql, { user: name.includes('platform_overlay') ? 'supabase_admin' : 'postgres' });
    if (IS_SCREEN_WALK && name.endsWith('.br')) {
      psql(readFileSync(path.join(HERE, 'walkthrough-reference-fixtures.sql')));
    }
  }
}

// Files in the repository's committed form: Windows checkouts add CR, the database's checks do not
// expect it. Live applies run each file in one transaction and the CLI does not, so add that here.
function migrationBytes(file) {
  const relative = file.startsWith('supabase/migrations/') ? file : path.posix.join('supabase', 'migrations', file);
  const sql = withLiveLineEndings(relative, readFileSync(path.join(ROOT, relative), 'utf8').replaceAll('\r\n', '\n'));
  return /^\s*(BEGIN|START\s+TRANSACTION)\s*;/im.test(sql) ? sql : `BEGIN;\n${sql}\n;COMMIT;\n`;
}

// Live held this one body with CRLF when 20260817120000 pinned it, so install that text
// first, the same way the real-schema proofs under scripts/smoke/ do.
function withLiveLineEndings(file, sql) {
  // Live holds the Ea and Unit count units (data rows the schema baseline omits), which 20261117130000 checks
  // for first; the smoke harness seeds them the same way (scripts/smoke/undo-paths/harness.mjs).
  if (path.basename(file) === '20261117130000_tote_fill_from_bulk.sql') {
    return `INSERT INTO public.unit_conversions (unit, factor_oz, unit_type) VALUES ('Ea', 1, 'both'), ('Unit', 1, 'both') ON CONFLICT DO NOTHING;\n${sql}`;
  }
  // 20261229110000 (RT-1) pins live's fourteen unit_conversions factors, which the schema baseline omits.
  if (path.basename(file) === '20261229110000_product_rates_draft.sql') {
    return `INSERT INTO public.unit_conversions (unit, factor_oz, unit_type) VALUES
  ('fl oz', 1, 'liquid'), ('oz', 1, 'both'), ('Oz', 1, 'both'), ('Pt', 16, 'liquid'), ('qt', 32, 'liquid'),
  ('Qt', 32, 'liquid'), ('Gal', 128, 'liquid'), ('Dry oz', 1, 'dry'), ('Lb', 16, 'dry'), ('LB', 16, 'dry'),
  ('g', 0.03527396, 'dry'), ('MG', 0.00003527396, 'dry'), ('Ea', 1, 'both'), ('Unit', 1, 'both')
ON CONFLICT (unit) DO UPDATE SET factor_oz = EXCLUDED.factor_oz;\n${sql}`;
  }
  // Live also holds validate_product_units with CRLF, which 20261104150000 pins by md5.
  if (path.basename(file) === '20261104150000_product_forms_seed_each.sql') {
    return `DO $live_crlf_validate$ BEGIN
  EXECUTE replace(pg_get_functiondef('public.validate_product_units()'::regprocedure), E'\\n', E'\\r\\n');
END $live_crlf_validate$;\n${sql}`;
  }
  if (path.basename(file) !=='20260817120000_carry_allocated_line_cents_through_lifecycle.sql') return sql;
  const source = readFileSync(path.join(ROOT, 'supabase/migrations/20260721014858_20260721010000_govern_invoice_order_money_lifecycle.sql'), 'utf8').replaceAll('\r\n', '\n');
  const start = source.indexOf('CREATE FUNCTION public._close_undelivered_order_remainder_20260718(');
  const tag = /\$([A-Za-z_]*)\$/.exec(source.slice(start));
  const bodyStart = start + tag.index + tag[0].length;
  const body = source.slice(bodyStart, source.indexOf(tag[0], bodyStart)).replaceAll('\n', '\r\n');
  if (body.length !== 15910) throw new Error('The CRLF function body drifted.');
  return `CREATE OR REPLACE FUNCTION public._close_undelivered_order_remainder_20260718(p_order_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $live_crlf_close$${body}$live_crlf_close$;\n${sql}`;
}

const approvedMigrations = () => text(run(process.execPath, ['scripts/list-post-baseline-migrations.mjs'])).split(/\r?\n/).filter(Boolean);

// The doc-bytes proof stack applies the same ordered files straight through psql, one transaction each, and
// writes the ledger row the CLI would (version + whole file stem), so it needs no Supabase CLI at all.
function applyWithPsql(name) {
  psql(migrationBytes(name));
  recordLedger(name.replace(/\.sql$/, ''));
}
function recordLedger(stem) {
  psql(`INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('${stem.slice(0, 14)}', '${stem}') ON CONFLICT (version) DO NOTHING;`);
}

// Checked before rebuild erases anything, so a wrong CLI leaves the current test database as it was.
function supabaseCompanion() {
  if (IS_DOC_BYTES) return undefined;
  const version = text(run('supabase', ['--version']));
  if (version !== SUPABASE_CLI) throw new Error(`The push steps are proven on Supabase CLI ${SUPABASE_CLI}, not ${version}.`);
  const launcher = process.platform === 'win32' ? text(run('where.exe', ['supabase'])).split(/\r?\n/)[0] : null;
  const companion = process.env.SUPABASE_GO_BINARY ?? (launcher ? path.join(path.dirname(launcher), 'supabase-go.exe') : 'supabase-go');
  const companionVersion = text(run(companion, ['--version']));
  if (companionVersion !== SUPABASE_CLI) {
    const source = process.env.SUPABASE_GO_BINARY ? 'the SUPABASE_GO_BINARY setting' : 'the folder of the supabase on PATH';
    throw new Error(`Supabase companion ${companion} (from ${source}) reports ${companionVersion || 'no version'}, not ${SUPABASE_CLI}. `
      + `Set SUPABASE_GO_BINARY to the supabase-go beside your ${SUPABASE_CLI} supabase (scripts/local-app/README.md).`);
  }
  return companion;
}

async function pushPostBaselineMigrations(state, companion) {
  const files = approvedMigrations();
  const workdir = mkdtempSync(path.join(STATE_DIR, 'push-'));
  // The password travels in the environment so it never shows in a process list.
  const urlWithoutPassword = state.LOCAL_DB_URL.replace(`:${state.LOCAL_DB_PASSWORD}@`, '@');
  const env = childEnv({ PGPASSWORD: state.LOCAL_DB_PASSWORD, SUPABASE_GO_BINARY: companion });
  try {
    mkdirSync(path.join(workdir, 'supabase', 'migrations'), { recursive: true });
    // Not `supabase init`: CLI 2.109.1 writes a [local_smtp] block it then refuses to parse.
    // The [db] port makes the CLI treat this as a local database, the one case where it skips TLS.
    writeFileSync(path.join(workdir, 'supabase', 'config.toml'), `project_id = "${PROJECT}-push"\n\n[db]\nport = ${DB_PORT}\n`);
    // The CLI stops on ledger rows with no file, so each gets an empty stand-in it treats as applied.
    for (const version of scalar('SELECT version FROM supabase_migrations.schema_migrations;').split(/\r?\n/)) {
      if (!/^\d{14}$/.test(version)) throw new Error('The ledger holds a version that is not a timestamp.');
      writeFileSync(path.join(workdir, 'supabase', 'migrations', `${version}_in_baseline_ledger.sql`), '');
    }
    // The CLI stores what follows the version as the name, so this makes it store the whole stem,
    // which is what live's ledger holds and what later migrations look for.
    const ledgerFile = (name) => `${name.slice(0, 14)}_${name}`;
    const push = async (names) => {
      if (!names.length) return;
      const registrationBoundary = names.indexOf('20270106110000_invoice_brands_rup.sql');
      if (registrationBoundary >= 0) {
        await push(names.slice(0, registrationBoundary));
        await seedRegistrationPrerequisite(state);
        names = names.slice(registrationBoundary);
      }
      if (IS_DOC_BYTES) { names.forEach(applyWithPsql); return; }
      for (const name of names) writeFileSync(path.join(workdir, 'supabase', 'migrations', ledgerFile(name)), migrationBytes(name));
      const db = ['--workdir', workdir, 'db', 'push', '--db-url', urlWithoutPassword, '--include-all'];
      const dry = run('supabase', [...db, '--dry-run'], { env });
      const planned = [...`${dry.stdout}${dry.stderr}`.matchAll(/\d{14}_\S+\.sql/g)].map(([name]) => name);
      if (planned.join() !== names.map(ledgerFile).join()) {
        throw new Error(`The push plan differs from the approved list (${planned.length} vs ${names.length}). Nothing was pushed.`);
      }
      if (names.length) run('supabase', db, { input: 'y\n', env });
    };
    // One-shot data fixes target live rows and are withheld from the plan. This database has no
    // business rows to correct, so each is recorded as done at its place in the order: later
    // migrations check that it happened, and earlier ones check that nothing newer has.
    const { one_shot: oneShot } = JSON.parse(readFileSync(path.join(BASELINE, 'one-shot-migrations.json'), 'utf8'));
    const names = files.map((file) => path.basename(file));
    let done = 0;
    for (const stem of Object.keys(oneShot).sort()) {
      const until = names.findIndex((name) => name > stem);
      const next = until < 0 ? names.length : until;
      await push(names.slice(done, next));
      done = next;
      writeFileSync(path.join(workdir, 'supabase', 'migrations', ledgerFile(`${stem}.sql`)), '');
      if (IS_DOC_BYTES) recordLedger(stem);
      else run('supabase', ['--workdir', workdir, 'migration', 'repair', stem.slice(0, 14), '--status', 'applied', '--db-url', urlWithoutPassword], { env });
    }
    await push(names.slice(done));
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
  return files;
}

// withRoles: false mid-migration, where newer roles such as office do not exist yet.
async function seedUsers(state, { withRoles = true } = {}) {
  const headers = { apikey: state.LOCAL_SERVICE_KEY, Authorization: `Bearer ${state.LOCAL_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  const fixtures = [{ email: state.LOCAL_TEST_EMAIL, password: state.LOCAL_TEST_PASSWORD, role: 'admin', name: 'Test Admin (invented)' },
    ...(IS_SALES_GAUNTLET ? [
      { email: state.LOCAL_REP_EMAIL, password: state.LOCAL_REP_PASSWORD, role: 'sales_rep', name: 'Test Sales Rep (invented)' },
      { email: state.LOCAL_OTHER_REP_EMAIL, password: state.LOCAL_OTHER_REP_PASSWORD, role: 'sales_rep', name: 'Other Sales Rep (invented)' },
    ] : []),
    ...(withRoles ? ROLE_LOGINS.map(({ key, role, name }) => ({ email: state[`LOCAL_${key}_EMAIL`], password: state[`LOCAL_${key}_PASSWORD`], role, name })) : [])];
  for (const { email, password, role, name } of fixtures) {
    if (scalar(`SELECT count(*) FROM auth.users WHERE email = '${email}';`) === '0') {
      const created = await fetch(`${API_URL}/auth/v1/admin/users`, {
        method: 'POST', headers,
        body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { full_name: name } }),
      });
      if (!created.ok) throw new Error(`Could not create the test user: ${created.status}`);
    } else {
      // Put the saved password back, so a login that drifted from local.env repairs itself on seed.
      const id = scalar(`SELECT id FROM auth.users WHERE email = '${email}';`);
      const updated = await fetch(`${API_URL}/auth/v1/admin/users/${id}`, { method: 'PUT', headers, body: JSON.stringify({ password }) });
      if (!updated.ok) throw new Error(`Could not reset the test user's password: ${updated.status}`);
    }
    // Only generated local fixtures: activate their intended role before testing as real callers.
    psql(`SET session_replication_role = replica;
    UPDATE public.profiles SET role = '${role}', is_active = true WHERE id = (SELECT id FROM auth.users WHERE email = '${email}');
    UPDATE auth.users SET banned_until = NULL WHERE email = '${email}';
    SET session_replication_role = origin;`, { user: 'supabase_admin' });
  }
  const users = scalar('SELECT count(*) FROM auth.users;');
  if (users !== String(fixtures.length)) throw new Error(`Expected ${fixtures.length} test users, found ${users}.`);
}

async function seedRegistrationPrerequisite(state) {
  if (scalar('SELECT public._epa_registrations_seeded();') === 't') return;
  compose(['up', '-d', 'auth']);
  // auth can come back on a new address while the gateway still remembers its old one (502 on user creation).
  compose(['restart', 'gateway']);
  sealGateway();
  try {
    await waitFor('login service for registration initialization', () => answers(`${API_URL}/auth/v1/health`));
    await seedUsers(state, { withRoles: false });
  } finally {
    compose(['stop', 'auth']);
  }
  // The gateway restart above drops its database relay for a moment; the next push connects through it.
  await waitFor('database through the gateway', databaseAnswers);
  const actor = scalar(`SELECT id FROM auth.users WHERE email = '${state.LOCAL_TEST_EMAIL}';`);
  psql(`BEGIN;
    SELECT set_config('request.jwt.claim.sub', '${actor}', true);
    SELECT set_config('request.jwt.claims', '{"sub":"${actor}","role":"authenticated"}', true);
    SET LOCAL ROLE authenticated;
    DO $local_registration_seed$ DECLARE plan jsonb; BEGIN
      plan := public.preview_epa_registration_seed('no');
      IF (plan->>'registration_count')::integer IS DISTINCT FROM 0 THEN
        RAISE EXCEPTION 'Local registration initialization expected no numbered business products';
      END IF;
      PERFORM public.seed_epa_registrations('{}'::jsonb, 'no', plan->>'fingerprint', 'local-app-empty-registration-seed');
    END $local_registration_seed$;
    COMMIT;`);
  if (scalar('SELECT public._epa_registrations_seeded();') !== 't') throw new Error('Local registration initialization did not complete.');
  console.log('Initialized registrations through the real admin seed workflow (no numbered business products).');
}

async function seed(state) {
  await seedUsers(state);
  psql(readFileSync(path.join(HERE, 'seed.sql')));
  // Posted invoices for Record Payments; screen walkthroughs only, so other test copies keep their data.
  if (IS_SCREEN_WALK) psql(readFileSync(path.join(HERE, 'walkthrough-payment-fixtures.sql')), { user: 'supabase_admin' });
}

async function rebuild({ firstStart = false } = {}) {
  const existingState = await preflight({ needState: false });
  if (IS_SCREEN_WALK && await portIsOpen(APP_PORT)) {
    throw new Refused('This walkthrough frontend is running. When the walkthrough is finished, its owner can run stop before rebuilding. The database was kept.');
  }
  const companion = supabaseCompanion();
  const fingerprintBefore = IS_SCREEN_WALK ? schemaFingerprint(approvedMigrations()) : undefined;
  const gateway = IS_SALES_GAUNTLET || IS_SCREEN_WALK ? gatewayConfig() : undefined;
  if (!firstStart && !IS_SCREEN_WALK) stopFrontend();
  const state = existingState ?? createState();
  rmSync(BUILD_FILE, { force: true });
  if (!firstStart) compose(['down', '-v', '--remove-orphans']);
  if (gateway !== undefined) writeFileSync(path.join(STATE_DIR, 'kong.yml'), gateway);
  await startDatabase(state);
  await startServices(state);
  assertSealed();
  run(process.execPath, ['scripts/verify-schema-baseline.mjs']);
  console.log('Restoring the baseline...');
  restoreBaseline();
  console.log('Pushing the approved migrations...');
  // Some migrations refuse to run beside another open transaction, so the services wait.
  compose(['stop', 'auth', 'rest', 'storage']);
  const migrations = await pushPostBaselineMigrations(state, companion);
  // The services can come back on swapped addresses, and the gateway remembers the old ones.
  compose(['stop', 'gateway']);
  await startServices(state);
  await seed(state);
  // Re-list migrations so one added mid-build also refuses; record the fingerprint that passed, not a fresh read.
  if (IS_SCREEN_WALK && schemaFingerprint(approvedMigrations()) !== fingerprintBefore) throw new Refused('This checkout changed while the database was being built. Nothing was marked finished. Run the rebuild again.');
  const ledgerRows = scalar('SELECT count(*) FROM supabase_migrations.schema_migrations;');
  const uncommittedChanges = text(run('git', ['status', '--porcelain'])) !== '';
  const build = { commit: text(run('git', ['rev-parse', 'HEAD'])), uncommittedChanges, builtAt: new Date().toISOString(), ledgerRows, migrations,
    ...(IS_SCREEN_WALK ? { schemaFingerprint: fingerprintBefore } : {}), };
  writeFileSync(BUILD_FILE, JSON.stringify(build, null, 2));
  console.log(`Rebuilt from ${describeBuild(build)}.`);
}

function describeBuild(build) {
  const source = build.uncommittedChanges ? `${build.commit} plus uncommitted changes` : build.commit;
  return `${source}: ${build.migrations.length} migrations, ${build.ledgerRows} ledger rows`;
}

const checkoutGit = (runCommand = run) => (args) => {
  const result = runCommand('git', args, { allowFailure: true });
  if (result.error || result.status !== 0) throw new Refused(`Could not snapshot the checkout (git ${args[0]} failed). Run the browser test again.`);
  return result.stdout;
};

export function testedRevision(runCommand = run) {
  return checkoutRevision(ROOT, checkoutGit(runCommand));
}

function schemaFingerprint(migrations) {
  return computeSchemaFingerprint(ROOT, migrations);
}

// The sealed services, the database among them, must have no way out, or a stray job could reach
// a real service. Runs before anything is restored.
function assertSealed() {
  const probe = "const net=require('net');const s=net.connect({host:'1.1.1.1',port:443,timeout:3000});s.on('connect',()=>{console.log('OPEN');s.destroy()});s.on('error',()=>console.log('SEALED'));s.on('timeout',()=>{console.log('SEALED');s.destroy()});";
  const result = text(compose(['exec', '-T', 'storage', 'node', '-e', probe]));
  if (result !== 'SEALED') throw new Error('The sealed network has a route out. Stopping.');
  const gateway = compose(['exec', '-T', 'gateway', 'sh', '-c', 'timeout 4 nc -z 1.1.1.1 443'], { allowFailure: true });
  if (gateway.status === 0) throw new Error('The gateway has a route out. Stopping.');
}

// Only called after preflight has confirmed that whatever is on the port is this test app.
// shortcut: Windows only, like everything else that runs this today; add lsof when another OS does.
function stopFrontend() {
  const listener = new RegExp(`127\\.0\\.0\\.1:${APP_PORT}\\s+\\S+\\s+LISTENING\\s+(\\d+)`).exec(text(run('netstat', ['-ano', '-p', 'tcp'])));
  if (listener) run('taskkill', ['/pid', listener[1], '/t', '/f'], { allowFailure: true });
}

function frontendEnv(state, supabaseUrl = API_URL) {
  return childEnv({
    VITE_SUPABASE_URL: supabaseUrl,
    VITE_SUPABASE_ANON_KEY: state.LOCAL_ANON_KEY,
    // Set empty so a checkout's .env cannot switch on a service outside this computer.
    VITE_MAPBOX_TOKEN: mapSwapFakeMapboxToken(),
    VITE_SENTRY_DSN: '',
  });
}
const vite = (port) => ['node_modules/vite/bin/vite.js', '--config', 'scripts/local-app/vite.config.mjs', '--host', '127.0.0.1', '--port', String(port), '--strictPort'];

// A test on another branch's database would prove nothing about this one.
function requireFinishedBuild() {
  if (!existsSync(BUILD_FILE)) throw new Refused(`The last rebuild did not finish. Run: ${RECOVERY_COMMAND}`);
  const migrations = approvedMigrations();
  return assertFinishedBuild(JSON.parse(readFileSync(BUILD_FILE, 'utf8')), migrations, IS_SCREEN_WALK ? schemaFingerprint(migrations) : undefined, RECOVERY_COMMAND);
}

// Starts the shared Vite if it is down, then proves whatever answers is this test app.
async function ensureFrontend(state) {
  if (!(await portIsOpen(APP_PORT))) {
    spawn(process.execPath, vite(APP_PORT), { cwd: ROOT, env: frontendEnv(state), detached: true, stdio: 'ignore' }).unref();
    await waitFor('test app', () => portIsOpen(APP_PORT));
  }
  await assertFrontendIsOurs(state.LOCAL_ANON_KEY, { expectedMapboxToken: mapSwapFakeMapboxToken() });
}

async function start() {
  if (!readState() && IS_SCREEN_WALK) {
    await rebuild({ firstStart: true });
  }
  const state = await preflight();
  requireFinishedBuild();
  await startDatabase(state);
  await startServices(state);
  await ensureFrontend(state);
  console.log(`Test app: ${APP_URL}\nSign in with LOCAL_TEST_EMAIL and LOCAL_TEST_PASSWORD from scripts/local-app/${STATE_FOLDER}/local.env`);
}

// `frontend --port 5201` runs a second copy beside the shared one. It reaches the gateway through
// its own /_sb relay (vite.config.mjs), so the browser makes no cross-site call.
async function frontend() {
  // The walkthrough lane starts Vite inside its locked start/test commands; a loose one would run unlocked.
  if (IS_SCREEN_WALK) throw new Refused('The walkthrough lane starts its own frontend. Use: node scripts/local-app/walkthrough.mjs start');
  const flag = process.argv.indexOf('--port');
  const port = flag < 0 ? APP_PORT : assertExtraAppPort(process.argv[flag + 1]);
  const state = await preflight();
  if (IS_SALES_GAUNTLET) requireFinishedBuild();
  const supabaseUrl = port === APP_PORT ? API_URL : `http://127.0.0.1:${port}/_sb`;
  run(process.execPath, vite(port), { env: frontendEnv(state, supabaseUrl), stdio: 'inherit' });
}

// Also runs before the lane lock, so a bad spec never touches the checkout's lock.
function assertSpec(spec) {
  if (IS_SCREEN_WALK && !spec) throw new Refused('Choose one feature proof, for example: walkthrough.mjs test product-unit.spec.ts');
  if (spec && (!/^[\w-]+\.spec\.ts$/.test(spec) || !existsSync(path.join(HERE, 'e2e', spec)) || (IS_SCREEN_WALK && spec === 'chemical-sales.spec.ts'))) {
    throw new Refused('Choose an existing, non-sales spec file from scripts/local-app/e2e.');
  }
}

function hasPassingBrowserTest(suites) {
  return suites.some((suite) =>
    suite.specs.some((spec) => spec.tests.some((test) => test.results.some((result) => result.status === 'passed')))
    || hasPassingBrowserTest(suite.suites ?? []));
}

function ignoredCheckoutPaths(paths) {
  const result = run('git', ['check-ignore', '-z', '--stdin'], {
    input: Buffer.from(paths.join('\0') + '\0'), allowFailure: true,
  });
  if (result.error || ![0, 1].includes(result.status)) throw new Refused('Could not check which checkout changes Git ignores.');
  return new Set(result.stdout.toString().split('\0').filter(Boolean));
}

function runWalkthroughBrowser(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`The browser test failed (${signal ?? code}).`));
    });
  });
}

async function runBrowserTest(spec) {
  const state = await preflight();
  const build = requireFinishedBuild();
  const startedAt = new Date().toISOString();
  const runId = `${startedAt.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
  await startDatabase(state);
  await startServices(state);
  // Playwright then finds Vite already running and never launches its own.
  if (IS_SCREEN_WALK) await ensureFrontend(state);
  if (IS_SALES_GAUNTLET) run(process.execPath, ['scripts/local-app/sales-checks.mjs'], { stdio: 'inherit' });
  const args = ['node_modules/@playwright/test/cli.js', 'test', '--config', 'scripts/local-app/playwright.config.ts', ...(spec ? [`scripts/local-app/e2e/${spec}`] : [])];
  if (!IS_SCREEN_WALK) {
    run(process.execPath, args, { stdio: 'inherit' });
    return;
  }
  await runWalkthroughBrowser(args, childEnv({
    CRX_LOCAL_APP_TEST_RUN: runId,
    ...(mapSwapFakeMapboxToken() ? { CRX_MAP_SWAP_FAKE_MAPBOX_TOKEN: mapSwapFakeMapboxToken() } : {}),
  }));
  const artifacts = path.join(testResultsDir(ROOT), runId);
  const report = JSON.parse(readFileSync(path.join(artifacts, 'playwright.json'), 'utf8'));
  if (!hasPassingBrowserTest(report.suites)) throw new Refused('No browser test passed. A skipped or expected-failure run is not walkthrough proof.');
  return { build, startedAt, artifacts };
}

export async function test(spec = process.argv[3], {
  recordFile = TEST_RECORD_FILE,
  startMonitor = IS_SCREEN_WALK ? () => watchCheckout(ROOT, ignoredCheckoutPaths, checkoutGit()) : null,
  snapshot = testedRevision,
  browserTest = runBrowserTest,
} = {}) {
  // Never leave an old success behind when a new proof attempt fails.
  if (startMonitor) rmSync(recordFile, { force: true });
  const monitor = startMonitor?.();
  try {
    const before = monitor ? snapshot() : null;
    const evidence = await browserTest(spec);
    if (before) {
      const after = snapshot();
      if (after.commit !== before.commit || after.workingTreeFingerprint !== before.workingTreeFingerprint) {
        throw new Refused('This checkout changed during the browser test. Run it again to record proof for this version.');
      }
      // Give the OS watcher time to deliver events from the last moments of the run (an edit-then-restore leaves the fingerprint unchanged).
      // shortcut: a fixed 500 ms settle window, not a guarantee; add a watcher flush/sequence marker if a slower filesystem still slips through.
      await new Promise((resolve) => setTimeout(resolve, 500));
      monitor.assertUnchanged(before);
      const { build, startedAt, artifacts } = evidence;
      const record = {
        ...before, spec, databaseCommit: build.commit, databaseBuiltAt: build.builtAt,
        databaseFingerprint: build.schemaFingerprint, startedAt, artifacts, result: 'passed', finishedAt: new Date().toISOString(),
      };
      writeFileSync(recordFile, JSON.stringify(record, null, 2));
      console.log(`Browser test passed: ${spec} at ${before.commit}${before.uncommittedChanges ? ' plus uncommitted changes' : ''}. Record: ${recordFile}`);
    }
  } finally {
    monitor?.close();
  }
}

async function status() {
  const state = await preflight();
  console.log(`Test app is ${(await portIsOpen(APP_PORT)) ? 'running' : 'stopped'} at ${state.LOCAL_APP_URL}`);
  console.log(text(compose(['ps', '--format', '{{.Service}} {{.Status}}'])) || 'The back end is stopped.');
  const build = existsSync(BUILD_FILE) ? JSON.parse(readFileSync(BUILD_FILE, 'utf8')) : null;
  if (build) {
    console.log(`Built ${build.builtAt} from ${describeBuild(build)}`);
  }
  if (IS_SCREEN_WALK && existsSync(TEST_RECORD_FILE)) {
    const proof = JSON.parse(readFileSync(TEST_RECORD_FILE, 'utf8'));
    const database = build?.builtAt === proof.databaseBuiltAt ? 'current database build' : `previous database build ${proof.databaseCommit} from ${proof.databaseBuiltAt}`;
    console.log(`Last browser test: ${proof.result}, ${proof.spec}, ${proof.commit}${proof.uncommittedChanges ? ' plus uncommitted changes' : ''}, started ${proof.startedAt}, on ${database}. Evidence: ${proof.artifacts}`);
  }
}

async function stop() {
  await preflight();
  stopFrontend();
  compose(['stop']);
  if (IS_SCREEN_WALK) await waitForWalkthroughFrontendStop();
}

export async function waitForWalkthroughFrontendStop(isPortOpen = portIsOpen, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  while (await isPortOpen(APP_PORT)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('The walkthrough app port is still in use.');
    await wait(Math.min(250, remaining));
  }
}

export async function walkthroughStackIsRunning({ runCommand = run, isPortOpen = portIsOpen } = {}) {
  if (await isPortOpen(APP_PORT)) return true;
  assertLocalDockerEndpoint(text(runCommand('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])));
  return Boolean(text(runCommand('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`])));
}

const COMMANDS = {
  rebuild,
  start,
  frontend,
  stop,
  status,
  test,
  seed: async () => {
    const state = await preflight();
    requireFinishedBuild();
    await seed(state);
  },
};

async function main() {
  const extra = process.argv.slice(3);
  const validArguments = extra.length === 0
    || (process.argv[2] === 'frontend' && extra.length === 2 && extra[0] === '--port')
    || (IS_SCREEN_WALK && process.argv[2] === 'test' && extra.length === 1 && /^[\w-]+\.spec\.ts$/.test(extra[0]));
  if (!validArguments) throw new Refused('Unsupported test-app arguments. Use sales.mjs for the sales gauntlet.');
  const command = COMMANDS[process.argv[2]];
  if (!command) throw new Error(`Use one of: ${Object.keys(COMMANDS).join(', ')}`);
  // One lock for the whole command: any of these can change the lane's database or its saved evidence (status reseals a running gateway).
  if (IS_SCREEN_WALK && ['start', 'rebuild', 'stop', 'seed', 'test', 'status'].includes(process.argv[2])) {
    if (process.argv[2] === 'test') assertSpec(process.argv[3]);
    assertCleanEnvironment();
    assertStateDirAllowed();
    mkdirSync(path.dirname(FIRST_START_LOCK), { recursive: true });
    const release = acquireLaneLock(FIRST_START_LOCK);
    try { await runWalkthroughCommand(MANUAL_WALKTHROUGH, process.argv[2], command, walkthroughStackIsRunning); } finally { release(); }
  } else await command();
}

export async function commandExitCode(command) {
  try {
    await command();
    return 0;
  } catch (error) {
    console.error(error.message);
    return error instanceof Refused ? 3 : 1;
  }
}

const launchers = ['app.mjs', 'doc-bytes.mjs', 'sales.mjs', 'walkthrough.mjs'];
const entryPath = process.argv[1] ? realpathSync.native(process.argv[1]) : null;
if (entryPath && launchers.some((file) => sameComposePath(entryPath, realpathSync.native(path.join(HERE, file))))) {
  // Not process.exit(): on Windows it can crash Node while a fetch is still closing.
  process.exitCode = await commandExitCode(main);
} else if (!entryPath || !sameComposePath(entryPath, path.join(realpathSync.native(HERE), 'target.test.mjs'))) {
  console.error(`Use a local app launcher directly (${launchers.join(', ')}).`);
  process.exitCode = 1;
}
