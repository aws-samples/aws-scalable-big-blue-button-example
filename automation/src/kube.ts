import { k8sClient } from './k8s.ts';
import type { Credentials, K8sClient, K8sObject, Transport } from './k8s.ts';

/**
 * The Kubernetes side of the scaler and the generation guard on platform eks (landing E07, eks-design.md 4.2 and 8):
 * handler index.kube in the isolated subnets with the applier's security group (HTTPS to the private Kubernetes API and
 * to the S3 gateway endpoint, nothing else), so that the scaler and the guard, which call AWS APIs outside the VPC, never
 * need a route to the cluster. Each of the two callers has its own function with its own role, its own access entry and
 * its own Kubernetes group (assets/k8s/rbac.json): KUBE_CALLS names what the function may do, as PROBE_CALLS does for the
 * probe.
 *
 * - `read` (scaler and guard): the slot Deployments of namespace bbb-media (label app.kubernetes.io/name=bbb-slot), their
 *   pods, the nodes those pods run on, and (scaler only) the slots' TargetGroupBindings. Only the fields observe-eks.ts
 *   and the guard read, never a pod spec, an environment or a secret. A node's taints are read for one key only,
 *   DISRUPTED_TAINT (landing F16); the nodes are what the ClusterRole bbb-scaler-nodes already lets it list.
 * - `scale` (scaler): spec.replicas of one slot Deployment to 0 or 1 through its scale subresource.
 * - `annotate` (scaler): the scaler's own annotations (ANNOTATION_PREFIX and a key of ANNOTATION_KEYS) on one slot
 *   Deployment; a value matching ANNOTATION_VALUE, or null to remove it. No other annotation and no other field.
 * - `release` (scaler): deletes one slot pod ONCE with RELEASE_GRACE_S, named by name and uid (k8s.ts remove(): the uid
 *   is a precondition, and a pod that is already being deleted gets no second DELETE, spike E00 finding F-3).
 * Every input is checked before the first call; a slot is gN-k, its Deployment slot-gN-k.
 */

export const MEDIA_NAMESPACE = 'bbb-media';
/** The label of every slot pod and Deployment (cdk/lib/k8s-slots.ts SLOT_APP), and the one naming its slot. */
export const SLOT_SELECTOR = 'app.kubernetes.io/name=bbb-slot';
export const SLOT_LABEL = 'bbb-slot';
/** The node label of its NodePool (Karpenter) and its zone. */
export const NODEPOOL_LABEL = 'karpenter.sh/nodepool';
export const ZONE_LABEL = 'topology.kubernetes.io/zone';
/**
 * Landing F16 (stage proof PE2f, finding F3): the taint Karpenter puts on a node it has begun to end (expiry, drift,
 * consolidation), at the moment its NodeClaim gets its deletionTimestamp. On PE2f the slot pod on such a node kept no
 * deletionTimestamp for an hour (node terminationGracePeriod 2h, pod grace 1h), so only this taint showed the end.
 */
export const DISRUPTED_TAINT = 'karpenter.sh/disrupted';
/** The scaler's annotations on a slot Deployment: what ASG tags under bbb:scaler: hold on ECS (observe.ts TAG_PREFIX). */
export const ANNOTATION_PREFIX = 'bbb-scaler/';
export const ANNOTATION_KEYS = ['startedAt', 'drainSince', 'idleSince', 'offlineSince', 'heartbeatAt', 'brokenAt', 'notified', 'recordings', 'shortSince', 'surplusSince'] as const;
/** A time in milliseconds, or the comma lists of the notified and recordings marks (scaler-types.ts TAG_VALUE_MAX). */
export const ANNOTATION_VALUE = /^[0-9a-z.,]{1,256}$/;
/** The grace of the one DELETE of an idle slot pod: its containers stop within it (spike E00: 2 to 5 s with 1 s). */
export const RELEASE_GRACE_S = 30;
const SLOT = /^g[1-9][0-9]*-[1-9][0-9]*$/;

export const KUBE_ENV = {
  CLUSTER_NAME: 'the EKS cluster name (bbb-<stage>), signed into each token',
  CLUSTER_ENDPOINT: 'the private endpoint of the Kubernetes API (https://...eks.amazonaws.com)',
  CLUSTER_CA: "base64 of the cluster CA's PEM (DescribeCluster certificateAuthority.data), the only CA trusted",
  KUBE_CALLS: 'scaler (read, scale, annotate, release) or guard (read only)',
} as const;
export type KubeEnv = { readonly [K in keyof typeof KUBE_ENV]: string };
export type KubeCalls = 'scaler' | 'guard';

export type KubeRequest =
  | { readonly op: 'read' }
  | { readonly op: 'scale'; readonly slot: string; readonly replicas: 0 | 1 }
  | { readonly op: 'annotate'; readonly slot: string; readonly annotations: Readonly<Record<string, string | null>> }
  | { readonly op: 'release'; readonly slot: string; readonly pod: string; readonly uid: string };

export interface KubeDeployment { readonly slot: string; readonly replicas: number; readonly annotations: Readonly<Record<string, string>> }
export interface KubePod {
  readonly slot: string;
  readonly name: string;
  readonly uid: string;
  readonly phase: string;
  readonly ready: boolean;
  readonly deleting: boolean;
  /** Seconds the pod was given at its deletion (deletionGracePeriodSeconds). */
  readonly graceSeconds?: number;
  readonly node?: string;
  readonly ip?: string;
}
export interface KubeNode {
  readonly name: string;
  /** creationTimestamp in milliseconds: when Auto Mode made the node (its instance), the age signal of eks-design.md 16.3. */
  readonly createdAt: number;
  readonly instanceId?: string;
  readonly zone?: string;
  readonly nodePool?: string;
  readonly externalIp?: string;
  readonly deleting: boolean;
  /** Karpenter is ending the node: it carries DISRUPTED_TAINT, or it has a deletionTimestamp itself. */
  readonly disrupted: boolean;
}
export interface KubeBinding { readonly slot: string; readonly targetGroupArn: string }
export interface KubeWorld { readonly deployments: readonly KubeDeployment[]; readonly pods: readonly KubePod[]; readonly nodes: readonly KubeNode[]; readonly bindings?: readonly KubeBinding[] }
export type KubeResponse = KubeWorld | { readonly done: string };

/** Checks the environment; throws with every missing variable at once. */
export function kubeSettings(env: Readonly<Record<string, string | undefined>>): KubeEnv {
  const missing = Object.keys(KUBE_ENV).filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`kube environment: ${missing.join(', ')} missing`);
  if (env.KUBE_CALLS !== 'scaler' && env.KUBE_CALLS !== 'guard') throw new Error('kube environment: KUBE_CALLS must be scaler or guard');
  return Object.fromEntries(Object.keys(KUBE_ENV).map((k) => [k, env[k]!])) as KubeEnv;
}

export interface KubeDeps {
  readonly credentials: Credentials | (() => Promise<Credentials>);
  readonly region: string;
  readonly transport?: Transport;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly log: (line: string) => void;
}

const deploymentName = (slot: string) => `slot-${slot}`;
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const slotOf = (o: K8sObject) => o.metadata.labels?.[SLOT_LABEL];
const time = (v: unknown) => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** The request as the caller may send it; throws on anything else, before any call. */
export function checkRequest(request: unknown, calls: KubeCalls): KubeRequest {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) throw new Error('kube: a request must be an object');
  const r = request as Record<string, unknown>;
  const op = r.op;
  if (op === 'read') return { op };
  if (calls !== 'scaler') throw new Error(`kube: ${JSON.stringify(op)} is not allowed for ${calls}`);
  if (typeof r.slot !== 'string' || !SLOT.test(r.slot)) throw new Error('kube: slot must be a slot name gN-k');
  const slot = r.slot;
  if (op === 'scale') {
    if (r.replicas !== 0 && r.replicas !== 1) throw new Error('kube: replicas must be 0 or 1');
    return { op, slot, replicas: r.replicas };
  }
  if (op === 'annotate') {
    const a = r.annotations;
    if (a === null || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).length === 0) throw new Error('kube: annotations must be an object with at least one key');
    for (const [k, v] of Object.entries(a)) {
      if (!k.startsWith(ANNOTATION_PREFIX) || !(ANNOTATION_KEYS as readonly string[]).includes(k.slice(ANNOTATION_PREFIX.length))) throw new Error(`kube: annotation ${JSON.stringify(k)} is not one of the scaler's`);
      if (v !== null && (typeof v !== 'string' || !ANNOTATION_VALUE.test(v))) throw new Error(`kube: annotation ${k} has a value that is no time or list`);
    }
    return { op, slot, annotations: a as Record<string, string | null> };
  }
  if (op === 'release') {
    if (typeof r.pod !== 'string' || !r.pod.startsWith(`${deploymentName(slot)}-`) || !/^[a-z0-9-]{1,253}$/.test(r.pod)) throw new Error('kube: pod must be a pod of the slot');
    if (typeof r.uid !== 'string' || !/^[0-9a-f-]{1,64}$/i.test(r.uid)) throw new Error('kube: uid must be a pod uid');
    return { op, slot, pod: r.pod, uid: r.uid };
  }
  throw new Error(`kube: unknown op ${JSON.stringify(op)}`);
}

/** The world of the slots, reduced to the fields the scaler and the guard read. */
async function read(k8s: K8sClient, calls: KubeCalls): Promise<KubeWorld> {
  const [deployments, pods, nodes, bindings] = await Promise.all([
    k8s.list({ apiVersion: 'apps/v1', plural: 'deployments', namespace: MEDIA_NAMESPACE }, SLOT_SELECTOR),
    k8s.list({ apiVersion: 'v1', plural: 'pods', namespace: MEDIA_NAMESPACE }, SLOT_SELECTOR),
    k8s.list({ apiVersion: 'v1', plural: 'nodes' }),
    calls === 'scaler' ? k8s.list({ apiVersion: 'eks.amazonaws.com/v1', plural: 'targetgroupbindings', namespace: MEDIA_NAMESPACE }) : Promise.resolve(undefined),
  ]);
  const used = new Set(pods.map((p) => str((p.spec as { nodeName?: unknown } | undefined)?.nodeName)));
  return {
    deployments: deployments.flatMap((d) => {
      const slot = slotOf(d);
      if (!slot || !SLOT.test(slot) || d.metadata.name !== deploymentName(slot)) return [];
      const annotations = Object.fromEntries(Object.entries(d.metadata.annotations ?? {}).filter(([k]) => k.startsWith(ANNOTATION_PREFIX)));
      const replicas = (d.spec as { replicas?: unknown } | undefined)?.replicas;
      return [{ slot, replicas: typeof replicas === 'number' ? replicas : 1, annotations }];
    }),
    pods: pods.flatMap((p) => {
      const slot = slotOf(p);
      if (!slot || !SLOT.test(slot) || !p.metadata.uid) return [];
      const status = (p.status ?? {}) as { phase?: unknown; podIP?: unknown; conditions?: { type?: unknown; status?: unknown }[] };
      const grace = (p.metadata as { deletionGracePeriodSeconds?: unknown }).deletionGracePeriodSeconds;
      const node = str((p.spec as { nodeName?: unknown } | undefined)?.nodeName);
      const ip = str(status.podIP);
      return [{
        slot, name: p.metadata.name, uid: p.metadata.uid, phase: str(status.phase) ?? 'Unknown',
        ready: (status.conditions ?? []).some((c) => c?.type === 'Ready' && c?.status === 'True'),
        deleting: p.metadata.deletionTimestamp !== undefined,
        ...(typeof grace === 'number' ? { graceSeconds: grace } : {}),
        ...(node ? { node } : {}), ...(ip ? { ip } : {}),
      }];
    }),
    // Only the nodes of slot pods and of the turn and bbb-gN NodePools (own hosts), never the frontend's.
    nodes: nodes.flatMap((n) => {
      const pool = n.metadata.labels?.[NODEPOOL_LABEL];
      if (!used.has(n.metadata.name) && !(pool && /^(bbb-g[1-9][0-9]*|turn)$/.test(pool))) return [];
      const createdAt = time((n.metadata as { creationTimestamp?: unknown }).creationTimestamp);
      if (createdAt === undefined) return [];
      const providerId = str((n.spec as { providerID?: unknown } | undefined)?.providerID);
      const addresses = ((n.status as { addresses?: { type?: unknown; address?: unknown }[] } | undefined)?.addresses ?? []);
      const externalIp = str(addresses.find((a) => a?.type === 'ExternalIP')?.address);
      const instanceId = providerId && /\/(i-[0-9a-f]{8,17})$/.exec(providerId)?.[1];
      const zone = n.metadata.labels?.[ZONE_LABEL];
      const deleting = n.metadata.deletionTimestamp !== undefined;
      const taints = (n.spec as { taints?: { key?: unknown }[] } | undefined)?.taints;
      const tainted = Array.isArray(taints) && taints.some((t) => t?.key === DISRUPTED_TAINT);
      return [{
        name: n.metadata.name, createdAt, deleting, disrupted: deleting || tainted,
        ...(instanceId ? { instanceId } : {}), ...(zone ? { zone } : {}), ...(pool ? { nodePool: pool } : {}), ...(externalIp ? { externalIp } : {}),
      }];
    }),
    ...(bindings === undefined ? {} : {
      bindings: bindings.flatMap((b) => {
        const slot = slotOf(b);
        const arn = str((b.spec as { targetGroupARN?: unknown } | undefined)?.targetGroupARN);
        return slot && SLOT.test(slot) && arn ? [{ slot, targetGroupArn: arn }] : [];
      }),
    }),
  };
}

/** One request of the scaler or the guard. Every answer is facts the caller needs, never a field it did not ask for. */
export async function runKube(request: unknown, env: KubeEnv, deps: KubeDeps): Promise<KubeResponse> {
  const calls = env.KUBE_CALLS as KubeCalls;
  const r = checkRequest(request, calls);
  const k8s = k8sClient({
    cluster: { name: env.CLUSTER_NAME, region: deps.region, endpoint: env.CLUSTER_ENDPOINT, caData: env.CLUSTER_CA },
    credentials: deps.credentials,
    ...(deps.transport ? { transport: deps.transport } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  });
  if (r.op === 'read') return read(k8s, calls);
  const ref = { apiVersion: 'apps/v1', plural: 'deployments', namespace: MEDIA_NAMESPACE, name: deploymentName(r.slot) };
  if (r.op === 'scale') {
    await k8s.patch(ref, { spec: { replicas: r.replicas } }, 'scale');
    deps.log(`kube: ${ref.name} replicas ${r.replicas}`);
    return { done: 'scaled' };
  }
  if (r.op === 'annotate') {
    await k8s.patch(ref, { metadata: { annotations: r.annotations } });
    return { done: 'annotated' };
  }
  // release: only the pod of this slot with this uid; a successor of the same name is never deleted.
  const podRef = { apiVersion: 'v1', plural: 'pods', namespace: MEDIA_NAMESPACE, name: r.pod };
  const current = await k8s.get(podRef);
  if (current === undefined) return { done: 'absent' };
  if (current.metadata.uid !== r.uid || slotOf(current) !== r.slot) throw new Error(`kube: ${r.pod} is not the pod the scaler observed`);
  const done = await k8s.remove(podRef, RELEASE_GRACE_S);
  deps.log(`kube: ${r.pod} ${done}${done === 'already-deleting' ? ' (it ends at the grace of its first deletion, spike F-3)' : ` with grace ${RELEASE_GRACE_S} s`}`);
  return { done };
}
