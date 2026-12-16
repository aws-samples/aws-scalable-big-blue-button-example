// PLAT-ECS: every ECS service of hosts.ecsClusters runs its desired count with one finished deployment, every
// container instance is ACTIVE with its agent connected, and every running EC2 host of hosts.ec2Filter is a
// container instance of one of the clusters; a service with desired count 0 fails unless its name has a part of
// hosts.mayScaleToZero, and then at least scaling.minHosts of those services and hosts must run; the services must
// name aws.account in their ARNs. A warm-pool instance that warms up runs but does not register with ECS
// (ECS_WARM_POOLS_CHECK): it is no host here. AWS reads only (ListServices, DescribeServices,
// ListContainerInstances, DescribeContainerInstances, DescribeInstances, DescribeAutoScalingInstances).
import { type CheckResult, result } from '../core/check.ts';
import { foreignArns, type Target } from '../core/target.ts';
import { servingInstances } from '../load/plan.ts';

export interface ServiceFacts {
  name: string;
  desired: number;
  running: number;
  deployments: number;
  rollout?: string;
  arn?: string;
  /** The cluster the service runs in (its name is the services' prefix: bbb-<stage>). */
  cluster?: string;
}

export interface InstanceFacts {
  ec2Id: string;
  status: string;
  agentConnected: boolean;
}

const short = (name: string) => name.replace(/-[A-Za-z0-9]{8,}$/, ''); // CloudFormation's random suffix

/** Pure: a service name without its cluster's prefix ("bbb-<stage>-" or "Bbb-<stage>-", either case), so that a part of
 * hosts.mayScaleToZero never matches the stage name itself (a stage "team-meet-green" holds "meet-g"). */
export function serviceSuffix(name: string, cluster?: string): string {
  return cluster && name.toLowerCase().startsWith(`${cluster.toLowerCase()}-`) ? name.slice(cluster.length + 1) : name;
}

/** Pure: the rules PLAT-ECS takes from the target. */
export const rulesOf = (target: Target): PlatformRules => ({ account: target.aws?.account, mayScaleToZero: target.hosts?.mayScaleToZero, minHosts: target.scaling?.minHosts });

export interface PlatformRules {
  account?: string;
  /** Parts of service names a scaler may keep at 0 (hosts.mayScaleToZero). */
  mayScaleToZero?: string[];
  /** scaling.minHosts, the floor of the stage (bbb.minHosts): at least this many of those services must run, and this many hosts. */
  minHosts?: number;
}

/**
 * `runningHosts` is undefined without hosts.ec2Filter: the host part is then not checked, and says so. `lifecycle`
 * holds the Auto Scaling lifecycle state of the running hosts: a warm-pool instance (Warmed:*) is left out.
 */
export function judgePlatform(services: ServiceFacts[], instances: InstanceFacts[], running: string[] | undefined, { account, mayScaleToZero = [], minHosts }: PlatformRules = {}, lifecycle: Record<string, string | undefined> = {}): CheckResult {
  const runningHosts = running && servingInstances(running.map((id) => ({ id })), lifecycle).map((h) => h.id);
  const problems: string[] = [];
  const foreign = account ? foreignArns(services.map((x) => x.arn), account) : 0;
  if (foreign) problems.push(`${foreign} services do not name aws.account in their ARN`);
  const zeroAllowed = (s: ServiceFacts) => mayScaleToZero.some((part) => serviceSuffix(s.name, s.cluster).includes(part));
  for (const s of services) {
    // A service scaled to 0 runs nothing: it counts as down, unless the target names it as one a scaler starts on demand.
    if (s.desired === 0 && !zeroAllowed(s)) problems.push(`${short(s.name)} has a desired count of 0`);
    else if (s.running !== s.desired) problems.push(`${short(s.name)} runs ${s.running} of ${s.desired}`);
    if (s.deployments !== 1 || (s.rollout && s.rollout !== 'COMPLETED')) problems.push(`${short(s.name)} is still deploying (${s.deployments} deployments, ${s.rollout ?? 'no rollout state'})`);
  }
  for (const i of instances) if (i.status !== 'ACTIVE' || !i.agentConnected) problems.push(`container instance ${i.ec2Id} is ${i.status}${i.agentConnected ? '' : ', agent not connected'}`);
  const registered = new Set(instances.map((i) => i.ec2Id));
  const missing = (runningHosts ?? []).filter((h) => !registered.has(h));
  if (missing.length) problems.push(`hosts not registered in a cluster: ${missing.join(', ')}`);
  if (!services.length) problems.push('no ECS service in the clusters');
  // A stage whose slots are all at 0 serves no meeting: the scaler must keep scaling.minHosts of them running.
  const slotsRunning = services.filter((s) => zeroAllowed(s) && s.running > 0).length;
  if (mayScaleToZero.length && minHosts !== undefined && minHosts > 0) {
    if (slotsRunning < minHosts) problems.push(`${slotsRunning} of the services named by hosts.mayScaleToZero run, want at least scaling.minHosts ${minHosts}`);
    if (runningHosts && runningHosts.length < minHosts) problems.push(`${runningHosts.length} hosts of hosts.ec2Filter run, want at least scaling.minHosts ${minHosts}`);
  }
  return result('PLAT-ECS', 'ECS services and hosts', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, {
    services: services.length,
    'services at desired count': services.filter((s) => s.running === s.desired).length,
    'services at 0, allowed by hosts.mayScaleToZero': services.filter((s) => s.desired === 0 && zeroAllowed(s)).length,
    'services of hosts.mayScaleToZero running': slotsRunning,
    'container instances': instances.length,
    'running hosts': runningHosts?.length ?? 'not checked (no hosts.ec2Filter)',
    ...(running && runningHosts && running.length > runningHosts.length ? { 'warm-pool instances left out': running.length - runningHosts.length } : {}),
  });
}

export async function platformCheck(target: Target): Promise<CheckResult> {
  const clusters = target.hosts?.ecsClusters ?? [];
  if ((target.platform ?? 'ecs') !== 'ecs') return result('PLAT-ECS', 'ECS services and hosts', 'full', 'skip', `platform ${target.platform}`);
  if (!target.aws || !clusters.length) return result('PLAT-ECS', 'ECS services and hosts', 'full', 'skip', 'no aws or no hosts.ecsClusters in the target');
  const { ECSClient, ListServicesCommand, DescribeServicesCommand, ListContainerInstancesCommand, DescribeContainerInstancesCommand } = await import('@aws-sdk/client-ecs');
  const ecs = new ECSClient({ region: target.aws.region });
  const services: ServiceFacts[] = [];
  const instances: InstanceFacts[] = [];
  for (const cluster of clusters) {
    const arns: string[] = [];
    let nextToken: string | undefined;
    do {
      const r = await ecs.send(new ListServicesCommand({ cluster, nextToken }));
      arns.push(...(r.serviceArns ?? []));
      nextToken = r.nextToken;
    } while (nextToken);
    for (let i = 0; i < arns.length; i += 10) {
      const r = await ecs.send(new DescribeServicesCommand({ cluster, services: arns.slice(i, i + 10) }));
      for (const s of r.services ?? []) services.push({ name: s.serviceName ?? '', arn: s.serviceArn, cluster, desired: s.desiredCount ?? 0, running: s.runningCount ?? 0, deployments: s.deployments?.length ?? 0, rollout: s.deployments?.find((d) => d.status === 'PRIMARY')?.rolloutState });
    }
    const cis: string[] = [];
    let ciToken: string | undefined;
    do {
      const page = await ecs.send(new ListContainerInstancesCommand({ cluster, nextToken: ciToken }));
      cis.push(...(page.containerInstanceArns ?? []));
      ciToken = page.nextToken;
    } while (ciToken);
    for (let i = 0; i < cis.length; i += 100) {
      const r = await ecs.send(new DescribeContainerInstancesCommand({ cluster, containerInstances: cis.slice(i, i + 100) }));
      for (const c of r.containerInstances ?? []) instances.push({ ec2Id: c.ec2InstanceId ?? '', status: c.status ?? '', agentConnected: c.agentConnected === true });
    }
  }
  let runningHosts: string[] | undefined;
  if (target.hosts?.ec2Filter) {
    runningHosts = [];
    const { EC2Client, DescribeInstancesCommand } = await import('@aws-sdk/client-ec2');
    const ec2 = new EC2Client({ region: target.aws.region });
    let NextToken: string | undefined;
    do {
      const r = await ec2.send(new DescribeInstancesCommand({ Filters: [...target.hosts.ec2Filter.map((f) => ({ Name: f.name, Values: f.values })), { Name: 'instance-state-name', Values: ['running'] }], NextToken }));
      for (const res of r.Reservations ?? []) for (const i of res.Instances ?? []) if (i.InstanceId) runningHosts.push(i.InstanceId);
      NextToken = r.NextToken;
    } while (NextToken);
  }
  const lifecycle: Record<string, string | undefined> = {};
  if (runningHosts?.length) {
    const { AutoScalingClient, DescribeAutoScalingInstancesCommand } = await import('@aws-sdk/client-auto-scaling');
    const asg = new AutoScalingClient({ region: target.aws.region });
    for (let i = 0; i < runningHosts.length; i += 50) {
      const r = await asg.send(new DescribeAutoScalingInstancesCommand({ InstanceIds: runningHosts.slice(i, i + 50) }));
      for (const x of r.AutoScalingInstances ?? []) lifecycle[x.InstanceId as string] = x.LifecycleState;
    }
  }
  return judgePlatform(services, instances, runningHosts, rulesOf(target), lifecycle);
}
