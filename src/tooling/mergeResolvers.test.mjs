import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatPrettierJson,
  mergeBoundaries,
  mergeIconList,
  mergeLocale,
  mergeSameAsEnglish,
  mergeText,
  ruleFor,
} from '../../scripts/merge-resolvers.mjs';

const locale = (value) => `${JSON.stringify(value, null, 2)}\n`;

test('a locale catalog keeps what each side added, changed or removed', () => {
  const base = {
    Ships: 'Schiffe',
    Old: 'Alt',
    Edit: 'Bearbeiten',
    Gone: 'Weg',
  };
  const ours = { ...base, Edit: 'Ändern', Banking: 'Bankwesen' };
  delete ours.Gone;
  const upstream = { ...base, Old: 'Älter', Rail: 'Bahn' };
  const out = mergeLocale({
    base: locale(base),
    ours: locale(ours),
    upstream: locale(upstream),
  });
  assert.equal(out.refused, undefined);
  assert.deepEqual(out.notes, []);
  // Upstream's order, then the keys only ours has.
  assert.equal(
    out.text,
    locale({
      Ships: 'Schiffe',
      Old: 'Älter',
      Edit: 'Ändern',
      Rail: 'Bahn',
      Banking: 'Bankwesen',
    }),
  );
});

test('a key both sides set differently takes upstream and is listed for a person', () => {
  const base = { Ships: 'Schiffe', Camera: 'Kamera' };
  const out = mergeLocale({
    base: locale(base),
    ours: locale({ ...base, Camera: 'Telecamera', 'Move up': 'Nach oben' }),
    upstream: locale({
      ...base,
      Camera: 'Fotocamera',
      'Move up': 'Nach oben verschieben',
    }),
  });
  assert.deepEqual(JSON.parse(out.text), {
    Ships: 'Schiffe',
    Camera: 'Fotocamera',
    'Move up': 'Nach oben verschieben',
  });
  assert.equal(out.notes.length, 2);
  assert.match(
    out.notes[0],
    /^"Camera": both sides changed it; kept upstream's "Fotocamera" over ours "Telecamera"$/,
  );
  assert.match(out.notes[1], /^"Move up": both sides added it/);
});

test('a key upstream removed and ours changed is removed, and listed', () => {
  const base = { A: 'a', B: 'b' };
  const out = mergeLocale({
    base: locale(base),
    ours: locale({ A: 'a', B: 'b2' }),
    upstream: locale({ A: 'a' }),
  });
  assert.deepEqual(JSON.parse(out.text), { A: 'a' });
  assert.match(out.notes[0], /kept upstream's \(removed\) over ours "b2"/);
});

test('a "__proto__" key is refused, not silently dropped', () => {
  const text = '{\n  "__proto__": "p",\n  "A": "a"\n}\n';
  assert.match(
    mergeLocale({ base: text, ours: text, upstream: text }).refused,
    /base side has a "__proto__" key/,
  );
  const boundariesText = '{\n  "ui": {\n    "__proto__": []\n  }\n}\n';
  assert.match(
    mergeBoundaries({
      base: boundariesText,
      ours: boundariesText,
      upstream: boundariesText,
    }).refused,
    /"__proto__" key/,
  );
});

test('plural entries (objects) compare by value', () => {
  const plural = { one: '# Schiff', other: '# Schiffe' };
  const base = { '# ships': plural };
  const out = mergeLocale({
    base: locale(base),
    ours: locale({ '# ships': { ...plural } }),
    upstream: locale({ '# ships': { ...plural }, X: 'x' }),
  });
  assert.deepEqual(out.notes, []);
  assert.deepEqual(JSON.parse(out.text), { '# ships': plural, X: 'x' });
});

test('a catalog that is not valid, not an object, or not laid out as written is refused', () => {
  const good = locale({ A: 'a' });
  assert.match(
    mergeLocale({ base: good, ours: '{ "A": ', upstream: good }).refused,
    /ours side is not valid JSON/,
  );
  assert.match(
    mergeLocale({ base: good, ours: good, upstream: '[1]\n' }).refused,
    /upstream side is not a JSON object/,
  );
  // A duplicate key would be dropped by JSON.parse: refused, not lost.
  assert.match(
    mergeLocale({
      base: good,
      ours: '{\n  "A": "a",\n  "A": "b"\n}\n',
      upstream: good,
    }).refused,
    /ours side is not laid out as this rule writes it/,
  );
  assert.match(
    mergeLocale({ base: '{"A":"a"}', ours: good, upstream: good }).refused,
    /base side is not laid out/,
  );
});

// The JSON escape for a character: a backslash, "u", four hex digits.
const escape = (char) =>
  `${String.fromCharCode(92)}u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;

test('a catalog that only escapes characters differently still merges', () => {
  const dot = String.fromCharCode(0xb7);
  const base = locale({ A: 'a' });
  const ours = locale({ A: 'a', B: 'b' });
  // Upstream wrote the middle dot as an escape, as a hand edit may.
  const upstream = locale({
    A: 'a',
    [`CABLE ${dot} {name}`]: `KABEL ${dot} {name}`,
  }).replaceAll(dot, escape(dot));
  assert.ok(upstream.includes(escape(dot)));
  const out = mergeLocale({ base, ours, upstream });
  assert.equal(out.refused, undefined);
  assert.deepEqual(JSON.parse(out.text), {
    A: 'a',
    [`CABLE ${dot} {name}`]: `KABEL ${dot} {name}`,
    B: 'b',
  });
  // Written out, as JSON.stringify writes it.
  assert.ok(!out.text.includes(escape(dot)));
});

test('escapes cannot hide a duplicate or a "__proto__" key', () => {
  const good = locale({ A: 'a' });
  // "A" is "A" again: JSON.parse would drop one of them.
  const duplicate = `{\n  "A": "a",\n  "${escape('A')}": "b"\n}\n`;
  assert.match(
    mergeLocale({ base: good, ours: duplicate, upstream: good }).refused,
    /ours side is not laid out as this rule writes it/,
  );
  const proto = `{\n  "${escape('_')}_proto__": "x"\n}\n`;
  assert.match(
    mergeLocale({ base: good, ours: good, upstream: proto }).refused,
    /upstream side has a "__proto__" key/,
  );
  // Any other difference in layout is still refused.
  assert.match(
    mergeLocale({ base: good, ours: good, upstream: '{\n    "A": "a"\n}\n' })
      .refused,
    /upstream side is not laid out/,
  );
});

const page = (icons, title = 'GEV') =>
  `<!doctype html>\n<title>${title}</title>\n<link href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined&icon_names=${icons}" rel="stylesheet" />\n<body></body>\n`;

test("the icon list keeps both sides' additions and removals, sorted", () => {
  const out = mergeIconList({
    base: page('add,close,flight'),
    ours: page('add,close,flight,live_tv,rss_feed'),
    upstream: page('add,arrow_upward,flight'),
  });
  assert.equal(out.refused, undefined);
  // close: removed upstream; live_tv, rss_feed: ours; arrow_upward: upstream.
  assert.equal(out.text, page('add,arrow_upward,flight,live_tv,rss_feed'));
});

test('the rest of index.html still merges three ways around the list', () => {
  const out = mergeIconList({
    base: page('add,flight'),
    ours: page('add,flight,live_tv'),
    upstream: page('add,arrow_upward,flight', 'GEV upstream'),
  });
  assert.equal(
    out.text,
    page('add,arrow_upward,flight,live_tv', 'GEV upstream'),
  );
  const clash = mergeIconList({
    base: page('add,flight'),
    ours: page('add,flight,live_tv', 'GEV fork'),
    upstream: page('add,arrow_upward,flight', 'GEV upstream'),
  });
  assert.match(clash.refused, /conflicts outside the icon_names list/);
});

test('an icon list that is missing, repeated or unsorted is refused', () => {
  assert.match(
    mergeIconList({ base: '<p></p>\n', ours: page('a'), upstream: page('a') })
      .refused,
    /base side has 0 icon_names lists/,
  );
  assert.match(
    mergeIconList({
      base: page('a'),
      ours: page('a') + page('b'),
      upstream: page('a'),
    }).refused,
    /ours side has 2 icon_names lists/,
  );
  assert.match(
    mergeIconList({ base: page('a'), ours: page('a'), upstream: page('b,a') })
      .refused,
    /upstream side's icon_names list is not sorted/,
  );
});

test('mergeText merges clean three-way changes and reports a clash as null', () => {
  assert.equal(mergeText('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n'), 'A\nb\nC\n');
  assert.equal(mergeText('a\n', 'b\n', 'c\n'), null);
});

test('formatPrettierJson breaks an array whose line, comma included, passes 80 columns', () => {
  const fits = { g: { modules: ['x'.repeat(30), 'y'.repeat(25)] } };
  // `    "modules": [` + items + `]` is 78 columns, with no comma after it.
  assert.equal(
    formatPrettierJson(fits),
    `{\n  "g": {\n    "modules": ["${'x'.repeat(30)}", "${'y'.repeat(25)}"]\n  }\n}\n`,
  );
  const exactly80 = { g: { modules: ['x'.repeat(30), 'y'.repeat(26)], z: [] } };
  // 80 columns with its comma: still one line.
  assert.match(formatPrettierJson(exactly80), /"modules": \["x+", "y+"\],\n/);
  const over = { g: { modules: ['x'.repeat(30), 'y'.repeat(27)], z: [] } };
  assert.match(
    formatPrettierJson(over),
    /"modules": \[\n {6}"x+",\n {6}"y+"\n {4}\],\n/,
  );
  assert.equal(
    formatPrettierJson({ a: {}, b: [] }),
    '{\n  "a": {},\n  "b": []\n}\n',
  );
});

const groups = (value) => formatPrettierJson(value);

test("package boundaries merge list by list and keep each side's changes", () => {
  const base = {
    ui: {
      exports: ['./ui'],
      modules: ['a.js', 'b.js', 'old.js'],
      external: ['vue'],
    },
    gone: { exports: [], modules: ['g.js'], external: [] },
  };
  const ours = {
    ui: {
      exports: ['./ui'],
      modules: ['a.js', 'b.js', 'old.js', 'fork.js'],
      external: ['vue', 'hls.js'],
    },
    gone: base.gone,
    fork: { exports: ['./fork'], modules: ['f.js'], external: [] },
  };
  const upstream = {
    rail: { exports: ['./rail'], modules: ['r.js'], external: [] },
    ui: {
      exports: ['./ui'],
      modules: ['a.js', 'b.js', 'new.js'],
      external: ['vue'],
    },
  };
  const out = mergeBoundaries({
    base: groups(base),
    ours: groups(ours),
    upstream: groups(upstream),
  });
  assert.equal(out.refused, undefined);
  assert.deepEqual(JSON.parse(out.text), {
    rail: upstream.rail,
    ui: {
      exports: ['./ui'],
      modules: ['a.js', 'b.js', 'new.js', 'fork.js'],
      external: ['vue', 'hls.js'],
    },
    fork: ours.fork,
  });
  assert.equal(out.text, formatPrettierJson(JSON.parse(out.text)));
});

test('package boundaries refuse what the lists cannot settle', () => {
  const base = { ui: { exports: ['./ui'], modules: ['a.js'], strict: true } };
  const run = (ours, upstream) =>
    mergeBoundaries({
      base: groups(base),
      ours: groups(ours),
      upstream: groups(upstream),
    }).refused;
  assert.match(
    run(
      { ui: { ...base.ui, strict: false, modules: ['a.js', 'x.js'] } },
      { ui: { ...base.ui, strict: 'loose', modules: ['a.js', 'y.js'] } },
    ),
    /"ui"\.strict was changed differently on both sides/,
  );
  assert.match(
    run({}, { ui: { ...base.ui, modules: ['a.js', 'y.js'] } }),
    /"ui" was deleted on one side and changed on the other/,
  );
  assert.match(
    run({ ui: { ...base.ui, modules: ['a.js', 'x.js'] } }, { ui: [] }),
    /"ui" is not an object on every side/,
  );
  // A list on one side and anything else on the other.
  assert.match(
    run(
      { ui: { ...base.ui, modules: ['a.js', 'x.js'] } },
      { ui: { ...base.ui, modules: 'a.js' } },
    ),
    /"ui"\.modules was changed differently/,
  );
  assert.match(
    mergeBoundaries({
      base: JSON.stringify(base),
      ours: groups(base),
      upstream: groups(base),
    }).refused,
    /base side is not laid out/,
  );
});

test('the same-as-English lists keep what each side added or removed', () => {
  const base = { de: ['CCTV', 'FLIR', 'Old'], fr: ['CCTV'], sv: ['GEO'] };
  const ours = {
    de: ['CCTV', 'FLIR', 'AIS'],
    fr: ['CCTV', 'NOTAM'],
    sv: ['GEO'],
  };
  const upstream = {
    de: ['Auto', 'CCTV', 'FLIR', 'Old'],
    fr: ['CCTV'],
    it: ['CCTV'],
  };
  delete upstream.sv;
  const out = mergeSameAsEnglish({
    base: locale(base),
    ours: locale(ours),
    upstream: locale(upstream),
  });
  assert.deepEqual(out.notes, []);
  assert.deepEqual(JSON.parse(out.text), {
    // Upstream's order; ours removed Old and added AIS.
    de: ['Auto', 'CCTV', 'FLIR', 'AIS'],
    fr: ['CCTV', 'NOTAM'],
    it: ['CCTV'],
    // sv: upstream removed it and ours left it as it was.
  });
  assert.equal(out.text, locale(JSON.parse(out.text)));
});

test('the same-as-English lists refuse what a set merge cannot settle', () => {
  const base = { de: ['CCTV'] };
  const removedAndChanged = mergeSameAsEnglish({
    base: locale(base),
    ours: locale({ de: ['CCTV', 'AIS'] }),
    upstream: locale({}),
  });
  assert.match(removedAndChanged.refused, /"de" was removed on one side/);
  const notList = mergeSameAsEnglish({
    base: locale(base),
    ours: locale({ de: 'CCTV' }),
    upstream: locale(base),
  });
  assert.match(notList.refused, /ours side's "de" is not a list of strings/);
  const layout = mergeSameAsEnglish({
    base: locale(base),
    ours: JSON.stringify(base),
    upstream: locale(base),
  });
  assert.match(layout.refused, /not laid out as this rule writes it/);
});

test('rules are picked by path', () => {
  assert.equal(ruleFor('src/i18n/locales/sv.json').name, 'locale catalog');
  assert.equal(ruleFor('index.html').name, 'icon list');
  assert.equal(
    ruleFor('scripts/package-boundaries.json').name,
    'package boundaries',
  );
  assert.equal(
    ruleFor('src/i18n/same-as-english.json').name,
    'same-as-english list',
  );
  assert.equal(ruleFor('src/i18n/locales/sub/x.json'), null);
  assert.equal(ruleFor('dev/conformance/index.html'), null);
  assert.equal(ruleFor('package.json'), null);
});

// Upstream's catalogs held a key twice in 2026-12; the app reads the last.
const twice = (outer, inner = '') =>
  `{\n  "A": "first",\n${inner}  "B": "b",\n  "A": "${outer}"\n}\n`;

test('a key upstream or the base holds twice merges with its last value, and is noted', () => {
  const ours = locale({ A: 'last', B: 'b', C: 'ours' });
  const out = mergeLocale({
    base: twice('last'),
    ours,
    upstream: twice('newer'),
  });
  assert.equal(out.refused, undefined);
  assert.deepEqual(JSON.parse(out.text), { A: 'newer', B: 'b', C: 'ours' });
  assert.equal(
    out.text,
    locale({ A: 'newer', B: 'b', C: 'ours' }),
    "written once, in the rule's layout",
  );
  assert.equal(out.notes.length, 2);
  assert.match(out.notes[0], /"A": the base side holds it more than once/);
  assert.match(out.notes[1], /"A": the upstream side holds it more than once/);
});

test('a repeat inside a plural entry is found too', () => {
  const nested = '{\n  "# ships": {\n    "one": "a",\n    "one": "b"\n  }\n}\n';
  const out = mergeLocale({
    base: nested,
    ours: locale({ '# ships': { one: 'b' } }),
    upstream: nested,
  });
  assert.equal(out.refused, undefined);
  assert.deepEqual(JSON.parse(out.text), { '# ships': { one: 'b' } });
  assert.match(out.notes.join('\n'), /"# ships > one": the base side/);
});

test('a repeat is still refused on our side, or laid out any other way', () => {
  const good = locale({ A: 'a' });
  assert.match(
    mergeLocale({ base: good, ours: twice('x'), upstream: good }).refused,
    /ours side is not laid out/,
  );
  // Four spaces: not the rule's layout, repeat or not.
  const loose = '{\n    "A": "a",\n    "A": "b"\n}\n';
  assert.match(
    mergeLocale({ base: good, ours: good, upstream: loose }).refused,
    /upstream side is not laid out/,
  );
  // A repeat hidden by an escape is written out first, so still matched.
  const escaped = `{\n  "A": "a",\n  "${escape('A')}": "b"\n}\n`;
  const out = mergeLocale({ base: good, ours: good, upstream: escaped });
  assert.equal(out.refused, undefined);
  assert.deepEqual(JSON.parse(out.text), { A: 'b' });
});
