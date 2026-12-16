import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { KUBE_GROUPS } from '../lib/eks-scaler-stack';

// owner-order: 2026-11-18 (eks-design.md 4.2, 8, 16), 2026-12-02 ("mach EKS fertig"; landing plan E07)
// Landing E07: the Scaler layer of platform eks in the preview (-c eksPreview=true). Every IAM statement of its three
// roles, the kube function's place in the network and its Kubernetes identity, the scaler's environment, its alarms.

const VALID = path.join(CONFIG_DIR, 'valid');
function preview(change: (c: Record<string, any>) => void = () => {}) {
  const config = JSON.parse(JSON.stringify(loadConfig('eks', VALID)));
  change(config);
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  const stacks = buildApp(app, config, {});
  app.synth();
  return { config, stacks, scaler: Template.fromStack(stacks.Scaler), network: Template.fromStack(stacks.Network) };
}
const built = preview();
const fnByHandler = (t: Template, handler: string) => {
  const found = Object.entries(t.findResources('AWS::Lambda::Function', { Properties: { Handler: handler } }));
  expect(found).toHaveLength(1);
  return found[0];
};
/** The statements of a function's role policy, with tokens as text. */
const statements = (t: Template, handler: string) => {
  const [, f] = fnByHandler(t, handler);
  const role = f.Properties.Role['Fn::GetAtt'][0];
  const policies = Object.values(t.findResources('AWS::IAM::Policy')).filter((p: any) => p.Properties.Roles.some((r: any) => r.Ref === role));
  expect(policies).toHaveLength(1);
  return (policies[0] as any).Properties.PolicyDocument.Statement.map((s: any) => ({ actions: [s.Action].flat().sort(), resource: JSON.stringify(s.Resource), condition: s.Condition }));
};

describe('platform eks, Scaler layer (E07 preview)', () => {
  test('three functions: the scaler outside the VPC, the probe and the kube function in the isolated subnets', () => {
    expect(Object.keys(built.scaler.findResources('AWS::Lambda::Function')).length).toBe(3);
    const [, scaler] = fnByHandler(built.scaler, 'index.scalerEks');
    expect(scaler.Properties.VpcConfig).toBeUndefined();
    expect(scaler.Properties.ReservedConcurrentExecutions).toBe(1);
    const [, kube] = fnByHandler(built.scaler, 'index.kube');
    const [, probe] = fnByHandler(built.scaler, 'index.probe');
    expect(kube.Properties.ReservedConcurrentExecutions).toBe(2);
    expect(JSON.stringify(kube.Properties.VpcConfig.SecurityGroupIds)).toMatch(/EksApplierSecurityGroup/);
    expect(JSON.stringify(probe.Properties.VpcConfig.SecurityGroupIds)).toMatch(/ProbeSecurityGroup/);
    expect(JSON.stringify(kube.Properties.VpcConfig.SubnetIds)).toMatch(/Vpcdata|Isolated/);
  });

  test('the kube function: its environment names the cluster, its endpoint and CA, and KUBE_CALLS scaler; no secret', () => {
    const [, kube] = fnByHandler(built.scaler, 'index.kube');
    const env = kube.Properties.Environment.Variables;
    expect(Object.keys(env).sort()).toEqual(['CLUSTER_CA', 'CLUSTER_ENDPOINT', 'CLUSTER_NAME', 'KUBE_CALLS']);
    expect(env.CLUSTER_NAME).toBe('bbb-eks');
    expect(env.KUBE_CALLS).toBe('scaler');
    expect(JSON.stringify(env.CLUSTER_ENDPOINT)).toMatch(/Endpoint/);
    // Landing F1: the CA data from the Cluster layer's parameter, never through an export.
    expect(env.CLUSTER_CA).toBe('{{resolve:ssm:/bbb/eks/eks/certificate-authority}}');
  });

  test('its access entry: the kube role, Kubernetes group bbb-scaler, no access policy; the function waits for it', () => {
    const entries = built.scaler.findResources('AWS::EKS::AccessEntry');
    expect(Object.values(entries)).toHaveLength(1);
    const [[id, entry]] = Object.entries(entries) as [string, any][];
    const { Tags, ...entryProps } = entry.Properties;
    expect(Tags).toBeDefined();
    expect(entryProps).toEqual({ ClusterName: 'bbb-eks', PrincipalArn: { 'Fn::GetAtt': [expect.stringMatching(/^KubeRole/), 'Arn'] }, Type: 'STANDARD', KubernetesGroups: [KUBE_GROUPS.scaler] });
    const [, kube] = fnByHandler(built.scaler, 'index.kube');
    expect([kube.DependsOn].flat()).toContain(id);
  });

  test('the scaler role, statement by statement: no Auto Scaling, no EC2 instance read, no IAM, no EKS', () => {
    const s = statements(built.scaler, 'index.scalerEks');
    expect(s.map((x: any) => x.actions.join(' '))).toEqual([
      'logs:CreateLogStream logs:PutLogEvents',
      'kms:Decrypt kms:GenerateDataKey',
      'cloudwatch:GetMetricData ec2:DescribeManagedPrefixLists elasticloadbalancing:DescribeTargetHealth',
      'ec2:GetManagedPrefixListEntries ec2:ModifyManagedPrefixList',
      'cloudwatch:PutMetricData',
      'sns:Publish',
      'secretsmanager:GetSecretValue',
      'kms:Decrypt',
      'kms:Decrypt kms:GenerateDataKey*',
      'lambda:InvokeFunction',
    ]);
    expect(s[2].resource).toBe('"*"');
    expect(s[3].resource).toMatch(/OwnHosts/);
    expect(s[4].condition).toEqual({ StringEquals: { 'cloudwatch:namespace': 'BBB/Cluster' } });
    expect(s[5].resource).toMatch(/Topic/);
    expect(s[6].resource).toMatch(/bbbSharedSecret.*scaleliteApiSecret/);
    expect(JSON.stringify(s[7].condition)).toMatch(/secretsmanager\./);
    expect(JSON.stringify(s[8].condition)).toMatch(/sns\./);
    expect(s[9].resource).toMatch(/Probe.*Kube|Kube.*Probe/);
    expect(JSON.stringify(s)).not.toMatch(/autoscaling:|ec2:DescribeInstances|iam:|eks:/);
  });

  test('the kube role: its log stream, the log key and its network interfaces only, no other AWS right', () => {
    const s = statements(built.scaler, 'index.kube');
    expect(s.map((x: any) => x.actions.join(' '))).toEqual([
      'logs:CreateLogStream logs:PutLogEvents',
      'kms:Decrypt kms:GenerateDataKey',
      'ec2:AssignPrivateIpAddresses ec2:CreateNetworkInterface ec2:DeleteNetworkInterface ec2:DescribeNetworkInterfaces ec2:DescribeSubnets ec2:UnassignPrivateIpAddresses',
    ]);
    expect(JSON.stringify(s[1].condition)).toMatch(/logs\./);
  });

  test('the probe role as on ECS: log, log key, network interfaces; the probe allows the scaler calls only', () => {
    expect(statements(built.scaler, 'index.probe').map((x: any) => x.actions[0])).toEqual(['logs:CreateLogStream', 'kms:Decrypt', 'ec2:AssignPrivateIpAddresses']);
    const [, probe] = fnByHandler(built.scaler, 'index.probe');
    expect(probe.Properties.Environment.Variables.PROBE_CALLS).toBe('scaler');
  });

  test('SCALER_PARAMS: the maintenance block and urgentAgeHours = eks.nodeMaxAgeHours - scaler.drainNotifyHours', () => {
    const [, scaler] = fnByHandler(built.scaler, 'index.scalerEks');
    const env = scaler.Properties.Environment.Variables;
    expect(Object.keys(env).sort()).toEqual(['BBB_SECRET_ARN', 'DOMAIN', 'KUBE_FUNCTION', 'METRIC_NAMESPACE', 'OWN_HOSTS_LIST_ID', 'PROBE_FUNCTION', 'SCALELITE_SECRET_ARN', 'SCALER_PARAMS', 'STAGE', 'TOPIC_ARN']);
    const p = JSON.parse(env.SCALER_PARAMS);
    expect(p.urgentAgeHours).toBe(built.config.eks.nodeMaxAgeHours - built.config.scaler.drainNotifyHours);
    expect(p.maintenance).toEqual(built.config.maintenance);
    const other = preview((c) => { c.eks.nodeMaxAgeHours = 400; });
    expect(JSON.parse(fnByHandler(other.scaler, 'index.scalerEks')[1].Properties.Environment.Variables.SCALER_PARAMS).urgentAgeHours).toBe(400 - built.config.scaler.drainNotifyHours);
  });

  test('every minute from EventBridge Scheduler; no Auto Scaling or EC2 event rule', () => {
    built.scaler.hasResourceProperties('AWS::Scheduler::Schedule', { ScheduleExpression: 'rate(1 minute)', Target: { RetryPolicy: { MaximumRetryAttempts: 0 } } });
    expect(Object.keys(built.scaler.findResources('AWS::Events::Rule'))).toHaveLength(0);
  });

  test('the scaler\'s alarms, host-too-old with the node lifetime in its text', () => {
    // The others (landing E09): cdk/test/eks-operations.test.ts.
    const names = Object.values(built.scaler.findResources('AWS::CloudWatch::Alarm')).map((a: any) => a.Properties.AlarmName).filter((n: string) => n.startsWith('bbb-eks-scaler-')).sort();
    expect(names).toEqual(['drain-too-long', 'errors', 'generation-empty', 'heartbeat-missing', 'host-too-old', 'kube-errors', 'nodes-without-external-ip', 'own-hosts-drift', 'probe-errors', 'probe-throttles', 'start-failed'].map((n) => `bbb-eks-scaler-${n}`));
    built.scaler.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'bbb-eks-scaler-host-too-old', MetricName: 'OverdueHosts', AlarmDescription: Match.stringLikeRegexp(`eks.nodeMaxAgeHours \\(${built.config.eks.nodeMaxAgeHours}\\)`) });
  });

  // Landing E09b: the five alarms of ScalerStack that platform eks lacked, with the formulas of scaler-stack.ts written
  // out here (a change on one platform alone shows), each to the stage topic and nothing on INSUFFICIENT_DATA.
  test.each([
    ['probe-throttles', { Namespace: 'AWS/Lambda', MetricName: 'Throttles', Statistic: 'Sum', Period: 300, Threshold: 3, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanOrEqualToThreshold' }],
    ['drain-too-long', { Namespace: 'BBB/Cluster', MetricName: 'DrainHours', Statistic: 'Maximum', Period: 300, Threshold: 12, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanThreshold' }],
    ['generation-empty', { Namespace: 'BBB/Cluster', MetricName: 'RetiringHosts', Statistic: 'Maximum', Period: 60, Threshold: 0, EvaluationPeriods: 3, DatapointsToAlarm: 3, ComparisonOperator: 'LessThanOrEqualToThreshold' }],
    ['own-hosts-drift', { Namespace: 'BBB/Cluster', MetricName: 'OwnHostsDrift', Statistic: 'Maximum', Period: 60, Threshold: 0, EvaluationPeriods: 3, DatapointsToAlarm: 3, ComparisonOperator: 'GreaterThanThreshold' }],
    ['start-failed', { Namespace: 'BBB/Cluster', MetricName: 'BrokenSlots', Statistic: 'Maximum', Period: 60, Threshold: 0, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanThreshold' }],
    // Landing E12b: eks only, with the formula of own-hosts-drift.
    ['nodes-without-external-ip', { Namespace: 'BBB/Cluster', MetricName: 'NodesWithoutExternalIp', Statistic: 'Maximum', Period: 60, Threshold: 0, EvaluationPeriods: 3, DatapointsToAlarm: 3, ComparisonOperator: 'GreaterThanThreshold' }],
  ])('alarm %s as on ECS', (name, want) => {
    const found = Object.values(built.scaler.findResources('AWS::CloudWatch::Alarm', { Properties: { AlarmName: `bbb-eks-scaler-${name}` } })) as any[];
    expect(found).toHaveLength(1);
    const p = found[0].Properties;
    const { AlarmName, AlarmDescription, AlarmActions, Dimensions, InsufficientDataActions, Tags, ...formula } = p;
    expect(formula).toEqual({ ...want, TreatMissingData: 'notBreaching' });
    expect(InsufficientDataActions).toBeUndefined();
    expect(AlarmActions).toEqual([{ Ref: Object.keys(built.scaler.findResources('AWS::SNS::Topic'))[0] }]);
    if (want.Namespace === 'AWS/Lambda') expect(JSON.stringify(Dimensions)).toMatch(/"Name":"FunctionName","Value":\{"Ref":"Probe[0-9A-F]+"\}/);
    else expect(Dimensions).toEqual([{ Name: 'Stage', Value: 'eks' }]);
  });

  test('drain-too-long follows scaler.drainNotifyHours; own-hosts-drift names the nodes, not ECS hosts', () => {
    built.scaler.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'bbb-eks-scaler-drain-too-long', Threshold: built.config.scaler.drainNotifyHours });
    const other = preview((c) => { c.scaler.drainNotifyHours = 7; });
    other.scaler.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'bbb-eks-scaler-drain-too-long', Threshold: 7, AlarmDescription: Match.stringLikeRegexp('more than 7 hours') });
    built.scaler.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'bbb-eks-scaler-own-hosts-drift', AlarmDescription: Match.stringLikeRegexp('ExternalIP\\) of the nodes of the running slot pods and of the NodePool turn') });
    built.scaler.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'bbb-eks-scaler-probe-throttles', AlarmDescription: Match.stringLikeRegexp('reserved concurrency \\(5\\)') });
    // Landing E12b: own-hosts-drift points to the alarm that counts what it cannot see; that one names the list.
    built.scaler.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'bbb-eks-scaler-own-hosts-drift', AlarmDescription: Match.stringLikeRegexp('\\(nodes-without-external-ip counts it\\)') });
    built.scaler.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'bbb-eks-scaler-nodes-without-external-ip', AlarmDescription: Match.stringLikeRegexp('^For 3 minutes a node of a running slot pod or of the NodePool turn has had no ExternalIP: it is not in the prefix list bbb-eks-own-hosts') });
  });

  test('no retention alarm: platform eks has no retention run (no function, no metric RecordingsExpired)', () => {
    const names = Object.values(built.scaler.findResources('AWS::CloudWatch::Alarm')).map((a: any) => a.Properties.AlarmName);
    expect(names.filter((n: string) => /retention/.test(n))).toEqual([]);
    expect(JSON.stringify(built.scaler.toJSON())).not.toMatch(/RecordingsExpired|index\.retention/);
  });

  test('no new network rule: the kube function uses the applier\'s group; no secret value in the template', () => {
    expect(JSON.stringify(built.scaler.toJSON())).not.toMatch(/SecretString|GenerateSecretString/);
    expect(Object.keys(built.scaler.findResources('AWS::EC2::SecurityGroup'))).toHaveLength(0);
    expect(Object.keys(built.scaler.findResources('AWS::EC2::SecurityGroupIngress'))).toHaveLength(0);
  });
});
