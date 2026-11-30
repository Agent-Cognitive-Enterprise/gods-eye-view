import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALWAYS_NEW,
  RUN_TIMEOUT_MS,
  errorKind,
  failingTests,
  runBatched,
  runTimeoutMs,
  summaryCounts,
} from '../../scripts/run-unit-tests-batched.mjs';
import {
  ALWAYS_NEW_PREFIXES,
  FLAKY_BATCHES,
  FLAKY_BUDGET_MS,
  FLAKY_RERUNS,
  FLAKY_RUN_TIMEOUT_MS,
  excuseFlaky,
  formatReport,
  newFailures,
  unitGate,
} from '../../scripts/upstream-check.mjs';

/** Node 24's spec-reporter recap, as it prints it. */
function recap(entries) {
  return [
    '✔ fine (1.2ms)',
    '✖ works (3.4ms)',
    '  ✖ fake (1ms)',
    `ℹ tests ${entries.length + 1}`,
    'ℹ pass 1',
    `ℹ fail ${entries.length}`,
    '',
    '✖ failing tests:',
    ...entries.flatMap(({ at, name, error, more = [] }) => [
      '',
      `test at ${at}`,
      `✖ ${name} (12.5ms)`,
      `  ${error}`,
      ...more.map((line) => `    ${line}`),
    ]),
  ].join('\n');
}

const ROOT = 'C:\\tmp\\gev-upstream-check-abc';

test('summary counts come from the closing summary', () => {
  assert.deepEqual(
    summaryCounts(recap([{ at: 'src/a.test.mjs:1:1', name: 'x', error: 'E' }])),
    { tests: 2, pass: 1, fail: 1 },
  );
});

test('failing tests are read from the recap: file, name, first error line', () => {
  const out = recap([
    {
      at: 'src/a.test.mjs:3:29',
      name: 'works',
      error: 'AssertionError [ERR_ASSERTION]: A broke',
      more: ['  ✖ fake (1ms)'],
    },
    {
      at: 'src/a.test.mjs:4:29',
      name: 'works',
      error: `Error: path ${ROOT}\\src\\x is bad`,
    },
    {
      at: 'src\\b.test.mjs:9:1',
      name: 'slow (2.1s)',
      error: 'Error: timed out',
    },
  ]);
  assert.deepEqual(failingTests(out, ROOT), [
    {
      at: 'src/a.test.mjs',
      name: 'works',
      error: 'AssertionError [ERR_ASSERTION]: A broke',
      wholeFile: false,
    },
    // The tree's own path is removed from what is reported.
    {
      at: 'src/a.test.mjs',
      name: 'works',
      error: 'Error: path \\src\\x is bad',
      wholeFile: false,
    },
    {
      at: 'src/b.test.mjs',
      name: 'slow (2.1s)',
      error: 'Error: timed out',
      wholeFile: false,
    },
  ]);
  // Lines inside error text and the body above the recap name nothing.
  assert.ok(!failingTests(out, ROOT).some((t) => t.name === 'fake'));
  assert.deepEqual(failingTests('✖ works (3ms)\nℹ fail 1'), []);
});

test('a whole-file failure is recognised, by an absolute or a relative path', () => {
  const abs = recap([
    {
      at: `${ROOT}\\src\\b.test.mjs:1:1`,
      name: `${ROOT}\\src\\b.test.mjs`,
      error: "'test failed'",
    },
  ]);
  const [found] = failingTests(abs, ROOT);
  assert.equal(found.at, 'src/b.test.mjs');
  assert.equal(found.wholeFile, true);
  const rel = recap([
    {
      at: 'src/b.test.mjs:1:1',
      name: 'src/b.test.mjs',
      error: "'test failed'",
    },
  ]);
  assert.equal(failingTests(rel, ROOT)[0].wholeFile, true);
});

test('the checker and the runner agree on what always counts as new', () => {
  assert.deepEqual([...ALWAYS_NEW_PREFIXES], [...ALWAYS_NEW]);
});

/**
 * A fake node. `alone[file]` is the recap entries that file fails with when
 * run by itself (in a batch too); `together` adds entries only a multi-file
 * run shows; `probe` gives an allocation probe's statuses, run after run.
 */
function fakeRun({ alone = {}, together = [], probe = [] } = {}, calls = []) {
  let probeRun = 0;
  return (args) => {
    calls.push(args);
    const files = args.filter((a) => a.endsWith('.test.mjs'));
    if (args.includes('--expose-gc')) {
      const status = probe[probeRun++] ?? 0;
      return {
        status,
        output: status
          ? recap([
              {
                at: `${files[0]}:5:1`,
                name: 'budget',
                error: 'Error: 12 KB over',
              },
            ])
          : 'ℹ tests 1\nℹ pass 1\nℹ fail 0',
      };
    }
    const entries = files.flatMap((f) => alone[f] ?? []);
    if (files.length > 1) entries.push(...together);
    return {
      status: entries.length ? 1 : 0,
      output: entries.length
        ? recap(entries)
        : `ℹ tests ${files.length}\nℹ pass ${files.length}\nℹ fail 0`,
    };
  };
}

const fileCount = (args) => args.filter((x) => x.endsWith('.test.mjs')).length;

test('batches the files, then names each failure by its file', () => {
  const files = Array.from({ length: 7 }, (_, i) => `src/t${i}.test.mjs`);
  const calls = [];
  const summary = runBatched({
    files,
    batchSize: 3,
    calibrated: false,
    root: ROOT,
    run: fakeRun(
      {
        alone: {
          'src/t4.test.mjs': [
            { at: 'src/t4.test.mjs:2:1', name: 'four', error: 'Error: no' },
          ],
        },
      },
      calls,
    ),
  });
  // Batches of 3, 3 and 1; only the failing middle batch is rerun file by file.
  assert.equal(calls.filter((a) => fileCount(a) > 1).length, 2);
  assert.equal(calls.length, 3 + 3);
  assert.ok(calls.every((a) => fileCount(a) <= 3));
  assert.deepEqual(summary.failures, { 'src/t4.test.mjs': ['four [Error]'] });
  assert.deepEqual(summary.errors, {
    'src/t4.test.mjs': ['four [Error] — Error: no'],
  });
  assert.equal(summary.files, 7);
});

test('a test a helper module defines is filed under the test file that ran it', () => {
  const helper = {
    at: 'src/testSupport/latency.mjs:3:28',
    name: 'latency stays low',
    error: 'Error: 900 ms',
  };
  const summary = runBatched({
    files: ['src/flights.test.mjs', 'src/military.test.mjs'],
    calibrated: false,
    root: ROOT,
    run: fakeRun({
      alone: {
        'src/flights.test.mjs': [helper],
        'src/military.test.mjs': [helper],
      },
    }),
  });
  // Both files keep their own failure; the batch's two are matched, none is batch-only.
  assert.deepEqual(summary.failures, {
    'src/flights.test.mjs': ['latency stays low [Error]'],
    'src/military.test.mjs': ['latency stays low [Error]'],
  });
});

test('a failure seen only in the batch is kept, even when another file fails alone', () => {
  const summary = runBatched({
    files: ['src/known.test.mjs', 'src/racy.test.mjs'],
    calibrated: false,
    root: ROOT,
    run: fakeRun({
      alone: {
        'src/known.test.mjs': [
          {
            at: 'src/known.test.mjs:1:5',
            name: 'always',
            error: 'Error: windows',
          },
        ],
      },
      together: [
        {
          at: 'src/racy.test.mjs:7:3',
          name: 'racy',
          error: 'Error: port in use',
        },
        // A helper's test that failed only together has no file of its own.
        { at: 'src/testSupport/h.mjs:1:1', name: 'shared', error: 'Error: x' },
      ],
    }),
  });
  assert.deepEqual(summary.failures, {
    'src/known.test.mjs': ['always [Error]'],
    'src/racy.test.mjs': [`${ALWAYS_NEW[2]}racy [Error]`],
    'batch 1 (src/known.test.mjs … src/racy.test.mjs)': [
      `${ALWAYS_NEW[2]}shared [Error]`,
    ],
  });
});

test('a batch failure is matched by name, so a varying error line does not make it batch-only', () => {
  let call = 0;
  const run = (args) => {
    call++;
    const files = args.filter((a) => a.endsWith('.test.mjs'));
    if (!files.includes('src/known.test.mjs'))
      return { status: 0, output: 'ℹ tests 1' };
    return {
      status: 1,
      output: recap([
        {
          at: 'src/known.test.mjs:1:5',
          name: 'always',
          error: `Error: port ${50000 + call}`,
        },
      ]),
    };
  };
  const summary = runBatched({
    files: ['src/known.test.mjs', 'src/b.test.mjs'],
    calibrated: false,
    root: ROOT,
    run,
  });
  assert.deepEqual(summary.failures, {
    'src/known.test.mjs': ['always [Error]'],
  });
});

test('a batch that failed without naming anything, while every file passed alone, is still a failure', () => {
  const run = (args) =>
    fileCount(args) > 1
      ? { status: null, error: 'ETIMEDOUT', output: '' }
      : { status: 0, output: 'ℹ tests 1' };
  const summary = runBatched({
    files: ['src/a.test.mjs', 'src/b.test.mjs'],
    calibrated: false,
    root: ROOT,
    run,
  });
  const [[file, keys]] = Object.entries(summary.failures);
  assert.match(file, /^batch 1 \(src\/a\.test\.mjs … src\/b\.test\.mjs\)$/);
  assert.match(keys[0], /^\(unattributed\) the batch exited ETIMEDOUT/);
});

test('allocation probes run once each, alone, and only where calibrated', () => {
  const probe = 'src/data/focusAllocations.test.mjs';
  const calls = [];
  // Fails on the first run and would pass on a second: the miss is kept.
  const summary = runBatched({
    files: ['src/a.test.mjs', probe],
    calibrated: true,
    root: ROOT,
    run: fakeRun({ probe: [1, 0] }, calls),
  });
  const probeCalls = calls.filter((a) => a.includes(probe));
  assert.equal(probeCalls.length, 1);
  assert.deepEqual(probeCalls[0], [
    '--expose-gc',
    '--test',
    '--test-reporter=spec',
    '--test-concurrency=1',
    probe,
  ]);
  assert.deepEqual(summary.failures, { [probe]: ['budget [Error]'] });
  const skipped = [];
  runBatched({
    files: [probe],
    calibrated: false,
    root: ROOT,
    run: fakeRun({}, skipped),
  });
  assert.equal(skipped.length, 0);
});

test('only failures the branch does not share count as new, repeats counted; the marked kinds always count', () => {
  const whole = `${ALWAYS_NEW[0]}src/w.test.mjs`;
  const none = `${ALWAYS_NEW[1]}exited 1 without naming a failing test`;
  assert.deepEqual(
    newFailures(
      {
        'src/known.test.mjs': ['always'],
        'src/mixed.test.mjs': ['old', 'new'],
        'src/twice.test.mjs': ['works', 'works'],
        'src/new.test.mjs': ['upstream'],
        'src/w.test.mjs': [whole],
        'src/n.test.mjs': [none],
      },
      {
        'src/known.test.mjs': ['always'],
        'src/mixed.test.mjs': ['old'],
        'src/twice.test.mjs': ['works'],
        'src/w.test.mjs': [whole],
        'src/n.test.mjs': [none],
      },
    ),
    {
      'src/mixed.test.mjs': ['new'],
      'src/twice.test.mjs': ['works'],
      'src/new.test.mjs': ['upstream'],
      'src/w.test.mjs': [whole],
      'src/n.test.mjs': [none],
    },
  );
});

test('the report names the files it did not count', () => {
  const text = formatReport({
    status: 'clean',
    branch: 'HEAD',
    head: 'a'.repeat(40),
    upstream: 'upstream/main',
    upstream_head: 'b'.repeat(40),
    behind: 1,
    ahead: 1,
    upstream_changed: ['x'],
    overlap: [],
    conflicts: [],
    gates: [
      {
        name: 'unit tests (batched)',
        pass: true,
        tests: 9,
        seconds: 1,
        also_failing_on_branch: ['src/known.test.mjs'],
        tail: '',
      },
    ],
  });
  assert.match(
    text,
    /PASS unit tests \(batched\) \(9 tests\).*failing on the branch too, so not counted: `src\/known\.test\.mjs`/,
  );
});

// The gate end to end against a throwaway repository whose batched runner is a
// stub: on Windows rules, a failure shared with the branch passes, a new one
// fails, and the second worktree is gone afterwards with the junction target intact.
function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const STUB = `import fs from 'node:fs';
const failures = JSON.parse(fs.readFileSync('failures.json', 'utf8'));
const at = process.argv.indexOf('--files');
const only = at >= 0 ? process.argv[at + 1].split(',') : null;
const shown = Object.fromEntries(Object.entries(failures).filter(([f]) => !only || only.includes(f)));
console.log('stub');
console.log(JSON.stringify({ files: 3, tests: 6, pass: 5, fail: Object.keys(shown).length, failures: shown }));
`;

function gateRepo(branchFailures) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-unit-gate-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'scripts/run-unit-tests-batched.mjs'), STUB);
  for (const f of ['src/known.test.mjs', 'src/other.test.mjs'])
    fs.writeFileSync(path.join(root, f), '');
  fs.writeFileSync(
    path.join(root, 'failures.json'),
    JSON.stringify(branchFailures),
  );
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(
    root,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@localhost',
    'commit',
    '-qm',
    'base',
  );
  // The real dependencies the junction points at; must survive the cleanup.
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules/keep.txt'), 'keep');
  return { root, head: git(root, 'rev-parse', 'HEAD') };
}

function mergedTree(root, failures) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-unit-merged-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts/run-unit-tests-batched.mjs'), STUB);
  fs.writeFileSync(path.join(dir, 'failures.json'), JSON.stringify(failures));
  return dir;
}

const worktrees = (root) =>
  git(root, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree ')).length;

test('Windows rules: a failure shared with the branch passes and is named; the branch worktree is removed', () => {
  const { root, head } = gateRepo({ 'src/known.test.mjs': ['always'] });
  const dir = mergedTree(root, { 'src/known.test.mjs': ['always'] });
  const gate = unitGate(dir, root, head, 'win32');
  assert.equal(gate.pass, true, gate.tail);
  assert.deepEqual(gate.also_failing_on_branch, ['src/known.test.mjs']);
  assert.equal(worktrees(root), 1);
  assert.equal(
    fs.readFileSync(path.join(root, 'node_modules/keep.txt'), 'utf8'),
    'keep',
  );
});

test('Windows rules: a failure the branch does not have fails the gate', () => {
  const { root, head } = gateRepo({ 'src/known.test.mjs': ['always'] });
  const dir = mergedTree(root, {
    'src/known.test.mjs': ['always'],
    'src/other.test.mjs': ['broken by the merge'],
    'src/added.test.mjs': ['new upstream file'],
  });
  const gate = unitGate(dir, root, head, 'win32');
  assert.equal(gate.pass, false);
  assert.match(gate.tail, /broken by the merge/);
  assert.match(gate.tail, /new upstream file/);
  assert.doesNotMatch(gate.tail, /"always"/);
  assert.equal(worktrees(root), 1);
  assert.ok(fs.existsSync(path.join(root, 'node_modules/keep.txt')));
});

test('other platforms: any failure fails, with no branch rerun', () => {
  const { root, head } = gateRepo({ 'src/known.test.mjs': ['always'] });
  const dir = mergedTree(root, { 'src/known.test.mjs': ['always'] });
  const gate = unitGate(dir, root, head, 'linux');
  assert.equal(gate.pass, false);
  assert.equal(gate.also_failing_on_branch, undefined);
  const clean = unitGate(mergedTree(root, {}), root, head, 'linux');
  assert.equal(clean.pass, true);
  assert.equal(clean.tests, 6);
});

test('SCRIPT_PATH exists before the command-line block runs (the runner fallback reads it)', () => {
  // Importing evaluates the whole module first, so only the source order shows this.
  const source = fs.readFileSync(
    new URL('../../scripts/upstream-check.mjs', import.meta.url),
    'utf8',
  );
  const declared = source.indexOf('export const SCRIPT_PATH');
  const cli = source.indexOf('import.meta.url === pathToFileURL(');
  assert.ok(
    declared >= 0 && cli > declared,
    'declare SCRIPT_PATH above the command-line block',
  );
});

test('a batch killed or crashed without a recap is a failure even when a file of it failed alone', () => {
  const run = (args) => {
    const files = args.filter((a) => a.endsWith('.test.mjs'));
    if (files.length > 1)
      return { status: null, error: 'ETIMEDOUT', output: '' };
    return files[0] === 'src/known.test.mjs'
      ? {
          status: 1,
          output: recap([
            {
              at: 'src/known.test.mjs:1:5',
              name: 'always',
              error: 'Error: windows',
            },
          ]),
        }
      : { status: 0, output: 'ℹ tests 1' };
  };
  const summary = runBatched({
    files: ['src/known.test.mjs', 'src/hangs.test.mjs'],
    calibrated: false,
    root: ROOT,
    run,
  });
  const label = 'batch 1 (src/known.test.mjs … src/hangs.test.mjs)';
  assert.deepEqual(summary.failures['src/known.test.mjs'], ['always [Error]']);
  assert.match(
    summary.failures[label][0],
    /^\(unattributed\) the batch exited ETIMEDOUT without a recap/,
  );
  // And the branch cannot excuse it.
  assert.deepEqual(
    Object.keys(
      newFailures(summary.failures, {
        'src/known.test.mjs': ['always [Error]'],
      }),
    ),
    [label],
  );
});

test('the error kind is stable across runs and tells an assertion from a crash or a timeout', () => {
  assert.equal(
    errorKind('AssertionError [ERR_ASSERTION]: Expected values'),
    'AssertionError',
  );
  assert.equal(errorKind('Error: listen EADDRINUSE 127.0.0.1:53817'), 'Error');
  assert.equal(errorKind('TypeError: x is not a function'), 'TypeError');
  assert.equal(
    errorKind("'test timed out after 30000ms'"),
    "'test timed out after #ms'",
  );
  assert.equal(errorKind(''), '');
  // A known assertion failure that became a crash is a new failure.
  assert.deepEqual(
    newFailures(
      { 'src/k.test.mjs': ['works [TypeError]'] },
      { 'src/k.test.mjs': ['works [AssertionError]'] },
    ),
    { 'src/k.test.mjs': ['works [TypeError]'] },
  );
});

// Fork: telling a flaky test from a broken one.

test('the summary lists each batch; together, a failing batch is filed by file without solo runs', () => {
  const files = Array.from({ length: 5 }, (_, i) => `src/t${i}.test.mjs`);
  const calls = [];
  const summary = runBatched({
    files,
    batchSize: 3,
    calibrated: false,
    root: ROOT,
    solo: false,
    run: fakeRun(
      {
        alone: {
          'src/t1.test.mjs': [
            { at: 'src/t1.test.mjs:2:1', name: 'one', error: 'Error: no' },
          ],
        },
        together: [
          { at: 'src/helper.mjs:9:1', name: 'shared', error: 'Error: x' },
        ],
      },
      calls,
    ),
  });
  assert.deepEqual(summary.batches, [files.slice(0, 3), files.slice(3)]);
  assert.equal(calls.length, 2, 'no file of the failing batch ran alone');
  assert.deepEqual(summary.failures['src/t1.test.mjs'], ['one [Error]']);
  // A helper module's test is filed under the batch, which never matches.
  const label = Object.keys(summary.failures).find((k) =>
    k.startsWith('batch 1'),
  );
  assert.deepEqual(summary.failures[label], ['shared [Error]']);
});

test('together, a batch that failed without a recap is a failure of the batch', () => {
  const summary = runBatched({
    files: ['src/a.test.mjs', 'src/b.test.mjs'],
    calibrated: false,
    root: ROOT,
    solo: false,
    run: () => ({ status: null, error: 'ETIMEDOUT', output: '' }),
  });
  const [label] = Object.keys(summary.failures);
  assert.ok(label.startsWith('batch 1'), label);
  assert.ok(summary.failures[label][0].startsWith(ALWAYS_NEW[1]));
});

const BATCH = ['src/a.test.mjs', 'src/flaky.test.mjs', 'src/win.test.mjs'];
/** A rerun that answers with each attempt's failures in turn. */
function reruns(answers, calls = []) {
  return (files) => {
    calls.push(files);
    const failures = answers[calls.length - 1] ?? {};
    return { summary: { tests: 30, failures } };
  };
}
const FLAKY = 'keeps the interface [AssertionError]';
const fresh = { 'src/flaky.test.mjs': [`${ALWAYS_NEW[2]}${FLAKY}`] };
// The branch fails these too (Windows-only failures in the same batch).
const base = { 'src/win.test.mjs': ['w [E]'] };

test('a new failure its batch does not repeat is flaky and excused, with the rerun named', () => {
  const calls = [];
  const result = excuseFlaky(
    fresh,
    [BATCH],
    reruns(
      [
        { 'src/flaky.test.mjs': [FLAKY], 'src/win.test.mjs': ['w [E]'] },
        { 'src/win.test.mjs': ['w [E]'] },
      ],
      calls,
    ),
    { base },
  );
  assert.deepEqual(result.fresh, {});
  assert.deepEqual(result.flaky, [
    { file: 'src/flaky.test.mjs', tests: [FLAKY], passed_on_rerun: 2 },
  ]);
  assert.deepEqual(calls, [BATCH, BATCH], 'the same batch, in its order');
});

test('a failure the branch shares in the same file does not stop it being excused', () => {
  const mixed = { 'src/win.test.mjs': ['new [AssertionError]'] };
  const result = excuseFlaky(
    mixed,
    [BATCH],
    reruns([{ 'src/win.test.mjs': ['w [E]'] }]),
    { base },
  );
  assert.deepEqual(result.fresh, {});
  assert.equal(result.flaky.length, 1);
});

test('a test the merge broke fails every rerun and still counts', () => {
  const calls = [];
  const broken = { 'src/a.test.mjs': ['broken [AssertionError]'] };
  const result = excuseFlaky(
    broken,
    [BATCH],
    reruns([broken, broken, broken, {}], calls),
  );
  assert.deepEqual(result.fresh, broken);
  assert.deepEqual(result.flaky, []);
  assert.equal(calls.length, FLAKY_RERUNS);
  assert.match(result.note, /failed again on all 3 reruns/);
});

test('a rerun that fails the file differently is not a pass: another error, another test', () => {
  for (const again of [
    ['keeps the interface [test timed out after #ms]'],
    ['another test [TypeError]'],
  ]) {
    const result = excuseFlaky(
      fresh,
      [BATCH],
      reruns([
        { 'src/flaky.test.mjs': again },
        { 'src/flaky.test.mjs': again },
        { 'src/flaky.test.mjs': again },
      ]),
      { base },
    );
    assert.deepEqual(result.fresh, fresh, again[0]);
    assert.deepEqual(result.flaky, []);
  }
});

test('a failure that moves to another file of the batch is the batch failing', () => {
  const result = excuseFlaky(
    fresh,
    [BATCH],
    reruns([
      { 'src/a.test.mjs': ['listens [Error]'], 'src/win.test.mjs': ['w [E]'] },
    ]),
    { base },
  );
  assert.deepEqual(result.fresh, fresh);
  assert.deepEqual(result.flaky, []);
  assert.match(result.note, /failed src\/a\.test\.mjs instead/);
});

test('nothing is rerun when the gate fails whatever a rerun shows', () => {
  for (const extra of [
    { 'src/a.test.mjs': [`${ALWAYS_NEW[0]}src/a.test.mjs`] },
    {
      'src/a.test.mjs': [
        `${ALWAYS_NEW[1]}exited 1 without naming a failing test`,
      ],
    },
    { 'src/probe.test.mjs': ['budget [Error]'] },
    { 'batch 1 (src/a.test.mjs - src/win.test.mjs)': ['shared [Error]'] },
  ]) {
    const calls = [];
    const all = { ...fresh, ...extra };
    const result = excuseFlaky(all, [BATCH], reruns([], calls), { base });
    assert.deepEqual(result.fresh, all);
    assert.equal(calls.length, 0, Object.keys(extra)[0]);
  }
});

test('new failures in more batches than a flaky test makes are not rerun', () => {
  const batches = Array.from({ length: FLAKY_BATCHES + 1 }, (_, i) => [
    `src/b${i}.test.mjs`,
  ]);
  const many = Object.fromEntries(batches.map(([f]) => [f, ['x [Error]']]));
  const calls = [];
  const result = excuseFlaky(many, batches, reruns([], calls));
  assert.equal(calls.length, 0);
  assert.deepEqual(result.fresh, many);
  assert.match(result.note, /more than a flaky test makes/);
  // Within the limit, each batch is rerun once and all are excused.
  const few = Object.fromEntries(Object.entries(many).slice(0, FLAKY_BATCHES));
  const fewCalls = [];
  const ok = excuseFlaky(few, batches, reruns([], fewCalls));
  assert.equal(fewCalls.length, FLAKY_BATCHES);
  assert.deepEqual(ok.fresh, {});
});

test('once a file fails all its reruns, no other batch is rerun', () => {
  const batches = [['src/b0.test.mjs'], ['src/b1.test.mjs']];
  const two = {
    'src/b0.test.mjs': ['broken [Error]'],
    'src/b1.test.mjs': ['flaky [Error]'],
  };
  const calls = [];
  const broken = { 'src/b0.test.mjs': ['broken [Error]'] };
  const result = excuseFlaky(
    two,
    batches,
    reruns([broken, broken, broken], calls),
  );
  assert.equal(calls.length, FLAKY_RERUNS);
  assert.ok(calls.every((files) => files[0] === 'src/b0.test.mjs'));
  assert.deepEqual(result.fresh, two);
  assert.deepEqual(result.flaky, []);
});

test('a rerun cut short stops the reruns and excuses nothing', () => {
  for (const summary of [
    null,
    { tests: 0, failures: {} },
    { tests: 30 },
    { tests: 30, failures: [] },
    {
      tests: 30,
      failures: {
        'batch 1 (x - y)': [`${ALWAYS_NEW[1]}the batch exited null`],
      },
    },
    {
      tests: 30,
      failures: { 'src/a.test.mjs': [`${ALWAYS_NEW[0]}src/a.test.mjs`] },
    },
    { tests: 30, failures: { 'src/a.test.mjs': 'x' } },
  ]) {
    const calls = [];
    const result = excuseFlaky(
      fresh,
      [BATCH],
      (files) => {
        calls.push(files);
        return { summary };
      },
      { base },
    );
    assert.deepEqual(result.fresh, fresh, JSON.stringify(summary));
    assert.equal(calls.length, 1, 'never retried');
  }
});

test('the reruns stop when their time is up, or at the deadline', () => {
  let clock = 0;
  const calls = [];
  const slow = (files) => {
    calls.push(files);
    clock += FLAKY_BUDGET_MS;
    return {
      summary: { tests: 30, failures: { 'src/flaky.test.mjs': [FLAKY] } },
    };
  };
  const result = excuseFlaky(fresh, [BATCH], slow, { now: () => clock });
  assert.equal(calls.length, 1);
  assert.deepEqual(result.fresh, fresh);
  assert.match(result.note, /no time left/);
  const late = excuseFlaky(fresh, [BATCH], reruns([]), {
    now: () => 100,
    deadline: 50,
  });
  assert.deepEqual(late.fresh, fresh);
  assert.match(late.note, /no time left/);
});

test('a rerun can be given a shorter limit, never a longer one', () => {
  assert.equal(runTimeoutMs({}), RUN_TIMEOUT_MS);
  assert.equal(runTimeoutMs({ GEV_UNIT_RUN_TIMEOUT_MS: '180000' }), 180_000);
  assert.equal(
    runTimeoutMs({ GEV_UNIT_RUN_TIMEOUT_MS: String(RUN_TIMEOUT_MS * 2) }),
    RUN_TIMEOUT_MS,
  );
  assert.equal(
    runTimeoutMs({ GEV_UNIT_RUN_TIMEOUT_MS: 'soon' }),
    RUN_TIMEOUT_MS,
  );
  assert.equal(runTimeoutMs({ GEV_UNIT_RUN_TIMEOUT_MS: '-1' }), RUN_TIMEOUT_MS);
});

test('the report names the flaky files it did not count', () => {
  const text = formatReport({
    status: 'clean',
    branch: 'HEAD',
    head: 'a'.repeat(40),
    upstream: 'upstream/main',
    upstream_head: 'b'.repeat(40),
    behind: 1,
    ahead: 1,
    upstream_changed: ['x'],
    overlap: [],
    conflicts: [],
    gates: [
      {
        name: 'unit tests (batched)',
        pass: true,
        tests: 9,
        seconds: 1,
        also_failing_on_branch: [],
        flaky: [
          { file: 'src/flaky.test.mjs', tests: ['x'], passed_on_rerun: 1 },
        ],
        tail: '',
      },
    ],
  });
  assert.ok(
    text.includes(
      'flaky (passed when its batch ran again), so not counted: `src/flaky.test.mjs` (rerun 1)',
    ),
    text,
  );
});

// End to end: a merged tree whose runner lists its batches and answers a
// together rerun from together.json.
const FLAKY_STUB = `import fs from 'node:fs';
const together = process.argv.includes('--together');
if (together) fs.writeFileSync('together-env.txt', String(process.env.GEV_UNIT_RUN_TIMEOUT_MS));
const failures = JSON.parse(fs.readFileSync(together ? 'together.json' : 'failures.json', 'utf8'));
console.log('stub');
console.log(JSON.stringify({ files: 3, tests: 6, pass: 5, fail: Object.keys(failures).length, failures, batches: [['src/known.test.mjs', 'src/other.test.mjs']] }));
`;

function flakyTree(t, failures, together) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-unit-flaky-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(
    path.join(dir, 'scripts/run-unit-tests-batched.mjs'),
    FLAKY_STUB,
  );
  fs.writeFileSync(path.join(dir, 'failures.json'), JSON.stringify(failures));
  fs.writeFileSync(path.join(dir, 'together.json'), JSON.stringify(together));
  return dir;
}

test('Windows rules: a batch-only failure its batch rerun passes is flaky; one it repeats fails', (t) => {
  const { root, head } = gateRepo({ 'src/known.test.mjs': ['always'] });
  const failures = {
    'src/known.test.mjs': ['always'],
    'src/other.test.mjs': [`${ALWAYS_NEW[2]}paints nothing [AssertionError]`],
  };
  const passedDir = flakyTree(t, failures, {
    'src/known.test.mjs': ['always'],
  });
  const passed = unitGate(passedDir, root, head, 'win32');
  assert.equal(passed.pass, true, passed.tail);
  assert.deepEqual(passed.flaky, [
    {
      file: 'src/other.test.mjs',
      tests: ['paints nothing [AssertionError]'],
      passed_on_rerun: 1,
    },
  ]);
  assert.deepEqual(passed.also_failing_on_branch, ['src/known.test.mjs']);
  assert.equal(
    fs.readFileSync(path.join(passedDir, 'together-env.txt'), 'utf8'),
    String(FLAKY_RUN_TIMEOUT_MS),
    'the rerun runs under the shorter limit',
  );
  const failed = unitGate(
    flakyTree(t, failures, {
      'src/known.test.mjs': ['always'],
      'src/other.test.mjs': ['paints nothing [AssertionError]'],
    }),
    root,
    head,
    'win32',
  );
  assert.equal(failed.pass, false);
  assert.equal(failed.flaky, undefined);
  assert.ok(failed.tail.includes('paints nothing'), failed.tail);
  assert.equal(worktrees(root), 1);
});

test('Windows rules: a failure the branch shares in the flaky file does not block it', (t) => {
  const { root, head } = gateRepo({
    'src/known.test.mjs': ['always'],
    'src/other.test.mjs': ['shared [Error]'],
  });
  const gate = unitGate(
    flakyTree(
      t,
      {
        'src/known.test.mjs': ['always'],
        'src/other.test.mjs': [
          'shared [Error]',
          `${ALWAYS_NEW[2]}paints nothing [AssertionError]`,
        ],
      },
      {
        'src/known.test.mjs': ['always'],
        'src/other.test.mjs': ['shared [Error]'],
      },
    ),
    root,
    head,
    'win32',
  );
  assert.equal(gate.pass, true, gate.tail);
  assert.equal(gate.flaky?.length, 1);
});
