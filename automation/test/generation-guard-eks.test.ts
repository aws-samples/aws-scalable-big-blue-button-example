import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { GENERATION_GUARD_EKS_PROPERTIES, generationGuardEks, PHYSICAL_ID, TEARDOWN_UNTIL } from '../src/generation-guard.ts';
import type { GenerationGuardEksDeps } from '../src/generation-guard.ts';
import { kubeInvoker } from '../src/handlers/scaler-eks.ts';
import { UNTIL_DEADLINE_MS } from '../src/iam-wait.ts';
import { toError } from '../src/k8s.ts';
import { runKube } from '../src/kube.ts';
import { NOT_CREATED } from '../src/lifecycle.ts';
import type { Action, Request } from '../src/lifecycle.ts';
import { FakeK8s } from './k8s-fake.ts';

// generation-guard on platform eks (landing E07): the slot Deployments and pods of a fake Kubernetes API on 127.0.0.1,
// read by the real kube handler with KUBE_CALLS=guard; a fake CloudFormation client. No AWS call.

const STACK = 'arn:aws:cloudformation:eu-central-1:123456789012:stack/Bbb-eks-Media/00000000-0000-0000-0000-000000000000';
const KUBE = 'bbb-eks-guard-kube';
const props = (slots: string[] = ['g1-1', 'g1-2'], extra: Record<string, unknown> = {}) => ({ Project: 'scalable-bigbluebutton', Stage: 'eks', Slots: slots, KubeFunction: KUBE, ...extra });
const request = (action: Action, p: Record<string, unknown> = props(), old?: Record<string, unknown>, extra: Partial<Request> = {}): Request =>
  ({ action, properties: p, oldProperties: old, physicalId: action === 'create' ? undefined : PHYSICAL_ID, stackId: STACK, deadline: Date.now() + 60_000, ...extra });
const PEM = Buffer.from('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n').toString('base64');

const k8s = new FakeK8s();
before(() => k8s.start());
after(() => k8s.stop());

function world(slots: Record<string, { replicas: number; pods?: number; deleting?: boolean }>) {
  for (const path of ['g1-1', 'g1-2', 'g2-1'].flatMap((s) => [`/apis/apps/v1/namespaces/bbb-media/deployments/slot-${s}`, `/api/v1/namespaces/bbb-media/pods/slot-${s}-a`])) k8s.drop(path);
  for (const [slot, w] of Object.entries(slots)) {
    const labels = { 'app.kubernetes.io/name': 'bbb-slot', 'bbb-slot': slot };
    k8s.seed(`/apis/apps/v1/namespaces/bbb-media/deployments/slot-${slot}`, { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: `slot-${slot}`, namespace: 'bbb-media', labels }, spec: { replicas: w.replicas } });
    if (w.pods) k8s.seed(`/api/v1/namespaces/bbb-media/pods/slot-${slot}-a`, { apiVersion: 'v1', kind: 'Pod', metadata: { name: `slot-${slot}-a`, namespace: 'bbb-media', labels, ...(w.deleting ? { deletionTimestamp: '2026-12-03T10:00:00Z' } : {}) }, status: { phase: 'Running' } });
  }
}

function fakes(status = 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS') {
  const calls: string[] = [];
  const logs: string[] = [];
  const deps: GenerationGuardEksDeps = {
    kube: (name) => async () => {
      calls.push(`kube ${name}`);
      return runKube({ op: 'read' }, { CLUSTER_NAME: 'bbb-eks', CLUSTER_ENDPOINT: 'https://abc.gr7.eu-central-1.eks.amazonaws.com', CLUSTER_CA: PEM, KUBE_CALLS: 'guard' },
        { credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'fake' }, region: 'eu-central-1', transport: k8s.transport, log: () => {} }) as never;
    },
    cloudformation: {
      async send(command) {
        assert.ok(command instanceof DescribeStacksCommand);
        calls.push('DescribeStacks');
        return { Stacks: [{ StackStatus: status }] };
      },
    },
    sleep: async () => {}, now: () => 0, log: (l) => logs.push(l),
  };
  return { deps, calls, logs };
}

test('eks guard: the contract names Project, Stage, Slots and KubeFunction', () => {
  assert.deepEqual(Object.keys(GENERATION_GUARD_EKS_PROPERTIES), ['Project', 'Stage', 'Slots', 'KubeFunction']);
});

test('eks guard: create and an update that keeps every slot call nothing; the delete of a failed create calls nothing', async () => {
  const f = fakes();
  assert.deepEqual(await generationGuardEks(request('create'), f.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(await generationGuardEks(request('update', props(), props()), f.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(await generationGuardEks(request('update', props()), f.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(await generationGuardEks(request('delete', { Slots: 'not even a list' }, undefined, { physicalId: NOT_CREATED }), f.deps), { physicalId: NOT_CREATED });
  assert.deepEqual(f.calls, []);
});

test('eks guard: an update that removes a slot with replicas 1, or with a pod being deleted, fails; one at 0 without a pod goes through', async () => {
  world({ 'g1-1': { replicas: 0, pods: 1, deleting: true }, 'g1-2': { replicas: 1, pods: 1 }, 'g2-1': { replicas: 0 } });
  const f = fakes();
  await assert.rejects(generationGuardEks(request('update', props(['g2-1']), props(['g1-1', 'g1-2', 'g2-1'])), f.deps),
    /generation-guard refuses to remove slots that still run: generation g1: 2 slots running \(g1-1 desired 0, 1 instance; g1-2 desired 1, 1 instance\)/);
  world({ 'g1-1': { replicas: 0 }, 'g1-2': { replicas: 0 }, 'g2-1': { replicas: 1, pods: 1 } });
  assert.deepEqual(await generationGuardEks(request('update', props(['g2-1']), props(['g1-1', 'g1-2', 'g2-1'])), f.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(f.calls, [`kube ${KUBE}`, `kube ${KUBE}`]);
  assert.match(f.logs.at(-1)!, /2 slot\(s\) leave the stack, none runs: g1-1, g1-2/);
});

test('eks guard: delete goes through when nothing runs, and in DELETE_IN_PROGRESS although slots run; fails otherwise', async () => {
  world({ 'g1-1': { replicas: 0 }, 'g1-2': { replicas: 0 } });
  const quiet = fakes();
  assert.deepEqual(await generationGuardEks(request('delete'), quiet.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual(quiet.calls, [`kube ${KUBE}`]);
  world({ 'g1-1': { replicas: 1, pods: 1 }, 'g1-2': { replicas: 0 } });
  const teardown = fakes('DELETE_IN_PROGRESS');
  assert.deepEqual(await generationGuardEks(request('delete'), teardown.deps), { physicalId: PHYSICAL_ID });
  assert.match(teardown.logs.at(-1)!, /being deleted \(DELETE_IN_PROGRESS\); let through although 1 slot\(s\) run: g1-1/);
  for (const status of ['UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_ROLLBACK_IN_PROGRESS']) {
    await assert.rejects(generationGuardEks(request('delete'), fakes(status).deps), new RegExp(`delete slots that still run.*Stack status ${status}`));
  }
  const unknown: GenerationGuardEksDeps = { ...fakes().deps, cloudformation: { send: async () => ({}) } };
  await assert.rejects(generationGuardEks(request('delete'), unknown), /Stack status unknown/);
});

test('eks guard: a direct call (Terraform) refuses while a slot runs, unless TeardownUntil is valid; a wrong time fails at the apply', async () => {
  world({ 'g1-1': { replicas: 1, pods: 1 }, 'g1-2': { replicas: 0 } });
  const f = fakes();
  await assert.rejects(generationGuardEks(request('delete', props(), undefined, { stackId: undefined }), f.deps), /No stack to read: a direct call is a teardown only with TeardownUntil;/);
  const until = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  assert.deepEqual(await generationGuardEks(request('delete', props(undefined, { [TEARDOWN_UNTIL]: until }), undefined, { stackId: undefined }), f.deps), { physicalId: PHYSICAL_ID });
  assert.match(f.logs.at(-1)!, /teardown confirmed by TeardownUntil/);
  await assert.rejects(generationGuardEks(request('delete', props(undefined, { [TEARDOWN_UNTIL]: '2020-01-01T00:00:00Z' }), undefined, { stackId: undefined }), f.deps), /\(TeardownUntil "2020-01-01T00:00:00Z" has passed\)/);
  await assert.rejects(generationGuardEks(request('create', props(undefined, { [TEARDOWN_UNTIL]: 'tomorrow' }), undefined, { stackId: undefined }), f.deps), /is no time in UTC/);
  assert.ok(!f.calls.includes('DescribeStacks'), 'a direct call never reads a stack');
});

// Landing F6 (P3-4): until EKS has applied the kube function's access entry, Kubernetes answers 401 (no identity mapped)
// or 403 (no rights yet). The kube function throws the client's K8sError; the guard's invoker gets it as the Lambda's
// FunctionError. The guard repeats such a read like an IAM refusal, in untilAllowed's window (UNTIL_DEADLINE_MS).
const STATUS = (code: number, reason: string, message: string) => JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message, reason, code });
const KUBE_ANSWERS = {
  401: STATUS(401, 'Unauthorized', 'Unauthorized'),
  403: STATUS(403, 'Forbidden', 'deployments.apps is forbidden: User "bbb-generation-guard" cannot list resource "deployments" in API group "apps" in the namespace "bbb-media"'),
  404: STATUS(404, 'NotFound', 'the server could not find the requested resource'),
  500: STATUS(500, 'InternalError', 'Internal error occurred: etcdserver: request timed out'),
} as const;
type KubeCode = keyof typeof KUBE_ANSWERS;
const EMPTY_WORLD = { deployments: [{ slot: 'g1-1', replicas: 0, annotations: {} }], pods: [], nodes: [] };

/** The guard's deps with the real invoker over a fake Lambda client: `errors` in turn (the last forever when `forever`), then the world. */
function kubeRefusing(errors: KubeCode[], forever = false) {
  const clock = { now: Date.UTC(2026, 11, 5, 10, 32, 9), slept: [] as number[] };
  const logs: string[] = [];
  let invokes = 0;
  const lambda = {
    async send() {
      invokes++;
      // A runaway loop fails the test instead of hanging it.
      if (invokes > 1000) throw new Error('runaway: more than 1000 invokes');
      const code = invokes <= errors.length ? errors[invokes - 1] : forever ? errors[errors.length - 1] : undefined;
      const body = code === undefined ? EMPTY_WORLD : { errorType: 'K8sError', errorMessage: toError(code, KUBE_ANSWERS[code]).message, trace: [] };
      return { ...(code === undefined ? {} : { FunctionError: 'Unhandled' }), Payload: new TextEncoder().encode(JSON.stringify(body)) };
    },
  };
  const deps: GenerationGuardEksDeps = {
    kube: (name) => () => kubeInvoker(lambda as never, name)({ op: 'read' }) as never,
    cloudformation: { send: async () => assert.fail('no stack read on an update') },
    sleep: async (ms) => { clock.slept.push(ms); clock.now += ms; }, now: () => clock.now, log: (l) => logs.push(l),
  };
  return { deps, clock, logs, invokes: () => invokes };
}
/** An update that removes slot g1-1 (replicas 0, no pod): the guard reads the cluster once. */
const leaving = (deadline = Number.MAX_SAFE_INTEGER) => request('update', props(['g2-1']), props(['g1-1', 'g2-1']), { deadline });

for (const code of [403, 401] as const) {
  test(`eks guard: Kubernetes ${code} on the first read, then the read: repeated after 1 s like an IAM refusal, the update goes through`, async () => {
    const f = kubeRefusing([code]);
    assert.deepEqual(await generationGuardEks(leaving(), f.deps), { physicalId: PHYSICAL_ID });
    assert.equal(f.invokes(), 2);
    assert.deepEqual(f.clock.slept, [1000]);
    assert.ok(f.logs[0].startsWith(`InvokeFunction refused (attempt 1, 2026-12-05T10:32:09.000Z): Error: kube read: HTTP ${code} ${code === 401 ? 'Unauthorized' : 'Forbidden'}`), f.logs[0]);
    assert.match(f.logs[1], /^InvokeFunction allowed after 2 attempts, 1\.000 s after the first refusal/);
    assert.match(f.logs.at(-1)!, /1 slot\(s\) leave the stack, none runs: g1-1/);
  });
}

test('eks guard: 401, then 403, then the read: one refusal window, waits of 1 and 2 s', async () => {
  const f = kubeRefusing([401, 403]);
  assert.deepEqual(await generationGuardEks(leaving(), f.deps), { physicalId: PHYSICAL_ID });
  assert.deepEqual([f.invokes(), f.clock.slept], [3, [1000, 2000]]);
});

test('eks guard: a 403 that stays fails after untilAllowed\'s window (UNTIL_DEADLINE_MS) with its usual message and the Kubernetes text', async () => {
  const f = kubeRefusing([403], true);
  const failure = await generationGuardEks(leaving(), f.deps).then(() => assert.fail('allowed'), (e: Error) => e);
  // As iam-wait.test.ts for UNTIL_DEADLINE_MS: 32 attempts over 811 s; the next wait would end at 841 s, past 840 s.
  assert.equal(UNTIL_DEADLINE_MS, 840_000);
  assert.equal(f.invokes(), 32);
  assert.equal(f.clock.slept.reduce((a, b) => a + b, 0), 811_000);
  assert.equal(failure.message, 'InvokeFunction still refused after 32 attempt(s) over 811 s (first refusal 2026-12-05T10:32:09.000Z, last 2026-12-05T10:45:40.000Z): '
    + 'either IAM has not applied the role\'s policy yet or the policy lacks this right; Error: kube read: HTTP 403 Forbidden: deployments.apps is forbidden: User "…" cannot list resource "…" in API group "…" in the namespace "…"');
});

test('eks guard: a 403 that stays ends at the request\'s deadline when that comes first', async () => {
  const f = kubeRefusing([403], true);
  await assert.rejects(generationGuardEks(leaving(f.clock.now + 10_000), f.deps), /^Error: InvokeFunction still refused after 4 attempt\(s\) over 7 s/);
  assert.deepEqual(f.clock.slept, [1000, 2000, 4000]);
});

for (const code of [500, 404] as const) {
  test(`eks guard: Kubernetes ${code} is no refusal: it fails at once, unchanged, with no wait`, async () => {
    const f = kubeRefusing([code]);
    await assert.rejects(generationGuardEks(leaving(), f.deps), (e: Error) => e.message === `kube read: ${toError(code, KUBE_ANSWERS[code]).message}`);
    assert.deepEqual([f.invokes(), f.clock.slept, f.logs], [1, [], []]);
  });
}
