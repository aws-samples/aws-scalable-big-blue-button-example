// The Greenlight setup with platform eks (src/greenlight-setup-eks.ts, landing E05): the applier replaces the Job
// greenlight-setup and waits for it, against a stub client and once through the helper against the fake API server.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { DEFAULT_TIMEOUT_SECONDS, POLL_MS } from '../src/greenlight-setup.ts';
import { replaceJob, waitForJob } from '../src/greenlight-setup-eks.ts';
import { k8sApplyHelper } from '../src/k8s-apply.ts';
import type { K8sClient, K8sObject } from '../src/k8s.ts';
import { FakeK8s } from './k8s-fake.ts';

const PEM = Buffer.from('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n').toString('base64');
const CLUSTER = { ClusterName: 'bbb-test', Region: 'eu-central-1', Endpoint: 'https://abc.gr7.eu-central-1.eks.amazonaws.com', CaData: PEM, TargetGroups: '[]', OnDelete: 'keep' };
const PATH = '/apis/batch/v1/namespaces/bbb-frontend/jobs/greenlight-setup';
const pod = {
  serviceAccountName: 'greenlight-setup', automountServiceAccountToken: false, restartPolicy: 'Never',
  securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } },
  containers: [{ name: 'greenlight-setup', image: 'greenlight@sha256:00', command: ['bin/rails', 'runner'], args: ['puts 1'], securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } }],
};
const job = (seconds?: number): K8sObject => ({ apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'greenlight-setup', namespace: 'bbb-frontend' }, spec: { backoffLimit: 0, ...(seconds === undefined ? {} : { activeDeadlineSeconds: seconds }), template: { spec: pod } } }) as K8sObject;
const withStatus = (conditions: unknown[]) => ({ ...job(60), status: { conditions } });

/** A client whose get answers from `gets` in turn and whose remove answers `removed`; every call recorded. */
function stub(gets: (object | undefined)[], removed: 'deleted' | 'already-deleting' | 'absent' = 'absent') {
  const calls: string[] = [];
  const client = {
    get: async (ref: { name: string }) => { calls.push(`get ${ref.name}`); return gets.shift() as K8sObject | undefined; },
    remove: async (ref: { name: string; plural: string }, grace: number, propagation?: string) => { calls.push(`remove ${ref.plural}/${ref.name} ${grace} ${propagation}`); return removed; },
  } as unknown as K8sClient;
  return { client, calls };
}
function deps(deadline = 10_000_000) {
  let clock = 0;
  const logs: string[] = [];
  return { logs, clock: () => clock, d: { sleep: async (ms: number) => { clock += ms; }, now: () => clock, log: (l: string) => logs.push(l), deadline } };
}

test('replace: an absent Job needs nothing; a previous run is deleted in the background with its pods and waited for until it is gone', async () => {
  const none = stub([]);
  await replaceJob(none.client, job(60), deps().d);
  assert.deepEqual(none.calls, ['remove jobs/greenlight-setup 0 Background']);

  for (const removed of ['deleted', 'already-deleting'] as const) {
    const s = stub([job(60), undefined], removed);
    const w = deps();
    await replaceJob(s.client, job(60), w.d);
    assert.deepEqual(s.calls, ['remove jobs/greenlight-setup 0 Background', 'get greenlight-setup', 'get greenlight-setup']);
    assert.equal(w.clock(), POLL_MS);
    assert.match(w.logs[0], new RegExp(`previous run is ${removed === 'deleted' ? 'deleted' : 'being deleted'}`));
  }
  const stuck = stub([job(60), job(60), job(60)], 'deleted');
  await assert.rejects(replaceJob(stuck.client, job(60), deps(POLL_MS + 1).d), /was not gone before the deadline/);
});

test('wait: Complete after it ran, Failed with its reason, gone, and its own limit or the deadline', async () => {
  const ok = stub([job(60), withStatus([{ type: 'Complete', status: 'False' }]), withStatus([{ type: 'Complete', status: 'True' }])]);
  const w = deps();
  await waitForJob(ok.client, job(60), w.d);
  assert.equal(w.clock(), 2 * POLL_MS);
  assert.deepEqual(w.logs, ['k8s-apply: Job bbb-frontend/greenlight-setup: complete']);

  const failed = stub([withStatus([{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded', message: 'Job was active longer than specified deadline' }])]);
  await assert.rejects(waitForJob(failed.client, job(60), deps().d), /greenlight-setup failed: DeadlineExceeded, Job was active longer than specified deadline; its log is in the pod's log/);
  const bare = stub([withStatus([{ type: 'Failed', status: 'True' }])]);
  await assert.rejects(waitForJob(bare.client, job(60), deps().d), /failed: no reason/);
  await assert.rejects(waitForJob(stub([undefined]).client, job(60), deps().d), /disappeared while it ran/);

  // Its activeDeadlineSeconds plus one poll, or DEFAULT_TIMEOUT_SECONDS without one; never past the request's deadline.
  const running = (n: number) => stub(Array.from({ length: n }, () => job(60)));
  const own = deps();
  await assert.rejects(waitForJob(running(20).client, job(60), own.d), /did not finish within 60 s/);
  assert.equal(own.clock(), 60_000 + POLL_MS);
  const plain = deps();
  await assert.rejects(waitForJob(running(200).client, job(), plain.d), new RegExp(`within ${DEFAULT_TIMEOUT_SECONDS} s`));
  assert.equal(plain.clock(), DEFAULT_TIMEOUT_SECONDS * 1000 + POLL_MS);
  const early = deps(15_000);
  await assert.rejects(waitForJob(running(20).client, job(60), early.d), /did not finish/);
  assert.equal(early.clock(), POLL_MS);
});

let fake: FakeK8s;
before(async () => { fake = await new FakeK8s().start(); });
after(() => fake.stop());

test('helper k8s-apply with a Job: removes the previous run first, applies, waits for Complete; a failed Job fails the request', async () => {
  const logs: string[] = [];
  const d = { credentials: async () => ({ accessKeyId: 'A', secretAccessKey: 'B' }), transport: fake.transport, sleep: async () => {}, now: () => 0, log: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const properties = { ...CLUSTER, Manifests: JSON.stringify([job(60)]) };
  // remove(): absent; the applier's GET before the apply: absent; then the Job as it finished.
  fake.queue(`GET ${PATH}`, { status: 404, body: {} }, { status: 404, body: {} }, { status: 200, body: withStatus([{ type: 'Complete', status: 'True' }]) });
  assert.deepEqual(await k8sApplyHelper({ action: 'create', properties, deadline: 3_600_000 }, d), { physicalId: 'k8s-apply', data: { Applied: '1' } });
  assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path}`), [`GET ${PATH}`, `GET ${PATH}`, `PATCH ${PATH}`, `GET ${PATH}`]);
  assert.deepEqual(logs, ['k8s-apply: Job bbb-frontend/greenlight-setup: created', 'k8s-apply: Job bbb-frontend/greenlight-setup: complete']);

  // The next run: the finished Job is deleted with its pods (Background, grace 0) before the new one is applied.
  fake.requests.length = 0;
  fake.queue(`GET ${PATH}`, { status: 200, body: { ...job(60), metadata: { ...job(60).metadata, uid: 'u1' } } }, { status: 404, body: {} }, { status: 404, body: {} },
    { status: 200, body: withStatus([{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }]) });
  fake.queue(`DELETE ${PATH}`, { status: 200, body: {} });
  await assert.rejects(k8sApplyHelper({ action: 'update', properties, oldProperties: properties, deadline: 3_600_000 }, d), /failed: BackoffLimitExceeded/);
  const del = fake.requests.find((r) => r.method === 'DELETE')!;
  assert.deepEqual(JSON.parse(del.body), { kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: 0, preconditions: { uid: 'u1' }, propagationPolicy: 'Background' });
  assert.deepEqual(fake.requests.map((r) => r.method), ['GET', 'DELETE', 'GET', 'GET', 'PATCH', 'GET']);

  // A refused list deletes nothing.
  fake.requests.length = 0;
  const bad = { ...job(60), metadata: { name: 'Bad', namespace: 'bbb-frontend' } };
  await assert.rejects(k8sApplyHelper({ action: 'create', properties: { ...CLUSTER, Manifests: JSON.stringify([bad]) }, deadline: 3_600_000 }, d), /nothing applied/);
  assert.deepEqual(fake.requests, []);
});
