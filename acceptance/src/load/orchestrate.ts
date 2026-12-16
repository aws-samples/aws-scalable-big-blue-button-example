// The operator's side of a distributed run on the Loadtest stack (cdk/lib/loadtest-stack.ts): plans the ramp, starts
// the generator tasks of each step on Fargate, puts their public addresses into the stack's prefix list (the only way
// they reach the stage), watches the stage once a minute, and at the end, on an abort or on Ctrl-C stops the tasks,
// ends this run's meetings and empties the prefix list. Then it reads the tasks' log lines and writes the verdict.
//
//   node src/load/orchestrate.ts --target <name> --out <dir> [--steps 10,25,50,100,200] [--profile lecture|groups|spike] [--dry-run]
//
// The target is acceptance/config/<name>.json (schema acceptance/config/schema.json): addresses, secret ARNs, security
// groups; the generator stack is BbbLoadtest-<name>. AWS credentials come from the environment (the default chain).
// The API secret and the Greenlight administrator are read from Secrets Manager into memory and never written. Output files: plan.json, readings.json,
// joins.json, samples.json, summary.json, progress.log in --out. Exit 0: every step passed; 1: a check failed or the run
// was aborted; 2: usage or preflight.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { AutoScalingClient, DescribeAutoScalingInstancesCommand } from '@aws-sdk/client-auto-scaling';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { DescribeInstancesCommand, DescribeManagedPrefixListsCommand, DescribeNetworkInterfacesCommand, DescribeSecurityGroupRulesCommand, EC2Client, GetManagedPrefixListEntriesCommand, ModifyManagedPrefixListCommand } from '@aws-sdk/client-ec2';
import { DescribeTasksCommand, ECSClient, ListTasksCommand, RunTaskCommand, StopTaskCommand, type Task } from '@aws-sdk/client-ecs';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetAWSDefaultServiceQuotaCommand, GetServiceQuotaCommand, ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { chromium } from 'playwright';
import { ScaleliteApi } from '../core/bbb-api.ts';
import { Redactor } from '../core/redact.ts';
import { resolveAdmin, resolveSecret } from '../core/secrets.ts';
import { loadTarget } from '../core/target.ts';
import { cut } from '../core/client.ts';
import { ensureRoom, signIn, signOut } from '../core/greenlight.ts';
import { judgeNeg1, judgeTurn2, neg1Entries, type ProbeResult, tcpEgressPorts } from '../checks/profiles.ts';
import { foreignArns } from '../core/target.ts';
import { computePlan, duplicateGroups, signalHandler, evaluateSteps, type JoinRecord, LOAD_PROFILES, type LoadProfile, type LoadProfileName, POSTGRES_CONTAINER, POSTGRES_WINDOW_MS, PROBE_ROOMS, postgresCpuPct, PROFILE_LIMITS, profileOptions, probeTask, type PlannedTask, saturation, scaleOutRise, judgeScaleIn, type Plan, quotaUse, type SampleRecord, ruleQuota, RULE_QUOTA, scaleOut, scalingLimits, servingInstances, type StageReading, type TaskLoad } from './plan.ts';

const { values: a } = parseArgs({
  options: {
    target: { type: 'string' },
    out: { type: 'string' },
    // steps, meeting-size, ramp-s and hold-min default to the ramp below or to the load profile's own values
    steps: { type: 'string' },
    'meeting-size': { type: 'string' },
    'bots-per-task': { type: 'string', default: '6' },
    'ramp-s': { type: 'string' },
    'hold-min': { type: 'string' },
    'lead-min': { type: 'string', default: '5' },
    'sample-s': { type: 'string', default: '60' },
    'abort-host-cpu': { type: 'string', default: '90' },
    'seats-per-host': { type: 'string' },
    'reserve-seats': { type: 'string' },
    // SCALE-2: minutes the sentinel bots stay after the ramp while hosts are released; 0: no scale-in phase
    'scale-in-min': { type: 'string', default: '60' },
    'dry-run': { type: 'boolean', default: false },
    preflight: { type: 'boolean', default: false },
    // turn2: one task of 2 bots with the TCP-only group (TURN-2); neg1: one probe task with the outsider group (NEG-1);
    // lecture, groups, spike: the load profiles of plan.ts, each stopping at its first failing step
    profile: { type: 'string' },
  },
});
const profile = a.profile as 'turn2' | 'neg1' | LoadProfileName | undefined;
if (profile && !['turn2', 'neg1', ...Object.keys(LOAD_PROFILES)].includes(profile)) {
  console.error(`--profile is turn2, neg1 or one of ${Object.keys(LOAD_PROFILES).join(', ')}`);
  process.exit(2);
}
const loadProfile: LoadProfile | undefined = profile && profile in LOAD_PROFILES ? LOAD_PROFILES[profile as LoadProfileName] : undefined;
// TURN-2 is one small meeting: 2 bots, one task, a short hold.
if (profile === 'turn2') Object.assign(a, { steps: '2', 'meeting-size': '2', 'bots-per-task': '2', 'hold-min': '3', 'lead-min': '2' });
a.steps ??= (loadProfile?.steps ?? [10, 25, 50, 100, 200]).join(',');
a['meeting-size'] ??= String(loadProfile?.meetingSize ?? 10);
a['ramp-s'] ??= String(loadProfile?.rampS ?? 2);
a['hold-min'] ??= String(loadProfile?.holdMin ?? 10);
if (!a.target || !/^[a-z][a-z0-9-]{0,19}$/.test(a.target) || !a.out) {
  console.error('usage: node src/load/orchestrate.ts --target <name> --out <dir> [--steps 10,25,50,100,200] [--dry-run]');
  process.exit(2);
}
// The target (version 2, or version 1 converted). The load run needs aws, network.admit and load.maxTasks.
const { target } = loadTarget(a.target);
if (!target.aws || !target.network?.admit?.length || !target.load) {
  console.error(`acceptance/config/${a.target}.json: the load run needs aws, network.admit and load.maxTasks`);
  process.exit(2);
}
const aws = target.aws;
// A load profile judges host CPU and PostgreSQL CPU: without the hosts and their clusters every step would fail.
if (loadProfile && (!target.hosts?.ec2Filter || !target.hosts?.ecsClusters?.length)) {
  console.error(`acceptance/config/${a.target}.json: --profile ${profile} needs hosts.ec2Filter and hosts.ecsClusters (host CPU, PostgreSQL CPU)`);
  process.exit(2);
}
const admitted = target.network.admit;
const maxTasks = target.load.maxTasks;
const out = a.out;
mkdirSync(out, { recursive: true });
const t0 = Date.now();
const redactor = new Redactor();
const log = (...m: unknown[]) => {
  const line = redactor.text(`${new Date().toISOString()} +${Math.round((Date.now() - t0) / 1000)}s ${m.map(cut).join(' ')}`);
  console.log(line);
  appendFileSync(join(out, 'progress.log'), line + '\n');
};
const save = (name: string, v: unknown) => writeFileSync(join(out, name), JSON.stringify(v, null, 2));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const sampleS = Number(a['sample-s']);
const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));
const limits = { ...scalingLimits(target.scaling, { seatsPerHost: num(a['seats-per-host']), reserveSeats: num(a['reserve-seats']) }), ...(loadProfile ? PROFILE_LIMITS : {}) };
const runId = `lt-${Date.now().toString(36)}`;

const plan: Plan = computePlan({
  steps: a.steps.split(',').map(Number),
  meetingSize: Number(a['meeting-size']),
  botsPerTask: Number(a['bots-per-task']),
  rampS: Number(a['ramp-s']),
  holdS: Number(a['hold-min']) * 60,
  leadS: Number(a['lead-min']) * 60,
  firstLaunchAt: Date.now() + 180_000, // the rooms are made first
  ...(loadProfile ? profileOptions(loadProfile, sampleS) : {}),
});
const perStep = plan.steps.map((_, k) => plan.tasks.filter((t) => t.step === k).length);
// SCALE-2's sentinels: the bots of the first task in its first room. Their task stays scaleInMs after the ramp; the
// phase needs the stage's floor (scaling.minHosts) and the host count (hosts.ec2Filter).
const minHosts = target.scaling?.minHosts;
const scaleInMs = !profile && minHosts !== undefined && target.hosts?.ec2Filter ? Number(a['scale-in-min']) * 60_000 : 0;
const sentinelTask = plan.tasks[0];
const sentinelRoom = sentinelTask?.bots[0]?.room;
const sentinels = scaleInMs ? sentinelTask.bots.filter((b) => b.room === sentinelRoom) : [];
log(`run ${runId}: ${loadProfile ? `profile ${profile}, ` : ''}${plan.tasks.length} tasks (${perStep.join(', ')} per step), ${plan.rooms.length} rooms, about ${Math.round((plan.endAt + scaleInMs - Date.now()) / 60_000)} minutes${scaleInMs ? `, the last ${scaleInMs / 60_000} of them the scale-in phase with ${sentinels.length} sentinels in ${sentinelRoom}` : ''}`);
if (a['dry-run']) {
  save('plan.json', plan);
  process.exit(0);
}

const region = aws.region;
const cfn = new CloudFormationClient({ region });
const ecs = new ECSClient({ region });
const ec2 = new EC2Client({ region });
const asg = new AutoScalingClient({ region });
const cw = new CloudWatchClient({ region });
const cwl = new CloudWatchLogsClient({ region });
const sm = new SecretsManagerClient({ region });
const sq = new ServiceQuotasClient({ region });

const stackName = `BbbLoadtest-${a.target}`;
const stack = await cfn.send(new DescribeStacksCommand({ StackName: stackName })).then((r) => r.Stacks?.[0], () => undefined);
const o = Object.fromEntries((stack?.Outputs ?? []).map((x) => [x.OutputKey, x.OutputValue ?? ''])) as Record<string, string>;
o.Origin = target.greenlight.url;
// Credentials of another account would start tasks and write a prefix list there: the stack must be in aws.account.
if (stack && foreignArns([stack.StackId], aws.account)) {
  console.error(`STOP: stack ${stackName} is not in aws.account of acceptance/config/${a.target}.json (check the credentials)`);
  process.exit(2);
}

// Rule quota of every admitted group, before the deploy (--preflight) and before every run.
{
  let over = false;
  const twice = duplicateGroups(admitted);
  if (twice.length) {
    log(`STOP: ${twice.join(', ')} is admitted more than once in acceptance/config/${a.target}.json; one entry per group`);
    process.exit(2);
  }
  // The account's quota, read only: the applied value, else the AWS default (ruleQuota in plan.ts).
  // An error is logged by its name only (NoSuchResourceException: the account has no applied value; AccessDenied...).
  const failed: string[] = [];
  const read = (c: GetServiceQuotaCommand) => sq.send(c).then((r) => r.Quota?.Value, (e: Error) => void failed.push(`${c.constructor.name}: ${e?.name ?? 'error'}`));
  const applied = await read(new GetServiceQuotaCommand(RULE_QUOTA));
  const awsDefault = applied === undefined ? await read(new GetAWSDefaultServiceQuotaCommand(RULE_QUOTA) as GetServiceQuotaCommand) : undefined;
  const quota = ruleQuota(applied, awsDefault);
  if (failed.length) log(`rule quota ${RULE_QUOTA.QuotaCode} in ${region}: ${failed.join(', ')}`);
  if (quota === undefined) {
    log(`STOP: the rule quota ${RULE_QUOTA.QuotaCode} of Service Quotas could not be read (servicequotas:GetServiceQuota and GetAWSDefaultServiceQuota in ${region})`);
    process.exit(2);
  }
  log(`rule quota per security group: ${quota} (${applied === undefined ? 'AWS default' : 'applied to the account'})`);
  for (const { securityGroupId } of admitted) {
    const rules = ((await ec2.send(new DescribeSecurityGroupRulesCommand({ Filters: [{ Name: 'group-id', Values: [securityGroupId] }] }))).SecurityGroupRules ?? [])
      .filter((r) => !r.IsEgress)
      .map((r) => ({ prefixListId: r.ReferencedGroupInfo ? undefined : r.PrefixListId }));
    const lists = [...new Set(rules.map((r) => r.prefixListId).filter((x): x is string => !!x))];
    const maxEntries: Record<string, number> = {};
    if (lists.length) for (const pl of (await ec2.send(new DescribeManagedPrefixListsCommand({ PrefixListIds: lists }))).PrefixLists ?? []) maxEntries[pl.PrefixListId as string] = pl.MaxEntries ?? 1;
    const use = quotaUse(rules, maxEntries, { id: o.PrefixList || undefined, maxEntries: maxTasks });
    log(`rule quota of ${securityGroupId}: ${use} of ${quota} with the generator's list`);
    if (use > quota) over = true;
  }
  if (over) {
    log(`STOP: an admitted group would pass ${quota} rules; lower maxTasks in acceptance/config/${a.target}.json`);
    process.exit(2);
  }
  if (a.preflight) process.exit(0);
}
for (const k of ['Cluster', 'TaskDefinition', 'ContainerName', 'Subnets', 'SecurityGroup', 'PrefixList', 'LogGroup', 'MaxTasks', ...(profile === 'turn2' ? ['TcpOnlySecurityGroup'] : profile === 'neg1' ? ['OutsiderSecurityGroup'] : [])]) {
  if (!o[k]) {
    log(`STOP: output ${k} of stack ${stackName} is missing (deploy it first: cdk/README.md, Load test)`);
    process.exit(2);
  }
}
if (profile === 'neg1') {
  // The probe task's address never enters the prefix list. Its control call goes to a public AWS endpoint over the
  // same egress (HTTPS); without that answer the silence of the target proves nothing.
  const tcp = neg1Entries(target.greenlight.url, target.bbbApi.url, target.network?.mustBeClosed ?? []);
  // The ports the outsider group lets out, from its egress rules: an entry on any other port is not tried (unknown).
  const rules = (await ec2.send(new DescribeSecurityGroupRulesCommand({ Filters: [{ Name: 'group-id', Values: [o.OutsiderSecurityGroup] }] }))).SecurityGroupRules ?? [];
  const probeInput = {
    run: runId,
    control: 'https://checkip.amazonaws.com/', // answers 200 to anyone; its body (an address) is never read
    // shortcut: the BigBlueButton hosts are probed only when the target lists them in network.mustBeClosed; their
    // names are known only from a meeting, which an outsider cannot join.
    tcp,
    reachablePorts: tcpEgressPorts(rules, tcp.map((x) => x.port)),
  };
  let arn: string | undefined;
  let found: Record<string, unknown> | undefined;
  try {
    const r = await ecs.send(new RunTaskCommand({
      cluster: o.Cluster,
      taskDefinition: o.TaskDefinition,
      launchType: 'FARGATE',
      startedBy: runId,
      networkConfiguration: { awsvpcConfiguration: { subnets: o.Subnets.split(','), securityGroups: [o.OutsiderSecurityGroup], assignPublicIp: 'ENABLED' } },
      overrides: { containerOverrides: [{ name: o.ContainerName, environment: [{ name: 'LT_PROBE', value: JSON.stringify(probeInput) }] }] },
    }));
    if (r.failures?.length) throw new Error(`RunTask: ${r.failures.map((x) => x.reason).join(', ')}`);
    arn = r.tasks?.[0]?.taskArn;
    log(`NEG-1: probe task started, ${probeInput.tcp.length} probes, ${probeInput.reachablePorts.length} ports let out`);
    for (let i = 0; i < 40 && !found; i++) {
      await sleep(15_000);
      const ev = await cwl.send(new FilterLogEventsCommand({ logGroupName: o.LogGroup, startTime: t0, filterPattern: `"LTPROBE" "${runId}"` }));
      const line = ev.events?.[0]?.message;
      if (line) found = JSON.parse(line.slice(line.indexOf('{')));
    }
  } finally {
    if (arn) await ecs.send(new StopTaskCommand({ cluster: o.Cluster, task: arn, reason: `NEG-1 ${runId}: done` })).catch(() => undefined);
  }
  const check = found ? judgeNeg1(found.control as { status?: number; detail: string }, found.probes as ProbeResult[]) : judgeNeg1({ detail: 'the probe task wrote no LTPROBE line within 10 minutes' }, []);
  save('summary.json', { runId, target: a.target, profile, pass: check.status === 'pass', check: redactor.json(check) });
  log(`RESULT ${check.status.toUpperCase()} NEG-1${check.reason ? `: ${check.reason}` : ''}`);
  process.exit(check.status === 'pass' ? 0 : 1);
}
// Every task runs until the end of the run, so all of them hold an entry of the prefix list at the end.
// SCALE-1's probe task (plan.ts, PROBE_ROOMS) starts once the scale-out is seen; it needs one more entry.
const probeOn = !profile && !!target.hosts?.ec2Filter;
/** Greenlight's ids of the probe rooms, made with the other rooms before the run. */
let probeIds: Record<string, string> = {};
if (plan.tasks.length + (probeOn ? 1 : 0) > Number(o.MaxTasks)) {
  log(`STOP: ${plan.tasks.length + (probeOn ? 1 : 0)} tasks need more than the ${o.MaxTasks} entries of the prefix list (load.maxTasks of the target)`);
  process.exit(2);
}
if (!target.bbbApi.secret) {
  log(`STOP: the load run reads getMeetings: bbbApi.secret is missing in acceptance/config/${a.target}.json`);
  process.exit(2);
}
const readSecret = async (arn: string) => (await sm.send(new GetSecretValueCommand({ SecretId: arn }))).SecretString ?? '';
const scalelite = new ScaleliteApi(target.bbbApi.url, await resolveSecret(target.bbbApi.secret, redactor, readSecret));
const admin = await resolveAdmin(target.greenlight.admin, redactor, readSecret);

// Preflight: nothing of an earlier run is left.
const running = async (): Promise<string[]> => (await ecs.send(new ListTasksCommand({ cluster: o.Cluster, desiredStatus: 'RUNNING' }))).taskArns ?? [];
const entries = async () => (await ec2.send(new GetManagedPrefixListEntriesCommand({ PrefixListId: o.PrefixList }))).Entries ?? [];
if ((await running()).length || (await entries()).length) {
  log('STOP: the generator cluster has running tasks or the prefix list has entries; another run is active or was not cleaned up');
  process.exit(2);
}

// The rooms, made by the administrator before the run, from this machine (its address is in allowedIngressCidrs).
{
  const browser = await chromium.launch({ channel: 'chromium' });
  const page = await (await browser.newContext()).newPage();
  const status = await signIn(page, o.Origin, admin.email, admin.password);
  if (status !== 200) {
    log(`STOP: Greenlight sign-in from this machine: HTTP ${status}`);
    process.exit(2);
  }
  const ids: Record<string, string> = {};
  for (const room of [...plan.rooms, ...(probeOn ? PROBE_ROOMS : [])]) ids[room] = (await ensureRoom(page, room)).friendlyId;
  await signOut(page, o.Origin);
  await browser.close();
  for (const t of plan.tasks) for (const b of t.bots) b.friendlyId = ids[b.room];
  probeIds = ids;
  log(`rooms ready: ${plan.rooms.length}${probeOn ? ` and ${PROBE_ROOMS.length} probe rooms of SCALE-1` : ''}`);
}
save('plan.json', plan);

// This run's meetings: a room of the plan or a probe room, created after the run began (less a minute for the hosts'
// clocks). A meeting of another user in a room of the same name that began earlier is neither counted nor ended.
const ownMeeting = (m: { meetingName: string; createTime: number }) => (plan.rooms.includes(m.meetingName) || PROBE_ROOMS.includes(m.meetingName)) && m.createTime >= t0 - 60_000;

// Cleanup: runs once, on every way out.
const launched: string[] = [];
let cleaning: Promise<void> | undefined;
async function modifyPrefixList(add: string[], remove: string[]) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const pl = (await ec2.send(new DescribeManagedPrefixListsCommand({ PrefixListIds: [o.PrefixList] }))).PrefixLists?.[0];
    try {
      await ec2.send(new ModifyManagedPrefixListCommand({
        PrefixListId: o.PrefixList,
        CurrentVersion: pl?.Version,
        AddEntries: add.length ? add.map((Cidr) => ({ Cidr, Description: runId })) : undefined,
        RemoveEntries: remove.length ? remove.map((Cidr) => ({ Cidr })) : undefined,
      }));
      return;
    } catch (e) {
      if (attempt === 5) throw e;
      await sleep(3000 * attempt); // the list is still modifying, or another writer (the guard) changed its version
    }
  }
}
// One cleanup per run: a second caller (a signal during the end-of-run cleanup) waits for the same one.
function cleanup(why: string): Promise<void> {
  cleaning ??= doCleanup(why);
  return cleaning;
}
async function doCleanup(why: string) {
  log(`cleanup (${why})`);
  for (const arn of await running().catch(() => launched)) {
    await ecs.send(new StopTaskCommand({ cluster: o.Cluster, task: arn, reason: `loadtest ${runId}: ${why}` })).catch((e) => log('stop task failed', e.message));
  }
  for (const m of await scalelite.meetings().catch(() => [])) {
    if (ownMeeting(m)) log(`end ${m.meetingName}: ${await scalelite.end(m.meetingID).catch(() => false)}`);
  }
  const left = (await entries()).map((e) => e.Cidr as string);
  if (left.length) await modifyPrefixList([], left).catch((e) => log('prefix list cleanup failed', e.message));
  await sleep(5000);
  log(`after cleanup: prefix list entries ${(await entries()).length}`);
}
let aborted = '';
const onSignal = signalHandler(cleanup, (code) => process.exit(code), (m) => log(m));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => onSignal(sig));

// Launch one step's tasks, wait until they run, and admit their addresses.
/** The public address of each launched task, so that a task that leaves early also leaves the prefix list. */
const addressOf = new Map<string, string>();
let sentinelArn: string | undefined;
async function launch(k: number) {
  await launchTasks(plan.tasks.filter((t) => t.step === k), plan.steps[k].start - 30_000, `step ${k + 1}`);
}

/** Starts the tasks, waits until they run (by `deadline`), and admits their addresses. */
async function launchTasks(tasks: PlannedTask[], deadline: number, label: string) {
  const arns: string[] = [];
  for (const t of tasks) {
    const sentinel = scaleInMs > 0 && t === sentinelTask;
    const env = { run: runId, task: t.no, origin: o.Origin, endAt: plan.endAt + (sentinel ? scaleInMs : 0), sampleS, bots: t.bots };
    const r = await ecs.send(new RunTaskCommand({
      cluster: o.Cluster,
      taskDefinition: o.TaskDefinition,
      launchType: 'FARGATE',
      startedBy: runId,
      networkConfiguration: { awsvpcConfiguration: { subnets: o.Subnets.split(','), securityGroups: [profile === 'turn2' ? o.TcpOnlySecurityGroup : o.SecurityGroup], assignPublicIp: 'ENABLED' } },
      overrides: { containerOverrides: [{ name: o.ContainerName, environment: [{ name: 'LT_TASK', value: JSON.stringify(env) }] }] },
    }));
    if (r.failures?.length) throw new Error(`RunTask: ${r.failures.map((f) => f.reason).join(', ')}`);
    arns.push(...(r.tasks ?? []).map((x) => x.taskArn as string));
    if (sentinel) sentinelArn = r.tasks?.[0]?.taskArn;
  }
  launched.push(...arns);
  let described: Task[] = [];
  while (Date.now() < deadline) {
    described = [];
    for (let i = 0; i < arns.length; i += 100) described.push(...((await ecs.send(new DescribeTasksCommand({ cluster: o.Cluster, tasks: arns.slice(i, i + 100) }))).tasks ?? []));
    if (described.some((x) => x.lastStatus === 'STOPPED')) throw new Error(`a task of ${label} stopped at start: ${described.find((x) => x.lastStatus === 'STOPPED')?.stoppedReason}`);
    if (described.length === arns.length && described.every((x) => x.lastStatus === 'RUNNING')) break;
    await sleep(10_000);
  }
  if (!described.every((x) => x.lastStatus === 'RUNNING')) throw new Error(`the tasks of ${label} did not run 30 s before its first join`);
  const enis = described.map((x) => x.attachments?.[0]?.details?.find((d) => d.name === 'networkInterfaceId')?.value as string);
  const ipOf = new Map(((await ec2.send(new DescribeNetworkInterfacesCommand({ NetworkInterfaceIds: enis }))).NetworkInterfaces ?? []).map((n) => [n.NetworkInterfaceId, n.Association?.PublicIp]));
  const ips = enis.map((e) => ipOf.get(e));
  if (ips.some((ip) => !ip)) throw new Error(`a task of ${label} has no public address`);
  described.forEach((x, i) => addressOf.set(x.taskArn as string, ips[i] as string));
  await modifyPrefixList(ips.map((ip) => `${ip}/32`), []);
  log(`${label}: ${arns.length} tasks running, addresses admitted`);
}

// SCALE-1's probe: once the scale-out is seen, one task opens the probe rooms (their meetings go to the new host).
let probeState: 'waiting' | 'launched' | 'late' | 'failed' = 'waiting';
async function maybeProbe() {
  if (!probeOn || probeState !== 'waiting' || !scaleOutRise(readings, limits, { scalerSeats: !!target.scaling?.stage }).grown) return;
  const joinAt = Date.now() + 180_000; // a task needs about 1 to 2 minutes to run
  if (joinAt + 120_000 > plan.endAt) {
    probeState = 'late';
    log('SCALE-1 probe: the scale-out came too late in the run for the probe rooms');
    return;
  }
  const task = probeTask(plan.tasks.length, joinAt);
  for (const b of task.bots) b.friendlyId = probeIds[b.room];
  try {
    await launchTasks([task], joinAt - 30_000, 'SCALE-1 probe');
    probeState = 'launched';
  } catch (e) {
    probeState = 'failed';
    log(`SCALE-1 probe failed to start: ${(e as Error).message}`);
  }
}

// Once a minute: the stage as Scalelite and CloudWatch see it.
const readings: StageReading[] = [];
async function read(): Promise<StageReading> {
  const participants: Record<string, number> = {};
  for (const m of await scalelite.meetings().catch(() => [])) if (ownMeeting(m)) participants[m.meetingName] = m.participantCount;
  // Without hosts.ec2Filter in the target neither the hosts' count nor their CPU is measured (hosts -1).
  const hostFilter = target.hosts?.ec2Filter;
  if (!hostFilter) return { t: Date.now(), hosts: -1, participants };
  const filters = [...hostFilter.map((f) => ({ Name: f.name, Values: f.values })), { Name: 'instance-state-name', Values: ['running'] }];
  const res = await ec2.send(new DescribeInstancesCommand({ Filters: filters }));
  const all = (res.Reservations ?? []).flatMap((r) => r.Instances ?? []).map((i) => ({ id: i.InstanceId as string, slot: i.Tags?.find((t) => t.Key === 'bbb:slot')?.Value }));
  // A warm-pool instance that warms up is running but not a host of the stage: its Auto Scaling lifecycle state says so.
  const lifecycle: Record<string, string | undefined> = {};
  for (let i = 0; i < all.length; i += 50) {
    const r = await asg.send(new DescribeAutoScalingInstancesCommand({ InstanceIds: all.slice(i, i + 50).map((x) => x.id) }));
    for (const x of r.AutoScalingInstances ?? []) lifecycle[x.InstanceId as string] = x.LifecycleState;
  }
  const instances = servingInstances(all, lifecycle);
  const ids = instances.map((i) => i.id);
  const slots = instances.map((i) => i.slot).filter((s): s is string => !!s);
  let hostCpuMax: number | undefined;
  if (ids.length) {
    const end = new Date();
    const m = await cw.send(new GetMetricDataCommand({
      StartTime: new Date(end.getTime() - 180_000),
      EndTime: end,
      MetricDataQueries: ids.map((id, i) => ({ Id: `c${i}`, MetricStat: { Metric: { Namespace: 'AWS/EC2', MetricName: 'CPUUtilization', Dimensions: [{ Name: 'InstanceId', Value: id }] }, Period: 60, Stat: 'Maximum' } })),
    }));
    const values = (m.MetricDataResults ?? []).map((r) => r.Values?.[0]).filter((v): v is number => typeof v === 'number');
    if (values.length) hostCpuMax = Math.round(Math.max(...values));
  }
  // A load profile: the PostgreSQL container's CPU of the last 5 minutes, from Container Insights' performance events.
  // An event carries the start of its minute and arrives about 80 s after it (test1, 2026-11-25): a window of 2
  // minutes held no event at most readings (S1-01c). evaluateSteps counts only the minutes that start in the hold.
  let postgresCpu: StageReading['postgresCpu'];
  if (loadProfile) {
    const events: { timestamp?: number; message?: string }[] = [];
    for (const cluster of target.hosts?.ecsClusters ?? []) {
      const r = await cwl.send(new FilterLogEventsCommand({ logGroupName: `/aws/ecs/containerinsights/${cluster}/performance`, startTime: Date.now() - POSTGRES_WINDOW_MS, filterPattern: `{ $.Type = "Container" && $.ContainerName = "${POSTGRES_CONTAINER}" }` })).catch(() => undefined);
      // shortcut: the first page only (one event per container and minute, a few hosts); page on when hosts grow past it.
      events.push(...(r?.events ?? []));
    }
    postgresCpu = postgresCpuPct(events);
  }
  // SCALE-1's trigger as the scaler sees it: its own FreeSeats, published under the Stage dimension scaling.stage.
  let scalerFreeSeats: number | undefined;
  let scalerAt: number | undefined;
  if (target.scaling?.stage) {
    const end = new Date();
    const m = await cw.send(new GetMetricDataCommand({
      StartTime: new Date(end.getTime() - 180_000),
      EndTime: end,
      MetricDataQueries: [{ Id: 'free', MetricStat: { Metric: { Namespace: 'BBB/Cluster', MetricName: 'FreeSeats', Dimensions: [{ Name: 'Stage', Value: target.scaling.stage }] }, Period: 60, Stat: 'Minimum' } }],
    })).catch(() => undefined);
    // Newest first: of the last two points the lowest value, with its own timestamp.
    const res = m?.MetricDataResults?.[0];
    const points = (res?.Values ?? []).slice(0, 2).map((v, k) => ({ v, at: res?.Timestamps?.[k]?.getTime() }));
    if (points.length) {
      const low = points.reduce((x, y) => (y.v < x.v ? y : x));
      scalerFreeSeats = low.v;
      scalerAt = low.at;
    }
  }
  return { t: Date.now(), hosts: ids.length, hostCpuMax, ...(postgresCpu?.length ? { postgresCpu } : {}), participants, ...(slots.length ? { slots } : {}), ...(scalerFreeSeats !== undefined ? { scalerFreeSeats, ...(scalerAt !== undefined ? { scalerAt } : {}) } : {}) };
}

// Log lines of this run's tasks.
async function lines(prefix: string): Promise<Record<string, unknown>[]> {
  const found: Record<string, unknown>[] = [];
  let nextToken: string | undefined;
  do {
    const r = await cwl.send(new FilterLogEventsCommand({ logGroupName: o.LogGroup, startTime: t0, filterPattern: `"${prefix}" "${runId}"`, nextToken }));
    for (const e of r.events ?? []) {
      const at = e.message?.indexOf('{') ?? -1;
      if (at >= 0) found.push(JSON.parse(e.message!.slice(at)));
    }
    nextToken = r.nextToken;
  } while (nextToken);
  return found;
}
/** The LTSAMPLE lines as one row per bot and sample, and the tasks' own CPU. */
const sampled = (sampleLines: Record<string, unknown>[]) => ({
  samples: sampleLines.flatMap((s) => (s.bots as SampleRecord[]).map((b) => ({ ...b, t: s.t as number, task: s.task as number }))) as SampleRecord[],
  loads: sampleLines.map((s) => ({ t: s.t as number, task: s.task as number, cpuPct: s.cpuPct as number })) as TaskLoad[],
});
// SCALE-2: the other bots have left at the end of the ramp; their tasks stop and their addresses leave the prefix list.
// The sentinels stay; once a minute the stage is read until the hosts are down to minHosts twice in a row, or the
// phase's time is up.
const scaleInReadings: StageReading[] = [];
let scaleInFrom = 0;
let scaleInStopped: string | undefined;
async function scaleInPhase() {
  scaleInFrom = Date.now();
  log(`SCALE-2: the other bots leave; ${sentinels.length} sentinels stay in ${sentinelRoom}`);
  try {
    if (!sentinelArn) throw new Error('the sentinel task was not started');
    const keep = sentinelArn;
    for (const arn of launched.filter((x) => x !== keep)) await ecs.send(new StopTaskCommand({ cluster: o.Cluster, task: arn, reason: `loadtest ${runId}: scale-in phase` })).catch((e) => log('stop task failed', e.message));
    for (const m of await scalelite.meetings().catch(() => [])) if (ownMeeting(m) && m.meetingName !== sentinelRoom) await scalelite.end(m.meetingID).catch(() => false);
    const gone = [...addressOf].filter(([arn]) => arn !== keep).map(([, ip]) => `${ip}/32`);
    const listed = new Set((await entries()).map((e) => e.Cidr));
    if (gone.some((c) => listed.has(c))) await modifyPrefixList([], gone.filter((c) => listed.has(c)));
    let low = 0;
    while (Date.now() < plan.endAt + scaleInMs - 60_000) {
      const r = await read();
      readings.push(r);
      scaleInReadings.push(r);
      save('readings.json', readings);
      log(`SCALE-2: hosts ${r.hosts}, sentinels counted ${r.participants[sentinelRoom] ?? 0} of ${sentinels.length}`);
      const task = (await ecs.send(new DescribeTasksCommand({ cluster: o.Cluster, tasks: [keep] }))).tasks?.[0];
      if (task?.lastStatus === 'STOPPED') {
        scaleInStopped = `the sentinel task stopped: ${task.stoppedReason ?? 'no reason given'}`;
        break;
      }
      low = r.hosts >= 0 && r.hosts <= (minHosts as number) ? low + 1 : 0;
      if (low >= 2) break;
      await sleep(sampleS * 1000);
    }
  } catch (e) {
    scaleInStopped = (e as Error).message;
  }
}

/** Steps that count in the verdict: a load profile that stopped or aborted counts only the steps it ran. */
let stepsRun = plan.steps.length;
let next = 0;
try {
  let hotMinutes = 0;
  while (Date.now() < plan.endAt + 120_000 && !aborted) {
    if (next < plan.steps.length && Date.now() >= plan.steps[next].launchAt) {
      // A load profile judges each step before the next one launches, and stops at the first that failed.
      if (loadProfile && next > 0) {
        const { samples, loads } = sampled(await lines('LTSAMPLE'));
        const joins = (await lines('LTJOIN')) as unknown as JoinRecord[];
        const sat = saturation(plan, evaluateSteps(plan, joins, samples, loads, readings, sampleS, limits).slice(0, next), joins);
        if (sat.firstFailingStep !== undefined) {
          stepsRun = sat.stepsRun;
          log(`STOP at the first failing step ${sat.firstFailingStep}: ${sat.firstViolation.join('; ')}`);
          break;
        }
        log(`step ${next}: PASS`);
      }
      log(`step ${next + 1}: launching ${perStep[next]} tasks for ${plan.steps[next].bots} bots`);
      await launch(next);
      next++;
      continue;
    }
    const r = await read();
    readings.push(r);
    await maybeProbe();
    const joins = (await lines('LTJOIN')) as unknown as JoinRecord[];
    const failed = joins.filter((j) => j.error).length;
    log(`hosts ${r.hosts}, host CPU max ${r.hostCpuMax ?? '?'} %, participants ${Object.values(r.participants).reduce((x, y) => x + y, 0)}, joins ${joins.length - failed} ok / ${failed} failed`);
    hotMinutes = (r.hostCpuMax ?? 0) >= Number(a['abort-host-cpu']) ? hotMinutes + 1 : 0;
    if (hotMinutes >= 3) aborted = `host CPU at or above ${a['abort-host-cpu']} % for 3 minutes`;
    if (joins.length >= 10 && failed / joins.length > 0.1) aborted = `${failed} of ${joins.length} joins failed`;
    const stopped = launched.length ? ((await ecs.send(new DescribeTasksCommand({ cluster: o.Cluster, tasks: launched.slice(-100) }))).tasks ?? []).filter((x) => x.lastStatus === 'STOPPED' && Date.now() < plan.endAt).length : 0;
    if (stopped > 0.2 * launched.length) aborted = `${stopped} of ${launched.length} tasks stopped early`;
    save('readings.json', readings);
    // Wake for the next step's launch on time, not up to one reading interval late.
    await sleep(Math.min(sampleS * 1000, next < plan.steps.length ? plan.steps[next].launchAt - Date.now() : sampleS * 1000));
  }
  if (aborted) log(`ABORT: ${aborted}`);
  else if (scaleInMs) await scaleInPhase();
} catch (e) {
  aborted = (e as Error).message;
  log(`ABORT: ${aborted}`);
} finally {
  await cleanup(aborted || 'end of run');
}
if (loadProfile && aborted) stepsRun = Math.min(stepsRun, next);

// Results.
const joins = (await lines('LTJOIN')) as unknown as JoinRecord[];
const sampleLines = await lines('LTSAMPLE');
const { samples, loads } = sampled(sampleLines);
const ready = await lines('LTREADY');
save('joins.json', joins);
save('samples.json', samples);
save('readings.json', readings);
const steps = evaluateSteps(plan, joins, samples, loads, readings, sampleS, limits).slice(0, stepsRun);
// A load profile leaves SCALE-1 out (its probe is off, and a saturation run is not a scale-out test).
const scale = loadProfile ? undefined : scaleOut(readings, limits, joins, { scalerSeats: !!target.scaling?.stage });
const scaleIn = scaleInMs && !aborted
  ? judgeScaleIn({
    readings: scaleInReadings,
    // One sample interval after the others left: the first window still holds their streams.
    samples: samples.filter((x) => x.room === sentinelRoom && sentinels.some((b) => b.name === x.name) && x.t > scaleInFrom + sampleS * 1000),
    sentinels: sentinels.map((b) => ({ name: b.name, role: b.role, joined: joins.some((j) => j.name === b.name && !j.error && j.joinedAt !== undefined) })),
    room: sentinelRoom as string,
    minHosts: minHosts as number,
    viewerVideoPageSize: limits.viewerVideoPageSize,
    stopped: scaleInStopped,
  })
  : undefined;
const pass = !aborted && steps.every((s) => s.pass) && (scale?.pass ?? true) && (scaleIn?.pass ?? true);
if (profile === 'turn2') {
  // The last sample of each bot carries its selected pairs.
  const last = new Map<string, string[]>();
  for (const x of sampleLines.flatMap((l) => l.bots as { name: string; pairs?: string[] }[])) last.set(x.name, x.pairs ?? []);
  const media = steps[0] ? { pass: steps[0].pass, detail: steps[0].checks.filter((c) => !c.pass).map((c) => c.check).join(', ') || 'every check of the step passed' } : { pass: false, detail: aborted || 'no step ran' };
  const check = judgeTurn2(ready.length > 0 && ready.every((r) => r.ok === true), media, [...last].map(([name, pairs]) => ({ name, pairs })));
  save('summary.json', { runId, target: a.target, profile, aborted: aborted || undefined, pass: check.status === 'pass', check: redactor.json(check), steps });
  log(`RESULT ${check.status.toUpperCase()} TURN-2${check.reason ? `: ${check.reason}` : ''}`);
  process.exit(check.status === 'pass' ? 0 : 1);
}
save('summary.json', redactor.json({ runId, target: a.target, ...(loadProfile ? { profile, title: loadProfile.title, saturation: saturation(plan, steps, joins) } : {}), aborted: aborted || undefined, pass, tasks: plan.tasks.length, tasksNotReady: ready.filter((r) => r.ok === false).length, steps, scaleOutProbe: probeOn ? probeState : 'off', scaleOut: scale ?? (loadProfile ? 'not judged in a load profile' : 'the hosts were not measured (no hosts.ec2Filter)'), scaleIn: scaleIn ?? (loadProfile ? 'not judged in a load profile' : scaleInMs ? 'no host to release at the start of the phase' : 'no scale-in phase (needs scaling.minHosts and hosts.ec2Filter; --scale-in-min 0 turns it off)') }));
log(`RESULT ${pass ? 'PASS' : 'FAIL'}${aborted ? ` (aborted: ${aborted})` : ''}`);
for (const s of steps) {
  log(`step ${s.step} (${s.bots} bots): ${s.pass ? 'PASS' : 'FAIL'}`);
  for (const c of s.checks) log(`  ${c.pass ? 'ok  ' : 'FAIL'} ${c.check} = ${c.value} (limit ${c.limit})`);
}
for (const c of [scale, scaleIn]) if (c) log(`  ${c.pass ? 'ok  ' : 'FAIL'} ${c.check} = ${c.value} (limit ${c.limit})`);
if (loadProfile) {
  const sat = saturation(plan, steps, joins);
  log(`${profile}: ${sat.passedBots} bots passed${sat.seatsPerHost !== undefined ? ` on ${sat.hosts} hosts (${sat.seatsPerHost} per host)` : ''}; ${sat.firstFailingStep !== undefined ? `stopped at step ${sat.firstFailingStep}: ${sat.firstViolation.join('; ')}` : 'no step failed'}`);
}
process.exit(pass ? 0 : 1);
