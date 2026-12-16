// The load profile loop of src/load/orchestrate.ts, run unchanged on a fake clock against a simulated stage
// (test/harness/: loader hooks replace AWS, Playwright, Greenlight, Scalelite and the secrets; no network, no AWS call).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');

/** One lecture run of 6, 12, 18 bots (one task per step, `holdMin` hold) in scenario `scen` (test/harness/register.mjs). */
function lecture(scen: object, holdMin = 3) {
  const out = mkdtempSync(join(tmpdir(), 'bbb-orchestrate-'));
  try {
    const r = spawnSync(process.execPath, ['--import', './test/harness/register.mjs', 'src/load/orchestrate.ts', '--target', 'h', '--out', out, '--profile', 'lecture', '--steps', '6,12,18', '--hold-min', String(holdMin), '--lead-min', '1'], { cwd: root, env: { ...process.env, SCEN: JSON.stringify(scen) }, encoding: 'utf8', timeout: 60_000 });
    const launched = /HARNESS: RunTask (\d+)/.exec(r.stdout)?.[1];
    assert.ok(launched, `the harness did not finish (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
    const summary = join(out, 'summary.json'); // absent when the run stopped before its first task
    return { exit: r.status, launched: Number(launched), log: readFileSync(join(out, 'progress.log'), 'utf8'), summary: existsSync(summary) ? JSON.parse(readFileSync(summary, 'utf8')) : undefined };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

// owner-order: 2026-11-24 (S1-01b: the load profiles stop at their first failing step; verifier findings 1 to 3)
test('a profile run judges each step before the next launch and stops after the first that failed', () => {
  // Host CPU 75 % once more than 6 bots are joined: step 1 passes, step 2 fails, step 3 never launches.
  const r = lecture({ cpu: [[6, 75]] });
  assert.equal(r.launched, 2, 'no task after the stop, and step 2 launched after step 1 passed');
  assert.match(r.log, /step 1: PASS/);
  assert.match(r.log, /STOP at the first failing step 2: host CPU, one-minute maximum = 75 % \(limit <= 70 %\)/);
  assert.doesNotMatch(r.log, /step 3: launching/);
  assert.equal(r.exit, 1);
  assert.equal(r.summary.pass, false);
  assert.deepEqual(r.summary.steps.map((s: { pass: boolean }) => s.pass), [true, false]);
  assert.deepEqual(r.summary.saturation, { stepsRun: 2, firstFailingStep: 2, firstViolation: ['host CPU, one-minute maximum = 75 % (limit <= 70 %)'], passedBots: 6, hosts: 1, seatsPerHost: 6 });
});

test('a profile run in which every step passes exits 0: SCALE-1 and SCALE-2 are left out', () => {
  const r = lecture({});
  assert.equal(r.launched, 3);
  assert.equal(r.exit, 0, r.log);
  assert.equal(r.summary.pass, true);
  assert.doesNotMatch(r.log, /SCALE-1|SCALE-2/);
  assert.equal(r.summary.scaleOut, 'not judged in a load profile');
  assert.equal(r.summary.scaleIn, 'not judged in a load profile');
  assert.deepEqual(r.summary.saturation, { stepsRun: 3, firstViolation: [], passedBots: 18, hosts: 1, seatsPerHost: 18 });
});

test('seats per host count the hosts that carried the joins, not a second host without a meeting', () => {
  // From 9 joined bots a second host runs; every join of the lecture is on bbb1.example. Step 3 fails at 75 %.
  const r = lecture({ secondHostOver: 8, cpu: [[12, 75]] });
  assert.match(r.log, /hosts 2, /);
  assert.deepEqual(r.summary.saturation, { stepsRun: 3, firstFailingStep: 3, firstViolation: ['host CPU, one-minute maximum = 75 % (limit <= 70 %)'], passedBots: 12, hosts: 1, seatsPerHost: 12 });
});

test('a task that does not start aborts the run, and summary.json is redacted', () => {
  const r = lecture({ failTaskFrom: 2, stopReason: 'CannotPullContainerError: dial tcp 10.0.1.5:443: i/o timeout' });
  assert.equal(r.launched, 3);
  assert.equal(r.exit, 1);
  assert.equal(r.summary.pass, false);
  assert.equal(r.summary.aborted, 'a task of step 3 stopped at start: CannotPullContainerError: dial tcp <ipv4>:443: i/o timeout');
  assert.equal(r.summary.steps.length, 2);
  assert.doesNotMatch(JSON.stringify(r.summary) + r.log, /10\.0\.1\.5/);
});

// owner-order: 2026-11-25 (S1-01c step 0: the account's rule quota is read at run time, not assumed to be 60)
test('the rule quota comes from Service Quotas at run time, and a group that would pass it stops the run before any task', () => {
  // The harness admits one group without rules and a generator list of 40 entries: it uses 40 rules.
  const over = lecture({ quota: 39 });
  assert.equal(over.exit, 2);
  assert.equal(over.launched, 0);
  assert.match(over.log, /rule quota per security group: 39 \(applied to the account\)/);
  assert.match(over.log, /rule quota of sg-1: 40 of 39 with the generator's list/);
  assert.match(over.log, /STOP: an admitted group would pass 39 rules/);
  const fits = lecture({ quota: 40 });
  assert.equal(fits.exit, 0, fits.log);
  assert.equal(fits.launched, 3);
  // No applied value: the AWS default holds.
  const byDefault = lecture({ quota: null, quotaDefault: 39 });
  assert.equal(byDefault.exit, 2);
  assert.equal(byDefault.launched, 0);
  assert.match(byDefault.log, /rule quota per security group: 39 \(AWS default\)/);
  assert.match(byDefault.log, /rule quota L-0EA8095F in eu-central-1: GetServiceQuotaCommand: NoSuchResourceException/);
  // Neither can be read: no run on a guessed quota.
  const unread = lecture({ quota: null, quotaDefault: null });
  assert.equal(unread.exit, 2);
  assert.equal(unread.launched, 0);
  assert.match(unread.log, /STOP: the rule quota L-0EA8095F of Service Quotas could not be read/);
  assert.match(unread.log, /GetServiceQuotaCommand: NoSuchResourceException, GetAWSDefaultServiceQuotaCommand: AccessDeniedException/);
});

// regression: S1-01c on test1, 2026-11-25 (Container Insights events arrive about 80 s after their minute's start;
// a reading window of 2 minutes found none, and every step failed on "PostgreSQL CPU = no reading")
test('the PostgreSQL CPU is read although Container Insights delivers its events late', () => {
  // A hold of 5 minutes: with 130 s delay, a 3-minute hold has its last minutes only after the step is judged.
  const r = lecture({ pgLagS: 130 }, 5);
  assert.equal(r.exit, 0, r.log);
  assert.doesNotMatch(r.log, /PostgreSQL CPU of a host, maximum = no reading/);
  assert.match(r.log, /ok {3}PostgreSQL CPU of a host, maximum = 30 %/);
});

// regression: V-S1-01c-pgcpu, finding 1 (a reading looks 5 minutes back; a join spike of the ramp failed the hold)
test('a join spike of PostgreSQL in the ramp does not fail a hold that stays below the limit', () => {
  const r = lecture({ pgLagS: 80, pgJoin: 90, pg: 30 });
  assert.equal(r.exit, 0, r.log);
  assert.match(r.log, /ok {3}PostgreSQL CPU of a host, maximum = 30 %/);
  // The same spike in every minute (no quiet hold) fails.
  const hot = lecture({ pgLagS: 80, pg: 90 });
  assert.equal(hot.exit, 1);
  assert.match(hot.log, /PostgreSQL CPU of a host, maximum = 90 %/);
});
