// The world of fake-cloud.ts on platform eks (landing E07): the same hosts, meetings, recordings, Scalelite, probe,
// CloudWatch, SNS and prefix list, but no Auto Scaling. Each slot is a Deployment slot-gN-k in a fake Kubernetes API on
// 127.0.0.1 (test/k8s-fake.ts), its host a pod on a node, and the real kube handler (src/kube.ts) serves the scaler's
// kube function. Between two scaler runs the world plays the controllers:
// - the Deployment: replicas 1 without a running pod starts one (a node and its instance); replicas 0 with a running pod
//   deletes it with the pod's own grace (eks.forcedDrainHours, its preStop keeps the host up for that long);
// - the kubelet: a pod being deleted runs until its grace ends (the grace of its FIRST DELETE, spike E00 F-3), then the
//   instance terminates, which fake-cloud.ts reports as a violation when a meeting or a recording is still on it;
// - Karpenter's expiry (eks-design.md 16.6): a node older than expireAfterMs gets the taint karpenter.sh/disrupted at
//   once, and its deadline is expiry plus terminationGracePeriodMs. Karpenter deletes the pod so that its grace ends at
//   that deadline: at deadline minus the pod's grace, at once when that lies before the expiry (then with the rest of the
//   time as grace). Landing F16 (stage proof PE2f, finding F3: node 2h, pod 1h, the pod deleted 1h after the expiry with
//   grace 1h). When the grace runs out, the host ends whatever it holds.
import { runKube } from '../../src/kube.ts';
import type { KubeEnv } from '../../src/kube.ts';
import type { ScalerEksEnv } from '../../src/handlers/scaler-eks.ts';
import type { ScalerEksDeps } from '../../src/handlers/scaler-eks.ts';
import { FakeK8s } from '../k8s-fake.ts';
import { ENV, FakeCloud, MIN } from './fake-cloud.ts';
import type { FakeGroup, FakeInstance } from './fake-cloud.ts';

export const NS = 'bbb-media';
const PEM = Buffer.from('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n').toString('base64');
export const KUBE_FUNCTION = 'bbb-test-scaler-kube';
export const GUARD_KUBE_FUNCTION = 'bbb-test-guard-kube';
export const EKS_ENV: ScalerEksEnv = {
  STAGE: ENV.STAGE, DOMAIN: ENV.DOMAIN, PROBE_FUNCTION: ENV.PROBE_FUNCTION, KUBE_FUNCTION, SCALELITE_SECRET_ARN: ENV.SCALELITE_SECRET_ARN,
  BBB_SECRET_ARN: ENV.BBB_SECRET_ARN, TOPIC_ARN: ENV.TOPIC_ARN, METRIC_NAMESPACE: ENV.METRIC_NAMESPACE, OWN_HOSTS_LIST_ID: ENV.OWN_HOSTS_LIST_ID, SCALER_PARAMS: '{}',
};
/** eks.forcedDrainHours 72 (O-9): terminationGracePeriodSeconds and preStop of every slot pod (cdk/lib/k8s-slots.ts). */
export const POD_GRACE_MS = 72 * 3600_000;

export const deploymentPath = (slot: string) => `/apis/apps/v1/namespaces/${NS}/deployments/slot-${slot}`;
const podsPath = `/api/v1/namespaces/${NS}/pods`;
const nodePath = (i: FakeInstance) => `/api/v1/nodes/node-${i.id}`;
/** A pod uid as the API writes it (a UUID), one per instance. */
export const podUid = (i: FakeInstance) => `00000000-0000-4000-8000-${i.id.slice(-12)}`;

interface PodState { name: string; deletingUntil?: number; deletedAt?: number }

export class FakeEks extends FakeCloud {
  readonly k8s = new FakeK8s();
  /** Node expiry of the slot NodePools (Karpenter expireAfter and terminationGracePeriod); absent: none. */
  expireAfterMs?: number;
  terminationGracePeriodMs?: number;
  /** terminationGracePeriodSeconds of the slot pods (eks.forcedDrainHours) in milliseconds. */
  podGraceMs = POD_GRACE_MS;
  /** When each node expired (Karpenter's NodeClaim deletion and the taint): by instance id. */
  readonly expiredAt = new Map<string, number>();
  private readonly pods = new Map<string, PodState>();
  private podSeq = 0;
  /** Every DELETE of a slot pod: the grace it carried and whether its host held a meeting then. */
  readonly podDeletes: { slot: string; instance: string; graceSeconds: number; meetings: number; by: 'scaler' | 'deployment' | 'expiry' }[] = [];
  /** Every kube request the scaler's function served, by op. */
  readonly kubeOps: string[] = [];

  async start(): Promise<this> {
    await this.k8s.start();
    for (const g of this.groups.values()) {
      this.k8s.seed(deploymentPath(g.slot), {
        apiVersion: 'apps/v1', kind: 'Deployment',
        metadata: { name: `slot-${g.slot}`, namespace: NS, labels: { 'app.kubernetes.io/name': 'bbb-slot', 'bbb-slot': g.slot } },
        spec: { replicas: 0 },
      });
      g.targetGroups.forEach((arn, n) => this.k8s.seed(`/apis/eks.amazonaws.com/v1/namespaces/${NS}/targetgroupbindings/slot-${g.slot}-${n === 0 ? 'public' : 'internal'}`, {
        apiVersion: 'eks.amazonaws.com/v1', kind: 'TargetGroupBinding',
        metadata: { name: `slot-${g.slot}-${n === 0 ? 'public' : 'internal'}`, namespace: NS, labels: { 'bbb-slot': g.slot } },
        spec: { targetGroupARN: arn, targetType: 'ip' },
      }));
    }
    return this;
  }
  stop(): Promise<void> { return this.k8s.stop(); }

  replicas(slot: string): number { return this.k8s.object(deploymentPath(slot))!.spec.replicas; }
  annotations(slot: string): Record<string, string> { return this.k8s.object(deploymentPath(slot))!.metadata.annotations ?? {}; }
  groupOf(slot: string): FakeGroup { return [...this.groups.values()].find((g) => g.slot === slot)!; }
  hostOf(slot: string): FakeInstance | undefined { return this.instances.find((i) => i.group === this.groupOf(slot).name && i.state !== 'Terminated'); }

  private podOf(i: FakeInstance): PodState {
    let p = this.pods.get(i.id);
    if (!p) {
      p = { name: `slot-${this.slotOf(i)}-${(++this.podSeq).toString(36).padStart(5, '0')}` };
      this.pods.set(i.id, p);
    }
    return p;
  }
  private slotOf(i: FakeInstance) { return [...this.groups.values()].find((g) => g.name === i.group)!.slot; }

  private deletePod(i: FakeInstance, graceMs: number, by: 'deployment' | 'expiry') {
    const p = this.podOf(i);
    if (p.deletingUntil !== undefined) return;
    p.deletingUntil = this.now + graceMs;
    this.podDeletes.push({ slot: this.slotOf(i), instance: i.id, graceSeconds: graceMs / 1000, meetings: this.busy(i.id).meetings, by });
    i.state = 'Terminating:Wait';
    i.hookDeadline = p.deletingUntil;
  }

  /** The Deployment controller instead of Auto Scaling: one pod for replicas 1, its deletion with full grace for 0. */
  protected override reconcile(g: FakeGroup): void {
    g.desired = this.replicas(g.slot);
    const live = this.live(g.name);
    if (live.length < g.desired) this.launch(g, 'Pending');
    else if (live.length > g.desired) this.deletePod(live[0], this.podGraceMs, 'deployment');
  }

  /** Reads what the scaler did through the API (a DELETE marks its pod), plays one minute, writes pods and nodes back. */
  override advance(createMeetings: (cloud: FakeCloud) => void = () => {}): void {
    for (const i of this.instances) {
      const p = this.pods.get(i.id);
      const o = p && this.k8s.object(`${podsPath}/${p.name}`);
      if (p && o?.metadata.deletionTimestamp !== undefined && p.deletingUntil === undefined) {
        const graceMs = o.metadata.deletionGracePeriodSeconds * 1000;
        this.podDeletes.push({ slot: this.slotOf(i), instance: i.id, graceSeconds: graceMs / 1000, meetings: this.busy(i.id).meetings, by: 'scaler' });
        p.deletingUntil = this.now + graceMs;
        i.state = 'Terminating:Wait';
        i.hookDeadline = p.deletingUntil;
      }
    }
    // Karpenter: a node past expireAfter is tainted now; its pod is deleted when only the pod's grace is left before the
    // node's deadline, and gets at most that rest (spike P-9: 1500 s cut to 1199).
    if (this.expireAfterMs !== undefined) {
      for (const i of this.instances.filter((x) => (x.state === 'InService' || x.state === 'Pending') && this.now + MIN - x.createdAt >= this.expireAfterMs!)) {
        if (!this.expiredAt.has(i.id)) this.expiredAt.set(i.id, this.now);
        const deadline = this.expiredAt.get(i.id)! + (this.terminationGracePeriodMs ?? this.podGraceMs);
        if (this.now >= deadline - this.podGraceMs) this.deletePod(i, Math.min(this.podGraceMs, deadline - this.now), 'expiry');
      }
    }
    super.advance(createMeetings);
    for (const i of this.instances) {
      if (i.state.startsWith('Warmed:')) continue;
      const p = this.podOf(i);
      const path = `${podsPath}/${p.name}`;
      if (i.state === 'Terminated') {
        this.k8s.drop(path);
        this.k8s.drop(nodePath(i));
        continue;
      }
      const g = this.groupOf(this.slotOf(i));
      const draining = p.deletingUntil !== undefined;
      this.k8s.seed(path, {
        apiVersion: 'v1', kind: 'Pod',
        metadata: { name: p.name, namespace: NS, uid: podUid(i), labels: { 'app.kubernetes.io/name': 'bbb-slot', 'bbb-slot': g.slot },
          ...(draining ? { deletionTimestamp: new Date(this.now).toISOString(), deletionGracePeriodSeconds: Math.round((p.deletingUntil! - this.now) / 1000) } : {}) },
        spec: { nodeName: `node-${i.id}` },
        status: { phase: 'Running', podIP: i.ip, conditions: [{ type: 'Ready', status: i.state === 'InService' ? 'True' : 'False' }] },
      });
      this.k8s.seed(nodePath(i), {
        apiVersion: 'v1', kind: 'Node',
        metadata: { name: `node-${i.id}`, creationTimestamp: new Date(i.createdAt).toISOString(), labels: { 'karpenter.sh/nodepool': `bbb-${g.slot.split('-')[0]}`, 'topology.kubernetes.io/zone': g.az },
          ...(draining && this.expireAfterMs !== undefined && this.now - i.createdAt >= this.expireAfterMs ? { deletionTimestamp: new Date(this.now).toISOString() } : {}) },
        spec: { providerID: `aws:///${g.az}/${i.id}`, ...(this.expiredAt.has(i.id) ? { taints: [{ key: 'karpenter.sh/disrupted', effect: 'NoSchedule' }] } : {}) },
        status: { addresses: [{ type: 'InternalIP', address: i.ip }, ...(i.publicIp ? [{ type: 'ExternalIP', address: i.publicIp }] : [])] },
      });
    }
  }

  /**
   * Whether the TargetGroupBinding deregisters a pod being deleted (true: what the load balancer controller does with a
   * terminating endpoint, as Auto Scaling does with an instance in Terminating:Wait). Then the slot's name no longer
   * reaches the host through the ALBs, and Scalelite's poller takes it offline. False: the pod stays registered until
   * it ends, which eks-design.md 16.6 assumes for "the meeting runs on through the drain".
   */
  deregisterTerminating = true;
  protected override viaAlb(i: FakeInstance | undefined): boolean {
    return i !== undefined && (i.state === 'InService' || (!this.deregisterTerminating && i.state === 'Terminating:Wait')) && this.answering(i);
  }
  /** Target type ip: the target is the pod's (the node's) private address. */
  override readonly elb = {
    send: async (command: any): Promise<any> => {
      this.calls.push(command.constructor.name);
      const g = [...this.groups.values()].find((x) => x.targetGroups.includes(command.input.TargetGroupArn));
      if (!g) throw new Error('fake elb: unknown target group');
      return {
        TargetHealthDescriptions: this.instances.filter((i) => i.group === g.name && (i.state === 'InService' || (!this.deregisterTerminating && i.state === 'Terminating:Wait')))
          .map((i) => ({ Target: { Id: i.ip, Port: 8443 }, TargetHealth: { State: this.answering(i) ? 'healthy' : 'initial' } })),
      };
    },
  };

  /** The kube functions run the real handler against the fake API; every other function as in fake-cloud.ts. */
  readonly eksLambda = {
    send: async (command: any): Promise<any> => {
      const name = command.input.FunctionName;
      if (name !== KUBE_FUNCTION && name !== GUARD_KUBE_FUNCTION) return this.lambda.send(command);
      this.calls.push('Invoke');
      const request = JSON.parse(new TextDecoder().decode(command.input.Payload));
      this.kubeOps.push(request.op);
      if (request.op === 'scale' && this.k8s.object(deploymentPath(request.slot))?.spec.replicas === request.replicas) this.repeated.push(`${this.time()} replicas ${request.replicas} on ${request.slot}`);
      const env: KubeEnv = { CLUSTER_NAME: 'bbb-test', CLUSTER_ENDPOINT: 'https://abc.gr7.eu-central-1.eks.amazonaws.com', CLUSTER_CA: PEM, KUBE_CALLS: name === KUBE_FUNCTION ? 'scaler' : 'guard' };
      try {
        const answer = await runKube(request, env, { credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'fake' }, region: 'eu-central-1', transport: this.k8s.transport, sleep: async () => {}, log: () => {} });
        return { StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify(answer)) };
      } catch (e) {
        return { StatusCode: 200, FunctionError: 'Unhandled', Payload: new TextEncoder().encode(JSON.stringify({ errorType: 'Error', errorMessage: (e as Error).message })) };
      }
    },
  };

  eksDeps(log: (line: string) => void = () => {}): ScalerEksDeps {
    return { elb: this.elb, ec2: this.ec2, cloudwatch: this.cloudwatch, sns: this.sns, secrets: this.secrets, lambda: this.eksLambda, now: () => this.now, log };
  }
}
