// The safety checks every local-app command runs before it touches anything.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

// doc-bytes: a third, separate stack for the customer-document byte proof (KI-113); never the other two.
const PROFILE = process.env.CRX_LOCAL_APP_PROFILE;
if (PROFILE && PROFILE !== 'sales-gauntlet' && PROFILE !== 'doc-bytes' && PROFILE !== 'screen-walk') {
  throw new Error('LOCAL_APP_REFUSED: Unknown local test profile.');
}
export const IS_SALES_GAUNTLET = PROFILE === 'sales-gauntlet';
export const IS_DOC_BYTES = PROFILE === 'doc-bytes';
export const IS_SCREEN_WALK = PROFILE === 'screen-walk';
export const PROFILE_NAME = PROFILE ?? '';
const screenLane = process.env.CRX_LOCAL_APP_LANE;
if (IS_SCREEN_WALK && !/^[a-f0-9]{8}$/.test(screenLane ?? '')) throw new Error('LOCAL_APP_REFUSED: Invalid screen-walk lane.');
// Keep feature lanes clear of common low service ports; 10,000 slots make accidental collisions rare.
const laneOffset = IS_SCREEN_WALK ? Number.parseInt(screenLane, 16) % 10000 : 0;
// WHATWG Fetch "bad ports" (Node's undici list): fetch and browsers refuse them, so a lane never gets one.
// Lanes use 10000-19999, 24000-33999 and 34000-43999; only app port 10080 is listed. It moves up 10,000 into
// the unused 20000-23999 band (20080), so it never lands on another lane's port. A test checks every lane.
const FETCH_BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513,
  514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
export const fetchSafePort = (port) => (FETCH_BAD_PORTS.has(port) ? fetchSafePort(port + 10000) : port);
const pick = (normal, sales, docBytes, screenWalk) => (IS_SALES_GAUNTLET ? sales : IS_DOC_BYTES ? docBytes : IS_SCREEN_WALK ? screenWalk : normal);
export const STATE_FOLDER = pick('.state', '.state/sales-gauntlet', '.state/doc-bytes', '.state/screen-walk');
// Browser test output lives outside the checkout, one folder per checkout: the pre-push private-artifact
// check scans ignored files and refused a push over a finished run's playwright.json (PR 7 and PR 10, 2026-12-13).
export const testResultsDir = (repoRoot) => path.join(tmpdir(), 'crx-local-app-results',
  // One flat name per profile, so no profile's folder sits inside another's (Playwright clears its output folder).
  createHash('sha256').update(path.resolve(repoRoot)).digest('hex').slice(0, 12), STATE_FOLDER.split('/').join('-'));
export const PROJECT = IS_SCREEN_WALK ? `crx-screen-${screenLane}` : pick('crx-local-app', 'crx-sales-gauntlet', 'crx-doc-bytes-proof', '');
export const API_PORT = pick(54721, 54821, 54831, fetchSafePort(24000 + laneOffset));
export const DB_PORT = pick(54722, 54822, 54832, fetchSafePort(34000 + laneOffset));
export const APP_PORT = pick(5199, 5209, 5219, fetchSafePort(10000 + laneOffset));
export const API_URL = `http://127.0.0.1:${API_PORT}`;
export const APP_URL = `http://127.0.0.1:${APP_PORT}`;
export const DB_URL_PREFIX = `postgresql://postgres:`;
export const DB_URL_SUFFIX = `@127.0.0.1:${DB_PORT}/postgres?sslmode=disable`;
const MAP_SWAP_FAKE_MAPBOX_TOKEN = 'pk.test-not-a-real-token';
export const ISSUER = PROJECT;
export const TEST_EMAIL = 'admin@crx-local-app.test';
export const REP_EMAIL = 'rep@crx-sales-gauntlet.test';
export const OTHER_REP_EMAIL = 'other-rep@crx-sales-gauntlet.test';
// One saved login per role, so agents can sign in as any role from local.env. The sales and doc lanes keep their own users.
export const ROLE_LOGINS = IS_SALES_GAUNTLET || IS_DOC_BYTES ? [] : [
  { key: 'REP', role: 'sales_rep', email: 'rep@crx-local-app.test', name: 'Test Sales Rep (invented)' },
  { key: 'APPLICATOR', role: 'applicator', email: 'applicator@crx-local-app.test', name: 'Test Applicator (invented)' },
  { key: 'DRIVER', role: 'driver', email: 'driver@crx-local-app.test', name: 'Test Driver (invented)' },
  { key: 'OFFICE', role: 'office', email: 'office@crx-local-app.test', name: 'Test Office (invented)' },
];

const PROD_REF = 'rhyzpcqhnizqbxphqdkr';
// Names that decide where a database or Supabase tool connects, or that hold a live credential.
const CONNECTION_VARS = [
  'DATABASE_URL', 'POSTGRES_URL', 'SUPABASE_URL', 'SUPABASE_DB_URL', 'SUPABASE_DB_PASSWORD',
  'SUPABASE_ACCESS_TOKEN', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SERVICE_KEY', 'SUPABASE_ANON_KEY',
  'SUPABASE_PROJECT_ID', 'SUPABASE_PROJECT_REF', 'CRX_LIVE_SCHEMA_SERVICE_ROLE_KEY',
  'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'E2E_SUPABASE_URL', 'E2E_SUPABASE_ANON_KEY',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG',
  'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSERVICE', 'PGPASSFILE',
];
const LIVE_VALUE = [
  new RegExp(PROD_REF, 'i'),
  /\.supabase\.(co|com|net|in)\b/i,
  /croprxsolutions\.app/i,
  /\bsbp_[A-Za-z0-9]/,
  /\bsb_(secret|publishable)_/,
];

/**
 * A Vite deny pattern for a folder name anywhere inside this checkout. Vite matches whole paths, so a
 * bare `**\/.claude/**` would also deny every file of a checkout that itself sits under a .claude folder.
 * Escaped, because a bracket or parenthesis left in the path would stop the pattern matching at all.
 */
export function denyInsideCheckout(root, folder) {
  const escaped = root.replaceAll('\\', '/').replace(/\/+$/, '').replace(/[\\$^*+?()[\]{}!|]/g, '\\$&');
  return `${escaped}/**/${folder}/**`;
}

export class Refused extends Error {
  constructor(message) {
    super(`LOCAL_APP_REFUSED: ${message}`);
    this.name = 'Refused';
  }
}

function jwtPayload(token) {
  const part = String(token ?? '').split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function looksLive(value) {
  if (LIVE_VALUE.some((pattern) => pattern.test(value))) return true;
  const payload = jwtPayload(value);
  return Boolean(payload && (payload.iss !== ISSUER || payload.ref));
}

/** Refuses a shell that already carries a live connection or key. Names only; values never print. */
export function assertCleanEnvironment(env = process.env) {
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (CONNECTION_VARS.includes(name.toUpperCase())) {
      throw new Refused(`${name} is set in this shell. Unset it first: the test app never inherits a connection.`);
    }
    if (looksLive(value)) {
      throw new Refused(`${name} holds a production address or credential. Unset it first.`);
    }
  }
}

/** Refuses a Docker that lives on another machine, wherever its address came from. */
export function assertLocalDockerEndpoint(endpoint) {
  if (!/^(npipe:\/\/\/\/\.\/|unix:\/\/)/.test(endpoint)) throw new Refused('Docker points away from this computer.');
}

/** A key counts only if this state's own secret signed it, so a key from anywhere else fails. */
function signedBy(secret, token) {
  const [header, payload, signature] = String(token ?? '').split('.');
  if (!header || !payload || !signature) return false;
  const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
  const actual = Buffer.from(signature, 'base64url');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Refuses saved settings that point anywhere but the fixed loopback ports. Nothing goes unchecked,
 * because Docker reads this file too and its parser is looser than the one that loads it here.
 */
export function assertLocalState(state) {
  const known = ['LOCAL_API_URL', 'LOCAL_APP_URL', 'LOCAL_API_PORT', 'LOCAL_DB_PORT', 'LOCAL_DB_PASSWORD', 'LOCAL_DB_URL',
    'LOCAL_JWT_SECRET', 'LOCAL_ANON_KEY', 'LOCAL_SERVICE_KEY', 'LOCAL_TEST_EMAIL', 'LOCAL_TEST_PASSWORD'];
  if (IS_SALES_GAUNTLET) known.push('LOCAL_REP_EMAIL', 'LOCAL_REP_PASSWORD', 'LOCAL_OTHER_REP_EMAIL', 'LOCAL_OTHER_REP_PASSWORD');
  for (const { key } of ROLE_LOGINS) known.push(`LOCAL_${key}_EMAIL`, `LOCAL_${key}_PASSWORD`);
  if (Object.keys(state).sort().join() !== [...known].sort().join()) {
    throw new Refused('The saved settings hold something the test app did not write.');
  }
  if (state.LOCAL_TEST_EMAIL !== TEST_EMAIL || !/^[0-9a-f]{24}$/.test(state.LOCAL_TEST_PASSWORD)) {
    throw new Refused('The saved test user is not the one this test app generated.');
  }
  if (IS_SALES_GAUNTLET && (state.LOCAL_REP_EMAIL !== REP_EMAIL || state.LOCAL_OTHER_REP_EMAIL !== OTHER_REP_EMAIL
    || !/^[0-9a-f]{24}$/.test(state.LOCAL_REP_PASSWORD) || !/^[0-9a-f]{24}$/.test(state.LOCAL_OTHER_REP_PASSWORD))) {
    throw new Refused('The saved sales test users are not the ones this test app generated.');
  }
  if (ROLE_LOGINS.some(({ key, email }) => state[`LOCAL_${key}_EMAIL`] !== email || !/^[0-9a-f]{24}$/.test(state[`LOCAL_${key}_PASSWORD`]))) {
    throw new Refused('The saved role test users are not the ones this test app generated.');
  }
  if (state.LOCAL_API_URL !== API_URL) throw new Refused('LOCAL_API_URL is not this computer\'s test gateway.');
  if (state.LOCAL_APP_URL !== APP_URL) throw new Refused('LOCAL_APP_URL is not this computer\'s test app.');
  if (state.LOCAL_API_PORT !== String(API_PORT) || state.LOCAL_DB_PORT !== String(DB_PORT)) {
    throw new Refused('The saved ports are not the test app\'s ports.');
  }
  // An exact match: a prefix and suffix check would pass user:x@elsewhere/?a=@127.0.0.1:port.
  if (!/^[0-9a-f]{32}$/.test(state.LOCAL_DB_PASSWORD ?? '')
    || state.LOCAL_DB_URL !== `${DB_URL_PREFIX}${state.LOCAL_DB_PASSWORD}${DB_URL_SUFFIX}`) {
    throw new Refused('LOCAL_DB_URL is not this computer\'s test database.');
  }
  if (!/^[0-9a-f]{64}$/.test(state.LOCAL_JWT_SECRET ?? '')) {
    throw new Refused('LOCAL_JWT_SECRET is not a secret this test app generated.');
  }
  for (const [name, role] of [['LOCAL_ANON_KEY', 'anon'], ['LOCAL_SERVICE_KEY', 'service_role']]) {
    const payload = jwtPayload(state[name]);
    if (payload?.iss !== ISSUER || payload.role !== role || looksLive(state[name]) || !signedBy(state.LOCAL_JWT_SECRET, state[name])) {
      throw new Refused(`${name} is not a key this test app generated.`);
    }
  }
}

export function portIsOpen(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

/**
 * Refuses when something on the app port is not a test app wired to the test gateway.
 * Vite writes the Supabase address into the module it serves, so this reads what the
 * running frontend will really talk to rather than trusting a pid or a port number.
 */
/** Refuses a frontend open beyond this computer. Takes the output of `netstat -ano -p tcp`. */
export function assertAppPortIsLoopback(netstat, port = APP_PORT) {
  const listeners = netstat.split(/\r?\n/).filter((line) => line.includes(`:${port} `) && /LISTENING/.test(line));
  if (listeners.some((line) => !line.trim().split(/\s+/)[1].startsWith('127.0.0.1:'))) {
    throw new Refused(`Port ${port} is open beyond this computer.`);
  }
}

export async function assertFrontendIsOurs(anonKey, {
  isOpen = portIsOpen,
  fetchFn = fetch,
  expectedMapboxToken = '',
} = {}) {
  if (expectedMapboxToken && expectedMapboxToken !== MAP_SWAP_FAKE_MAPBOX_TOKEN) {
    throw new Refused('Only the fixed fake Mapbox token is allowed in the local map-swap proof.');
  }
  if (!(await isOpen(APP_PORT))) return;
  let source = '';
  try {
    // A cold Vite can take this long on its first module. Timing out still refuses.
    const response = await fetchFn(`${APP_URL}/src/lib/db.ts`, { redirect: 'manual', signal: AbortSignal.timeout(60000) });
    source = response.ok ? await response.text() : '';
  } catch {
    source = '';
  }
  let served = {};
  try {
    served = JSON.parse(/import\.meta\.env = (\{.*?\});/.exec(source)?.[1] ?? '{}');
  } catch {
    served = {};
  }
  const ours = served.VITE_SUPABASE_URL === API_URL
    && Boolean(anonKey) && served.VITE_SUPABASE_ANON_KEY === anonKey
    && served.VITE_MAPBOX_TOKEN === expectedMapboxToken
    && !served.VITE_SENTRY_DSN
    && Object.keys(served).filter((key) => key.startsWith('VITE_')).length === 4;
  if (!ours) throw new Refused(`An unknown frontend is running on port ${APP_PORT}. Stop it first.`);
}

/**
 * Refuses a port for a second frontend that is not a plain user port of its own: never the shared
 * copy's port and never one the test stack publishes. Returns it as a number.
 */
export function assertExtraAppPort(port) {
  const number = /^\d{4,5}$/.test(String(port ?? '')) ? Number(port) : NaN;
  if (!(number >= 1024 && number <= 65535) || [5199, 54721, 54722, 5209, 54821, 54822, 5219, 54831, 54832, APP_PORT, API_PORT, DB_PORT].includes(number)) {
    throw new Refused('--port needs a port from 1024 to 65535 outside every test profile\'s reserved ports.');
  }
  return number;
}

export function assertWalkthroughLaneResourcesAreEmpty({ containers, volumes, networks, netstat }) {
  for (const [kind, resources] of [['container', containers], ['volume', volumes], ['network', networks]]) {
    if (resources) throw new Refused(`This walkthrough ${kind} exists but its local credentials are missing. Nothing was changed. Start a new uniquely named checkout to get a fresh lane; the old Docker data is preserved.`);
  }
  for (const port of [APP_PORT, API_PORT, DB_PORT]) {
    if (netstat.split(/\r?\n/).some((line) => line.includes(`:${port} `) && /LISTENING/.test(line))) {
      throw new Refused(`Walkthrough port ${port} is already listening on this computer. (Ports Windows has blocked are not checked; Docker will report those.) Nothing was changed. Start a new uniquely named checkout to get another lane; do not stop another service.`);
    }
  }
}

export function assertFinishedBuild(build, migrations, schemaFingerprint, recoveryCommand = 'node scripts/local-app/app.mjs rebuild') {
  if (!Array.isArray(build?.migrations)) throw new Refused(`The last rebuild did not finish. Run: ${recoveryCommand}`);
  if (build.migrations.join() !== migrations.join()) throw new Refused(`This checkout has different migrations from the test database. Run: ${recoveryCommand}`);
  if (schemaFingerprint && build.schemaFingerprint !== schemaFingerprint) throw new Refused(`The local schema or migration contents changed after this database was built. Run: ${recoveryCommand}`);
  return build;
}

/**
 * Every TCP listener on this computer, IPv4 and IPv6. On Windows `netstat -p tcp` lists only
 * IPv4, so a listener on `[::]` would be missed unless `tcpv6` is read too.
 * `runNetstat(family)` returns that family's `netstat -ano -p <family>` output.
 */
export function allTcpListeners(runNetstat) {
  return ['tcp', 'tcpv6'].map((family) => runNetstat(family)).join('\n');
}

export function assertOwnedApiDbListeners(netstat, gatewayBindings) {
  const listens = [API_PORT, DB_PORT].filter((port) => netstat.split(/\r?\n/).some((line) => line.includes(`:${port} `) && /LISTENING/.test(line)));
  for (const port of listens) {
    // Every real listener must be loopback, whatever address the gateway binding claims.
    assertAppPortIsLoopback(netstat, port);
    if (!gatewayBindings.some((binding) => Number(binding.HostPort) === port && binding.HostIp === '127.0.0.1')) {
      throw new Refused(`Port ${port} has a listener that is not owned by this checkout's local gateway. Nothing was changed.`);
    }
  }
}

/** Same file? Windows paths differ only by capitals (the lane id is built from the lowercased path). */
export function sameComposePath(a, b, platform = process.platform) {
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export function assertWalkthroughGatewayIdentity(container, project, composeFile) {
  const labels = container?.Config?.Labels ?? {};
  if (container?.State?.Running !== true || labels['com.docker.compose.project'] !== project
    || labels['com.docker.compose.service'] !== 'gateway'
    || !sameComposePath(labels['com.docker.compose.project.config_files'] ?? '', composeFile)) {
    throw new Refused('The running gateway identity or checkout does not match this walkthrough lane. Nothing was changed.');
  }
  return Object.values(container.HostConfig?.PortBindings ?? {}).flat();
}

/** Refuses a running gateway that publishes anywhere but loopback. */
export function assertLoopbackBindings(bindings) {
  for (const binding of bindings) {
    if (binding.HostIp !== '127.0.0.1') {
      throw new Refused(`A test-app port is open beyond this computer (${binding.HostIp}:${binding.HostPort}).`);
    }
  }
}
