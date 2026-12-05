// FEEDS and FAST INTELLIGENCE stay open together, and FAST INTELLIGENCE takes the
// height FEEDS leaves. Every other panel keeps the one-panel rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import { allocatePanelFillHeights } from '../panelStackLayout.js';
import {
  arePanelCompanions,
  isDockedPanel,
  settleSideAccordion,
} from './panelAccordion.js';

const panel = (id, collapsed = false) => ({
  id,
  classList: { contains: (name) => name === 'collapsed' && collapsed },
  contains: () => false,
});

function settle(panels, preferredPanelId) {
  const collapsed = [];
  settleSideAccordion({
    panels,
    enabled: true,
    preferredPanelId,
    onCollapse: (item) => collapsed.push(item.id),
  });
  return collapsed;
}

test('only the two fork panels are companions, in either order', () => {
  assert.ok(arePanelCompanions('intel-feeds-panel', 'fast-intel-panel'));
  assert.ok(arePanelCompanions('fast-intel-panel', 'intel-feeds-panel'));
  assert.ok(!arePanelCompanions('fast-intel-panel', 'data-panel'));
  assert.ok(!arePanelCompanions('data-panel', 'scene-panel'));
  assert.ok(!arePanelCompanions('fast-intel-panel', 'fast-intel-panel'));
});

test('companions both stay open, whichever opened last', () => {
  const pair = () => [panel('intel-feeds-panel'), panel('fast-intel-panel')];
  assert.deepEqual(settle(pair(), 'fast-intel-panel'), []);
  assert.deepEqual(settle(pair(), 'intel-feeds-panel'), []);
});

test('any other panel still closes them', () => {
  const panels = [
    panel('data-panel'),
    panel('intel-feeds-panel'),
    panel('fast-intel-panel'),
  ];
  assert.deepEqual(settle(panels, 'data-panel'), [
    'intel-feeds-panel',
    'fast-intel-panel',
  ]);
});

test('the filling panel takes all the height when alone', () => {
  assert.deepEqual(
    allocatePanelFillHeights({
      naturalHeights: [120],
      fillIndex: 0,
      availableHeight: 780,
    }),
    [780],
  );
});

test('FEEDS keeps its natural height; FAST INTELLIGENCE takes the rest', () => {
  assert.deepEqual(
    allocatePanelFillHeights({
      naturalHeights: [120, 300],
      fillIndex: 0,
      availableHeight: 780,
    }),
    [480, 300],
  );
});

test('it does not matter how little the filling panel holds', () => {
  const [fill, feeds] = allocatePanelFillHeights({
    naturalHeights: [40, 300],
    fillIndex: 0,
    availableHeight: 780,
  });
  assert.equal(feeds, 300);
  assert.equal(fill, 480);
});

test('on a short screen FEEDS gives way so the filling panel stays usable', () => {
  const [fill, feeds] = allocatePanelFillHeights({
    naturalHeights: [120, 300],
    fillIndex: 0,
    availableHeight: 400,
  });
  assert.equal(feeds, 200);
  assert.equal(fill, 200);
});

test('a corridor with no height gives no height', () => {
  assert.deepEqual(
    allocatePanelFillHeights({
      naturalHeights: [120, 300],
      fillIndex: 0,
      availableHeight: 0,
    }),
    [0, 0],
  );
});

test('LIVE TV is docked: never closed by the one-panel rule, and closes nothing', () => {
  assert.ok(isDockedPanel('live-tv-panel'));
  assert.ok(!isDockedPanel('data-panel'));
  assert.deepEqual(
    settle([panel('data-panel'), panel('live-tv-panel')], 'data-panel'),
    [],
  );
  assert.deepEqual(
    settle([panel('data-panel'), panel('live-tv-panel')], 'live-tv-panel'),
    [],
  );
  assert.deepEqual(
    settle(
      [panel('data-panel'), panel('scene-panel'), panel('live-tv-panel')],
      'scene-panel',
    ),
    ['data-panel'],
  );
  assert.deepEqual(settle([panel('live-tv-panel')], 'live-tv-panel'), []);
});

test('with no panel just opened, AUTOPILOT keeps the right rail, not CONTEXT above it', () => {
  // CONTEXT opens by default since upstream v0.4.0 and is laid out first.
  const right = () => [panel('global-context-panel'), panel('intel-panel')];
  assert.deepEqual(settle(right(), null), ['global-context-panel']);
  // A panel the user opened still wins, CONTEXT included.
  assert.deepEqual(settle(right(), 'global-context-panel'), ['intel-panel']);
  // AUTOPILOT folded or hidden: the top panel keeps the rail, as upstream's.
  assert.deepEqual(
    settle([panel('global-context-panel'), panel('intel-panel', true)], null),
    [],
  );
  assert.deepEqual(
    settle([panel('data-panel'), panel('scene-panel')], null),
    ['scene-panel'],
  );
});