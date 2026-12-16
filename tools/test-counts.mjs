// Test count gate of automation/ `npm test` (landing G16), as a node:test reporter. Each of the three `node --test`
// runs of automation/package.json `test` names its run in TEST_COUNTS_RUN and adds this reporter. It counts the tests
// the run reported, per test file (tests, of them skipped, of them todo), and compares them with the run's section of
// test/test-counts.json (relative to the run's directory). The run fails (exit code 1) when a file of the section
// reports another number of tests or more skipped or todo tests than the section, when a file of the section reports
// nothing, or when a file outside the section reports tests: a lost, deleted or newly skipped test is no longer a green
// run. Skipped and todo are ceilings, not exact counts, because a test may skip by its environment (test/
// recording-worker.test.ts runs one test only as root, as in the CI job). With TEST_COUNTS_UPDATE=1 the reporter
// writes the section instead (`TEST_COUNTS_UPDATE=1 npm test` in automation/).
//
// The reporter runs in the parent `node --test` process and counts the test:pass and test:fail events it receives,
// the same events the parent's summary counts; a suite is not a test. node:test leaves process.exitCode at 1 once a
// reporter set it; tools/test/test-counts.test.mjs runs `node --test` with this reporter to hold that.
import { readFileSync, writeFileSync } from 'node:fs';
import { relative, sep } from 'node:path';

export const COUNTS_FILE = 'test/test-counts.json';
export const UPDATE_COMMAND = 'TEST_COUNTS_UPDATE=1 npm test';

/**
 * Per-file counts of a stream of node:test events.
 * @param {AsyncIterable<{ type: string, data: any }> | Iterable<{ type: string, data: any }>} events
 * @param {string} cwd
 * @returns {Promise<Record<string, { tests: number, skipped: number, todo: number }>>}
 */
export async function countTests(events, cwd) {
  const counts = {};
  for await (const { type, data } of events) {
    if ((type !== 'test:pass' && type !== 'test:fail') || data.details?.type === 'suite') continue;
    const file = data.file === undefined ? '(no file)' : relative(cwd, data.file).split(sep).join('/');
    const c = (counts[file] ??= { tests: 0, skipped: 0, todo: 0 });
    c.tests += 1;
    if (data.skip !== undefined && data.skip !== false) c.skipped += 1;
    if (data.todo !== undefined && data.todo !== false) c.todo += 1;
  }
  return counts;
}

/**
 * Differences between the counts of a run and its expected section; empty when the run matches it (tests equal,
 * skipped and todo at most as expected).
 * @param {string} run
 * @param {Record<string, { tests: number, skipped: number, todo: number }>} actual
 * @param {Record<string, { tests: number, skipped: number, todo: number }> | undefined} expected
 * @returns {string[]}
 */
export function countProblems(run, actual, expected) {
  if (expected === undefined) return [`run ${run} has no section in ${COUNTS_FILE}`];
  const problems = [];
  const show = (c, most = '') => `${c.tests} tests (${most}${c.skipped} skipped, ${most}${c.todo} todo)`;
  for (const file of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
    const a = actual[file];
    const e = expected[file];
    if (a === undefined) problems.push(`${file}: no test reported, expected ${show(e, 'at most ')}`);
    else if (e === undefined) problems.push(`${file}: ${show(a)} reported, the file is not in run ${run}`);
    else if (a.tests !== e.tests || a.skipped > e.skipped || a.todo > e.todo) problems.push(`${file}: ${show(a)} reported, expected ${show(e, 'at most ')}`);
  }
  return problems;
}

/** The text of test/test-counts.json: runs and files sorted, one line per file. */
export function sectionsText(sections) {
  const runs = Object.keys(sections).sort().map((run) => {
    const files = Object.keys(sections[run]).sort().map((f) => {
      const c = sections[run][f];
      return `    ${JSON.stringify(f)}: { "tests": ${c.tests}, "skipped": ${c.skipped}, "todo": ${c.todo} }`;
    });
    return `  ${JSON.stringify(run)}: {\n${files.join(',\n')}\n  }`;
  });
  return `{\n${runs.join(',\n')}\n}\n`;
}

export default async function* testCounts(source) {
  const run = process.env.TEST_COUNTS_RUN;
  const counts = await countTests(source, process.cwd());
  const total = Object.values(counts).reduce((n, c) => n + c.tests, 0);
  if (!run) {
    process.exitCode = 1;
    yield `test counts: TEST_COUNTS_RUN is not set, so the ${total} tests of this run are not checked\n`;
    return;
  }
  let sections = {};
  try {
    sections = JSON.parse(readFileSync(COUNTS_FILE, 'utf8'));
  } catch (err) {
    if (process.env.TEST_COUNTS_UPDATE !== '1') {
      process.exitCode = 1;
      yield `test counts ${run}: cannot read ${COUNTS_FILE}: ${err.message}\n`;
      return;
    }
  }
  if (process.env.TEST_COUNTS_UPDATE === '1') {
    sections[run] = counts;
    writeFileSync(COUNTS_FILE, sectionsText(sections));
    yield `test counts ${run}: wrote ${total} tests in ${Object.keys(counts).length} files to ${COUNTS_FILE}\n`;
    return;
  }
  const problems = countProblems(run, counts, sections[run]);
  if (problems.length > 0) {
    process.exitCode = 1;
    yield `test counts ${run}: ${problems.length} file(s) differ from ${COUNTS_FILE}; if the change of tests is intended, run \`${UPDATE_COMMAND}\` in automation/\n${problems.map((p) => `  ${p}\n`).join('')}`;
    return;
  }
  yield `test counts ${run}: ${total} tests in ${Object.keys(counts).length} files, as ${COUNTS_FILE}\n`;
}
