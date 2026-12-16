// Landing E07: the kube function (src/kube.ts) against a fake Kubernetes API on 127.0.0.1, its input checks, and the
// edges of observe-eks.ts, act-eks.ts and handlers/scaler-eks.ts with stub clients. No AWS call, no secret value.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  CompleteLifecycleActionCommand, CreateOrUpdateTagsCommand, DeleteTagsCommand, RecordLifecycleActionHeartbeatCommand, SetDesiredCapacityCommand,
  TerminateInstanceInAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import { eksAutoscaling } from '../../src/act-eks.ts';
import { kubeInvoker, scalerEksSettings } from '../../src/handlers/scaler-eks.ts';
import { checkRequest, kubeSettings, runKube } from '../../src/kube.ts';
import type { KubeEnv, KubeWorld } from '../../src/kube.ts';
import { nobodyOn, observeEks, podLifecycle, slotPod } from '../../src/observe-eks.ts';
import type { EksWorld, ObserveEksDeps } from '../../src/observe-eks.ts';
import { FakeK8s } from '../k8s-fake.ts';
import { params } from '../scaler-world.ts';
import { EKS_ENV } from './fake-eks.ts';

/**
 * The Auto Scaling commands as the bundle has them (landing F9): esbuild renames the classes, SetDesiredCapacityCommand
 * becomes SetDesiredCapacityCommand2 in dist/automation.zip. A subclass of that name is still the SDK's command.
 */
const bundled = <C extends abstract new (...args: any[]) => object>(c: C): C => {
  const name = `${c.name}2`;
  return ({ [name]: class extends (c as unknown as new (...args: any[]) => object) {} })[name] as unknown as C;
};
const SetDesired = bundled(SetDesiredCapacityCommand);
const CreateOrUpdateTags = bundled(CreateOrUpdateTagsCommand);
const DeleteTags = bundled(DeleteTagsCommand);
const Heartbeat = bundled(RecordLifecycleActionHeartbeatCommand);
const Complete = bundled(CompleteLifecycleActionCommand);

const PEM = Buffer.from('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n').toString('base64');
const env = (calls: 'scaler' | 'guard'): KubeEnv => ({ CLUSTER_NAME: 'bbb-test', CLUSTER_ENDPOINT: 'https://abc.gr7.eu-central-1.eks.amazonaws.com', CLUSTER_CA: PEM, KUBE_CALLS: calls });
const k8s = new FakeK8s();
before(() => k8s.start());
after(() => k8s.stop());
const deps = () => ({ credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'fake' }, region: 'eu-central-1', transport: k8s.transport, sleep: async () => {}, log: () => {} });
const labels = (slot: string) => ({ 'app.kubernetes.io/name': 'bbb-slot', 'bbb-slot': slot });

test('kube: the environment and every request are checked before the first call', () => {
  assert.throws(() => kubeSettings({}), /CLUSTER_NAME, CLUSTER_ENDPOINT, CLUSTER_CA, KUBE_CALLS missing/);
  assert.throws(() => kubeSettings({ ...env('scaler'), KUBE_CALLS: 'admin' }), /scaler or guard/);
  assert.equal(kubeSettings(env('guard')).KUBE_CALLS, 'guard');
  assert.deepEqual(checkRequest({ op: 'read' }, 'guard'), { op: 'read' });
  for (const op of ['scale', 'annotate', 'release']) assert.throws(() => checkRequest({ op, slot: 'g1-1' }, 'guard'), /not allowed for guard/);
  assert.throws(() => checkRequest(null, 'scaler'), /a request must be an object/);
  assert.throws(() => checkRequest({ op: 'scale', slot: 'kube-system' }, 'scaler'), /slot must be/);
  assert.throws(() => checkRequest({ op: 'scale', slot: 'g1-1', replicas: 2 }, 'scaler'), /0 or 1/);
  assert.deepEqual(checkRequest({ op: 'scale', slot: 'g1-1', replicas: 0 }, 'scaler'), { op: 'scale', slot: 'g1-1', replicas: 0 });
  for (const annotations of [undefined, null, [], {}]) assert.throws(() => checkRequest({ op: 'annotate', slot: 'g1-1', annotations }, 'scaler'), /at least one key/);
  assert.throws(() => checkRequest({ op: 'annotate', slot: 'g1-1', annotations: { 'karpenter.sh/do-not-disrupt': 'false' } }, 'scaler'), /not one of the scaler's/);
  assert.throws(() => checkRequest({ op: 'annotate', slot: 'g1-1', annotations: { 'bbb-scaler/replicas': '1' } }, 'scaler'), /not one of the scaler's/);
  for (const v of ['', 'A', 'x'.repeat(257), 7, '1;rm']) assert.throws(() => checkRequest({ op: 'annotate', slot: 'g1-1', annotations: { 'bbb-scaler/startedAt': v } }, 'scaler'), /no time or list/);
  assert.equal(checkRequest({ op: 'annotate', slot: 'g1-1', annotations: { 'bbb-scaler/startedAt': null, 'bbb-scaler/notified': '0abc1234,deadbeef' } }, 'scaler').op, 'annotate');
  assert.throws(() => checkRequest({ op: 'release', slot: 'g1-1', pod: 'slot-g1-2-abc', uid: 'u' }, 'scaler'), /pod of the slot/);
  assert.throws(() => checkRequest({ op: 'release', slot: 'g1-1', pod: 'slot-g1-1-ABC', uid: 'u' }, 'scaler'), /pod of the slot/);
  assert.throws(() => checkRequest({ op: 'release', slot: 'g1-1', pod: 'slot-g1-1-abc', uid: 'not a uid' }, 'scaler'), /pod uid/);
  assert.throws(() => checkRequest({ op: 'exec', slot: 'g1-1' }, 'scaler'), /unknown op/);
});

test('kube read: only slot objects, the fields the scaler needs, nodes of slot pods and of the bbb-gN and turn pools only', async () => {
  k8s.seed('/apis/apps/v1/namespaces/bbb-media/deployments/slot-g1-1', { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'slot-g1-1', namespace: 'bbb-media', labels: labels('g1-1'), annotations: { 'bbb-scaler/startedAt': '5', 'kubectl.kubernetes.io/last-applied': 'secret?' } }, spec: { replicas: 1 } });
  k8s.seed('/apis/apps/v1/namespaces/bbb-media/deployments/slot-g1-2', { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'slot-g1-2', namespace: 'bbb-media', labels: labels('g1-2') }, spec: {} });
  k8s.seed('/apis/apps/v1/namespaces/bbb-media/deployments/other', { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'other', namespace: 'bbb-media', labels: labels('g1-3') }, spec: { replicas: 1 } });
  k8s.seed('/apis/apps/v1/namespaces/bbb-media/deployments/nolabel', { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'nolabel', namespace: 'bbb-media', labels: { 'app.kubernetes.io/name': 'bbb-slot' } }, spec: { replicas: 1 } });
  k8s.seed('/api/v1/namespaces/bbb-media/pods/slot-g1-1-a', { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'slot-g1-1-a', namespace: 'bbb-media', labels: labels('g1-1'), uid: 'aaaa-1', deletionTimestamp: '2026-12-03T10:00:00Z', deletionGracePeriodSeconds: 30 }, spec: { nodeName: 'n1', containers: [{ env: [{ name: 'X', value: 'v' }] }] }, status: { phase: 'Running', podIP: '10.0.0.5', conditions: [{ type: 'Ready', status: 'True' }] } });
  k8s.seed('/api/v1/namespaces/bbb-media/pods/slot-g1-2-b', { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'slot-g1-2-b', namespace: 'bbb-media', labels: labels('g1-2'), uid: 'bbbb-2' }, spec: {} });
  k8s.seed('/api/v1/namespaces/bbb-media/pods/stray', { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'stray', namespace: 'bbb-media', labels: { 'app.kubernetes.io/name': 'bbb-slot' }, uid: 'cccc' } });
  const node = (name: string, pool: string | undefined, over: Record<string, unknown> = {}) => k8s.seed(`/api/v1/nodes/${name}`, { apiVersion: 'v1', kind: 'Node', metadata: { name, ...(pool ? { labels: { 'karpenter.sh/nodepool': pool, 'topology.kubernetes.io/zone': 'eu-central-1a' } } : {}), creationTimestamp: '2026-12-01T00:00:00Z', ...over }, spec: { providerID: 'aws:///eu-central-1a/i-0123456789abcdef0' }, status: { addresses: [{ type: 'ExternalIP', address: '203.0.113.9' }] } });
  node('n1', 'bbb-g1');
  node('n2', 'frontend');
  node('n3', 'turn');
  node('n4', 'bbb-g1', { creationTimestamp: 'never' });
  k8s.seed('/api/v1/nodes/n5', { apiVersion: 'v1', kind: 'Node', metadata: { name: 'n5', labels: { 'karpenter.sh/nodepool': 'bbb-g2' }, creationTimestamp: '2026-12-01T00:00:00Z' } });
  // Landing F16 (PE2f-F3): the taint Karpenter sets when it begins to end a node, and a node with its own deletionTimestamp.
  k8s.seed('/api/v1/nodes/n6', { apiVersion: 'v1', kind: 'Node', metadata: { name: 'n6', labels: { 'karpenter.sh/nodepool': 'bbb-g1' }, creationTimestamp: '2026-12-01T00:00:00Z' }, spec: { taints: [{ key: 'bbb-generation', value: 'g1', effect: 'NoSchedule' }, { key: 'karpenter.sh/disrupted', effect: 'NoSchedule' }] } });
  k8s.seed('/api/v1/nodes/n7', { apiVersion: 'v1', kind: 'Node', metadata: { name: 'n7', labels: { 'karpenter.sh/nodepool': 'bbb-g1' }, creationTimestamp: '2026-12-01T00:00:00Z', deletionTimestamp: '2026-12-02T00:00:00Z' }, spec: { taints: [{ key: 'bbb-generation', value: 'g1', effect: 'NoSchedule' }] } });
  k8s.seed('/apis/eks.amazonaws.com/v1/namespaces/bbb-media/targetgroupbindings/slot-g1-1-public', { apiVersion: 'eks.amazonaws.com/v1', kind: 'TargetGroupBinding', metadata: { name: 'slot-g1-1-public', namespace: 'bbb-media', labels: labels('g1-1') }, spec: { targetGroupARN: 'arn:tg/1' } });
  k8s.seed('/apis/eks.amazonaws.com/v1/namespaces/bbb-media/targetgroupbindings/x', { apiVersion: 'eks.amazonaws.com/v1', kind: 'TargetGroupBinding', metadata: { name: 'x', namespace: 'bbb-media', labels: labels('g1-1') }, spec: {} });
  const w = await runKube({ op: 'read' }, env('scaler'), deps()) as KubeWorld;
  assert.deepEqual(w.deployments, [{ slot: 'g1-1', replicas: 1, annotations: { 'bbb-scaler/startedAt': '5' } }, { slot: 'g1-2', replicas: 1, annotations: {} }]);
  assert.deepEqual(w.pods, [
    { slot: 'g1-1', name: 'slot-g1-1-a', uid: 'aaaa-1', phase: 'Running', ready: true, deleting: true, graceSeconds: 30, node: 'n1', ip: '10.0.0.5' },
    { slot: 'g1-2', name: 'slot-g1-2-b', uid: 'bbbb-2', phase: 'Unknown', ready: false, deleting: false },
  ]);
  assert.deepEqual(w.nodes.map((n) => [n.name, n.deleting, n.disrupted]), [['n1', false, false], ['n3', false, false], ['n5', false, false], ['n6', false, true], ['n7', true, true]]);
  assert.deepEqual(w.nodes[0], { name: 'n1', createdAt: Date.parse('2026-12-01T00:00:00Z'), deleting: false, disrupted: false, instanceId: 'i-0123456789abcdef0', zone: 'eu-central-1a', nodePool: 'bbb-g1', externalIp: '203.0.113.9' });
  assert.deepEqual(w.bindings, [{ slot: 'g1-1', targetGroupArn: 'arn:tg/1' }]);
  assert.ok(!JSON.stringify(w).includes('secret?') && !JSON.stringify(w).includes('"env"'), 'no foreign annotation, no pod spec');
  const guard = await runKube({ op: 'read' }, env('guard'), deps()) as KubeWorld;
  assert.equal(guard.bindings, undefined, 'the guard reads no binding');
});

test('kube scale, annotate and release: one patch each; release names the pod and its uid, and never sends a second DELETE', async () => {
  const logs: string[] = [];
  const d = { ...deps(), log: (l: string) => logs.push(l) };
  assert.deepEqual(await runKube({ op: 'scale', slot: 'g1-2', replicas: 0 }, env('scaler'), d), { done: 'scaled' });
  assert.equal(k8s.object('/apis/apps/v1/namespaces/bbb-media/deployments/slot-g1-2')!.spec.replicas, 0);
  assert.deepEqual(await runKube({ op: 'annotate', slot: 'g1-1', annotations: { 'bbb-scaler/startedAt': null, 'bbb-scaler/drainSince': '9' } }, env('scaler'), d), { done: 'annotated' });
  assert.deepEqual(k8s.object('/apis/apps/v1/namespaces/bbb-media/deployments/slot-g1-1')!.metadata.annotations, { 'kubectl.kubernetes.io/last-applied': 'secret?', 'bbb-scaler/drainSince': '9' });
  assert.deepEqual(await runKube({ op: 'release', slot: 'g1-2', pod: 'slot-g1-2-gone', uid: 'bbbb-2' }, env('scaler'), d), { done: 'absent' });
  await assert.rejects(runKube({ op: 'release', slot: 'g1-2', pod: 'slot-g1-2-b', uid: 'bbbb-9' }, env('scaler'), d), /not the pod the scaler observed/);
  const before = k8s.requests.filter((r) => r.method === 'DELETE').length;
  assert.deepEqual(await runKube({ op: 'release', slot: 'g1-2', pod: 'slot-g1-2-b', uid: 'bbbb-2' }, env('scaler'), d), { done: 'deleted' });
  const del = k8s.requests.filter((r) => r.method === 'DELETE');
  assert.equal(del.length, before + 1);
  assert.deepEqual(JSON.parse(del.at(-1)!.body), { kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: 30, preconditions: { uid: 'bbbb-2' } });
  assert.deepEqual(await runKube({ op: 'release', slot: 'g1-1', pod: 'slot-g1-1-a', uid: 'aaaa-1' }, env('scaler'), d), { done: 'already-deleting' });
  assert.equal(k8s.requests.filter((r) => r.method === 'DELETE').length, before + 1, 'a pod already being deleted gets no second DELETE (F-3)');
  assert.ok(logs.some((l) => /already-deleting \(it ends at the grace of its first deletion/.test(l)));
});

test('scaler-eks settings and the kube invoker', async () => {
  assert.throws(() => scalerEksSettings({}), /STAGE, DOMAIN, PROBE_FUNCTION, KUBE_FUNCTION/);
  const ok = { ...EKS_ENV, SCALER_PARAMS: JSON.stringify(params({ maintenance: { timeZone: 'UTC', windows: [], hostMaxAgeHours: 168 }, urgentAgeHours: 420 })) };
  assert.equal(scalerEksSettings(ok).params.urgentAgeHours, 420);
  assert.equal(scalerEksSettings(ok).env.KUBE_FUNCTION, EKS_ENV.KUBE_FUNCTION);
  assert.throws(() => scalerEksSettings({ ...ok, SCALER_PARAMS: JSON.stringify(params({ maintenance: { timeZone: 'UTC', windows: [], hostMaxAgeHours: 168 } })) }), /urgentAgeHours/);
  assert.throws(() => scalerEksSettings({ ...ok, SCALER_PARAMS: JSON.stringify(params({ urgentAgeHours: 420 })) }), /needs maintenance/);
  const lambda = (answer: { FunctionError?: string; Payload?: Uint8Array }) => ({ send: async () => ({ StatusCode: 200, ...answer }) });
  const enc = (s: string) => new TextEncoder().encode(s);
  assert.deepEqual(await kubeInvoker(lambda({ Payload: enc('{"done":"scaled"}') }), 'k')({ op: 'read' }), { done: 'scaled' });
  await assert.rejects(kubeInvoker(lambda({ FunctionError: 'Unhandled', Payload: enc('{"errorMessage":"kube: no"}') }), 'k')({ op: 'read' }), /kube read: kube: no/);
  await assert.rejects(kubeInvoker(lambda({ FunctionError: 'Unhandled', Payload: enc('not json') }), 'k')({ op: 'read' }), /kube read: Unhandled/);
  await assert.rejects(kubeInvoker(lambda({ FunctionError: 'Unhandled' }), 'k')({ op: 'read' }), /kube read: Unhandled/);
});

const NODE = { name: 'n1', createdAt: 1000, deleting: false, instanceId: 'i-0123456789abcdef0', zone: 'eu-central-1a', externalIp: '203.0.113.9' };
function stubs(world: unknown, over: Partial<ObserveEksDeps> = {}) {
  const logs: string[] = [];
  const d: ObserveEksDeps = {
    kube: async () => world as KubeWorld,
    elb: { send: async () => ({ TargetHealthDescriptions: [] }) },
    cloudwatch: { send: async () => ({ MetricDataResults: [] }) },
    probe: async (r) => (r.url.includes('getServers')
      ? { status: 200, body: JSON.stringify(['b', 'a'].map((id) => ({ id, url: 'https://g1-1.bbb.example.com/bigbluebutton/api', state: 'enabled', online: 'online', load: 0 }))) }
      : { status: 500, body: '' }),
    now: () => 5000, log: (l) => logs.push(l), ...over,
  };
  return { d, logs };
}
const S = { project: '-', stage: 'test', domain: 'example.com', scaleliteSecret: 's', bbbSecret: 'b', parallel: 2 };

test('observe-eks: lifecycles, a pod without address, a gone node, two Scalelite servers, a bad answer, replicas above 1', async () => {
  assert.equal(podLifecycle({ slot: 'g1-1', name: 'p', uid: 'u', phase: 'Failed', ready: false, deleting: false }), 'Terminating');
  assert.equal(podLifecycle({ slot: 'g1-1', name: 'p', uid: 'u', phase: 'Succeeded', ready: false, deleting: true }), 'Terminating');
  assert.equal(podLifecycle({ slot: 'g1-1', name: 'p', uid: 'u', phase: 'Running', ready: false, deleting: false }), 'Pending');
  const world = {
    deployments: [{ slot: 'g1-2', replicas: 0, annotations: {} }, { slot: 'g1-1', replicas: 1, annotations: { 'bbb-scaler/shortSince': '7' } }, { slot: 'g1-3', replicas: 1, annotations: {} }],
    pods: [
      { slot: 'g1-1', name: 'slot-g1-1-b', uid: 'u2', phase: 'Pending', ready: false, deleting: false },
      { slot: 'g1-1', name: 'slot-g1-1-a', uid: 'u1', phase: 'Running', ready: true, deleting: true, node: 'n1' },
      { slot: 'g1-2', name: 'slot-g1-2-a', uid: 'u3', phase: 'Running', ready: true, deleting: true, node: 'gone', ip: '10.0.0.7' },
      { slot: 'g1-3', name: 'slot-g1-3-a', uid: 'u4', phase: 'Failed', ready: false, deleting: false, node: 'n1' },
    ],
    nodes: [NODE, { name: 'nt', createdAt: 1, deleting: false, nodePool: 'turn' }],
  };
  const { d, logs } = stubs(world);
  const w = await observeEks(d, S);
  assert.deepEqual(w.observation.slots.map((o) => [o.slot, o.instance?.lifecycle, o.launchedAt, o.ec2Stopped]), [['g1-1', 'Terminating:Wait', 1000, undefined], ['g1-2', 'Terminating:Wait', undefined, true], ['g1-3', 'Terminating', 1000, undefined]]);
  assert.deepEqual(w.pods['g1-1'], { name: 'slot-g1-1-a', uid: 'u1', deleting: true });
  assert.deepEqual(w.observation.marks, { shortSince: 7 });
  assert.equal(w.marksGroup, 'g1-1');
  assert.ok(logs.some((l) => /g1-1: pod slot-g1-1-a has no address, host unknown/.test(l)));
  assert.ok(logs.some((l) => /g1-1: Scalelite lists 2 servers with its URL; the scaler uses a/.test(l)));
  assert.equal(w.slots['g1-1'].serverId, 'a');
  assert.ok(logs.some((l) => /own hosts: turn nt has no public IPv4 yet/.test(l)));
  await assert.rejects(observeEks(stubs({ deployments: [] }).d, S), /an answer without deployments, pods and nodes/);
  await assert.rejects(observeEks(stubs({ deployments: [{ slot: 'g1-1', replicas: 2, annotations: {} }], pods: [], nodes: [] }).d, S), /replicas 2, a slot holds at most one host/);
  const empty = await observeEks(stubs({ deployments: [], pods: [], nodes: [] }).d, S);
  assert.deepEqual([empty.marksGroup, empty.observation.marks], [undefined, {}]);
});

test('observe-eks: target health by pod IP in both groups, CPU of the node, the hand-off question and its failure', async () => {
  const world = {
    deployments: [{ slot: 'g1-1', replicas: 1, annotations: { 'bbb-scaler/recordings': '0123abcd' } }],
    pods: [{ slot: 'g1-1', name: 'slot-g1-1-a', uid: 'u1', phase: 'Running', ready: true, deleting: false, node: 'n1', ip: '10.0.0.5' }],
    nodes: [NODE],
    bindings: [{ slot: 'g1-1', targetGroupArn: 'arn:tg/2' }, { slot: 'g1-1', targetGroupArn: 'arn:tg/1' }],
  };
  const { d } = stubs(world, {
    elb: { send: async (c: any) => ({ TargetHealthDescriptions: [{ Target: { Id: '10.0.0.5' }, TargetHealth: { State: c.input.TargetGroupArn === 'arn:tg/1' ? 'healthy' : 'unhealthy' } }] }) },
    cloudwatch: { send: async () => ({ MetricDataResults: [{ Id: 'cpu0', Values: [42] }] }) },
    handedOff: async (keys) => keys.slice(0, 1),
  });
  const w = await observeEks(d, S);
  const o = w.observation.slots[0];
  assert.deepEqual([o.targetHealthy, o.anyTargetHealthy, o.cpuPercent, o.handedOff], [false, true, 42, ['0123abcd']]);
  const failing = stubs(world, { handedOff: async () => { throw new Error('down'); } });
  const w2 = await observeEks(failing.d, S);
  assert.equal(w2.observation.slots[0].handedOff, undefined);
  assert.ok(failing.logs.some((l) => /hand-off: unknown \(down\)/.test(l)));
});

// regression: PE2b finding F5 (stage pe2, 2026-12-06): after bbb.maxHosts 2 -> 1 every scaler run ended with
// TargetGroupNotFoundException, the target groups of g1-2 deleted, its TargetGroupBindings left in the cluster.
test('observe-eks F11: a target group that is gone counts as no healthy target for its slot and logs it; the run goes on, any other ELB error still ends it', async () => {
  const notFound = (arn: string) => Object.assign(new Error(`Target groups '${arn}' not found`), { name: 'TargetGroupNotFoundException' });
  const world = {
    deployments: [{ slot: 'g1-1', replicas: 1, annotations: {} }, { slot: 'g1-2', replicas: 1, annotations: {} }],
    pods: [
      { slot: 'g1-1', name: 'slot-g1-1-a', uid: 'u1', phase: 'Running', ready: true, deleting: false, node: 'n1', ip: '10.0.0.5' },
      { slot: 'g1-2', name: 'slot-g1-2-a', uid: 'u2', phase: 'Running', ready: true, deleting: false, node: 'n1', ip: '10.0.0.6' },
    ],
    nodes: [NODE],
    bindings: [
      { slot: 'g1-1', targetGroupArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/g1-1-public/1' },
      { slot: 'g1-2', targetGroupArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/g1-2-public/2' },
      { slot: 'g1-2', targetGroupArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/g1-2-internal/3' },
    ],
  };
  const elb = (gone: (arn: string) => Error) => ({ send: async (c: any) => {
    const arn: string = c.input.TargetGroupArn;
    if (arn.includes('/g1-2-public/')) throw gone(arn);
    return { TargetHealthDescriptions: [{ Target: { Id: arn.includes('/g1-1-') ? '10.0.0.5' : '10.0.0.6' }, TargetHealth: { State: 'healthy' } }] };
  } });
  const { d, logs } = stubs(world, { elb: elb(notFound) });
  const w = await observeEks(d, S);
  assert.deepEqual(w.observation.slots.map((o) => [o.slot, o.targetHealthy, o.anyTargetHealthy]), [['g1-1', true, true], ['g1-2', false, true]]);
  assert.ok(logs.includes('g1-2: target group targetgroup/g1-2-public/2 not found, no healthy target there (a slot outside the configuration)'), logs.join('\n'));
  await assert.rejects(observeEks(stubs(world, { elb: elb((arn) => Object.assign(new Error(`throttled ${arn}`), { name: 'ThrottlingException' })) }).d, S), /throttled/);
});

test('nobodyOn: no pod, a pod not Ready, an empty host, a host Scalelite never listed; not a host with a meeting or unknown', () => {
  const base = { slot: 'g1-1', az: '', desired: 1 as const, warm: false, targetHealthy: true, anyTargetHealthy: true, tags: {} };
  assert.equal(nobodyOn(undefined, true), true);
  assert.equal(nobodyOn({ ...base }, true), true);
  assert.equal(nobodyOn({ ...base, instance: { id: 'u', lifecycle: 'Pending' } }, true), true);
  const on = { ...base, instance: { id: 'u', lifecycle: 'InService' as const } };
  assert.equal(nobodyOn({ ...on, bbb: { meetings: [], processingRecordings: 0 } }, true), true);
  assert.equal(nobodyOn({ ...on, bbb: { meetings: [], processingRecordings: 1 }, server: { state: 'disabled', online: true, load: 0 } }, true), false);
  assert.equal(nobodyOn({ ...on, bbb: { meetings: [{ id: 'm', startedAt: 0, participants: 1, videos: 0 }], processingRecordings: 0 }, server: { state: 'cordoned', online: true, load: 1 } }, true), false);
  assert.equal(nobodyOn({ ...on }, true), true, 'unknown host that Scalelite does not list');
  assert.equal(nobodyOn({ ...on }, false), false, 'unknown host while Scalelite is unknown');
});

test('act-eks: the Auto Scaling calls act.ts makes, as kube calls; anything else is refused', async () => {
  const calls: unknown[] = [];
  const world = {
    observation: { scaleliteReachable: true, marks: {}, slots: [{ slot: 'g1-1', az: '', desired: 1, warm: false, targetHealthy: true, anyTargetHealthy: true, tags: {}, instance: { id: 'u1', lifecycle: 'InService' }, bbb: { meetings: [{ id: 'm', startedAt: 0, participants: 1, videos: 0 }], processingRecordings: 0 }, server: { state: 'cordoned', online: true, load: 1 } }] },
    slots: {}, skippedWaiting: [], ownHosts: [], pods: { 'g1-1': { name: 'slot-g1-1-a', uid: 'u1', deleting: false } },
  } as unknown as EksWorld;
  const as = eksAutoscaling(world, { kube: async (r) => { calls.push(r); return { done: 'deleted' }; }, log: () => {} });
  // The commands act.ts sends, under the names the bundle gives their classes: act-eks.ts tells them apart by class.
  assert.deepEqual([SetDesired, CreateOrUpdateTags, DeleteTags, Heartbeat, Complete].map((c) => c.name), ['SetDesiredCapacityCommand2', 'CreateOrUpdateTagsCommand2', 'DeleteTagsCommand2', 'RecordLifecycleActionHeartbeatCommand2', 'CompleteLifecycleActionCommand2']);
  await as.send(new SetDesired({ AutoScalingGroupName: 'g1-1', DesiredCapacity: 0 }));
  assert.deepEqual([...calls], [{ op: 'scale', slot: 'g1-1', replicas: 0 }], 'a host with a meeting: replicas 0 only, its pod keeps its full grace');
  await as.send(new Heartbeat({ AutoScalingGroupName: 'g1-1', LifecycleHookName: 'h' }));
  assert.equal(calls.length, 1, 'a heartbeat is no kube call: the pod\'s grace holds it');
  await as.send(new DeleteTags({ Tags: [{ ResourceId: 'g1-1', ResourceType: 'auto-scaling-group', Key: 'bbb:scaler:idleSince' }] }));
  assert.deepEqual(calls.at(-1), { op: 'annotate', slot: 'g1-1', annotations: { 'bbb-scaler/idleSince': null } });
  await assert.rejects(as.send(new CreateOrUpdateTags({ Tags: [{ ResourceId: 'g1-1', ResourceType: 'auto-scaling-group', Key: 'project', Value: 'x', PropagateAtLaunch: false }] })), /not one of the scaler's/);
  await assert.rejects(as.send(new Complete({ AutoScalingGroupName: 'g1-1', LifecycleHookName: 'h', LifecycleActionResult: 'CONTINUE', InstanceId: 'u9' })), /u9 is not its pod/);
  await as.send(new Complete({ AutoScalingGroupName: 'g1-1', LifecycleHookName: 'h', LifecycleActionResult: 'CONTINUE', InstanceId: 'u1' }));
  assert.deepEqual(calls.at(-1), { op: 'release', slot: 'g1-1', pod: 'slot-g1-1-a', uid: 'u1' }, 'CompleteLifecycleAction CONTINUE: the pod\'s one DELETE');
  await assert.rejects(as.send(new TerminateInstanceInAutoScalingGroupCommand({ InstanceId: 'u1', ShouldDecrementDesiredCapacity: true }) as never), /platform eks has no TerminateInstanceInAutoScalingGroupCommand/);
  const none = eksAutoscaling({ ...world, pods: {} } as EksWorld, { kube: async (r) => { calls.push(r); return { done: 'scaled' }; }, log: () => {} });
  const n = calls.length;
  await none.send(new SetDesired({ AutoScalingGroupName: 'g1-1', DesiredCapacity: 1 }));
  assert.deepEqual(calls.slice(n), [{ op: 'scale', slot: 'g1-1', replicas: 1 }]);
});

// The gaps E07-verify found with its mutants V04, V05, V14, V15 and V16 (landings/E07-verify.md, section 5).
test('act-eks: nobody on the pod, so its one short DELETE goes BEFORE replicas 0 (spike E00 F-3: after it, the full grace could no longer be shortened)', async () => {
  const calls: { op: string }[] = [];
  const world = {
    observation: { scaleliteReachable: true, marks: {}, slots: [{ slot: 'g1-1', az: '', desired: 1, warm: false, targetHealthy: false, anyTargetHealthy: false, tags: {}, instance: { id: 'u1', lifecycle: 'Pending' } }] },
    slots: {}, skippedWaiting: [], ownHosts: [], pods: { 'g1-1': { name: 'slot-g1-1-a', uid: 'u1', deleting: false } },
  } as unknown as EksWorld;
  const as = eksAutoscaling(world, { kube: async (r) => { calls.push(r); return { done: r.op === 'release' ? 'deleted' : 'scaled' }; }, log: () => {} });
  await as.send(new SetDesired({ AutoScalingGroupName: 'g1-1', DesiredCapacity: 0 }));
  assert.deepEqual(calls, [{ op: 'release', slot: 'g1-1', pod: 'slot-g1-1-a', uid: 'u1' }, { op: 'scale', slot: 'g1-1', replicas: 0 }]);
});

test('slotPod and nobodyOn: a pod being deleted ranks before its running replacement; a pod not Ready gets the short grace whatever an earlier answer said', () => {
  const running = { slot: 'g1-1', name: 'slot-g1-1-a', uid: 'u1', phase: 'Running', ready: true, deleting: false };
  const draining = { slot: 'g1-1', name: 'slot-g1-1-b', uid: 'u2', phase: 'Running', ready: true, deleting: true };
  assert.equal(slotPod([running, draining])?.uid, 'u2');
  assert.equal(slotPod([draining, running])?.uid, 'u2');
  const pending = { slot: 'g1-1', az: '', desired: 1 as const, warm: false, targetHealthy: false, anyTargetHealthy: false, tags: {}, instance: { id: 'u', lifecycle: 'Pending' as const } };
  assert.equal(nobodyOn({ ...pending, bbb: { meetings: [{ id: 'm', startedAt: 0, participants: 1, videos: 0 }], processingRecordings: 1 }, server: { state: 'enabled', online: true, load: 1 } }, true), true);
});

test('observe-eks: a slot without TargetGroupBinding is healthy in no group; a pod being deleted is asked at its own address, not through the slot name', async () => {
  const meetings = '<response><returncode>SUCCESS</returncode><meetings><meeting><meetingID>r</meetingID><internalMeetingID>m1</internalMeetingID><createTime>1</createTime><startTime>1</startTime><recording>false</recording><participantCount>3</participantCount><videoCount>0</videoCount></meeting></meetings></response>';
  const recordings = '<response><returncode>SUCCESS</returncode><recordings></recordings></response>';
  const asked: string[] = [];
  const probe: ObserveEksDeps['probe'] = async (r) => {
    if (r.url.includes('getServers')) return { status: 200, body: '[]' };
    asked.push(new URL(r.url).host);
    if (new URL(r.url).host !== '10.0.0.5:8443') return { status: 503, body: '' };
    return { status: 200, body: r.url.includes('getMeetings') ? meetings : recordings };
  };
  const healthy = { send: async () => ({ TargetHealthDescriptions: [{ Target: { Id: '10.0.0.5' }, TargetHealth: { State: 'healthy' } }] }) };
  const pod = { slot: 'g1-1', name: 'slot-g1-1-a', uid: 'u1', phase: 'Running', ready: true, node: 'n1', ip: '10.0.0.5' };
  const unbound = await observeEks(stubs({ deployments: [{ slot: 'g1-1', replicas: 1, annotations: {} }], pods: [{ ...pod, deleting: false }], nodes: [NODE], bindings: [] }, { elb: healthy, probe }).d, S);
  assert.deepEqual([unbound.observation.slots[0].instance?.lifecycle, unbound.observation.slots[0].targetHealthy, unbound.observation.slots[0].anyTargetHealthy], ['InService', false, false]);
  asked.length = 0;
  const draining = await observeEks(stubs({ deployments: [{ slot: 'g1-1', replicas: 0, annotations: {} }], pods: [{ ...pod, deleting: true }], nodes: [NODE] }, { probe }).d, S);
  assert.equal(draining.observation.slots[0].instance?.lifecycle, 'Terminating:Wait');
  assert.deepEqual(draining.observation.slots[0].bbb?.meetings.map((m) => [m.id, m.participants]), [['m1', 3]]);
  assert.deepEqual(asked, ['10.0.0.5:8443', '10.0.0.5:8443'], 'getMeetings and getRecordings at the pod address');
  // E07m-verify mutant N05: without an address the pod is host unknown; the slot name would reach its replacement.
  asked.length = 0;
  const noAddress = await observeEks(stubs({ deployments: [{ slot: 'g1-1', replicas: 0, annotations: {} }], pods: [{ ...pod, ip: undefined, deleting: true }], nodes: [NODE] }, { probe }).d, S);
  assert.deepEqual([noAddress.observation.slots[0].instance?.lifecycle, noAddress.observation.slots[0].bbb], ['Terminating:Wait', undefined]);
  assert.deepEqual(asked, [], 'a pod being deleted without address is asked nowhere, not through the slot name');
});

// regression: PE2f finding F3 (stage pe2, 2026-12-07, landing F16): the node of g1-2 carried karpenter.sh/disrupted for
// an hour while its pod had no deletionTimestamp, and the scaler saw an InService host.
test('observe-eks F16: a pod on a node being ended is Terminating:Wait at once, asked through its slot name (still in its target groups), and act-eks knows it', async () => {
  const meetings = '<response><returncode>SUCCESS</returncode><meetings><meeting><meetingID>r</meetingID><internalMeetingID>m1</internalMeetingID><createTime>1</createTime><startTime>1</startTime><recording>false</recording><participantCount>3</participantCount><videoCount>0</videoCount></meeting></meetings></response>';
  const recordings = '<response><returncode>SUCCESS</returncode><recordings></recordings></response>';
  const asked: string[] = [];
  const probe: ObserveEksDeps['probe'] = async (r) => {
    if (r.url.includes('getServers')) return { status: 200, body: JSON.stringify([{ id: 'a', url: 'https://g1-1.bbb.example.com/bigbluebutton/api', state: 'enabled', online: 'online', load: 3 }]) };
    asked.push(new URL(r.url).host);
    return { status: 200, body: r.url.includes('getMeetings') ? meetings : recordings };
  };
  const healthy = { send: async () => ({ TargetHealthDescriptions: [{ Target: { Id: '10.0.0.5' }, TargetHealth: { State: 'healthy' } }] }) };
  const pod = { slot: 'g1-1', name: 'slot-g1-1-a', uid: 'u1', phase: 'Running', ready: true, deleting: false, node: 'n1', ip: '10.0.0.5' };
  const world = (disrupted: boolean) => ({ deployments: [{ slot: 'g1-1', replicas: 1, annotations: {} }], pods: [pod], nodes: [{ ...NODE, disrupted }], bindings: [{ slot: 'g1-1', targetGroupArn: 'arn:tg/1' }] });
  const ending = await observeEks(stubs(world(true), { elb: healthy, probe }).d, S);
  const o = ending.observation.slots[0];
  assert.deepEqual([o.instance?.lifecycle, o.targetHealthy, o.ec2Stopped, o.bbb?.meetings.length], ['Terminating:Wait', true, undefined, 1]);
  assert.deepEqual(asked, ['g1-1.bbb.example.com', 'g1-1.bbb.example.com'], 'through the slot name, as a running host');
  assert.deepEqual(ending.pods['g1-1'], { name: 'slot-g1-1-a', uid: 'u1', deleting: false, onDisruptedNode: true });
  const kept = await observeEks(stubs(world(false), { elb: healthy, probe }).d, S);
  assert.deepEqual([kept.observation.slots[0].instance?.lifecycle, kept.pods['g1-1']], ['InService', { name: 'slot-g1-1-a', uid: 'u1', deleting: false }]);
  // The pod on the ending node ranks first, as a pod being deleted does.
  // The successor's name sorts first, so only the rank of the ending node puts the old pod first.
  const successor = { ...pod, name: 'slot-g1-1-0', uid: 'u2', node: 'n2' };
  assert.equal(slotPod([successor, pod], (p) => p.node === 'n1')?.uid, 'u1');
  assert.equal(podLifecycle({ ...pod, phase: 'Failed' }, true), 'Terminating');

  // act-eks: replicas 0 (9c, an old generation) waits while people are on it; with nobody on it the one short DELETE
  // goes first, as for any pod.
  const calls: unknown[] = [];
  const logs: string[] = [];
  const kube = async (r: unknown) => { calls.push(r); return { done: 'deleted' }; };
  await eksAutoscaling(ending, { kube, log: (l) => logs.push(l) }).send(new SetDesired({ AutoScalingGroupName: 'g1-1', DesiredCapacity: 0 }));
  assert.deepEqual(calls, [], 'no replicas 0: it would delete the pod and take it out of its target groups');
  assert.match(logs[0], /g1-1: replicas 0 waits: pod slot-g1-1-a on a node being ended still holds people/);
  const empty = { ...ending, observation: { ...ending.observation, slots: [{ ...o, bbb: { meetings: [], processingRecordings: 0 } }] } } as EksWorld;
  await eksAutoscaling(empty, { kube, log: () => {} }).send(new SetDesired({ AutoScalingGroupName: 'g1-1', DesiredCapacity: 0 }));
  assert.deepEqual(calls, [{ op: 'release', slot: 'g1-1', pod: 'slot-g1-1-a', uid: 'u1' }, { op: 'scale', slot: 'g1-1', replicas: 0 }]);

  // Landing F17 (F16-verify N3, mutant V6): a pod on such a node that is already being deleted is not onDisruptedNode,
  // so replicas 0 does not wait for it although people are on it: its deletion runs anyway, and 0 only keeps the
  // Deployment from starting a successor.
  const deleting = await observeEks(stubs({ ...world(true), pods: [{ ...pod, deleting: true }] }, { elb: healthy, probe }).d, S);
  assert.deepEqual(deleting.pods['g1-1'], { name: 'slot-g1-1-a', uid: 'u1', deleting: true });
  assert.deepEqual([deleting.observation.slots[0].instance?.lifecycle, deleting.observation.slots[0].bbb?.meetings.length], ['Terminating:Wait', 1]);
  calls.length = 0;
  logs.length = 0;
  await eksAutoscaling(deleting, { kube, log: (l) => logs.push(l) }).send(new SetDesired({ AutoScalingGroupName: 'g1-1', DesiredCapacity: 0 }));
  assert.deepEqual([calls, logs], [[{ op: 'scale', slot: 'g1-1', replicas: 0 }], []], 'no wait and no second DELETE');
});
