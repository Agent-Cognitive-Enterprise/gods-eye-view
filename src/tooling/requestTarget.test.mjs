import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isParsableTarget,
  requestTargetPlugin,
} from '../../build/requestTarget.js';
import { createBrowserViteConfig } from '../../build/vite.js';

test('targets a route could not parse are refused', () => {
  for (const target of [
    '//',
    '///',
    '//?a=1',
    'http://',
    '/api/wind//',
    '/api/wind//?a=1',
    '/api/wind/\\',
    '/api/wind//[',
    '/api/wind//host:99999/x',
    '/api/a//ok/b//%',
  ])
    assert.equal(isParsableTarget(target), false, target);
});

test('ordinary targets pass, URLs in a path or query included', () => {
  for (const target of [
    undefined,
    '/',
    '*',
    '/src/main.js?t=1',
    '/@fs/C:/Users/a/b.js',
    '/@id/__x00__virtual:x',
    '/api/tiles/https://example.com/a/b.png',
    '/api/image?url=https://example.com//&b=//',
    '/api/x?u=//[',
    '/%E0%A4%A',
  ])
    assert.equal(isParsableTarget(target), true, String(target));
});

test('every target that passes parses wherever a mount may cut it', () => {
  const parts = ['/', '//', '\\', 'a', ':', '[', '%', '@', '99999', '.', '?'];
  for (const a of parts)
    for (const b of parts)
      for (const c of parts)
        for (const d of parts) {
          const target = `/${a}${b}${c}${d}`;
          if (!isParsableTarget(target)) continue;
          const end = target.search(/\?|$/);
          for (let i = 0; i < end; i += 1)
            if (target[i] === '/')
              assert.ok(
                URL.canParse(target.slice(i), 'http://localhost'),
                `${target} cut at ${i}`,
              );
        }
});

test('a long run of slashes is checked quickly', () => {
  const started = performance.now();
  isParsableTarget(`/${'/a'.repeat(4000)}${'//a'.repeat(4000)}`);
  assert.ok(performance.now() - started < 500);
});

test('both servers answer 400 and the browser config includes the guard', () => {
  for (const hook of ['configureServer', 'configurePreviewServer']) {
    let guard;
    requestTargetPlugin()[hook]({
      middlewares: { use: (fn) => (guard = fn) },
    });
    const res = {
      writeHead: (status) => (res.status = status),
      end: () => {},
    };
    let passed = false;
    guard({ url: '//' }, res, () => (passed = true));
    assert.deepEqual([res.status, passed], [400, false]);
    guard({ url: '/' }, res, () => (passed = true));
    assert.equal(passed, true);
  }
  const names = createBrowserViteConfig()
    .plugins.flat(Infinity)
    .map((plugin) => plugin?.name);
  assert.ok(names.indexOf('request-target') > names.indexOf('host-check'));
  assert.ok(names.includes('panel-build'));
});
