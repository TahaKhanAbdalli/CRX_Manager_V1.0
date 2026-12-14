// @vitest-environment node
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { Script } from 'node:vm';
import { readFileSync } from 'node:fs';
import handler from '../../api/maps-step0.mjs';
import { createAppViteConfig, mapsProofWorkboxOptions } from '../../vite.config.ts';

const host = 'staging.croprxsolutions.app';
const tilesKey = 'AIza' + 'a'.repeat(35);
const staticKey = 'AIza' + 'b'.repeat(35);
const placesKey = 'AIza' + 'c'.repeat(35);

function run(request, settings = {}) {
  const original = {};
  const environment = {
    VERCEL_TARGET_ENV: 'staging',
    VERCEL_GIT_COMMIT_REF: 'staging',
    CRX_STEP0_GOOGLE_MAP_TILES_KEY: tilesKey,
    CRX_STEP0_GOOGLE_STATIC_MAPS_KEY: staticKey,
    CRX_STEP0_GOOGLE_PLACES_KEY: placesKey,
    ...settings,
  };
  for (const [name, value] of Object.entries(environment)) {
    original[name] = process.env[name];
    process.env[name] = value;
  }

  const result = { headers: {}, status: 0, body: '' };
  try {
    handler({ method: 'GET', headers: { host }, ...request }, {
      setHeader(name, value) { result.headers[name] = value; },
      status(code) { result.status = code; return this; },
      send(body) { result.body = body; },
      end() {},
    });
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  return result;
}

test('exposes no probe or credentials on an off-host, off-branch or non-staging deployment', () => {
  for (const response of [
    run({ headers: { host: 'croprxsolutions.app' } }),
    run({ headers: { host: 'other.vercel.app' } }),
    run({}, { VERCEL_TARGET_ENV: 'production' }),
    run({}, { VERCEL_TARGET_ENV: 'preview' }),
    run({}, { VERCEL_GIT_COMMIT_REF: 'main' }),
  ]) {
    assert.equal(response.status, 404);
    assert.equal(response.body, '');
    assert.equal(response.headers['Cache-Control'], 'private, no-store');
    assert.doesNotMatch(response.headers['Content-Security-Policy'], /googleapis/);
  }
});

function runPlacesScript(page, fetchResponse) {
  const script = page.body.match(/<script nonce="([^"]+)">([\s\S]+)<\/script>/);
  assert.ok(script);
  assert.ok(page.headers['Content-Security-Policy'].includes("'nonce-" + script[1] + "'"));
  const output = { textContent: '' };
  const calls = [];
  let click;
  const button = { disabled: false, addEventListener(_, callback) { click = callback; } };
  new Script(script[2]).runInNewContext({
    document: { querySelector(selector) { return selector === '#places' ? button : output; } },
    crypto: { randomUUID: () => placesSessionToken },
    AbortSignal,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return fetchResponse(calls.length);
    },
  });
  return { click, calls, output };
}

const placesSessionToken = 'a4ea93d1-6250-4bf9-9e58-463b3656a2da';
const placeId = 'TestPublicPlace123';
const placesPrediction = { suggestions: [{ placePrediction: { placeId } }] };

test('Places check uses its own policy and makes one autocomplete and one details request', async () => {
  const query = { places: '1' };
  const staged = run({ query });
  assert.equal(staged.status, 200);
  assert.match(staged.headers['Content-Security-Policy'], /connect-src https:\/\/places\.googleapis\.com;/);
  assert.ok(staged.body.includes('<a href="/">Back to CRX</a>'));
  assert.equal(staged.headers['Cache-Control'], 'private, no-store');
  assert.equal(staged.body.includes(tilesKey) || staged.body.includes(staticKey), false);
  assert.equal(run({ query }, { VERCEL_TARGET_ENV: 'preview' }).status, 404);
  assert.equal(run({ query, headers: { host: 'croprxsolutions.app' } }).status, 404);
  assert.equal(run({ query: { places: ['1', '1'] } }).status, 400);
  assert.equal(run({}).body.includes(placesKey), false);

  const { click, calls, output } = runPlacesScript(staged, (count) => {
    const payload = count === 1 ? placesPrediction : { id: placeId, location: { latitude: 41, longitude: -93 } };
    return { ok: true, status: 200, json: async () => payload };
  });
  await Promise.all([click(), click()]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(JSON.parse(calls[0].options.body).sessionToken, placesSessionToken);
  assert.match(calls[1].url, new RegExp('sessionToken=' + placesSessionToken + '$'));
  assert.equal(calls[1].options.headers['X-Goog-FieldMask'], 'id,location');
  for (const { url, options } of calls) {
    assert.equal(options.headers['X-Goog-Api-Key'], placesKey);
    assert.equal(url.includes(placesKey), false);
  }
  assert.equal(JSON.parse(output.textContent).state, 'passed');
  for (const value of [placesKey, placesSessionToken, placeId]) assert.equal(output.textContent.includes(value), false);
});

test.each([
  [1, 'autocomplete rejected'],
  [2, 'place details rejected'],
])('Places rejection at request %i reports only safe diagnostics', async (rejectedAt, state) => {
  const providerMessage = [placesKey, placesSessionToken, placeId].join(' ');
  const { click, calls, output } = runPlacesScript(run({ query: { places: '1' } }), (count) => {
    if (count !== rejectedAt) return { ok: true, status: 200, json: async () => placesPrediction };
    return {
      ok: false,
      status: 403,
      json: async () => ({
        error: {
          message: providerMessage,
          status: 'PERMISSION_DENIED',
          details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }, { reason: providerMessage }],
        },
      }),
    };
  });
  await click();
  assert.equal(calls.length, rejectedAt);
  assert.deepEqual(JSON.parse(output.textContent), {
    autocompleteRequests: 1,
    detailRequests: rejectedAt - 1,
    autocompleteStatus: rejectedAt === 1 ? 403 : 200,
    ...(rejectedAt === 2 ? { detailStatus: 403 } : {}),
    reasons: ['PERMISSION_DENIED', 'API_KEY_HTTP_REFERRER_BLOCKED'],
    state,
  });
});

test('ties the staging-only policy to the diagnostic page nonce and limits the method', () => {
  const methodRejected = run({ method: 'POST' });
  assert.equal(methodRejected.status, 405);
  assert.equal(methodRejected.headers.Allow, 'GET');

  const result = run({});
  assert.equal(result.status, 200);
  assert.equal(result.headers['Cache-Control'], 'private, no-store');
  assert.equal(result.headers['Content-Type'], 'text/html; charset=utf-8');
  const script = result.body.match(/<script nonce="([^"]+)">([\s\S]+)<\/script>/);
  assert.ok(script);
  assert.ok(result.headers['Content-Security-Policy'].includes("'nonce-" + script[1] + "'"));
  assert.match(result.headers['Content-Security-Policy'], /connect-src https:\/\/tile\.googleapis\.com https:\/\/maps\.googleapis\.com/);
  assert.ok(script[2].includes(tilesKey));
  assert.ok(script[2].includes(staticKey));
  assert.doesNotThrow(() => new Script(script[2]));
  assert.notEqual(run({}).headers['Content-Security-Policy'], result.headers['Content-Security-Policy']);
});

test('excludes malformed configuration from the browser document', () => {
  const malformed = '</script><script>alert(1)</script>';
  const result = run({}, { CRX_STEP0_GOOGLE_MAP_TILES_KEY: malformed });
  assert.ok(!result.body.includes(malformed));
  assert.ok(result.body.includes('"tilesKey":null'));
});

test('returns the drawing outage fixture only on the verified staging route', () => {
  const query = { drawingOutage: '1' };
  assert.equal(run({ query }).status, 503);
  assert.equal(run({ query }).body, '');
  assert.equal(run({ query }).headers['Cache-Control'], 'private, no-store');
  assert.equal(run({ query, method: 'POST' }).status, 405);
  assert.equal(run({ query }, { VERCEL_TARGET_ENV: 'preview' }).status, 404);
  assert.equal(run({ query, headers: { host: 'croprxsolutions.app' } }).status, 404);
  assert.equal(run({ query: { drawingOutage: ['1', '1'] } }).status, 400);
  assert.equal(run({ query: { drawingOutage: ['1', '1'] } }).body, '');
});

test.each([
  ['staging', 'staging', true],
  ['staging', 'codex/test', false],
  ['preview', 'staging', false],
  ['production', 'main', false],
  ['', '', false],
])('limits the proof bundle and shared Google keys to staging builds of staging (%s, %s)', (target, branch, expected) => {
  const environment = {
    VERCEL_TARGET_ENV: target,
    VERCEL_GIT_COMMIT_REF: branch,
    CRX_STEP0_GOOGLE_MAP_TILES_KEY: 'synthetic-tiles',
    CRX_STEP0_GOOGLE_PLACES_KEY: 'synthetic-places',
    CRX_STEP0_GOOGLE_STATIC_MAPS_KEY: 'must-not-be-compiled',
  };
  const config = createAppViteConfig(environment);
  assert.equal(config.plugins.some((plugin) => plugin?.name === 'staging-maps-drawing-proof'), expected);
  const browserKeys = config.plugins.find((plugin) => plugin?.name === 'staging-google-browser-keys');
  assert.equal(browserKeys.apply, 'build');
  assert.deepEqual(browserKeys.config().define, {
    'import.meta.env.VITE_GOOGLE_MAP_TILES_KEY': JSON.stringify(expected ? 'synthetic-tiles' : ''),
    'import.meta.env.VITE_GOOGLE_PLACES_KEY': JSON.stringify(expected ? 'synthetic-places' : ''),
  });
  const workbox = mapsProofWorkboxOptions(environment);
  assert.equal(workbox.globIgnores.includes('api/maps-step0-draw/**'), expected);
  const managesNavigation = workbox.runtimeCaching.find((rule) => rule.options?.cacheName === 'crx-pages').urlPattern;
  const request = { mode: 'navigate' };
  assert.equal(managesNavigation({ request, url: new URL('https://' + host + '/fields') }), true);
  assert.equal(managesNavigation({ request, url: new URL('https://' + host + '/api/maps-step0/other') }), true);
  for (const path of ['/api/maps-step0?places=1', '/api/maps-step0/', '/api/maps-step0-draw/index.html']) {
    assert.equal(managesNavigation({ request, url: new URL('https://' + host + path) }), !expected);
  }
});

test('reserves both proof routes from the normal app rewrite and policy', () => {
  const config = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url), 'utf8'));
  const appHeaders = config.headers.filter((entry) => entry.source === config.rewrites[0].source);
  assert.equal(appHeaders.length, 3);
  for (const rule of [config.rewrites[0], ...appHeaders]) {
    const source = new RegExp('^' + rule.source + '$');
    for (const path of ['/', '/fields', '/maps-step0', '/api/maps-step01', '/api/maps-step0/other', '/api/maps-step0-drawing']) {
      assert.ok(source.test(path), path);
    }
    for (const path of ['/api/maps-step0', '/api/maps-step0/', '/api/maps-step0-draw', '/api/maps-step0-draw/index.html', '/api/maps-step0-draw/assets/worker.js']) {
      assert.ok(!source.test(path), path);
    }
  }
  const drawingHeaders = config.headers.find((entry) => entry.source === '/api/maps-step0-draw/:path*')?.headers;
  assert.ok(drawingHeaders);
  assert.equal(drawingHeaders.find((entry) => entry.key === 'Cache-Control')?.value, 'private, no-store');
  assert.match(drawingHeaders.find((entry) => entry.key === 'Content-Security-Policy')?.value ?? '',
    /worker-src 'self';.*connect-src 'self' https:\/\/basemap\.nationalmap\.gov https:\/\/api\.mapbox\.com;/);
  const policyOf = (entry) => entry.headers.find((header) => header.key === 'Content-Security-Policy')?.value;
  const staging = appHeaders.find((entry) => entry.has);
  const other = appHeaders.find((entry) => entry.missing);
  assert.equal(policyOf(appHeaders.find((entry) => !entry.has && !entry.missing)), undefined);
  assert.deepEqual(staging.has, other.missing);
  const [{ type, value }] = staging.has;
  assert.equal(type, 'host');
  const hostPattern = new RegExp(value);
  assert.equal(hostPattern.test('staging.croprxsolutions.app'), true);
  for (const name of ['croprxsolutions.app', 'preview.vercel.app', 'other-staging.croprxsolutions.app', 'staging.croprxsolutions.app.example']) {
    assert.equal(hostPattern.test(name), false);
  }
  const googleAccess = ' https://tile.googleapis.com https://places.googleapis.com';
  assert.ok(policyOf(staging).includes("connect-src 'self'" + googleAccess));
  assert.equal(policyOf(staging).replace(googleAccess, ''), policyOf(other));
  assert.doesNotMatch(policyOf(other), /tile\.googleapis\.com/);
  assert.doesNotMatch(policyOf(other), /places\.googleapis\.com/);
});

function startBrowserProbe(fetch, Image) {
  const body = run({}).body;
  const source = body.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)?.[1];
  assert.ok(source);
  const status = { textContent: '' };
  const clicks = {};
  const buttons = Object.fromEntries(['tiles', 'static'].map((id) => [id, {
    disabled: false,
    addEventListener(_, callback) { clicks[id] = callback; },
  }]));
  const document = {
    querySelectorAll() { return Object.values(buttons); },
    querySelector(id) {
      if (id === '#status') return status;
      return buttons[id.slice(1)];
    },
  };
  new Script(source).runInNewContext({ document, URL, AbortSignal, fetch, Image });
  return { status, buttons, click(id) { return clicks[id](); } };
}

test('reports safe reasons and omits credential-bearing provider details', async () => {
  let providerResponse = Response.json({
    error: {
      status: 'PERMISSION_DENIED',
      message: 'Provider diagnostic includes ' + staticKey,
      errors: [{ reason: 'keyInvalid' }, { reason: staticKey }],
    },
  }, { status: 403 });
  const probe = startBrowserProbe(async () => providerResponse);
  await probe.click('static');
  const evidence = JSON.parse(probe.status.textContent);
  assert.equal(evidence.status, 403);
  assert.deepEqual(evidence.reasons, ['PERMISSION_DENIED', 'keyInvalid']);
  assert.ok(!probe.status.textContent.includes(staticKey));
  assert.doesNotMatch(probe.status.textContent, /googleapis\.com/);
  providerResponse = new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
  await probe.click('static');
  assert.equal(JSON.parse(probe.status.textContent).state, 'unexpected response type');
});

test('keeps successful Tiles session evidence through a rejected tile without exposing key or session', async () => {
  const session = 'synthetic-session-fixture';
  const denial = () => Response.json({
    error: { status: 'PERMISSION_DENIED', message: session + tilesKey, details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] },
  }, { status: 403 });
  const rejectedSession = startBrowserProbe(async () => denial());
  await rejectedSession.click('tiles');
  assert.equal(JSON.parse(rejectedSession.status.textContent).tileRequests, 0);
  assert.ok(!rejectedSession.status.textContent.includes(tilesKey));

  const calls = [];
  const rejectedTile = startBrowserProbe(async (url, options) => {
    calls.push(url.pathname);
    if (options.method === 'POST') return Response.json({ session });
    assert.equal(url.searchParams.get('session'), session);
    return denial();
  });
  const pending = rejectedTile.click('tiles');
  assert.ok(rejectedTile.buttons.tiles.disabled && rejectedTile.buttons.static.disabled);
  await pending;
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(rejectedTile.status.textContent), {
    check: 'tiles', tileRequests: 1, sessionStatus: 200, tileStatus: 403,
    reasons: ['PERMISSION_DENIED', 'API_KEY_HTTP_REFERRER_BLOCKED'],
  });
  assert.ok(!rejectedTile.status.textContent.includes(session));
  assert.ok(!rejectedTile.status.textContent.includes(tilesKey));
  assert.ok(!rejectedTile.buttons.tiles.disabled && !rejectedTile.buttons.static.disabled);
});

test('reports a second image-only request without marking its bytes browser readable', async () => {
  class ImageFixture {
    naturalWidth = 1280;
    naturalHeight = 1280;
    async decode() { assert.match(this.src, /^https:\/\/maps\.googleapis\.com\//); }
    removeAttribute(name) { if (name === 'src') this.src = ''; }
  }
  const probe = startBrowserProbe(async () => { throw new TypeError('fetch failed'); }, ImageFixture);
  await probe.click('static');
  assert.deepEqual(JSON.parse(probe.status.textContent), {
    check: 'static', imageRequests: 2, browserReadable: false, fetchErrorType: 'TypeError',
    imageOnly: { width: 1280, height: 1280 },
  });
});
