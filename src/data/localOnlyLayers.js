/**
 * Local-only layers are registered like any other but never enter share
 * links or stored layer state: what they hold belongs to this machine (a
 * receiver) or this session (voice search results).
 */
export const LOCAL_ONLY_LAYER_METADATA = Object.freeze([
  Object.freeze({ id: 'local-adsb', disposition: 'local-only' }),
  // Fork: aggregate air/sea traffic, remembered per browser, not in links.
  Object.freeze({ id: 'air-traffic', disposition: 'local-only' }),
  Object.freeze({ id: 'sea-traffic', disposition: 'local-only' }),
  Object.freeze({ id: 'warning-areas', disposition: 'local-only' }),
  Object.freeze({ id: 'traffic-anomalies', disposition: 'local-only' }),
  Object.freeze({ id: 'gnss-ship-regions', disposition: 'local-only' }),
  // Fork: banking-access disruptions, remembered per browser, not in links.
  Object.freeze({ id: 'banking-access', disposition: 'local-only' }),
  Object.freeze({ id: 'osm-places', disposition: 'local-only' }),
]);
