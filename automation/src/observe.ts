import { createHash } from 'node:crypto';
import { DescribeAutoScalingGroupsCommand, DescribeWarmPoolCommand } from '@aws-sdk/client-auto-scaling';
import type { AutoScalingGroup, Instance } from '@aws-sdk/client-auto-scaling';
import { GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { DescribeTargetHealthCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import { hostCalls, hostObservation } from './bbb.ts';
import { slotNumbers } from './decide.ts';
import { OWN_HOST_STATES, ownHostsTarget, ROLE_TAG, SLOT_TAG } from './prefix-list.ts';
import type { OwnHostEntry, OwnHostInstance } from './prefix-list.ts';
import type { ProbeRequest, ProbeResponse } from './probe.ts';
import { getServersRequest, parseServers, sameServerUrl } from './scalelite.ts';
import type { ScaleliteServer } from './scalelite.ts';
import type { Lifecycle, Marks, Observation, SlotObservation, SlotTags } from './scaler-types.ts';
import { parseRecordEntry, RECORD_ENTRY } from './scaler-types.ts';

/**
 * Reads the world for decide(): the slot Auto Scaling groups (tag bbb:slot of this project and
 * stage), their instance's lifecycle, the instance's health in the slot's target groups, the slot's warm pool, the CPU
 * of each instance in service, when each instance first started (EC2), Scalelite's server list and each host's own
 * API, the last two through the probe; and the public IPv4 of the stage's running slot and TURN hosts, the target of
 * the prefix list bbb-<stage>-own-hosts (prefix-list.ts).
 * Nothing here changes anything.
 *
 * - An AWS read that fails ends the run (the caller acts on nothing); Scalelite or a host that does not answer is only
 *   unknown, which decide() treats as "hold" (no release, no scale-in on unknown data). The CPU read is the exception:
 *   it only adds a signal, so when it fails every host's CPU is unknown and the run goes on.
 * - A host is asked under its name gN-k.bbb.<domain> (internal ALB); a host in Terminating:Wait, which Auto Scaling has
 *   taken out of its target groups, under its private IPv4 on 8443 (probe.ts explains that exception).
 */

/** The scaler's own tags on a slot's group; nothing else is ever written by it (the IAM policy says the same). */
export const TAG_PREFIX = 'bbb:scaler:';
export { SLOT_TAG };
const SLOT_TAG_KEYS = ['startedAt', 'drainSince', 'idleSince', 'offlineSince', 'heartbeatAt', 'brokenAt', 'notified', 'recordings'] as const satisfies readonly (keyof SlotTags)[];
const MARK_KEYS = ['shortSince', 'surplusSince'] as const satisfies readonly (keyof Marks)[];

/** A meeting id as kept in the notified tag: 8 hex characters of its SHA-256, so that NOTIFIED_MAX (28) fit in one
 *  256-character value. */
export const meetingHash = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 8);

/** Where each slot's steps go: what act() needs besides the decision. */
export interface SlotContext {
  readonly slot: string;
  readonly groupName: string;
  readonly instanceId?: string;
  readonly lifecycle?: Lifecycle;
  /** Warm-pool instances in Warmed:Terminating:Wait (SlotObservation.warmWaiting). */
  readonly warmWaiting: readonly string[];
  /** The URL Scalelite knows the host by (and the probe asks it under). */
  readonly serverUrl: string;
  /** The Scalelite server id; act() fills it in after AddServer. */
  serverId?: string;
}

export interface World {
  readonly observation: Observation;
  readonly slots: Record<string, SlotContext>;
  /** The group that carries the cluster-wide marks (the first slot); undefined without any slot group. */
  readonly marksGroup?: string;
  /**
   * Instances in Terminating:Wait of groups left out because two or more groups carry the same bbb:slot. decide()
   * never sees them; act() sends each a heartbeat every run, so that its hook does not end with ABANDON.
   */
  readonly skippedWaiting: readonly { readonly groupName: string; readonly instanceId: string }[];
  /** What the prefix list bbb-<stage>-own-hosts should hold (prefix-list.ts ownHostsTarget). */
  readonly ownHosts: readonly OwnHostEntry[];
}

/** The fields of an EC2 instance observe() reads. */
export interface Ec2Instance {
  readonly InstanceId?: string;
  readonly PrivateIpAddress?: string;
  readonly State?: { readonly Name?: string };
  readonly LaunchTime?: Date;
  readonly RootDeviceName?: string;
  readonly BlockDeviceMappings?: readonly { readonly DeviceName?: string; readonly Ebs?: { readonly AttachTime?: Date } }[];
}

export interface ObserveDeps {
  readonly autoscaling: {
    send(command: DescribeAutoScalingGroupsCommand): Promise<{ AutoScalingGroups?: AutoScalingGroup[]; NextToken?: string }>;
    send(command: DescribeWarmPoolCommand): Promise<{ Instances?: Pick<Instance, 'InstanceId' | 'LifecycleState'>[]; NextToken?: string }>;
  };
  readonly elb: { send(command: DescribeTargetHealthCommand): Promise<{ TargetHealthDescriptions?: { Target?: { Id?: string }; TargetHealth?: { State?: string } }[] }> };
  readonly ec2: { send(command: DescribeInstancesCommand): Promise<{ Reservations?: { Instances?: (Ec2Instance & OwnHostInstance)[] }[]; NextToken?: string }> };
  readonly cloudwatch: { send(command: GetMetricDataCommand): Promise<{ MetricDataResults?: { Id?: string; Values?: number[] }[] }> };
  readonly probe: (request: ProbeRequest) => Promise<ProbeResponse>;
  /**
   * Only with recording.offHost (landing S1-06d): which of these record keys the hand-off holds (the hand-off files
   * function, mode handed). A failure leaves every key of the run pending.
   */
  readonly handedOff?: (keys: readonly string[]) => Promise<readonly string[]>;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export interface ObserveSettings {
  readonly project: string;
  readonly stage: string;
  readonly domain: string;
  readonly scaleliteSecret: string;
  readonly bbbSecret: string;
  /** Hosts asked at once. Each host gets its two calls (getMeetings, getRecordings) together, so 2 × parallel probe
   *  invocations are in flight at most (handlers/scaler.ts PROBE_PARALLEL). */
  readonly parallel: number;
}

export const scaleliteBase = (domain: string) => `https://scalelite.${domain}`;
export const hostApi = (slot: string, domain: string) => `https://${slot}.bbb.${domain}/bigbluebutton/api`;
export const privateHostApi = (ip: string) => `https://${ip}:8443/bigbluebutton/api`;

/**
 * Auto Scaling's lifecycle states in the five decide() knows; Standby and Detaching still run the host. A warm-pool
 * state (Warmed:*) is none of them: such an instance is not the slot's and no capacity (undefined).
 */
export function lifecycle(state: string | undefined): Lifecycle | undefined {
  if (state?.startsWith('Warmed:')) return undefined;
  if (state === 'Terminating:Wait' || state === 'Pending:Wait') return state;
  if (state === 'InService' || state === 'Standby' || state === 'EnteringStandby' || state === 'Detaching') return 'InService';
  if (state?.startsWith('Pending')) return 'Pending';
  return 'Terminating';
}

/** Warm-pool states with an instance ready to start: ours is Stopped (cdk/lib/bbb-slot-generation.ts WARM_POOL), the
 *  other two are the pool states Auto Scaling also offers. Warmed:Pending* is still booting into the pool. */
export const WARM_READY: readonly string[] = ['Warmed:Stopped', 'Warmed:Running', 'Warmed:Hibernated'];
/** A warm-pool instance in the termination hook (the pool shrinks, is deleted, or replaces an instance). */
export const WARM_WAITING = 'Warmed:Terminating:Wait';

/** The CPU signal: AWS/EC2 CPUUtilization per instance, 1-minute averages (detailed monitoring). */
export const CPU_PERIOD_S = 60;
/** Values older than this are not read: the newest average within it counts, none means unknown. */
export const CPU_WINDOW_MS = 5 * 60_000;

/**
 * The slot's instance. Auto Scaling may launch a replacement next to an instance in Terminating:Wait while desired
 * stays 1; the waiting one comes first, because its hook and its people are what the scaler must not lose.
 */
export function slotInstance(instances: readonly Pick<Instance, 'InstanceId' | 'LifecycleState'>[]): { id: string; lifecycle: Lifecycle } | undefined {
  const rank: Record<Lifecycle, number> = { 'Terminating:Wait': 0, InService: 1, 'Pending:Wait': 2, Pending: 2, Terminating: 3 };
  return instances
    .flatMap((i) => {
      const l = lifecycle(i.LifecycleState);
      return i.InstanceId && l ? [{ id: i.InstanceId, lifecycle: l }] : [];
    })
    .sort((a, b) => rank[a.lifecycle] - rank[b.lifecycle] || (a.id < b.id ? -1 : 1))[0];
}

const tagMap = (g: AutoScalingGroup) => new Map((g.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? '']));
const time = (value: string | undefined) => {
  if (value === undefined || !/^\d{1,15}$/.test(value)) return undefined;
  return Number(value);
};

/** The scaler's marks on a group; a value that is not a time is ignored (as if the mark were missing). */
export function readSlotTags(tags: Map<string, string>): SlotTags & { notifiedHashes?: string[] } {
  const out: Record<string, unknown> = {};
  for (const key of SLOT_TAG_KEYS) {
    const value = tags.get(TAG_PREFIX + key);
    if (key === 'notified') {
      const hashes = value?.split(',').filter((h) => /^[0-9a-f]{8}$/.test(h)) ?? [];
      if (hashes.length > 0) out.notifiedHashes = hashes;
    } else if (key === 'recordings') {
      // Record entries as they are (scaler-types.ts RECORD_ENTRY): the meetings they belong to may have ended.
      const keys = value?.split(',').filter((h) => RECORD_ENTRY.test(h)) ?? [];
      if (keys.length > 0) out.recordings = keys;
    } else if (time(value) !== undefined) out[key] = time(value);
  }
  return out as SlotTags & { notifiedHashes?: string[] };
}

export function readMarks(tags: Map<string, string>): Marks {
  const out: Record<string, number> = {};
  for (const key of MARK_KEYS) {
    const t = time(tags.get(TAG_PREFIX + key));
    if (t !== undefined) out[key] = t;
  }
  return out;
}

/** Runs `work` over `items`, at most `parallel` at a time, in order of the results. */
export async function pool<T, R>(items: readonly T[], parallel: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, items.length)) }, lane));
  return results;
}

async function groups(deps: ObserveDeps, s: ObserveSettings): Promise<AutoScalingGroup[]> {
  const out: AutoScalingGroup[] = [];
  let token: string | undefined;
  do {
    const page = await deps.autoscaling.send(new DescribeAutoScalingGroupsCommand({
      Filters: [
        { Name: 'tag-key', Values: [SLOT_TAG] },
        { Name: 'tag:project', Values: [s.project] },
        { Name: 'tag:stage', Values: [s.stage] },
      ],
      NextToken: token,
    }));
    out.push(...(page.AutoScalingGroups ?? []));
    token = page.NextToken;
  } while (token);
  return out;
}

async function healthy(deps: ObserveDeps, group: AutoScalingGroup, instanceId: string): Promise<{ every: boolean; any: boolean }> {
  const arns = group.TargetGroupARNs ?? [];
  let healthyIn = 0;
  for (const arn of arns) {
    // All targets of the group (a slot group holds at most two: a waiting instance and its replacement).
    const answer = await deps.elb.send(new DescribeTargetHealthCommand({ TargetGroupArn: arn }));
    const mine = (answer.TargetHealthDescriptions ?? []).find((d) => d.Target?.Id === instanceId);
    if (mine?.TargetHealth?.State === 'healthy') healthyIn++;
  }
  return { every: arns.length > 0 && healthyIn === arns.length, any: healthyIn > 0 };
}

/** The instances of a group's warm pool; a group without a warm pool is not asked. */
async function warmPool(deps: ObserveDeps, group: AutoScalingGroup): Promise<Pick<Instance, 'InstanceId' | 'LifecycleState'>[]> {
  if (!group.WarmPoolConfiguration) return [];
  const out: Pick<Instance, 'InstanceId' | 'LifecycleState'>[] = [];
  let token: string | undefined;
  do {
    const page = await deps.autoscaling.send(new DescribeWarmPoolCommand({ AutoScalingGroupName: group.AutoScalingGroupName, NextToken: token }));
    out.push(...(page.Instances ?? []));
    token = page.NextToken;
  } while (token);
  return out;
}

/**
 * The newest 1-minute CPU average of each instance within CPU_WINDOW_MS, one GetMetricData call for all (5 values per
 * instance, far below the 100,800 one answer holds). An instance without a value is left out: unknown, never 0.
 */
export async function cpuPercent(deps: Pick<ObserveDeps, 'cloudwatch' | 'now' | 'log'>, ids: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const now = deps.now();
  try {
    const answer = await deps.cloudwatch.send(new GetMetricDataCommand({
      StartTime: new Date(now - CPU_WINDOW_MS),
      EndTime: new Date(now),
      ScanBy: 'TimestampDescending',
      MetricDataQueries: ids.map((id, n) => ({
        Id: `cpu${n}`,
        ReturnData: true,
        MetricStat: { Metric: { Namespace: 'AWS/EC2', MetricName: 'CPUUtilization', Dimensions: [{ Name: 'InstanceId', Value: id }] }, Period: CPU_PERIOD_S, Stat: 'Average' },
      })),
    }));
    for (const r of answer.MetricDataResults ?? []) {
      const id = ids[Number(/^cpu(\d+)$/.exec(r.Id ?? '')?.[1] ?? -1)];
      const value = r.Values?.[0];
      if (id !== undefined && typeof value === 'number' && Number.isFinite(value)) out.set(id, value);
    }
  } catch (e) {
    deps.log(`cpu: unknown (${(e as Error).message})`);
  }
  return out;
}

/** EC2 states of an instance that cannot hold anybody any more (the only proof a waiting host is gone). */
const EC2_STOPPED: readonly string[] = ['stopping', 'stopped', 'shutting-down', 'terminated'];

/** EC2's error for an instance id it does not list: seconds after a launch (eventual consistency), it is not yet. */
const NOT_FOUND = 'InvalidInstanceID.NotFound';

/**
 * Private address and EC2 state of each instance, and when it first started (SlotObservation.launchedAt). One id EC2
 * does not list yet fails the whole call; then each id is asked alone, and one still not listed is unknown in this run:
 * no address, no state, no first start, so rule 10 neither counts it aged nor reports its age.
 */
async function describeInstances(deps: ObserveDeps, ids: string[]): Promise<Map<string, { ip?: string; stopped: boolean; launchedAt?: number }>> {
  const out = new Map<string, { ip?: string; stopped: boolean; launchedAt?: number }>();
  if (ids.length === 0) return out;
  const describe = async (of: string[]) => (await deps.ec2.send(new DescribeInstancesCommand({ InstanceIds: of }))).Reservations ?? [];
  let reservations: { Instances?: Ec2Instance[] }[];
  try {
    reservations = await describe(ids);
  } catch (e) {
    if ((e as Error).name !== NOT_FOUND) throw e;
    reservations = (await Promise.all(ids.map(async (id) => {
      try {
        return await describe([id]);
      } catch (x) {
        if ((x as Error).name !== NOT_FOUND) throw x;
        deps.log(`${id}: not yet listed by EC2, address and first start unknown in this run`);
        return [];
      }
    }))).flat();
  }
  for (const r of reservations) {
    for (const i of r.Instances ?? []) {
      if (!i.InstanceId) continue;
      const root = i.BlockDeviceMappings?.find((b) => b.DeviceName === i.RootDeviceName)?.Ebs?.AttachTime ?? i.LaunchTime;
      const launchedAt = root === undefined ? undefined : new Date(root).getTime();
      out.set(i.InstanceId, { ip: i.PrivateIpAddress, stopped: EC2_STOPPED.includes(i.State?.Name ?? ''), ...(Number.isFinite(launchedAt) ? { launchedAt } : {}) });
    }
  }
  return out;
}

/**
 * The stage's own hosts: every instance tagged with this project and stage and with bbb:slot or bbb:role that EC2
 * reports pending or running, page by page. A slot host leaving the warm pool is running before the scaler completes
 * its warm-up hook, so its new address enters the list in the same run.
 */
async function ownHosts(deps: ObserveDeps, s: ObserveSettings): Promise<OwnHostEntry[]> {
  const out: OwnHostInstance[] = [];
  let token: string | undefined;
  do {
    const page = await deps.ec2.send(new DescribeInstancesCommand({
      Filters: [
        { Name: 'tag:project', Values: [s.project] },
        { Name: 'tag:stage', Values: [s.stage] },
        { Name: 'tag-key', Values: [SLOT_TAG, ROLE_TAG] },
        { Name: 'instance-state-name', Values: [...OWN_HOST_STATES] },
      ],
      NextToken: token,
    }));
    for (const r of page.Reservations ?? []) out.push(...(r.Instances ?? []));
    token = page.NextToken;
  } while (token);
  return ownHostsTarget(out, deps.log);
}

export async function scaleliteServers(deps: Pick<ObserveDeps, 'probe' | 'log'>, s: ObserveSettings): Promise<ScaleliteServer[] | undefined> {
  try {
    const answer = await deps.probe(getServersRequest(scaleliteBase(s.domain), s.scaleliteSecret));
    return parseServers(answer.status, answer.body);
  } catch (e) {
    deps.log(`scalelite: unknown (${(e as Error).message})`);
    return undefined;
  }
}

export async function askHost(deps: Pick<ObserveDeps, 'probe' | 'log'>, slot: string, base: string, secret: string) {
  const calls = hostCalls(base, secret);
  try {
    const [meetings, recordings] = await Promise.all([calls.meetings, calls.recordings].map(async (url) => {
      const answer = await deps.probe({ url, method: 'GET' });
      if (answer.status !== 200) throw new Error(`HTTP ${answer.status}`);
      return answer.body;
    }));
    return hostObservation(meetings, recordings);
  } catch (e) {
    deps.log(`${slot}: host unknown (${(e as Error).message})`);
    return undefined;
  }
}

export async function observe(deps: ObserveDeps, s: ObserveSettings): Promise<World> {
  const all = (await groups(deps, s)).flatMap((g) => {
    const slot = tagMap(g).get(SLOT_TAG) ?? '';
    try {
      return [{ slot, ...slotNumbers(slot), group: g }];
    } catch {
      deps.log(`group ${g.AutoScalingGroupName}: tag ${SLOT_TAG}=${JSON.stringify(slot)} is not a slot name, skipped`);
      return [];
    }
  }).sort((a, b) => a.generation - b.generation || a.index - b.index);
  // A slot name on two groups (an orphan of a failed teardown beside a redeploy) is a fault of those groups only.
  // Both are left out, the other slots are scaled as usual, and the instances waiting in either hook get heartbeats.
  const twice = new Set(all.filter((f, n) => all.findIndex((x) => x.slot === f.slot) !== n).map((f) => f.slot));
  for (const slot of twice) {
    deps.log(`${SLOT_TAG}=${slot} is on ${all.filter((f) => f.slot === slot).map((f) => f.group.AutoScalingGroupName).join(', ')}: all of them skipped; remove the one that is not the stack's`);
  }
  const skippedWaiting = all.filter((f) => twice.has(f.slot)).flatMap((f) => (f.group.Instances ?? [])
    .flatMap((i) => (i.InstanceId && i.LifecycleState === 'Terminating:Wait' ? [{ groupName: f.group.AutoScalingGroupName ?? '', instanceId: i.InstanceId }] : [])));
  const found = all.filter((f) => !twice.has(f.slot));

  const instances = new Map(found.map((f) => [f.slot, slotInstance(f.group.Instances ?? [])]));
  const inService = found.flatMap((f) => (instances.get(f.slot)?.lifecycle === 'InService' ? [instances.get(f.slot)!.id] : []));
  // Every slot instance that still runs: the address and EC2 state of a waiting one, the first start of each.
  const running = found.flatMap((f) => (instances.get(f.slot) && instances.get(f.slot)!.lifecycle !== 'Terminating' ? [instances.get(f.slot)!.id] : []));
  const [ec2, servers, health, pools, cpu, own] = await Promise.all([
    describeInstances(deps, running),
    scaleliteServers(deps, s),
    Promise.all(found.map(async (f) => {
      const i = instances.get(f.slot);
      return i && i.lifecycle !== 'Terminating' ? healthy(deps, f.group, i.id) : { every: false, any: false };
    })),
    Promise.all(found.map((f) => warmPool(deps, f.group))),
    cpuPercent(deps, inService),
    ownHosts(deps, s),
  ]);

  const hosts = await pool(found, s.parallel, async (f) => {
    const i = instances.get(f.slot);
    if (!i || i.lifecycle === 'Terminating') return undefined;
    if (i.lifecycle === 'Terminating:Wait') {
      const ip = ec2.get(i.id)?.ip;
      if (!ip) {
        deps.log(`${f.slot}: ${i.id} has no private address, host unknown`);
        return undefined;
      }
      return askHost(deps, f.slot, privateHostApi(ip), s.bbbSecret);
    }
    return askHost(deps, f.slot, hostApi(f.slot, s.domain), s.bbbSecret);
  });

  // recording.offHost: one question to the hand-off for the record keys of every slot, in its tag or on its host.
  const keysOf = (n: number) => [...new Set([...(readSlotTags(tagMap(found[n].group)).recordings ?? []).map((e) => parseRecordEntry(e)!.key), ...(hosts[n]?.meetings.flatMap((m) => (m.recordKey ? [m.recordKey] : [])) ?? [])])];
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
  found.forEach((f, n) => {
    const tags = tagMap(f.group);
    const { notifiedHashes, ...marks } = readSlotTags(tags);
    const bbb = hosts[n];
    const notified = notifiedHashes && bbb ? bbb.meetings.map((m) => m.id).filter((id) => notifiedHashes.includes(meetingHash(id))) : [];
    const serverUrl = hostApi(f.slot, s.domain);
    const matches = (servers ?? []).filter((x) => sameServerUrl(x.url, serverUrl)).sort((a, b) => (a.id < b.id ? -1 : 1));
    if (matches.length > 1) deps.log(`${f.slot}: Scalelite lists ${matches.length} servers with its URL; the scaler uses ${matches[0].id}`);
    const server = matches[0];
    const instance = instances.get(f.slot);
    const warmWaiting = pools[n].flatMap((i) => (i.InstanceId && i.LifecycleState === WARM_WAITING ? [i.InstanceId] : []));
    const cpuOfHost = instance ? cpu.get(instance.id) : undefined;
    const launchedAt = instance ? ec2.get(instance.id)?.launchedAt : undefined;
    const desired = f.group.DesiredCapacity ?? 0;
    if (desired !== 0 && desired !== 1) throw new Error(`${f.slot}: desired capacity ${desired}, a slot holds at most one host`);
    slots.push({
      slot: f.slot,
      az: f.group.AvailabilityZones?.[0] ?? '',
      desired,
      ...(instance ? { instance } : {}),
      warm: pools[n].some((i) => WARM_READY.includes(i.LifecycleState ?? '')),
      ...(f.group.WarmPoolConfiguration ? { warmSlot: true } : {}),
      ...(warmWaiting.length > 0 ? { warmWaiting } : {}),
      targetHealthy: health[n].every,
      anyTargetHealthy: health[n].any,
      ...(instance?.lifecycle === 'Terminating:Wait' && ec2.get(instance.id)?.stopped ? { ec2Stopped: true as const } : {}),
      ...(launchedAt !== undefined ? { launchedAt } : {}),
      ...(server ? { server: { state: server.state, online: server.online, load: server.load } } : {}),
      ...(bbb ? { bbb } : {}),
      ...(cpuOfHost !== undefined ? { cpuPercent: cpuOfHost } : {}),
      ...(handed && keysOf(n).length > 0 ? { handedOff: keysOf(n).filter((k) => handed!.has(k)) } : {}),
      tags: { ...marks, ...(notified.length > 0 ? { notified } : {}) },
    });
    contexts[f.slot] = { slot: f.slot, groupName: f.group.AutoScalingGroupName ?? '', instanceId: instance?.id, lifecycle: instance?.lifecycle, warmWaiting, serverUrl, serverId: server?.id };
  });

  const marksGroup = found[0]?.group;
  return {
    observation: { scaleliteReachable: servers !== undefined, slots, marks: marksGroup ? readMarks(tagMap(marksGroup)) : {} },
    slots: contexts,
    marksGroup: marksGroup?.AutoScalingGroupName,
    skippedWaiting,
    ownHosts: own,
  };
}
