import { createHash } from 'node:crypto';

/**
 * Refuses requests that would end the server process (fork addition).
 *
 * Routes parse `req.url` with `new URL(req.url, base)`, many of them in async
 * middleware, where a throw is an unhandled rejection and ends the process. A
 * mounted route gets the target without its mount path, so `/api/wind//`
 * reaches it as `//`, which is a URL with an empty host and does not parse.
 * Connect itself throws on some targets before its first middleware, and
 * Vite's own upgrade listener on others, so this runs ahead of both. Its live
 * reload socket also throws on malformed frames and messages.
 */

// A run of slashes starts a host when a mount path ends just before it.
const HOST_AFTER_SLASHES = /\/{2,}([^/]*)/g;

const parses = (target) => URL.canParse(target, 'http://localhost');

/**
 * Whether the target is a path (or `*`) that parses, whole and from every
 * point a mount may cut it. Browsers send neither a fragment nor a backslash
 * in a path, and only a proxy is sent an absolute URL; each of them makes
 * Connect and a route read the target differently.
 *
 * @param {string|undefined} target
 * @returns {boolean}
 */
export function isParsableTarget(target) {
  const text = target || '/';
  if (text === '*') return true;
  if (text[0] !== '/' || text.includes('#') || !parses(text)) return false;
  const path = text.split('?', 1)[0];
  if (path.includes('\\')) return false;
  for (const [, host] of path.matchAll(HOST_AFTER_SLASHES))
    if (!parses(`//${host}`)) return false;
  return true;
}

/** Puts the check ahead of everything a server's middleware does. */
export function guardRequestTargets({ middlewares }) {
  const handle = middlewares.handle;
  middlewares.handle = function guardedHandle(req, res, next) {
    if (isParsableTarget(req.url)) return handle.call(this, req, res, next);
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request target.');
  };
}

const CLOSE_FRAME = Buffer.from([0x88, 0x02, 0x03, 0xe8]); // 1000, normal

/**
 * Accepts and closes a `vite-ping` socket, how a page learns that the server is
 * back. Vite's answer has no error listener, so a bad frame would be fatal.
 */
function answerPing(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!/^[+/0-9A-Za-z]{22}==$/.test(key ?? '')) return socket.destroy();
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
      `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n` +
      'Sec-WebSocket-Protocol: vite-ping\r\n\r\n',
  );
  socket.end(CLOSE_FRAME);
  socket.setTimeout(5000, () => socket.destroy());
  socket.resume();
}

const optionalText = (value) =>
  value === undefined || typeof value === 'string';

/** Whether a page's message is the one Vite's client sends and Vite can read. */
export function isInvalidateMessage(raw) {
  try {
    const { type, event, data } = JSON.parse(String(raw));
    return (
      type === 'custom' &&
      event === 'vite:invalidate' &&
      typeof data.path === 'string' &&
      optionalText(data.message) &&
      optionalText(data.firstInvalidatedBy)
    );
  } catch {
    return false;
  }
}

/** Puts checks ahead of the dev server's live reload socket. */
export function guardLiveReload({ httpServer, ws }) {
  httpServer?.prependListener('upgrade', (req, socket) => {
    const ping = req.headers['sec-websocket-protocol'] === 'vite-ping';
    const bad = req.url === '*' || !isParsableTarget(req.url);
    if (!bad && !ping) return;
    // The other listeners still run: leave them nothing to parse or accept.
    req.url = '/';
    delete req.headers['sec-websocket-protocol'];
    socket.on('error', () => {});
    if (bad) socket.destroy();
    else answerPing(req, socket);
  });
  ws.on('connection', (socket) => {
    const listeners = socket.listeners('message');
    socket.removeAllListeners('message');
    socket.on('message', (raw, ...rest) => {
      if (isInvalidateMessage(raw))
        for (const listener of listeners) listener.call(socket, raw, ...rest);
    });
  });
}

/** Vite plugin applying the checks on the dev and preview servers. */
export function requestTargetPlugin() {
  return {
    name: 'request-target',
    enforce: 'pre',
    configureServer(server) {
      guardRequestTargets(server);
      guardLiveReload(server);
    },
    configurePreviewServer: guardRequestTargets,
  };
}
