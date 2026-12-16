import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CfnResource, Duration, Stack } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { HANDOFF_MOUNT } from './bbb-slot-generation';
import { checkovSkip, nagAcknowledge, NODE24_RUNTIME } from './checks';
import { ClusterStack, LOG_MODE } from './cluster-stack';
import { Config, PROJECT_TAG, recordingWorker } from './config';
import { DataStack } from './data-stack';
import { automationBuild, FunctionEnvironment } from './deploy-helpers';
import { fqdn } from './frontend-stack';
import { NetworkStack } from './network-stack';
import { RegistryStack } from './registry-stack';
import { METRIC_NAMESPACE } from './scaler-stack';
import { REPO_ROOT, upstreamFile } from './upstream-image';

/** The worker's container, the one RunTask overrides (automation src/recording-handoff.ts WORKER_CONTAINER). */
export const WORKER_CONTAINER = 'worker';
/** Where the worker mounts the spool access point Scalelite's importer reads (scalelite.yml spool_dir). */
export const SPOOL_MOUNT = '/mnt/spool';
/** The worker's start (assets/recording-worker/recording-worker.rb, this project's own code) as its entry point. */
export const WORKER_SCRIPT = path.join(REPO_ROOT, 'assets', 'recording-worker', 'recording-worker.rb');
export const workerEntryPoint = (): string[] => ['ruby', '-e', fs.readFileSync(WORKER_SCRIPT, 'utf8')];
/** The family of the worker's task definition; the task state rule matches its group family:<family>. */
export const workerFamily = (config: Config): string => `bbb-${config.stage}-recording-worker`;
/** One run of either function: a scan, a start or a task's end take seconds. */
export const HANDOFF_TIMEOUT = Duration.seconds(60);
/** Six times the function's timeout, as Lambda advises for a queue it reads. */
export const QUEUE_VISIBILITY = Duration.seconds(6 * HANDOFF_TIMEOUT.toSeconds());
/** How long a message waits in either queue (the most SQS keeps one). */
export const QUEUE_RETENTION = Duration.days(14);
/** Receives of one message before SQS moves it to the dead-letter queue (automation MAX_RECEIVES): at least 5, as
 *  Lambda advises for a queue it reads (landing S1-06f). */
export const MAX_RECEIVES = 5;
/** The start function's reserved concurrency and its queue's maximum concurrency: at least 5, as Lambda advises for a
 *  function with reserved concurrency that reads a queue; the queue never calls more than the function may run, so a
 *  batch is never throttled (landing S1-06f). */
export const START_CONCURRENCY = 5;
/** The dead-letter queue's name; the Scaler stack's alarm watches it by this name. */
export const deadLetterQueueName = (config: Config): string => `bbb-${config.stage}-recording-dead-letters.fifo`;
/** The hand-off files function's name (automation src/handlers/scaler.ts handoffFilesFunction); the scaler's role may
 *  invoke it by this name, so that the Scaler stack takes no value from Media. */
export const handoffFilesName = (config: Config): string => `bbb-${config.stage}-recording-handoff-files`;
/** The recording queue's name; the Scaler stack's alarm and the dashboard read its metrics by this name. */
export const queueName = (config: Config): string => `bbb-${config.stage}-recordings.fifo`;
/** The scan of ready/: every minute. */
export const SCAN_SCHEDULE = 'rate(1 minute)';

export interface RecordingWorkerProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  readonly cluster: ClusterStack;
}

/**
 * The recording processing off the hosts (recording.offHost, landing S1-06c; the Media stack builds it only then):
 *
 * - The task definition bbb-<stage>-recording-worker on Fargate: the bbb-recordings image of bbb.generation's host image
 *   set by digest, with our entry point (recording-worker.rb) and Scalelite's post-publish hook (AGPL-3.0, fetched at
 *   synth and checked by SHA-256) in its environment; Valkey (image key redis) beside it in the task, on 127.0.0.1 only;
 *   ephemeral storage for the recording; the access points /handoff and /spool (TLS, IAM). No secret, no port, no
 *   ingress. RunTask starts one task per recording; nothing keeps one running.
 * - A FIFO queue and its FIFO dead-letter queue (SQS-managed encryption, TLS only).
 * - Handler recordingHandoff outside the VPC (automation src/recording-handoff.ts) as two functions (landing S1-06f): the
 *   hand-off function for the scan of ready/ every minute and the ECS task state changes of the worker tasks, one run at
 *   a time; the start function for the queue alone (one message per call, START_CONCURRENCY), so that a scan or a burst of
 *   task ends never throttles a batch and counts a receive against MAX_RECEIVES.
 * - Function handoffFiles in the isolated subnets with the access point /handoff mounted; its group allows NFS to EFS
 *   only.
 * The alarm on the dead-letter queue is in the Scaler stack, beside the topic it mails.
 */
export class RecordingWorker extends Construct {
  readonly taskDefinition: ecs.FargateTaskDefinition;
  readonly queue: sqs.Queue;
  readonly deadLetterQueue: sqs.Queue;
  readonly handoff: lambda.Function;
  readonly start: lambda.Function;
  readonly files: lambda.Function;

  constructor(scope: Construct, id: string, props: RecordingWorkerProps) {
    super(scope, id);
    const { config, network, data, registry, cluster } = props;
    const stack = Stack.of(this);
    const stage = config.stage;
    const handoffPoint = data.accessPoints.handoff;
    const workerGroupId = network.securityGroups.recordingWorker?.securityGroupId;
    const filesGroupId = network.securityGroups.handoffFiles?.securityGroupId;
    if (!handoffPoint || !workerGroupId || !filesGroupId) throw new Error('recording.offHost: the Data stack has no /handoff access point or the Network stack no recording worker groups');
    const set = registry.imageSet(config.bbb.generation);
    const size = recordingWorker(config);

    // The worker's task: EFS through the two access points only, nothing else.
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': stack.account } } }),
      description: `${PROJECT_TAG} ${stage}: recording worker tasks`,
    });
    const executionRole = cluster.executionRole(this, 'ExecutionRole', registry, ['bbb-recordings', 'redis'], set);
    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
      family: workerFamily(config),
      cpu: size.cpu,
      memoryLimitMiB: size.memoryMiB,
      ephemeralStorageGiB: size.storageGiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      executionRole,
      taskRole,
    });
    const logGroup = cluster.logGroup(this, 'recording-worker');
    const logging = (prefix: string) => ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: prefix, ...LOG_MODE });
    // The task's own bus for the Resque queues and the chain's status messages: nothing outside the task reaches it.
    const redis = this.taskDefinition.addContainer('redis', {
      containerName: 'redis',
      image: ecs.ContainerImage.fromRegistry(registry.image('redis', set)),
      essential: true,
      command: ['valkey-server', '--bind', '127.0.0.1', '--protected-mode', 'yes', '--save', '', '--appendonly', 'no'],
      healthCheck: { command: ['CMD', 'valkey-cli', '-h', '127.0.0.1', 'ping'], interval: Duration.seconds(10), timeout: Duration.seconds(5), retries: 6, startPeriod: Duration.seconds(10) },
      logging: logging('redis'),
      linuxParameters: new ecs.LinuxParameters(this, 'LinuxParameters-redis', { initProcessEnabled: true }),
    });
    const hook = upstreamFile('scalelite-post-publish');
    const worker = this.taskDefinition.addContainer(WORKER_CONTAINER, {
      containerName: WORKER_CONTAINER,
      image: ecs.ContainerImage.fromRegistry(registry.image('bbb-recordings', set)),
      essential: true,
      entryPoint: workerEntryPoint(),
      // RECORDING_ID and ATTEMPT come with each RunTask (container override).
      environment: {
        PLAYBACK_HOST: fqdn(config, 'scalelite'),
        SCALELITE_POST_PUBLISH: hook.toString('utf8'),
        SCALELITE_POST_PUBLISH_SHA256: createHash('sha256').update(hook).digest('hex'),
      },
      logging: logging(WORKER_CONTAINER),
      linuxParameters: new ecs.LinuxParameters(this, 'LinuxParameters-worker', { initProcessEnabled: true }),
    });
    worker.addContainerDependencies({ container: redis, condition: ecs.ContainerDependencyCondition.HEALTHY });
    for (const [name, point, mount] of [['handoff', handoffPoint, HANDOFF_MOUNT], ['spool', data.accessPoints.spool, SPOOL_MOUNT]] as const) {
      this.taskDefinition.addVolume({
        name,
        efsVolumeConfiguration: { fileSystemId: data.fileSystem.fileSystemId, transitEncryption: 'ENABLED', authorizationConfig: { accessPointId: point.accessPointId, iam: 'ENABLED' } },
      });
      worker.addMountPoints({ sourceVolume: name, containerPath: mount, readOnly: false });
      taskRole.addToPolicy(new iam.PolicyStatement({
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [data.fileSystem.fileSystemArn],
        conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': point.accessPointArn } },
      }));
    }
    nagAcknowledge(this.taskDefinition, 'AwsSolutions-ECS2',
      'Only configuration that is not secret is set as environment (Scalelite\'s public name, its post-publish hook and that hook\'s SHA-256, the recording id per task); the worker reads no secret.');

    // The queues: one message per recording and attempt, the group by recording, so that one recording is never in
    // flight twice; the dead-letter queue gets what failed MAX_ATTEMPTS times or could not start MAX_RECEIVES times.
    this.deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
      queueName: deadLetterQueueName(config),
      fifo: true,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: QUEUE_RETENTION,
    });
    nagAcknowledge(this.deadLetterQueue, 'AwsSolutions-SQS3', 'This is the dead-letter queue of the recording queue; its alarm (Scaler stack) mails the topic.');
    this.queue = new sqs.Queue(this, 'Queue', {
      queueName: queueName(config),
      fifo: true,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: QUEUE_RETENTION,
      visibilityTimeout: QUEUE_VISIBILITY,
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: MAX_RECEIVES },
    });
    for (const q of [this.queue, this.deadLetterQueue]) {
      checkovSkip(q, 'CKV_AWS_27', 'Encrypted at rest with SQS-managed keys (SSE-SQS); a message holds only a record id and an attempt count, so the stage key would add grants to every sender and reader for no gain.');
    }

    const build = automationBuild();
    const code = lambda.Code.fromAsset(build.zip);
    const fn = (name: string, handler: keyof Pick<FunctionEnvironment, 'recordingHandoff' | 'handoffFiles'>, logName: string, extra: Partial<lambda.FunctionProps>) => {
      const role = new iam.Role(this, `${name}Role`, { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'), description: `${PROJECT_TAG} ${stage}: ${logName} function` });
      const fnLogs = cluster.logGroup(this, logName);
      role.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [fnLogs.logGroupArn] }));
      cluster.grantLogKey(role);
      const f = new lambda.Function(this, name, {
        description: `${PROJECT_TAG} ${stage}: ${logName} (landing S1-06c)`,
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        code,
        handler: `index.${handler}`,
        role,
        logGroup: fnLogs,
        memorySize: 256,
        timeout: HANDOFF_TIMEOUT,
        reservedConcurrentExecutions: 1,
        ...extra,
      });
      const given = Object.keys(extra.environment ?? {}).sort().join(',');
      const wanted = Object.keys(build.environment[handler]).sort().join(',');
      if (given !== wanted) throw new Error(`${handler} function: environment ${given} differs from what the handler reads: ${wanted}`);
      (f.node.defaultChild as lambda.CfnFunction).addOverride('DependsOn', [stack.getLogicalId(role.node.findChild('DefaultPolicy').node.defaultChild as CfnResource)]);
      checkovSkip(f, 'CKV_AWS_173', 'The environment holds names, ARNs and paths, no secret.');
      nagAcknowledge(f, 'AwsSolutions-L1', NODE24_RUNTIME);
      return { f, role };
    };

    // handoffFiles: inside the VPC with /handoff mounted, NFS only (no AWS API, no internet).
    const files = fn('HandoffFiles', 'handoffFiles', 'recording-handoff-files', {
      // By this name, as Terraform names it: the scaler asks it which recordings are handed off (landing S1-06d).
      functionName: handoffFilesName(config),
      vpc: network.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [ec2.SecurityGroup.fromSecurityGroupId(this, 'HandoffFilesSecurityGroup', filesGroupId, { mutable: false, allowAllOutbound: false })],
      environment: { HANDOFF_ROOT: HANDOFF_MOUNT },
    });
    // Not lambda.FileSystem.fromEfsAccessPoint: it grants ClientMount on "*" and adds an ingress rule of its own.
    (files.f.node.defaultChild as lambda.CfnFunction).fileSystemConfigs = [{ arn: handoffPoint.accessPointArn, localMountPath: HANDOFF_MOUNT }];
    files.role.addToPolicy(new iam.PolicyStatement({
      actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
      resources: [data.fileSystem.fileSystemArn],
      conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': handoffPoint.accessPointArn } },
    }));
    files.role.addToPolicy(new iam.PolicyStatement({
      actions: ['ec2:CreateNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeSubnets', 'ec2:DeleteNetworkInterface', 'ec2:AssignPrivateIpAddresses', 'ec2:UnassignPrivateIpAddresses'],
      resources: ['*'],
    }));
    checkovSkip(files.role.node.findChild('DefaultPolicy'), 'CKV_AWS_111', 'Exactly the network interface actions of the AWS managed policy AWSLambdaVPCAccessExecutionRole, with its resource "*": Lambda creates and deletes the hand-off files function\'s interfaces with the function\'s role.');
    nagAcknowledge(files.role, 'AwsSolutions-IAM5[Resource::*]', 'The ENI actions Lambda needs to attach the hand-off files function to the VPC (the AWSLambdaVPCAccessExecutionRole set, written out): DescribeNetworkInterfaces has no resource-level permission.');
    checkovSkip(files.f, 'CKV_AWS_116', 'Called synchronously by the recording hand-off function, which gets the answer or the error; a dead-letter queue would hold nothing.');

    // recordingHandoff: outside the VPC (ECS, SQS, Lambda and CloudWatch without NAT gateway or interface endpoints), as
    // two functions with the same environment: the hand-off function (scan, task ends) and the start function (queue).
    const publicSubnets = network.vpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnetIds;
    const environment = {
      CLUSTER_ARN: cluster.cluster.clusterArn,
      TASK_DEFINITION_ARN: this.taskDefinition.taskDefinitionArn,
      SUBNETS: publicSubnets.join(','),
      SECURITY_GROUP: workerGroupId,
      QUEUE_URL: this.queue.queueUrl,
      DEAD_LETTER_URL: this.deadLetterQueue.queueUrl,
      FILES_FUNCTION: files.f.functionName,
      STAGE: stage,
      METRIC_NAMESPACE,
    };
    const handoff = fn('RecordingHandoff', 'recordingHandoff', 'recording-handoff', { environment });
    const start = fn('RecordingStart', 'recordingHandoff', 'recording-start', { environment, reservedConcurrentExecutions: START_CONCURRENCY, description: `${PROJECT_TAG} ${stage}: recording-start (landing S1-06f)` });
    const outside = 'Outside the VPC on purpose: it calls ECS, SQS, Lambda and CloudWatch, which a VPC without NAT gateway or interface endpoints cannot reach; the hand-off files are reached only through the hand-off files function.';

    // The hand-off function: the next attempt or the dead-letter queue, the files function, StaleRecordings.
    handoff.role.addToPolicy(new iam.PolicyStatement({ actions: ['sqs:SendMessage'], resources: [this.queue.queueArn, this.deadLetterQueue.queueArn] }));
    handoff.role.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [files.f.functionArn] }));
    handoff.role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'], conditions: { StringEquals: { 'cloudwatch:namespace': METRIC_NAMESPACE } } }));
    nagAcknowledge(handoff.role, 'AwsSolutions-IAM5[Resource::*]', `cloudwatch:PutMetricData has no resource-level permission; its condition holds it to the namespace ${METRIC_NAMESPACE}.`);
    checkovSkip(handoff.f, 'CKV_AWS_116', 'The schedule\'s next minute repeats a lost scan, and EventBridge retries a task state change; a dead-letter queue would hold nothing to act on.');
    checkovSkip(handoff.f, 'CKV_AWS_117', outside);

    // The start function: RunTask of the worker on this cluster, nothing else of ECS.
    const onCluster = { ArnEquals: { 'ecs:cluster': cluster.cluster.clusterArn } };
    start.role.addToPolicy(new iam.PolicyStatement({ actions: ['ecs:RunTask'], resources: [this.taskDefinition.taskDefinitionArn], conditions: onCluster }));
    // ListTasks has no resource-level permission; the condition holds it to the cluster.
    start.role.addToPolicy(new iam.PolicyStatement({ actions: ['ecs:ListTasks'], resources: ['*'], conditions: onCluster }));
    // The tags the task takes from its task definition at RunTask (propagateTags), only then.
    const tasks = `arn:${stack.partition}:ecs:${stack.region}:${stack.account}:task/*`;
    start.role.addToPolicy(new iam.PolicyStatement({
      actions: ['ecs:TagResource'],
      resources: [tasks],
      conditions: { StringEquals: { 'ecs:CreateAction': 'RunTask' } },
    }));
    start.role.addToPolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: [taskRole.roleArn, executionRole.roleArn],
      conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
    }));
    nagAcknowledge(start.role, 'AwsSolutions-IAM5[Resource::*]', 'ecs:ListTasks has no resource-level permission; its condition ecs:cluster holds it to this cluster.');
    nagAcknowledge(start.role, `AwsSolutions-IAM5[Resource::${tasks}]`,
      'ecs:TagResource on tasks, only as part of a RunTask (ecs:CreateAction), which this role may call only for the worker task definition on this cluster: a task id exists only after the start.');
    start.f.addEventSource(new SqsEventSource(this.queue, { batchSize: 1, reportBatchItemFailures: true, maxConcurrency: START_CONCURRENCY }));
    checkovSkip(start.f, 'CKV_AWS_116', 'Its queue has a dead-letter queue.');
    checkovSkip(start.f, 'CKV_AWS_117', outside);

    new events.Rule(this, 'ScanRule', {
      description: `${PROJECT_TAG} ${stage}: scan the recording hand-off every minute`,
      schedule: events.Schedule.expression(SCAN_SCHEDULE),
      targets: [new targets.LambdaFunction(handoff.f, { event: events.RuleTargetInput.fromObject({ source: 'schedule' }), retryAttempts: 0, maxEventAge: Duration.minutes(1) })],
    });
    new events.Rule(this, 'TaskStoppedRule', {
      description: `${PROJECT_TAG} ${stage}: a recording worker task stopped`,
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: { clusterArn: [cluster.cluster.clusterArn], lastStatus: ['STOPPED'], group: [`family:${workerFamily(config)}`] },
      },
      // A lost end would leave the recording in queued/: retried for six hours.
      targets: [new targets.LambdaFunction(handoff.f, { retryAttempts: 8, maxEventAge: Duration.hours(6) })],
    });
    this.handoff = handoff.f;
    this.start = start.f;
    this.files = files.f;
  }
}
