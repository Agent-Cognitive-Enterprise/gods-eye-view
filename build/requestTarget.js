/**
 * Refuses request targets a route could not parse (fork addition).
 *
 * Routes parse `req.url` with `new URL(req.url, base)`, many of them in async
 * middleware, where a throw is an unhandled rejection and ends the process. A
 * mounted route gets the target without its mount path, so `/api/wind//`
 * reaches it as `//`, which is a URL with an empty host and does not parse.
 * Connect itself throws on some targets before its first middleware, and
 * Vite's own upgrade listener on others, so this runs ahead of both.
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

/** Puts the check ahead of a server's middleware and its upgrade listeners. */
export function guardRequestTargets({ middlewares, httpServer }) {
  const handle = middlewares.handle;
  middlewares.handle = function guardedHandle(req, res, next) {
    if (isParsableTarget(req.url)) return handle.call(this, req, res, next);
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request target.');
  };
  httpServer?.prependListener('upgrade', (req, socket) => {
    if (req.url !== '*' && isParsableTarget(req.url)) return;
    // The other listeners still run: leave them nothing to parse or accept.
    req.url = '/';
    delete req.headers['sec-websocket-protocol'];
    socket.on('error', () => {});
    socket.destroy();
  });
}

/** Vite plugin applying the check on the dev and preview servers. */
export function requestTargetPlugin() {
  return {
    name: 'request-target',
    enforce: 'pre',
    configureServer: guardRequestTargets,
    configurePreviewServer: guardRequestTargets,
  };
}
