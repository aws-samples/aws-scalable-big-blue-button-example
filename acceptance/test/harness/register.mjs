// Harness of test/orchestrate.test.ts (taken from the verifier of S1-01b): runs src/load/orchestrate.ts unchanged
// against a simulated stage on a fake clock. Every AWS client, Playwright, Greenlight, Scalelite and the secrets are
// replaced by the fakes of this directory (hooks.mjs); no network, no AWS call.
// SCEN (env, JSON): { cpu: [[bots, pct], ...] host CPU once more than `bots` are joined, pg: pct of one vCPU or null,
//   lagS: seconds until an LTSAMPLE line is visible, failTaskFrom: task no from which a task stops at start,
//   stopReason: that task's stoppedReason, secondHostOver: a second host runs, without a meeting, once more than this
//   many bots are joined, quota / quotaDefault: the rule quota Service Quotas answers (null: an error), pgLagS:
//   seconds after its minute's start until a Container Insights event is visible, pgJoin: pct of one vCPU in a minute
//   with a join }
import { register } from 'node:module';

register('./hooks.mjs', import.meta.url);

const scen = JSON.parse(process.env.SCEN ?? '{}');
const RealDate = Date;
const realImmediate = setImmediate;
// A fixed start, 20 s after a minute (V-S1-01c-pgcpu, finding 4): the runs do not depend on the wall clock's phase
// against the minute boundaries of the Container Insights events.
let now = Date.UTC(2026, 10, 25, 12, 0, 20);
const start = now;
class FakeDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(now); }
  static now() { return now; }
}
globalThis.Date = FakeDate;
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  now += Math.max(0, Number(ms) || 0);
  if (now - start > 24 * 3600_000) { console.log('HARNESS: virtual time passed 24 h, the loop never stopped'); process.exit(9); }
  realImmediate(() => fn(...args));
  return { unref() {}, ref() {} };
};

const tasks = new Map(); // arn -> { env, no, stoppedAt?, failed }
let prefix = [];
let version = 1;
const runTasks = [];
const stats = { runTask: 0, launchedSteps: new Set() };

const bots = () => [...tasks.values()].flatMap((t) => t.env.bots.map((b) => ({ ...b, task: t })));
const joinedAt = (b) => b.joinAt + 3000;
const alive = (t, at) => !t.failed && (t.stoppedAt === undefined || at <= t.stoppedAt);
const joinedNow = (at) => bots().filter((b) => alive(b.task, at) && joinedAt(b) <= at);

function cpuNow() {
  const n = joinedNow(now).length;
  let v = 20;
  for (const [over, pct] of scen.cpu ?? []) if (n > over) v = pct;
  return v;
}

function logEvents(kind) {
  const lag = (scen.lagS ?? 0) * 1000;
  const out = [];
  for (const t of tasks.values()) {
    if (t.failed) continue;
    const e = t.env;
    if (kind === 'LTJOIN') {
      for (const b of e.bots) {
        const at = joinedAt(b);
        if (at <= now && alive(t, at)) out.push(`LTJOIN ${JSON.stringify({ run: e.run, task: e.task, t: at, name: b.name, room: b.room, role: b.role, joinAt: b.joinAt, lateMs: 0, joinMs: 3000, joinedAt: at, host: 'bbb1.example', audioMs: 2000 })}`);
      }
    }
    if (kind === 'LTSAMPLE') {
      const first = Math.min(...e.bots.map((b) => b.joinAt));
      for (let at = first + e.sampleS * 1000; at <= Math.min(e.endAt, now - lag); at += e.sampleS * 1000) {
        if (!alive(t, at)) break;
        const all = bots().filter((b) => alive(b.task, at) && joinedAt(b) <= at);
        const rows = e.bots.filter((b) => joinedAt(b) <= at).map((b) => {
          const others = all.filter((o) => o.room === b.room && o.name !== b.name);
          return { name: b.name, room: b.room, inAudioRising: others.length, inAudioWithSound: others.filter((o) => o.mic !== false).length, inVideoRising: others.filter((o) => o.camera !== false).length + others.filter((o) => o.screen).length, outAudio: true, outVideo: b.camera !== false, maxLossPct: 0.1, maxAudioJitterMs: 5, maxRttMs: 40 };
        });
        out.push(`LTSAMPLE ${JSON.stringify({ run: e.run, task: e.task, t: at, cpuPct: 40, rssMiB: 900, bots: rows })}`);
      }
    }
    if (kind === 'LTREADY') out.push(`LTREADY ${JSON.stringify({ run: e.run, task: e.task, t: now, ok: true })}`);
  }
  return out.map((message) => ({ message }));
}

globalThis.__sim = {
  stats,
  meetings() {
    const m = new Map();
    for (const b of joinedNow(now)) m.set(b.room, (m.get(b.room) ?? 0) + 1);
    return [...m].map(([room, n]) => ({ meetingID: `id-${room}`, meetingName: room, participantCount: n, voiceParticipantCount: n, videoCount: 0, recording: false, isBreakout: false, createTime: start }));
  },
  handle(cmd, i, region) {
    switch (cmd) {
      case 'DescribeStacksCommand':
        return { Stacks: [{ StackId: 'arn:aws:cloudformation:eu-central-1:111122223333:stack/BbbLoadtest-h/x', Outputs: Object.entries({ Cluster: 'gen', TaskDefinition: 'td', ContainerName: 'bot', Subnets: 'subnet-1', SecurityGroup: 'sg-gen', PrefixList: 'pl-1', LogGroup: '/lt', MaxTasks: '40' }).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
      case 'DescribeSecurityGroupRulesCommand': return { SecurityGroupRules: [] };
      // quota: the account's applied value (null: Service Quotas has none, NoSuchResourceException); quotaDefault: AWS default
      // Service Quotas answers only for the VPC rule quota of the target's region (fake-target.mjs: eu-central-1);
      // another code is unknown, another region has a larger quota that must not be used.
      case 'GetServiceQuotaCommand':
      case 'GetAWSDefaultServiceQuotaCommand':
        if (i.ServiceCode !== 'vpc' || i.QuotaCode !== 'L-0EA8095F') throw Object.assign(new Error('simulated'), { name: 'NoSuchResourceException' });
        if (region !== 'eu-central-1') return { Quota: { Value: 1000 } };
        if (cmd === 'GetAWSDefaultServiceQuotaCommand') {
          if (scen.quotaDefault === null) throw Object.assign(new Error('simulated'), { name: 'AccessDeniedException' });
          return { Quota: { Value: scen.quotaDefault ?? 60 } };
        }
        if (scen.quota === null) throw Object.assign(new Error('simulated'), { name: 'NoSuchResourceException' });
        return { Quota: { Value: scen.quota ?? 60 } };
      case 'DescribeManagedPrefixListsCommand': return { PrefixLists: [{ PrefixListId: 'pl-1', MaxEntries: 40, Version: version }] };
      case 'GetManagedPrefixListEntriesCommand': return { Entries: prefix.map((Cidr) => ({ Cidr })) };
      case 'ModifyManagedPrefixListCommand':
        prefix = [...prefix.filter((c) => !(i.RemoveEntries ?? []).some((r) => r.Cidr === c)), ...(i.AddEntries ?? []).map((a) => a.Cidr)];
        version++;
        return {};
      case 'ListTasksCommand': return { taskArns: [...tasks].filter(([, t]) => !t.failed && t.stoppedAt === undefined).map(([a]) => a) };
      case 'RunTaskCommand': {
        const env = JSON.parse(i.overrides.containerOverrides[0].environment[0].value);
        const arn = `arn:aws:ecs:eu-central-1:111122223333:task/gen/t${env.task}`;
        const failed = scen.failTaskFrom !== undefined && env.task >= scen.failTaskFrom;
        tasks.set(arn, { env, failed, stoppedAt: failed ? now : undefined });
        stats.runTask++;
        runTasks.push(env.task);
        return { tasks: [{ taskArn: arn }] };
      }
      case 'DescribeTasksCommand':
        return { tasks: i.tasks.map((arn) => {
          const t = tasks.get(arn);
          const n = arn.split('/t').pop();
          return { taskArn: arn, lastStatus: t.failed || t.stoppedAt !== undefined ? 'STOPPED' : 'RUNNING', stoppedReason: t.failed ? (scen.stopReason ?? 'CannotPullContainerError (simulated)') : undefined, attachments: [{ details: [{ name: 'networkInterfaceId', value: `eni-${n}` }] }] };
        }) };
      case 'StopTaskCommand': { const t = tasks.get(i.task); if (t && t.stoppedAt === undefined) t.stoppedAt = now; return {}; }
      case 'DescribeNetworkInterfacesCommand': return { NetworkInterfaces: i.NetworkInterfaceIds.map((id) => ({ NetworkInterfaceId: id, Association: { PublicIp: `198.51.100.${Number(id.split('-')[1]) + 1}` } })) };
      case 'DescribeInstancesCommand': {
        const n = scen.secondHostOver !== undefined && joinedNow(now).length > scen.secondHostOver ? 2 : 1;
        return { Reservations: [{ Instances: Array.from({ length: n }, (_, k) => ({ InstanceId: `i-${k + 1}`, Tags: [{ Key: 'bbb:slot', Value: `g1-${k}` }] })) }] };
      }
      case 'DescribeAutoScalingInstancesCommand': return { AutoScalingInstances: i.InstanceIds.map((InstanceId) => ({ InstanceId, LifecycleState: 'InService' })) };
      case 'GetMetricDataCommand':
        return { MetricDataResults: i.MetricDataQueries.map((q) => ({ Id: q.Id, Values: q.MetricStat.Metric.MetricName === 'CPUUtilization' ? [cpuNow()] : [], Timestamps: [] })) };
      case 'FilterLogEventsCommand': {
        if (i.logGroupName.startsWith('/aws/ecs/containerinsights/')) {
          const pg = scen.pg === undefined ? 30 : scen.pg;
          if (pg === null) return { events: [] };
          // One event per minute since startTime: it carries the start of its minute and is visible pgLagS seconds after
          // it (Container Insights). A minute in which a bot joined has pgJoin instead of pg (a join spike).
          const out = [];
          for (let ts = Math.ceil((i.startTime ?? 0) / 60_000) * 60_000; ts + (scen.pgLagS ?? 0) * 1000 <= now; ts += 60_000) {
            const joining = scen.pgJoin !== undefined && bots().some((b) => !b.task.failed && joinedAt(b) >= ts && joinedAt(b) < ts + 60_000);
            out.push({ timestamp: ts, message: JSON.stringify({ Type: 'Container', ContainerName: 'postgres', CpuUtilized: ((joining ? scen.pgJoin : pg) * 1024) / 100 }) });
          }
          return { events: out };
        }
        const kind = /^"(LT[A-Z]+)"/.exec(i.filterPattern)?.[1];
        return { events: logEvents(kind) };
      }
      default: throw new Error(`harness: no fake for ${cmd}`);
    }
  },
};
process.on('exit', () => console.log(`HARNESS: RunTask ${stats.runTask} (tasks ${runTasks.join(',')}), virtual ${Math.round((now - start) / 60_000)} min`));
