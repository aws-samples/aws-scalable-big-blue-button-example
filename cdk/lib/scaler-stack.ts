import { CfnResource, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { TERMINATION_HOOK, WARM_UP_HOOK } from './bbb-slot-generation';
import { checkovSkip, nagAcknowledge, NODE24_RUNTIME } from './checks';
import { ClusterStack } from './cluster-stack';
import { Config, PROJECT_TAG, recordingHoldMin, recordingOffHost, recordingServices } from './config';
import { DataStack } from './data-stack';
import { automationBuild } from './deploy-helpers';
import { FrontendStack } from './frontend-stack';
import { MediaStack } from './media-stack';
import { NetworkStack } from './network-stack';
import { deadLetterQueueName, handoffFilesName, queueName } from './recording-worker';
import { ALARM_FAMILIES, operations } from './operations';

/** Namespace of the scaler's metrics. */
export const METRIC_NAMESPACE = 'BBB/Cluster';
/** The scaler runs every minute; each run ends well before the next one starts. */
export const SCHEDULE = 'rate(1 minute)';
export const SCALER_TIMEOUT = Duration.seconds(50);
/** One probe call: the probe's own limit (automation src/probe.ts TIMEOUT_MS, 8 s) plus its start. */
export const PROBE_TIMEOUT = Duration.seconds(15);
/**
 * Probe calls in flight: the scaler asks 2 hosts at once with both their calls, so at most 4 (automation
 * src/handlers/scaler.ts PROBE_PARALLEL × PROBE_HOST_CALLS, dist/environment.json scalerProbeCalls); one more for a
 * call of an earlier run that is still going after that run ended.
 */
export const PROBE_CONCURRENCY = 5;
/** The EC2 states that start a scaler run for the prefix list of own hosts: an address comes with running and goes with
 *  stopping (back into the warm pool, or stopped) or shutting-down (terminated). */
export const INSTANCE_STATES = ['running', 'stopping', 'shutting-down'];
/** The tags of the slot groups the scaler may change; every slot group carries all three (BbbSlotGeneration, app.ts). */
export const SLOT_TAG = 'bbb:slot';
/** The scaler's own tags on a slot group (automation src/observe.ts TAG_PREFIX); it may write no other. */
export const SCALER_TAG_PREFIX = 'bbb:scaler:';
/** The retention run, every night at 03:15 in the time zone of scaler.minHostsSchedule. */
export const RETENTION_SCHEDULE = 'cron(15 3 * * ? *)';
/** The run lists 16 slices and deletes up to bbb.recordingRetentionMaxPerRun (at most 1000), two at a time. */
export const RETENTION_TIMEOUT = Duration.minutes(15);
/** The retention probe's calls in flight (automation src/handlers/retention.ts RETENTION_PARALLEL). */
export const RETENTION_PROBE_CONCURRENCY = 2;
/**
 * Lambda refuses a function whose environment, keys and values together, is above 4 KB. The
 * schedule in SCALER_PARAMS is the only part that grows (config windows, at most 20); the other ten variables (names
 * and ARNs) take under 1 KB, so SCALER_PARAMS keeps below this.
 */
export const SCALER_PARAMS_MAX_BYTES = 3072;
/** Alarm recording-queue-age (recording.offHost, landing S1-06d): the oldest message of the recording queue, in seconds. */
export const RECORDING_QUEUE_AGE_S = 900;
/** The recording files function; the retention run grants it at most 280 s a call (FILES_MAX_BUDGET_MS). */
export const FILES_TIMEOUT = Duration.minutes(5);
/** Where it mounts the access point /recordings/unpublished (its FILES_ROOT). */
export const FILES_MOUNT = '/mnt/unpublished';

/** Stops synth when a function's environment and its handler's list (automation dist/environment.json) drift apart. */
export function checkEnvironment(handler: string, given: Record<string, string>, wanted: Record<string, string>): void {
  const [a, b] = [Object.keys(given).sort(), Object.keys(wanted).sort()];
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${handler} function: environment ${a.join(', ')} differs from what the handler reads: ${b.join(', ')}`);
}

export interface ScalerStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly cluster: ClusterStack;
  /** The load balancers, target groups and services the alarms and the dashboard watch. */
  readonly frontend: FrontendStack;
  readonly media: MediaStack;
}

/**
 * The scaler: it alone starts and releases BigBlueButton hosts.
 *
 * - Function `scaler`, outside the VPC (so it reaches Auto Scaling, ELB, EC2, CloudWatch, SNS, Secrets Manager and Lambda
 *   without NAT or interface endpoints): every minute from EventBridge Scheduler, once more on each lifecycle event of a
 *   slot group, one run at a time, no retry. Its handler, src/handlers/scaler.ts of the automation zip, takes its
 *   whole configuration from the environment, as the Terraform version will set it.
 * - Function `probe`, in the isolated subnets with the probe security group: no AWS API (no NAT, no interface endpoint);
 *   it fetches only the allowlisted Scalelite and BigBlueButton calls the scaler signed (src/probe.ts).
 * - A notification topic (stage key, TLS only) with the owner's address, for long meetings and the alarms.
 * - Only while recordingServices (a generation records, or bbb.recordingsDeleted is not
 *   set): function `retention`, every night from its own schedule, with its own probe
 *   `RetentionProbe` (PROBE_CALLS=retention: Scalelite's getRecordings and deleteRecordings only). It deletes recordings
 *   after bbb.recordingRetentionDays and touches no host and no Scalelite server; its own concurrency, so it never
 *   holds up a minute run.
 * - With it: function `recordingFiles` in the isolated subnets with the access point /recordings/unpublished
 *   mounted and a security group that allows NFS to EFS only. The retention run calls it after its deletions; it removes
 *   the directories Scalelite 1.8.7 leaves of recordings deleted while unpublished.
 */
export class ScalerStack extends Stack {
  readonly scaler: lambda.Function;
  readonly probe: lambda.Function;
  readonly topic: sns.Topic;
  /** hostTooOld exists only with a maintenance block, recordingDeadLetters only with recording.offHost. */
  readonly alarms: Record<'scalerErrors' | 'heartbeatMissing' | 'probeErrors' | 'probeThrottles' | 'drainTooLong' | 'generationEmpty' | 'startFailed' | 'ownHostsDrift', cloudwatch.Alarm> & { readonly hostTooOld?: cloudwatch.Alarm; readonly recordingDeadLetters?: cloudwatch.Alarm; readonly recordingQueueAge?: cloudwatch.Alarm; readonly recordingQueuedStale?: cloudwatch.Alarm; readonly recordingHandoffFailed?: cloudwatch.Alarm; readonly recordingHoldExpired?: cloudwatch.Alarm; readonly recordingHandoffSlow?: cloudwatch.Alarm; readonly recordingScanMissing?: cloudwatch.Alarm };
  /** The alarms of the front end, the data stores and TURN by key (alarm bbb-<stage>-<key>), and the dashboard bbb-<stage>. */
  readonly operations: ReturnType<typeof operations>;
  /** Only while recordingServices: the retention run, its probe, the recording files function and two alarms. */
  readonly retention?: { readonly fn: lambda.Function; readonly probe: lambda.Function; readonly files: lambda.Function; readonly alarms: Record<'errors' | 'missing', cloudwatch.Alarm> };

  constructor(scope: Construct, id: string, props: ScalerStackProps) {
    super(scope, id, props);
    const { config, network, data, cluster, frontend, media } = props;
    const stage = config.stage;
    const key = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);
    const build = automationBuild();
    const code = lambda.Code.fromAsset(build.zip);

    // A function from the automation zip with its own role and log group; nothing but what follows is granted.
    const fn = (name: string, handler: string, logName: string, extra: Partial<lambda.FunctionProps>) => {
      const role = new iam.Role(this, `${name}Role`, { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'), description: `${PROJECT_TAG} ${stage}: ${name.toLowerCase()} function` });
      const logGroup = cluster.logGroup(this, logName);
      role.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }));
      cluster.grantLogKey(role);
      const f = new lambda.Function(this, name, {
        description: `${PROJECT_TAG} ${stage}: ${name.toLowerCase()} (BIG plan addendum 4)`,
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        code,
        handler: `index.${handler}`,
        role,
        logGroup,
        memorySize: 256,
        ...extra,
      });
      checkEnvironment(handler, extra.environment ?? {}, build.environment[handler as 'scaler' | 'probe' | 'retention' | 'recordingFiles']);
      // As in deploy-helpers.ts: depend only on the role's policy (cfn-lint W3005 on the role, already referenced).
      (f.node.defaultChild as lambda.CfnFunction).addOverride('DependsOn', [this.getLogicalId(role.node.findChild('DefaultPolicy').node.defaultChild as CfnResource)]);
      checkovSkip(f, 'CKV_AWS_173', 'The environment holds names, ARNs and configuration values, no secret; the scaler reads both secrets from Secrets Manager at each run.');
      nagAcknowledge(f, 'AwsSolutions-L1', NODE24_RUNTIME);
      return { f, role };
    };

    // A probe: isolated subnets, the probe group of the Network stack (443 to the internal ALB, 8443 to the hosts), the
    // allowlist PROBE_CALLS names. A second one serves the retention run, in the same subnets and group
    // (Lambda shares the network interfaces of functions with the same subnets and group).
    const probeGroup = ec2.SecurityGroup.fromSecurityGroupId(this, 'ProbeSecurityGroup', network.securityGroups.probe.securityGroupId, { mutable: false, allowAllOutbound: false });
    // The network interfaces Lambda attaches in the VPC; without a resource-level form for Describe, and the interfaces
    // themselves exist only after Lambda made them.
    const vpcAccess = (p: { role: iam.Role }, what: string) => {
      p.role.addToPolicy(new iam.PolicyStatement({
        actions: ['ec2:CreateNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeSubnets', 'ec2:DeleteNetworkInterface', 'ec2:AssignPrivateIpAddresses', 'ec2:UnassignPrivateIpAddresses'],
        resources: ['*'],
      }));
      checkovSkip(p.role.node.findChild('DefaultPolicy'), 'CKV_AWS_111', `Exactly the network interface actions of the AWS managed policy AWSLambdaVPCAccessExecutionRole, with its resource "*": Lambda creates and deletes the ${what}'s interfaces with the function's role, in the subnets and the security group the function names.`);
      nagAcknowledge(p.role, 'AwsSolutions-IAM5[Resource::*]',
        `The ENI actions Lambda needs to attach the ${what} to the VPC (the AWSLambdaVPCAccessExecutionRole set, written out): DescribeNetworkInterfaces has no resource-level permission, and the interfaces exist only after Lambda creates them.`);
    };
    const probeFn = (name: string, logName: string, calls: 'scaler' | 'retention', concurrency: number, caller: string) => {
      const p = fn(name, 'probe', logName, {
        timeout: PROBE_TIMEOUT,
        reservedConcurrentExecutions: concurrency,
        vpc: network.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [probeGroup],
        // The one text the scaler's probe lets through to sendChatMessage (M02); the retention probe never.
        environment: { PROBE_DOMAIN: config.domain, PROBE_VPC_CIDR: config.vpcCidr, PROBE_CALLS: calls, PROBE_CHAT_MESSAGE: JSON.stringify(calls === 'scaler' ? config.maintenance?.chatMessage ?? null : null) },
      });
      vpcAccess(p, 'probe');
      checkovSkip(p.f, 'CKV_AWS_116', `Called synchronously by the ${caller}, which gets the answer or the error; a dead-letter queue would hold nothing.`);
      return p;
    };
    const probe = probeFn('Probe', 'scaler-probe', 'scaler', PROBE_CONCURRENCY, 'scaler');

    this.topic = new sns.Topic(this, 'Topic', { displayName: `BigBlueButton ${stage} scaler`, masterKey: key, enforceSSL: true });
    this.topic.addSubscription(new subscriptions.EmailSubscription(config.alertEmail));
    // The scaler's alarms and those of operations.ts, bbb-<stage>-<family>-*.
    const alarmArns = ALARM_FAMILIES.map((family) => `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:bbb-${stage}-${family}-*`);
    this.topic.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [this.topic.topicArn],
      conditions: { StringEquals: { 'aws:SourceAccount': this.account }, ArnLike: { 'aws:SourceArn': alarmArns } },
    }));

    // recordingHoldMin only with recording.offHost (landing S1-06d), so that SCALER_PARAMS without it stays as it was.
    const holdMin = recordingHoldMin(config);
    const params = { ...config.scaler, generation: config.bbb.generation, minHosts: config.bbb.minHosts, maxHosts: config.bbb.maxHosts, ...(config.maintenance ? { maintenance: config.maintenance } : {}), ...(holdMin !== undefined ? { recordingHoldMin: holdMin } : {}) };
    const scalerParams = JSON.stringify(params);
    if (Buffer.byteLength(scalerParams) > SCALER_PARAMS_MAX_BYTES) {
      throw new Error(`SCALER_PARAMS of the scaler function takes ${Buffer.byteLength(scalerParams)} bytes, more than ${SCALER_PARAMS_MAX_BYTES}: Lambda refuses an environment above 4 KB; use fewer scaler.minHostsSchedule windows`);
    }
    const scaler = fn('Scaler', 'scaler', 'scaler', {
      timeout: SCALER_TIMEOUT,
      reservedConcurrentExecutions: 1,
      retryAttempts: 0,
      maxEventAge: Duration.minutes(1),
      environment: {
        STAGE: stage,
        PROJECT: PROJECT_TAG,
        DOMAIN: config.domain,
        PROBE_FUNCTION: probe.f.functionName,
        SCALELITE_SECRET_ARN: data.secrets.scaleliteApiSecret.secretArn,
        BBB_SECRET_ARN: data.secrets.bbbSharedSecret.secretArn,
        TOPIC_ARN: this.topic.topicArn,
        HOOK_NAME: TERMINATION_HOOK.name,
        LAUNCH_HOOK_NAME: WARM_UP_HOOK.name,
        METRIC_NAMESPACE,
        OWN_HOSTS_LIST_ID: network.ownHosts.attrPrefixListId,
        SCALER_PARAMS: scalerParams,
      },
    });
    checkovSkip(scaler.f, 'CKV_AWS_116', 'Started by the schedule every minute and by lifecycle events; a lost run is repaired by the next one (decide() is idempotent), a dead-letter queue would hold stale events.');
    checkovSkip(scaler.f, 'CKV_AWS_117', 'Outside the VPC on purpose: it calls Auto Scaling, ELB, EC2, CloudWatch, SNS, Secrets Manager and Lambda, which a VPC without NAT gateway (owner decision 4) or interface endpoints cannot reach; everything inside the VPC goes through the probe.');
    this.grantScaler(scaler.role, config, data, key, probe.f, network.ownHosts.attrArn);

    // Every minute, never two at once (reserved concurrency 1), no retry: the next run is the retry.
    const groupName = `bbb-${stage}-scaler`;
    const scheduleGroup = new scheduler.CfnScheduleGroup(this, 'ScheduleGroup', { name: groupName });
    const scheduleRole = new iam.Role(this, 'ScheduleRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': this.account }, ArnEquals: { 'aws:SourceArn': scheduleGroup.attrArn } },
      }),
      description: `${PROJECT_TAG} ${stage}: EventBridge Scheduler starts the scaler`,
    });
    scheduleRole.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [scaler.f.functionArn] }));
    const schedule = new scheduler.CfnSchedule(this, 'Schedule', {
      groupName,
      description: `${PROJECT_TAG} ${stage}: the scaler, every minute`,
      scheduleExpression: SCHEDULE,
      // EventBridge Scheduler's default, written out (every fact explicit in both forms).
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'OFF' },
      state: 'ENABLED',
      target: {
        arn: scaler.f.functionArn,
        roleArn: scheduleRole.roleArn,
        input: JSON.stringify({ source: 'schedule' }),
        retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 60 },
      },
    });
    // The role is referenced already; the schedule must also wait for the role's policy.
    schedule.node.addDependency(scheduleGroup, scheduleRole.node.findChild('DefaultPolicy'));

    const notify = new actions.SnsAction(this.topic);
    const alarm = (id: string, name: string, description: string, props: Omit<cloudwatch.AlarmProps, 'alarmName' | 'alarmDescription'>) => {
      const a = new cloudwatch.Alarm(this, id, { alarmName: `bbb-${stage}-scaler-${name}`, alarmDescription: description, ...props });
      a.addAlarmAction(notify);
      return a;
    };
    const metric = (metricName: string, statistic: string, period: Duration) =>
      new cloudwatch.Metric({ namespace: METRIC_NAMESPACE, metricName, dimensionsMap: { Stage: stage }, statistic, period });
    // An alarm on a count written only when a run finished: SampleCount < 1 never holds for a real data point, so no data
    // is the signal. Missing data counts as missing, not breaching: a new alarm has no data before the first run and stays
    // INSUFFICIENT_DATA instead of going to ALARM at creation and mailing the owner at each deploy (seen in a proof
    // run). A run that stops after it ran takes the alarm from OK to INSUFFICIENT_DATA once its evaluation range holds no
    // data point, and that state notifies the topic as well.
    const absence = (id: string, name: string, description: string, absent: cloudwatch.IMetric, periods: number) => {
      const a = alarm(id, name, `${description} Notified as INSUFFICIENT_DATA: no data point in ${periods} periods.`, {
        metric: absent,
        threshold: 1, evaluationPeriods: periods, datapointsToAlarm: periods, comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.MISSING,
      });
      a.addInsufficientDataAction(notify);
      return a;
    };

    // The retention run, a function of its own beside the scaler (automation src/handlers/retention.ts).
    // Not bbb.recording alone, so the recordings of a draining generation that records are still deleted.
    // And after that until bbb.recordingsDeleted, so that recordings stored before are deleted too; without
    // it, Scalelite (RECORDING_DISABLED, the same value) answers getRecordings with an empty list and they stay for ever.
    if (recordingServices(config.bbb)) {
      const retentionProbe = probeFn('RetentionProbe', 'scaler-retention-probe', 'retention', RETENTION_PROBE_CONCURRENCY, 'retention run');
      // The recording files function, inside the VPC with Scalelite's unpublished directory mounted through
      // its own access point, and nothing else: its group allows NFS to EFS only (no Scalelite, no internet, no AWS API).
      const unpublished = data.accessPoints.unpublished;
      const filesGroupId = network.securityGroups.recordingFiles?.securityGroupId;
      if (unpublished === undefined || filesGroupId === undefined) throw new Error('recordingServices: the Data stack has no unpublished access point or the Network stack no recording files group');
      const files = fn('RecordingFiles', 'recordingFiles', 'scaler-recording-files', {
        timeout: FILES_TIMEOUT,
        reservedConcurrentExecutions: 1,
        vpc: network.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [ec2.SecurityGroup.fromSecurityGroupId(this, 'RecordingFilesSecurityGroup', filesGroupId, { mutable: false, allowAllOutbound: false })],
        environment: { FILES_ROOT: FILES_MOUNT },
      });
      // Not lambda.FileSystem.fromEfsAccessPoint: it grants ClientMount on "*" and ClientWrite without the access point
      // condition, and adds an ingress rule of its own. Mount and write here only through this one access point.
      (files.f.node.defaultChild as lambda.CfnFunction).fileSystemConfigs = [{ arn: unpublished.accessPointArn, localMountPath: FILES_MOUNT }];
      files.role.addToPolicy(new iam.PolicyStatement({
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [data.fileSystem.fileSystemArn],
        conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': unpublished.accessPointArn } },
      }));
      vpcAccess(files, 'recording files function');
      checkovSkip(files.f, 'CKV_AWS_116', 'Called synchronously by the retention run, which gets the answer or the error and counts it; a dead-letter queue would hold nothing.');
      const retention = fn('Retention', 'retention', 'scaler-retention', {
        timeout: RETENTION_TIMEOUT,
        reservedConcurrentExecutions: 1,
        retryAttempts: 0,
        maxEventAge: Duration.hours(1),
        environment: {
          STAGE: stage,
          DOMAIN: config.domain,
          PROBE_FUNCTION: retentionProbe.f.functionName,
          FILES_FUNCTION: files.f.functionName,
          SCALELITE_SECRET_ARN: data.secrets.scaleliteApiSecret.secretArn,
          TOPIC_ARN: this.topic.topicArn,
          METRIC_NAMESPACE,
          RETENTION_PARAMS: JSON.stringify({ days: config.bbb.recordingRetentionDays, maxPerRun: config.bbb.recordingRetentionMaxPerRun }),
        },
      });
      checkovSkip(retention.f, 'CKV_AWS_116', 'Started once a night by its schedule; a failed run fails its Errors alarm and the next night repeats it (each deletion is idempotent), a dead-letter queue would hold a stale start.');
      checkovSkip(retention.f, 'CKV_AWS_117', 'Outside the VPC on purpose, like the scaler: it reads a secret and writes CloudWatch and SNS, which a VPC without NAT gateway or interface endpoints cannot reach; Scalelite is reached only through the retention probe.');
      this.grantRetention(retention.role, data, key, retentionProbe.f, files.f);
      const retentionScheduleRole = new iam.Role(this, 'RetentionScheduleRole', {
        assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
          conditions: { StringEquals: { 'aws:SourceAccount': this.account }, ArnEquals: { 'aws:SourceArn': scheduleGroup.attrArn } },
        }),
        description: `${PROJECT_TAG} ${stage}: EventBridge Scheduler starts the retention run`,
      });
      retentionScheduleRole.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [retention.f.functionArn] }));
      const retentionSchedule = new scheduler.CfnSchedule(this, 'RetentionSchedule', {
        groupName,
        description: `${PROJECT_TAG} ${stage}: the recording retention run, every night`,
        scheduleExpression: RETENTION_SCHEDULE,
        scheduleExpressionTimezone: config.scaler.minHostsSchedule.timeZone,
        flexibleTimeWindow: { mode: 'OFF' },
        state: 'ENABLED',
        target: {
          arn: retention.f.functionArn,
          roleArn: retentionScheduleRole.roleArn,
          input: JSON.stringify({ mode: 'retention' }),
          // Unlike the minute run, a lost start is not repaired a minute later: retry the delivery within the hour.
          retryPolicy: { maximumRetryAttempts: 3, maximumEventAgeInSeconds: 3600 },
        },
      });
      retentionSchedule.node.addDependency(scheduleGroup, retentionScheduleRole.node.findChild('DefaultPolicy'));
      this.retention = {
        fn: retention.f,
        probe: retentionProbe.f,
        files: files.f,
        alarms: {
          errors: alarm('RetentionErrors', 'retention-errors', 'The recording retention run failed (a listing, a deletion, its report or its metrics); the next night repeats it, the log says which recording.', {
            metric: retention.f.metricErrors({ period: Duration.hours(1), statistic: 'Sum' }),
            threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
            treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
          }),
          missing: absence('RetentionMissing', 'retention-missing', 'No recording retention run finished on two days in a row: recordings stay beyond bbb.recordingRetentionDays.',
            metric('RecordingsExpired', 'SampleCount', Duration.days(1)), 2),
        },
      };
    }

    // An extra run when a slot host of this stage enters a lifecycle hook: the termination hook (by the scaler or by
    // anyone else), or the warm-up hook, so that a host leaving the warm pool goes on within seconds, not at the next
    // minute (an instance entering the pool also starts a run, which leaves it alone).
    new events.Rule(this, 'LifecycleRule', {
      description: `${PROJECT_TAG} ${stage}: run the scaler when a BigBlueButton host enters a lifecycle hook`,
      eventPattern: {
        source: ['aws.autoscaling'],
        detailType: ['EC2 Instance-terminate Lifecycle Action', 'EC2 Instance-launch Lifecycle Action'],
        detail: { LifecycleHookName: [TERMINATION_HOOK.name, WARM_UP_HOOK.name], AutoScalingGroupName: [{ prefix: `Bbb-${stage}-Media-` }] },
      },
      targets: [new targets.LambdaFunction(scaler.f, { retryAttempts: 0, maxEventAge: Duration.minutes(1) })],
    });
    // An extra run when any EC2 instance of the account and region starts or stops (landing S1-05b), so that the prefix
    // list bbb-<stage>-own-hosts follows a host within seconds, not at the next minute. The event names no tag, so it
    // cannot be held to this stage; a run for another instance only finds the list unchanged. Runs beyond the one at a
    // time are throttled and dropped after a minute (no retry): the minute run is the retry.
    new events.Rule(this, 'InstanceStateRule', {
      description: `${PROJECT_TAG} ${stage}: run the scaler when an EC2 instance starts or stops (prefix list bbb-${stage}-own-hosts)`,
      eventPattern: { source: ['aws.ec2'], detailType: ['EC2 Instance State-change Notification'], detail: { state: INSTANCE_STATES } },
      targets: [new targets.LambdaFunction(scaler.f, { retryAttempts: 0, maxEventAge: Duration.minutes(1) })],
    });

    this.alarms = {
      scalerErrors: alarm('ScalerErrors', 'errors', 'A scaler run failed (a step or a read); the next run repairs it, the log says which step.', {
        metric: scaler.f.metricErrors({ period: Duration.minutes(5), statistic: 'Sum' }),
        threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      heartbeatMissing: absence('HeartbeatMissing', 'heartbeat-missing', 'No scaler run finished in 5 minutes: no host is started or released, and a host in its termination hook gets no heartbeat (addendum 4.5).',
        metric('ScalerHeartbeat', 'SampleCount', Duration.minutes(1)), 5),
      probeErrors: alarm('ProbeErrors', 'probe-errors', 'The probe failed 5 times in 5 minutes: Scalelite or the hosts do not answer, or a request was refused; while Scalelite is unknown no host is released.', {
        metric: probe.f.metricErrors({ period: Duration.minutes(5), statistic: 'Sum' }),
        threshold: 5, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      // Lambda counts a refused call under Throttles, not Errors. 4 calls in flight
      // against 5 reserved (PROBE_CONCURRENCY) never throttle; 3 in 5 minutes mean the fan-out and the concurrency drifted
      // apart, and hosts go "unknown" once the SDK's retries are spent.
      probeThrottles: alarm('ProbeThrottles', 'probe-throttles', `The probe was throttled 3 times in 5 minutes: more calls in flight than its reserved concurrency (${PROBE_CONCURRENCY}); a host whose call is refused after the retries is unknown for that run and is not released. Check PROBE_PARALLEL in automation src/handlers/scaler.ts against PROBE_CONCURRENCY.`, {
        metric: probe.f.metricThrottles({ period: Duration.minutes(5), statistic: 'Sum' }),
        threshold: 3, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      drainTooLong: alarm('DrainTooLong', 'drain-too-long', `A host has been draining for more than ${config.scaler.drainNotifyHours} hours (scaler.drainNotifyHours); its meetings are reported, never ended, and it no longer holds a scale-in back. If it holds no meeting, a recording is stuck: ask the host for getRecordings with state=processing and re-process or delete that recording (cdk/README.md, Operations).`, {
        metric: metric('DrainHours', 'Maximum', Duration.minutes(5)),
        threshold: config.scaler.drainNotifyHours, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      // Rules 9e and 9f of the scaler. RetiringHosts is written only while slots of another generation than bbb.generation
      // exist: without them the alarm sees no data, which counts as fine, and a gap never completes the 3 minutes.
      generationEmpty: alarm('GenerationEmpty', 'generation-empty', `No host of a generation other than bbb.generation has run for 3 minutes: that generation is empty. Remove it from bbb.retiring in config/${stage}.json and deploy; the generation guard then lets the deploy delete its slots.`, {
        metric: metric('RetiringHosts', 'Maximum', Duration.minutes(1)),
        threshold: 0, evaluationPeriods: 3, datapointsToAlarm: 3, comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      // Landing S1-05b: OwnHostsDrift is written by every run that read the list; a list that stays off its target for
      // 3 runs (a refused change, a full list) means TURN relay to a new host and its egress fail.
      ownHostsDrift: alarm('OwnHostsDrift', 'own-hosts-drift', `The prefix list bbb-${stage}-own-hosts has differed from the public addresses of the running BigBlueButton and TURN hosts for 3 minutes: TURN cannot relay to a host that is not in it. The scaler log says why (list full: raise turn.ownHostsMaxEntries and the security group rule quota; change refused: check the scaler role).`, {
        metric: metric('OwnHostsDrift', 'Maximum', Duration.minutes(1)),
        threshold: 0, evaluationPeriods: 3, datapointsToAlarm: 3, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      startFailed: alarm('StartFailed', 'start-failed', 'A host slot was marked BROKEN: its start took longer than scaler.startTimeoutMin, or its host went offline. During a generation change the old generation serves on; if it repeats, go back to the old generation in the config.', {
        metric: metric('BrokenSlots', 'Maximum', Duration.minutes(1)),
        threshold: 0, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      // Rule 10d: OverdueHosts is written only with a maintenance block, so the alarm exists only with one (without it
      // the alarm watches a metric that never arrives and adds one alarm to the stage's count).
      ...(config.maintenance === undefined ? {} : {
        hostTooOld: alarm('HostTooOld', 'host-too-old', 'A BigBlueButton host is older than maintenance.hostMaxAgeHours plus the longest gap between two maintenance windows plus 24 hours: the scaler could not replace it in a window (no free slot, bbb.maxHosts 1, too many seats taken, or Scalelite unknown). Nobody is removed from a meeting; raise bbb.maxHosts or widen a window, or let the next window try again (cdk/README.md, Operations).', {
          metric: metric('OverdueHosts', 'Maximum', Duration.hours(1)),
          threshold: 0, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
      }),
      // recording.offHost (landing S1-06c): a recording that failed its attempts or could not start waits in the
      // dead-letter queue, its raw copy in queued/<id> on the hand-off access point.
      ...(!recordingOffHost(config) ? {} : {
        recordingDeadLetters: alarm('RecordingDeadLetters', 'recording-dead-letters', `A recording waits in the dead-letter queue bbb-${stage}-recording-dead-letters.fifo: its worker task failed 3 times or could not start. The recording is not published; its raw copy stays in queued/<id> on the hand-off access point. Read the task's log (/bbb/${stage}/recording-worker), then send the message back to the queue (cdk/README.md, Operations).`, {
          // By its name (deadLetterQueueName of recording-worker.ts), as Terraform's scaler module names it: no value from Media.
          metric: new cloudwatch.Metric({ namespace: 'AWS/SQS', metricName: 'ApproximateNumberOfMessagesVisible', dimensionsMap: { QueueName: deadLetterQueueName(config) }, statistic: 'Maximum', period: Duration.minutes(5) }),
          threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
        // Landing S1-06d: a message is taken within seconds (RunTask, then deleted); one that stays 15 minutes means
        // the starts fail or are throttled, and its recording waits with them.
        recordingQueueAge: alarm('RecordingQueueAge', 'recording-queue-age', `The oldest message in the recording queue bbb-${stage}-recordings.fifo has waited more than ${RECORDING_QUEUE_AGE_S / 60} minutes: recordings are not being started (RunTask failing or throttled, the recording start function failing). Read the log /bbb/${stage}/recording-start; a message that keeps failing goes to the dead-letter queue after its receives (cdk/README.md, Operations).`, {
          metric: new cloudwatch.Metric({ namespace: 'AWS/SQS', metricName: 'ApproximateAgeOfOldestMessage', dimensionsMap: { QueueName: queueName(config) }, statistic: 'Maximum', period: Duration.minutes(5) }),
          threshold: RECORDING_QUEUE_AGE_S, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
        // Landing S1-06f: the hand-off files function removes a raw copy 14 days after its last attempt (QUEUED_MAX_AGE_MS
        // of automation src/recording-handoff.ts); the scan writes StaleRecordings every minute, so this mails 12 days before.
        recordingQueuedStale: alarm('RecordingQueuedStale', 'recording-queued-stale', `A raw recording has waited more than 2 days in queued/ on the hand-off access point of ${stage}: it is not published, and 14 days after its last attempt the hand-off files function removes it (privacy and cost). Send its message back from the dead-letter queue bbb-${stage}-recording-dead-letters.fifo, or copy the recording out before then (cdk/README.md, Operations).`, {
          metric: metric('StaleRecordings', 'Maximum', Duration.minutes(5)),
          threshold: 0, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
        // Landing S1-06g: StaleRecordings is written only by a scan that finished, so its absence is the signal of a scan
        // that fails or stopped (absence, as heartbeat-missing: silent at creation, before the first scan).
        recordingScanMissing: absence('RecordingScanMissing', 'recording-scan-missing', `No hand-off scan of ${stage} finished in 5 minutes (StaleRecordings): no raw recording on the hand-off access point is sent to the queue, moved or removed, and the alarm recording-queued-stale cannot mail. Read the log /bbb/${stage}/recording-handoff (cdk/README.md, Operations).`,
          metric('StaleRecordings', 'SampleCount', Duration.minutes(1)), 5),
        // Landing S1-06f: a host could not hand a recording off (3 attempts, or no hand-off within 30 minutes); the
        // watcher of its recordings container writes the line, the metric filter of the base log group counts it.
        recordingHandoffFailed: alarm('RecordingHandoffFailed', 'recording-handoff-failed', `A BigBlueButton host of ${stage} could not hand a recording off to the hand-off access point (3 attempts, or none within 30 minutes): its raw recording is only on that host, and the scaler releases the host recording.handoffHoldMin after its meeting ended. Read the line in /bbb/${stage}/bbb-base-<generation> (recordingHandoff failed: the record id and the reason), fix the cause, and run rap-enqueue.rb sanity <id> in that host's recordings container before then (cdk/README.md, Operations).`, {
          metric: metric('HandoffFailures', 'Sum', Duration.minutes(5)),
          threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
        // Landing S1-06f: with the norecord markers of S1-06e a hold that runs out is no normal case any more.
        recordingHoldExpired: alarm('RecordingHoldExpired', 'recording-hold-expired', `A host of ${stage} was released, or one of its record keys left the tag, while the key's recording was not yet handed off (HandoffHoldExpired): that recording may be lost, the tag was full, or the host's program recording_norecord is dead and every recordable meeting nobody recorded now holds its host the full recording.handoffHoldMin. The scaler log /bbb/${stage}/scaler names the slots in a line HandoffHoldExpired: <slots> in each run that counts them; read it, and the recordings container's log of that host (cdk/README.md, Operations).`, {
          metric: metric('HandoffHoldExpired', 'Sum', Duration.minutes(5)),
          threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
        // Landing S1-06j (REC-1): the hand-off holds a key within seconds of its meeting's end; one still pending after
        // 10 minutes (HANDOFF_SLOW_MIN of automation src/decide.ts) shows a dead recording_norecord or a hand-off that
        // hangs, on any host and long before recording-hold-expired.
        recordingHandoffSlow: alarm('RecordingHandoffSlow', 'recording-handoff-slow', `A record key of ${stage} is not in the hand-off 10 minutes or more after its meeting ended (HandoffSlow); the hand-off normally holds it within seconds. The host's program recording_norecord may be dead, or its hand-off hangs or fails: the host is then held until recording.handoffHoldMin runs out, and a recording not handed off by then may be lost. The scaler log /bbb/${stage}/scaler names the slot and the record key in a line HandoffSlow: <slot> <key> in each run that counts one; read the recordings container's log of that host (cdk/README.md, Operations).`, {
          metric: metric('HandoffSlow', 'Maximum', Duration.minutes(5)),
          threshold: 0, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
      }),
    };

    this.scaler = scaler.f;
    this.probe = probe.f;
    this.operations = operations(this, { config, cluster, data, frontend, media, topic: this.topic, scaler: scaler.f, probe: probe.f, retention: this.retention !== undefined });
  }

  /** The scaler's rights, resource by resource. No ECS, Route 53 or IAM right; no deleteServer or panic.
   *  CompleteLifecycleAction covers both hooks (bbb-drain, bbb-warm-up): the same action on the same slot groups. */
  private grantScaler(role: iam.Role, config: Config, data: DataStack, key: kms.IKey, probe: lambda.IFunction, ownHosts: string) {
    // Reads without a resource-level form in the service authorization reference. DescribeWarmPool for the
    // slots' warm pools; GetMetricData for the CPU signal (no resource form for metrics, no namespace condition);
    // DescribeManagedPrefixLists for the version and size of the list of own hosts.
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['autoscaling:DescribeAutoScalingGroups', 'autoscaling:DescribeWarmPool', 'cloudwatch:GetMetricData', 'ec2:DescribeInstances', 'ec2:DescribeManagedPrefixLists', 'elasticloadbalancing:DescribeTargetHealth'],
      resources: ['*'],
    }));
    // The one prefix list the scaler keeps (landing S1-05b): its entries and their change, nothing else of EC2.
    role.addToPolicy(new iam.PolicyStatement({ actions: ['ec2:GetManagedPrefixListEntries', 'ec2:ModifyManagedPrefixList'], resources: [ownHosts] }));
    // Writes only on the slot groups of this project and stage: the group names come from CloudFormation, and an
    // import from the Media stack would block replacing a generation (an export in use cannot change).
    const slotGroups = {
      StringEquals: { 'aws:ResourceTag/project': PROJECT_TAG, 'aws:ResourceTag/stage': config.stage },
      Null: { [`aws:ResourceTag/${SLOT_TAG}`]: 'false' },
    };
    const groups = `arn:${this.partition}:autoscaling:${this.region}:${this.account}:autoScalingGroup:*:autoScalingGroupName/*`;
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['autoscaling:SetDesiredCapacity', 'autoscaling:CompleteLifecycleAction', 'autoscaling:RecordLifecycleActionHeartbeat'],
      resources: [groups],
      conditions: slotGroups,
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['autoscaling:CreateOrUpdateTags', 'autoscaling:DeleteTags'],
      resources: [groups],
      conditions: { ...slotGroups, 'ForAllValues:StringLike': { 'aws:TagKeys': [`${SCALER_TAG_PREFIX}*`] } },
    }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'], conditions: { StringEquals: { 'cloudwatch:namespace': METRIC_NAMESPACE } } }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [this.topic.topicArn] }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [data.secrets.scaleliteApiSecret.secretArn, data.secrets.bbbSharedSecret.secretArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${this.region}.amazonaws.com` } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `sns.${this.region}.amazonaws.com` } },
    }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [probe.functionArn] }));
    // recording.offHost (landing S1-06d): the hand-off files function of Media, by its name (no value from Media), which
    // answers only which record keys are in ready/, queued/ or done/ to this caller.
    if (recordingOffHost(config)) {
      role.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${handoffFilesName(config)}`] }));
    }
    nagAcknowledge(role, 'AwsSolutions-IAM5[Resource::*]',
      'DescribeAutoScalingGroups, DescribeWarmPool, DescribeInstances, DescribeManagedPrefixLists, DescribeTargetHealth and GetMetricData (a read of metric values) have no resource-level permission; PutMetricData has none either and is held to the namespace BBB/Cluster by its condition.');
    nagAcknowledge(role, `AwsSolutions-IAM5[Resource::${groups}]`,
      'Only Auto Scaling groups tagged with this project, this stage and bbb:slot (the conditions); the names come from CloudFormation and an import would block a generation change. Tags only under bbb:scaler:.');
    nagAcknowledge(role, 'AwsSolutions-IAM5[Action::kms:GenerateDataKey*]',
      'SNS with a customer managed key: the publisher needs GenerateDataKey for the topic\'s key, held to SNS by kms:ViaService.');
  }

  /** The retention run's rights: no Auto Scaling, ELB, EC2 or BigBlueButton secret; one secret, one topic,
   *  the metric namespace, its own probe and the recording files function. What it may do at Scalelite is the
   *  retention probe's allowlist; what it may do on EFS is the recording files function's own checks. */
  private grantRetention(role: iam.Role, data: DataStack, key: kms.IKey, probe: lambda.IFunction, files: lambda.IFunction) {
    role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'], conditions: { StringEquals: { 'cloudwatch:namespace': METRIC_NAMESPACE } } }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [this.topic.topicArn] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [data.secrets.scaleliteApiSecret.secretArn] }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${this.region}.amazonaws.com` } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `sns.${this.region}.amazonaws.com` } },
    }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [files.functionArn, probe.functionArn] }));
    nagAcknowledge(role, 'AwsSolutions-IAM5[Resource::*]', 'PutMetricData has no resource-level permission and is held to the namespace BBB/Cluster by its condition.');
    nagAcknowledge(role, 'AwsSolutions-IAM5[Action::kms:GenerateDataKey*]',
      'SNS with a customer managed key: the publisher needs GenerateDataKey for the topic\'s key, held to SNS by kms:ViaService.');
  }
}
