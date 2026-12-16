/**
 * Refuses request targets a route could not parse (fork addition).
 *
 * Routes parse `req.url` with `new URL(req.url, base)`, many of them in async
 * middleware, where a throw is an unhandled rejection and ends the process. A
 * mounted route gets the target without its mount path, so `/api/wind//`
 * reaches it as `//`, which is a URL with an empty host and does not parse.
 */

// A run of slashes starts a host when a mount path ends just before it.
const HOST_AFTER_SLASHES = /[\\/]{2,}([^\\/]*)/g;

const parses = (target) => URL.canParse(target, 'http://localhost');

/**
 * Whether the target parses, whole and from every point a mount may cut it.
 *
 * @param {string|undefined} target
 * @returns {boolean}
 */
export function isParsableTarget(target) {
  const text = target || '/';
  if (!parses(text)) return false;
  const path = text.split(/[?#]/, 1)[0];
  for (const [, host] of path.matchAll(HOST_AFTER_SLASHES))
    if (!parses(`//${host}`)) return false;
  return true;
}

/** Vite plugin answering 400 to such targets, on the dev and preview servers. */
export function requestTargetPlugin() {
  const guard = (req, res, next) => {
    if (isParsableTarget(req.url)) return next();
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request target.');
  };
  return {
    name: 'request-target',
    enforce: 'pre',
    configureServer(server) {
      server.middlewares.use(guard);
    },
    configurePreviewServer(server) {
      server.middlewares.use(guard);
    },
  };
}
