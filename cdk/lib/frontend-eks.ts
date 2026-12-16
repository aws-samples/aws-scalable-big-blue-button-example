import { CfnResource, CustomResource, Duration, RemovalPolicy, Stack, Tags } from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { IConstruct } from 'constructs';
import { nagAcknowledge } from './checks';
import { Config } from './config';
import { DataStack, logKeyStatement } from './data-stack';
import { automationBuild, DbUsers } from './deploy-helpers';
import { EksClusterStack, loadEksLock } from './eks-cluster-stack';
import { FRONTEND_NAMESPACE, frontendBase, frontendGreenlight, frontendSetup, K8sFrontendInput, K8sWorkload } from './frontend-k8s';
import { NGINX_INCLUDES, NGINX_INCLUDES_COMMAND, RECORDING_WORK_DIR, RECORDING_WORK_DIR_COMMAND, ServiceSpec, TaskSpec } from './frontend-stack';
import { NetworkStack, PORTS } from './network-stack';
import { RegistryStack } from './registry-stack';

/** The setup Job's limit: automation src/greenlight-setup.ts DEFAULT_TIMEOUT_SECONDS, the ECS setup task's. */
export const GREENLIGHT_SETUP_SECONDS = 780;
/** The service accounts of the add-ons that get a Pod Identity: the EFS CSI node plugin mounts with IAM (mount option iam). */
export const EFS_CSI_SERVICE_ACCOUNT = 'efs-csi-node-sa';
/**
 * The Secrets Store CSI driver mirrors a SecretProviderClass's secretObjects into a Kubernetes Secret only with this
 * setting of its chart (secrets-store-csi-driver syncSecret.enabled; the add-on's own key is not read in an account).
 */
export const SECRETS_STORE_CONFIGURATION = JSON.stringify({ 'secrets-store-csi-driver': { syncSecret: { enabled: true } } });
/** Landing E09: the add-on that ships the container logs (Fluent Bit) and Container Insights (CloudWatch agent). */
export const OBSERVABILITY_ADDON = 'amazon-cloudwatch-observability';
/** Its service account in its namespace amazon-cloudwatch (chart amazon-cloudwatch-observability 8.0.0); Fluent Bit runs as it too. */
export const OBSERVABILITY_SERVICE_ACCOUNT = 'cloudwatch-agent';
/**
 * The log groups the add-on writes, /aws/containerinsights/<cluster>/<name> (its Fluent Bit outputs and the agent's
 * performance logs): made here first, with the stage's retention and key, as the control plane's log group.
 */
export const CONTAINER_LOG_GROUPS = ['application', 'dataplane', 'host', 'performance'] as const;
/**
 * Container logs on, written out (the chart's default): a change of the add-on's default does not switch them off.
 * Landing F3: Application Signals' auto monitor off. Since add-on 5.0.0 it is on by default ("all Kubernetes workloads
 * ... mapped to a Kubernetes Service", every supported language; CloudWatch User Guide, Install the CloudWatch agent with
 * the Amazon CloudWatch Observability EKS add-on, Opt out of Application Signals). Its operator then puts
 * instrumentation into the pods of Greenlight, Scalelite, the slots and coturn through its pod webhook, which the
 * control plane reaches since F3: init containers and agent settings in pods the applier's guard never saw, traces of the
 * conference to CloudWatch. The product uses container logs and Container Insights only (landing E09).
 */
export const OBSERVABILITY_CONFIGURATION = JSON.stringify({ containerLogs: { enabled: true }, manager: { applicationSignals: { autoMonitor: { monitorAllServices: false } } } });
/** The target groups of the stack and the Service and port each binding takes. */
export const BINDINGS: readonly (readonly [string, string, number])[] = [
  ['scalelite-nginx', 'scalelite-nginx', PORTS.scaleliteNginx],
  ['scalelite-nginx-internal', 'scalelite-nginx', PORTS.scaleliteNginx],
  ['greenlight', 'greenlight', PORTS.app],
  ['greenlight-internal', 'greenlight', PORTS.app],
];

/** With platform eks a task specification's secret is only its ARN and JSON field (ecsSecret of frontend-stack.ts). */
export class EksSecrets {
  private readonly refs = new WeakMap<ecs.Secret, { readonly arn: string; readonly field?: string }>();
  secret(s: secretsmanager.ISecret, field?: string): ecs.Secret {
    const x: ecs.Secret = {
      arn: field === undefined ? s.secretArn : `${s.secretArn}:${field}::`,
      hasField: field !== undefined,
      grantRead: () => { throw new Error('platform eks: a secret is read through the Secrets Store CSI driver, not granted to an ECS role'); },
    };
    this.refs.set(x, field === undefined ? { arn: s.secretArn } : { arn: s.secretArn, field });
    return x;
  }
  ref(x: ecs.Secret): { readonly arn: string; readonly field?: string } {
    const r = this.refs.get(x);
    if (!r) throw new Error('platform eks: a secret that did not come from ecsSecret()');
    return r;
  }
}

export interface EksFrontendProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  readonly cluster: EksClusterStack;
  readonly specs: readonly ServiceSpec[];
  readonly setupSpec: TaskSpec;
  readonly secrets: EksSecrets;
  readonly dbUsers: DbUsers;
  readonly targetGroups: Record<string, elbv2.ApplicationTargetGroup>;
  readonly key: kms.IKey;
}

/** The Pod Identity trust: the EKS Pod Identity Agent, with session tags, for this account only. */
export const podPrincipal = (account: string) => new iam.SessionTagsPrincipal(new iam.ServicePrincipal('pods.eks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': account } } }));

/**
 * Landing E05: the Frontend layer with platform eks. The load balancers, names, certificates, mail, the db-users and
 * smtp-password helpers and the target groups are those of platform ecs (frontend-stack.ts); in place of the Fargate
 * services and the setup task:
 * - the add-ons EFS CSI driver (its node plugin mounts the access points with its own Pod Identity) and Secrets Store
 *   provider (with the secret mirror on), and since landing E09 CloudWatch Observability with the container log groups
 *   (containerLogs below), versions from eks.lock.json;
 * - per workload with secrets an IAM role for Pod Identity that reads exactly those secrets (as its ECS execution role);
 * - the Kubernetes objects of frontend-k8s.ts in three calls of the Cluster layer's applier: everything but Greenlight;
 *   then the Job greenlight-setup, which the applier waits for; then Greenlight's Deployment and its bindings. So, as
 *   on ECS, no Greenlight pod serves before registration is set and the administrator exists.
 * - the target groups carry the tag eks:eks-cluster-name, which TargetGroupBinding asks for (design 6.2).
 */
export function eksFrontend(scope: Stack, props: EksFrontendProps): Record<'base' | 'setup' | 'greenlight', CustomResource> {
  const { config, data, registry, cluster, secrets, key } = props;
  const lock = loadEksLock(config.eks!.kubernetesVersion);
  const points: Record<string, efs.IAccessPoint> = {
    spool: data.accessPoints.spool, recordings: data.accessPoints.recordings, published: data.accessPoints.published, greenlight: data.accessPoints.greenlight,
  };
  const volumeOf = (ap: efs.IAccessPoint) => {
    const name = Object.keys(points).find((n) => points[n] === ap);
    if (!name) throw new Error('platform eks: a task mounts an access point frontend-eks.ts does not know');
    return name;
  };
  const quiet = automationBuild().setup.quietApiLog;
  const workload = (spec: TaskSpec & Partial<ServiceSpec>): K8sWorkload => {
    const mounts = (spec.volumes ?? []).map((v) => ({ volume: volumeOf(v.accessPoint), path: v.path, readOnly: v.readOnly }));
    const environment = Object.entries(spec.environment).map(([name, value]) => ({ name, value }));
    // The one-off containers of the task definition (frontend-stack.ts): ECS command is Kubernetes args, entryPoint is command.
    let init: K8sWorkload['init'] = [];
    let scratch: string[] = [];
    if (spec.name === 'scalelite-nginx') {
      init = [{ name: NGINX_INCLUDES.container, image: registry.image('scalelite-nginx'), args: NGINX_INCLUDES_COMMAND, mounts: [{ volume: NGINX_INCLUDES.volume, path: NGINX_INCLUDES.out, readOnly: false }] }];
      scratch = [NGINX_INCLUDES.volume];
      mounts.push({ volume: NGINX_INCLUDES.volume, path: NGINX_INCLUDES.dir, readOnly: true });
    } else if (spec.name === 'scalelite-recording-importer') {
      init = [{ name: RECORDING_WORK_DIR.container, image: registry.image('scalelite-recording-importer'), args: RECORDING_WORK_DIR_COMMAND, mounts: mounts.filter((m) => m.volume === 'recordings') }];
    } else if (spec.name === 'greenlight') {
      init = [{ name: quiet.container, image: registry.image('greenlight'), command: quiet.entryPoint, mounts: [{ volume: quiet.volume, path: quiet.dir, readOnly: false }] }];
      scratch = [quiet.volume];
      mounts.push({ volume: quiet.volume, path: quiet.dir, readOnly: true });
      environment.push({ name: 'RUBYOPT', value: quiet.rubyopt });
    }
    return {
      name: spec.name,
      image: registry.image(spec.image),
      cpu: spec.cpu,
      memory: spec.memoryLimitMiB,
      environment,
      secrets: Object.entries(spec.secrets).map(([name, s]) => ({ name, ...secrets.ref(s) })),
      ...(spec.entryPoint ? { command: spec.entryPoint } : {}),
      ...(spec.command ? { args: spec.command } : {}),
      ...(spec.healthCheck ? { health: spec.healthCheck.slice(1), start: spec.startPeriod!.toSeconds() } : {}),
      ...(spec.port ? { port: spec.port.containerPort } : {}),
      mounts,
      init,
      scratch,
      singleton: spec.singleton === true,
    };
  };
  const services = props.specs.map(workload);
  const setup = workload(props.setupSpec);

  for (const [name] of BINDINGS) Tags.of(props.targetGroups[name]).add('eks:eks-cluster-name', cluster.clusterName);
  const input: K8sFrontendInput = {
    region: scope.region,
    vpcCidr: config.vpcCidr,
    ports: { app: PORTS.app, scaleliteNginx: PORTS.scaleliteNginx, https: PORTS.https, postgres: PORTS.postgres, valkey: PORTS.valkey, smtp: PORTS.smtp },
    volumes: Object.fromEntries(Object.entries(points).map(([n, ap]) => [n, `${data.fileSystem.fileSystemId}::${ap.accessPointId}`])),
    services,
    setup,
    setupSeconds: GREENLIGHT_SETUP_SECONDS,
    bindings: BINDINGS.map(([name, service, port]) => ({ name, service, port, targetGroupArn: props.targetGroups[name].targetGroupArn })),
  };

  // Pod Identity per workload: the secrets of its SecretProviderClass, as its ECS execution role reads them.
  const associations: CfnResource[] = [];
  const podPolicies: IConstruct[] = [];
  for (const w of [...services, setup].filter((x) => x.secrets.length > 0)) {
    const arns = [...new Set(w.secrets.map((s) => s.arn))];
    const role = new iam.Role(scope, `PodRole-${w.name}`, { assumedBy: podPrincipal(scope.account), description: `${config.stage}: ${w.name} pods (Pod Identity), reads its secrets` });
    role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'], resources: arns }));
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${scope.region}.amazonaws.com`, 'kms:EncryptionContext:SecretARN': arns } },
    }));
    associations.push(new eks.CfnPodIdentityAssociation(scope, `PodIdentity-${w.name}`, { clusterName: cluster.clusterName, namespace: FRONTEND_NAMESPACE, serviceAccount: w.name, roleArn: role.roleArn }));
    podPolicies.push(role.node.findChild('DefaultPolicy'));
  }

  // The EFS CSI node plugin mounts every access point of the frontend (mount options tls and iam), as the task roles do,
  // and with recording.offHost the slot pods' handoff access point (k8s-slots.ts, PV bbb-<g>-handoff; landing E09), which
  // the base task role mounts read-write on ECS (bbb-slot-generation.ts).
  const efsRole = new iam.Role(scope, 'EfsCsiRole', { assumedBy: podPrincipal(scope.account), description: `${config.stage}: EFS CSI driver node plugin (Pod Identity), mounts the frontend's access points` });
  const handoff = data.accessPoints.handoff ? [data.accessPoints.handoff.accessPointArn] : [];
  const apArns = (names: string[]) => [...names.map((n) => points[n].accessPointArn), ...handoff];
  efsRole.addToPolicy(new iam.PolicyStatement({ actions: ['elasticfilesystem:ClientMount'], resources: [data.fileSystem.fileSystemArn], conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': apArns(['spool', 'recordings', 'published', 'greenlight']) } } }));
  efsRole.addToPolicy(new iam.PolicyStatement({ actions: ['elasticfilesystem:ClientWrite'], resources: [data.fileSystem.fileSystemArn], conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': apArns(['spool', 'recordings', 'greenlight']) } } }));
  const addon = (name: 'aws-efs-csi-driver' | 'aws-secrets-store-csi-driver-provider', extra: Partial<eks.CfnAddonProps>) => new eks.CfnAddon(scope, `Addon-${name}`, {
    clusterName: cluster.clusterName,
    addonName: name,
    addonVersion: lock[name].version,
    resolveConflicts: 'OVERWRITE',
    preserveOnDelete: false,
    ...extra,
  });
  const addons = [
    addon('aws-efs-csi-driver', { podIdentityAssociations: [{ roleArn: efsRole.roleArn, serviceAccount: EFS_CSI_SERVICE_ACCOUNT }] }),
    addon('aws-secrets-store-csi-driver-provider', { configurationValues: SECRETS_STORE_CONFIGURATION }),
  ];
  const observability = containerLogs(scope, config, cluster, key, lock[OBSERVABILITY_ADDON].version);

  // Landing E11: each call names the target groups its bindings may fill (Greenlight's in the Greenlight call, Scalelite's
  // in the base call, none in the setup call); the applier refuses a binding to any other. Its objects go with the cluster.
  const own = (which: (service: string) => boolean) => BINDINGS.filter(([, service]) => which(service)).map(([name]) => props.targetGroups[name].targetGroupArn);
  const apply = (id: string, manifests: unknown[], targetGroups: string[]) => new CustomResource(scope, id, {
    serviceToken: cluster.applierFunction.functionArn,
    resourceType: 'Custom::K8sApply',
    properties: {
      ClusterName: cluster.clusterName,
      Region: scope.region,
      Endpoint: cluster.cluster.attrEndpoint,
      CaData: cluster.caData,
      Manifests: scope.toJsonString(manifests),
      TargetGroups: scope.toJsonString(targetGroups),
      OnDelete: 'keep',
    },
    serviceTimeout: Duration.minutes(16),
  });
  const base = apply('K8sApplyFrontend', frontendBase(input), own((s) => s !== 'greenlight'));
  // After the database users too: the manifests carry their secrets' versions (GetAtt), which CloudFormation orders by.
  // After the log shipper too (landing E09): it reads a container's log from the time it starts on the node, so the
  // first pods' lines (the setup Job's among them) reach CloudWatch only when it runs before them.
  // And after the pod roles' policies (landing E09; Terraform waited for them since E05, parity-check compares it now):
  // the Secrets Store driver reads a workload's secrets with them when its first pod starts.
  base.node.addDependency(...addons, observability, ...associations, ...podPolicies);
  const setupRun = apply('K8sApplySetup', frontendSetup(input), []);
  setupRun.node.addDependency(base);
  const greenlight = apply('K8sApplyGreenlight', frontendGreenlight(input), own((s) => s === 'greenlight'));
  greenlight.node.addDependency(setupRun);
  return { base, setup: setupRun, greenlight };
}

/**
 * Landing E09: the container logs of platform eks. The add-on amazon-cloudwatch-observability (version from
 * eks.lock.json) runs Fluent Bit and the CloudWatch agent on every node (the chart's default toleration, operator
 * Exists, takes the tainted media and TURN pools too). They write to the log groups of CONTAINER_LOG_GROUPS, made here
 * first with the stage's retention and key, with the Pod Identity of the add-on's service account: logs on those groups
 * only, plus the reads of the agent without a resource-level permission. What a container prints is what ECS sends to
 * /bbb/<stage>/<name>; no pod has a secret in a plain environment value (the Secrets Store CSI driver mirrors them), and
 * Fluent Bit adds no label or annotation (the chart's Labels Off, Annotations Off).
 * The add-on goes before its log groups on teardown (it depends on them), so no shipper recreates a group without key
 * and retention (auto_create_group of the chart's outputs).
 * shortcut: the rights are the logs and EC2 reads of CloudWatchAgentServerPolicy without X-Ray, SSM and PutMetricData,
 * not measured on a cluster; widen them if E10 shows a refusal in the add-on's pods.
 */
function containerLogs(scope: Stack, config: Config, cluster: EksClusterStack, key: kms.IKey, version: string): eks.CfnAddon {
  const groups = CONTAINER_LOG_GROUPS.map((n) => new logs.LogGroup(scope, `ContainerLogGroup-${n}`, {
    logGroupName: `/aws/containerinsights/${cluster.clusterName}/${n}`,
    retention: config.logRetentionDays as logs.RetentionDays,
    encryptionKey: key,
    removalPolicy: config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
  }));
  const role = new iam.Role(scope, 'ObservabilityRole', { assumedBy: podPrincipal(scope.account), description: `${config.stage}: CloudWatch agent and Fluent Bit (Pod Identity), write the container logs` });
  const groupsArn = `arn:${scope.partition}:logs:${scope.region}:${scope.account}:log-group:/aws/containerinsights/${cluster.clusterName}/*`;
  role.addToPolicy(new iam.PolicyStatement({
    actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:DescribeLogStreams', 'logs:PutLogEvents'],
    resources: [groupsArn],
  }));
  role.addToPolicy(new iam.PolicyStatement({ actions: ['ec2:DescribeTags', 'ec2:DescribeVolumes', 'logs:DescribeLogGroups'], resources: ['*'] }));
  role.addToPolicy(logKeyStatement(key.keyArn, scope.region));
  const policy = role.node.findChild('DefaultPolicy');
  nagAcknowledge(policy, `AwsSolutions-IAM5[Resource::${scope.resolve(groupsArn)}]`, 'The add-on names its log streams after the node (log_stream_prefix of its Fluent Bit outputs), so the streams of the four groups are not known before; the groups are this cluster\'s only.');
  nagAcknowledge(policy, 'AwsSolutions-IAM5[Resource::*]', 'DescribeTags, DescribeVolumes and DescribeLogGroups have no resource-level permission; the CloudWatch agent reads the node\'s tags and volumes for its metrics.');
  const addon = new eks.CfnAddon(scope, `Addon-${OBSERVABILITY_ADDON}`, {
    clusterName: cluster.clusterName,
    addonName: OBSERVABILITY_ADDON,
    addonVersion: version,
    resolveConflicts: 'OVERWRITE',
    preserveOnDelete: false,
    configurationValues: OBSERVABILITY_CONFIGURATION,
    podIdentityAssociations: [{ roleArn: role.roleArn, serviceAccount: OBSERVABILITY_SERVICE_ACCOUNT }],
  });
  addon.node.addDependency(...groups, policy);
  return addon;
}
