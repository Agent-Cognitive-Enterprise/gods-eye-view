// Fork: an isolated (staging) server answers track lookups itself and never
// reaches OpenSky; a normal server keeps upstream's track backfill as it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { isolatedTrackRefusal } from './isolation.js';
import { localProviderPlugins } from './local.js';
import { makeFixtureRoot } from '../../src/tooling/fixtureRoot.mjs';

const nominatimStorageDir = await makeFixtureRoot('gev-isolated-tracks-');
test.after(() => rm(nominatimStorageDir, { recursive: true, force: true }));

/** Mount `plugins` the way Vite does and return the ordered [path, handler] list. */
function mounted(plugins, hook = 'configureServer') {
  const uses = [];
  const middlewares = {
    use(route, handler) {
      if (typeof route === 'function') uses.push(['', route]);
      else uses.push([route, handler]);
    },
  };
  for (const plugin of plugins) plugin[hook]?.({ middlewares });
  return uses;
}

function fakeResponse() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.setHeader = (name, value) => (res.headers[name.toLowerCase()] = value);
  res.end = (body) => (res.body = body);
  return res;
}

test('the refusal answers 404, as "no history", in dev and preview', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', () => {
    throw Error('a staging server must not call out');
  });
  for (const hook of ['configureServer', 'configurePreviewServer']) {
    const uses = mounted([isolatedTrackRefusal()], hook);
    assert.deepEqual(
      uses.map(([route]) => route),
      ['/api/flights/track'],
    );
    const res = fakeResponse();
    await uses[0][1]({ url: '/?icao24=abcdef' }, res, () =>
      assert.fail('handled, not passed on'),
    );
    assert.equal(res.statusCode, 404);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(JSON.parse(res.body).error, /staging/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

/** The plugin list as an isolated or normal server builds it. */
function pluginNames(isolated) {
  return providerPlugins(isolated).map((p) => p.name);
}

function providerPlugins(isolated) {
  const saved = process.env.GEV_ISOLATED_INSTANCE;
  // exitWithLauncher is a no-op once marked; a test process has no launcher.
  const marker = Symbol.for('gev.isolation.exitWithLauncher');
  const hadMarker = process[marker];
  process[marker] = true;
  try {
    if (isolated) process.env.GEV_ISOLATED_INSTANCE = '1';
    else delete process.env.GEV_ISOLATED_INSTANCE;
    return localProviderPlugins({ nominatimStorageDir });
  } finally {
    if (saved === undefined) delete process.env.GEV_ISOLATED_INSTANCE;
    else process.env.GEV_ISOLATED_INSTANCE = saved;
    if (hadMarker === undefined) delete process[marker];
    else process[marker] = hadMarker;
  }
}

test('an isolated server mounts the refusal ahead of the track backfill', (t) => {
  t.mock.method(globalThis, 'fetch', () => {
    throw Error('construction must not fetch');
  });
  const isolated = pluginNames(true);
  const refusal = isolated.indexOf('isolated-track-refusal');
  const backfill = isolated.indexOf('track-backfill-proxies');
  assert.ok(refusal >= 0, 'refusal mounted');
  assert.ok(backfill > refusal, 'refusal answers first');
  assert.equal(isolated.includes('opensky-proxy'), false);

  // Vite runs the hooks in plugin order unless one sets `enforce`; mounted in
  // that order, the first track handler is the refusal, and nothing goes out.
  const pair = providerPlugins(true).filter((p) =>
    ['isolated-track-refusal', 'track-backfill-proxies'].includes(p.name),
  );
  for (const plugin of pair) assert.equal(plugin.enforce, undefined);
  for (const hook of ['configureServer', 'configurePreviewServer']) {
    const first = mounted(pair, hook).find(
      ([route]) => route === '/api/flights/track',
    );
    const res = fakeResponse();
    first[1]({ url: '/?icao24=abcdef' }, res, () => assert.fail('handled'));
    assert.equal(res.statusCode, 404);
  }

  const normal = pluginNames(false);
  assert.equal(normal.includes('isolated-track-refusal'), false);
  assert.ok(normal.includes('track-backfill-proxies'));
});
