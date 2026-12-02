import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntelEngine } from './engine.js';
import { createMemoryIntelStore } from './memoryStore.js';

const T0 = Date.parse('2026-10-29T00:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

function harness(start = T0) {
  let clock = start;
  const store = createMemoryIntelStore();
  const engine = createIntelEngine({ store, now: () => clock });
  return {
    store,
    engine,
    at: (ms) => {
      clock = ms;
    },
    now: () => clock,
  };
}

const quake = (overrides = {}) => ({
  provider: 'usgs',
  source_item_id: 'us7000abcd',
  event_key: 'us7000abcd',
  publisher: 'USGS',
  source_type: 'primary_official',
  url: 'https://earthquake.usgs.gov/earthquakes/eventpage/us7000abcd',
  category: 'natural_disaster',
  subtype: 'earthquake',
  title: 'M 6.4 - 20 km S of Example',
  occurred_at: T0 - 10 * MIN,
  published_at: T0 - 5 * MIN,
  location: { lat: 38.1, lon: 142.5, precision: 'point' },
  metrics: { magnitude: 6.4, alert_level: 'yellow' },
  ...overrides,
});

const unrest = (n, overrides = {}) => ({
  provider: 'fixture',
  source_item_id: `article-${n}`,
  publisher: `Outlet ${n}`,
  source_type: 'secondary_reporting',
  url: `https://news${n}.example/article`,
  category: 'civil_unrest',
  subtype: 'large_demonstration',
  title: 'Thousands march on parliament in Example City over fuel prices',
  summary: 'Protesters gathered outside parliament demanding fuel subsidies.',
  published_at: T0 - 20 * MIN,
  location: { lat: 44.81, lon: 20.46, precision: 'city' },
  entities: ['parliament', 'example city'],
  ...overrides,
});

test('A01 baseline: one official quake becomes one officially reported event', () => {
  const { engine } = harness();
  const [result] = engine.ingest([quake()]);
  assert.equal(result.status, 'new_event');
  const [event] = engine.activeEvents();
  assert.equal(event.verification, 'officially_reported');
  assert.equal(event.lifecycle, 'active');
  assert.equal(event.camera_eligible, true);
  assert.ok(event.confidence >= 0.85);
});

test('A05: five syndicated copies of one wire report are one lineage', () => {
  const { engine } = harness();
  const wire = unrest(0, {
    publisher: 'Wire Agency',
    url: 'https://wire.example/story-1',
  });
  const copies = [1, 2, 3, 4, 5].map((n) =>
    unrest(n, {
      summary:
        n % 2
          ? wire.summary
          : 'Protesters gathered outside parliament demanding fuel subsidies today.',
      derived_from: n === 1 ? 'https://wire.example/story-1' : undefined,
      published_at: T0 - 10 * MIN + n * MIN,
    }),
  );
  engine.ingest([wire]);
  const results = engine.ingest(copies);
  assert.ok(
    results.every((r) => r.status !== 'new_event'),
    JSON.stringify(results),
  );
  const events = engine.activeEvents();
  assert.equal(events.length, 1);
  assert.equal(
    events[0].lineages.length,
    1,
    'copies must not count as corroboration',
  );
  assert.equal(events[0].verification, 'unverified');
});

test('A06: the same article republished every minute changes nothing', () => {
  const h = harness();
  h.engine.ingest([unrest(1)]);
  const before = h.engine.activeEvents()[0];
  for (let i = 1; i <= 30; i++) {
    h.at(T0 + i * MIN);
    const [result] = h.engine.ingest([
      unrest(1, { source_item_id: `repost-${i}` }),
    ]);
    assert.equal(result.status, 'duplicate');
  }
  const after = h.engine.activeEvents()[0];
  assert.equal(after.event_id, before.event_id);
  assert.equal(after.revision, before.revision);
  assert.equal(
    after.last_meaningful_update_at,
    before.last_meaningful_update_at,
  );
  assert.equal(after.duplicate_count, 30);
  assert.equal(after.expires_at, before.expires_at, 'TTL must not be renewed');
});

test('A07: a material development revises and reactivates with history kept', () => {
  const h = harness();
  h.engine.ingest([quake()]);
  const id = h.engine.activeEvents()[0].event_id;
  // Two hours later the quake is past its one-hour focus window.
  h.at(T0 + 2 * HOUR);
  assert.equal(h.engine.getEvent(id).camera_eligible, false);
  const [update] = h.engine.ingest([
    quake({
      source_item_id: 'us7000abcd-v2',
      published_at: T0 + 2 * HOUR - MIN,
      metrics: { magnitude: 6.9, alert_level: 'orange', tsunami: true },
    }),
  ]);
  assert.equal(update.status, 'material_update');
  assert.deepEqual(
    [...update.reasons].sort(),
    ['alert_level_changed', 'magnitude_revised', 'tsunami_flag'].sort(),
  );
  const event = h.engine.getEvent(id);
  assert.equal(event.revision, 2);
  assert.equal(event.camera_eligible, true);
  assert.equal(event.metrics.magnitude, 6.9);
  assert.equal(h.store.revisions(id).length, 2);
});

test('A07: an evacuation order becomes a linked consequence event', () => {
  const { engine } = harness();
  engine.ingest([quake()]);
  const [child] = engine.ingest([
    {
      provider: 'fixture',
      source_item_id: 'evac-1',
      publisher: 'Civil Defence',
      source_type: 'primary_official',
      category: 'natural_disaster',
      subtype: 'evacuation_order',
      title: 'Evacuation ordered for coastal Example after M6.4 earthquake',
      published_at: T0 - MIN,
      location: { lat: 38.2, lon: 142.4, precision: 'city' },
      entities: ['example'],
    },
  ]);
  assert.equal(child.status, 'linked_child');
  const parent = engine.getEvent(child.parent_event_id);
  assert.deepEqual(parent.links, [
    { event_id: child.event_id, relation: 'has_consequence' },
  ]);
});

test('two separate protests in one city stay separate events', () => {
  const { engine } = harness();
  engine.ingest([
    unrest(1),
    unrest(2, {
      title: 'Dock workers strike closes Example City port terminals',
      summary: 'Container traffic halted as port unions walk out.',
      entities: ['port', 'dock workers'],
      subtype: 'strike',
      location: { lat: 44.83, lon: 20.42, precision: 'city' },
    }),
  ]);
  assert.equal(engine.activeEvents().length, 2);
});

test('an independent second source corroborates', () => {
  const { engine } = harness();
  engine.ingest([unrest(1)]);
  const [result] = engine.ingest([
    unrest(2, {
      title: 'Police estimate 20,000 at Example City parliament fuel protest',
      summary: 'Demonstrators blocked the boulevard outside parliament.',
      publisher: 'Local Radio',
      source_type: 'eyewitness',
      metrics: { affected: 20000 },
    }),
  ]);
  assert.equal(result.status, 'material_update');
  assert.ok(result.reasons.includes('new_independent_source'));
  const [event] = engine.activeEvents();
  assert.equal(event.verification, 'corroborated');
  assert.equal(event.lineages.length, 2);
});

test('A10: a sensational single-source story cannot reach critical', () => {
  const { engine } = harness();
  engine.ingest([
    unrest(1, {
      category: 'armed_conflict',
      subtype: 'shelling',
      title: 'Massive strikes reported, thousands feared dead',
      metrics: { deaths: 5000, severity_hint: 99 },
      status_hint: 'evacuation',
    }),
  ]);
  const [event] = engine.activeEvents();
  assert.equal(event.verification, 'unverified');
  assert.ok(event.attention_score < 95, `score ${event.attention_score}`);
  assert.equal(event.critical_qualified, false);
});

test('A12: a marker fades over its final quarter, then archives and stays queryable', () => {
  const h = harness();
  h.engine.ingest([unrest(1)]);
  const id = h.engine.activeEvents()[0].event_id;
  const start = T0 - 20 * MIN; // last meaningful update = publication time
  h.at(start + 17 * HOUR); // 24 h TTL: fading starts at 18 h
  assert.equal(h.engine.getEvent(id).lifecycle, 'cooling');
  h.at(start + 21 * HOUR);
  const fading = h.engine.getEvent(id);
  assert.equal(fading.lifecycle, 'fading');
  assert.ok(
    fading.opacity > 0.4 && fading.opacity < 0.6,
    String(fading.opacity),
  );
  h.at(start + 24 * HOUR);
  assert.equal(h.engine.getEvent(id).lifecycle, 'archived');
  assert.equal(h.engine.activeEvents().length, 0);
  assert.equal(h.store.listEvents({ category: 'civil_unrest' }).length, 1);
});

test('an old incident arriving now is archived, not presented as new', () => {
  const { engine } = harness();
  engine.ingest([
    unrest(1, { published_at: undefined, occurred_at: T0 - 120 * 24 * HOUR }),
  ]);
  assert.equal(engine.activeEvents().length, 0);
});

test('an official retraction hides the marker; a stranger cannot retract', () => {
  const { engine } = harness();
  engine.ingest([unrest(1)]);
  const [stranger] = engine.ingest([
    unrest(3, {
      title: 'Example City parliament protest report false, says blogger',
      publisher: 'Blog',
      status_hint: 'retracted',
    }),
  ]);
  assert.equal(engine.getEvent(stranger.event_id).verification, 'disputed');
  engine.ingest([
    unrest(4, {
      title: 'Ministry: Example City parliament protest report was false',
      publisher: 'Interior Ministry',
      source_type: 'primary_official',
      status_hint: 'retracted',
    }),
  ]);
  const event = engine.getEvent(stranger.event_id);
  assert.equal(event.lifecycle, 'retracted');
  assert.equal(event.opacity, 0);
  assert.equal(engine.activeEvents().length, 0);
});

test('nationwide reports keep no invented point and stay regional', () => {
  const { engine } = harness();
  engine.ingest([
    unrest(1, {
      category: 'economic_stress',
      subtype: 'fuel_shortage',
      title: 'Nationwide fuel queues as rationing begins',
      location: { region_code: 'RS' },
    }),
  ]);
  const [event] = engine.activeEvents();
  assert.equal(event.location.lat, null);
  assert.equal(event.location.geolocation_status, 'unresolved');
  assert.equal(event.location.precision, 'country');
  assert.equal(
    event.camera_eligible,
    true,
    'regional events are framed by region',
  );
});

test('malformed records are rejected without touching state', () => {
  const { engine, store } = harness();
  const results = engine.ingest([
    null,
    { provider: 'x', source_item_id: '1', category: 'weather', title: 'bad' },
    {
      provider: 'x',
      source_item_id: '2',
      category: 'breaking_news',
      title: '',
    },
  ]);
  assert.deepEqual(
    results.map((r) => r.reasons[0]),
    ['not_object', 'bad_category', 'missing_title'],
  );
  assert.equal(store.stats().events, 0);
});

test('ingestion is deterministic regardless of batch order', () => {
  const batch = [
    quake(),
    unrest(1),
    unrest(2, {
      publisher: 'Other',
      title: 'Fuel price protest at parliament grows in Example City',
      source_type: 'eyewitness',
    }),
  ];
  const a = harness();
  const b = harness();
  a.engine.ingest(batch);
  b.engine.ingest([...batch].reverse());
  const ids = (h) =>
    h.engine
      .activeEvents()
      .map((e) => [e.event_id, e.revision, e.attention_score]);
  assert.deepEqual(ids(a), ids(b));
});

test('machine-coded (aggregator) reports never corroborate or re-alert', () => {
  const { engine } = harness();
  engine.ingest([unrest(1)]);
  const [result] = engine.ingest([
    unrest(2, {
      provider: 'gdelt',
      publisher: 'GDELT Project (machine-coded)',
      source_type: 'aggregator',
      title:
        'Machine-coded news: protest reported near Example City parliament',
      summary: 'Automatically coded from 12 news articles about fuel protest.',
    }),
  ]);
  assert.notEqual(result.status, 'material_update');
  for (const event of engine.activeEvents())
    assert.equal(event.verification, 'unverified');
});

test('a GDACS alert-level change is a material update', () => {
  const { engine } = harness();
  const gdacs = (level, id) => ({
    provider: 'gdacs',
    source_item_id: id,
    event_key: 'TC1001345',
    publisher: 'GDACS',
    source_type: 'primary_official',
    url: 'https://www.gdacs.org/report.aspx?eventtype=TC&eventid=1001345',
    category: 'natural_disaster',
    subtype: 'tropical_cyclone',
    title: `${level} notification for tropical cyclone EXAMPLE-26`,
    published_at: T0 - 10 * MIN,
    location: { lat: 16.4, lon: 81.8, precision: 'region' },
    metrics: { gdacs_alert: level.toLowerCase() },
  });
  engine.ingest([gdacs('Orange', 'TC1001345-1')]);
  const [result] = engine.ingest([gdacs('Red', 'TC1001345-2')]);
  assert.equal(result.status, 'material_update');
  assert.ok(result.reasons.includes('gdacs_alert_changed'));
  assert.ok(engine.activeEvents()[0].severity >= 95);
});

test('a copy that inherits an official lineage never overwrites official facts', () => {
  const { engine, at } = harness();
  engine.ingest([quake({ summary: 'Official USGS summary.' })]);
  const copy = (n, extra) => ({
    provider: 'fixture',
    source_item_id: `copy-${n}`,
    event_key: 'copy-9',
    publisher: 'Copy Desk',
    source_type: 'secondary_reporting',
    derived_from: quake().url,
    category: 'natural_disaster',
    subtype: 'earthquake',
    title: 'M 6.4 - 20 km S of Example',
    occurred_at: T0 - 10 * MIN,
    published_at: T0 + n * MIN,
    location: { lat: 38.1, lon: 142.5, precision: 'point' },
    ...extra,
  });
  engine.ingest([copy(1, { metrics: { magnitude: 6.4 } })]);
  at(T0 + 30 * MIN);
  engine.ingest([
    copy(2, {
      summary: 'Unconfirmed reports say thousands dead.',
      metrics: { magnitude: 7.9, alert_level: 'red', severity_hint: 85 },
    }),
  ]);
  const [event] = engine.activeEvents();
  assert.equal(event.summary, 'Official USGS summary.');
  assert.equal(event.metrics.alert_level, 'yellow');
  assert.equal(event.metrics.magnitude, 6.4);
  assert.equal(event.metrics.severity_hint, undefined);
});

// Fork: a deleted USGS id speaks for itself alone.
const gdacsQuake = (overrides = {}) => ({
  provider: 'gdacs',
  source_item_id: 'EQ1500001-1',
  event_key: 'EQ1500001',
  publisher: 'GDACS',
  source_type: 'primary_official',
  url: 'https://www.gdacs.org/report.aspx?eventtype=EQ&eventid=1500001',
  category: 'natural_disaster',
  subtype: 'earthquake',
  title: 'Green earthquake alert (Magnitude 6.3M, Depth:10km) in Japan',
  summary: 'Earthquake of magnitude 6.3 off the coast of Japan.',
  occurred_at: T0 - 10 * MIN,
  published_at: T0 - 4 * MIN,
  location: { lat: 38.3, lon: 142.3, precision: 'point' },
  entities: ['japan'],
  metrics: { magnitude: 6.3 },
  ...overrides,
});

const usgsNearby = (overrides = {}) =>
  quake({
    source_item_id: 'us7000zzzz@1',
    event_key: 'us7000zzzz',
    url: 'https://earthquake.usgs.gov/earthquakes/eventpage/us7000zzzz',
    title: 'M 6.4 - 30 km E of Example, Japan',
    summary: 'Earthquake of magnitude 6.4 off the coast of Japan.',
    entities: ['japan'],
    ...overrides,
  });

const deletedUsgs = (n = 2, overrides = {}) =>
  usgsNearby({
    source_item_id: `us7000zzzz@${n}`,
    published_at: T0 - (4 - n) * MIN,
    summary: 'Earthquake of magnitude 6.4 off the coast of Japan; deleted.',
    status_hint: 'retracted',
    ...overrides,
  });

test('a deleted USGS id never seen leaves another source’s event alone', () => {
  const { engine } = harness();
  const [gdacs] = engine.ingest([gdacsQuake()]);
  const [deleted] = engine.ingest([deletedUsgs()]);
  assert.equal(deleted.status, 'ignored');
  const event = engine.getEvent(gdacs.event_id);
  assert.equal(event.verification, 'officially_reported');
  assert.deepEqual(event.providers, ['gdacs']);
  assert.deepEqual(
    engine.activeEvents().map((e) => e.event_id),
    [gdacs.event_id],
  );
});

test('a deleted USGS id seen first starts nothing for others to join', () => {
  const { engine, store } = harness();
  const [deleted] = engine.ingest([deletedUsgs()]);
  assert.equal(deleted.status, 'ignored');
  assert.deepEqual(deleted.reasons, ['retraction_without_event']);
  assert.equal(store.listEvents({}).length, 0);
  const [gdacs] = engine.ingest([gdacsQuake()]);
  assert.equal(gdacs.status, 'new_event');
  assert.equal(engine.activeEvents().length, 1);
});

test('an ignored deletion polled again costs no candidate scan', () => {
  const { engine, store } = harness();
  let scans = 0;
  const eventsSince = store.eventsSince.bind(store);
  store.eventsSince = (since) => (scans++, eventsSince(since));
  engine.ingest([deletedUsgs()]);
  const before = scans;
  const [again] = engine.ingest([deletedUsgs()]);
  assert.equal(again.status, 'ignored');
  assert.equal(scans, before);
});

test('a deleted USGS id still ends its own event', () => {
  const { engine } = harness();
  const [own] = engine.ingest([quake()]);
  const [gone] = engine.ingest([
    quake({
      source_item_id: 'us7000abcd@deleted',
      published_at: T0 - 2 * MIN,
      status_hint: 'retracted',
    }),
  ]);
  assert.equal(gone.event_id, own.event_id);
  assert.equal(engine.activeEvents().length, 0);
  assert.equal(engine.getEvent(own.event_id).lifecycle, 'retracted');
});

for (const [name, first, second] of [
  ['GDACS first', gdacsQuake, usgsNearby],
  ['USGS first', usgsNearby, gdacsQuake],
])
  test(`a deleted USGS id on a shared event withdraws its own part (${name})`, () => {
    const { engine } = harness();
    const [a] = engine.ingest([first()]);
    const [b] = engine.ingest([second()]);
    assert.equal(b.event_id, a.event_id, 'the two reports share an event');
    const [gone] = engine.ingest([deletedUsgs()]);
    assert.equal(gone.event_id, a.event_id);
    assert.deepEqual(gone.reasons, ['source_withdrew_report']);
    const event = engine.getEvent(a.event_id);
    assert.equal(event.verification, 'officially_reported');
    assert.deepEqual(
      event.lineages.map((l) => l.provider),
      ['gdacs'],
    );
    assert.equal(event.title, gdacsQuake().title);
    // USGS's facts and id go with it; GDACS's own figures stand.
    assert.equal(event.metrics.magnitude, 6.3);
    assert.equal(event.metrics.alert_level, undefined);
    assert.deepEqual(event.providers, ['gdacs']);
    assert.equal(event.event_keys.includes('usgs|us7000zzzz'), false);
    assert.deepEqual(
      engine.activeEvents().map((e) => e.event_id),
      [a.event_id],
    );
    // A later revision of the deletion changes nothing; its part is gone.
    const [later] = engine.ingest([
      deletedUsgs(3, { metrics: { magnitude: 6.5 } }),
    ]);
    assert.equal(later.status, 'ignored');
    assert.equal(engine.activeEvents().length, 1);
  });

test('a quake reported after a USGS deletion starts its own event', () => {
  const { engine } = harness();
  const [usgs] = engine.ingest([usgsNearby()]);
  engine.ingest([deletedUsgs()]);
  assert.equal(engine.getEvent(usgs.event_id).lifecycle, 'retracted');
  const [gdacs] = engine.ingest([gdacsQuake()]);
  assert.equal(gdacs.status, 'new_event');
  assert.notEqual(gdacs.event_id, usgs.event_id);
  assert.deepEqual(
    engine.activeEvents().map((e) => e.event_id),
    [gdacs.event_id],
  );
});

test('a deleted USGS id takes its official standing off a shared event', () => {
  const { engine } = harness();
  const [usgs] = engine.ingest([
    usgsNearby({ metrics: { magnitude: 6.4, alert_level: 'orange' } }),
  ]);
  const [news] = engine.ingest([
    {
      provider: 'gdelt',
      source_item_id: 'article-1',
      publisher: 'Example Times',
      source_type: 'secondary_reporting',
      url: 'https://times.example/quake',
      category: 'natural_disaster',
      subtype: 'earthquake',
      title: 'Strong earthquake shakes coast of Japan, buildings sway',
      summary: 'A strong earthquake struck off the coast of Japan.',
      published_at: T0 - 3 * MIN,
      location: { lat: 38.25, lon: 142.4, precision: 'point' },
      entities: ['japan'],
    },
  ]);
  assert.equal(news.event_id, usgs.event_id, 'the article joins');
  engine.ingest([deletedUsgs()]);
  const event = engine.getEvent(usgs.event_id);
  assert.equal(event.official, false);
  assert.equal(event.official_feed, false);
  assert.equal(event.verification, 'unverified');
  assert.equal(event.metrics.alert_level, undefined);
  assert.deepEqual(event.providers, ['gdelt']);
});

test('a replacement USGS id joins the event its deleted one left', () => {
  const { engine } = harness();
  const [gdacs] = engine.ingest([gdacsQuake()]);
  engine.ingest([usgsNearby()]);
  engine.ingest([deletedUsgs()]);
  const [replacement] = engine.ingest([
    usgsNearby({
      source_item_id: 'us7000yyyy@1',
      event_key: 'us7000yyyy',
      url: 'https://earthquake.usgs.gov/earthquakes/eventpage/us7000yyyy',
      title: 'M 6.3 - 28 km E of Example, Japan',
      published_at: T0 - MIN,
      metrics: { magnitude: 6.3 },
    }),
  ]);
  assert.equal(replacement.event_id, gdacs.event_id);
  assert.equal(engine.activeEvents().length, 1);
});

test('after a USGS deletion the official report keeps the headline and figures', () => {
  const { engine } = harness();
  const [gdacs] = engine.ingest([gdacsQuake()]);
  engine.ingest([usgsNearby()]);
  const later = [
    {
      provider: 'bluesky',
      source_item_id: 'at://post/1',
      publisher: 'someone.example',
      source_type: 'social_claim',
      url: 'https://bsky.app/profile/someone.example/post/1',
      category: 'natural_disaster',
      subtype: 'earthquake',
      title: 'Huge earthquake just now in Japan, magnitude 6.4 omg',
      summary: 'Huge earthquake just now in Japan, magnitude 6.4 omg',
      published_at: T0 - 3 * MIN,
      location: { lat: 38.2, lon: 142.4, precision: 'point' },
      entities: ['japan'],
      metrics: { magnitude: 6.4 },
    },
    {
      provider: 'gdelt',
      source_item_id: 'article-2',
      publisher: 'Example Times',
      source_type: 'secondary_reporting',
      url: 'https://times.example/quake-2',
      category: 'natural_disaster',
      subtype: 'earthquake',
      title: 'Magnitude 6.0 earthquake strikes off Japan',
      summary: 'A magnitude 6.0 earthquake struck off the coast of Japan.',
      published_at: T0 - 2 * MIN,
      location: { lat: 38.25, lon: 142.35, precision: 'point' },
      entities: ['japan'],
      metrics: { magnitude: 6.0 },
    },
  ];
  for (const record of later)
    assert.equal(engine.ingest([record])[0].event_id, gdacs.event_id);
  engine.ingest([deletedUsgs(2, { published_at: T0 - MIN })]);
  const event = engine.getEvent(gdacs.event_id);
  assert.equal(event.verification, 'officially_reported');
  assert.equal(event.title, gdacsQuake().title);
  assert.equal(event.summary, gdacsQuake().summary);
  assert.equal(event.metrics.magnitude, 6.3);
});
