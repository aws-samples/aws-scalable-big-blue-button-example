import { Duration, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import { ClusterStack } from './cluster-stack';
import { Config, recordingOffHost } from './config';
import { DataStack } from './data-stack';
import { FrontendStack } from './frontend-stack';
import { MediaStack } from './media-stack';
import { deadLetterQueueName, queueName } from './recording-worker';

/**
 * The alarms of what serves participants, beside the scaler's own, and one dashboard per stage.
 * They live in the Scaler stack, which already owns the topic and deploys last: the topic's name is generated, so an
 * alarm in the Frontend, Data or Media stack would need its ARN from a stack that deploys after it (or a new topic and a
 * new mail confirmation). The dimensions here (load balancer and target group full names, service names, the Valkey
 * replication group) are CloudFormation exports of the earlier stacks; the dashboard needs the same values, so the
 * alarms add no export of their own.
 */

/** The alarm families on the topic, bbb-<stage>-<family>-*: the topic policy lets CloudWatch publish for these only. */
export const ALARM_FAMILIES = ['scaler', 'frontend', 'data', 'media'] as const;
/** frontend-5xx: below this many requests in 5 minutes the rate counts as 0 (a few errors on a quiet stage are no outage). */
export const MIN_REQUESTS = 50;
/** frontend-5xx: percent of requests answered with a 5xx, by the ALB or by a target. */
export const ERROR_RATE_PERCENT = 5;
/** data-aurora-cpu, data-valkey-cpu-*, data-valkey-memory-*: percent, averaged (memory: highest) over 15 minutes. */
export const DATABASE_CPU_PERCENT = 90;
export const CACHE_CPU_PERCENT = 80;
export const CACHE_MEMORY_PERCENT = 80;
/** media-turn-cpu: percent, the busiest TURN host over 15 minutes. */
export const TURN_CPU_PERCENT = 80;
/** media-turn-targets: minutes with too few healthy TURN hosts in a row that breach. */
export const TURN_MISSING_MINUTES = 5;
/** media-turn-targets: a minute counts only from the TURN group's 6th minute with desired capacity data on (first start). */
export const TURN_START_MINUTES = 6;
/** The dashboard grid: two widgets per row. */
const WIDTH = 12;
const HEIGHT = 6;

export interface OperationsProps {
  readonly config: Config;
  readonly cluster: ClusterStack;
  readonly data: DataStack;
  readonly frontend: FrontendStack;
  readonly media: MediaStack;
  readonly topic: sns.ITopic;
  readonly scaler: lambda.IFunction;
  readonly probe: lambda.IFunction;
  /** The retention run exists (recordingServices): the dashboard shows its metrics. */
  readonly retention: boolean;
}

interface Spec {
  readonly description: string;
  readonly metric: cloudwatch.IMetric;
  readonly threshold: number;
  readonly periods: number;
  readonly datapoints: number;
  readonly operator: cloudwatch.ComparisonOperator;
  readonly missing: cloudwatch.TreatMissingData;
}

const { GREATER_THAN_THRESHOLD: GT, GREATER_THAN_OR_EQUAL_TO_THRESHOLD: GTE, LESS_THAN_THRESHOLD: LT } = cloudwatch.ComparisonOperator;
const { BREACHING, NOT_BREACHING } = cloudwatch.TreatMissingData;
const pascal = (key: string) => key.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join('');

/** The Valkey nodes of the replication group: <id>-001, and <id>-002 with cacheAzMode cross-az (numCacheClusters). */
export const cacheNodes = (config: Config): string[] => (config.cacheAzMode === 'cross-az' ? ['001', '002'] : ['001']);

/** The alarms by key (alarm name bbb-<stage>-<key>), each to the topic, and the dashboard bbb-<stage>. */
export function operations(stack: Stack, props: OperationsProps): { alarms: Record<string, cloudwatch.Alarm>; dashboard: cloudwatch.CfnDashboard } {
  const { config, cluster, data, frontend, media, topic, scaler, probe } = props;
  const stage = config.stage;
  const metric = (namespace: string, metricName: string, dimensionsMap: Record<string, string>, statistic: string, seconds: number) =>
    new cloudwatch.Metric({ namespace, metricName, dimensionsMap, statistic, period: Duration.seconds(seconds) });
  const alb = frontend.loadBalancer.loadBalancerFullName;
  const clusterName = cluster.hosts.clusterName;
  // By name, as Terraform orders a map's keys (the dashboard's lines).
  const services = Object.entries(frontend.services).sort(([a], [b]) => (a < b ? -1 : 1));
  const turn = media.turn;
  const shared = sharedSpecs(config, frontend, data, 'ECS replaces a failed task by itself.');

  const specs: Record<string, Spec> = {
    ...shared.frontend,
    // Container Insights (cluster setting containerInsights, Cluster stack) writes the count each minute for every
    // service, 0 included; no data at all breaches, as for the target groups: the services exist before this stack.
    ...Object.fromEntries(services.map(([name, service]) => {
      const desired = (service.node.defaultChild as ecs.CfnService).desiredCount as number;
      return [`frontend-${name}-tasks`, {
        description: `Fewer than ${desired} task(s) of ${name} ran for 5 minutes. ECS keeps restarting it; look at the service's events (stopped reason) and its log /bbb/${stage}/${name}.`,
        metric: metric('ECS/ContainerInsights', 'RunningTaskCount', { ClusterName: clusterName, ServiceName: service.serviceName }, 'Maximum', 60),
        threshold: desired, periods: 5, datapoints: 5, operator: LT, missing: BREACHING,
      } satisfies Spec];
    })),
    ...shared.data,
    // As for the ALB target groups: the NLB reports each minute, the groups exist before this stack. The lower of the
    // two counts: a host whose coturn fails on TLS 443 or on UDP 3478 is missing for those participants.
    // The missing hosts, desired capacity minus healthy, not turn.hosts as a fixed threshold (landing RC5, finding D14):
    // CloudWatch evaluates a new threshold against the datapoints it already holds, so after a deploy that raised
    // turn.hosts the last 5 minutes (still the old count) breached at once, before the new host could be healthy. The
    // group's own desired capacity (group metric, 1 minute, no charge) rises in the same minute as the deploy, and a new
    // host is healthy within about a minute (test1: 40 s), so 5 breaching minutes in a row stay a real outage.
    // No desired capacity data counts as 0 wanted hosts (landing S1-06k, REC-2): a new alarm judges the 5 minutes
    // before its creation at once, when on a new stage neither the group nor the NLB existed; with turn.hosts there
    // they gave turn.hosts - 0 and mailed at every first deploy. The group reports its desired capacity every minute
    // while it exists, so a group with too few healthy hosts still breaches.
    // The first start of a new group does not count (landing S1-06l, TF-REC): its host was healthy 5 minutes after the
    // group (one launch failed for lack of capacity in a zone) and the alarm mailed. A minute counts only once the
    // group has reported its desired capacity for TURN_START_MINUTES minutes in the range the alarm reads; with
    // TURN_MISSING_MINUTES of TURN_MISSING_MINUTES + TURN_START_MINUTES - 1 periods, a group that existed for the
    // whole range counts exactly its last TURN_MISSING_MINUTES minutes, as before: an outage in operation mails as
    // early as before, and a first start mails only from its 10th minute without a healthy host (cdk/README.md).
    // shortcut: AWS advises against RUNNING_SUM in alarms because an alarm may read more points than its periods; more
    // points only make more minutes count (simulated in landing S1-06l), never fewer. Upgrade if a stage run shows otherwise.
    ...(turn ? {
      'media-turn-targets': {
        description: `Fewer TURN hosts were healthy behind the NLB, on TLS 443 or on UDP 3478, than the TURN group wants (turn.hosts, ${config.turn.hosts}), for ${TURN_MISSING_MINUTES} minutes, counted from the group's ${TURN_START_MINUTES}th minute on: participants behind strict firewalls may get no media. The Auto Scaling group replaces a failed host; look at the coturn log /bbb/${stage}/turn.`,
        metric: new cloudwatch.MathExpression({
          expression: `IF(RUNNING_SUM(FILL(desired, 0) > 0) >= ${TURN_START_MINUTES}, FILL(desired, 0) - MIN([FILL(tls, 0), FILL(udp, 0)]), 0)`,
          usingMetrics: {
            desired: metric('AWS/AutoScaling', 'GroupDesiredCapacity', { AutoScalingGroupName: turn.group.ref }, 'Maximum', 60),
            tls: metric('AWS/NetworkELB', 'HealthyHostCount', { LoadBalancer: turn.loadBalancer.loadBalancerFullName, TargetGroup: turn.targetGroups.tcp.targetGroupFullName }, 'Minimum', 60),
            udp: metric('AWS/NetworkELB', 'HealthyHostCount', { LoadBalancer: turn.loadBalancer.loadBalancerFullName, TargetGroup: turn.targetGroups.udp.targetGroupFullName }, 'Minimum', 60),
          },
          period: Duration.minutes(1),
        }),
        threshold: 0, periods: TURN_MISSING_MINUTES + TURN_START_MINUTES - 1, datapoints: TURN_MISSING_MINUTES, operator: GT, missing: BREACHING,
      } satisfies Spec,
      // A host's CPU, from EC2's per-group metric (5 minutes with basic monitoring); no data is no load.
      'media-turn-cpu': {
        description: `A TURN host used more than ${TURN_CPU_PERCENT} % CPU for 15 minutes: coturn may drop relayed media. Choose a larger turn.instanceType or more turn.hosts in config/${stage}.json (cdk/README.md, TURN); on a burstable type the network baseline can limit first.`,
        metric: metric('AWS/EC2', 'CPUUtilization', { AutoScalingGroupName: turn.group.ref }, 'Maximum', 300),
        threshold: TURN_CPU_PERCENT, periods: 3, datapoints: 3, operator: GT, missing: NOT_BREACHING,
      } satisfies Spec,
    } : {}),
  };

  const alarms = createAlarms(stack, stage, specs, topic);

  // The dashboard: one JSON body, the same in the Terraform form (terraform/modules/scaler/operations.tf).
  const { line, own, right } = dashboardLines(stage);
  const widgets: Widget[] = [
    ...hostsAndScaler(stage, scaler, probe),
    ...albWidgets(alb),
    { title: 'Fargate running tasks', period: 60, metrics: services.map(([name, s]) =>
      line('ECS/ContainerInsights', 'RunningTaskCount', { ClusterName: clusterName, ServiceName: s.serviceName }, 'Maximum', { label: name })) },
    { title: 'Fargate CPU (% of the task size)', period: 300, metrics: services.map(([name, s]) =>
      line('AWS/ECS', 'CPUUtilization', { ClusterName: clusterName, ServiceName: s.serviceName }, 'Average', { label: name })) },
    ...dataWidgets(config, data),
    ...(turn ? [turnWidget(turn)] : []),
    ...(props.retention ? [{ title: 'Recording retention (nightly)', period: 86400, metrics: [
      own('RecordingsStored', 'Maximum'), own('RecordingsDeleted', 'Sum'), own('RetentionErrors', 'Sum', right),
    ] }] : []),
    // recording.offHost (landing S1-06d): the queue and its dead-letter queue by name, the scaler's hold on the hosts.
    ...(recordingOffHost(config) ? [{ title: 'Recording hand-off: queue, dead letters, held recordings', period: 60, metrics: [
      line('AWS/SQS', 'ApproximateNumberOfMessagesVisible', { QueueName: queueName(config) }, 'Maximum', { label: 'queue depth' }),
      line('AWS/SQS', 'ApproximateNumberOfMessagesVisible', { QueueName: deadLetterQueueName(config) }, 'Maximum', { label: 'dead letters' }),
      own('PendingHandoffs', 'Maximum'), own('HandoffHoldExpired', 'Sum'),
      line('AWS/SQS', 'ApproximateAgeOfOldestMessage', { QueueName: queueName(config) }, 'Maximum', { label: 'oldest message (s)', ...right }),
    ] }] : []),
  ];
  return { alarms, dashboard: createDashboard(stack, config, widgets) };
}

const metricOf = (namespace: string, metricName: string, dimensionsMap: Record<string, string>, statistic: string, seconds: number) =>
  new cloudwatch.Metric({ namespace, metricName, dimensionsMap, statistic, period: Duration.seconds(seconds) });

/**
 * The alarms both platforms share: the public ALB's 5xx rate, the three target groups of Greenlight and Scalelite, and
 * the data stores. `replaces`: the platform's last sentence of the target groups' description.
 */
function sharedSpecs(config: Config, frontend: FrontendStack, data: DataStack, replaces: string): { frontend: Record<string, Spec>; data: Record<string, Spec> } {
  const stage = config.stage;
  const metric = metricOf;
  const alb = frontend.loadBalancer.loadBalancerFullName;
  const internalAlb = frontend.internalLoadBalancer.loadBalancerFullName;
  const tg = frontend.targetGroups;
  const database = { DBClusterIdentifier: data.databaseIdentifier, Role: 'WRITER' };
  const nodes = cacheNodes(config).map((n) => [n, `${data.cache.ref}-${n}`] as const);
  const albSum = (name: string) => metric('AWS/ApplicationELB', name, { LoadBalancer: alb }, 'Sum', 300);
  // A target group with no healthy target for 3 minutes. Missing data breaches: the load balancer reports the count of
  // every attached group each minute, so no data means the group reports nothing (no target registered); the groups
  // exist before this stack deploys, so a new alarm has data at once.
  const healthy = (what: string, loadBalancer: string, targetGroup: string): Spec => ({
    description: `No healthy target behind ${what} for 3 minutes: its users get 502 or 503. Look at the service's events and log (cdk/README.md, Operations); ${replaces}`,
    metric: metric('AWS/ApplicationELB', 'HealthyHostCount', { LoadBalancer: loadBalancer, TargetGroup: targetGroup }, 'Minimum', 60),
    threshold: 1, periods: 3, datapoints: 3, operator: LT, missing: BREACHING,
  });
  return {
    frontend: {
      // Missing data does not breach: no request in 5 minutes is no error.
      'frontend-5xx': {
        description: `More than ${ERROR_RATE_PERCENT} % of the requests to Greenlight and Scalelite were answered with a 5xx (by the public ALB or a target) in 2 of 3 periods of 5 minutes, counted from ${MIN_REQUESTS} requests on. Look at the target groups' health and the Greenlight and Scalelite logs.`,
        metric: new cloudwatch.MathExpression({
          expression: `IF(requests >= ${MIN_REQUESTS}, 100 * (FILL(elb, 0) + FILL(target, 0)) / requests, 0)`,
          usingMetrics: { requests: albSum('RequestCount'), elb: albSum('HTTPCode_ELB_5XX_Count'), target: albSum('HTTPCode_Target_5XX_Count') },
          period: Duration.minutes(5),
        }),
        threshold: ERROR_RATE_PERCENT, periods: 3, datapoints: 2, operator: GT, missing: NOT_BREACHING,
      },
      'frontend-greenlight-targets': healthy('Greenlight (public ALB)', alb, tg.greenlight.targetGroupFullName),
      'frontend-scalelite-targets': healthy('Scalelite (public ALB: recordings, API)', alb, tg['scalelite-nginx'].targetGroupFullName),
      'frontend-scalelite-internal-targets': healthy('Scalelite (internal ALB: the poller and the scaler\'s probe)', internalAlb, tg['scalelite-nginx-internal'].targetGroupFullName),
    },
    data: {
      // The data stores report continuously; a gap is never a full or busy store, so missing data does not breach.
      'data-aurora-capacity': {
        description: `The Aurora writer ran at aurora.maxCapacity (${config.aurora.maxCapacity} ACU) for 15 minutes: it cannot scale further. Raise aurora.maxCapacity in config/${stage}.json and deploy.`,
        metric: metric('AWS/RDS', 'ServerlessDatabaseCapacity', database, 'Minimum', 300),
        threshold: config.aurora.maxCapacity, periods: 3, datapoints: 3, operator: GTE, missing: NOT_BREACHING,
      },
      'data-aurora-cpu': {
        description: `The Aurora writer's CPU averaged above ${DATABASE_CPU_PERCENT} % for 15 minutes. If data-aurora-capacity mails too, raise aurora.maxCapacity; otherwise look at Performance Insights for the query.`,
        metric: metric('AWS/RDS', 'CPUUtilization', database, 'Average', 300),
        threshold: DATABASE_CPU_PERCENT, periods: 3, datapoints: 3, operator: GT, missing: NOT_BREACHING,
      },
      ...Object.fromEntries(nodes.flatMap(([n, id]) => [
        [`data-valkey-cpu-${n}`, {
          description: `The Valkey engine on node ${n} averaged above ${CACHE_CPU_PERCENT} % CPU for 15 minutes. Choose a larger cacheNodeType in config/${stage}.json.`,
          metric: metric('AWS/ElastiCache', 'EngineCPUUtilization', { CacheClusterId: id }, 'Average', 300),
          threshold: CACHE_CPU_PERCENT, periods: 3, datapoints: 3, operator: GT, missing: NOT_BREACHING,
        } satisfies Spec],
        [`data-valkey-memory-${n}`, {
          description: `Valkey node ${n} used more than ${CACHE_MEMORY_PERCENT} % of its memory for 15 minutes; at 100 % it evicts keys or refuses writes. Choose a larger cacheNodeType in config/${stage}.json.`,
          metric: metric('AWS/ElastiCache', 'DatabaseMemoryUsagePercentage', { CacheClusterId: id }, 'Maximum', 300),
          threshold: CACHE_MEMORY_PERCENT, periods: 3, datapoints: 3, operator: GT, missing: NOT_BREACHING,
        } satisfies Spec],
      ])),
    },
  };
}

/** Each spec as alarm bbb-<stage>-<key> (construct id Ops<Key>) to the topic. */
function createAlarms(stack: Stack, stage: string, specs: Record<string, Spec>, topic: sns.ITopic): Record<string, cloudwatch.Alarm> {
  const notify = new actions.SnsAction(topic);
  return Object.fromEntries(Object.entries(specs).map(([key, s]) => {
    const alarm = new cloudwatch.Alarm(stack, `Ops${pascal(key)}`, {
      alarmName: `bbb-${stage}-${key}`, alarmDescription: s.description, metric: s.metric, threshold: s.threshold,
      evaluationPeriods: s.periods, datapointsToAlarm: s.datapoints, comparisonOperator: s.operator, treatMissingData: s.missing,
    });
    alarm.addAlarmAction(notify);
    return [key, alarm];
  }));
}

type Line = (string | Record<string, string>)[];
interface Widget { readonly title: string; readonly period: number; readonly metrics: Line[] }
function dashboardLines(stage: string) {
  const line = (namespace: string, name: string, dims: Record<string, string>, stat: string, extra: Record<string, string> = {}): Line =>
    [namespace, name, ...Object.entries(dims).flat(), { stat, ...extra }];
  const own = (name: string, stat: string, extra: Record<string, string> = {}) => line('BBB/Cluster', name, { Stage: stage }, stat, extra);
  return { line, own, right: { yAxis: 'right' } };
}

/** The first two widgets: hosts and seats, the scaler and its probe (with platform eks also its kube function). */
function hostsAndScaler(stage: string, scaler: lambda.IFunction, probe: lambda.IFunction, kube?: lambda.IFunction): Widget[] {
  const { line, own, right } = dashboardLines(stage);
  return [
    { title: 'BigBlueButton hosts and seats', period: 60, metrics: [
      own('ActiveHosts', 'Maximum'), own('StartingHosts', 'Maximum'), own('CordonedHosts', 'Maximum'), own('RetiringHosts', 'Maximum'),
      own('FreeSeats', 'Minimum', right), own('TotalLoad', 'Maximum', right),
    ] },
    { title: kube ? 'Scaler, probe and kube function' : 'Scaler and probe', period: 300, metrics: [
      line('AWS/Lambda', 'Errors', { FunctionName: scaler.functionName }, 'Sum', { label: 'scaler errors' }),
      line('AWS/Lambda', 'Errors', { FunctionName: probe.functionName }, 'Sum', { label: 'probe errors' }),
      ...(kube ? [line('AWS/Lambda', 'Errors', { FunctionName: kube.functionName }, 'Sum', { label: 'kube errors' })] : []),
      line('AWS/Lambda', 'Throttles', { FunctionName: probe.functionName }, 'Sum', { label: 'probe throttles' }),
      line('AWS/Lambda', 'Duration', { FunctionName: scaler.functionName }, 'Maximum', { label: 'scaler duration', ...right }),
    ] },
  ];
}

function albWidgets(alb: string): Widget[] {
  const { line, right } = dashboardLines('');
  return [
    { title: 'Public load balancer: requests and 5xx', period: 300, metrics: [
      line('AWS/ApplicationELB', 'HTTPCode_ELB_5XX_Count', { LoadBalancer: alb }, 'Sum'),
      line('AWS/ApplicationELB', 'HTTPCode_Target_5XX_Count', { LoadBalancer: alb }, 'Sum'),
      line('AWS/ApplicationELB', 'RequestCount', { LoadBalancer: alb }, 'Sum', right),
    ] },
    { title: 'Public load balancer: response time', period: 300, metrics: [
      line('AWS/ApplicationELB', 'TargetResponseTime', { LoadBalancer: alb }, 'p50'),
      line('AWS/ApplicationELB', 'TargetResponseTime', { LoadBalancer: alb }, 'p99'),
    ] },
  ];
}

function dataWidgets(config: Config, data: DataStack): Widget[] {
  const { line, right } = dashboardLines(config.stage);
  const database = { DBClusterIdentifier: data.databaseIdentifier, Role: 'WRITER' };
  const nodes = cacheNodes(config).map((n) => [n, `${data.cache.ref}-${n}`] as const);
  return [
    { title: 'Aurora writer: capacity (ACU), CPU % and connections', period: 300, metrics: [
      line('AWS/RDS', 'ServerlessDatabaseCapacity', database, 'Maximum'),
      line('AWS/RDS', 'CPUUtilization', database, 'Average', right),
      line('AWS/RDS', 'DatabaseConnections', database, 'Maximum', right),
    ] },
    { title: 'Valkey: engine CPU and memory (%)', period: 300, metrics: nodes.flatMap(([n, id]) => [
      line('AWS/ElastiCache', 'EngineCPUUtilization', { CacheClusterId: id }, 'Average', { label: `engine CPU ${n}` }),
      line('AWS/ElastiCache', 'DatabaseMemoryUsagePercentage', { CacheClusterId: id }, 'Maximum', { label: `memory ${n}` }),
    ]) },
  ];
}

function turnWidget(turn: { loadBalancer: elbv2.NetworkLoadBalancer; targetGroups: Record<'tcp' | 'udp', elbv2.NetworkTargetGroup> }): Widget {
  const { line, right } = dashboardLines('');
  return { title: 'TURN load balancer: healthy hosts and bytes', period: 60, metrics: [
    line('AWS/NetworkELB', 'HealthyHostCount', { LoadBalancer: turn.loadBalancer.loadBalancerFullName, TargetGroup: turn.targetGroups.tcp.targetGroupFullName }, 'Minimum', { label: 'healthy (TLS 443)' }),
    line('AWS/NetworkELB', 'HealthyHostCount', { LoadBalancer: turn.loadBalancer.loadBalancerFullName, TargetGroup: turn.targetGroups.udp.targetGroupFullName }, 'Minimum', { label: 'healthy (UDP 3478)' }),
    line('AWS/NetworkELB', 'ProcessedBytes', { LoadBalancer: turn.loadBalancer.loadBalancerFullName }, 'Sum', right),
  ] };
}

/** The dashboard bbb-<stage>: two widgets per row; one JSON body, the same in the Terraform form. */
function createDashboard(stack: Stack, config: Config, widgets: Widget[]): cloudwatch.CfnDashboard {
  const body = {
    widgets: widgets.map((w, i) => ({
      type: 'metric', x: (i % 2) * WIDTH, y: Math.floor(i / 2) * HEIGHT, width: WIDTH, height: HEIGHT,
      properties: { title: w.title, region: config.region, view: 'timeSeries', stacked: false, period: w.period, metrics: w.metrics },
    })),
  };
  return new cloudwatch.CfnDashboard(stack, 'Dashboard', { dashboardName: `bbb-${config.stage}`, dashboardBody: stack.toJsonString(body) });
}

// ---- platform eks (landing E09, eks-design.md 9.3)

/** The namespaces and Container Insights names (PodName: the Deployment's name) of the workloads the eks alarms count. */
export const EKS_FRONTEND_NAMESPACE = 'bbb-frontend';
export const EKS_FRONTEND_WORKLOADS = ['greenlight', 'scalelite-api', 'scalelite-nginx', 'scalelite-poller', 'scalelite-recording-importer'] as const;
export const EKS_TURN = { namespace: 'bbb-turn', name: 'coturn' } as const;
/** media-turn-targets on eks: minutes with too few healthy TURN pods in a row (a new node starts in about 3 minutes, spike P-3). */
export const EKS_TURN_MISSING_MINUTES = 10;
/** media-node-age: 5-minute periods in a row with a node at or past the scaler's urgent age (a node without meetings is released sooner). */
export const NODE_AGE_PERIODS = 6;

export interface EksOperationsProps {
  readonly config: Config;
  readonly clusterName: string;
  readonly data: DataStack;
  readonly frontend: FrontendStack;
  readonly turn?: { loadBalancer: elbv2.NetworkLoadBalancer; targetGroups: Record<'tcp' | 'udp', elbv2.NetworkTargetGroup> };
  readonly topic: sns.ITopic;
  readonly scaler: lambda.IFunction;
  readonly probe: lambda.IFunction;
  readonly kube: lambda.IFunction;
  /** eks.nodeMaxAgeHours minus scaler.drainNotifyHours: from here on the scaler replaces a node outside a window too. */
  readonly urgentAgeHours: number;
}

/**
 * The alarms and the dashboard of platform eks, beside the scaler's own of EksScalerStack: the ALB, target group and
 * data alarms of ECS; per Frontend workload the running pods from Container Insights (the add-on of frontend-eks.ts)
 * in place of the running tasks; TURN from its NLB and coturn's pod CPU; media-node-age. Not on eks: nothing counts the
 * slot target groups (the scaler watches them, as on ECS), and the applier has no alarm (a failed call fails the deploy).
 * shortcut: Container Insights' PodName of a Deployment's pods and one pod_cpu_utilization sample per pod and minute
 * are read from the CloudWatch documentation, not measured; E10 reads the metrics on a stage.
 */
export function eksOperations(stack: Stack, props: EksOperationsProps): { alarms: Record<string, cloudwatch.Alarm>; dashboard: cloudwatch.CfnDashboard } {
  const { config, clusterName, data, frontend, turn, topic } = props;
  const stage = config.stage;
  const metric = metricOf;
  const pods = (namespace: string, podName: string, statistic: string, seconds: number) =>
    metric('ContainerInsights', 'pod_cpu_utilization', { ClusterName: clusterName, Namespace: namespace, PodName: podName }, statistic, seconds);
  const shared = sharedSpecs(config, frontend, data, 'Kubernetes replaces a failed pod by itself.');
  const specs: Record<string, Spec> = {
    ...shared.frontend,
    // One pod per workload (assets/k8s/frontend-deployment.json replicas 1). Each running pod writes one sample a
    // minute; no data at all breaches, as for the target groups: the workloads exist before this stack.
    ...Object.fromEntries(EKS_FRONTEND_WORKLOADS.map((name) => [`frontend-${name}-pods`, {
      description: `Fewer than 1 pod of ${name} ran for 5 minutes. Kubernetes keeps restarting it; look at its events (kubectl -n ${EKS_FRONTEND_NAMESPACE} describe deployment ${name}) and its log in /aws/containerinsights/${clusterName}/application.`,
      metric: pods(EKS_FRONTEND_NAMESPACE, name, 'SampleCount', 60),
      threshold: 1, periods: 5, datapoints: 5, operator: LT, missing: BREACHING,
    } satisfies Spec])),
    ...shared.data,
    // No Auto Scaling group on eks: the lower of the two counts against turn.hosts. No data (before the NLB exists)
    // does not breach; the NLB reports 0 for its groups once it exists. EKS_TURN_MISSING_MINUTES minutes in a row, so
    // that a deploy that raised turn.hosts (finding D14: a new threshold judges the old points) gives the new node time.
    ...(turn ? {
      'media-turn-targets': {
        description: `Fewer TURN pods were healthy behind the NLB, on TLS 443 or on UDP 3478, than turn.hosts (${config.turn.hosts}) for ${EKS_TURN_MISSING_MINUTES} minutes: participants behind strict firewalls may get no media. Kubernetes replaces a failed pod and EKS Auto Mode its node; look at the coturn log in /aws/containerinsights/${clusterName}/application.`,
        metric: new cloudwatch.MathExpression({
          expression: 'MIN([tls, udp])',
          usingMetrics: {
            tls: metric('AWS/NetworkELB', 'HealthyHostCount', { LoadBalancer: turn.loadBalancer.loadBalancerFullName, TargetGroup: turn.targetGroups.tcp.targetGroupFullName }, 'Minimum', 60),
            udp: metric('AWS/NetworkELB', 'HealthyHostCount', { LoadBalancer: turn.loadBalancer.loadBalancerFullName, TargetGroup: turn.targetGroups.udp.targetGroupFullName }, 'Minimum', 60),
          },
          period: Duration.minutes(1),
        }),
        threshold: config.turn.hosts, periods: EKS_TURN_MISSING_MINUTES, datapoints: EKS_TURN_MISSING_MINUTES, operator: LT, missing: NOT_BREACHING,
      } satisfies Spec,
      // coturn's share of its node's CPU (one coturn pod per TURN node); no data is no load.
      'media-turn-cpu': {
        description: `A coturn pod used more than ${TURN_CPU_PERCENT} % of its node's CPU for 15 minutes: coturn may drop relayed media. Choose a larger turn.instanceType or more turn.hosts in config/${stage}.json (cdk/README.md, TURN); on a burstable type the network baseline can limit first.`,
        metric: pods(EKS_TURN.namespace, EKS_TURN.name, 'Maximum', 300),
        threshold: TURN_CPU_PERCENT, periods: 3, datapoints: 3, operator: GT, missing: NOT_BREACHING,
      } satisfies Spec,
    } : {}),
    // eks-design.md 9.3: HostAgeHours (the scaler's oldest node) at urgentAgeHours or more for 30 minutes. A node
    // without meetings at that age is released within minutes; one that stays holds meetings that EKS Auto Mode ends.
    'media-node-age': {
      description: `A BigBlueButton node has been ${props.urgentAgeHours} hours old or older (eks.nodeMaxAgeHours ${config.eks!.nodeMaxAgeHours} minus scaler.drainNotifyHours) for 30 minutes and still holds meetings: EKS Auto Mode ends it at ${config.eks!.nodeMaxAgeHours + config.eks!.forcedDrainHours} hours (eks.nodeMaxAgeHours plus eks.forcedDrainHours) whatever it holds. Raise bbb.maxHosts so that the scaler can move new meetings to a new node (cdk/README.md, Operations).`,
      metric: metric('BBB/Cluster', 'HostAgeHours', { Stage: stage }, 'Maximum', 300),
      threshold: props.urgentAgeHours, periods: NODE_AGE_PERIODS, datapoints: NODE_AGE_PERIODS, operator: GTE, missing: NOT_BREACHING,
    },
  };
  const alarms = createAlarms(stack, stage, specs, topic);

  const { line } = dashboardLines(stage);
  const workloads = (stat: string) => EKS_FRONTEND_WORKLOADS.map((name) =>
    line('ContainerInsights', 'pod_cpu_utilization', { ClusterName: clusterName, Namespace: EKS_FRONTEND_NAMESPACE, PodName: name }, stat, { label: name }));
  const widgets: Widget[] = [
    ...hostsAndScaler(stage, props.scaler, props.probe, props.kube),
    ...albWidgets(frontend.loadBalancer.loadBalancerFullName),
    { title: 'Frontend running pods', period: 60, metrics: workloads('SampleCount') },
    { title: 'Frontend pod CPU (% of the node)', period: 300, metrics: workloads('Average') },
    ...dataWidgets(config, data),
    ...(turn ? [turnWidget(turn)] : []),
  ];
  return { alarms, dashboard: createDashboard(stack, config, widgets) };
}
