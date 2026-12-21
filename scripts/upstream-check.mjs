#!/usr/bin/env node
// Upstream merge check for the fork (docs/FORK-MAINTENANCE.md).
//
// Merges an upstream ref into a branch inside a temporary git worktree and
// reports: how far behind the branch is, which files both sides changed,
// conflicts (flagging Director, voice, camera and other fork-sensitive areas)
// and, with --gates, whether the merged tree passes the repository's gates.
// With --merge-rules, conflicts in the files both sides keep adding to (locale
// catalogs, the icon list in index.html, scripts/package-boundaries.json) are
// merged by the rules in merge-resolvers.mjs, which refuse whatever they cannot
// settle; what they merge is listed under `resolved`, with anything a person
// should check. Without it, as before, any conflict is reported as one (so
// `clean` still means git merges it alone, as upstream-sync.yml expects).
// With --gates the merge is committed in the temporary worktree and reported
// as `merge_commit`, so a branch can move to exactly the tree that was tested
// (with --message-file, the commit carries that message and the repository's
// own identity).
// On Windows the full unit gate also reruns the merged tree's failing test
// files on the branch itself, in a second temporary worktree, to tell new
// failures from ones the branch already has.
// The current checkout, its working tree and any running server are never
// touched; the merge worktree is removed afterwards unless --keep is given,
// and the branch one always is.
//
//   node scripts/upstream-check.mjs [--upstream upstream/main] [--branch HEAD]
//     [--fetch] [--gates quick|full] [--json] [--keep] [--summary file.md]
//     [--merge-rules] [--message-file merge-message.txt]
//
// Exit codes: 0 clean (and gates passed), 2 merge conflicts, 3 gate failure,
// 1 usage or git error. Uses only Node built-ins and git, so it can run under
// a privileged CI token without installing or executing upstream code (gates
// are opt-in and belong in an unprivileged job).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveConflict } from './merge-resolvers.mjs';

// Defined before anything runs: the command-line block below reads it.
export const SCRIPT_PATH = fileURLToPath(import.meta.url);

/** Fork-sensitive areas: overlap here needs a deliberate review. */
export const SENSITIVE_AREAS = Object.freeze([
  ['director', /(^|\/)director|Director/i],
  ['voice', /(^|\/)(voice|localVoice)\/|voice/i],
  ['camera', /camera|navigation|cockpit/i],
  [
    'autopilot-hooks',
    /^(src\/app\/tools\.js|context\.html|style\.css|src\/standalone\/tools\.js|server\/providers\/local\.js)$/,
  ],
  ['i18n', /^src\/i18n\/locales\//],
  ['dependencies', /^(package\.json|package-lock\.json)$/],
  ['ci', /^\.github\//],
]);

/** Areas a path belongs to. */
export function areasOf(file) {
  return SENSITIVE_AREAS.filter(([, pattern]) => pattern.test(file)).map(
    ([name]) => name,
  );
}

const QUICK_TESTS = [
  'src/intel',
  'server/providers/intel',
  'server/providers/localVoice',
  'src/voice/localVoice.test.mjs',
];

function parseArgs(argv) {
  const options = {
    upstream: 'upstream/main',
    branch: 'HEAD',
    fetch: false,
    gates: null,
    json: false,
    keep: false,
    summary: null,
    messageFile: null,
    mergeRules: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--upstream') options.upstream = argv[++i];
    else if (arg === '--branch') options.branch = argv[++i];
    else if (arg === '--gates') options.gates = argv[++i];
    else if (arg === '--fetch') options.fetch = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--summary') options.summary = argv[++i];
    else if (arg === '--message-file') options.messageFile = argv[++i];
    else if (arg === '--merge-rules') options.mergeRules = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (options.gates && !['quick', 'full'].includes(options.gates))
    throw new Error('--gates must be quick or full');
  if (!options.upstream || !options.branch)
    throw new Error('--upstream and --branch need a value');
  if (options.messageFile !== null && !options.messageFile)
    throw new Error('--message-file needs a value');
  if (options.messageFile && !options.gates)
    throw new Error('--message-file needs --gates: only a gated run commits');
  return options;
}

function git(cwd, args, { allowFail = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0 && !allowFail)
    throw new Error(
      `git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`,
    );
  return { ok: result.status === 0, out: (result.stdout || '').trim() };
}

const lines = (text) => (text ? text.split('\n').filter(Boolean) : []);

/** npm through this Node, without a shell, so arguments are never re-parsed. */
function npmCli() {
  const dir = path.dirname(process.execPath);
  const cli = [
    process.env.npm_execpath,
    path.join(dir, 'node_modules/npm/bin/npm-cli.js'),
    path.join(dir, '../lib/node_modules/npm/bin/npm-cli.js'),
  ].find((file) => file && /npm-cli\.js$/.test(file) && fs.existsSync(file));
  if (!cli) throw new Error('npm-cli.js not found next to this Node');
  return cli;
}

function runGate(cwd, name, args) {
  const started = Date.now();
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: '1' },
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  // A node --test run that matched no tests must not pass silently.
  const tests = Number(/^ℹ tests (\d+)/m.exec(output)?.[1]);
  const pass = result.status === 0 && tests !== 0;
  return {
    name,
    pass,
    seconds: Math.round((Date.now() - started) / 1000),
    ...(Number.isFinite(tests) ? { tests } : {}),
    tail: pass ? '' : output.split('\n').slice(-25).join('\n'),
  };
}

/** Remove a temporary worktree: its node_modules link first, so no delete follows it. */
function removeWorktree(root, dir, added) {
  const link = path.join(dir, 'node_modules');
  try {
    if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
  } catch {
    // no link
  }
  if (added)
    git(root, ['worktree', 'remove', '--force', dir], { allowFail: true });
  fs.rmSync(dir, { recursive: true, force: true });
  git(root, ['worktree', 'prune'], { allowFail: true });
}

/**
 * The batched unit run (scripts/run-unit-tests-batched.mjs) in `cwd`: the
 * tree's own runner, or this checker's copy when the tree predates it.
 */
function batchedUnitRun(
  cwd,
  files = null,
  { together = false, timeoutMs = null } = {},
) {
  const own = path.join(cwd, 'scripts/run-unit-tests-batched.mjs');
  const result = spawnSync(
    process.execPath,
    [
      fs.existsSync(own)
        ? own
        : path.join(path.dirname(SCRIPT_PATH), 'run-unit-tests-batched.mjs'),
      '--json',
      ...(files ? ['--files', files.join(',')] : []),
      ...(together ? ['--together'] : []),
    ],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        PUPPETEER_SKIP_DOWNLOAD: '1',
        ...(timeoutMs ? { GEV_UNIT_RUN_TIMEOUT_MS: String(timeoutMs) } : {}),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const last = (result.stdout ?? '').trim().split('\n').at(-1) ?? '';
  try {
    return { summary: JSON.parse(last), output };
  } catch {
    return { summary: null, output };
  }
}

/**
 * The batched runner's prefixes for failures that never match the branch's
 * (ALWAYS_NEW in scripts/run-unit-tests-batched.mjs, kept equal by a test).
 * Copied, not imported: importing the runner would load the tree's
 * run-unit-tests.mjs into this process even without --gates.
 */
export const ALWAYS_NEW_PREFIXES = Object.freeze([
  '(whole file) ',
  '(unattributed) ',
  '(only in a batch) ',
]);

/**
 * Failing tests in `merged` that do not also fail in `base`, by file. A test
 * matches by its name, repeats counted: two failures named alike against one
 * on the branch leave one new. A whole-file failure, a run that named nothing,
 * a batch-only failure, or a file `base` does not have always counts.
 */
export function newFailures(merged, base) {
  const fresh = {};
  for (const [file, names] of Object.entries(merged)) {
    const known = [...(base[file] ?? [])];
    const added = names.filter((name) => {
      if (ALWAYS_NEW_PREFIXES.some((prefix) => name.startsWith(prefix)))
        return true;
      const at = known.indexOf(name);
      if (at < 0) return true;
      known.splice(at, 1);
      return false;
    });
    if (added.length) fresh[file] = added;
  }
  return fresh;
}

/** How often a batch with a new failure is run again before it counts. */
export const FLAKY_RERUNS = 3;

/** New failures in more batches than this are a broken merge: not rerun. */
export const FLAKY_BATCHES = 3;

/** The reruns' time, all together, which bounds the gate's. */
export const FLAKY_BUDGET_MS = 6 * 60_000;

/** One rerun's limit: a batch takes 70 to 100 seconds. */
export const FLAKY_RUN_TIMEOUT_MS = 3 * 60_000;

/** No rerun starts once the unit gate has run this long (the task has an hour). */
export const FLAKY_DEADLINE_MS = 40 * 60_000;

/** A test's key without the batch-only mark. */
const bareKey = (name) =>
  name.startsWith(ALWAYS_NEW_PREFIXES[2])
    ? name.slice(ALWAYS_NEW_PREFIXES[2].length)
    : name;

/** A whole-file failure or one that named nothing: never excused. */
const strictKey = (name) =>
  name.startsWith(ALWAYS_NEW_PREFIXES[0]) ||
  name.startsWith(ALWAYS_NEW_PREFIXES[1]);

const isRecord = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Fork: new failures (newFailures) that a rerun does not repeat are flaky,
 * not broken. Each file with a new failure has its batch (`batches`, as the
 * merged run ran them) run again, together as before, up to FLAKY_RERUNS
 * times, and is excused once a rerun fails nothing in it that the branch
 * (`base`, the branch rerun's failures) does not fail too: any other failure
 * in it, whatever its name or error, means it is not excused, and so does
 * one in another file of the batch (a failure that moves between files,
 * two tests sharing a port, is still the batch failing). All or
 * nothing: the reruns happen only when every new failure could be excused,
 * and the gate passes only when every one was. So nothing is rerun when a
 * new failure is a whole-file or unnamed one, is filed under a batch rather
 * than a file, or is in no batch (so cannot be rerun with its batch),
 * nor when new failures span more than FLAKY_BATCHES batches; and the reruns
 * stop at the first file that fails all of its own, at a rerun cut short
 * (no summary, no tests, or a failure it could not file under a file of the
 * batch: a timeout, a crash, a helper module's test), past `budgetMs` of
 * reruns, or at `deadline`. `rerun(files)` runs files together and returns
 * { summary }. Returns `{ fresh, flaky, note }`: `fresh` what still counts
 * (all of it, unless all was excused), `flaky` what was excused, for the
 * report ([{ file, tests, passed_on_rerun }]), `note` why reruns stopped.
 */
export function excuseFlaky(
  fresh,
  batches,
  rerun,
  {
    base = {},
    attempts = FLAKY_RERUNS,
    maxBatches = FLAKY_BATCHES,
    budgetMs = FLAKY_BUDGET_MS,
    deadline = Infinity,
    now = Date.now,
  } = {},
) {
  const counted = (note = '') => ({ fresh, flaky: [], note });
  const entries = Object.entries(fresh);
  if (!entries.length) return counted();
  const batchOf = new Map();
  for (const batch of Array.isArray(batches) ? batches : [])
    for (const file of batch) if (!batchOf.has(file)) batchOf.set(file, batch);
  const pending = new Map(); // batch -> files with new failures
  for (const [file, names] of entries) {
    const batch = batchOf.get(file);
    if (!batch || names.some(strictKey)) return counted();
    if (!pending.has(batch)) pending.set(batch, new Set());
    pending.get(batch).add(file);
  }
  if (pending.size > maxBatches)
    return counted(
      `new failures in ${pending.size} batches, more than a flaky test makes: not rerun`,
    );
  const started = now();
  const flaky = [];
  for (const [batch, open] of pending) {
    for (let attempt = 1; open.size; attempt++) {
      if (attempt > attempts)
        return counted(
          `${[...open].join(', ')} failed again on all ${attempts} reruns of its batch`,
        );
      if (now() - started >= budgetMs || now() >= deadline)
        return counted('no time left to rerun the batch');
      const summary = rerun(batch)?.summary;
      const again = summary?.failures;
      const cut =
        !isRecord(summary) ||
        !(summary.tests > 0) ||
        !isRecord(again) ||
        Object.entries(again).some(
          ([file, names]) =>
            !batch.includes(file) ||
            !Array.isArray(names) ||
            names.some(strictKey),
        );
      if (cut)
        return counted(
          `a rerun of the batch of ${[...open].join(', ')} was cut short`,
        );
      const repeated = newFailures(again, base);
      const elsewhere = Object.keys(repeated).filter((file) => !open.has(file));
      if (elsewhere.length)
        return counted(
          `a rerun of the batch of ${[...open].join(', ')} failed ${elsewhere.join(', ')} instead`,
        );
      for (const file of [...open]) {
        if (repeated[file]) continue;
        flaky.push({
          file,
          tests: fresh[file].map(bareKey),
          passed_on_rerun: attempt,
        });
        open.delete(file);
      }
    }
  }
  return { fresh: {}, flaky, note: '' };
}

/** The new failures with their first error lines, for the report. */
function describeFailures(fresh, errors = {}) {
  const out = {};
  for (const [file, names] of Object.entries(fresh)) {
    const lines = [...(errors[file] ?? [])];
    out[file] = names.map((name) => {
      const at = lines.findIndex(
        (line) => line === name || line.startsWith(`${name} — `),
      );
      return at >= 0 ? lines.splice(at, 1)[0] : name;
    });
  }
  return out;
}

/**
 * The full unit gate. `npm test` passes every test file on one command line,
 * which Windows refuses (ENAMETOOLONG) at the suite's size, so the files run in
 * batches. On Windows a few upstream test files also always fail (path
 * separators; Linux CI runs them), so there a failure counts only when the same
 * test passes on the branch as it is: those files are rerun in a second
 * worktree at `head`. Everywhere else, any failure fails the gate.
 */
export function unitGate(dir, root, head, platform = process.platform) {
  const name = 'unit tests (batched)';
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  const merged = batchedUnitRun(dir);
  if (!merged.summary)
    return {
      name,
      pass: false,
      seconds: seconds(),
      tail: merged.output.split('\n').slice(-25).join('\n'),
    };
  const { tests, failures, errors } = merged.summary;
  const failing = Object.keys(failures);
  const gate = { name, tests, seconds: 0 };
  if (tests === 0 || !failing.length || platform !== 'win32') {
    const pass = tests > 0 && !failing.length;
    return {
      ...gate,
      pass,
      seconds: seconds(),
      tail: pass
        ? ''
        : JSON.stringify(describeFailures(failures, errors), null, 1).slice(
            0,
            4000,
          ),
    };
  }
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-upstream-base-'));
  let added = false;
  let base;
  try {
    git(root, ['worktree', 'add', '--quiet', '--detach', baseDir, head]);
    added = true;
    fs.symlinkSync(
      path.join(root, 'node_modules'),
      path.join(baseDir, 'node_modules'),
      'junction',
    );
    const present = failing.filter((file) =>
      fs.existsSync(path.join(baseDir, file)),
    );
    base = present.length ? batchedUnitRun(baseDir, present) : null;
  } finally {
    removeWorktree(root, baseDir, added);
  }
  if (base && !base.summary)
    return {
      ...gate,
      pass: false,
      seconds: seconds(),
      tail: `the branch rerun of ${failing.join(', ')} gave no summary:\n${base.output.split('\n').slice(-20).join('\n')}`,
    };
  const shared = newFailures(failures, base?.summary.failures ?? {});
  // Fork: a new failure that a rerun of its batch does not repeat is flaky.
  const { fresh, flaky, note } = excuseFlaky(
    shared,
    merged.summary.batches,
    (files) =>
      batchedUnitRun(dir, files, {
        together: true,
        timeoutMs: FLAKY_RUN_TIMEOUT_MS,
      }),
    {
      base: base?.summary.failures ?? {},
      deadline: started + FLAKY_DEADLINE_MS,
    },
  );
  const pass = !Object.keys(fresh).length;
  return {
    ...gate,
    pass,
    seconds: seconds(),
    // Named in the report either way, so a person sees what was tolerated.
    also_failing_on_branch: failing.filter((file) => !shared[file]),
    ...(flaky.length ? { flaky } : {}),
    tail: pass
      ? ''
      : `new failures (they pass on the branch${note ? `; ${note}` : ''}):\n${JSON.stringify(describeFailures(fresh, errors), null, 1).slice(0, 4000)}`,
  };
}

function runGates(dir, root, level, upstreamChanged, head) {
  const cli = npmCli();
  const npm = (name, ...args) => runGate(dir, name, [cli, ...args]);
  const gates = [];
  // Reuse installed dependencies unless upstream changed them.
  if (upstreamChanged.some((f) => /^package(-lock)?\.json$/.test(f)))
    gates.push(npm('npm ci', 'ci'));
  else
    fs.symlinkSync(
      path.join(root, 'node_modules'),
      path.join(dir, 'node_modules'),
      'junction',
    );
  if (gates.some((g) => !g.pass)) return gates;
  gates.push(npm('format:check', 'run', 'format:check'));
  gates.push(npm('check:boundaries', 'run', 'check:boundaries'));
  // Catalog completeness, and zh-Hant still the one generated from zh-CN.
  gates.push(npm('i18n', 'run', 'i18n'));
  if (level === 'full') gates.push(unitGate(dir, root, head));
  else
    gates.push(
      runGate(dir, 'autopilot and voice tests', [
        '--test',
        ...QUICK_TESTS.map((p) => (p.endsWith('.mjs') ? p : `${p}/*.test.mjs`)),
      ]),
    );
  gates.push(npm('build', 'run', 'build'));
  return gates;
}

/** Run the check; returns the report (never throws for merge conflicts). */
export function upstreamCheck(options, cwd = process.cwd()) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']).out;
  if (options.fetch) {
    const remote = options.upstream.split('/')[0];
    git(root, ['fetch', '--quiet', remote]);
  }
  const head = git(root, [
    'rev-parse',
    '--verify',
    `${options.branch}^{commit}`,
  ]).out;
  const upstream = git(root, [
    'rev-parse',
    '--verify',
    `${options.upstream}^{commit}`,
  ]).out;
  const base = git(root, ['merge-base', head, upstream]).out;
  const behind = Number(
    git(root, ['rev-list', '--count', `${head}..${upstream}`]).out,
  );
  const ahead = Number(
    git(root, ['rev-list', '--count', `${upstream}..${head}`]).out,
  );
  const report = {
    branch: options.branch,
    upstream: options.upstream,
    head,
    upstream_head: upstream,
    merge_base: base,
    behind,
    ahead,
    upstream_changed: [],
    overlap: [],
    conflicts: [],
    resolved: [],
    gates: [],
    status: 'up_to_date',
  };
  if (behind === 0) return report;
  report.upstream_changed = lines(
    git(root, ['diff', '--name-only', base, upstream]).out,
  );
  const forkChanged = new Set(
    lines(git(root, ['diff', '--name-only', base, head]).out),
  );
  report.overlap = report.upstream_changed
    .filter((f) => forkChanged.has(f))
    .map((file) => ({ file, areas: areasOf(file) }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-upstream-check-'));
  let added = false;
  // The worktree's node_modules may be a junction to the real one: remove
  // the link itself first, so no recursive delete can ever follow it.
  const cleanup = () => removeWorktree(root, dir, added);
  // Ctrl+C or a stop request still cleans up before exiting.
  const interrupted = (signal) => {
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  try {
    git(root, ['worktree', 'add', '--quiet', '--detach', dir, head]);
    added = true;
    const identity = [
      '-c',
      'user.name=upstream-check',
      '-c',
      'user.email=upstream-check@localhost',
    ];
    const merge = git(
      dir,
      [...identity, 'merge', '--no-ff', '--no-commit', upstream],
      {
        allowFail: true,
      },
    );
    const conflicted = lines(
      git(dir, ['diff', '--name-only', '--diff-filter=U']).out,
    );
    for (const file of conflicted) {
      const outcome = options.mergeRules
        ? resolveConflict(dir, file)
        : { rule: null, refused: 'merge rules not asked for' };
      if (outcome.refused)
        report.conflicts.push({
          file,
          areas: areasOf(file),
          ...(outcome.rule
            ? { rule: outcome.rule, refused: outcome.refused }
            : {}),
        });
      else
        report.resolved.push({
          file,
          rule: outcome.rule,
          notes: outcome.notes,
          repeated: outcome.repeated ?? [],
        });
    }
    // A merge that failed for anything but the conflicts just settled, or
    // left any path unmerged, still needs a person.
    const unmerged = lines(git(dir, ['ls-files', '--unmerged']).out);
    if (!merge.ok && !conflicted.length)
      report.conflicts.push({ file: '(merge failed)', areas: [] });
    else if (unmerged.length && !report.conflicts.length)
      report.conflicts.push({ file: '(paths still unmerged)', areas: [] });
    if (report.conflicts.length) {
      report.status = 'conflicts';
      return report;
    }
    report.status = 'clean';
    if (options.gates) {
      if (options.messageFile) {
        const message = withResolved(
          fs.readFileSync(options.messageFile, 'utf8'),
          report.resolved,
        );
        const file = `${dir}-message.txt`;
        fs.writeFileSync(file, message);
        try {
          git(dir, ['commit', '--quiet', '--no-verify', '-F', file]);
        } finally {
          fs.rmSync(file, { force: true });
        }
      } else
        git(dir, [
          ...identity,
          'commit',
          '--quiet',
          '--no-verify',
          '-m',
          'upstream-check merge',
        ]);
      report.merge_commit = git(dir, ['rev-parse', 'HEAD']).out;
      // Reachable until the next gated run, so nothing can prune it before the
      // branch is moved to it once the worktree is gone.
      git(root, [
        'update-ref',
        'refs/upstream-check/last',
        report.merge_commit,
      ]);
      report.gates = runGates(
        dir,
        root,
        options.gates,
        report.upstream_changed,
        head,
      );
      if (report.gates.some((g) => !g.pass)) report.status = 'gates_failed';
    }
    return report;
  } finally {
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
    if (options.keep && added) report.worktree = dir;
    else cleanup();
  }
}

/**
 * The commit message with the rule-merged files named, and under each what a
 * person should check, before any trailer block (Co-Authored-By: …) so the
 * trailers stay last. The commit keeps that list where a note could be lost.
 */
export function withResolved(message, resolved) {
  const text = message.replace(/\s+$/, '');
  if (!resolved.length) return `${text}\n`;
  const list = [
    'Conflicts merged by rule (scripts/merge-resolvers.mjs):',
    ...resolved.flatMap(({ file, rule, notes = [], repeated = [] }) => [
      `- ${file} (${rule})`,
      ...notes.map((note) => `  - check: ${note}`),
      ...repeated.map((key) => `  - held twice, last value kept: ${key}`),
    ]),
  ].join('\n');
  const paragraphs = text.split(/\n{2,}/);
  const last = paragraphs.at(-1);
  const trailers =
    paragraphs.length > 1 &&
    last.split('\n').every((line) => /^[A-Za-z][\w-]*: \S/.test(line));
  if (trailers) paragraphs.splice(-1, 0, list);
  else paragraphs.push(list);
  return `${paragraphs.join('\n\n')}\n`;
}

/** Markdown summary for a terminal, an issue or a job summary. */
export function formatReport(report) {
  const out = [
    `## Upstream check: ${report.status.replace('_', ' ')}`,
    '',
    `- \`${report.branch}\` (${report.head.slice(0, 8)}) is ${report.behind} commit(s) behind and ${report.ahead} ahead of \`${report.upstream}\` (${report.upstream_head.slice(0, 8)}).`,
  ];
  if (report.behind === 0) return out.join('\n');
  out.push(
    `- Upstream changed ${report.upstream_changed.length} file(s); ${report.overlap.length} also changed by the fork.`,
  );
  const list = (title, items) => {
    if (!items.length) return;
    out.push('', `### ${title}`, '');
    for (const { file, areas, rule, refused } of items) {
      out.push(`- \`${file}\`${areas.length ? ` (${areas.join(', ')})` : ''}`);
      if (refused) out.push(`  - not merged by the ${rule} rule: ${refused}`);
    }
  };
  list('Merge conflicts', report.conflicts);
  if (report.resolved?.length) {
    out.push('', '### Merged by rule', '');
    for (const { file, rule, notes, repeated = [] } of report.resolved) {
      out.push(`- \`${file}\` (${rule})`);
      for (const note of notes) out.push(`  - check: ${note}`);
      for (const key of repeated)
        out.push(`  - held twice, last value kept: ${key}`);
    }
  }
  list('Changed on both sides', report.overlap);
  if (report.gates.length) {
    out.push('', '### Gates', '');
    for (const g of report.gates)
      out.push(
        `- ${g.pass ? 'PASS' : 'FAIL'} ${g.name}${g.tests === undefined ? '' : ` (${g.tests} tests)`} (${g.seconds}s)${g.also_failing_on_branch?.length ? `; failing on the branch too, so not counted: ${g.also_failing_on_branch.map((f) => `\`${f}\``).join(', ')}` : ''}${g.flaky?.length ? `; flaky (passed when its batch ran again), so not counted: ${g.flaky.map(({ file, passed_on_rerun }) => `\`${file}\` (rerun ${passed_on_rerun})`).join(', ')}` : ''}`,
      );
    for (const g of report.gates.filter((x) => !x.pass))
      out.push(
        '',
        `<details><summary>${g.name} output</summary>`,
        '',
        '```',
        g.tail,
        '```',
        '',
        '</details>',
      );
  }
  if (report.worktree) out.push('', `Worktree kept at \`${report.worktree}\`.`);
  return out.join('\n');
}

const EXIT = { up_to_date: 0, clean: 0, conflicts: 2, gates_failed: 3 };

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    const report = upstreamCheck(options);
    // Markdown for a pull request, an issue or a job summary.
    if (options.summary)
      fs.writeFileSync(
        options.summary,
        `${formatReport(report)}
`,
      );
    console.log(
      options.json ? JSON.stringify(report, null, 2) : formatReport(report),
    );
    process.exitCode = EXIT[report.status] ?? 1;
  } catch (error) {
    console.error(`upstream-check: ${error.message}`);
    process.exitCode = 1;
  }
}
