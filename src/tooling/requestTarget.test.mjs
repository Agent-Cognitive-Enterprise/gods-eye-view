import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { createServer } from 'vite';
import { hostCheckPlugin } from '../../build/allowedHosts.js';
import {
  isParsableTarget,
  requestTargetPlugin,
} from '../../build/requestTarget.js';
import { createBrowserViteConfig } from '../../build/vite.js';

const REFUSED = [
  '//',
  '///',
  '//?a=1',
  'http://',
  'http:///api/route',
  'http://[/',
  'a://[/',
  '/api/route//',
  '/api/route//?a=1',
  '/api/route/\\',
  '/api/route\\[#',
  '/api/route\\[?a=#',
  '/api/route//[',
  '/api/route//host:99999/x',
  '/api/a//ok/b//%',
];
const ACCEPTED = [
  undefined,
  '/',
  '*',
  '/src/main.js?t=1',
  '/@fs/C:/Users/a/b.js',
  '/@fs//server/share/a.js',
  '/@id/__x00__virtual:x',
  '/api/tiles/https://example.com/a/b.png',
  '/api/image?url=https://example.com//&b=//',
  '/api/x?u=//[\\',
  '/%E0%A4%A',
];

test('targets a route could not parse are refused, ordinary ones are not', () => {
  for (const target of REFUSED)
    assert.equal(isParsableTarget(target), false, target);
  for (const target of ACCEPTED)
    assert.equal(isParsableTarget(target), true, String(target));
});

test('every target that passes parses wherever a mount may cut it', () => {
  const parts = ['/', '//', '\\', 'a', ':', '[', '%', '@', '99999', '.'];
  parts.push('?', '#');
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

test('a long target is checked quickly', () => {
  const started = performance.now();
  isParsableTarget(`/${'/a'.repeat(4000)}${'//a'.repeat(4000)}`);
  assert.ok(performance.now() - started < 500);
});

test('the browser config includes the guard after the Host check', () => {
  const names = createBrowserViteConfig()
    .plugins.flat(Infinity)
    .map((plugin) => plugin?.name);
  assert.equal(
    names.indexOf('request-target'),
    names.indexOf('host-check') + 1,
  );
});

test('a Vite server refuses them over a socket and still connects its client', async () => {
  const failures = [];
  const server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [
      hostCheckPlugin(),
      requestTargetPlugin(),
      {
        name: 'route',
        configureServer({ middlewares }) {
          // Parses as the app's routes do; a throw is recorded, not fatal.
          middlewares.use('/api/route', (req, res) => {
            try {
              new URL(req.url, 'http://localhost');
            } catch {
              failures.push(req.url);
            }
            res.end('ok');
          });
        },
      },
    ],
  });
  try {
    await server.listen();
    const { port } = server.httpServer.address();
    const send = (target, headers = '') =>
      new Promise((resolve, reject) => {
        let answer = '';
        const socket = net.connect(port, '127.0.0.1', () =>
          socket.write(
            `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${headers || 'Connection: close\r\n'}\r\n`,
          ),
        );
        socket.setTimeout(10_000, () => socket.destroy(new Error('timeout')));
        socket.on('data', (data) => {
          answer += data;
          if (answer.length > 12) socket.destroy();
        });
        socket.on('error', (error) =>
          error.code === 'ECONNRESET' ? resolve('') : reject(error),
        );
        socket.on('close', () => resolve(answer.slice(9, 12)));
      });
    for (const target of REFUSED)
      assert.equal(await send(target), '400', target);
    assert.equal(await send('/api/route/https://example.com/a?u=//'), '200');
    const upgrade = 'Connection: Upgrade\r\nUpgrade: x\r\n';
    for (const target of ['*%', '*[', '*:a', '*', '//', 'http://[/'])
      assert.equal(await send(target, upgrade), '', target);
    const hmr = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${server.config.webSocketToken}`,
      'vite-hmr',
    );
    await new Promise((resolve, reject) => {
      hmr.onopen = resolve;
      hmr.onerror = () => reject(new Error('the client could not connect'));
    });
    hmr.close();
    assert.deepEqual(failures, []);
  } finally {
    await server.close();
  }
});
