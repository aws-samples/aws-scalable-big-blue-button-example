import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp, Layer } from '../lib/app';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { automationBuild } from '../lib/deploy-helpers';
import { checkEnvironment, SCALER_PARAMS_MAX_BYTES } from '../lib/scaler-stack';

/** The Scaler stack, asserted on the template.
 *  The warm pool and CPU reads, the warm-up hook's name and events.
 *  The alarms generation-empty and start-failed of the generation change.
 *  owner-order: 2026-11-10 (scaler rules for a generation change)
 *  The recording retention run, its probe, schedule, rights and alarms; none of it without recording.
 *  owner-order: 2026-11-10 (scale-out, warm pool and CPU signal)
 *  The recording files function (in the VPC, the access point /recordings/unpublished, NFS only), its
 *  rights statement by statement, and that only the retention run calls it.
 *  owner-order: 2026-11-10 (recording retention as a scaler mode)
 *  owner-order: 2026-11-10 (recording files on EFS removed after retention) */

const config = loadConfig('example', CONFIG_DIR);
const app = new App({ context: require('../cdk.json').context, analyticsReporting: true });
const stacks = buildApp(app, config);
const templates = Object.fromEntries(Object.entries(stacks).map(([layer, s]) => [layer, Template.fromStack(s)])) as Record<Layer, Template>;
type Resource = { Type: string; Properties: any; DependsOn?: string[]; Metadata?: any };
const resources: Record<string, Resource> = templates.Scaler.toJSON().Resources;
const ofType = (type: string, r: Record<string, Resource> = resources) => Object.entries(r).filter(([, x]) => x.Type === type);
/** A function by its construct name: Scaler, Probe, Retention, RetentionProbe, RecordingFiles. */
const fn = (name: string, r: Record<string, Resource> = resources) => ofType('AWS::Lambda::Function', r).find(([id]) => new RegExp(`^${name}[0-9A-F]{8}$`).test(id))!;
const text = (v: any): string => typeof v === 'string' ? v
  : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0])
  : v['Fn::ImportValue'] ? `\${import:${v['Fn::ImportValue']}}` : v.Ref ? `\${${v.Ref}}` : v['Fn::GetAtt'] ? `\${${v['Fn::GetAtt'].join('.')}}` : JSON.stringify(v);
const statements = (role: string) => {
  expect(resources[role].Properties.ManagedPolicyArns).toBeUndefined();
  expect(resources[role].Properties.Policies).toBeUndefined();
  return ofType('AWS::IAM::Policy').filter(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === role)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement)
    .map((s: any) => ({ actions: [s.Action].flat().sort(), resources: [s.Resource].flat().map(text), ...(s.Condition ? { condition: s.Condition } : {}) }));
};
const roleOf = (name: string) => fn(name)[1].Properties.Role['Fn::GetAtt'][0];
/** The alarms on a count that exists only while runs finish. */
/** The scaler's own alarms, bbb-example-scaler-* (those of operations.ts: test/operations.test.ts). */
const scalerAlarms = (r: Record<string, Resource> = resources) => ofType('AWS::CloudWatch::Alarm', r).filter(([, a]) => a.Properties.AlarmName.startsWith('bbb-example-scaler-'));
const ABSENCE = ['bbb-example-scaler-heartbeat-missing', 'bbb-example-scaler-retention-missing'];

describe('scaler: functions', () => {
  test('five functions from the one automation zip: Node.js 24 on arm64, the scaler\'s timeouts below the one-minute schedule, concurrency 1, 5, 1, 2 and 1', () => {
    const sha256 = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const outdir = app.synth().directory;
    const [, scaler] = fn('Scaler');
    const [, probe] = fn('Probe');
    const [, retention] = fn('Retention');
    const [, retentionProbe] = fn('RetentionProbe');
    const [, files] = fn('RecordingFiles');
    expect(ofType('AWS::Lambda::Function')).toHaveLength(5);
    expect([scaler, probe, retention, retentionProbe, files].map((f) => f.Properties.Handler)).toEqual(['index.scaler', 'index.probe', 'index.retention', 'index.probe', 'index.recordingFiles']);
    for (const f of [scaler, probe, retention, retentionProbe, files]) {
      expect(f.Properties).toMatchObject({ Runtime: 'nodejs24.x', Architectures: ['arm64'], MemorySize: 256 });
      expect(sha256(path.join(outdir, `asset.${f.Properties.Code.S3Key}`))).toBe(sha256(automationBuild().zip));
      expect(f.DependsOn).toEqual([expect.stringMatching(/RoleDefaultPolicy[0-9A-F]{8}$/)]);
    }
    expect(scaler.Properties).toMatchObject({ Timeout: 50, ReservedConcurrentExecutions: 1 });
    expect(probe.Properties).toMatchObject({ Timeout: 15, ReservedConcurrentExecutions: 5 });
    // One above the calls the scaler has in flight (hosts at once × calls per host), else the probe throttles.
    const calls = automationBuild().environment.scalerProbeCalls;
    expect(calls.hostsAtOnce).toBeGreaterThanOrEqual(1);
    expect(probe.Properties.ReservedConcurrentExecutions).toBeGreaterThanOrEqual(1 + calls.hostsAtOnce * calls.callsPerHost);
    expect(scaler.Properties.Timeout).toBeLessThan(60);
    expect(probe.Properties.Timeout).toBeLessThan(scaler.Properties.Timeout);
    // The retention run: its own function, one at a time, up to 15 minutes; its probe two calls at a time.
    expect(retention.Properties).toMatchObject({ Timeout: 900, ReservedConcurrentExecutions: 1 });
    expect(retentionProbe.Properties).toMatchObject({ Timeout: 15, ReservedConcurrentExecutions: 2 });
    // One call at a time, up to 5 minutes; the retention run grants it at most 280 s and waits for it.
    expect(files.Properties).toMatchObject({ Timeout: 300, ReservedConcurrentExecutions: 1 });
    expect(files.Properties.Timeout).toBeLessThan(retention.Properties.Timeout);
    // Asynchronous starts (schedule, rule): no retry, an event older than a minute is dropped (the next run is due).
    // The retention run: no retry of a failed run either (its alarm sees it, the next night repeats), a start waits up to an hour.
    const invokes = Object.fromEntries(ofType('AWS::Lambda::EventInvokeConfig').map(([, i]) => [i.Properties.FunctionName.Ref, i.Properties]));
    expect(invokes).toEqual({
      [fn('Scaler')[0]]: expect.objectContaining({ MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 }),
      [fn('Retention')[0]]: expect.objectContaining({ MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 3600 }),
    });
  });

  test('the scaler and the retention run outside the VPC; both probes in the isolated subnets with the probe group, in a VPC without NAT or interface endpoints', () => {
    expect(fn('Scaler')[1].Properties.VpcConfig).toBeUndefined();
    // The recording files function in the same subnets, with its own group (NFS to EFS only), not the probe's.
    const files = fn('RecordingFiles')[1].Properties.VpcConfig;
    expect(files.SubnetIds).toEqual(fn('Probe')[1].Properties.VpcConfig.SubnetIds);
    expect(files.SecurityGroupIds.map(text)).toEqual([expect.stringMatching(/^\$\{import:Bbb-example-Network:ExportsOutputFnGetAttRecordingFilesSecurityGroup/)]);
    expect(fn('Retention')[1].Properties.VpcConfig).toBeUndefined();
    expect(fn('RetentionProbe')[1].Properties.VpcConfig).toEqual(fn('Probe')[1].Properties.VpcConfig);
    const vpc = fn('Probe')[1].Properties.VpcConfig;
    expect(vpc.SecurityGroupIds.map(text)).toEqual([expect.stringMatching(/^\$\{import:Bbb-example-Network:ExportsOutputFnGetAttProbeSecurityGroup/)]);
    expect(vpc.SubnetIds.map(text)).toEqual([expect.stringMatching(/Vpcdata(Subnet1)/), expect.stringMatching(/Vpcdata(Subnet2)/)]);
    const net: Record<string, Resource> = templates.Network.toJSON().Resources;
    expect(ofType('AWS::EC2::NatGateway', net)).toEqual([]);
    expect(ofType('AWS::EC2::VPCEndpoint', net).map(([, e]) => e.Properties.VpcEndpointType ?? 'Gateway')).toEqual(['Gateway']);
  });

  test('configured only through the environment the handlers read (dist/environment.json), with no secret value', () => {
    const contract = automationBuild().environment;
    const env = (h: string) => fn(h)[1].Properties.Environment.Variables;
    expect(Object.keys(env('Scaler')).sort()).toEqual(Object.keys(contract.scaler).sort());
    expect(Object.keys(env('Probe')).sort()).toEqual(Object.keys(contract.probe).sort());
    expect(Object.keys(env('RetentionProbe')).sort()).toEqual(Object.keys(contract.probe).sort());
    expect(Object.keys(env('Retention')).sort()).toEqual(Object.keys(contract.retention).sort());
    expect(env('RecordingFiles')).toEqual({ FILES_ROOT: '/mnt/unpublished' });
    expect(Object.keys(env('RecordingFiles')).sort()).toEqual(Object.keys(contract.recordingFiles).sort());
    // M02 (owner-order: 2026-11-18, O-11): the scaler's probe gets the one chat text, the retention probe none.
    expect(env('Probe')).toEqual({ PROBE_DOMAIN: config.domain, PROBE_VPC_CIDR: config.vpcCidr, PROBE_CALLS: 'scaler', PROBE_CHAT_MESSAGE: JSON.stringify(config.maintenance!.chatMessage) });
    expect(env('RetentionProbe')).toEqual({ PROBE_DOMAIN: config.domain, PROBE_VPC_CIDR: config.vpcCidr, PROBE_CALLS: 'retention', PROBE_CHAT_MESSAGE: 'null' });
    const r = env('Retention');
    expect(r).toMatchObject({ STAGE: 'example', DOMAIN: config.domain, METRIC_NAMESPACE: 'BBB/Cluster', PROBE_FUNCTION: { Ref: fn('RetentionProbe')[0] }, FILES_FUNCTION: { Ref: fn('RecordingFiles')[0] }, TOPIC_ARN: { Ref: ofType('AWS::SNS::Topic')[0][0] } });
    expect(text(r.SCALELITE_SECRET_ARN)).toMatch(/^\$\{import:Bbb-example-Data:ExportsOutputRefSecretscaleliteApiSecret/);
    expect(JSON.parse(r.RETENTION_PARAMS)).toEqual({ days: config.bbb.recordingRetentionDays, maxPerRun: config.bbb.recordingRetentionMaxPerRun });
    expect(JSON.parse(r.RETENTION_PARAMS)).toEqual({ days: 30, maxPerRun: 100 });
    const s = env('Scaler');
    expect(s).toMatchObject({ STAGE: 'example', PROJECT: 'scalable-bigbluebutton', DOMAIN: config.domain, HOOK_NAME: 'bbb-drain', LAUNCH_HOOK_NAME: 'bbb-warm-up', METRIC_NAMESPACE: 'BBB/Cluster', PROBE_FUNCTION: { Ref: fn('Probe')[0] } });
    expect(text(s.SCALELITE_SECRET_ARN)).toMatch(/^\$\{import:Bbb-example-Data:ExportsOutputRefSecretscaleliteApiSecret/);
    expect(text(s.BBB_SECRET_ARN)).toMatch(/^\$\{import:Bbb-example-Data:ExportsOutputRefSecretbbbSharedSecret/);
    const example = require('../../config/example.json');
    expect(JSON.parse(s.SCALER_PARAMS)).toEqual({ ...example.scaler, generation: 'g1', minHosts: 1, maxHosts: 3, maintenance: example.maintenance });
    const all = JSON.stringify(templates.Scaler.toJSON());
    expect(all).not.toMatch(/resolve:secretsmanager|SecretString|unsafePlainText/);
  });
});

/** Every writer of a log group the stage key encrypts may use the key, only through CloudWatch Logs. */
const LOG_KEY = { actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [expect.stringMatching(/import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'logs.eu-central-1.amazonaws.com' } } };

describe('scaler: IAM, resource by resource', () => {
  test('scaler role: reads where no resource form exists, writes only on this stage\'s slot groups and only its own tags, one topic, two secrets, the probe', () => {
    const slotGroups = { StringEquals: { 'aws:ResourceTag/project': 'scalable-bigbluebutton', 'aws:ResourceTag/stage': 'example' }, Null: { 'aws:ResourceTag/bbb:slot': 'false' } };
    const groups = 'arn:aws:autoscaling:eu-central-1:123456789012:autoScalingGroup:*:autoScalingGroupName/*';
    const s = statements(roleOf('Scaler'));
    expect(s).toEqual([
      { actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [expect.stringMatching(/^\$\{LogGroupscaler[0-9A-F]+\.Arn\}$/)] },
      LOG_KEY,
      { actions: ['autoscaling:DescribeAutoScalingGroups', 'autoscaling:DescribeWarmPool', 'cloudwatch:GetMetricData', 'ec2:DescribeInstances', 'ec2:DescribeManagedPrefixLists', 'elasticloadbalancing:DescribeTargetHealth'], resources: ['*'] },
      // Landing S1-05b: the entries of the one prefix list of own hosts, read and changed; no other prefix list, no other EC2 write.
      { actions: ['ec2:GetManagedPrefixListEntries', 'ec2:ModifyManagedPrefixList'], resources: [expect.stringMatching(/^\$\{import:Bbb-example-Network:ExportsOutputFnGetAttOwnHostsPrefixListArn[0-9A-F]+\}$/)] },
      { actions: ['autoscaling:CompleteLifecycleAction', 'autoscaling:RecordLifecycleActionHeartbeat', 'autoscaling:SetDesiredCapacity'], resources: [groups], condition: slotGroups },
      { actions: ['autoscaling:CreateOrUpdateTags', 'autoscaling:DeleteTags'], resources: [groups], condition: { ...slotGroups, 'ForAllValues:StringLike': { 'aws:TagKeys': ['bbb:scaler:*'] } } },
      { actions: ['cloudwatch:PutMetricData'], resources: ['*'], condition: { StringEquals: { 'cloudwatch:namespace': 'BBB/Cluster' } } },
      { actions: ['sns:Publish'], resources: [expect.stringMatching(/^\$\{Topic[0-9A-F]+\}$/)] },
      { actions: ['secretsmanager:GetSecretValue'], resources: [expect.stringMatching(/bbbSharedSecret/), expect.stringMatching(/scaleliteApiSecret/)] },
      { actions: ['kms:Decrypt'], resources: [expect.stringMatching(/import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com' } } },
      { actions: ['kms:Decrypt', 'kms:GenerateDataKey*'], resources: [expect.stringMatching(/import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'sns.eu-central-1.amazonaws.com' } } },
      { actions: ['lambda:InvokeFunction'], resources: [`\${${fn('Probe')[0]}.Arn}`] },
    ]);
    // No ECS, Route 53, IAM or EC2 write; nothing else may reach the slot groups.
    expect(JSON.stringify(s)).not.toMatch(/ecs:|route53:|iam:|ec2:(?!DescribeInstances|DescribeManagedPrefixLists|GetManagedPrefixListEntries|ModifyManagedPrefixList)|autoscaling:(Update|Delete(?!Tags)|Terminate|Put|Attach|Detach)|cloudwatch:(?!PutMetricData|GetMetricData|namespace)/);
  });

  test('probe roles: each its log group and the network interface actions of a VPC function, nothing else', () => {
    for (const [name, group] of [['Probe', 'scalerprobe'], ['RetentionProbe', 'scalerretentionprobe']]) {
      expect(statements(roleOf(name))).toEqual([
        { actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [expect.stringMatching(new RegExp(`^\\$\\{LogGroup${group}[0-9A-F]+\\.Arn\\}$`))] },
        LOG_KEY,
        { actions: ['ec2:AssignPrivateIpAddresses', 'ec2:CreateNetworkInterface', 'ec2:DeleteNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeSubnets', 'ec2:UnassignPrivateIpAddresses'], resources: ['*'] },
      ]);
    }
  });

  test('retention role: the metric namespace, the topic, the Scalelite secret and its own probe; no Auto Scaling, ELB, EC2, BigBlueButton secret or scaler probe', () => {
    const s = statements(roleOf('Retention'));
    expect(s).toEqual([
      { actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [expect.stringMatching(/^\$\{LogGroupscalerretention[0-9A-F]+\.Arn\}$/)] },
      LOG_KEY,
      { actions: ['cloudwatch:PutMetricData'], resources: ['*'], condition: { StringEquals: { 'cloudwatch:namespace': 'BBB/Cluster' } } },
      { actions: ['sns:Publish'], resources: [expect.stringMatching(/^\$\{Topic[0-9A-F]+\}$/)] },
      { actions: ['secretsmanager:GetSecretValue'], resources: [expect.stringMatching(/scaleliteApiSecret/)] },
      { actions: ['kms:Decrypt'], resources: [expect.stringMatching(/import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com' } } },
      { actions: ['kms:Decrypt', 'kms:GenerateDataKey*'], resources: [expect.stringMatching(/import:Bbb-example-Data:ExportsOutputFnGetAttKey/)], condition: { StringEquals: { 'kms:ViaService': 'sns.eu-central-1.amazonaws.com' } } },
      { actions: ['lambda:InvokeFunction'], resources: [`\${${fn('RecordingFiles')[0]}.Arn}`, `\${${fn('RetentionProbe')[0]}.Arn}`] },
    ]);
    expect(JSON.stringify(s)).not.toMatch(/autoscaling:|elasticloadbalancing:|ec2:|ecs:|iam:|bbbSharedSecret|cloudwatch:GetMetricData|elasticfilesystem:/);
    // The scaler gets no new right from the retention run: it cannot start the retention probe or the recording files function.
    expect(JSON.stringify(statements(roleOf('Scaler')))).not.toContain(fn('RetentionProbe')[0]);
    expect(JSON.stringify(statements(roleOf('Scaler')))).not.toContain(fn('RecordingFiles')[0]);
  });

  test('the recording files role mounts and writes only through the access point /recordings/unpublished; logs and VPC interfaces, nothing else', () => {
    const s = statements(roleOf('RecordingFiles'));
    const point = (v: any) => text(v);
    expect(s).toEqual([
      { actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [expect.stringMatching(/^\$\{LogGroupscalerrecordingfiles[0-9A-F]+\.Arn\}$/)] },
      LOG_KEY,
      {
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [expect.stringMatching(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttFileSystem[0-9A-F]+Arn/)],
        condition: { StringEquals: { 'elasticfilesystem:AccessPointArn': expect.anything() } },
      },
      { actions: ['ec2:AssignPrivateIpAddresses', 'ec2:CreateNetworkInterface', 'ec2:DeleteNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeSubnets', 'ec2:UnassignPrivateIpAddresses'], resources: ['*'] },
    ]);
    const accessPoint = point(s[2].condition!.StringEquals['elasticfilesystem:AccessPointArn']);
    expect(accessPoint).toMatch(/^arn:aws:elasticfilesystem:eu-central-1:123456789012:access-point\/\$\{import:Bbb-example-Data:ExportsOutputRefFileSystemUnpublishedAccessPoint/);
    // The function mounts exactly that access point, and the Data stack's access point is the one for /recordings/unpublished.
    expect(fn('RecordingFiles')[1].Properties.FileSystemConfigs.map((c: any) => [point(c.Arn), c.LocalMountPath])).toEqual([[accessPoint, '/mnt/unpublished']]);
    const ap = Object.entries(templates.Data.toJSON().Resources as Record<string, Resource>).find(([id]) => accessPoint.includes(`ExportsOutputRef${id}`))!;
    expect(ap[1].Properties.RootDirectory.Path).toBe('/recordings/unpublished');
    // No root access, no other AWS service, no function to call.
    // The stage key only for its own log group (s[1], LOG_KEY).
    expect(JSON.stringify(s.filter((x) => x !== s[1]))).not.toMatch(/ClientRootAccess|lambda:|cloudwatch:|sns:|secretsmanager:|kms:|s3:/);
    // Only the retention run may call it: no resource policy, no schedule, no rule.
    expect(ofType('AWS::Lambda::Permission').map(([, p]) => text(p.Properties.FunctionName))).not.toContain(`\${${fn('RecordingFiles')[0]}.Arn}`);
    expect(JSON.stringify(ofType('AWS::Scheduler::Schedule'))).not.toContain(fn('RecordingFiles')[0]);
    expect(JSON.stringify(ofType('AWS::Events::Rule'))).not.toContain(fn('RecordingFiles')[0]);
    expect(ofType('AWS::IAM::Policy').filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes(`"${fn('RecordingFiles')[0]}"`)).map(([, p]) => p.Properties.Roles[0].Ref)).toEqual([roleOf('Retention')]);
  });

  test('every wildcard resource carries its reason: cdk-nag acknowledgement on the role, checkov skip where it asks', () => {
    for (const name of ['Scaler', 'Probe', 'Retention', 'RetentionProbe', 'RecordingFiles']) {
      const role = roleOf(name);
      const policy = ofType('AWS::IAM::Policy').find(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === role))!;
      const wildcard = policy[1].Properties.PolicyDocument.Statement.some((s: any) => [s.Resource].flat().some((r: any) => typeof r === 'string' && r.includes('*')));
      expect(wildcard).toBe(true);
      expect(JSON.stringify(stacks.Scaler.node.findAll().filter((c) => c.node.path.endsWith(`/${name}Role`)).map((c) => c.node.metadata)))
        .toMatch(/AwsSolutions-IAM5/);
    }
    expect(policyMetaSkips(roleOf('Probe'))).toEqual(['CKV_AWS_111']);
    expect(policyMetaSkips(roleOf('RetentionProbe'))).toEqual(['CKV_AWS_111']);
    expect(policyMetaSkips(roleOf('RecordingFiles'))).toEqual(['CKV_AWS_111']);
    expect(policyMetaSkips(roleOf('Retention'))).toEqual([]);
  });

  test('the schedule role may start the scaler only, and only for this stage\'s schedule group', () => {
    const [role] = ofType('AWS::IAM::Role').find(([id]) => id.startsWith('ScheduleRole'))!;
    expect(resources[role].Properties.AssumeRolePolicyDocument.Statement).toEqual([{
      Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'scheduler.amazonaws.com' },
      Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' }, ArnEquals: { 'aws:SourceArn': { 'Fn::GetAtt': ['ScheduleGroup', 'Arn'] } } },
    }]);
    expect(statements(role)).toEqual([{ actions: ['lambda:InvokeFunction'], resources: [`\${${fn('Scaler')[0]}.Arn}`] }]);
  });

  test('the retention schedule\'s role may start the retention run only, and only for this stage\'s schedule group', () => {
    const [role] = ofType('AWS::IAM::Role').find(([id]) => id.startsWith('RetentionScheduleRole'))!;
    expect(resources[role].Properties.AssumeRolePolicyDocument.Statement).toEqual([{
      Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'scheduler.amazonaws.com' },
      Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' }, ArnEquals: { 'aws:SourceArn': { 'Fn::GetAtt': ['ScheduleGroup', 'Arn'] } } },
    }]);
    expect(statements(role)).toEqual([{ actions: ['lambda:InvokeFunction'], resources: [`\${${fn('Retention')[0]}.Arn}`] }]);
  });
});
function policyMetaSkips(role: string): string[] {
  const [, p] = ofType('AWS::IAM::Policy').find(([, x]) => x.Properties.Roles.some((r: any) => r.Ref === role))!;
  return ((p as any).Metadata?.checkov?.skip ?? []).map((s: any) => s.id);
}

describe('scaler: when it runs', () => {
  test('EventBridge Scheduler every minute: flexible window off, no retry, events older than a minute dropped', () => {
    expect(ofType('AWS::Scheduler::Schedule').map(([id]) => id).sort()).toEqual(['RetentionSchedule', 'Schedule']);
    const schedule = resources.Schedule;
    expect(schedule.Properties).toMatchObject({
      GroupName: 'bbb-example-scaler', ScheduleExpression: 'rate(1 minute)', ScheduleExpressionTimezone: 'UTC', FlexibleTimeWindow: { Mode: 'OFF' }, State: 'ENABLED',
      Target: { Arn: { 'Fn::GetAtt': [fn('Scaler')[0], 'Arn'] }, Input: '{"source":"schedule"}', RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 } },
    });
    expect((schedule as any).DependsOn.sort()).toEqual(['ScheduleGroup', expect.stringMatching(/^ScheduleRoleDefaultPolicy/)].sort());
  });

  test('the retention run every night at 03:15 in the configured time zone, input {"mode":"retention"}, delivery retried within the hour', () => {
    const r = resources.RetentionSchedule;
    expect(r.Properties).toEqual({
      GroupName: 'bbb-example-scaler', Description: 'scalable-bigbluebutton example: the recording retention run, every night',
      ScheduleExpression: 'cron(15 3 * * ? *)', ScheduleExpressionTimezone: 'Europe/Berlin', FlexibleTimeWindow: { Mode: 'OFF' }, State: 'ENABLED',
      Target: {
        Arn: { 'Fn::GetAtt': [fn('Retention')[0], 'Arn'] }, RoleArn: { 'Fn::GetAtt': [expect.stringMatching(/^RetentionScheduleRole/), 'Arn'] },
        Input: '{"mode":"retention"}', RetryPolicy: { MaximumRetryAttempts: 3, MaximumEventAgeInSeconds: 3600 },
      },
    });
    expect(JSON.parse(r.Properties.Target.Input)).toEqual({ mode: 'retention' });
    expect(r.Properties.ScheduleExpressionTimezone).toBe(config.scaler.minHostsSchedule.timeZone);
    expect((r as any).DependsOn).toHaveLength(2);
    expect((r as any).DependsOn).toEqual(expect.arrayContaining(['ScheduleGroup', expect.stringMatching(/^RetentionScheduleRoleDefaultPolicy/)]));
    // Neither the minute schedule nor the lifecycle rule starts the retention run.
    expect(text(resources.Schedule.Properties.Target.Arn)).not.toContain(fn('Retention')[0]);
    expect(JSON.stringify(ofType('AWS::Events::Rule'))).not.toContain(fn('Retention')[0]);
  });

  test('an extra run on each termination and warm-up hook event of this stage\'s slot groups, and on each EC2 start or stop (prefix list of own hosts), no retry', () => {
    const rules = Object.fromEntries(ofType('AWS::Events::Rule').map(([id, r]) => [id.replace(/[0-9A-F]{8}$/, ''), r]));
    expect(Object.keys(rules).sort()).toEqual(['InstanceStateRule', 'LifecycleRule']);
    expect(rules.LifecycleRule.Properties.EventPattern).toEqual({
      source: ['aws.autoscaling'], 'detail-type': ['EC2 Instance-terminate Lifecycle Action', 'EC2 Instance-launch Lifecycle Action'],
      detail: { LifecycleHookName: ['bbb-drain', 'bbb-warm-up'], AutoScalingGroupName: [{ prefix: 'Bbb-example-Media-' }] },
    });
    // Landing S1-05b: an address comes with running and goes with stopping or shutting-down.
    expect(rules.InstanceStateRule.Properties.EventPattern).toEqual({
      source: ['aws.ec2'], 'detail-type': ['EC2 Instance State-change Notification'], detail: { state: ['running', 'stopping', 'shutting-down'] },
    });
    for (const rule of Object.values(rules)) {
      expect(rule.Properties.Targets).toEqual([expect.objectContaining({ Arn: { 'Fn::GetAtt': [fn('Scaler')[0], 'Arn'] }, RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 } })]);
    }
    const permissions = ofType('AWS::Lambda::Permission');
    expect(permissions.map(([, p]) => [p.Properties.Principal, text(p.Properties.FunctionName), text(p.Properties.SourceArn)]).sort()).toEqual(
      ofType('AWS::Events::Rule').map(([id]) => ['events.amazonaws.com', `\${${fn('Scaler')[0]}.Arn}`, `\${${id}.Arn}`]).sort());
  });
});

describe('scaler: notification topic and alarms', () => {
  test('topic with the stage key, TLS only, CloudWatch may publish for this stage\'s alarms (scaler, frontend, data, media); the owner\'s address subscribed', () => {
    const [[topicId, topic]] = ofType('AWS::SNS::Topic');
    expect(text(topic.Properties.KmsMasterKeyId)).toMatch(/import:Bbb-example-Data:ExportsOutputFnGetAttKey/);
    const [[, policy]] = ofType('AWS::SNS::TopicPolicy');
    const st = policy.Properties.PolicyDocument.Statement;
    expect(st).toEqual(expect.arrayContaining([
      expect.objectContaining({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
      expect.objectContaining({ Effect: 'Allow', Principal: { Service: 'cloudwatch.amazonaws.com' }, Action: 'sns:Publish', Resource: { Ref: topicId },
        Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' }, ArnLike: { 'aws:SourceArn': ['scaler', 'frontend', 'data', 'media'].map((f) => `arn:aws:cloudwatch:eu-central-1:123456789012:alarm:bbb-example-${f}-*`) } } }),
    ]));
    expect(st).toHaveLength(2);
    expect(ofType('AWS::SNS::Subscription').map(([, s]) => s.Properties)).toEqual([{ Protocol: 'email', Endpoint: config.alertEmail, TopicArn: { Ref: topicId } }]);
    // The Data stack's key lets CloudWatch encrypt for SNS topics of this account and region only.
    const key = Object.values(templates.Data.toJSON().Resources as Record<string, Resource>).find((r) => r.Type === 'AWS::KMS::Key')!;
    expect(key.Properties.KeyPolicy.Statement).toEqual(expect.arrayContaining([{
      Effect: 'Allow', Principal: { Service: 'cloudwatch.amazonaws.com' }, Action: ['kms:Decrypt', 'kms:GenerateDataKey*'], Resource: '*',
      Condition: { ArnLike: { 'kms:EncryptionContext:aws:sns:topicArn': 'arn:aws:sns:eu-central-1:123456789012:*' } },
    }]));
  });

  test('eleven scaler alarms to the topic: scaler errors, heartbeat missing for 5 minutes, probe errors, probe throttles, a host draining longer than drainNotifyHours, retention errors, retention missing two days, a generation empty, a slot broken, a host too old, the list of own hosts off its target', () => {
    const alarms: Record<string, any> = Object.fromEntries(scalerAlarms().map(([, a]) => [a.Properties.AlarmName, a.Properties]));
    expect(Object.keys(alarms).sort()).toEqual(['bbb-example-scaler-drain-too-long', 'bbb-example-scaler-errors', 'bbb-example-scaler-generation-empty', 'bbb-example-scaler-heartbeat-missing', 'bbb-example-scaler-host-too-old', 'bbb-example-scaler-own-hosts-drift', 'bbb-example-scaler-probe-errors',
      'bbb-example-scaler-probe-throttles', 'bbb-example-scaler-retention-errors', 'bbb-example-scaler-retention-missing', 'bbb-example-scaler-start-failed']);
    // Landing S1-05b: the list differs from the running hosts' addresses in 3 runs in a row; no data is no breach.
    expect(alarms['bbb-example-scaler-own-hosts-drift']).toEqual(expect.objectContaining({
      Namespace: 'BBB/Cluster', MetricName: 'OwnHostsDrift', Statistic: 'Maximum', Period: 60, Threshold: 0, EvaluationPeriods: 3, DatapointsToAlarm: 3,
      ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching', Dimensions: [{ Name: 'Stage', Value: 'example' }],
    }));
    // Rule 10d (owner-order: 2026-11-18, O-9): a host the maintenance windows could not replace; no data is no breach.
    expect(alarms['bbb-example-scaler-host-too-old']).toEqual(expect.objectContaining({
      Namespace: 'BBB/Cluster', MetricName: 'OverdueHosts', Statistic: 'Maximum', Period: 3600, Threshold: 0, EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching', Dimensions: [{ Name: 'Stage', Value: 'example' }],
    }));
    // RetiringHosts at 0 for 3 minutes in a row; missing data (one generation only, or a gap) is no breach.
    // The mail tells the owner what to do, in the words of the config and of the generation guard.
    expect(alarms['bbb-example-scaler-generation-empty'].AlarmDescription)
      .toMatch(/that generation is empty\. Remove it from bbb\.retiring in config\/example\.json and deploy; the generation guard then lets the deploy delete its slots\.$/);
    expect(alarms['bbb-example-scaler-generation-empty']).toEqual(expect.objectContaining({
      Namespace: 'BBB/Cluster', MetricName: 'RetiringHosts', Statistic: 'Maximum', Period: 60, Threshold: 0, EvaluationPeriods: 3, DatapointsToAlarm: 3,
      ComparisonOperator: 'LessThanOrEqualToThreshold', TreatMissingData: 'notBreaching', Dimensions: [{ Name: 'Stage', Value: 'example' }],
    }));
    expect(alarms['bbb-example-scaler-start-failed']).toEqual(expect.objectContaining({
      Namespace: 'BBB/Cluster', MetricName: 'BrokenSlots', Statistic: 'Maximum', Period: 60, Threshold: 0, EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching', Dimensions: [{ Name: 'Stage', Value: 'example' }],
    }));
    expect(alarms['bbb-example-scaler-retention-errors']).toMatchObject({ Namespace: 'AWS/Lambda', MetricName: 'Errors', Statistic: 'Sum', Period: 3600, Threshold: 1, Dimensions: [{ Name: 'FunctionName', Value: { Ref: fn('Retention')[0] } }] });
    expect(alarms['bbb-example-scaler-retention-missing']).toMatchObject({
      Namespace: 'BBB/Cluster', MetricName: 'RecordingsExpired', Statistic: 'SampleCount', Period: 86400, Threshold: 1, EvaluationPeriods: 2, DatapointsToAlarm: 2,
      ComparisonOperator: 'LessThanThreshold', TreatMissingData: 'missing', Dimensions: [{ Name: 'Stage', Value: 'example' }],
    });
    for (const a of Object.values(alarms)) expect(a.AlarmActions).toEqual([{ Ref: ofType('AWS::SNS::Topic')[0][0] }]);
    // The two absence alarms notify on INSUFFICIENT_DATA as well (simulated below); no other alarm does.
    for (const [name, a] of Object.entries(alarms)) {
      expect([name, a.InsufficientDataActions]).toEqual([name, ABSENCE.includes(name) ? [{ Ref: ofType('AWS::SNS::Topic')[0][0] }] : undefined]);
    }
    expect(alarms['bbb-example-scaler-errors']).toMatchObject({ Namespace: 'AWS/Lambda', MetricName: 'Errors', Statistic: 'Sum', Period: 300, Threshold: 1, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanOrEqualToThreshold', Dimensions: [{ Name: 'FunctionName', Value: { Ref: fn('Scaler')[0] } }] });
    expect(alarms['bbb-example-scaler-heartbeat-missing']).toMatchObject({
      Namespace: 'BBB/Cluster', MetricName: 'ScalerHeartbeat', Statistic: 'SampleCount', Period: 60, Threshold: 1, EvaluationPeriods: 5, DatapointsToAlarm: 5,
      ComparisonOperator: 'LessThanThreshold', TreatMissingData: 'missing', Dimensions: [{ Name: 'Stage', Value: 'example' }],
    });
    expect(alarms['bbb-example-scaler-probe-errors']).toMatchObject({ MetricName: 'Errors', Threshold: 5, Period: 300, Dimensions: [{ Name: 'FunctionName', Value: { Ref: fn('Probe')[0] } }] });
    // Throttles are not Errors; 3 in 5 minutes, no data is fine.
    expect(alarms['bbb-example-scaler-probe-throttles']).toEqual(expect.objectContaining({ Namespace: 'AWS/Lambda', MetricName: 'Throttles', Statistic: 'Sum', Period: 300, Threshold: 3, EvaluationPeriods: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold', TreatMissingData: 'notBreaching', Dimensions: [{ Name: 'FunctionName', Value: { Ref: fn('Probe')[0] } }] }));
    expect(alarms['bbb-example-scaler-drain-too-long']).toMatchObject({ Namespace: 'BBB/Cluster', MetricName: 'DrainHours', Statistic: 'Maximum', Threshold: config.scaler.drainNotifyHours, ComparisonOperator: 'GreaterThanThreshold' });
  });

  /**
   * Seen in a proof run: heartbeat-missing went to ALARM at creation, before the first scaler run, and mailed the
   * owner at each deploy. A small model of CloudWatch's evaluation (CloudWatch User Guide, "Configuring how CloudWatch
   * alarms treat missing data": evaluation range of N + 2 periods, real points first, missing ones filled by
   * TreatMissingData, all missing with "missing" is INSUFFICIENT_DATA, with "ignore" the state stays) runs the
   * synthesized properties of both absence alarms: no notification at creation, one when the run stops after it ran.
   * shortcut: a model of the documented rules, not CloudWatch itself; a proof run reads the real alarm history.
   */
  // Landing S1-06g: recording-scan-missing of recording.offHost is the same kind of alarm, on StaleRecordings of the scan.
  const offHost = (() => {
    const { stage, ...raw } = JSON.parse(JSON.stringify(config));
    raw.recording = { offHost: true };
    return Template.fromStack(buildApp(new App({ context: require('../cdk.json').context, analyticsReporting: true }), parseConfig(stage, raw)).Scaler).toJSON().Resources as Record<string, Resource>;
  })();
  test.each([...ABSENCE, 'bbb-example-scaler-recording-scan-missing'])('%s: silent at creation and while it runs, notifies when the run stops', (name) => {
    const a = [...ofType('AWS::CloudWatch::Alarm'), ...ofType('AWS::CloudWatch::Alarm', offHost)].map(([, x]) => x.Properties).find((p) => p.AlarmName === name)!;
    const notifies = (state: string) => (state === 'ALARM' ? a.AlarmActions : state === 'INSUFFICIENT_DATA' ? a.InsufficientDataActions : a.OKActions)?.length > 0;
    const breaches = (v: number) => (a.ComparisonOperator === 'LessThanThreshold' ? v < a.Threshold : (() => { throw new Error(a.ComparisonOperator); })());
    /** The notifications over a series of periods (a SampleCount, or null without a data point), from the new alarm's state. */
    const run = (series: (number | null)[]) => {
      let state = 'INSUFFICIENT_DATA';
      const sent: string[] = [];
      for (let t = 1; t <= series.length; t += 1) {
        const range = series.slice(Math.max(0, t - a.EvaluationPeriods - 2), t);
        const real = range.filter((v): v is number => v !== null);
        let next: string;
        if (real.length >= a.EvaluationPeriods) next = real.slice(-a.EvaluationPeriods).filter(breaches).length >= a.DatapointsToAlarm ? 'ALARM' : 'OK';
        else if (real.length === 0 && a.TreatMissingData === 'missing') next = 'INSUFFICIENT_DATA';
        else if (real.length === 0 && a.TreatMissingData === 'ignore') next = state;
        else {
          const filled = range.slice(-a.EvaluationPeriods).map((v) => (v !== null ? breaches(v) : a.TreatMissingData === 'breaching' ? true : a.TreatMissingData === 'notBreaching' ? false : null));
          next = filled.filter((b) => b === true).length >= a.DatapointsToAlarm ? 'ALARM' : 'OK';
        }
        if (next !== state && notifies(next)) sent.push(`${t}:${next}`);
        state = next;
      }
      return sent;
    };
    const none = (n: number) => Array<null>(n).fill(null);
    const runs = (n: number) => Array<number>(n).fill(1);
    // Created before the first run: the first periods have no data point (3 minutes in a proof run), then it runs.
    expect(run([...none(a.EvaluationPeriods + 3), ...runs(20)])).toEqual([]);
    // Runs, then stops for good: notified once, after the evaluation range holds no data point.
    expect(run([...runs(20), ...none(20)])).toEqual([`${20 + a.EvaluationPeriods + 2}:INSUFFICIENT_DATA`]);
    // Known limit: a scaler that never ran at all stays silent here (no data ever; a new alarm is INSUFFICIENT_DATA already).
    // A run that starts and fails still reaches the errors alarm (AWS/Lambda Errors); only a schedule that never fires
    // is unseen until the first run. The price of a deploy without a false alarm.
    expect(run(none(40))).toEqual([]);
  });
});

describe('scaler: logs, tags, order', () => {
  test('one log group per function, logRetentionDays, the stage key', () => {
    const groups = ofType('AWS::Logs::LogGroup').map(([, g]) => g.Properties);
    expect(groups.map((g) => g.LogGroupName).sort()).toEqual(['/bbb/example/scaler', '/bbb/example/scaler-probe', '/bbb/example/scaler-recording-files', '/bbb/example/scaler-retention', '/bbb/example/scaler-retention-probe']);
    for (const g of groups) {
      expect(g.RetentionInDays).toBe(config.logRetentionDays);
      expect(text(g.KmsKeyId)).toMatch(/Key/);
    }
  });

  test('project, stage and owner on every resource that takes tags', () => {
    const taggable = Object.values(resources).filter((r) => r.Properties?.Tags !== undefined);
    expect(taggable.length).toBeGreaterThanOrEqual(12);
    for (const r of taggable) {
      const tags = Array.isArray(r.Properties.Tags) ? Object.fromEntries(r.Properties.Tags.map((t: any) => [t.Key, t.Value])) : r.Properties.Tags;
      expect([r.Type, tags]).toEqual([r.Type, expect.objectContaining({ project: 'scalable-bigbluebutton', stage: 'example', owner: config.tags.owner })]);
    }
    // These types take no tags in CloudFormation: the stack tags reach whatever AWS can tag.
    const untagged = [...new Set(Object.values(resources).filter((r) => r.Properties?.Tags === undefined).map((r) => r.Type))].sort();
    expect(untagged).toEqual(['AWS::CDK::Metadata', 'AWS::CloudWatch::Dashboard', 'AWS::IAM::Policy', 'AWS::Lambda::EventInvokeConfig', 'AWS::Lambda::Permission', 'AWS::SNS::Subscription', 'AWS::SNS::TopicPolicy', 'AWS::Scheduler::Schedule']);
  });

  test('deployed after Network, Data, Cluster, Frontend and Media; nothing depends on it', () => {
    expect(stacks.Scaler.dependencies.map((s) => s.stackName).sort()).toEqual(['Bbb-example-Cluster', 'Bbb-example-Data', 'Bbb-example-Frontend', 'Bbb-example-Media', 'Bbb-example-Network']);
    for (const [layer, s] of Object.entries(stacks)) if (layer !== 'Scaler') expect(s.dependencies).not.toContain(stacks.Scaler);
    // No import of a generation from Media: a generation change must not wait on an export the Scaler stack holds.
    // Only the TURN NLB's and target groups' full names and the TURN group's name (the alarms and the dashboard).
    expect([...new Set(JSON.stringify(templates.Scaler.toJSON()).match(/Bbb-example-Media:[\w]+/g))].sort())
      .toEqual([expect.stringMatching(/^Bbb-example-Media:ExportsOutputFnGetAttTurnLoadBalancer\w+LoadBalancerFullName/), expect.stringMatching(/^Bbb-example-Media:ExportsOutputFnGetAttTurnTcpTargets\w+TargetGroupFullName/),
        expect.stringMatching(/^Bbb-example-Media:ExportsOutputFnGetAttTurnUdpTargets\w+TargetGroupFullName/), expect.stringMatching(/^Bbb-example-Media:ExportsOutputRefTurnAutoScalingGroup\w+$/)]);
  });

  // "without recording" is recording off and bbb.recordingsDeleted set; recording off alone keeps them.
  test('without recording, no retention run: no function, probe, schedule, role or alarm of it, and the scaler unchanged', () => {
    const off = { ...config, bbb: { ...config.bbb, recording: false, recordingsDeleted: true } };
    const offApp = new App({ context: require('../cdk.json').context });
    const r: Record<string, Resource> = Template.fromStack(buildApp(offApp, off).Scaler).toJSON().Resources;
    expect(ofType('AWS::Lambda::Function', r).map(([, f]) => f.Properties.Handler).sort()).toEqual(['index.probe', 'index.scaler']);
    expect(Object.keys(r).filter((id) => id.startsWith('Retention') || id.startsWith('RecordingFiles'))).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/index\.retention|index\.recordingFiles|PROBE_CALLS":"retention|scaler-retention|scaler-recording-files|elasticfilesystem|"mode/);
    expect(ofType('AWS::Scheduler::Schedule', r)).toHaveLength(1);
    expect(scalerAlarms(r)).toHaveLength(9);
    // The scaler's own resources are the same with and without recording.
    const scalerOf = (x: Record<string, Resource>) => JSON.stringify(Object.entries(x).filter(([id]) => !/[Rr]etention|[Rr]ecordingfiles|RecordingFiles|CDKMetadata/.test(id)).map(([id, v]) => [id, v.Type]));
    expect(scalerOf(r)).toBe(scalerOf(resources));
  });

  // regression: F1-D1 (stage test1, 2026-11-23). OverdueHosts is written only with a maintenance block; an alarm on it
  // without one watches nothing and made test1 count 27 alarms where 26 were documented.
  test('without a maintenance block no host-too-old alarm, and every other scaler alarm as with it', () => {
    const { stage, maintenance, ...raw } = JSON.parse(JSON.stringify(config));
    expect(maintenance).toBeDefined();
    const r: Record<string, Resource> = Template.fromStack(buildApp(new App({ context: require('../cdk.json').context }), parseConfig(stage, raw)).Scaler).toJSON().Resources;
    const names = (x: Record<string, Resource>) => scalerAlarms(x).map(([, a]) => a.Properties.AlarmName).sort();
    expect(names(resources)).toContain('bbb-example-scaler-host-too-old');
    expect(names(r)).toEqual(names(resources).filter((n) => n !== 'bbb-example-scaler-host-too-old'));
    expect(JSON.stringify(r)).not.toMatch(/OverdueHosts|host-too-old/);
  });

  test('synth stops when the functions\' environment and the handlers\' contract drift apart', () => {
    const contract = automationBuild().environment.scaler;
    expect(() => checkEnvironment('scaler', fn('Scaler')[1].Properties.Environment.Variables, contract)).not.toThrow();
    expect(() => checkEnvironment('scaler', fn('Scaler')[1].Properties.Environment.Variables, { ...contract, NEW_SETTING: 'read by the handler, not set by CDK' }))
      .toThrow(/scaler function: environment .* differs from what the handler reads: .*NEW_SETTING/);
  });
});

// Landing S1-06h (S1-06g-verify, section 6): the alarm table lacked the six alarms of recording.offHost, and "Missing
// data" named two of the three absence alarms.
describe('scaler: the alarms in cdk/README.md', () => {
  const { stage, ...raw } = JSON.parse(JSON.stringify(config));
  raw.recording = { offHost: true };
  const offHost: Record<string, Resource> = Template.fromStack(buildApp(new App({ context: require('../cdk.json').context }), parseConfig(stage, raw)).Scaler).toJSON().Resources;
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const short = (name: string) => name.replace(/^bbb-example-/, '');

  test('with recording.offHost every scaler alarm has a row of the table, absence alarms with Mail INSUFFICIENT_DATA, and "Missing data" names each', () => {
    const table = /^\| Alarm \| Mails when \|[^\n]*\n([\s\S]*?)\n\n/m.exec(readme)?.[1] ?? '';
    const rows = Object.fromEntries([...table.matchAll(/^\| `([a-z0-9<>-]+)` \|.*\| ([A-Z_]+) \|$/gm)].map((m) => [m[1], m[2]]));
    const names = scalerAlarms(offHost).map(([, a]) => short(a.Properties.AlarmName));
    expect(names.filter((n) => !(n in rows))).toEqual([]);
    expect(names.length - scalerAlarms().length).toBe(7);
    expect(readme.replace(/\s+/g, ' ')).toContain('with `recording.offHost` seven more (the `scaler-recording-*` rows)');
    const absence = scalerAlarms(offHost).filter(([, a]) => a.Properties.InsufficientDataActions).map(([, a]) => short(a.Properties.AlarmName));
    expect(absence.sort()).toEqual(['scaler-heartbeat-missing', 'scaler-recording-scan-missing', 'scaler-retention-missing']);
    const missing = (/^Missing data\. ([\s\S]*?) mail as `INSUFFICIENT_DATA`/m.exec(readme)?.[1] ?? '').replace(/\s+/g, ' ');
    for (const n of names) {
      expect([n, rows[n]]).toEqual([n, absence.includes(n) ? 'INSUFFICIENT_DATA' : 'ALARM']);
      expect([n, missing.includes(`\`${n}\``)]).toEqual([n, absence.includes(n)]);
    }
  });

  // Landing S1-06i (S1-06h-verify, bad news 7): the READMEs and the acceptance example said 27 alarms after landing
  // S1-05b added the 28th; the test above checked only the six of recording.offHost.
  test('the alarm count of the example stage, its scaler share and alarm metrics in cdk/README.md, README.md and acceptance/config/example.json are the synth\'s', () => {
    const all = Object.values(templates).flatMap((t) => ofType('AWS::CloudWatch::Alarm', t.toJSON().Resources));
    const n = all.length;
    const metrics = all.reduce((sum, [, a]) => sum + (a.Properties.Metrics ? a.Properties.Metrics.filter((m: any) => m.MetricStat).length : 1), 0);
    const flat = (s: string) => s.replace(/\s+/g, ' ');
    expect(flat(readme)).toContain(`The example stage has ${n} alarms: ${scalerAlarms().length} of the scaler,`);
    expect(flat(readme)).toContain(`A stage without a \`maintenance\` block has ${n - 1},`);
    const root = flat(fs.readFileSync(path.join(__dirname, '..', '..', 'README.md'), 'utf8'));
    expect(root).toContain(`| ${n} alarms (${metrics} alarm metrics at 0.10) and the dashboard \`bbb-<stage>\` (3.00) | ${(metrics * 0.1 + 3).toFixed(2)} |`);
    expect(root).toContain(`${n} CloudWatch alarms (example stage; ${n - 1} without a \`maintenance\` block)`);
    expect(require('../../acceptance/config/example.json').observability.alarmCount).toBe(n);
  });
});

/** Cdk/README.md names the reserved Lambda concurrency of the app and the account limit it needs. */
describe('scaler: reserved concurrency in cdk/README.md', () => {
  /** Lambda keeps this much of an account's concurrency unreserved (AWS Lambda quotas). */
  const UNRESERVED = 100;
  const reserved = (built: Record<Layer, unknown>) => Object.values(built).flatMap((s) => Object.values(Template.fromStack(s as never).toJSON().Resources as Record<string, Resource>))
    .filter((r) => r.Type === 'AWS::Lambda::Function').reduce((sum, r) => sum + (r.Properties.ReservedConcurrentExecutions ?? 0), 0);
  // Recording off alone keeps the recording parts until bbb.recordingsDeleted; only both remove them.
  const variant = (bbb: Record<string, unknown>) => {
    const { stage, ...raw } = JSON.parse(JSON.stringify(config));
    Object.assign(raw.bbb, bbb);
    return buildApp(new App({ context: require('../cdk.json').context, analyticsReporting: true }), parseConfig(stage, raw));
  };
  const off = variant({ recording: false, recordingsDeleted: true });
  const notDeleted = variant({ recording: false });

  test('the README\'s numbers are the sum of the synthesized functions\' reserved concurrency, with and without the recording parts', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8').replace(/\s+/g, ' ');
    const [, withRec, without] = /reserves (\d+) concurrent Lambda executions while a generation records or `bbb\.recordingsDeleted` is false \((\d+) otherwise\)/.exec(readme) ?? [];
    const [, limitWith, limitWithout] = /account limit below (\d+) \((\d+) otherwise\) refuses the deploy/.exec(readme) ?? [];
    const sums = { on: reserved(stacks), off: reserved(off), notDeleted: reserved(notDeleted) };
    expect(sums.on).toBeGreaterThan(sums.off);
    expect(sums.notDeleted).toBe(sums.on);
    expect([withRec, without, limitWith, limitWithout].map(Number)).toEqual([sums.on, sums.off, sums.on + UNRESERVED, sums.off + UNRESERVED]);
  });

  test('recording.offHost adds what the README says: the recording hand-off and the hand-off files function, 1 each, the start function 5', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8').replace(/\s+/g, ' ');
    const [, more, total, limit] = /`recording\.offHost` adds (\d+) more \(the recording hand-off and hand-off files functions, 1 each, and the recording start function, 5\): (\d+), and an account limit of at least (\d+)\./.exec(readme) ?? [];
    const { stage, ...raw } = JSON.parse(JSON.stringify(config));
    raw.recording = { offHost: true };
    const on = reserved(buildApp(new App({ context: require('../cdk.json').context, analyticsReporting: true }), parseConfig(stage, raw)));
    expect(Number(more)).toBe(on - reserved(stacks));
    expect([Number(total), Number(limit)]).toEqual([on, on + UNRESERVED]);
    // Landing S1-06g (S1-06f-verify, bad news 6): the sentence on the limit that refuses the deploy names the flag's case too.
    expect(readme).toMatch(new RegExp(`account limit below \\d+ \\(\\d+ otherwise\\) refuses the deploy, and with \`recording\\.offHost\` one below ${on + UNRESERVED};`));
    const root = fs.readFileSync(path.join(__dirname, '..', '..', 'README.md'), 'utf8').replace(/\s+/g, ' ');
    expect(root).toContain(`reserves ${reserved(stacks)} concurrent executions (${on} with \`recording.offHost\`)`);
    expect(root).toContain(`at least ${reserved(stacks) + UNRESERVED} (${on + UNRESERVED} with \`recording.offHost\`)`);
  });
});

describe('scaler: environment size', () => {
  // owner-order: 2026-11-16
  const bounds = loadConfig('bounds', `${CONFIG_DIR}/valid`, `${CONFIG_DIR}/valid/generations.lock.json`);

  test('20 windows over all days, the schema maximum, keep SCALER_PARAMS below its share of the 4 KB environment', () => {
    const s = buildApp(new App({ context: require('../cdk.json').context, analyticsReporting: true }), bounds).Scaler;
    const [, f] = fn('Scaler', Template.fromStack(s).toJSON().Resources);
    const params: string = f.Properties.Environment.Variables.SCALER_PARAMS;
    expect(bounds.scaler.minHostsSchedule.windows).toHaveLength(20);
    expect(bounds.maintenance?.windows).toHaveLength(7);
    expect(Buffer.byteLength(params)).toBeLessThanOrEqual(SCALER_PARAMS_MAX_BYTES);
  });

  test('synth stops when SCALER_PARAMS would exceed it (50 windows, the old schema maximum)', () => {
    const windows = Array.from({ length: 50 }, () => bounds.scaler.minHostsSchedule.windows[0]);
    const big = { ...bounds, scaler: { ...bounds.scaler, minHostsSchedule: { ...bounds.scaler.minHostsSchedule, windows } } };
    expect(() => buildApp(new App({ context: require('../cdk.json').context, analyticsReporting: true }), big))
      .toThrow(/SCALER_PARAMS of the scaler function takes \d+ bytes, more than 3072/);
  });
});
