import { Lazy, RemovalPolicy, Size, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import { HOST_METRICS_NAMESPACE } from './bbb-host';
import { nagAcknowledge } from './checks';
import { Config, hostMetricsOn, PROJECT_TAG } from './config';
import { DataStack, logKeyStatement } from './data-stack';
import { NetworkStack } from './network-stack';
import { RegistryStack } from './registry-stack';
import { ImageKey } from './upstream-image';

/** The capacity providers every Fargate service names explicitly (set, never defaulted). */
export const FARGATE_STRATEGY: ecs.CapacityProviderStrategy[] = [{ capacityProvider: 'FARGATE', weight: 1 }];
/**
 * The awslogs delivery mode of every container: non-blocking with a 25 MiB buffer, so that a
 * throttled CloudWatch Logs never stalls a media or web container; the account setting defaultLogDriverMode decides
 * nothing. When the buffer is full, log lines are dropped instead.
 */
export const LOG_MODE = { mode: ecs.AwsLogDriverMode.NON_BLOCKING, maxBufferSize: Size.mebibytes(25) } as const;

/**
 * Where the BigBlueButton and TURN hosts attach. The owner chose the slot model on 2026-11-12:
 * no capacity provider; each slot host joins through an `ECS_CLUSTER=<clusterName>` line in its
 * cloud-config (Media stack) and takes the security group `bbbHost` of the Network stack. This stack
 * creates no EC2 capacity, launch template or instance role.
 */
export interface HostAttachment {
  readonly cluster: ecs.Cluster;
  readonly clusterName: string;
  readonly namespace: servicediscovery.IPrivateDnsNamespace;
  readonly hostSecurityGroup: ec2.ISecurityGroup;
}

export interface ClusterStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
}

/**
 * The Fargate core of the one ECS cluster: the cluster with Container Insights and the FARGATE
 * and FARGATE_SPOT capacity providers, the Cloud Map namespace for task-to-task names (ECS Service Connect), the
 * pre-created Container Insights log group, and the conventions later stacks use for log groups and execution roles.
 */
export class ClusterStack extends Stack {
  readonly cluster: ecs.Cluster;
  readonly namespace: servicediscovery.PrivateDnsNamespace;
  readonly hosts: HostAttachment;
  private readonly config: Config;
  private readonly key: kms.IKey;
  /** The secrets each principal reads through ecsSecret: the SecretARN condition of its kms:Decrypt statement. */
  private readonly secretReaders = new Map<iam.IPrincipal, string[]>();
  /** The principals grantLogKey has given the stage key for CloudWatch Logs already. */
  private readonly logWriters = new Set<iam.IPrincipal>();

  constructor(scope: Construct, id: string, props: ClusterStackProps) {
    super(scope, id, props);
    const { config, network, data } = props;
    this.config = config;
    // Imported by ARN, so that a grant on it (ECS Exec) extends only the grantee's policy and never makes Data
    // depend on a later stack; the key policy leaves the decision to IAM in this account.
    this.key = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);
    const clusterName = `bbb-${config.stage}`;

    // Container Insights writes here; made up front so that it has a retention and the stage key, and goes with the stack.
    // Landing FIX8: ECS still writes once after the cluster is gone (proof run PT2: 19 s after its deletion) and then
    // creates the group again, outside any stack. The namespace depends on the group and the cluster on the namespace, so
    // the teardown deletes the cluster, then the namespace (about 40 s), and only then this group, after that write.
    const insights = new logs.LogGroup(this, 'ContainerInsightsLogGroup', {
      logGroupName: `/aws/ecs/containerinsights/${clusterName}/performance`,
      retention: config.logRetentionDays as logs.RetentionDays,
      encryptionKey: data.key,
      removalPolicy: config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });

    // A private DNS namespace: only resolvable inside the VPC. Service Connect gives the client tasks their names.
    this.namespace = new servicediscovery.PrivateDnsNamespace(this, 'Namespace', {
      name: `${clusterName}.internal`,
      vpc: network.vpc,
      description: `${PROJECT_TAG} ${config.stage}: task-to-task names (ECS Service Connect)`,
    });

    this.namespace.node.addDependency(insights);
    this.cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName,
      vpc: network.vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
      enableFargateCapacityProviders: true,
      // ECS Exec sessions are encrypted with the stage key and logged by default, only when the config allows them.
      executeCommandConfiguration: config.debugAccess ? { kmsKey: this.key, logging: ecs.ExecuteCommandLogging.DEFAULT } : undefined,
    });
    this.cluster.addDefaultCapacityProviderStrategy(FARGATE_STRATEGY);
    this.cluster.node.addDependency(insights, this.namespace);

    this.hosts = { cluster: this.cluster, clusterName, namespace: this.namespace, hostSecurityGroup: network.securityGroups.bbbHost };
  }

  /**
   * The log group of one service, made in `scope` so that it goes with its service's stack: /bbb/<stage>/<name>,
   * retention logRetentionDays, encrypted with the stage key, deleted with the stack unless retainData.
   */
  logGroup(scope: Construct, name: string): logs.LogGroup {
    return new logs.LogGroup(scope, `LogGroup-${name}`, {
      logGroupName: `/bbb/${this.config.stage}/${name}`,
      retention: this.config.logRetentionDays as logs.RetentionDays,
      encryptionKey: this.key,
      removalPolicy: this.config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
  }

  /**
   * The stage key for a principal that writes to a log group of logGroup(): kms:GenerateDataKey and kms:Decrypt, only
   * through CloudWatch Logs (logKeyStatement). Every writer: the task execution roles (executionRole) and
   * the functions' roles (deploy helpers, Scaler stack).
   */
  grantLogKey(principal: iam.IPrincipal): void {
    if (this.logWriters.has(principal)) return;
    this.logWriters.add(principal);
    principal.addToPrincipalPolicy(logKeyStatement(this.key.keyArn, this.region));
  }

  /**
   * The instance role of EC2 hosts in this cluster (BigBlueButton slots, TURN), made in `scope`: the ECS agent's calls
   * for this cluster only; images and secrets go through the task execution roles. Session Manager only with debugAccess;
   * with hostMetrics the CloudWatch agent may put metrics into HOST_METRICS_NAMESPACE.
   */
  instanceRole(scope: Construct, description: string): iam.Role {
    const stack = Stack.of(scope);
    const clusterArn = stack.formatArn({ service: 'ecs', resource: 'cluster', resourceName: this.hosts.clusterName });
    const instancesArn = stack.formatArn({ service: 'ecs', resource: 'container-instance', resourceName: `${this.hosts.clusterName}/*` });
    const role = new iam.Role(scope, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: `${PROJECT_TAG} ${this.config.stage}: ${description} (ECS agent${hostMetricsOn(this.config) ? ' and CloudWatch agent' : ''} only)`,
      inlinePolicies: {
        'ecs-agent': new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ actions: ['ecs:DiscoverPollEndpoint', 'ec2:DescribeTags'], resources: ['*'] }),
            new iam.PolicyStatement({
              actions: ['ecs:RegisterContainerInstance', 'ecs:DeregisterContainerInstance', 'ecs:Poll', 'ecs:StartTelemetrySession', 'ecs:UpdateContainerInstancesState', 'ecs:Submit*'],
              resources: [clusterArn, instancesArn],
            }),
            new iam.PolicyStatement({
              actions: ['ecs:TagResource'],
              resources: [clusterArn, instancesArn],
              conditions: { StringEquals: { 'ecs:CreateAction': 'RegisterContainerInstance' } },
            }),
          ],
        }),
        // hostMetrics: the CloudWatch agent (assets/host-metrics) puts its metrics into its own namespace, nothing else.
        ...(hostMetricsOn(this.config) ? {
          'host-metrics': new iam.PolicyDocument({
            statements: [new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'], conditions: { StringEquals: { 'cloudwatch:namespace': HOST_METRICS_NAMESPACE } } })],
          }),
        } : {}),
      },
    });
    nagAcknowledge(role, 'AwsSolutions-IAM5[Resource::*]', 'ecs:DiscoverPollEndpoint and ec2:DescribeTags have no resource-level permission.'
      + (hostMetricsOn(this.config) ? ` cloudwatch:PutMetricData has none either and is held to the namespace ${HOST_METRICS_NAMESPACE} by its condition.` : ''));
    nagAcknowledge(role, `AwsSolutions-IAM5[Resource::${instancesArn}]`,
      'Container instances get their ids at registration; the resource is limited to this cluster\'s instances.');
    nagAcknowledge(role, 'AwsSolutions-IAM5[Action::ecs:Submit*]', 'The agent reports task, container and attachment state (SubmitTaskStateChange, SubmitContainerStateChange, SubmitAttachmentStateChanges), only in this cluster.');
    if (this.config.debugAccess) {
      role.addManagedPolicy(iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'));
      nagAcknowledge(role, 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore]',
        `debugAccess is true for stage ${this.config.stage}: Session Manager on the hosts (addendum 3.9); without it the role has no managed policy.`);
    }
    return role;
  }

  /**
   * An ECS secret from a secret that the stage key encrypts (all of this deployment's secrets). ECS grants the task's
   * execution role secretsmanager:GetSecretValue on it (Secret.grantRead). The KMS half of that grant goes to a
   * kms.ViaServicePrincipal, which holds no policy, and a key imported by ARN has no key policy CDK could extend: it
   * reaches neither the role's policy nor the key policy, and the task fails to start with "Access to KMS is not
   * allowed". So this grant also gives the reading role kms:Decrypt on the stage key, only through
   * Secrets Manager and only for the secrets it reads: Secrets Manager decrypts a secret value with the encryption
   * context SecretARN = the secret's ARN (AWS Secrets Manager User Guide, "Secrets Manager encryption context").
   * Use this for every ECS secret; `secret` must be imported by its full ARN or be a secret of this app.
   */
  ecsSecret(secret: secretsmanager.ISecret, field?: string): ecs.Secret {
    const inner = ecs.Secret.fromSecretsManager(secret, field);
    return {
      arn: inner.arn,
      hasField: inner.hasField,
      grantRead: (grantee: iam.IGrantable) => {
        this.grantSecretKey(grantee.grantPrincipal, secret.secretArn);
        return inner.grantRead(grantee);
      },
    };
  }

  /** One kms:Decrypt statement per reading principal, whose SecretARN list grows with each secret it is granted. */
  private grantSecretKey(principal: iam.IPrincipal, secretArn: string): void {
    let arns = this.secretReaders.get(principal);
    if (!arns) {
      const list: string[] = [];
      arns = list;
      this.secretReaders.set(principal, list);
      principal.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [this.key.keyArn],
        conditions: {
          StringEquals: {
            'kms:ViaService': `secretsmanager.${this.region}.amazonaws.com`,
            'kms:EncryptionContext:SecretARN': Lazy.list({ produce: () => list }),
          },
        },
      }));
    }
    if (!arns.includes(secretArn)) arns.push(secretArn);
  }

  /**
   * A task execution role in `scope` that may pull the images of `keys` and nothing else (registry.grantPull); `set`:
   * their host image set, for the images of a BigBlueButton slot host.
   * ECS adds the rights for the log group itself, and for each ECS secret of the task definition through its grantRead;
   * the stage key's part of that comes from `ecsSecret`.
   */
  executionRole(scope: Construct, id: string, registry: RegistryStack, keys: readonly ImageKey[], set?: string): iam.Role {
    const stack = Stack.of(scope);
    const role = new iam.Role(scope, id, {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
      }),
      description: `${PROJECT_TAG} ${this.config.stage}: ECS task execution role (${keys.join(', ')})`,
    });
    // Every task logs through awslogs to a log group the stage key encrypts.
    this.grantLogKey(role);
    // Empty when every image comes straight from Docker Hub (no dockerHubCredentialArn): then no ECR right at all.
    if (registry.grantPull(role, keys, set).principalStatements.length > 0) {
      nagAcknowledge(role, 'AwsSolutions-IAM5[Resource::*]',
        'ecr:GetAuthorizationToken has no resource-level permission; the image pulls themselves are limited to the repositories of this task (registry.grantPull).');
    }
    return role;
  }
}
