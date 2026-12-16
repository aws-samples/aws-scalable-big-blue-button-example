import { CfnResource, Duration, Stack, StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge, NODE24_RUNTIME } from './checks';
import { Config, PROJECT_TAG, recordingHoldMin, recordingOffHost } from './config';
import { DataStack } from './data-stack';
import { automationBuild } from './deploy-helpers';
import { EksClusterStack } from './eks-cluster-stack';
import { EksMediaStack } from './eks-media-stack';
import { FrontendStack } from './frontend-stack';
import { NetworkStack } from './network-stack';
import { ALARM_FAMILIES, eksOperations } from './operations';
import { handoffFilesName } from './recording-worker';
import { checkEnvironment, METRIC_NAMESPACE, PROBE_CONCURRENCY, PROBE_TIMEOUT, SCALER_PARAMS_MAX_BYTES, SCALER_TIMEOUT, SCHEDULE } from './scaler-stack';

/** The Kubernetes groups of the kube functions (assets/k8s/rbac.json binds their Roles and the ClusterRole bbb-scaler-nodes). */
export const KUBE_GROUPS = { scaler: 'bbb-scaler', guard: 'bbb-generation-guard' } as const;
/** One read of the kube function: four lists of the Kubernetes API, each at most 10 s (automation src/k8s.ts TIMEOUT_MS). */
export const KUBE_TIMEOUT = Duration.seconds(30);
/** The scaler's kube calls in flight: one at a time, and one of an earlier run still going after that run ended. */
export const KUBE_CONCURRENCY = 2;
/** The ENI actions of AWSLambdaVPCAccessExecutionRole, as ScalerStack writes them out (the guard's kube function too). */
export const VPC_ACTIONS = ['ec2:CreateNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeSubnets', 'ec2:DeleteNetworkInterface', 'ec2:AssignPrivateIpAddresses', 'ec2:UnassignPrivateIpAddresses'];

export interface EksScalerStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly cluster: EksClusterStack;
  /** Landing E09: the load balancers, target groups and TURN of the alarms and the dashboard. */
  readonly frontend: FrontendStack;
  readonly media: EksMediaStack;
}

/**
 * The Scaler layer of platform eks (landing E07, eks-design.md 4.2 and 8), in a file of its own so that scaler-stack.ts
 * (platform ecs) stays as it was. The same scaler and probe as ScalerStack, with these differences:
 * - Function `scaler` runs handler index.scalerEks: it reads and changes the slot Deployments through function `kube`
 *   instead of Auto Scaling, and has no Auto Scaling, EC2 instance or warm pool right.
 * - Function `kube` (handler index.kube, KUBE_CALLS=scaler) in the isolated subnets with the applier's group (HTTPS to the
 *   private Kubernetes API and the S3 gateway endpoint only). Its role has no AWS right but its log stream and its network
 *   interfaces; its access entry gives it the Kubernetes group bbb-scaler and no access policy, so it can do exactly what
 *   the Role bbb-scaler and the ClusterRole bbb-scaler-nodes of assets/k8s/rbac.json allow: scale and annotate the
 *   Deployments of bbb-media, read and delete its pods, read its TargetGroupBindings and the nodes.
 * - Its alarms are the scaler's own (errors, heartbeat-missing, probe-errors, kube-errors, host-too-old; since landing
 *   E09b also probe-throttles, drain-too-long, generation-empty, own-hosts-drift and start-failed, with the formulas of
 *   ScalerStack, as decide() writes the same metrics here; since landing E12b nodes-without-external-ip, on the metric
 *   NodesWithoutExternalIp that only scaler-eks.ts writes) and, since landing E09, those of eksOperations()
 *   (operations.ts) with the dashboard. retention-errors and retention-missing come with the retention run of platform
 *   eks: without it there is no function and no metric RecordingsExpired to watch.
 * - Every minute from EventBridge Scheduler; no lifecycle or instance state rule (no hook; Auto Mode's instances carry no
 *   tag of the stage, spike F-1).
 */
export class EksScalerStack extends Stack {
  readonly scaler: lambda.Function;
  readonly probe: lambda.Function;
  readonly kube: lambda.Function;
  readonly topic: sns.Topic;
  readonly alarms: Record<'scalerErrors' | 'heartbeatMissing' | 'probeErrors' | 'probeThrottles' | 'kubeErrors' | 'hostTooOld' | 'drainTooLong' | 'generationEmpty' | 'startFailed' | 'ownHostsDrift' | 'nodesWithoutExternalIp', cloudwatch.Alarm>;
  readonly operations: ReturnType<typeof eksOperations>;

  constructor(scope: Construct, id: string, props: EksScalerStackProps) {
    super(scope, id, props);
    const { config, network, data, cluster } = props;
    const eksApplier = network.securityGroups.eksApplier;
    if (!config.eks || !config.maintenance || !eksApplier) throw new Error('EksScalerStack needs platform eks with its maintenance block');
    const stage = config.stage;
    const key = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);
    const build = automationBuild();
    const environments = build.environment as unknown as Record<string, Record<string, string>>;
    const code = lambda.Code.fromAsset(build.zip);
    const fn = (name: string, handler: string, logName: string, extra: Partial<lambda.FunctionProps>) => {
      const role = new iam.Role(this, `${name}Role`, { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'), description: `${PROJECT_TAG} ${stage}: ${name.toLowerCase()} function` });
      const logGroup = cluster.logGroup(this, logName);
      role.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }));
      cluster.grantLogKey(role);
      const f = new lambda.Function(this, name, {
        description: `${PROJECT_TAG} ${stage}: ${name.toLowerCase()} (platform eks)`,
        runtime: lambda.Runtime.NODEJS_24_X, architecture: lambda.Architecture.ARM_64, code, handler: `index.${handler}`, role, logGroup, memorySize: 256, ...extra,
      });
      checkEnvironment(handler, extra.environment ?? {}, environments[handler]);
      (f.node.defaultChild as lambda.CfnFunction).addOverride('DependsOn', [this.getLogicalId(role.node.findChild('DefaultPolicy').node.defaultChild as CfnResource)]);
      checkovSkip(f, 'CKV_AWS_173', 'The environment holds names, ARNs, the cluster endpoint, its public CA certificate and configuration values, no secret; the scaler reads both secrets from Secrets Manager at each run.');
      nagAcknowledge(f, 'AwsSolutions-L1', NODE24_RUNTIME);
      return { f, role };
    };
    const inVpc = (p: { role: iam.Role; f: lambda.Function }, what: string) => {
      p.role.addToPolicy(new iam.PolicyStatement({ actions: VPC_ACTIONS, resources: ['*'] }));
      checkovSkip(p.role.node.findChild('DefaultPolicy'), 'CKV_AWS_111', `Exactly the network interface actions of the AWS managed policy AWSLambdaVPCAccessExecutionRole, with its resource "*": Lambda creates and deletes the ${what}'s interfaces with the function's role, in the subnets and the security group the function names.`);
      nagAcknowledge(p.role, 'AwsSolutions-IAM5[Resource::*]', `The ENI actions Lambda needs to attach the ${what} to the VPC (the AWSLambdaVPCAccessExecutionRole set, written out): DescribeNetworkInterfaces has no resource-level permission, and the interfaces exist only after Lambda creates them.`);
      checkovSkip(p.f, 'CKV_AWS_116', `Called synchronously by the scaler, which gets the answer or the error; a dead-letter queue would hold nothing.`);
    };

    const probe = fn('Probe', 'probe', 'scaler-probe', {
      timeout: PROBE_TIMEOUT, reservedConcurrentExecutions: PROBE_CONCURRENCY, vpc: network.vpc, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [ec2.SecurityGroup.fromSecurityGroupId(this, 'ProbeSecurityGroup', network.securityGroups.probe.securityGroupId, { mutable: false, allowAllOutbound: false })],
      environment: { PROBE_DOMAIN: config.domain, PROBE_VPC_CIDR: config.vpcCidr, PROBE_CALLS: 'scaler', PROBE_CHAT_MESSAGE: JSON.stringify(config.maintenance.chatMessage ?? null) },
    });
    inVpc(probe, 'probe');

    const kube = fn('Kube', 'kube', 'scaler-kube', {
      timeout: KUBE_TIMEOUT, reservedConcurrentExecutions: KUBE_CONCURRENCY, vpc: network.vpc, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [ec2.SecurityGroup.fromSecurityGroupId(this, 'KubeSecurityGroup', eksApplier.securityGroupId, { mutable: false, allowAllOutbound: false })],
      environment: { CLUSTER_NAME: cluster.clusterName, CLUSTER_ENDPOINT: cluster.cluster.attrEndpoint, CLUSTER_CA: cluster.caData, KUBE_CALLS: 'scaler' },
    });
    inVpc(kube, 'kube function');
    // Its Kubernetes identity: the group bbb-scaler and no access policy (the RBAC of assets/k8s/rbac.json decides).
    const access = new eks.CfnAccessEntry(this, 'KubeAccess', { clusterName: cluster.clusterName, principalArn: kube.role.roleArn, type: 'STANDARD', kubernetesGroups: [KUBE_GROUPS.scaler] });
    // The function's DependsOn names its role policy (fn above) and now the access entry too: its first call is authorized.
    (kube.f.node.defaultChild as lambda.CfnFunction).addOverride('DependsOn', [this.getLogicalId(kube.role.node.findChild('DefaultPolicy').node.defaultChild as CfnResource), this.getLogicalId(access)]);

    this.topic = new sns.Topic(this, 'Topic', { displayName: `BigBlueButton ${stage} scaler`, masterKey: key, enforceSSL: true });
    this.topic.addSubscription(new subscriptions.EmailSubscription(config.alertEmail));
    this.topic.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')], actions: ['sns:Publish'], resources: [this.topic.topicArn],
      conditions: { StringEquals: { 'aws:SourceAccount': this.account }, ArnLike: { 'aws:SourceArn': ALARM_FAMILIES.map((family) => `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:bbb-${stage}-${family}-*`) } },
    }));

    const holdMin = recordingHoldMin(config);
    const urgentAgeHours = config.eks.nodeMaxAgeHours - config.scaler.drainNotifyHours;
    const params = {
      ...config.scaler, generation: config.bbb.generation, minHosts: config.bbb.minHosts, maxHosts: config.bbb.maxHosts, maintenance: config.maintenance,
      ...(holdMin !== undefined ? { recordingHoldMin: holdMin } : {}), urgentAgeHours,
    };
    const scalerParams = JSON.stringify(params);
    if (Buffer.byteLength(scalerParams) > SCALER_PARAMS_MAX_BYTES) throw new Error(`SCALER_PARAMS of the scaler function takes ${Buffer.byteLength(scalerParams)} bytes, more than ${SCALER_PARAMS_MAX_BYTES}`);
    const scaler = fn('Scaler', 'scalerEks', 'scaler', {
      timeout: SCALER_TIMEOUT, reservedConcurrentExecutions: 1, retryAttempts: 0, maxEventAge: Duration.minutes(1),
      environment: {
        STAGE: stage, DOMAIN: config.domain, PROBE_FUNCTION: probe.f.functionName, KUBE_FUNCTION: kube.f.functionName,
        SCALELITE_SECRET_ARN: data.secrets.scaleliteApiSecret.secretArn, BBB_SECRET_ARN: data.secrets.bbbSharedSecret.secretArn,
        TOPIC_ARN: this.topic.topicArn, METRIC_NAMESPACE, OWN_HOSTS_LIST_ID: network.ownHosts.attrPrefixListId, SCALER_PARAMS: scalerParams,
      },
    });
    checkovSkip(scaler.f, 'CKV_AWS_116', 'Started by the schedule every minute; a lost run is repaired by the next one (decide() is idempotent), a dead-letter queue would hold stale events.');
    checkovSkip(scaler.f, 'CKV_AWS_117', 'Outside the VPC on purpose: it calls ELB, EC2 (the prefix list), CloudWatch, SNS, Secrets Manager and Lambda, which a VPC without NAT gateway or interface endpoints cannot reach; the hosts go through the probe, the Kubernetes API through the kube function.');
    this.grantScaler(scaler.role, config, data, key, [probe.f, kube.f], network.ownHosts.attrArn);

    const groupName = `bbb-${stage}-scaler`;
    const scheduleGroup = new scheduler.CfnScheduleGroup(this, 'ScheduleGroup', { name: groupName });
    const scheduleRole = new iam.Role(this, 'ScheduleRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account }, ArnEquals: { 'aws:SourceArn': scheduleGroup.attrArn } } }),
      description: `${PROJECT_TAG} ${stage}: EventBridge Scheduler starts the scaler`,
    });
    scheduleRole.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [scaler.f.functionArn] }));
    const schedule = new scheduler.CfnSchedule(this, 'Schedule', {
      groupName, description: `${PROJECT_TAG} ${stage}: the scaler, every minute`, scheduleExpression: SCHEDULE, scheduleExpressionTimezone: 'UTC', flexibleTimeWindow: { mode: 'OFF' }, state: 'ENABLED',
      target: { arn: scaler.f.functionArn, roleArn: scheduleRole.roleArn, input: JSON.stringify({ source: 'schedule' }), retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 60 } },
    });
    schedule.node.addDependency(scheduleGroup, scheduleRole.node.findChild('DefaultPolicy'));

    const notify = new actions.SnsAction(this.topic);
    const alarm = (id: string, name: string, description: string, p: Omit<cloudwatch.AlarmProps, 'alarmName' | 'alarmDescription'>) => {
      const a = new cloudwatch.Alarm(this, id, { alarmName: `bbb-${stage}-scaler-${name}`, alarmDescription: description, ...p });
      a.addAlarmAction(notify);
      return a;
    };
    const metric = (metricName: string, statistic: string, period: Duration) => new cloudwatch.Metric({ namespace: METRIC_NAMESPACE, metricName, dimensionsMap: { Stage: stage }, statistic, period });
    const errors = (f: lambda.Function, threshold: number) => ({
      metric: f.metricErrors({ period: Duration.minutes(5), statistic: 'Sum' }), threshold, evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const heartbeat = alarm('HeartbeatMissing', 'heartbeat-missing', 'No scaler run finished in 5 minutes: no host is started or released. Notified as INSUFFICIENT_DATA: no data point in 5 periods.', {
      metric: metric('ScalerHeartbeat', 'SampleCount', Duration.minutes(1)), threshold: 1, evaluationPeriods: 5, datapointsToAlarm: 5,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.MISSING,
    });
    heartbeat.addInsufficientDataAction(notify);
    this.alarms = {
      scalerErrors: alarm('ScalerErrors', 'errors', 'A scaler run failed (a step or a read); the next run repairs it, the log says which step.', errors(scaler.f, 1)),
      heartbeatMissing: heartbeat,
      probeErrors: alarm('ProbeErrors', 'probe-errors', 'The probe failed 5 times in 5 minutes: Scalelite or the hosts do not answer, or a request was refused; while Scalelite is unknown no host is released.', errors(probe.f, 5)),
      // Landing E09b: the alarms of ScalerStack on the metrics decide() and the probe write here as on ECS (act-eks.ts
      // carries PutMetrics out with act.ts, OwnHostsDrift comes from scaler-eks.ts); formulas, thresholds and missing
      // data as there, the texts where platform eks differs.
      probeThrottles: alarm('ProbeThrottles', 'probe-throttles', `The probe was throttled 3 times in 5 minutes: more calls in flight than its reserved concurrency (${PROBE_CONCURRENCY}); a host whose call is refused after the retries is unknown for that run and is not released. Check PROBE_PARALLEL in automation src/handlers/scaler.ts against PROBE_CONCURRENCY.`, {
        ...errors(probe.f, 3), metric: probe.f.metricThrottles({ period: Duration.minutes(5), statistic: 'Sum' }),
      }),
      drainTooLong: alarm('DrainTooLong', 'drain-too-long', `A host has been draining for more than ${config.scaler.drainNotifyHours} hours (scaler.drainNotifyHours); its meetings are reported, never ended by the scaler, and it no longer holds a scale-in back. If it holds no meeting, a recording is stuck: ask the host for getRecordings with state=processing and re-process or delete that recording (cdk/README.md, Operations).`, {
        metric: metric('DrainHours', 'Maximum', Duration.minutes(5)), threshold: config.scaler.drainNotifyHours, evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      // RetiringHosts is written only while slots of another generation than bbb.generation exist (rules 9e, 9f).
      generationEmpty: alarm('GenerationEmpty', 'generation-empty', `No host of a generation other than bbb.generation has run for 3 minutes: that generation is empty. Remove it from bbb.retiring in config/${stage}.json and deploy; the generation guard refuses that deploy only while a slot of it still runs.`, {
        metric: metric('RetiringHosts', 'Maximum', Duration.minutes(1)), threshold: 0, evaluationPeriods: 3, datapointsToAlarm: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      ownHostsDrift: alarm('OwnHostsDrift', 'own-hosts-drift', `The prefix list bbb-${stage}-own-hosts has differed from the public addresses (ExternalIP) of the nodes of the running slot pods and of the NodePool turn for 3 minutes: TURN cannot relay to a host that is not in it. The scaler log says why (list full: raise turn.ownHostsMaxEntries and the security group rule quota; change refused: check the scaler role). A node without ExternalIP is left out of the target and does not raise this alarm (nodes-without-external-ip counts it); the scaler log names it (has no public IPv4 yet).`, {
        metric: metric('OwnHostsDrift', 'Maximum', Duration.minutes(1)), threshold: 0, evaluationPeriods: 3, datapointsToAlarm: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      // Landing E12b (E09b-verify point 2): the nodes own-hosts-drift cannot see, written by scaler-eks.ts every run;
      // the formula of own-hosts-drift.
      nodesWithoutExternalIp: alarm('NodesWithoutExternalIp', 'nodes-without-external-ip', `For 3 minutes a node of a running slot pod or of the NodePool turn has had no ExternalIP: it is not in the prefix list bbb-${stage}-own-hosts, so TURN cannot relay to or from it. The scaler log names the node (has no public IPv4 yet); kubectl get nodes -o wide shows its addresses (column EXTERNAL-IP).`, {
        metric: metric('NodesWithoutExternalIp', 'Maximum', Duration.minutes(1)), threshold: 0, evaluationPeriods: 3, datapointsToAlarm: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      startFailed: alarm('StartFailed', 'start-failed', 'A host slot was marked BROKEN: its pod\'s start took longer than scaler.startTimeoutMin, or its host went offline. During a generation change the old generation serves on; if it repeats, go back to the old generation in the config.', {
        metric: metric('BrokenSlots', 'Maximum', Duration.minutes(1)), threshold: 0, evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
      kubeErrors: alarm('KubeErrors', 'kube-errors', 'The kube function failed 3 times in 5 minutes: the Kubernetes API does not answer or refuses the scaler (its access entry, the RBAC of assets/k8s/rbac.json); a run that cannot read the slots acts on nothing.', errors(kube.f, 3)),
      hostTooOld: alarm('HostTooOld', 'host-too-old', `A BigBlueButton node is older than maintenance.hostMaxAgeHours plus the longest gap between two maintenance windows plus 24 hours: the scaler could not replace it in a window. EKS Auto Mode ends it at eks.nodeMaxAgeHours (${config.eks.nodeMaxAgeHours}) plus eks.forcedDrainHours (${config.eks.forcedDrainHours}) hours whatever it holds; from ${urgentAgeHours} hours the scaler replaces it outside a window too. Raise bbb.maxHosts or widen a window.`, {
        metric: metric('OverdueHosts', 'Maximum', Duration.hours(1)), threshold: 0, evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    };
    this.scaler = scaler.f;
    this.probe = probe.f;
    this.kube = kube.f;
    // Landing E09: the alarms of what serves participants and the dashboard bbb-<stage> (operations.ts).
    this.operations = eksOperations(this, { config, clusterName: cluster.clusterName, data, frontend: props.frontend, turn: props.media.turn, topic: this.topic, scaler: scaler.f, probe: probe.f, kube: kube.f, urgentAgeHours });
  }

  /** The scaler's rights on platform eks, statement by statement: no Auto Scaling, no EC2 instance read, no IAM, no EKS API. */
  private grantScaler(role: iam.Role, config: Config, data: DataStack, key: kms.IKey, invoke: lambda.IFunction[], ownHosts: string) {
    role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudwatch:GetMetricData', 'ec2:DescribeManagedPrefixLists', 'elasticloadbalancing:DescribeTargetHealth'], resources: ['*'] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['ec2:GetManagedPrefixListEntries', 'ec2:ModifyManagedPrefixList'], resources: [ownHosts] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'], conditions: { StringEquals: { 'cloudwatch:namespace': METRIC_NAMESPACE } } }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['sns:Publish'], resources: [this.topic.topicArn] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [data.secrets.scaleliteApiSecret.secretArn, data.secrets.bbbSharedSecret.secretArn] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['kms:Decrypt'], resources: [key.keyArn], conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${this.region}.amazonaws.com` } } }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['kms:Decrypt', 'kms:GenerateDataKey*'], resources: [key.keyArn], conditions: { StringEquals: { 'kms:ViaService': `sns.${this.region}.amazonaws.com` } } }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: invoke.map((f) => f.functionArn) }));
    if (recordingOffHost(config)) {
      role.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${handoffFilesName(config)}`] }));
    }
    nagAcknowledge(role, 'AwsSolutions-IAM5[Resource::*]', 'DescribeManagedPrefixLists, DescribeTargetHealth and GetMetricData (a read of metric values) have no resource-level permission; PutMetricData has none either and is held to the namespace BBB/Cluster by its condition.');
    nagAcknowledge(role, 'AwsSolutions-IAM5[Action::kms:GenerateDataKey*]', 'SNS with a customer managed key: the publisher needs GenerateDataKey for the topic\'s key, held to SNS by kms:ViaService.');
  }
}
