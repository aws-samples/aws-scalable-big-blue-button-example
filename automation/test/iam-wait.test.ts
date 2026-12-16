import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { FIRST_WAIT_MS, isDenied, isKubeDenied, UNTIL_DEADLINE_MS, untilAllowed, WAIT_CAP_MS } from '../src/iam-wait.ts';
import { ANSWER_MARGIN_MS } from '../src/lifecycle.ts';

// regression: first terraform apply failed at db_users with AccessDeniedException before IAM applied the helper policy.
// A deploy helper's call that IAM refuses until it has applied the role's policy (stage test1, Terraform form, rc.6:
// GetSecretValue refused 8 s and 5 min 37 s after PutRolePolicy). The refusal below has the SDK's name and IAM's text.

const ROLE = 'arn:aws:sts::123456789012:assumed-role/bbb-example-helper-0000/bbb-example-db-users';
const denied = (action = 'secretsmanager:GetSecretValue', name = 'AccessDeniedException') => Object.assign(
  new Error(`User: ${ROLE} is not authorized to perform: ${action} on resource: arn:aws:secretsmanager:eu-central-1:123456789012:secret:x because no identity-based policy allows the ${action} action`),
  { name },
);

/** A fake clock and a call that throws `errors` in turn (the last one repeats when `forever`), then answers 'ok'. */
function world(errors: Error[], forever = false, start = 0) {
  const clock = { now: start, slept: [] as number[] };
  const lines: string[] = [];
  let calls = 0;
  const call = async () => {
    calls++;
    // A runaway loop fails the test instead of hanging it.
    if (calls > 1000) throw new Error('runaway: more than 1000 calls');
    if (calls <= errors.length) throw errors[calls - 1];
    if (forever) throw errors[errors.length - 1];
    return 'ok';
  };
  const deps = { sleep: async (ms: number) => { clock.slept.push(ms); clock.now += ms; }, now: () => clock.now, log: (l: string) => lines.push(l) };
  return { call, deps, clock, lines, calls: () => calls };
}

const FAR = Number.MAX_SAFE_INTEGER;
const TEN_MINUTES = { deadline: FAR, waitMs: 600_000 };
/** 2026-12-03 00:00:00.123 UTC: the log lines carry milliseconds. */
const T0 = Date.UTC(2026, 11, 3, 0, 0, 0, 123);

test('refused three times, then allowed: the answer after waits of 1, 2 and 4 s; each refusal logged with its time, the first with IAM\'s text; then one line with attempts and seconds', async () => {
  const w = world([denied(), denied(), denied()], false, T0);
  assert.equal(await untilAllowed('GetSecretValue', w.call, TEN_MINUTES, w.deps), 'ok');
  assert.equal(w.calls(), 4);
  assert.deepEqual(w.clock.slept, [1000, 2000, 4000]);
  assert.deepEqual(w.lines, [
    `GetSecretValue refused (attempt 1, 2026-12-03T00:00:00.123Z): ${denied().name}: ${denied().message}; IAM may not have applied the role's policy yet, next attempt in 1 s`,
    'GetSecretValue refused (attempt 2, 2026-12-03T00:00:01.123Z); IAM may not have applied the role\'s policy yet, next attempt in 2 s',
    'GetSecretValue refused (attempt 3, 2026-12-03T00:00:03.123Z); IAM may not have applied the role\'s policy yet, next attempt in 4 s',
    'GetSecretValue allowed after 4 attempts, 7.000 s after the first refusal (2026-12-03T00:00:00.123Z to 2026-12-03T00:00:07.123Z)',
  ]);
});

test('allowed at once: no clock read, no wait, no line', async () => {
  const w = world([]);
  assert.equal(await untilAllowed('GetSecretValue', w.call, TEN_MINUTES, { ...w.deps, now: () => assert.fail('now() read') }), 'ok');
  assert.deepEqual([w.calls(), w.clock.slept, w.lines], [1, [], []]);
});

test('refused for good: a clear failure after the caller\'s bound, with both times and the original text', async () => {
  const w = world([denied()], true, T0);
  const failure = await untilAllowed('RunTask', w.call, TEN_MINUTES, w.deps).then(() => assert.fail('allowed'), (e: Error) => e);
  // Waits 1, 2, 4, 8, 16 s, then 18 times the cap of 30 s: 571 s; one more wait would end at 601 s, past 600 s.
  assert.deepEqual(w.clock.slept, [1000, 2000, 4000, 8000, 16000, ...Array(18).fill(WAIT_CAP_MS)]);
  assert.equal(w.calls(), 24);
  assert.match(failure.message, /^RunTask still refused after 24 attempt\(s\) over 571 s \(first refusal 2026-12-03T00:00:00\.123Z, last 2026-12-03T00:09:31\.123Z\): either IAM has not applied the role's policy yet or the policy lacks this right; AccessDeniedException: User: .* is not authorized to perform: secretsmanager:GetSecretValue/);
  assert.equal(w.lines.length, 23);
  assert.equal(w.lines.filter((l) => l.includes('is not authorized')).length, 1);
});

test('UNTIL_DEADLINE_MS: 32 attempts over 811 s; the next wait would end at 841 s, past 840 s', async () => {
  const w = world([denied()], true);
  await assert.rejects(untilAllowed('GetSecretValue', w.call, { deadline: FAR, waitMs: UNTIL_DEADLINE_MS }, w.deps), /^Error: GetSecretValue still refused after 32 attempt\(s\) over 811 s/);
  assert.equal(w.calls(), 32);
});

test('the deadline ends the waiting first when it comes before the bound', async () => {
  const w = world([denied()], true);
  await assert.rejects(untilAllowed('RunTask', w.call, { deadline: 10_000, waitMs: 600_000 }, w.deps), /^Error: RunTask still refused after 4 attempt\(s\) over 7 s/);
  // 1 + 2 + 4 s slept; the next wait of 8 s would end at 15 s, past the deadline at 10 s.
  assert.deepEqual(w.clock.slept, [1000, 2000, 4000]);
});

test('a deadline already passed: the first refusal fails at once, with no wait', async () => {
  const w = world([denied()], true, 50_000);
  await assert.rejects(untilAllowed('RunTask', w.call, { deadline: 50_000, waitMs: 600_000 }, w.deps), /^Error: RunTask still refused after 1 attempt\(s\) over 0 s/);
  assert.deepEqual([w.calls(), w.clock.slept, w.lines], [1, [], []]);
});

test('a wait that ends exactly at the bound or at the deadline is still waited', async () => {
  // Refused at 0 s (wait 1 s) and at 1 s (wait 2 s, ends at 3 s = the bound); at 3 s the wait of 4 s goes past it.
  for (const bound of [{ deadline: FAR, waitMs: 3000 }, { deadline: 3000, waitMs: 600_000 }]) {
    const w = world([denied()], true);
    await assert.rejects(untilAllowed('GetSecretValue', w.call, bound, w.deps), /after 3 attempt\(s\) over 3 s/);
    assert.deepEqual(w.clock.slept, [1000, 2000]);
  }
});

test('the bound counts from the first refusal, not from the first call', async () => {
  const w = world([denied()], true);
  w.clock.now = 5_000_000;
  await assert.rejects(untilAllowed('GetSecretValue', w.call, TEN_MINUTES, w.deps), /after 24 attempt\(s\) over 571 s/);
  assert.equal(w.clock.now, 5_000_000 + 571_000);
});

test('an error that is not an IAM refusal goes through at once, unchanged, with no wait (throttling included: the SDK retries that)', async () => {
  for (const error of [
    Object.assign(new Error('ERROR: role "greenlight" already exists'), { name: 'BadRequestException' }),
    Object.assign(new Error('Secrets Manager can\'t find the specified secret.'), { name: 'ResourceNotFoundException' }),
    Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }),
    Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }),
    new Error('AccessDeniedException'),
  ]) {
    const w = world([error]);
    await assert.rejects(untilAllowed('ExecuteStatement', w.call, TEN_MINUTES, w.deps), (e) => e === error);
    assert.deepEqual([w.calls(), w.clock.slept, w.lines], [1, [], []]);
  }
});

test('isDenied: the SDK names of an IAM refusal, or IAM\'s wording under another name; nothing else', () => {
  assert.equal(isDenied(denied()), true);
  assert.equal(isDenied(Object.assign(new Error('User: x is not authorized to perform: iam:CreateAccessKey'), { name: 'AccessDenied' })), true);
  assert.equal(isDenied(Object.assign(new Error('Access to KMS is not allowed'), { name: 'AccessDeniedException' })), true);
  assert.equal(isDenied(Object.assign(new Error('Access denied'), { name: 'AccessDenied' })), true);
  assert.equal(isDenied(denied('secretsmanager:GetSecretValue', 'ForbiddenException')), true);
  assert.equal(isDenied(Object.assign(new Error('ERROR: permission denied for database greenlight'), { name: 'DatabaseErrorException' })), false);
  assert.equal(isDenied(new Error('AccessDeniedException')), false);
  assert.equal(isDenied('AccessDeniedException'), false);
  assert.equal(isDenied(undefined), false);
});

test('isKubeDenied (landing F6): a Kubernetes 401 or 403 of the kube function, with or without the invoker\'s prefix; no other status', () => {
  const k8s = (status: number, rest: string) => Object.assign(new Error(`HTTP ${status}${rest}`), { name: 'K8sError' });
  for (const e of [k8s(401, ' Unauthorized: Unauthorized'), k8s(403, ' Forbidden: deployments.apps is forbidden'), k8s(403, ''), k8s(401, ': no reason'),
    new Error('kube read: HTTP 401 Unauthorized: Unauthorized'), new Error('kube read: HTTP 403 Forbidden: pods is forbidden')]) assert.equal(isKubeDenied(e), true, e.message);
  for (const e of [k8s(404, ' NotFound'), k8s(500, ' InternalError'), k8s(400, ' BadRequest'), k8s(409, ' Conflict'), k8s(429, ' TooManyRequests'), k8s(4030, ''),
    new Error('kube read: HTTP 500 InternalError'), new Error('kube read: no complete answer, HTTP 403 later'), new Error('GET /api: HTTP 403'), denied()]) assert.equal(isKubeDenied(e), false, e.message);
  assert.equal(isKubeDenied('HTTP 403 Forbidden'), false);
  assert.equal(isKubeDenied(undefined), false);
});

test('untilAllowed repeats a Kubernetes refusal only when the caller names it; by default it goes through at once (every helper but the eks guard)', async () => {
  const forbidden = new Error('kube read: HTTP 403 Forbidden: deployments.apps is forbidden');
  const plain = world([forbidden]);
  await assert.rejects(untilAllowed('InvokeFunction', plain.call, TEN_MINUTES, plain.deps), (e) => e === forbidden);
  assert.deepEqual([plain.calls(), plain.clock.slept], [1, []]);
  const kube = world([forbidden, denied('lambda:InvokeFunction')]);
  assert.equal(await untilAllowed('InvokeFunction', kube.call, TEN_MINUTES, kube.deps, (e) => isDenied(e) || isKubeDenied(e)), 'ok');
  assert.deepEqual([kube.calls(), kube.clock.slept], [3, [1000, 2000]]);
});

test('the waits: doubling from FIRST_WAIT_MS, capped at WAIT_CAP_MS; UNTIL_DEADLINE_MS keeps 30 s and the answer margin inside every helper\'s Lambda timeout', () => {
  assert.deepEqual([FIRST_WAIT_MS, WAIT_CAP_MS, UNTIL_DEADLINE_MS], [1000, 30_000, 840_000]);
  const root = path.join(import.meta.dirname, '..', '..');
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  const timeouts = ['terraform/modules/frontend/helpers.tf', 'terraform/modules/media/guard.tf', 'terraform/modules/media/presentation.tf']
    .map((f) => Number(/^\s*timeout\s*=\s*(\d+)\s*$/m.exec(read(f))![1]));
  timeouts.push(60 * Number(/const HELPER_TIMEOUT = Duration\.minutes\((\d+)\)/.exec(read('cdk/lib/deploy-helpers.ts'))![1]));
  assert.deepEqual(timeouts, [900, 900, 900, 900]);
  for (const t of timeouts) assert.ok(UNTIL_DEADLINE_MS + 30_000 + ANSWER_MARGIN_MS <= t * 1000);
});
