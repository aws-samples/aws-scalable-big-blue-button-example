import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, Config, loadConfig } from '../lib/config';

/**
 * The alarms of the front end, the data stores and TURN in the Scaler stack (cdk/lib/operations.ts),
 * each to the stage's topic, and the dashboard bbb-<stage>. The Terraform form's assertions are in
 * terraform/tests/scaler.tftest.hcl; tools/parity-check.mjs compares both forms fact by fact.
 * owner-order: 2026-11-16
 */

type Resource = { Type: string; Properties: any };
const config = loadConfig('example', CONFIG_DIR);
const scalerOf = (c: Config): Record<string, Resource> =>
  Template.fromStack(buildApp(new App({ context: require('../cdk.json').context }), c).Scaler).toJSON().Resources;
const resources = scalerOf(config);
/** A value as text: an import as {import:<export>}, a Ref as {<id>}, a join flattened. */
const text = (v: any): string => typeof v === 'string' ? v
  : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0])
  : v['Fn::ImportValue'] ? `{import:${v['Fn::ImportValue']}}` : v.Ref ? `{${v.Ref}}` : JSON.stringify(v);
const ofType = (type: string, r = resources) => Object.entries(r).filter(([, x]) => x.Type === type);
const opsAlarms = (r = resources): Record<string, any> => Object.fromEntries(ofType('AWS::CloudWatch::Alarm', r).map(([, a]) => a.Properties)
  .filter((p) => !p.AlarmName.startsWith('bbb-example-scaler-')).map((p) => [p.AlarmName.replace(/^bbb-example-/, ''), p]));
const topicRef = () => ({ Ref: ofType('AWS::SNS::Topic')[0][0] });
const dims = (p: any) => Object.fromEntries((p.Dimensions ?? []).map((d: any) => [d.Name, text(d.Value)]));
const fe = (what: string) => new RegExp(`^\\{import:Bbb-example-Frontend:ExportsOutputFnGetAtt${what}\\}$`);
const SERVICES = ['greenlight', 'scalelite-api', 'scalelite-nginx', 'scalelite-poller', 'scalelite-recording-importer'];
const squash = (s: string) => s.replace(/-/g, '');

/** One line per alarm: metric, statistic, period, operator, threshold, periods/datapoints, missing data. */
const EXPECTED: Record<string, string> = {
  'frontend-5xx': 'math - - GreaterThanThreshold 5 3/2 notBreaching',
  'frontend-greenlight-targets': 'AWS/ApplicationELB/HealthyHostCount Minimum 60 LessThanThreshold 1 3/3 breaching',
  'frontend-scalelite-targets': 'AWS/ApplicationELB/HealthyHostCount Minimum 60 LessThanThreshold 1 3/3 breaching',
  'frontend-scalelite-internal-targets': 'AWS/ApplicationELB/HealthyHostCount Minimum 60 LessThanThreshold 1 3/3 breaching',
  ...Object.fromEntries(SERVICES.map((s) => [`frontend-${s}-tasks`, 'ECS/ContainerInsights/RunningTaskCount Maximum 60 LessThanThreshold 1 5/5 breaching'])),
  'data-aurora-capacity': `AWS/RDS/ServerlessDatabaseCapacity Minimum 300 GreaterThanOrEqualToThreshold ${config.aurora.maxCapacity} 3/3 notBreaching`,
  'data-aurora-cpu': 'AWS/RDS/CPUUtilization Average 300 GreaterThanThreshold 90 3/3 notBreaching',
  ...Object.fromEntries(['001', '002'].flatMap((n) => [
    [`data-valkey-cpu-${n}`, 'AWS/ElastiCache/EngineCPUUtilization Average 300 GreaterThanThreshold 80 3/3 notBreaching'],
    [`data-valkey-memory-${n}`, 'AWS/ElastiCache/DatabaseMemoryUsagePercentage Maximum 300 GreaterThanThreshold 80 3/3 notBreaching'],
  ])),
  // 5 of 10: the first start's minutes count only from the group's 6th minute on (landing S1-06l).
  'media-turn-targets': 'math - - GreaterThanThreshold 0 10/5 breaching',
  'media-turn-cpu': 'AWS/EC2/CPUUtilization Maximum 300 GreaterThanThreshold 80 3/3 notBreaching',
};

describe('operations: alarms', () => {
  test('seventeen alarms for the example stage, each to the topic only, with its metric, statistic, period, threshold, periods and missing data', () => {
    const alarms = opsAlarms();
    const line = (p: any) => `${p.Namespace ? `${p.Namespace}/${p.MetricName}` : 'math'} ${p.Statistic ?? '-'} ${p.Period ?? '-'} ${p.ComparisonOperator} ${p.Threshold} ${p.EvaluationPeriods}/${p.DatapointsToAlarm} ${p.TreatMissingData}`;
    expect(Object.fromEntries(Object.entries(alarms).map(([k, p]) => [k, line(p)]))).toEqual(EXPECTED);
    for (const [k, p] of Object.entries(alarms)) {
      expect([k, p.AlarmActions, p.InsufficientDataActions, p.OKActions]).toEqual([k, [topicRef()], undefined, undefined]);
      expect(p.AlarmDescription.length).toBeGreaterThan(40);
    }
  });

  test('dimensions: the exported full names of the ALBs and target groups, the services in bbb-example, the Aurora writer, the Valkey nodes, both TURN target groups and the TURN group', () => {
    const a = opsAlarms();
    expect(dims(a['frontend-greenlight-targets'])).toEqual({ LoadBalancer: expect.stringMatching(fe('Alb[0-9A-F]{8}LoadBalancerFullName\\w+')), TargetGroup: expect.stringMatching(fe('Targetgreenlight[0-9A-F]{8}TargetGroupFullName\\w+')) });
    expect(dims(a['frontend-scalelite-targets'])).toEqual({ LoadBalancer: expect.stringMatching(fe('Alb[0-9A-F]{8}LoadBalancerFullName\\w+')), TargetGroup: expect.stringMatching(fe('Targetscalelitenginx[0-9A-F]{8}TargetGroupFullName\\w+')) });
    expect(dims(a['frontend-scalelite-internal-targets'])).toEqual({ LoadBalancer: expect.stringMatching(fe('InternalAlb[0-9A-F]{8}LoadBalancerFullName\\w+')), TargetGroup: expect.stringMatching(fe('Targetscalelitenginxinternal[0-9A-F]{8}TargetGroupFullName\\w+')) });
    for (const s of SERVICES) expect(dims(a[`frontend-${s}-tasks`])).toEqual({ ClusterName: 'bbb-example', ServiceName: expect.stringMatching(fe(`${squash(s)}Service[0-9A-F]{8}Name\\w+`)) });
    for (const k of ['data-aurora-capacity', 'data-aurora-cpu']) expect(dims(a[k])).toEqual({ DBClusterIdentifier: 'bbb-example', Role: 'WRITER' });
    for (const n of ['001', '002']) {
      for (const k of [`data-valkey-cpu-${n}`, `data-valkey-memory-${n}`]) expect(dims(a[k])).toEqual({ CacheClusterId: `{import:Bbb-example-Data:ExportsOutputRefCache60F50D91}-${n}` });
    }
    // TURN: the group's desired capacity minus the lower healthy count of the TLS and the UDP target group, each minute
    // (landing RC5, finding D14: a fixed threshold of turn.hosts breached at once after every scale-out); the CPU of the
    // TURN group's hosts. No desired capacity data is 0, not turn.hosts (landing S1-06k, REC-2): a new alarm judges the
    // minutes before the group and the NLB existed, where every input is missing, and FILL(desired, turn.hosts) gave
    // turn.hosts > 0 there and mailed at every first deploy. A minute counts only from the group's 6th minute with
    // desired capacity data on (landing S1-06l, TF-REC: the first host was healthy 5 minutes after the group, and 5 of 5
    // mailed); 5 of 10 then counts exactly the last 5 minutes of a group that existed for the whole range.
    const turnLb = expect.stringMatching(/^\{import:Bbb-example-Media:ExportsOutputFnGetAttTurnLoadBalancer\w+LoadBalancerFullName\w+\}$/);
    const turnTg = (kind: string) => expect.stringMatching(new RegExp(`^\\{import:Bbb-example-Media:ExportsOutputFnGetAttTurn${kind}Targets\\w+TargetGroupFullName\\w+\\}$`));
    const turnQ = Object.fromEntries(a['media-turn-targets'].Metrics.map((m: any) => [m.Id, m.Expression ?? `${m.MetricStat.Metric.Namespace}/${m.MetricStat.Metric.MetricName} ${m.MetricStat.Stat} ${m.MetricStat.Period} ${m.ReturnData}`]));
    expect(turnQ).toEqual({ expr_1: 'IF(RUNNING_SUM(FILL(desired, 0) > 0) >= 6, FILL(desired, 0) - MIN([FILL(tls, 0), FILL(udp, 0)]), 0)', desired: 'AWS/AutoScaling/GroupDesiredCapacity Maximum 60 false', tls: 'AWS/NetworkELB/HealthyHostCount Minimum 60 false', udp: 'AWS/NetworkELB/HealthyHostCount Minimum 60 false' });
    const desired = a['media-turn-targets'].Metrics.find((x: any) => x.Id === 'desired');
    expect(Object.fromEntries(desired.MetricStat.Metric.Dimensions.map((d: any) => [d.Name, text(d.Value)]))).toEqual({ AutoScalingGroupName: expect.stringMatching(/^\{import:Bbb-example-Media:ExportsOutputRefTurnAutoScalingGroup\w+\}$/) });
    for (const [id, kind] of [['tls', 'Tcp'], ['udp', 'Udp']]) {
      const m = a['media-turn-targets'].Metrics.find((x: any) => x.Id === id);
      expect(Object.fromEntries(m.MetricStat.Metric.Dimensions.map((d: any) => [d.Name, text(d.Value)]))).toEqual({ LoadBalancer: turnLb, TargetGroup: turnTg(kind) });
    }
    expect(dims(a['media-turn-cpu'])).toEqual({ AutoScalingGroupName: expect.stringMatching(/^\{import:Bbb-example-Media:ExportsOutputRefTurnAutoScalingGroup\w+\}$/) });
    // The 5xx rate: ALB and target 5xx over the public ALB's requests, counted from 50 requests in 5 minutes on.
    const q = Object.fromEntries(a['frontend-5xx'].Metrics.map((m: any) => [m.Id, m.Expression ?? `${m.MetricStat.Metric.Namespace}/${m.MetricStat.Metric.MetricName} ${m.MetricStat.Stat} ${m.MetricStat.Period} ${text(m.MetricStat.Metric.Dimensions[0].Value)} ${m.ReturnData}`]));
    const alb = dims(a['frontend-greenlight-targets']).LoadBalancer;
    expect(q).toEqual({
      expr_1: 'IF(requests >= 50, 100 * (FILL(elb, 0) + FILL(target, 0)) / requests, 0)',
      requests: `AWS/ApplicationELB/RequestCount Sum 300 ${alb} false`,
      elb: `AWS/ApplicationELB/HTTPCode_ELB_5XX_Count Sum 300 ${alb} false`,
      target: `AWS/ApplicationELB/HTTPCode_Target_5XX_Count Sum 300 ${alb} false`,
    });
  });

  test('without TURN hosts no TURN alarm, widget or Media import; single-az one Valkey node', () => {
    const r = scalerOf({ ...config, turn: { ...config.turn, hosts: 0 }, cacheAzMode: 'single-az' });
    expect(Object.keys(opsAlarms(r)).sort()).toEqual(Object.keys(EXPECTED).filter((k) => !k.startsWith('media-turn-') && !k.endsWith('-002')).sort());
    expect(JSON.stringify(r)).not.toMatch(/Bbb-example-Media:|AWS\/NetworkELB/);
  });
});

describe('operations: dashboard', () => {
  /** The body with each reference as {<import or ref>}, parsed. */
  const bodyOf = (r = resources) => {
    const [[, d]] = ofType('AWS::CloudWatch::Dashboard', r);
    return { name: d.Properties.DashboardName, body: JSON.parse(text(d.Properties.DashboardBody)) };
  };

  test('bbb-example: a JSON body of ten widgets, two per row, each line naming its namespace, metric and dimensions', () => {
    const { name, body } = bodyOf();
    expect(name).toBe('bbb-example');
    const widgets = body.widgets.map((w: any) => [w.properties.title, w.properties.metrics.map((m: any[]) => m.filter((v) => typeof v === 'string').slice(0, 2).join('/'))]);
    expect(widgets).toEqual([
      ['BigBlueButton hosts and seats', ['ActiveHosts', 'StartingHosts', 'CordonedHosts', 'RetiringHosts', 'FreeSeats', 'TotalLoad'].map((m) => `BBB/Cluster/${m}`)],
      ['Scaler and probe', ['Errors', 'Errors', 'Throttles', 'Duration'].map((m) => `AWS/Lambda/${m}`)],
      ['Public load balancer: requests and 5xx', ['HTTPCode_ELB_5XX_Count', 'HTTPCode_Target_5XX_Count', 'RequestCount'].map((m) => `AWS/ApplicationELB/${m}`)],
      ['Public load balancer: response time', ['AWS/ApplicationELB/TargetResponseTime', 'AWS/ApplicationELB/TargetResponseTime']],
      ['Fargate running tasks', SERVICES.map(() => 'ECS/ContainerInsights/RunningTaskCount')],
      ['Fargate CPU (% of the task size)', SERVICES.map(() => 'AWS/ECS/CPUUtilization')],
      ['Aurora writer: capacity (ACU), CPU % and connections', ['ServerlessDatabaseCapacity', 'CPUUtilization', 'DatabaseConnections'].map((m) => `AWS/RDS/${m}`)],
      ['Valkey: engine CPU and memory (%)', ['EngineCPUUtilization', 'DatabaseMemoryUsagePercentage', 'EngineCPUUtilization', 'DatabaseMemoryUsagePercentage'].map((m) => `AWS/ElastiCache/${m}`)],
      ['TURN load balancer: healthy hosts and bytes', ['HealthyHostCount', 'HealthyHostCount', 'ProcessedBytes'].map((m) => `AWS/NetworkELB/${m}`)],
      ['Recording retention (nightly)', ['RecordingsStored', 'RecordingsDeleted', 'RetentionErrors'].map((m) => `BBB/Cluster/${m}`)],
    ]);
    body.widgets.forEach((w: any, i: number) => {
      expect([w.type, w.x, w.y, w.width, w.height, w.properties.region, w.properties.view]).toEqual(['metric', (i % 2) * 12, Math.floor(i / 2) * 6, 12, 6, 'eu-central-1', 'timeSeries']);
      // Each line: namespace, metric, name/value pairs, then its options with a statistic.
      for (const m of w.properties.metrics) {
        expect(m.length % 2).toBe(1);
        expect(m[m.length - 1]).toEqual(expect.objectContaining({ stat: expect.stringMatching(/^(Maximum|Minimum|Sum|Average|p50|p99)$/) }));
      }
    });
    // Every dimension is one the alarms watch, or the stage, or a function of this stack.
    const values = new Set<string>(body.widgets.flatMap((w: any) => w.properties.metrics.flatMap((m: any[]) => m.filter((v, j) => j >= 3 && j % 2 === 1))));
    const alarmValues = new Set(Object.values(opsAlarms()).flatMap((p) => [...Object.values(dims(p)), ...(p.Metrics ?? []).flatMap((q: any) => (q.MetricStat?.Metric.Dimensions ?? []).map((d: any) => text(d.Value)))]));
    const functions = ofType('AWS::Lambda::Function').filter(([id]) => /^(Scaler|Probe)[0-9A-F]{8}$/.test(id)).map(([id]) => `{${id}}`);
    const extra = [...values].filter((v) => !alarmValues.has(v));
    expect(extra).toHaveLength(3);
    expect(extra).toEqual(expect.arrayContaining(['example', ...functions]));
  });

  test('without recording services no retention widget', () => {
    const { body } = bodyOf(scalerOf({ ...config, bbb: { ...config.bbb, recording: false, recordingsDeleted: true } }));
    expect(body.widgets.map((w: any) => w.properties.title)).not.toContain('Recording retention (nightly)');
    expect(body.widgets).toHaveLength(9);
  });
});
