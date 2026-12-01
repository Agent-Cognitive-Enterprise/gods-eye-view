// USGS real-time earthquakes (official, public domain). M4.5+ past day, which
// keeps the early-warning queue free of routine micro-seismicity. Each USGS
// revision (`updated`) is a separate observation of one event key, so a
// magnitude revision or a new PAGER alert is a material update while an
// unchanged re-poll is a duplicate.

export const USGS_FEED_URL =
  'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson';
const MAX_FEATURES = 2000;

/**
 * USGS event types (as slugs: USGS spells them both "quarry blast" and
 * "quarry_blast") that are routine human activity or noise, not warnings.
 */
const USGS_ROUTINE_TYPES = new Set([
  'quarry_blast',
  'quarry',
  'explosion',
  'mining_explosion',
  'chemical_explosion',
  'experimental_explosion',
  'industrial_explosion',
  'anthropogenic_event',
  'sonic_boom',
  'sonicboom',
  'acoustic_noise',
]);

/** Slugs that mean an earthquake, or say nothing else. */
const USGS_EARTHQUAKE_TYPES = new Set(['', 'earthquake', 'eq', 'not_reported']);

/** One GeoJSON feature to a raw observation, or null when unusable. */
export function usgsFeatureToRecord(feature) {
  const p = feature?.properties;
  const [lon, lat, depth] = feature?.geometry?.coordinates ?? [];
  if (!p || typeof feature.id !== 'string' || !Number.isFinite(p.time))
    return null;
  // The feed also carries other seismic sources. Anything that is not routine
  // (a nuclear test, an eruption, a landslide) is kept under its own type, not
  // called an earthquake; a missing or "not reported" type stays an earthquake,
  // as in upstream's earthquakes layer. A routine blast or noise is not a
  // warning, and neither is "not existing" (a detection that was not real):
  // both are dropped. They are not sent as retractions: an official retraction
  // can join, and end, another source's event nearby. So an event first taken
  // in as an earthquake and later retyped that way keeps its last earthquake
  // revision until it ages out.
  const slug = String(p.type ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+|_+$/g, '')
    .slice(0, 48);
  if (USGS_ROUTINE_TYPES.has(slug) || slug === 'not_existing') return null;
  const subtype = USGS_EARTHQUAKE_TYPES.has(slug) ? 'earthquake' : slug;
  const alert = ['green', 'yellow', 'orange', 'red'].includes(p.alert)
    ? p.alert
    : null;
  const parts = [
    Number.isFinite(p.mag)
      ? `Magnitude ${p.mag} ${p.magType ?? ''}`.trim()
      : null,
    Number.isFinite(depth) ? `depth ${Math.round(depth)} km` : null,
    alert ? `PAGER alert ${alert}` : null,
    p.tsunami === 1 ? 'tsunami flag set (see official tsunami centres)' : null,
    p.status ? `status ${p.status}` : null,
  ].filter(Boolean);
  return {
    provider: 'usgs',
    source_item_id: `${feature.id}@${p.updated ?? p.time}`,
    event_key: feature.id,
    publisher: 'U.S. Geological Survey',
    source_type: 'primary_official',
    url: p.url,
    license: 'Public domain (U.S. Government)',
    attribution: 'U.S. Geological Survey Earthquake Hazards Program',
    language: 'en',
    category: 'natural_disaster',
    subtype,
    title: p.title || p.place || feature.id,
    summary: parts.join('; '),
    occurred_at: p.time,
    published_at: p.updated ?? p.time,
    location: {
      lat,
      lon,
      precision: 'point',
      geolocation_status: 'verified',
      place: p.place,
    },
    metrics: {
      magnitude: p.mag,
      alert_level: alert ?? undefined,
      tsunami: p.tsunami === 1,
      felt: p.felt ?? undefined,
      significance: p.sig ?? undefined,
      depth_km: depth,
    },
    status_hint: p.status === 'deleted' ? 'retracted' : null,
  };
}

/** The USGS connector for the feed runner. */
export function usgsConnector({ url = USGS_FEED_URL } = {}) {
  return {
    id: 'usgs-earthquakes',
    provider: 'usgs',
    url,
    intervalMs: 60_000,
    // The feed regenerates every minute; nothing new in 6 h at M4.5+ is unusual.
    staleAfterMs: 6 * 3600_000,
    license: 'Public domain (U.S. Government)',
    attribution: 'U.S. Geological Survey',
    async poll({ fetchJson }) {
      const { body, notModified } = await fetchJson(url, {
        maxBytes: 8 * 1024 * 1024,
      });
      if (notModified) return { records: [], notModified: true };
      if (!Array.isArray(body?.features))
        throw new Error('malformed USGS GeoJSON');
      const records = body.features
        .slice(0, MAX_FEATURES)
        .map(usgsFeatureToRecord)
        .filter(Boolean);
      return {
        records,
        latestObservationAt: Math.max(0, ...records.map((r) => r.published_at)),
      };
    },
  };
}
