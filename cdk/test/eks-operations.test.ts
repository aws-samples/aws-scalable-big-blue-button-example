// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan E09, eks-design.md 9.3 and 14)
// Landing E09: the alarms and the dashboard of platform eks (operations.ts eksOperations, EksScalerStack), the container
// logs (frontend-eks.ts containerLogs) and the EFS CSI role's handoff access point with recording.offHost.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, parseConfig } from '../lib/config';
import { CONTAINER_LOG_GROUPS, OBSERVABILITY_ADDON } from '../lib/frontend-eks';
import { EKS_FRONTEND_WORKLOADS, EKS_TURN_MISSING_MINUTES, NODE_AGE_PERIODS } from '../lib/operations';
import { loadImageLock } from '../lib/upstream-image';

const imageLock = loadImageLock();
const raw = (): Record<string, any> => JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'valid', 'eks.json'), 'utf8'));
function preview(change: (r: Record<string, any>) => void = () => {}) {
  const r = raw();
  change(r);
  // Landing F11: the loader refuses recording.offHost with platform eks until an eks recording worker exists; the
  // objects of the flag stay built and checked, parsed without the block and with it set afterwards.
  const { recording, ...rest } = r;
  const config = { ...parseConfig('eks', rest, Object.keys(imageLock.generations)), ...(recording ? { recording } : {}) };
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  const stacks = buildApp(app, config, { imageLock });
  app.synth();
  return { config, frontend: Template.fromStack(stacks.Frontend), media: Template.fromStack(stacks.Media), scaler: Template.fromStack(stacks.Scaler), data: Template.fromStack(stacks.Data) };
}
const built = preview();
const alarms = (t: Template): Record<string, any> => Object.fromEntries(Object.values(t.findResources('AWS::CloudWatch::Alarm')).map((a: any) => [a.Properties.AlarmName, a.Properties]));
const ops = alarms(built.scaler);

describe('platform eks: alarms and dashboard (E09)', () => {
  test('the ECS alarm families on the eks topic: frontend, data and media beside the scaler\'s own; pods in place of tasks', () => {
    expect(Object.keys(ops).filter((n) => !n.startsWith('bbb-eks-scaler-')).sort()).toEqual([
      'bbb-eks-data-aurora-capacity', 'bbb-eks-data-aurora-cpu', 'bbb-eks-data-valkey-cpu-001', 'bbb-eks-data-valkey-cpu-002',
      'bbb-eks-data-valkey-memory-001', 'bbb-eks-data-valkey-memory-002', 'bbb-eks-frontend-5xx',
      'bbb-eks-frontend-greenlight-pods', 'bbb-eks-frontend-greenlight-targets', 'bbb-eks-frontend-scalelite-api-pods',
      'bbb-eks-frontend-scalelite-internal-targets', 'bbb-eks-frontend-scalelite-nginx-pods', 'bbb-eks-frontend-scalelite-poller-pods',
      'bbb-eks-frontend-scalelite-recording-importer-pods', 'bbb-eks-frontend-scalelite-targets',
      'bbb-eks-media-node-age', 'bbb-eks-media-turn-cpu', 'bbb-eks-media-turn-targets',
    ]);
    // 18 here and the scaler's 11 (landing E09b: 5 more, landing E12b: nodes-without-external-ip; cdk/test/eks-scaler.test.ts).
    expect(Object.keys(ops)).toHaveLength(29);
    // Each to the topic of the stack, and the topic lets CloudWatch publish for the four families only.
    const [topicId] = Object.keys(built.scaler.findResources('AWS::SNS::Topic'));
    for (const a of Object.values(ops)) expect(a.AlarmActions).toEqual([{ Ref: topicId }]);
    const policy = Object.values(built.scaler.findResources('AWS::SNS::TopicPolicy'))[0].Properties.PolicyDocument.Statement.find((s: any) => s.Principal?.Service === 'cloudwatch.amazonaws.com');
    expect(policy.Condition.ArnLike['aws:SourceArn'].map((a: unknown) => JSON.stringify(a).match(/alarm:bbb-eks-(\w+)-\*/)![1])).toEqual(['scaler', 'frontend', 'data', 'media']);
  });

  test('the shared alarms are those of platform ecs, the target groups\' text names Kubernetes', () => {
    expect(ops['bbb-eks-frontend-5xx']).toMatchObject({ Threshold: 5, EvaluationPeriods: 3, DatapointsToAlarm: 2, TreatMissingData: 'notBreaching' });
    expect(ops['bbb-eks-frontend-greenlight-targets']).toMatchObject({ Namespace: 'AWS/ApplicationELB', MetricName: 'HealthyHostCount', Threshold: 1, EvaluationPeriods: 3, TreatMissingData: 'breaching' });
    expect(ops['bbb-eks-frontend-greenlight-targets'].AlarmDescription).toMatch(/Kubernetes replaces a failed pod by itself\.$/);
    expect(ops['bbb-eks-data-aurora-capacity']).toMatchObject({ MetricName: 'ServerlessDatabaseCapacity', Threshold: built.config.aurora.maxCapacity });
  });

  test('frontend-<workload>-pods: one running pod of each Deployment in bbb-frontend, from Container Insights, no data breaches', () => {
    for (const w of EKS_FRONTEND_WORKLOADS) {
      expect(ops[`bbb-eks-frontend-${w}-pods`]).toMatchObject({
        Namespace: 'ContainerInsights', MetricName: 'pod_cpu_utilization', Statistic: 'SampleCount', Period: 60,
        Dimensions: [{ Name: 'ClusterName', Value: 'bbb-eks' }, { Name: 'Namespace', Value: 'bbb-frontend' }, { Name: 'PodName', Value: w }],
        Threshold: 1, EvaluationPeriods: 5, DatapointsToAlarm: 5, ComparisonOperator: 'LessThanThreshold', TreatMissingData: 'breaching',
      });
    }
    // The Deployments exist under these names in the Frontend layer's objects.
    const manifests = JSON.stringify(built.frontend.findResources('Custom::K8sApply'));
    for (const w of EKS_FRONTEND_WORKLOADS) expect(manifests).toContain(`\\"kind\\":\\"Deployment\\",\\"metadata\\":{\\"name\\":\\"${w}\\"`);
  });

  test('media-turn-targets: the lower of the two NLB groups against turn.hosts for 10 minutes; media-turn-cpu on coturn\'s pods', () => {
    const t = ops['bbb-eks-media-turn-targets'];
    expect(EKS_TURN_MISSING_MINUTES).toBe(10);
    expect(t).toMatchObject({ Threshold: built.config.turn.hosts, EvaluationPeriods: EKS_TURN_MISSING_MINUTES, DatapointsToAlarm: EKS_TURN_MISSING_MINUTES, ComparisonOperator: 'LessThanThreshold', TreatMissingData: 'notBreaching' });
    expect(t.Metrics.find((m: any) => m.Expression).Expression).toBe('MIN([tls, udp])');
    const groups = t.Metrics.filter((m: any) => m.MetricStat).map((m: any) => [m.Id, m.MetricStat.Metric.Namespace, m.MetricStat.Metric.MetricName, JSON.stringify(m.MetricStat.Metric.Dimensions)]);
    expect(groups.map((g: any[]) => g.slice(0, 3))).toEqual([['tls', 'AWS/NetworkELB', 'HealthyHostCount'], ['udp', 'AWS/NetworkELB', 'HealthyHostCount']]);
    expect(groups[0][3]).toMatch(/TurnTcpTargets/);
    expect(groups[1][3]).toMatch(/TurnUdpTargets/);
    expect(ops['bbb-eks-media-turn-cpu']).toMatchObject({ Namespace: 'ContainerInsights', MetricName: 'pod_cpu_utilization', Statistic: 'Maximum', Threshold: 80, Dimensions: [{ Name: 'ClusterName', Value: 'bbb-eks' }, { Name: 'Namespace', Value: 'bbb-turn' }, { Name: 'PodName', Value: 'coturn' }] });
  });

  test('media-node-age: the scaler\'s oldest node at nodeMaxAgeHours minus drainNotifyHours for 30 minutes', () => {
    const urgent = built.config.eks!.nodeMaxAgeHours - built.config.scaler.drainNotifyHours;
    expect(ops['bbb-eks-media-node-age']).toMatchObject({
      Namespace: 'BBB/Cluster', MetricName: 'HostAgeHours', Statistic: 'Maximum', Period: 300, Dimensions: [{ Name: 'Stage', Value: 'eks' }],
      Threshold: urgent, EvaluationPeriods: NODE_AGE_PERIODS, DatapointsToAlarm: NODE_AGE_PERIODS, ComparisonOperator: 'GreaterThanOrEqualToThreshold', TreatMissingData: 'notBreaching',
    });
    expect(ops['bbb-eks-media-node-age'].AlarmDescription).toContain(`${built.config.eks!.nodeMaxAgeHours + built.config.eks!.forcedDrainHours} hours`);
  });

  test('without TURN (turn.hosts 0) no TURN alarm and no TURN widget (E08m-verify mutant T22, CDK side)', () => {
    const noTurn = preview((r) => { r.turn.hosts = 0; });
    const names = Object.keys(alarms(noTurn.scaler));
    expect(names.filter((n) => n.includes('turn'))).toEqual([]);
    expect(names).toContain('bbb-eks-media-node-age');
    expect(Object.keys(noTurn.media.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer'))).toHaveLength(0);
    const body = JSON.stringify(Object.values(noTurn.scaler.findResources('AWS::CloudWatch::Dashboard'))[0].Properties.DashboardBody);
    expect(body).not.toContain('TURN');
  });

  test('the dashboard bbb-eks: pods and pod CPU in place of Fargate tasks and CPU, the kube function beside the scaler', () => {
    const [d] = Object.values(built.scaler.findResources('AWS::CloudWatch::Dashboard'));
    expect(d.Properties.DashboardName).toBe('bbb-eks');
    const body = JSON.stringify(d.Properties.DashboardBody);
    const titles = [...body.matchAll(/\\"title\\":\\"([^\\]+)\\"/g)].map((m) => m[1]);
    expect(titles).toEqual(['BigBlueButton hosts and seats', 'Scaler, probe and kube function', 'Public load balancer: requests and 5xx', 'Public load balancer: response time',
      'Frontend running pods', 'Frontend pod CPU (% of the node)', 'Aurora writer: capacity (ACU), CPU % and connections', 'Valkey: engine CPU and memory (%)', 'TURN load balancer: healthy hosts and bytes']);
    expect(body).not.toContain('Fargate');
    expect(body).toContain('kube errors');
    // Running pods: one sample per pod and minute, so the sample count; CPU: the average.
    const text = body.replace(/\\"/g, '"');
    for (const w of EKS_FRONTEND_WORKLOADS) {
      expect(text).toContain(`"PodName","${w}",{"stat":"SampleCount","label":"${w}"}`);
      expect(text).toContain(`"PodName","${w}",{"stat":"Average","label":"${w}"}`);
    }
  });
});

describe('platform eks: container logs (E09)', () => {
  test('the four log groups of the add-on, made first with the stage retention and key', () => {
    const groups = Object.values(built.frontend.findResources('AWS::Logs::LogGroup')).map((g: any) => g.Properties).filter((p: any) => String(p.LogGroupName).startsWith('/aws/containerinsights/'));
    // The groups the chart's Fluent Bit outputs and the agent write (amazon-cloudwatch-observability 8.0.0).
    expect(CONTAINER_LOG_GROUPS).toEqual(['application', 'dataplane', 'host', 'performance']);
    expect(groups.map((p: any) => p.LogGroupName)).toEqual(CONTAINER_LOG_GROUPS.map((n) => `/aws/containerinsights/bbb-eks/${n}`));
    for (const p of groups) {
      expect(p.RetentionInDays).toBe(built.config.logRetentionDays);
      expect(JSON.stringify(p.KmsKeyId)).toMatch(/Bbb-eks-Data/);
    }
  });

  test('the add-on waits for its groups and its role policy, the Frontend objects wait for the add-on', () => {
    const addons = built.frontend.findResources('AWS::EKS::Addon');
    const [id, addon] = Object.entries(addons).find(([, a]) => a.Properties.AddonName === OBSERVABILITY_ADDON)!;
    const groupIds = Object.entries(built.frontend.findResources('AWS::Logs::LogGroup')).filter(([, g]) => String(g.Properties.LogGroupName).startsWith('/aws/containerinsights/')).map(([k]) => k);
    expect(addon.DependsOn).toEqual(expect.arrayContaining([...groupIds, expect.stringMatching(/^ObservabilityRoleDefaultPolicy/)]));
    const base = built.frontend.findResources('Custom::K8sApply');
    expect(Object.entries(base).find(([k]) => k.startsWith('K8sApplyFrontend'))![1].DependsOn).toContain(id);
  });

  test('the add-on\'s Pod Identity writes to this cluster\'s container log groups only, reads without resource-level rights, and uses the key through CloudWatch Logs', () => {
    const association = Object.values(built.frontend.findResources('AWS::EKS::Addon')).find((a) => a.Properties.AddonName === OBSERVABILITY_ADDON)!.Properties.PodIdentityAssociations[0];
    // The chart's service account of the agent, which its Fluent Bit DaemonSet runs as too.
    expect(association.ServiceAccount).toBe('cloudwatch-agent');
    const roleId = association.RoleArn['Fn::GetAtt'][0];
    const role = built.frontend.findResources('AWS::IAM::Role')[roleId];
    expect(role.Properties.AssumeRolePolicyDocument.Statement[0]).toMatchObject({ Action: ['sts:AssumeRole', 'sts:TagSession'], Principal: { Service: 'pods.eks.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } } });
    const [policy] = Object.values(built.frontend.findResources('AWS::IAM::Policy')).filter((p) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId));
    const st = policy.Properties.PolicyDocument.Statement;
    expect(st).toHaveLength(3);
    expect(st[0]).toMatchObject({ Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:DescribeLogStreams', 'logs:PutLogEvents'] });
    expect(JSON.stringify(st[0].Resource)).toContain(':log-group:/aws/containerinsights/bbb-eks/*');
    expect(st[1]).toMatchObject({ Action: ['ec2:DescribeTags', 'ec2:DescribeVolumes', 'logs:DescribeLogGroups'], Resource: '*' });
    expect(st[2]).toMatchObject({ Action: ['kms:Decrypt', 'kms:GenerateDataKey'], Condition: { StringEquals: { 'kms:ViaService': 'logs.eu-central-1.amazonaws.com' } } });
  });
});

describe('platform eks: recording.offHost mounts the handoff access point (E06b-verify finding 1)', () => {
  const offHost = preview((r) => { r.recording = { offHost: true }; });
  const csiPolicy = (t: Template) => {
    const addon = Object.values(t.findResources('AWS::EKS::Addon')).find((a) => a.Properties.AddonName === 'aws-efs-csi-driver')!;
    const roleId = addon.Properties.PodIdentityAssociations[0].RoleArn['Fn::GetAtt'][0];
    return Object.values(t.findResources('AWS::IAM::Policy')).find((p) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId))!.Properties.PolicyDocument.Statement;
  };
  const points = (s: any) => s.Condition.StringEquals['elasticfilesystem:AccessPointArn'].map((a: any) => JSON.stringify(a));

  test('the EFS CSI role: ClientMount and ClientWrite on the handoff access point of the Data layer, which the slots\' PV names', () => {
    const [mount, write] = csiPolicy(offHost.frontend);
    expect([mount.Action, write.Action]).toEqual(['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite']);
    expect(points(mount)).toHaveLength(5);
    expect(points(write)).toHaveLength(4);
    expect(points(mount).at(-1)).toMatch(/HandoffAccessPoint/);
    expect(points(write).at(-1)).toMatch(/HandoffAccessPoint/);
    expect(Object.keys(offHost.data.findResources('AWS::EFS::AccessPoint')).some((k) => k.startsWith('FileSystemHandoffAccessPoint'))).toBe(true);
    // The slot pods' PV bbb-g1-handoff names the same access point (its id; the role names its ARN).
    const slots = JSON.stringify(offHost.media.findResources('Custom::K8sApply'));
    expect(slots).toMatch(/bbb-g1-handoff/);
    expect(slots).toMatch(/FileSystemHandoffAccessPoint\w+/);
    const exportOf = (s: string) => s.match(/Bbb-eks-Data:ExportsOutputRef(FileSystemHandoffAccessPoint\w+?)[0-9A-F]{8}/)?.[1] ?? s.match(/ExportsOutputFnGetAtt(FileSystemHandoffAccessPoint\w+?)[0-9A-F]{8}Arn/)?.[1];
    expect(exportOf(slots)).toBeDefined();
    expect(exportOf(points(mount).at(-1))).toBe(exportOf(slots));
  });

  test('without offHost the role names the four frontend access points and nothing else', () => {
    const [mount, write] = csiPolicy(built.frontend);
    expect(points(mount)).toHaveLength(4);
    expect(points(write)).toHaveLength(3);
    expect(JSON.stringify(mount)).not.toMatch(/Handoff/);
  });
});
