import { DescribeTargetHealthCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { slotNumbers } from './decide.ts';
import { ANNOTATION_PREFIX } from './kube.ts';
import type { KubePod, KubeRequest, KubeResponse, KubeWorld } from './kube.ts';
import { askHost, cpuPercent, hostApi, meetingHash, pool, privateHostApi, readMarks, readSlotTags, scaleliteServers, TAG_PREFIX } from './observe.ts';
import type { ObserveDeps, ObserveSettings, SlotContext, World } from './observe.ts';
import { ownHostsTarget, ownHostsWithoutIpv4, ROLE_TAG, SLOT_TAG, TURN_ROLE } from './prefix-list.ts';
import type { OwnHostInstance } from './prefix-list.ts';
import { sameServerUrl } from './scalelite.ts';
import type { Lifecycle, SlotObservation } from './scaler-types.ts';
import { parseRecordEntry } from './scaler-types.ts';

/**
 * observe() of platform eks (landing E07, eks-design.md 4.2): the same World as observe.ts, read from the Kubernetes API
 * through the kube function (src/kube.ts, inside the VPC) instead of Auto Scaling and EC2. Nothing here changes anything.
 *
 * - A slot is its Deployment slot-gN-k in bbb-media: spec.replicas is the desired capacity, the scaler's annotations
 *   (bbb-scaler/<key>) are its tags. The cluster-wide marks are annotations of the first slot's Deployment, as on ECS the
 *   tags of the first slot group (no ConfigMap: none is applied, and the scaler role may create nothing).
 * - The slot's instance is its pod (id: the pod uid): not Ready -> Pending, Ready -> InService, being deleted while it
 *   runs (preStop) -> Terminating:Wait, Failed or Succeeded -> Terminating. A Deployment holds at most one pod; beside a
 *   pod being deleted a new one may wait, and the deleting one comes first, as observe.ts slotInstance() does.
 * - Landing F16 (stage proof PE2f, finding F3): a pod on a node Karpenter has begun to end (KubeNode.disrupted: its
 *   taint karpenter.sh/disrupted or its own deletionTimestamp) is Terminating:Wait too, before the pod has a
 *   deletionTimestamp. The node's terminationGracePeriod is the pod's grace plus eks.forcedDrainHours, so Karpenter
 *   deletes the pod only eks.forcedDrainHours after the node's expiry; until then the pod stays in its target groups.
 *   decide() then does what it does for a deleting pod: it cordons the slot in Scalelite at once, waits for the last
 *   meeting and its quiet time, and completes the hook, which here is the pod's one DELETE with RELEASE_GRACE_S; the
 *   Deployment starts its successor on another node (the taint keeps it off this one).
 * - The host's age (SlotObservation.launchedAt) is the creationTimestamp of the pod's node: Auto Mode begins to end the
 *   node at eks.nodeMaxAgeHours, Karpenter deletes its pod at eks.nodeMaxAgeHours plus eks.forcedDrainHours, and the
 *   node is gone at the latest at eks.nodeMaxAgeHours plus twice eks.forcedDrainHours, whatever pod it runs.
 * - A pod being deleted whose node is gone, or that never got a node, counts as stopped (ec2Stopped).
 * - Target health: DescribeTargetHealth of the slot's two target groups (from its TargetGroupBindings), the target being
 *   the pod's IP (host network: the node's private IPv4). CPU: AWS/EC2 CPUUtilization of the node's instance.
 * - No warm pool: platform eks has bbb.warmPool 0 (config loader), so no slot is warm and no hook waits.
 * - Own hosts: the ExternalIP of every node of a slot pod (bbb:slot) and of the NodePool turn (bbb:role turn).
 */

export interface ObserveEksDeps extends Pick<ObserveDeps, 'elb' | 'cloudwatch' | 'probe' | 'handedOff' | 'now' | 'log'> {
  readonly kube: (request: KubeRequest) => Promise<KubeResponse>;
}

/** The annotations of a Deployment under the tag keys observe.ts reads (TAG_PREFIX instead of ANNOTATION_PREFIX). */
export const asTags = (annotations: Readonly<Record<string, string>>): Map<string, string> =>
  new Map(Object.entries(annotations).filter(([k]) => k.startsWith(ANNOTATION_PREFIX)).map(([k, v]) => [TAG_PREFIX + k.slice(ANNOTATION_PREFIX.length), v]));

/** `onDisruptedNode`: the pod's node is being ended by Karpenter (KubeNode.disrupted). */
export function podLifecycle(p: KubePod, onDisruptedNode = false): Lifecycle {
  if (p.phase === 'Failed' || p.phase === 'Succeeded') return 'Terminating';
  if (p.deleting || onDisruptedNode) return 'Terminating:Wait';
  return p.ready && p.phase === 'Running' ? 'InService' : 'Pending';
}

/** The slot's pod: one being deleted or on a node being ended first (it may hold people), then a running one, then the lowest name. */
export function slotPod(pods: readonly KubePod[], disrupted: (p: KubePod) => boolean = () => false): KubePod | undefined {
  const rank: Record<Lifecycle, number> = { 'Terminating:Wait': 0, InService: 1, 'Pending:Wait': 2, Pending: 2, Terminating: 3 };
  const of = (p: KubePod) => rank[podLifecycle(p, disrupted(p))];
  return [...pods].sort((a, b) => of(a) - of(b) || (a.name < b.name ? -1 : 1))[0];
}

/**
 * Whether the scaler may end the slot's pod at once (RELEASE_GRACE_S of kube.ts) when decide() sets its slot to 0:
 * nobody can be on it. No pod; a pod not yet Ready; a host whose own API reports no meeting and no recording in
 * processing; or a host Scalelite (reachable) does not list, so that no meeting was ever sent to it (a start that timed
 * out). Otherwise the Deployment ends the pod with its own grace (eks.forcedDrainHours, its preStop keeps it running),
 * and decide() sees it in Terminating:Wait like a host in the termination hook on ECS.
 */
export function nobodyOn(o: SlotObservation | undefined, scaleliteReachable: boolean): boolean {
  if (o?.instance === undefined || o.instance.lifecycle === 'Pending') return true;
  if (o.bbb !== undefined && o.bbb.meetings.length === 0 && o.bbb.processingRecordings === 0) return true;
  return scaleliteReachable && o.server === undefined;
}

/** EKS's World also names each slot's pod (for the one DELETE of act-eks.ts). */
export interface EksWorld extends World {
  readonly pods: Readonly<Record<string, { readonly name: string; readonly uid: string; readonly deleting: boolean; readonly onDisruptedNode?: true }>>;
  /** Landing E12b: nodes of running slot pods and TURN nodes without an ExternalIP (prefix-list.ts ownHostsWithoutIpv4). */
  readonly nodesWithoutExternalIp: number;
}

async function health(deps: ObserveEksDeps, slot: string, arns: readonly string[], ip: string | undefined): Promise<{ every: boolean; any: boolean }> {
  if (ip === undefined) return { every: false, any: false };
  let healthyIn = 0;
  for (const arn of arns) {
    let answer;
    try {
      answer = await deps.elb.send(new DescribeTargetHealthCommand({ TargetGroupArn: arn }));
    } catch (e) {
      // Landing F11 (PE2b finding F5): the TargetGroupBinding of a slot that left the configuration stays in the
      // cluster, its target group does not. The slot is healthy in no such group, and the run goes on for the others.
      // By the error's name, never its class: the bundle renames the classes (landing F9).
      if ((e as Error).name !== 'TargetGroupNotFoundException') throw e;
      deps.log(`${slot}: target group ${arn.split(':').pop()} not found, no healthy target there (a slot outside the configuration)`);
      continue;
    }
    if ((answer.TargetHealthDescriptions ?? []).some((d) => d.Target?.Id === ip && d.TargetHealth?.State === 'healthy')) healthyIn++;
  }
  return { every: arns.length > 0 && healthyIn === arns.length, any: healthyIn > 0 };
}

export async function observeEks(deps: ObserveEksDeps, s: ObserveSettings): Promise<EksWorld> {
  const world = await deps.kube({ op: 'read' }) as KubeWorld;
  if (!Array.isArray(world?.deployments) || !Array.isArray(world.pods) || !Array.isArray(world.nodes)) throw new Error('kube: an answer without deployments, pods and nodes');
  const found = world.deployments.map((d) => ({ ...d, ...slotNumbers(d.slot) })).sort((a, b) => a.generation - b.generation || a.index - b.index);
  const nodes = new Map(world.nodes.map((n) => [n.name, n]));
  const disrupted = (p: KubePod) => p.node !== undefined && nodes.get(p.node)?.disrupted === true;
  const pods = new Map(found.map((d) => [d.slot, slotPod(world.pods.filter((p) => p.slot === d.slot), disrupted)]));
  const instanceOf = (slot: string) => {
    const p = pods.get(slot);
    return p ? { id: p.uid, lifecycle: podLifecycle(p, disrupted(p)) } : undefined;
  };
  const nodeOf = (slot: string) => {
    const name = pods.get(slot)?.node;
    return name === undefined ? undefined : nodes.get(name);
  };
  const targets = (slot: string) => (world.bindings ?? []).filter((b) => b.slot === slot).map((b) => b.targetGroupArn).sort();
  const inService = found.flatMap((d) => (instanceOf(d.slot)?.lifecycle === 'InService' && nodeOf(d.slot)?.instanceId ? [nodeOf(d.slot)!.instanceId!] : []));

  const [servers, healths, cpu] = await Promise.all([
    scaleliteServers(deps, s),
    Promise.all(found.map((d) => {
      const i = instanceOf(d.slot);
      return i && i.lifecycle !== 'Terminating' ? health(deps, d.slot, targets(d.slot), pods.get(d.slot)?.ip) : { every: false, any: false };
    })),
    cpuPercent(deps, inService),
  ]);

  const hosts = await pool(found, s.parallel, async (d) => {
    const i = instanceOf(d.slot);
    if (!i || i.lifecycle === 'Terminating') return undefined;
    // A pod on a node being ended, not yet deleted itself, is still in its target groups: asked like a running one.
    if (i.lifecycle === 'Terminating:Wait' && pods.get(d.slot)!.deleting) {
      // Out of its target groups (the binding deregisters a terminating pod): its own address on 8443, as on ECS.
      const ip = pods.get(d.slot)?.ip;
      if (!ip) {
        deps.log(`${d.slot}: pod ${pods.get(d.slot)!.name} has no address, host unknown`);
        return undefined;
      }
      return askHost(deps, d.slot, privateHostApi(ip), s.bbbSecret);
    }
    return askHost(deps, d.slot, hostApi(d.slot, s.domain), s.bbbSecret);
  });

  // recording.offHost: as observe.ts, one question for the record keys of every slot.
  const keysOf = (n: number) => [...new Set([...(readSlotTags(asTags(found[n].annotations)).recordings ?? []).map((e) => parseRecordEntry(e)!.key), ...(hosts[n]?.meetings.flatMap((m) => (m.recordKey ? [m.recordKey] : [])) ?? [])])];
  const allKeys = deps.handedOff ? [...new Set(found.flatMap((_, n) => keysOf(n)))].sort() : [];
  let handed: Set<string> | undefined;
  if (deps.handedOff && allKeys.length > 0) {
    try {
      handed = new Set(await deps.handedOff(allKeys));
    } catch (e) {
      deps.log(`hand-off: unknown (${(e as Error).message}), every record key stays pending`);
    }
  }

  const slots: SlotObservation[] = [];
  const contexts: Record<string, SlotContext> = {};
  const podsOut: Record<string, { name: string; uid: string; deleting: boolean; onDisruptedNode?: true }> = {};
  found.forEach((d, n) => {
    const { notifiedHashes, ...marks } = readSlotTags(asTags(d.annotations));
    const bbb = hosts[n];
    const notified = notifiedHashes && bbb ? bbb.meetings.map((m) => m.id).filter((id) => notifiedHashes.includes(meetingHash(id))) : [];
    const serverUrl = hostApi(d.slot, s.domain);
    const matches = (servers ?? []).filter((x) => sameServerUrl(x.url, serverUrl)).sort((a, b) => (a.id < b.id ? -1 : 1));
    if (matches.length > 1) deps.log(`${d.slot}: Scalelite lists ${matches.length} servers with its URL; the scaler uses ${matches[0].id}`);
    const server = matches[0];
    const instance = instanceOf(d.slot);
    const pod = pods.get(d.slot);
    const node = nodeOf(d.slot);
    const cpuOfHost = node?.instanceId && instance?.lifecycle === 'InService' ? cpu.get(node.instanceId) : undefined;
    if (d.replicas !== 0 && d.replicas !== 1) throw new Error(`${d.slot}: replicas ${d.replicas}, a slot holds at most one host`);
    // The zone the Deployment pins (odd slots a, even b, cdk/lib/k8s-slots.ts); the node's own once it has one.
    const az = node?.zone ?? '';
    slots.push({
      slot: d.slot,
      az,
      desired: d.replicas,
      ...(instance ? { instance } : {}),
      warm: false,
      targetHealthy: healths[n].every,
      anyTargetHealthy: healths[n].any,
      ...(instance?.lifecycle === 'Terminating:Wait' && node === undefined ? { ec2Stopped: true as const } : {}),
      ...(node ? { launchedAt: node.createdAt } : {}),
      ...(server ? { server: { state: server.state, online: server.online, load: server.load } } : {}),
      ...(bbb ? { bbb } : {}),
      ...(cpuOfHost !== undefined ? { cpuPercent: cpuOfHost } : {}),
      ...(handed && keysOf(n).length > 0 ? { handedOff: keysOf(n).filter((k) => handed!.has(k)) } : {}),
      tags: { ...marks, ...(notified.length > 0 ? { notified } : {}) },
    });
    contexts[d.slot] = { slot: d.slot, groupName: d.slot, instanceId: instance?.id, lifecycle: instance?.lifecycle, warmWaiting: [], serverUrl, serverId: server?.id };
    if (pod) podsOut[d.slot] = { name: pod.name, uid: pod.uid, deleting: pod.deleting, ...(!pod.deleting && disrupted(pod) ? { onDisruptedNode: true as const } : {}) };
  });

  // Own hosts: the nodes of slot pods that still run, and the TURN nodes, as EC2 instances of prefix-list.ts.
  const own: OwnHostInstance[] = [];
  for (const d of found) {
    const node = nodeOf(d.slot);
    const p = pods.get(d.slot);
    if (node && p && p.phase !== 'Failed' && p.phase !== 'Succeeded') own.push({ InstanceId: node.instanceId ?? node.name, PublicIpAddress: node.externalIp, State: { Name: node.deleting ? 'shutting-down' : 'running' }, Tags: [{ Key: SLOT_TAG, Value: d.slot }] });
  }
  for (const node of world.nodes.filter((x) => x.nodePool === TURN_ROLE)) {
    own.push({ InstanceId: node.instanceId ?? node.name, PublicIpAddress: node.externalIp, State: { Name: node.deleting ? 'shutting-down' : 'running' }, Tags: [{ Key: ROLE_TAG, Value: TURN_ROLE }] });
  }

  const first = found[0];
  return {
    observation: { scaleliteReachable: servers !== undefined, slots, marks: first ? readMarks(asTags(first.annotations)) : {} },
    slots: contexts,
    marksGroup: first?.slot,
    skippedWaiting: [],
    ownHosts: ownHostsTarget(own, deps.log),
    pods: podsOut,
    nodesWithoutExternalIp: ownHostsWithoutIpv4(own),
  };
}
