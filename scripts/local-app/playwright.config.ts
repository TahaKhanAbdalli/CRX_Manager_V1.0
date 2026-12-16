import { defineConfig, devices } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_URL, IS_SALES_GAUNTLET, ROLE_LOGINS, STATE_FOLDER, assertCleanEnvironment, assertFrontendIsOurs, assertLocalState, testResultsDir } from './target.mjs';

// Separate from the staging config on purpose: this one can only ever reach this computer.
const here = fileURLToPath(new URL('.', import.meta.url));
const MAP_SWAP_FAKE_MAPBOX_TOKEN = 'pk.test-not-a-real-token';
const expectedMapboxToken = process.env.CRX_MAP_SWAP_FAKE_MAPBOX_TOKEN ?? '';
if (expectedMapboxToken && expectedMapboxToken !== MAP_SWAP_FAKE_MAPBOX_TOKEN) {
  throw new Error('LOCAL_APP_REFUSED: Only the fixed fake Mapbox token is allowed in this proof.');
}
const runId = process.env.CRX_LOCAL_APP_TEST_RUN;
if (runId && !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}$/.test(runId)) {
  throw new Error('Invalid walkthrough test run ID.');
}
const resultsRoot = testResultsDir(resolve(here, '..', '..'));
const outputDir = runId ? resolve(resultsRoot, runId) : resultsRoot;
const state = Object.fromEntries(
  readFileSync(resolve(here, STATE_FOLDER, 'local.env'), 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }),
);
assertCleanEnvironment();
assertLocalState(state);
await assertFrontendIsOurs(state.LOCAL_ANON_KEY, { expectedMapboxToken });
process.env.LOCAL_TEST_EMAIL = state.LOCAL_TEST_EMAIL;
process.env.LOCAL_TEST_PASSWORD = state.LOCAL_TEST_PASSWORD;
if (IS_SALES_GAUNTLET) {
  process.env.LOCAL_REP_EMAIL = state.LOCAL_REP_EMAIL;
  process.env.LOCAL_REP_PASSWORD = state.LOCAL_REP_PASSWORD;
  process.env.LOCAL_OTHER_REP_EMAIL = state.LOCAL_OTHER_REP_EMAIL;
  process.env.LOCAL_OTHER_REP_PASSWORD = state.LOCAL_OTHER_REP_PASSWORD;
}
// The per-role logins (rep, applicator, driver, office) for specs that sign in as that role.
for (const { key } of ROLE_LOGINS) {
  process.env[`LOCAL_${key}_EMAIL`] = state[`LOCAL_${key}_EMAIL`];
  process.env[`LOCAL_${key}_PASSWORD`] = state[`LOCAL_${key}_PASSWORD`];
}

export default defineConfig({
  testDir: './e2e',
  ...(IS_SALES_GAUNTLET ? { testMatch: 'chemical-sales.spec.ts' } : { testIgnore: '**/chemical-sales.spec.ts' }),
  outputDir,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: runId ? [['list'], ['json', { outputFile: resolve(here, outputDir, 'playwright.json') }]] : 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: APP_URL,
    actionTimeout: 15_000,
    screenshot: 'only-on-failure',
    // A dead proxy for everything but this computer, so a stray request cannot leave, IP addresses included.
    proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' },
    launchOptions: { args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] },
  },
  webServer: {
    command: `node scripts/local-app/${IS_SALES_GAUNTLET ? 'sales' : 'app'}.mjs frontend`,
    cwd: resolve(here, '..', '..'),
    url: APP_URL,
    // assertFrontendIsOurs above already refused anything that is not this test app.
    reuseExistingServer: !IS_SALES_GAUNTLET,
    timeout: 120000,
  },
});
