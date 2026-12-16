import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { createServer } from 'vite';
import { hostCheckPlugin } from '../../build/allowedHosts.js';
import {
  isInvalidateMessage,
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

test("only a well-formed message of Vite's client is passed on", () => {
  const message = (data, event = 'vite:invalidate', type = 'custom') =>
    JSON.stringify({ type, event, data });
  assert.equal(isInvalidateMessage(message({ path: '/a.js' })), true);
  for (const raw of [
    '',
    'null',
    '{',
    '[]',
    message(null),
    message({}),
    message({ path: 1 }),
    message({ path: '/a.js', message: {} }),
    message({ path: '/a.js', firstInvalidatedBy: [] }),
    message(null, 'vite:invoke'),
    message({ id: 'send:1', name: 'fetchModule', data: [] }, 'vite:invoke'),
  ])
    assert.equal(isInvalidateMessage(raw), false, raw);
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
    const send = (target, headers = '', body = '') =>
      new Promise((resolve, reject) => {
        let answer = '';
        const socket = net.connect(port, '127.0.0.1', () =>
          socket.write(
            `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${headers || 'Connection: close\r\n'}\r\n${body}`,
            'latin1',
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
    const open = (protocol) =>
      new Promise((resolve, reject) => {
        const client = new WebSocket(
          `ws://127.0.0.1:${port}/?token=${server.config.webSocketToken}`,
          protocol,
        );
        client.onopen = () => resolve(client);
        client.onerror = () => reject(new Error(`no ${protocol} connection`));
      });
    const closed = (client) =>
      new Promise(
        (resolve) => (client.onclose = (event) => resolve(event.code)),
      );
    assert.equal(await closed(await open('vite-ping')), 1000);
    // Frames the WebSocket parser refuses, sent with the handshake.
    const handshake =
      'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: ';
    for (const protocol of ['vite-ping', 'vite-hmr'])
      assert.equal(
        await send('/', `${handshake}${protocol}\r\n`, '\xff\xff\xff\xff'),
        '101',
        protocol,
      );
    const reached = [];
    server.ws.on('vite:invoke', (data) => reached.push(data));
    server.ws.on('vite:invalidate', (data) => reached.push(data.path));
    const hmr = await open('vite-hmr');
    for (const event of ['vite:invoke', 'vite:invalidate'])
      for (const data of [null, {}])
        hmr.send(JSON.stringify({ type: 'custom', event, data }));
    hmr.send(
      JSON.stringify({
        type: 'custom',
        event: 'vite:invalidate',
        data: { path: '/none.js' },
      }),
    );
    for (let i = 0; i < 100 && !reached.length; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(reached, ['/none.js']);
    hmr.close();
    assert.deepEqual(failures, []);
  } finally {
    await server.close();
  }
});
