import * as path from 'node:path';
import { App, CfnOutput, CfnResource, Duration, RemovalPolicy, Stack, StackProps, Tags, Validations } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { AwsSolutionsChecks } from 'cdk-nag';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge, UNTAGGED_IN_TEMPLATE } from './checks';
import { PROJECT_TAG } from './config';
import { LoadtestTarget } from './loadtest-target';
import { PORTS } from './network-stack';

/** The generator's own network and task size; 6 bots of 10-bot meetings use about 5 of the 8 vCPU (landings/L1.md). */
export const GENERATOR = {
  vpcCidr: '10.250.0.0/22',
  cpu: 8192,
  memoryMiB: 16384,
  container: 'generator',
  /** pwuser of the Playwright image (the Dockerfile's USER): never root, also if the image changes. */
  user: '1001',
  /** How often the guard empties the prefix list when no generator task runs. */
  guardSchedule: 'rate(10 minutes)',
} as const;

export interface LoadtestStackProps extends StackProps {
  readonly target: LoadtestTarget;
}

export const loadtestStackName = (target: LoadtestTarget) => `BbbLoadtest-${target.name}`;

/**
 * The generator app (cdk/bin/loadtest.ts): one stack per target, tagged, under cdk-nag's AwsSolutionsChecks like the
 * product. It is not part of buildApp, so the product's `cdk deploy --all` never deploys it.
 */
export function buildLoadtestApp(app: App, target: LoadtestTarget): LoadtestStack {
  const tags = { project: PROJECT_TAG, 'loadtest-target': target.name };
  const stack = new LoadtestStack(app, loadtestStackName(target), {
    env: { account: target.account, region: target.region },
    tags,
    description: `${PROJECT_TAG} load generator for ${target.origin}: Fargate bots in their own VPC, the prefix list that admits them during a run, its guard`,
    target,
  });
  for (const [key, value] of Object.entries(tags)) Tags.of(app).add(key, value, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return stack;
}

/**
 * The load generator of acceptance/ (src/load): Fargate tasks with Chromium bots in a VPC of their own, which reach the target only
 * as the internet does. Their addresses change with every task, so the target admits them through one customer-managed
 * prefix list that starts empty, referenced by the rules of target.admit: the orchestrator (acceptance/src/load/orchestrate.ts)
 * adds each task's /32 and removes all entries at the end, and the guard here empties it every 10 minutes while no
 * generator task runs. Nothing of the target changes but those rules, which go with this stack.
 */
export class LoadtestStack extends Stack {
  /** Two zones of the region, named so that synth makes no lookup. */
  override get availabilityZones(): string[] {
    return [`${this.region}a`, `${this.region}b`];
  }

  constructor(scope: Construct, id: string, props: LoadtestStackProps) {
    super(scope, id, props);
    const { target } = props;
    const stage = target.name;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(GENERATOR.vpcCidr),
      availabilityZones: this.availabilityZones,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false }],
    });
    const noFlowLog = 'The generator VPC has no inbound rule and exists only for load tests; the stage VPC\'s flow log records its traffic at the stage.';
    nagAcknowledge(vpc, 'AwsSolutions-VPC7', noFlowLog);
    checkovSkip(vpc, 'CKV2_AWS_11', noFlowLog);

    const generators = new ec2.SecurityGroup(this, 'GeneratorSecurityGroup', { vpc, description: 'Load generator tasks: no ingress', allowAllOutbound: false });
    generators.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to the target, the image registry and CloudWatch Logs');
    for (const a of target.admit.filter((x) => x.protocol === 'udp')) {
      generators.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.udpRange(a.fromPort, a.toPort), `UDP to the target: ${a.description}`);
    }
    // Two network profiles of the acceptance suite, both only narrower than the generators' group:
    // TURN-2: TCP 443 out and nothing else, so media can only go through TURN over TLS; its tasks are admitted.
    const tcpOnly = new ec2.SecurityGroup(this, 'TcpOnlySecurityGroup', { vpc, description: 'TURN-2 tasks: no ingress, only TCP 443 out (no UDP)', allowAllOutbound: false });
    tcpOnly.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS and TURN over TLS to the target, the image registry and CloudWatch Logs');
    // NEG-1: the generators' egress, but its tasks are never put into the prefix list: an outsider for the target.
    const outsider = new ec2.SecurityGroup(this, 'OutsiderSecurityGroup', { vpc, description: 'NEG-1 tasks: no ingress, never admitted by the target', allowAllOutbound: false });
    outsider.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(PORTS.https), 'HTTPS to the target (expected to get no answer), the image registry and CloudWatch Logs');
    // Each TCP port of network.mustBeClosed, so that NEG-1 sees the target's refusal, not the task's own block.
    for (const port of [...new Set(target.mustBeClosed.map((x) => x.port))].filter((p) => p !== PORTS.https).sort((x, y) => x - y)) {
      outsider.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(port), `TCP ${port} to a network.mustBeClosed entry (expected to get no answer)`);
    }
    for (const a of target.admit.filter((x) => x.protocol === 'udp')) {
      outsider.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.udpRange(a.fromPort, a.toPort), `UDP to the target (expected to get no answer): ${a.description}`);
    }

    // The generators' addresses, only while a run lasts. Each reference counts maxEntries against a group's rule quota.
    const prefixList = new ec2.PrefixList(this, 'GeneratorAddresses', {
      prefixListName: `bbb-${stage}-loadtest`,
      addressFamily: ec2.AddressFamily.IP_V4,
      maxEntries: target.maxTasks,
    });
    // The only change to the target: one rule per admit entry on its own group, gone with this stack.
    target.admit.forEach((a, i) => new ec2.CfnSecurityGroupIngress(this, `Admit${i}`, {
      groupId: a.securityGroupId,
      ipProtocol: a.protocol,
      fromPort: a.fromPort,
      toPort: a.toPort,
      sourcePrefixListId: prefixList.prefixListId,
      description: a.description,
    }));

    const generatorCluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `bbb-${stage}-loadtest`,
      vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
    });
    const logGroup = this.logGroup('Logs', `/bbb-loadtest/${stage}/generator`);
    const executionRole = new iam.Role(this, 'ExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }),
      description: `${PROJECT_TAG} ${stage}: ECS task execution role (load generator)`,
    });
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }),
      description: `${PROJECT_TAG} ${stage}: load generator task (no AWS permission; it writes only to stdout)`,
    });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
      family: `bbb-${stage}-loadtest`,
      cpu: GENERATOR.cpu,
      memoryLimitMiB: GENERATOR.memoryMiB,
      // arm64 (Graviton): the image builds natively on arm64 machines (Graviton, Apple silicon); an x86_64 build machine
      // needs QEMU for the one RUN step (on 2026-11-18 the x86_64 image could not be built on this team's arm64 host).
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      executionRole,
      taskRole,
      volumes: [{ name: 'tmp' }],
    });
    const image = new ecrAssets.DockerImageAsset(this, 'Image', {
      directory: path.join(__dirname, '..', '..', 'acceptance'),
      platform: ecrAssets.Platform.LINUX_ARM64,
      exclude: ['node_modules', 'results', 'test', 'config', '.gitignore'],
    });
    // The administrator by its ARN. ECS grants the execution role GetSecretValue on it; with a customer-managed key the
    // role also needs kms:Decrypt, given here only through Secrets Manager and only for this secret.
    const admin = secretsmanager.Secret.fromSecretCompleteArn(this, 'GreenlightAdmin', target.secrets.greenlightAdminSecretArn);
    if (target.secrets.kmsKeyArn) {
      executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [target.secrets.kmsKeyArn],
        conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${this.region}.amazonaws.com`, 'kms:EncryptionContext:SecretARN': [admin.secretArn] } },
      }));
    }
    const container = taskDefinition.addContainer(GENERATOR.container, {
      image: ecs.ContainerImage.fromDockerImageAsset(image),
      essential: true,
      readonlyRootFilesystem: true,
      user: GENERATOR.user,
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'generator', mode: ecs.AwsLogDriverMode.NON_BLOCKING }),
      environment: { TASK_VCPU: String(GENERATOR.cpu / 1024), HOME: '/tmp' },
      secrets: { GL_EMAIL: ecs.Secret.fromSecretsManager(admin, 'email'), GL_PASSWORD: ecs.Secret.fromSecretsManager(admin, 'password') },
      stopTimeout: Duration.seconds(30),
    });
    container.addMountPoints({ containerPath: '/tmp', sourceVolume: 'tmp', readOnly: false });
    nagAcknowledge(taskDefinition, 'AwsSolutions-ECS2', 'The environment holds the vCPU count and HOME; the run\'s plan (LT_TASK) comes as an override at RunTask, the administrator as ECS secrets.');
    nagAcknowledge(executionRole, 'AwsSolutions-IAM5[Resource::*]', 'ecr:GetAuthorizationToken has no resource-level permission; the pull itself is limited to the CDK assets repository.');

    this.guard(stage, generatorCluster, prefixList);

    const outputs: Record<string, string> = {
      Cluster: generatorCluster.clusterArn,
      TaskDefinition: taskDefinition.taskDefinitionArn,
      ContainerName: GENERATOR.container,
      Subnets: vpc.publicSubnets.map((s) => s.subnetId).join(','),
      SecurityGroup: generators.securityGroupId,
      TcpOnlySecurityGroup: tcpOnly.securityGroupId,
      OutsiderSecurityGroup: outsider.securityGroupId,
      PrefixList: prefixList.prefixListId,
      LogGroup: logGroup.logGroupName,
      MaxTasks: String(target.maxTasks),
    };
    // Output keys without a hash: the orchestrator reads them by these names; the target's own values it reads from
    // the target file.
    for (const [key, value] of Object.entries(outputs)) new CfnOutput(this, `Output${key}`, { value }).overrideLogicalId(key);
  }

  /**
   * Every 10 minutes: when no generator task runs, the prefix list loses every entry. A run's orchestrator empties it
   * itself; this covers an orchestrator that died. Step Functions calls the APIs directly (no function code).
   */
  /**
   * A log group of this stack, deleted with it. shortcut: CloudWatch Logs' own encryption, no customer-managed key: the
   * lines hold bot names, times and statistics, no participant data and no secret; a key would outlive the stack by its
   * 7-day deletion window.
   */
  private logGroup(id: string, logGroupName: string): logs.LogGroup {
    const group = new logs.LogGroup(this, id, { logGroupName, retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    checkovSkip(group, 'CKV_AWS_158', 'Load test lines only (bot names, times, WebRTC statistics), no participant data and no secret; encrypted by CloudWatch Logs itself.');
    return group;
  }

  private guard(stage: string, generatorCluster: ecs.Cluster, prefixList: ec2.PrefixList): void {
    const listTasks = tasks.CallAwsService.jsonata(this, 'ListRunningTasks', {
      service: 'ecs',
      action: 'listTasks',
      parameters: { Cluster: generatorCluster.clusterArn, DesiredStatus: 'RUNNING' },
      iamResources: ['*'],
      iamAction: 'ecs:ListTasks',
      outputs: '{% { "running": $count($states.result.TaskArns) } %}',
    });
    const entries = tasks.CallAwsService.jsonata(this, 'GetEntries', {
      service: 'ec2',
      action: 'getManagedPrefixListEntries',
      parameters: { PrefixListId: prefixList.prefixListId },
      iamResources: [prefixList.prefixListArn],
      outputs: '{% { "cidrs": [$states.result.Entries.Cidr] } %}',
    });
    const describe = tasks.CallAwsService.jsonata(this, 'DescribeList', {
      service: 'ec2',
      action: 'describeManagedPrefixLists',
      parameters: { PrefixListIds: [prefixList.prefixListId] },
      iamResources: ['*'],
      outputs: '{% { "cidrs": $states.input.cidrs, "version": $states.result.PrefixLists[0].Version } %}',
    });
    const remove = tasks.CallAwsService.jsonata(this, 'RemoveEntries', {
      service: 'ec2',
      action: 'modifyManagedPrefixList',
      parameters: {
        PrefixListId: prefixList.prefixListId,
        CurrentVersion: '{% $states.input.version %}',
        RemoveEntries: '{% [$map($states.input.cidrs, function($c) { { "Cidr": $c } })] %}',
      },
      iamResources: [prefixList.prefixListArn],
    });
    const done = new sfn.Succeed(this, 'Nothing to do');
    const definition = listTasks.next(
      sfn.Choice.jsonata(this, 'Generators running?')
        .when(sfn.Condition.jsonata('{% $states.input.running > 0 %}'), done)
        .otherwise(entries.next(
          sfn.Choice.jsonata(this, 'Entries left?')
            .when(sfn.Condition.jsonata('{% $count($states.input.cidrs) > 0 %}'), describe.next(remove))
            .otherwise(done),
        )),
    );
    const guardLogs = this.logGroup('GuardLogs', `/bbb-loadtest/${stage}/guard`);
    const machine = new sfn.StateMachine(this, 'Guard', {
      stateMachineName: `bbb-${stage}-loadtest-guard`,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      queryLanguage: sfn.QueryLanguage.JSONATA,
      tracingEnabled: true,
      logs: { destination: guardLogs, level: sfn.LogLevel.ALL, includeExecutionData: false },
      timeout: Duration.minutes(5),
    });
    // As in deploy-helpers.ts: depend only on the role's policy (cfn-lint W3005 on the role, already referenced).
    (machine.node.defaultChild as CfnResource).addOverride('DependsOn', [this.getLogicalId(machine.role.node.findChild('DefaultPolicy').node.defaultChild as CfnResource)]);
    nagAcknowledge(machine, 'AwsSolutions-IAM5[Resource::*]',
      'ecs:ListTasks and ec2:DescribeManagedPrefixLists have no resource-level permission; ListTasks names this cluster in its call. X-Ray and the log delivery need *.');

    const role = new iam.Role(this, 'GuardScheduleRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }),
      description: `${PROJECT_TAG} ${stage}: EventBridge Scheduler starts the load test guard`,
    });
    machine.grantStartExecution(role);
    const schedule = new scheduler.CfnSchedule(this, 'GuardSchedule', {
      name: `bbb-${stage}-loadtest-guard`,
      description: `${PROJECT_TAG} ${stage}: empties the load test prefix list while no generator task runs`,
      scheduleExpression: GENERATOR.guardSchedule,
      scheduleExpressionTimezone: 'UTC',
      flexibleTimeWindow: { mode: 'OFF' },
      state: 'ENABLED',
      target: { arn: machine.stateMachineArn, roleArn: role.roleArn, input: '{}', retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 300 } },
    });
    schedule.node.addDependency(role.node.findChild('DefaultPolicy'));
  }
}
