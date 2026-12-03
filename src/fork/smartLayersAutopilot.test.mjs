import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createSmartLayersController } from '../smartLayers/controller.js';
import { LAYER_POLICY, SETTLE_MS } from '../smartLayers/policy.js';
import {
  AUTOPILOT_ON_CLASS,
  autopilotIsOn,
  withAutopilotHold,
} from './smartLayersAutopilot.js';

function fakeDoc() {
  const classes = new Set();
  return {
    classes,
    documentElement: { classList: { contains: (name) => classes.has(name) } },
  };
}

function fakeTimers() {
  let now = 1_000;
  let nextId = 1;
  const tasks = new Map();
  return {
    timers: {
      now: () => now,
      setTimeout(fn, ms) {
        const id = nextId++;
        tasks.set(id, { fn, at: now + Math.max(0, ms) });
        return id;
      },
      clearTimeout(id) {
        tasks.delete(id);
      },
    },
    async advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, task] of tasks)
          if (task.at <= target && (!earliest || task.at < earliest.at))
            earliest = { id, ...task };
        if (!earliest) break;
        now = earliest.at;
        tasks.delete(earliest.id);
        earliest.fn();
        for (let i = 0; i < 20; i++) await Promise.resolve();
      }
      now = target;
      for (let i = 0; i < 20; i++) await Promise.resolve();
    },
  };
}

function fakeManager() {
  const rows = new Map();
  for (const id of Object.keys(LAYER_POLICY))
    rows.set(id, {
      id,
      enabled: false,
      lifecycleState: 'idle',
      showInTogglePanel: true,
      stats: { lastUpdate: 1 },
    });
  const listeners = new Set();
  const requests = new Set();
  const calls = [];
  return {
    calls,
    manager: {
      layers: new Map([['cctv', { module: { hasCamerasNear: () => true } }]]),
      getAll: () => [...rows.values()].map((row) => ({ ...row })),
      isEnabled: (id) => Boolean(rows.get(id)?.enabled),
      subscribeVisibilityRequests(fn) {
        requests.add(fn);
        return () => requests.delete(fn);
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      async setEnabled(id, next, { origin = 'user' } = {}) {
        calls.push({ id, enabled: next, origin });
        for (const fn of [...requests])
          fn({
            type: 'visibility-requested',
            layerId: id,
            enabled: next,
            origin,
          });
        const row = rows.get(id);
        if (row) row.enabled = Boolean(next);
        for (const fn of [...listeners])
          fn({
            type: 'visibility',
            layerId: id,
            enabled: Boolean(next),
            origin,
          });
        return true;
      },
    },
  };
}

function fakeCamera(pose) {
  let current = { ...pose };
  const listeners = new Map();
  return {
    camera: {
      flying: false,
      pose: () => ({ ...current }),
      viewRectangle: () => null,
      on(event, cb) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(cb);
        return () => listeners.get(event)?.delete(cb);
      },
    },
    moveTo(next, event = 'changed') {
      current = { ...current, ...next };
      for (const cb of [...(listeners.get(event) ?? [])]) cb();
    },
  };
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('autopilotIsOn reads the root class Autopilot holds', () => {
  const doc = fakeDoc();
  assert.equal(autopilotIsOn(doc), false);
  doc.classes.add(AUTOPILOT_ON_CLASS);
  assert.equal(autopilotIsOn(doc), true);
  assert.equal(autopilotIsOn(null), false);
  assert.equal(autopilotIsOn({}), false);
});

test('withAutopilotHold keeps false, keeps host fields and still honours the host pause', () => {
  assert.equal(withAutopilotHold(false), false);
  const doc = fakeDoc();
  const plain = withAutopilotHold(undefined, () => doc);
  assert.equal(plain.paused(), false);
  doc.classes.add(AUTOPILOT_ON_CLASS);
  assert.equal(plain.paused(), true);

  doc.classes.clear();
  let hostPaused = false;
  const marker = () => {};
  const host = withAutopilotHold(
    { emit: marker, paused: () => hostPaused },
    () => doc,
  );
  assert.equal(host.emit, marker);
  assert.equal(host.paused(), false);
  hostPaused = true;
  assert.equal(host.paused(), true);

  // A class-instance host keeps its methods, getters and `this`.
  class Host {
    constructor() {
      this.events = [];
    }
    get session() {
      return `session-${this.events.length}`;
    }
    onEvent(event) {
      this.events.push(event);
    }
  }
  const instance = new Host();
  const held = withAutopilotHold(instance, () => doc);
  held.onEvent('a');
  assert.deepEqual(instance.events, ['a']);
  assert.equal(held.session, 'session-1');
  assert.equal(held.paused(), false);
  doc.classes.add(AUTOPILOT_ON_CLASS);
  assert.equal(held.paused(), true);
});

test('the standalone app passes the held Smart Layers host to the application tools', () => {
  // A merge that drops or reorders this line would let Smart Layers move
  // layers under Autopilot again; the controller test above cannot see that.
  const source = fs.readFileSync(
    new URL('../standalone/tools.js', import.meta.url),
    'utf8',
  );
  assert.match(
    source,
    /import \{ withAutopilotHold \} from '\.\.\/fork\/smartLayersAutopilot\.js';/,
  );
  const spread = source.indexOf('...options,');
  const held = source.indexOf(
    'smartLayers: withAutopilotHold(options?.smartLayers)',
  );
  assert.ok(spread >= 0 && held > spread, 'the hold comes after ...options');
  assert.equal(
    source.slice(held).includes('...options,'),
    false,
    'nothing spreads options over the hold',
  );
});

test('Smart Layers changes no layer while Autopilot is on, and works again once it is off', async () => {
  const doc = fakeDoc();
  const { timers, advance } = fakeTimers();
  const fm = fakeManager();
  const fc = fakeCamera({ lat: 42.36, lon: -71.06, height: 23_000_000 });
  const ctrl = createSmartLayersController({
    manager: fm.manager,
    camera: fc.camera,
    timers,
    storage: memoryStorage(),
    startLayerIds: [],
    host: withAutopilotHold(undefined, () => doc),
  });
  await advance(SETTLE_MS);
  const before = fm.calls.length;

  // Autopilot turns on and lands on an event at 25 km, then climbs away.
  doc.classes.add(AUTOPILOT_ON_CLASS);
  ctrl.syncPause();
  fc.moveTo({ height: 25_000 });
  await advance(10_000);
  fc.moveTo({ height: 3_500_000 });
  await advance(10_000);
  assert.deepEqual(
    fm.calls.slice(before),
    [],
    'no layer is switched while Autopilot is on',
  );

  // Autopilot off: a manual stop near the ground lets Smart Layers act again.
  doc.classes.delete(AUTOPILOT_ON_CLASS);
  ctrl.syncPause();
  fc.moveTo({ height: 25_000 });
  await advance(10_000);
  assert.ok(
    fm.calls.slice(before).some((call) => call.enabled === true),
    'Smart Layers switches layers on again after Autopilot',
  );
  ctrl.destroy();
});
