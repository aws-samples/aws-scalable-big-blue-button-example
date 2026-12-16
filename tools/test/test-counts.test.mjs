// Tests for tools/test-counts.mjs (landing G16): the per-file test counts of a node:test run against the run's section
// of test/test-counts.json, as functions and as the reporter of a real `node --test` run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { countProblems, countTests, sectionsText } from '../test-counts.mjs';

const REPORTER = fileURLToPath(new URL('../test-counts.mjs', import.meta.url));
const ev = (type, file, extra = {}) => ({ type, data: { file, name: 't', nesting: 0, details: { type: 'test' }, ...extra } });

test('counts per file, relative to the directory: passed and failed tests, nested ones too; skipped and todo among them; suites and other events not', async () => {
  const counts = await countTests([
    ev('test:pass', '/w/test/a.test.ts'),
    ev('test:fail', '/w/test/a.test.ts'),
    ev('test:pass', '/w/test/a.test.ts', { nesting: 1 }),
    ev('test:pass', '/w/test/a.test.ts', { skip: 'needs root' }),
    ev('test:pass', '/w/test/b.test.ts', { todo: true }),
    ev('test:pass', '/w/test/b.test.ts', { skip: false }),
    ev('test:pass', '/w/test/b.test.ts', { details: { type: 'suite' } }),
    { type: 'test:start', data: { file: '/w/test/b.test.ts' } },
    { type: 'test:summary', data: { file: '/w/test/b.test.ts', counts: { tests: 9 } } },
    ev('test:fail', undefined),
  ], '/w');
  assert.deepEqual(counts, {
    'test/a.test.ts': { tests: 4, skipped: 1, todo: 0 },
    'test/b.test.ts': { tests: 2, skipped: 0, todo: 1 },
    '(no file)': { tests: 1, skipped: 0, todo: 0 },
  });
});

const expected = { 'test/a.test.ts': { tests: 4, skipped: 1, todo: 0 }, 'test/b.test.ts': { tests: 2, skipped: 0, todo: 1 } };
const actual = (a, b) => ({ ...(a && { 'test/a.test.ts': a }), ...(b && { 'test/b.test.ts': b }) });

test('equal counts: no problem; fewer skipped or todo than the ceiling (a test that skips by its environment runs): no problem', () => {
  assert.deepEqual(countProblems('core', actual(expected['test/a.test.ts'], expected['test/b.test.ts']), expected), []);
  assert.deepEqual(countProblems('core', actual({ tests: 4, skipped: 0, todo: 0 }, { tests: 2, skipped: 0, todo: 0 }), expected), []);
});

test('one test fewer, one test more, one more skipped, one more todo: each a problem of its file', () => {
  const b = expected['test/b.test.ts'];
  assert.deepEqual(countProblems('core', actual({ tests: 3, skipped: 1, todo: 0 }, b), expected),
    ['test/a.test.ts: 3 tests (1 skipped, 0 todo) reported, expected 4 tests (at most 1 skipped, at most 0 todo)']);
  assert.deepEqual(countProblems('core', actual({ tests: 5, skipped: 1, todo: 0 }, b), expected),
    ['test/a.test.ts: 5 tests (1 skipped, 0 todo) reported, expected 4 tests (at most 1 skipped, at most 0 todo)']);
  assert.deepEqual(countProblems('core', actual({ tests: 4, skipped: 2, todo: 0 }, b), expected),
    ['test/a.test.ts: 4 tests (2 skipped, 0 todo) reported, expected 4 tests (at most 1 skipped, at most 0 todo)']);
  assert.deepEqual(countProblems('core', actual({ tests: 4, skipped: 1, todo: 1 }, b), expected),
    ['test/a.test.ts: 4 tests (1 skipped, 1 todo) reported, expected 4 tests (at most 1 skipped, at most 0 todo)']);
});

test('a file of the section that reports nothing, a file outside the section, a run without a section', () => {
  assert.deepEqual(countProblems('core', actual(undefined, expected['test/b.test.ts']), expected),
    ['test/a.test.ts: no test reported, expected 4 tests (at most 1 skipped, at most 0 todo)']);
  assert.deepEqual(countProblems('core', { ...actual(expected['test/a.test.ts'], expected['test/b.test.ts']), 'test/c.test.ts': { tests: 1, skipped: 0, todo: 0 } }, expected),
    ['test/c.test.ts: 1 tests (0 skipped, 0 todo) reported, the file is not in run core']);
  assert.deepEqual(countProblems('scaler', {}, undefined), ['run scaler has no section in test/test-counts.json']);
});

test('the counts file text: runs and files sorted, one line per file, read back unchanged', () => {
  const sections = { scaler: { 'test/z.test.ts': { tests: 1, skipped: 0, todo: 0 } }, core: { 'test/b.test.ts': expected['test/b.test.ts'], 'test/a.test.ts': expected['test/a.test.ts'] } };
  const text = sectionsText(sections);
  assert.deepEqual(JSON.parse(text), sections);
  assert.ok(text.indexOf('"core"') < text.indexOf('"scaler"') && text.indexOf('a.test.ts') < text.indexOf('b.test.ts'), text);
  assert.match(text, /^ {4}"test\/a\.test\.ts": \{ "tests": 4, "skipped": 1, "todo": 0 \},$/m);
  assert.ok(text.endsWith('}\n'));
});

test('automation/package.json: each of the three node --test runs names its run, which has a section, adds this reporter, keeps spec on stdout and has no --test-force-exit', () => {
  const root = fileURLToPath(new URL('../../automation/', import.meta.url));
  const runs = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.test.split(' && ');
  const sections = JSON.parse(readFileSync(join(root, 'test/test-counts.json'), 'utf8'));
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map((r) => r.match(/^TEST_COUNTS_RUN=(\w+) node --test /)?.[1]).sort(), Object.keys(sections).sort());
  for (const r of runs) {
    assert.ok(r.includes(' --test-reporter=spec --test-reporter-destination=stdout --test-reporter=../tools/test-counts.mjs --test-reporter-destination=stderr '), r);
    assert.ok(!r.includes('--test-force-exit'), r);
  }
});

// A real `node --test` run in a temporary directory, with spec on stdout and this reporter on stderr, as in
// automation/package.json. Without NODE_TEST_CONTEXT, which this file's own runner sets, so the run is a runner of its own.
const dir = mkdtempSync(join(tmpdir(), 'test-counts-'));
after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, 'test'));
const FIXTURE = `import { describe, test } from 'node:test';
test('one', () => {});
test('two', async (t) => { await t.test('two, nested', () => {}); });
test('three', { skip: 'not here' }, () => {});
describe('a suite', () => { test('four', () => {}); });
`;
const nodeTest = (env, file = 'test/a.test.mjs') => spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
  `--test-reporter=${REPORTER}`, '--test-reporter-destination=stderr', file], { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, TEST_COUNTS_UPDATE: '', ...env } });
const counts = (tests, skipped = 1) => writeFileSync(join(dir, 'test/test-counts.json'), sectionsText({ r: { 'test/a.test.mjs': { tests, skipped, todo: 0 } } }));

test('node --test with the reporter: the matching count passes, a deleted test and a count one too high fail the run with exit code 1', () => {
  writeFileSync(join(dir, 'test/a.test.mjs'), FIXTURE);
  counts(5);
  const ok = nodeTest({ TEST_COUNTS_RUN: 'r' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stderr, /^test counts r: 5 tests in 1 files, as test\/test-counts\.json$/m);

  counts(6);
  const high = nodeTest({ TEST_COUNTS_RUN: 'r' });
  assert.equal(high.status, 1, high.stdout + high.stderr);
  assert.match(high.stderr, /test\/a\.test\.mjs: 5 tests \(1 skipped, 0 todo\) reported, expected 6 tests/);
  assert.match(high.stderr, /run `TEST_COUNTS_UPDATE=1 npm test` in automation\//);
  assert.match(high.stdout, /ℹ fail 0/);

  counts(5);
  writeFileSync(join(dir, 'test/a.test.mjs'), FIXTURE.replace("test('one', () => {});\n", ''));
  const deleted = nodeTest({ TEST_COUNTS_RUN: 'r' });
  assert.equal(deleted.status, 1, deleted.stdout + deleted.stderr);
  assert.match(deleted.stderr, /test\/a\.test\.mjs: 4 tests \(1 skipped, 0 todo\) reported, expected 5 tests/);
});

test('node --test with the reporter: no run name fails; a test switched to skip fails; the update writes the section and the next run passes', () => {
  writeFileSync(join(dir, 'test/a.test.mjs'), FIXTURE);
  counts(5);
  const unnamed = nodeTest({ TEST_COUNTS_RUN: '' });
  assert.equal(unnamed.status, 1);
  assert.match(unnamed.stderr, /TEST_COUNTS_RUN is not set, so the 5 tests of this run are not checked/);

  writeFileSync(join(dir, 'test/a.test.mjs'), FIXTURE.replace("test('one', () => {});", "test('one', { skip: true }, () => {});"));
  const skipped = nodeTest({ TEST_COUNTS_RUN: 'r' });
  assert.equal(skipped.status, 1, skipped.stdout + skipped.stderr);
  assert.match(skipped.stderr, /5 tests \(2 skipped, 0 todo\) reported, expected 5 tests \(at most 1 skipped/);

  const update = nodeTest({ TEST_COUNTS_RUN: 'r', TEST_COUNTS_UPDATE: '1' });
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'test/test-counts.json'), 'utf8')), { r: { 'test/a.test.mjs': { tests: 5, skipped: 2, todo: 0 } } });
  assert.equal(nodeTest({ TEST_COUNTS_RUN: 'r' }).status, 0);
});
