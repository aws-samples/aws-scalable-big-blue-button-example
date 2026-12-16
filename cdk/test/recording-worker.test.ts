import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp, Layer } from '../lib/app';
import { CONFIG_DIR, loadConfig, parseConfig, RECORDING_WORKER_DEFAULT } from '../lib/config';
import { HANDOFF_TIMEOUT, MAX_RECEIVES, QUEUE_VISIBILITY, SPOOL_MOUNT, START_CONCURRENCY, WORKER_CONTAINER, WORKER_SCRIPT } from '../lib/recording-worker';
import { upstreamFile } from '../lib/upstream-image';

/**
 * The recording worker off the hosts (recording.offHost, landing S1-06c): the Fargate task definition, the FIFO queue
 * and its dead-letter queue, the three functions with their rights statement by statement, the rules, the security
 * groups and the alarm. Without the flag none of it exists.
 * owner-order: 2026-11-24 (S1 landing plan approved by the owner, landing S1-06c; glue code S1-O5)
 */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
type Resource = { Type: string; Properties: any; DependsOn?: string[] };
type T = { Resources: Record<string, Resource> };
const all = (t: T, type: string): [string, Resource][] => Object.entries(t.Resources).filter(([, r]) => r.Type === type);
const one = (t: T, type: string, re: RegExp): [string, Resource] => {
  const hits = all(t, type).filter(([id]) => re.test(id));
  expect(hits.map(([id]) => id)).toHaveLength(1);
  return hits[0];
};
/** The statements of the inline policies of the role whose logical id matches. */
const statements = (t: T, role: RegExp) => all(t, 'AWS::IAM::Policy').filter(([, p]) => p.Properties.Roles.some((r: { Ref: string }) => role.test(r.Ref)))
  .flatMap(([, p]) => p.Properties.PolicyDocument.Statement);

function build(change: (raw: Record<string, any>) => void): Record<Layer, T> {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const stacks = buildApp(newApp(), parseConfig(stage, raw));
  return Object.fromEntries(Object.entries(stacks).map(([l, s]) => [l, Template.fromStack(s).toJSON()])) as Record<Layer, T>;
}

const on = build((r) => { r.recording = { offHost: true }; });
const media = on.Media;
const [taskId, task] = one(media, 'AWS::ECS::TaskDefinition', /^RecordingWorkerTaskDefinition/);
const [handoffId, handoff] = one(media, 'AWS::Lambda::Function', /^RecordingWorkerRecordingHandoff[0-9A-F]{8}$/);
const [startId, start] = one(media, 'AWS::Lambda::Function', /^RecordingWorkerRecordingStart[0-9A-F]{8}$/);
const [filesId, files] = one(media, 'AWS::Lambda::Function', /^RecordingWorkerHandoffFiles[0-9A-F]{8}$/);
const [queueId, queue] = one(media, 'AWS::SQS::Queue', /^RecordingWorkerQueue/);
const [deadId, dead] = one(media, 'AWS::SQS::Queue', /^RecordingWorkerDeadLetterQueue/);
const container = (name: string) => task.Properties.ContainerDefinitions.find((c: { Name: string }) => c.Name === name);

describe('recording worker: only with recording.offHost', () => {
  test('the example has no worker, no queue, no worker group and no dead-letter alarm', () => {
    const off = build(() => undefined);
    const has = (t: T, re: RegExp) => Object.keys(t.Resources).some((id) => re.test(id));
    expect(has(off.Media, /^RecordingWorker/)).toBe(false);
    expect(all(off.Media, 'AWS::SQS::Queue')).toEqual([]);
    expect(has(off.Network, /^(RecordingWorker|HandoffFiles)SecurityGroup/)).toBe(false);
    expect(has(off.Scaler, /^RecordingDeadLetters/)).toBe(false);
    expect(has(on.Scaler, /^RecordingDeadLetters/)).toBe(true);
    expect(has(off.Scaler, /^RecordingQueuedStale/)).toBe(false);
    expect(has(on.Scaler, /^RecordingQueuedStale/)).toBe(true);
    expect(has(off.Scaler, /^RecordingScanMissing/)).toBe(false);
  });
});

describe('recording worker: the task definition', () => {
  test('Fargate, x86_64, the default size and the bbb-recordings image of the generation\'s set with our entry point', () => {
    expect(task.Properties).toMatchObject({
      Family: 'bbb-example-recording-worker', NetworkMode: 'awsvpc', RequiresCompatibilities: ['FARGATE'],
      Cpu: String(RECORDING_WORKER_DEFAULT.cpu), Memory: String(RECORDING_WORKER_DEFAULT.memoryMiB),
      EphemeralStorage: { SizeInGiB: RECORDING_WORKER_DEFAULT.storageGiB }, RuntimePlatform: { CpuArchitecture: 'X86_64', OperatingSystemFamily: 'LINUX' },
    });
    const w = container(WORKER_CONTAINER);
    expect(w.EntryPoint).toEqual(['ruby', '-e', fs.readFileSync(WORKER_SCRIPT, 'utf8')]);
    expect(JSON.stringify(w.Image)).toMatch(/bbb-docker-recordings.*@sha256:b370d54f/);
    expect(w.Essential).toBe(true);
    expect(w.DependsOn).toEqual([{ ContainerName: 'redis', Condition: 'HEALTHY' }]);
    expect(w.PortMappings ?? []).toEqual([]);
  });

  test('config/valid/recording-offhost.json sets the size', () => {
    const t = Template.fromStack(buildApp(newApp(), loadConfig('recording-offhost', path.join(CONFIG_DIR, 'valid'))).Media).toJSON() as T;
    expect(one(t, 'AWS::ECS::TaskDefinition', /^RecordingWorkerTaskDefinition/)[1].Properties).toMatchObject({ Cpu: '4096', Memory: '8192', EphemeralStorage: { SizeInGiB: 100 } });
  });

  test('its environment holds no secret: Scalelite\'s name, the post-publish hook and its pinned SHA-256', () => {
    const w = container(WORKER_CONTAINER);
    const hook = upstreamFile('scalelite-post-publish');
    expect(Object.fromEntries(w.Environment.map((e: { Name: string; Value: string }) => [e.Name, e.Value]))).toEqual({
      PLAYBACK_HOST: `scalelite.${loadConfig('example', CONFIG_DIR).domain}`,
      SCALELITE_POST_PUBLISH: hook.toString('utf8'),
      SCALELITE_POST_PUBLISH_SHA256: createHash('sha256').update(hook).digest('hex'),
    });
    for (const c of task.Properties.ContainerDefinitions) expect(c.Secrets).toBeUndefined();
  });

  test('Valkey of the same set beside it, on 127.0.0.1 only, without persistence', () => {
    const r = container('redis');
    expect(r.Command).toEqual(['valkey-server', '--bind', '127.0.0.1', '--protected-mode', 'yes', '--save', '', '--appendonly', 'no']);
    expect(JSON.stringify(r.Image)).toMatch(/valkey/);
    expect(r.HealthCheck.Command).toEqual(['CMD', 'valkey-cli', '-h', '127.0.0.1', 'ping']);
  });

  test('two EFS volumes through their access points with TLS and IAM, mounted only in the worker', () => {
    const volumes = task.Properties.Volumes.map((v: any) => [v.Name, v.EFSVolumeConfiguration.TransitEncryption, v.EFSVolumeConfiguration.AuthorizationConfig.IAM, JSON.stringify(v.EFSVolumeConfiguration.AuthorizationConfig.AccessPointId)]);
    expect(volumes.map((v: string[]) => v.slice(0, 3))).toEqual([['handoff', 'ENABLED', 'ENABLED'], ['spool', 'ENABLED', 'ENABLED']]);
    expect(volumes[0][3]).toMatch(/HandoffAccessPoint/);
    expect(volumes[1][3]).toMatch(/SpoolAccessPoint/);
    expect(container(WORKER_CONTAINER).MountPoints).toEqual([
      { SourceVolume: 'handoff', ContainerPath: '/mnt/handoff', ReadOnly: false },
      { SourceVolume: 'spool', ContainerPath: SPOOL_MOUNT, ReadOnly: false },
    ]);
    expect(container('redis').MountPoints).toBeUndefined();
  });

  test('task role: mount and write through the two access points, nothing else', () => {
    const s = statements(media, /^RecordingWorkerTaskRole/);
    expect(s).toHaveLength(2);
    for (const [st, point] of s.map((x: any, i: number) => [x, ['HandoffAccessPoint', 'SpoolAccessPoint'][i]])) {
      expect(st.Action).toEqual(['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite']);
      expect(JSON.stringify(st.Resource)).toMatch(/FileSystem/);
      expect(JSON.stringify(st.Condition.StringEquals['elasticfilesystem:AccessPointArn'])).toMatch(new RegExp(point));
    }
  });

  test('execution role: pulls only bbb-recordings and redis of the set, logs under the stage key', () => {
    const s = statements(media, /^RecordingWorkerExecutionRole/);
    const text = JSON.stringify(s);
    expect(text).toMatch(/bbb-docker-recordings|bbb-recordings/);
    expect(text).not.toMatch(/bbb-web|greenlight|scalelite/);
    expect(s.some((x: any) => [x.Action].flat().includes('kms:Decrypt') && x.Condition?.StringEquals?.['kms:ViaService'])).toBe(true);
  });
});

describe('recording worker: queues and functions', () => {
  test('a FIFO queue with its FIFO dead-letter queue after MAX_RECEIVES, TLS only, encrypted', () => {
    expect(queue.Properties).toMatchObject({ QueueName: 'bbb-example-recordings.fifo', FifoQueue: true, SqsManagedSseEnabled: true, VisibilityTimeout: QUEUE_VISIBILITY.toSeconds(), MessageRetentionPeriod: 1209600 });
    // 5 (at least 5, as Lambda advises; landing S1-06f), as automation src/recording-handoff.ts MAX_RECEIVES and
    // terraform/modules/media/recording-worker.tf say.
    expect(MAX_RECEIVES).toBe(5);
    expect(queue.Properties.RedrivePolicy).toEqual({ deadLetterTargetArn: { 'Fn::GetAtt': [deadId, 'Arn'] }, maxReceiveCount: 5 });
    expect(dead.Properties).toMatchObject({ QueueName: 'bbb-example-recording-dead-letters.fifo', FifoQueue: true, SqsManagedSseEnabled: true });
    expect(queue.Properties.ContentBasedDeduplication).toBeUndefined();
    for (const [, p] of all(media, 'AWS::SQS::QueuePolicy')) {
      expect(p.Properties.PolicyDocument.Statement).toEqual([expect.objectContaining({ Effect: 'Deny', Action: 'sqs:*', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]);
    }
    expect(all(media, 'AWS::SQS::QueuePolicy')).toHaveLength(2);
  });

  test('three functions: hand-off and files one run at a time, the start function 5 (landing S1-06f), the automation zip, their own log group', () => {
    expect(START_CONCURRENCY).toBe(5);
    for (const [f, handler, reserved] of [[handoff, 'index.recordingHandoff', 1], [start, 'index.recordingHandoff', 5], [files, 'index.handoffFiles', 1]] as const) {
      expect(f.Properties).toMatchObject({ Handler: handler, Runtime: 'nodejs24.x', Architectures: ['arm64'], ReservedConcurrentExecutions: reserved, Timeout: HANDOFF_TIMEOUT.toSeconds() });
    }
    expect(new Set([handoff, start, files].map((f) => JSON.stringify(f.Properties.LoggingConfig.LogGroup))).size).toBe(3);
    expect(handoff.Properties.VpcConfig).toBeUndefined();
    expect(start.Properties.VpcConfig).toBeUndefined();
    expect(files.Properties.VpcConfig.SubnetIds.length).toBe(2);
    expect(JSON.stringify(files.Properties.VpcConfig.SecurityGroupIds)).toMatch(/HandoffFilesSecurityGroup/);
    expect(files.Properties.FileSystemConfigs).toEqual([{ Arn: expect.anything(), LocalMountPath: '/mnt/handoff' }]);
    expect(JSON.stringify(files.Properties.FileSystemConfigs[0].Arn)).toMatch(/HandoffAccessPoint/);
    expect(files.Properties.Environment.Variables).toEqual({ HANDOFF_ROOT: '/mnt/handoff' });
    expect(Object.keys(handoff.Properties.Environment.Variables).sort()).toEqual(['CLUSTER_ARN', 'DEAD_LETTER_URL', 'FILES_FUNCTION', 'METRIC_NAMESPACE', 'QUEUE_URL', 'SECURITY_GROUP', 'STAGE', 'SUBNETS', 'TASK_DEFINITION_ARN']);
    expect(handoff.Properties.Environment.Variables).toMatchObject({ TASK_DEFINITION_ARN: { Ref: taskId }, STAGE: 'example', METRIC_NAMESPACE: 'BBB/Cluster' });
    expect(start.Properties.Environment).toEqual(handoff.Properties.Environment);
  });

  test('recording hand-off role, statement by statement: the two queues, the files function, StaleRecordings; no ECS (landing S1-06f)', () => {
    const s = statements(media, /^RecordingWorkerRecordingHandoffRole/);
    const by = (action: string) => s.filter((x: any) => [x.Action].flat().includes(action));
    expect(s.flatMap((x: any) => [x.Action].flat()).sort()).toEqual([
      'cloudwatch:PutMetricData', 'kms:Decrypt', 'kms:GenerateDataKey', 'lambda:InvokeFunction', 'logs:CreateLogStream', 'logs:PutLogEvents', 'sqs:SendMessage',
    ]);
    const [send] = by('sqs:SendMessage');
    expect(send.Resource).toEqual([{ 'Fn::GetAtt': [deadId, 'Arn'] }, { 'Fn::GetAtt': [queueId, 'Arn'] }]);
    expect(by('lambda:InvokeFunction')[0].Resource).toEqual({ 'Fn::GetAtt': [filesId, 'Arn'] });
    const [metric] = by('cloudwatch:PutMetricData');
    expect([metric.Resource, metric.Condition]).toEqual(['*', { StringEquals: { 'cloudwatch:namespace': 'BBB/Cluster' } }]);
    expect(s.filter((x: any) => JSON.stringify(x.Resource) === '"*"').map((x: any) => x.Action)).toEqual(['cloudwatch:PutMetricData']);
  });

  test('recording start role, statement by statement: RunTask only on the worker on this cluster, PassRole only on its two roles', () => {
    const s = statements(media, /^RecordingWorkerRecordingStartRole/);
    const by = (action: string) => s.filter((x: any) => [x.Action].flat().includes(action));
    const actions = s.flatMap((x: any) => [x.Action].flat()).sort();
    expect(actions).toEqual([
      'ecs:ListTasks', 'ecs:RunTask', 'ecs:TagResource', 'iam:PassRole', 'kms:Decrypt', 'kms:GenerateDataKey', 'logs:CreateLogStream', 'logs:PutLogEvents',
      'sqs:ChangeMessageVisibility', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl', 'sqs:ReceiveMessage',
    ]);
    const [run] = by('ecs:RunTask');
    expect(run.Resource).toEqual({ Ref: taskId });
    expect(JSON.stringify(run.Condition.ArnEquals['ecs:cluster'])).toMatch(/Cluster/);
    const [list] = by('ecs:ListTasks');
    expect([list.Resource, JSON.stringify(list.Condition.ArnEquals['ecs:cluster'])]).toEqual(['*', JSON.stringify(run.Condition.ArnEquals['ecs:cluster'])]);
    const [tag] = by('ecs:TagResource');
    expect([tag.Resource, tag.Condition]).toEqual(['arn:aws:ecs:eu-central-1:123456789012:task/*', { StringEquals: { 'ecs:CreateAction': 'RunTask' } }]);
    const [pass] = by('iam:PassRole');
    expect(pass.Resource.map((r: any) => r['Fn::GetAtt'][0].replace(/[0-9A-F]{8}$/, ''))).toEqual(['RecordingWorkerExecutionRole', 'RecordingWorkerTaskRole']);
    expect(pass.Condition).toEqual({ StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } });
    expect(by('sqs:ReceiveMessage')[0].Resource).toEqual({ 'Fn::GetAtt': [queueId, 'Arn'] });
    // Nothing but ListTasks has a wildcard resource; TagResource names the tasks.
    expect(s.filter((x: any) => JSON.stringify(x.Resource) === '"*"').map((x: any) => x.Action)).toEqual(['ecs:ListTasks']);
  });

  test('hand-off files role: the /handoff access point and the VPC interfaces only', () => {
    const s = statements(media, /^RecordingWorkerHandoffFilesRole/);
    const efsStatement = s.find((x: any) => [x.Action].flat().includes('elasticfilesystem:ClientMount'));
    expect(efsStatement.Action).toEqual(['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite']);
    expect(JSON.stringify(efsStatement.Condition)).toMatch(/HandoffAccessPoint/);
    expect(s.flatMap((x: any) => [x.Action].flat()).filter((a: string) => !/^(logs:|kms:|ec2:|elasticfilesystem:)/.test(a))).toEqual([]);
  });

  test('the queue drives the start function alone, one message at a time with partial batch answers, never more at once than it may run', () => {
    const [, m] = one(media, 'AWS::Lambda::EventSourceMapping', /./);
    expect(m.Properties).toMatchObject({ BatchSize: 1, FunctionResponseTypes: ['ReportBatchItemFailures'], EventSourceArn: { 'Fn::GetAtt': [queueId, 'Arn'] }, FunctionName: { Ref: startId } });
    expect(m.Properties.ScalingConfig).toEqual({ MaximumConcurrency: START_CONCURRENCY });
    expect(m.Properties.ScalingConfig.MaximumConcurrency).toBeLessThanOrEqual(start.Properties.ReservedConcurrentExecutions);
    // The rules call the hand-off function only, never the start function.
    for (const [, r] of all(media, 'AWS::Events::Rule').filter(([id]) => /^RecordingWorker/.test(id))) expect(r.Properties.Targets[0].Arn).toEqual({ 'Fn::GetAtt': [handoffId, 'Arn'] });
  });

  test('the rules: a scan every minute, and the stopped worker tasks of this cluster', () => {
    const [, scan] = one(media, 'AWS::Events::Rule', /^RecordingWorkerScanRule/);
    expect(scan.Properties.ScheduleExpression).toBe('rate(1 minute)');
    expect(scan.Properties.Targets[0]).toMatchObject({ Input: '{"source":"schedule"}', RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 } });
    const [, stopped] = one(media, 'AWS::Events::Rule', /^RecordingWorkerTaskStoppedRule/);
    expect(stopped.Properties.EventPattern).toMatchObject({ source: ['aws.ecs'], 'detail-type': ['ECS Task State Change'], detail: { lastStatus: ['STOPPED'], group: ['family:bbb-example-recording-worker'] } });
    expect(stopped.Properties.Targets[0].RetryPolicy).toEqual({ MaximumRetryAttempts: 8, MaximumEventAgeInSeconds: 21600 });
  });
});

describe('recording worker: network and alarm', () => {
  const groups = all(on.Network, 'AWS::EC2::SecurityGroup');
  const group = (re: RegExp) => groups.find(([id]) => re.test(id))!;
  test('the worker group: no ingress, HTTPS out and NFS to EFS; the files group: NFS to EFS only', () => {
    const [workerId, worker] = group(/^RecordingWorkerSecurityGroup/);
    const [filesGroupId, filesGroup] = group(/^HandoffFilesSecurityGroup/);
    for (const g of [worker, filesGroup]) expect(g.Properties.SecurityGroupIngress).toBeUndefined();
    const rules = (type: string, id: string) => all(on.Network, type).filter(([, r]) => r.Properties.GroupId?.['Fn::GetAtt']?.[0] === id || r.Properties.SourceSecurityGroupId?.['Fn::GetAtt']?.[0] === id);
    expect(worker.Properties.SecurityGroupEgress).toEqual([{ CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 443, ToPort: 443, Description: 'HTTPS to ECR and CloudWatch Logs (no NAT gateway)' }]);
    expect(rules('AWS::EC2::SecurityGroupEgress', workerId).map(([, r]) => r.Properties.FromPort)).toEqual([2049]);
    expect(rules('AWS::EC2::SecurityGroupEgress', filesGroupId).map(([, r]) => r.Properties.FromPort)).toEqual([2049]);
    expect(filesGroup.Properties.SecurityGroupEgress).toBeUndefined();
    // EFS admits both groups on NFS; nothing else names them as a source.
    expect(rules('AWS::EC2::SecurityGroupIngress', workerId).map(([, r]) => r.Properties.FromPort)).toEqual([2049]);
    expect(rules('AWS::EC2::SecurityGroupIngress', filesGroupId).map(([, r]) => r.Properties.FromPort)).toEqual([2049]);
  });

  test('the dead-letter alarm mails the topic at the first message', () => {
    const [, a] = one(on.Scaler, 'AWS::CloudWatch::Alarm', /^RecordingDeadLetters/);
    expect(a.Properties).toMatchObject({ AlarmName: 'bbb-example-scaler-recording-dead-letters', MetricName: 'ApproximateNumberOfMessagesVisible', Namespace: 'AWS/SQS', Threshold: 1, Statistic: 'Maximum', TreatMissingData: 'notBreaching' });
    expect(a.Properties.AlarmActions).toHaveLength(1);
  });

  test('the queued-stale alarm mails while a raw copy older than 2 days waits for its removal at 14 days (landing S1-06f)', () => {
    const [, a] = one(on.Scaler, 'AWS::CloudWatch::Alarm', /^RecordingQueuedStale/);
    expect(a.Properties).toMatchObject({
      AlarmName: 'bbb-example-scaler-recording-queued-stale', MetricName: 'StaleRecordings', Namespace: 'BBB/Cluster', Statistic: 'Maximum',
      Threshold: 0, Period: 300, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching',
      Dimensions: [{ Name: 'Stage', Value: 'example' }],
    });
    expect(a.Properties.AlarmDescription).toMatch(/more than 2 days in queued\/.*14 days after its last attempt/);
    expect(a.Properties.AlarmActions).toHaveLength(1);
  });

  test('a scan that fails or stops mails as INSUFFICIENT_DATA after 5 minutes without StaleRecordings; silent before the first scan (landing S1-06g)', () => {
    const [, a] = one(on.Scaler, 'AWS::CloudWatch::Alarm', /^RecordingScanMissing/);
    expect(a.Properties).toMatchObject({
      AlarmName: 'bbb-example-scaler-recording-scan-missing', MetricName: 'StaleRecordings', Namespace: 'BBB/Cluster', Statistic: 'SampleCount',
      Threshold: 1, Period: 60, EvaluationPeriods: 5, DatapointsToAlarm: 5, ComparisonOperator: 'LessThanThreshold', TreatMissingData: 'missing',
      Dimensions: [{ Name: 'Stage', Value: 'example' }],
    });
    expect(a.Properties.AlarmActions).toHaveLength(1);
    expect(a.Properties.InsufficientDataActions).toEqual(a.Properties.AlarmActions);
    expect(a.Properties.AlarmDescription).toMatch(/^No hand-off scan of example finished in 5 minutes .*Notified as INSUFFICIENT_DATA: no data point in 5 periods\.$/);
  });
});

describe('a failed hand-off on a host reaches the topic (landing S1-06f)', () => {
  const off = build(() => undefined);
  const recordingsEnv = (t: T) => all(t, 'AWS::ECS::TaskDefinition').flatMap(([, d]) => d.Properties.ContainerDefinitions.filter((c: { Name: string }) => c.Name === 'recordings'))
    .map((c: { Environment: { Name: string; Value: string }[] }) => c.Environment);
  test('the recordings container gets HANDOFF_STAGE only with the flag', () => {
    expect(recordingsEnv(media).length).toBeGreaterThan(0);
    for (const env of recordingsEnv(media)) expect(env).toEqual([{ Name: 'DOMAIN', Value: expect.any(String) }, { Name: 'HANDOFF_STAGE', Value: 'example' }]);
    for (const env of recordingsEnv(off.Media)) expect(env.map((v) => v.Name)).toEqual(['DOMAIN']);
  });
  test('one metric filter per recording generation on its base log group, only with the flag', () => {
    expect(all(off.Media, 'AWS::Logs::MetricFilter')).toEqual([]);
    const [, f] = one(media, 'AWS::Logs::MetricFilter', /HandoffFailures/);
    expect(f.Properties).toEqual({
      LogGroupName: { Ref: expect.stringMatching(/^Generationg1LogGroupbbbbaseg1/) },
      FilterPattern: '{ $.recordingHandoff = "failed" }',
      MetricTransformations: [{ MetricNamespace: 'BBB/Cluster', MetricName: 'HandoffFailures', MetricValue: '1', Dimensions: [{ Key: 'Stage', Value: '$.stage' }] }],
    });
  });
  test('the alarm recording-hold-expired mails the topic at the first HandoffHoldExpired in 5 minutes, only with the flag (a dead norecord program, a full tag, a lost recording)', () => {
    expect(Object.keys(off.Scaler.Resources).some((id) => /^RecordingHoldExpired/.test(id))).toBe(false);
    const [, a] = one(on.Scaler, 'AWS::CloudWatch::Alarm', /^RecordingHoldExpired/);
    expect(a.Properties).toMatchObject({
      AlarmName: 'bbb-example-scaler-recording-hold-expired', MetricName: 'HandoffHoldExpired', Namespace: 'BBB/Cluster', Statistic: 'Sum',
      Threshold: 1, Period: 300, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanOrEqualToThreshold', TreatMissingData: 'notBreaching',
      Dimensions: [{ Name: 'Stage', Value: 'example' }],
    });
    expect(a.Properties.AlarmDescription).toMatch(/recording_norecord is dead/);
    expect(a.Properties.AlarmActions).toHaveLength(1);
  });
  // Landing S1-06j (REC-1, recommendation on recording_norecord).
  test('the alarm recording-handoff-slow mails the topic while HandoffSlow is above 0, only with the flag', () => {
    expect(JSON.stringify(off.Scaler)).not.toMatch(/HandoffSlow|handoff-slow/);
    const [, a] = one(on.Scaler, 'AWS::CloudWatch::Alarm', /^RecordingHandoffSlow/);
    expect(a.Properties).toMatchObject({
      AlarmName: 'bbb-example-scaler-recording-handoff-slow', MetricName: 'HandoffSlow', Namespace: 'BBB/Cluster', Statistic: 'Maximum',
      Threshold: 0, Period: 300, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching',
      Dimensions: [{ Name: 'Stage', Value: 'example' }],
    });
    expect(a.Properties.AlarmDescription).toMatch(/10 minutes or more after its meeting ended \(HandoffSlow\)[\s\S]*recording_norecord may be dead/);
    expect(a.Properties.AlarmActions).toHaveLength(1);
    expect(a.Properties.InsufficientDataActions).toBeUndefined();
  });

  test('the alarm recording-handoff-failed mails the topic at the first failure in 5 minutes', () => {
    expect(Object.keys(off.Scaler.Resources).some((id) => /^RecordingHandoffFailed/.test(id))).toBe(false);
    const [, a] = one(on.Scaler, 'AWS::CloudWatch::Alarm', /^RecordingHandoffFailed/);
    expect(a.Properties).toMatchObject({
      AlarmName: 'bbb-example-scaler-recording-handoff-failed', MetricName: 'HandoffFailures', Namespace: 'BBB/Cluster', Statistic: 'Sum',
      Threshold: 1, Period: 300, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanOrEqualToThreshold', TreatMissingData: 'notBreaching',
      Dimensions: [{ Name: 'Stage', Value: 'example' }],
    });
    expect(a.Properties.AlarmActions).toHaveLength(1);
  });
});

describe('the scaler holds a host until its recordings are handed off (landing S1-06d)', () => {
  const off = build(() => undefined);
  const held = build((r) => { r.recording = { offHost: true, handoffHoldMin: 90 }; });
  type Stacks = Record<Layer, T>;
  const scalerFn = (t: Stacks) => one(t.Scaler, 'AWS::Lambda::Function', /^Scaler[0-9A-F]{8}$/)[1];
  const params = (t: Stacks) => JSON.parse(scalerFn(t).Properties.Environment.Variables.SCALER_PARAMS);
  const invokes = (t: Stacks) => statements(t.Scaler, /^ScalerRole/).filter((x: any) => [x.Action].flat().includes('lambda:InvokeFunction'));
  const body = (t: Stacks) => JSON.stringify(one(t.Scaler, 'AWS::CloudWatch::Dashboard', /^Dashboard/)[1].Properties.DashboardBody);

  test('the hand-off files function has the name the scaler asks it by', () => {
    expect(files.Properties.FunctionName).toBe('bbb-example-recording-handoff-files');
    expect(queue.Properties.QueueName).toBe('bbb-example-recordings.fifo');
  });

  test('SCALER_PARAMS: recordingHoldMin only with the flag, 60 when absent', () => {
    expect(params(off).recordingHoldMin).toBeUndefined();
    expect(params(on).recordingHoldMin).toBe(60);
    expect(params(held).recordingHoldMin).toBe(90);
  });

  test('the scaler role may invoke the hand-off files function by its name, only with the flag', () => {
    expect(invokes(off)).toHaveLength(1);
    expect([invokes(off)[0].Resource].flat()).toHaveLength(1);
    const resources = invokes(on).flatMap((x: any) => [x.Resource].flat()).map((r: unknown) => JSON.stringify(r));
    expect(resources).toHaveLength(2);
    expect(resources.filter((r: string) => r.includes(':function:bbb-example-recording-handoff-files'))).toHaveLength(1);
    expect(resources.filter((r: string) => /Probe/.test(r))).toHaveLength(1);
  });

  test('the queue-age alarm and the dashboard row only with the flag', () => {
    expect(Object.keys(off.Scaler.Resources).some((id) => /^RecordingQueueAge/.test(id))).toBe(false);
    const [, a] = one(on.Scaler, 'AWS::CloudWatch::Alarm', /^RecordingQueueAge/);
    expect(a.Properties).toMatchObject({
      AlarmName: 'bbb-example-scaler-recording-queue-age', MetricName: 'ApproximateAgeOfOldestMessage', Namespace: 'AWS/SQS', Statistic: 'Maximum',
      Threshold: 900, Period: 300, EvaluationPeriods: 1, ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching',
      Dimensions: [{ Name: 'QueueName', Value: 'bbb-example-recordings.fifo' }],
    });
    expect(a.Properties.AlarmActions).toHaveLength(1);
    expect(body(off)).not.toMatch(/Recording hand-off/);
    for (const want of ['Recording hand-off', 'bbb-example-recordings.fifo', 'bbb-example-recording-dead-letters.fifo', 'PendingHandoffs', 'HandoffHoldExpired', 'ApproximateAgeOfOldestMessage']) expect(body(on)).toContain(want);
  });
});
