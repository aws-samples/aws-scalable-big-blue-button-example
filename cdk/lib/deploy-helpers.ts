import * as fs from 'node:fs';
import * as path from 'node:path';
import { CfnResource, CustomResource, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge, NODE24_RUNTIME } from './checks';
import { ClusterStack } from './cluster-stack';
import { Config, PROJECT_TAG } from './config';
import type { AppDatabaseUser } from './data-stack';
import type { BbbSlotGeneration } from './bbb-slot-generation';
import { REPO_ROOT } from './upstream-image';

/**
 * The deploy helpers in the CDK app: each one a Lambda function from the
 * one zip that automation/ builds (the Terraform version deploys the same file), called by CloudFormation as the
 * service token of a custom resource. The function answers CloudFormation itself (automation/src/lifecycle.ts), so no
 * provider framework function and no Trigger provider stands between them: a Trigger knows no delete, which the SMTP
 * key needs, and either framework would add a function of its own whose runtime, concurrency and role CDK chooses.
 */

export const AUTOMATION_DIST = path.join(REPO_ROOT, 'automation', 'dist');

/** What `npm run build` in automation/ writes besides the zip: the setup task's command and variable names. */
export interface SetupCommand {
  readonly entryPoint: string[];
  readonly command: string[];
  readonly variables: { readonly siteSettings: string; readonly adminEmail: string; readonly adminPassword: string };
  /** QUIET_API_LOG of automation/src/greenlight-command.ts (landing RC3, finding D11). */
  readonly quietApiLog: { readonly container: string; readonly volume: string; readonly dir: string; readonly entryPoint: string[]; readonly rubyopt: string };
}

/**
 * The environment variables each scaler function reads (automation src/handlers), name -> meaning, and the properties
 * of the db-users and generation-guard helpers (automation src/db-users.ts, src/generation-guard.ts), which have no
 * environment.
 */
export interface FunctionEnvironment {
  readonly scaler: Record<string, string>;
  readonly probe: Record<string, string>;
  readonly retention: Record<string, string>;
  readonly recordingFiles: Record<string, string>;
  readonly recordingHandoff: Record<string, string>;
  readonly handoffFiles: Record<string, string>;
  readonly dbUsers: Record<string, string>;
  readonly generationGuard: Record<string, string>;
  /** The properties of the k8s-apply helper of platform eks (automation src/k8s-apply.ts, landing E04). */
  readonly k8sApply: Record<string, string>;
  /** The pinned default.pdf of the default-presentation helper (automation src/default-presentation.ts). */
  readonly defaultPresentation: { readonly url: string; readonly sha256: string; readonly bytes: number; readonly licence: string };
  /** The probe calls the scaler has in flight at most: hosts asked at once times calls per host (automation
   *  src/handlers/scaler.ts PROBE_PARALLEL, PROBE_HOST_CALLS). The probe's reserved concurrency is above it. */
  readonly scalerProbeCalls: { readonly hostsAtOnce: number; readonly callsPerHost: number };
}

/** The build output of automation/; synth stops with the command to run when it is missing. */
export function automationBuild(dist = AUTOMATION_DIST): { zip: string; setup: SetupCommand; environment: FunctionEnvironment } {
  const zip = path.join(dist, 'automation.zip');
  const setup = path.join(dist, 'greenlight-setup.json');
  const environment = path.join(dist, 'environment.json');
  if (![zip, setup, environment].every((f) => fs.existsSync(f))) {
    throw new Error(`${path.relative(REPO_ROOT, dist)} has no automation.zip, greenlight-setup.json or environment.json: run "npm ci && npm run build" in automation/ before the CDK app`);
  }
  return { zip, setup: JSON.parse(fs.readFileSync(setup, 'utf8')) as SetupCommand, environment: JSON.parse(fs.readFileSync(environment, 'utf8')) as FunctionEnvironment };
}

/** Lambda timeout of a helper: the most Lambda allows; the setup task's own limit is shorter (automation DEFAULT_TIMEOUT_SECONDS). */
const HELPER_TIMEOUT = Duration.minutes(15);

/** What a helper takes from its cluster layer: its log group and the stage key for it (ClusterStack, and EksClusterStack with platform eks). */
export type LogHome = Pick<ClusterStack, 'logGroup' | 'grantLogKey'>;

interface DeployHelperProps {
  readonly config: Config;
  readonly cluster: LogHome;
  /** The helper's name: greenlight-setup, smtp-password, db-users or generation-guard. */
  readonly name: string;
  /** The export of automation/src/index.ts. */
  readonly handler: string;
}

/**
 * One helper function: its own role with nothing but what the caller adds and its log stream rights, its own log group
 * (/bbb/<stage>/<name>-helper, logRetentionDays, stage key), one invocation at a time, no retry of a failed event.
 */
export class DeployHelper extends Construct {
  readonly role: iam.Role;
  readonly function: lambda.Function;

  constructor(scope: Construct, id: string, props: DeployHelperProps) {
    super(scope, id);
    const { config, cluster, name } = props;
    this.role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `${PROJECT_TAG} ${config.stage}: deploy helper ${name}`,
    });
    const logGroup = cluster.logGroup(this, `${name}-helper`);
    this.role.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }));
    cluster.grantLogKey(this.role);
    this.function = new lambda.Function(this, 'Function', {
      description: `${PROJECT_TAG} ${config.stage}: deploy helper ${name}`,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      code: lambda.Code.fromAsset(automationBuild().zip),
      handler: `index.${props.handler}`,
      role: this.role,
      logGroup,
      timeout: HELPER_TIMEOUT,
      memorySize: 256,
      reservedConcurrentExecutions: 1,
      retryAttempts: 0,
    });
    const fn = this.function.node.defaultChild as lambda.CfnFunction;
    // CDK makes the function depend on its role and on the role's policy; the role is already referenced (GetAtt), which
    // cfn-lint 1.46.0 reports as W3005. Only the policy dependency carries information: no call before the rights exist.
    fn.addOverride('DependsOn', [Stack.of(this).getLogicalId(this.role.node.findChild('DefaultPolicy').node.defaultChild as CfnResource)]);
    checkovSkip(fn, 'CKV_AWS_116', 'CloudFormation (or Terraform) invokes the helper and receives its answer or its failure; a dead-letter queue would hold events nobody waits for.');
    nagAcknowledge(this.function, 'AwsSolutions-L1', NODE24_RUNTIME);
    checkovSkip(fn, 'CKV_AWS_117', 'The helper only calls AWS APIs (ECS, IAM, Secrets Manager, RDS Data API, Auto Scaling, CloudFormation) and the CloudFormation response URL; without a NAT gateway (owner decision 4) a VPC would cut it off from them.');
  }

  /** A custom resource served by this helper; CloudFormation waits at most as long as the function may run. */
  resource(id: string, resourceType: string, properties: Record<string, unknown>): CustomResource {
    const resource = new CustomResource(this, id, {
      serviceToken: this.function.functionArn,
      resourceType,
      properties,
      serviceTimeout: HELPER_TIMEOUT.plus(Duration.minutes(1)),
    });
    return resource;
  }
}

export interface GreenlightSetupProps {
  readonly config: Config;
  readonly cluster: ClusterStack;
  readonly taskDefinition: ecs.FargateTaskDefinition;
  readonly containerName: string;
  readonly subnets: readonly string[];
  readonly securityGroups: readonly string[];
}

/**
 * Runs the Greenlight setup task (database, site settings, administrator) on every create and on every change of the
 * task definition: image, settings or variables. The helper may start only this task definition in this cluster, pass
 * only its two roles, and read or stop only tasks of this cluster.
 */
export class GreenlightSetup extends Construct {
  readonly resource: CustomResource;

  constructor(scope: Construct, id: string, props: GreenlightSetupProps) {
    super(scope, id);
    const { config, cluster, taskDefinition } = props;
    const stack = Stack.of(this);
    const helper = new DeployHelper(this, 'Helper', { config, cluster, name: 'greenlight-setup', handler: 'greenlightSetup' });
    const inCluster = { ArnEquals: { 'ecs:cluster': cluster.cluster.clusterArn } };
    const tasks = stack.formatArn({ service: 'ecs', resource: 'task', resourceName: `${cluster.hosts.clusterName}/*` });
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['ecs:RunTask'], resources: [taskDefinition.taskDefinitionArn], conditions: inCluster }));
    helper.role.addToPolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: [taskDefinition.taskRole.roleArn, taskDefinition.obtainExecutionRole().roleArn],
      conditions: { StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
    }));
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['ecs:DescribeTasks', 'ecs:StopTask'], resources: [tasks], conditions: inCluster }));
    // RunTask with propagateTags tags the new task; allowed only as part of RunTask.
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['ecs:TagResource'], resources: [tasks], conditions: { StringEquals: { 'ecs:CreateAction': 'RunTask' } } }));
    nagAcknowledge(helper.role, `AwsSolutions-IAM5[Resource::arn:${stack.partition}:ecs:${stack.region}:${stack.account}:task/${cluster.hosts.clusterName}/*]`,
      'A task id exists only after RunTask; the resource is limited to tasks of this cluster, and the ecs:cluster condition says the same.');

    this.resource = helper.resource('Run', 'Custom::GreenlightSetup', {
      Cluster: cluster.cluster.clusterArn,
      TaskDefinition: taskDefinition.taskDefinitionArn,
      ContainerName: props.containerName,
      Subnets: props.subnets,
      SecurityGroups: props.securityGroups,
      AssignPublicIp: 'ENABLED',
      // Not read by the helper: a new address in the config runs the setup again, which then creates that administrator.
      AdminEmail: config.adminEmail,
    });
    // The task must be able to pull its image and read its secrets when it starts.
    this.resource.node.addDependency(taskDefinition.obtainExecutionRole(), taskDefinition.taskRole);
  }
}

/** The address Greenlight sends from; the sending user may use no other. */
export const smtpSender = (config: Config): string => `noreply@${config.domain}`;

export interface SmtpPasswordProps {
  readonly config: Config;
  readonly cluster: LogHome;
  /** The stage key (imported), which encrypts the secret. */
  readonly key: kms.IKey;
  readonly removalPolicy: RemovalPolicy;
}

/**
 * SMTP credentials for Greenlight's mail through SES: a dedicated IAM user that may send only from the sender address of
 * the domain identity, and a secret that the smtp-password helper fills with the user name and the derived SMTP password
 * of a key it makes for that user (and deletes again with the stack).
 */
export class SmtpPassword extends Construct {
  readonly secret: secretsmanager.Secret;
  readonly usernameField = 'username';
  readonly passwordField = 'password';
  /** Changes whenever the helper makes a new key; Greenlight carries it, so that it restarts with the new password. */
  readonly version: string;

  constructor(scope: Construct, id: string, props: SmtpPasswordProps) {
    super(scope, id);
    const { config, cluster, key } = props;
    const stack = Stack.of(this);
    // The group carries the permission (the SES guide's advice since 2024), the user only the key the helper makes.
    // While the account is in the SES sandbox, SES also authorizes the send against the recipient's verified address
    // identity; the administrator's address is the one recipient the stage itself configures.
    const group = new iam.Group(this, 'SendingGroup');
    group.addToPolicy(new iam.PolicyStatement({
      actions: ['ses:SendRawEmail'],
      resources: [config.domain, config.adminEmail].map((resourceName) => stack.formatArn({ service: 'ses', resource: 'identity', resourceName })),
      conditions: { StringEquals: { 'ses:FromAddress': smtpSender(config) } },
    }));
    const user = new iam.User(this, 'SendingUser', { groups: [group] });

    this.secret = new secretsmanager.Secret(this, 'Secret', {
      description: `${PROJECT_TAG} ${config.stage}: SES SMTP user name and password of Greenlight (written by the smtp-password helper)`,
      encryptionKey: key,
      removalPolicy: props.removalPolicy,
      // A placeholder until the helper writes the credentials; CloudFormation never generates it again on an update.
      generateSecretString: { secretStringTemplate: '{}', generateStringKey: 'placeholder', excludePunctuation: true },
    });
    nagAcknowledge(this.secret, 'AwsSolutions-SMG4',
      'Derived from an IAM access key the smtp-password helper makes; a change of the user or the secret makes a new key, and the stack deletes it. Secrets Manager rotation cannot make SES SMTP passwords.');

    const helper = new DeployHelper(this, 'Helper', { config, cluster, name: 'smtp-password', handler: 'smtpPassword' });
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['iam:CreateAccessKey', 'iam:DeleteAccessKey', 'iam:ListAccessKeys'], resources: [user.userArn] }));
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'], resources: [this.secret.secretArn] }));
    helper.role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${stack.region}.amazonaws.com` } },
    }));
    const resource = helper.resource('Credentials', 'Custom::SmtpPassword', { UserName: user.userName, SecretId: this.secret.secretArn, Region: stack.region });
    this.version = resource.getAttString('CredentialsVersion');
  }
}

export interface DbUsersProps {
  readonly config: Config;
  readonly cluster: LogHome;
  /** The Aurora cluster's ARN; the Data API must be on (Data stack). */
  readonly databaseClusterArn: string;
  /** The admin secret, which only this helper may read. */
  readonly adminSecret: secretsmanager.ISecret;
  /** The stage key (imported), which encrypts all three secrets. */
  readonly key: kms.IKey;
  readonly users: Record<string, AppDatabaseUser>;
}

/**
 * The db-users helper (automation/src/db-users.ts): per application a login role with the password of
 * its own secret and the database it owns, through the RDS Data API with the admin secret, on every create and update.
 * It may run SQL only on this cluster, read only these three secrets, write only the two application secrets (rotation:
 * config aurora.passwordRotation) and use the stage key only through Secrets Manager. Its attribute per role, the
 * version id of that role's secret, goes into the task definitions of the services that use it, so they restart with a
 * rotated password.
 */
export class DbUsers extends Construct {
  readonly resource: CustomResource;

  constructor(scope: Construct, id: string, props: DbUsersProps) {
    super(scope, id);
    const { config, cluster, key, adminSecret, users } = props;
    const stack = Stack.of(this);
    const helper = new DeployHelper(this, 'Helper', { config, cluster, name: 'db-users', handler: 'dbUsers' });
    const appSecrets = Object.values(users).map((u) => u.secret.secretArn);
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['rds-data:ExecuteStatement'], resources: [props.databaseClusterArn] }));
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [adminSecret.secretArn, ...appSecrets] }));
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:PutSecretValue'], resources: appSecrets }));
    helper.role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${stack.region}.amazonaws.com` } },
    }));
    const properties = {
      ClusterArn: props.databaseClusterArn,
      MasterSecretArn: adminSecret.secretArn,
      PasswordRotation: String(config.aurora.passwordRotation ?? 0),
      Users: Object.values(users).map((u) => ({ Role: u.user, Database: u.database, SecretArn: u.secret.secretArn, CreateDb: String(u.createDb) })),
    };
    // The helper's contract (automation dist/environment.json, dbUsers): the Terraform version passes the same names.
    checkContract('db-users', properties, automationBuild().environment.dbUsers);
    this.resource = helper.resource('Users', 'Custom::DbUsers', properties);
  }

  /** The version id of `user`'s secret after the helper applied it; a rotation changes it. */
  version(user: string): string {
    return this.resource.getAttString(user);
  }
}

/** Checks a helper's properties against its contract in automation dist/environment.json; Terraform passes the same names. */
export function checkContract(helper: string, properties: Record<string, unknown>, contract: Record<string, string>): void {
  const names = Object.keys(properties).sort();
  const expected = Object.keys(contract).sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error(`${helper}: properties ${names.join(', ')} differ from the helper's contract: ${expected.join(', ')}`);
}

export interface GenerationGuardProps {
  readonly config: Config;
  readonly cluster: ClusterStack;
  /** Every BigBlueButton generation of the stack. */
  readonly generations: readonly BbbSlotGeneration[];
  /** The slot groups' termination hook (TERMINATION_HOOK), which the guard deletes when the whole stack is deleted. */
  readonly hookName: string;
}

/**
 * The stage's copy of BigBlueButton's default.pdf (landing RC4): a secret under the stage key that the
 * default-presentation helper (automation/src/default-presentation.ts) fills at deploy time from the pinned commit URL,
 * after checking size and SHA-256. The hosts never fetch it from the internet: the ECS agent hands it to the meet
 * task's one-off container default-presentation, which writes nginx's /www/default.pdf (bbb-slot-generation.ts).
 * The helper may only read and write this secret and use the stage key only through Secrets Manager. A new pin changes
 * the resource's properties and so fetches again; an unchanged pin fetches nothing, so GitHub is needed only when the
 * stage is created or the pin changes. A failed fetch fails the deploy and leaves the stored copy.
 */
export class DefaultPresentation extends Construct {
  readonly secret: secretsmanager.Secret;
  readonly resource: CustomResource;
  readonly pin: FunctionEnvironment['defaultPresentation'];

  constructor(scope: Construct, id: string, props: { readonly config: Config; readonly cluster: LogHome; readonly key: kms.IKey }) {
    super(scope, id);
    const { config, cluster, key } = props;
    const stack = Stack.of(this);
    this.pin = automationBuild().environment.defaultPresentation;
    this.secret = new secretsmanager.Secret(this, 'Secret', {
      description: `${PROJECT_TAG} ${config.stage}: BigBlueButton's default.pdf as base64 (written by the default-presentation helper), no secret`,
      encryptionKey: key,
      // Content of a public file, fetched again on a new stage: nothing to keep.
      removalPolicy: RemovalPolicy.DESTROY,
      // A placeholder until the helper writes the file; CloudFormation never generates it again on an update.
      generateSecretString: { secretStringTemplate: '{}', generateStringKey: 'placeholder', excludePunctuation: true },
    });
    nagAcknowledge(this.secret, 'AwsSolutions-SMG4', 'A copy of a public, pinned file (BigBlueButton\'s default.pdf), not a credential; nothing to rotate.');
    const helper = new DeployHelper(this, 'Helper', { config, cluster, name: 'default-presentation', handler: 'defaultPresentation' });
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'], resources: [this.secret.secretArn] }));
    helper.role.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
      resources: [key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${stack.region}.amazonaws.com` } },
    }));
    this.resource = helper.resource('File', 'Custom::DefaultPresentation', {
      SecretId: this.secret.secretArn, Url: this.pin.url, Sha256: this.pin.sha256, Bytes: String(this.pin.bytes),
    });
  }
}

/**
 * The generation-guard helper (automation/src/generation-guard.ts): one custom resource per Media
 * stack that lists every slot of every generation. A deploy that removes a slot whose Auto Scaling group still runs
 * fails at this resource's update, and CloudFormation rolls the stack back before its cleanup deletes anything; deleting
 * it fails too while a slot runs, unless the whole stack is being deleted. Its logical id stays the same when a
 * generation comes or goes, so that the change reaches it as an update.
 * The helper may read Auto Scaling groups and this stack, and delete lifecycle hooks of this stage's slot groups: it
 * deletes the termination hook only while the whole stack is being deleted, so that the teardown does
 * not wait the hook's timeout for each host.
 */
export class GenerationGuard extends Construct {
  readonly resource: CustomResource;

  constructor(scope: Construct, id: string, props: GenerationGuardProps) {
    super(scope, id);
    const { config, cluster, generations, hookName } = props;
    const stack = Stack.of(this);
    const helper = new DeployHelper(this, 'Helper', { config, cluster, name: 'generation-guard', handler: 'generationGuard' });
    // DescribeAutoScalingGroups has no resource-level permission (Service Authorization Reference, Amazon EC2 Auto
    // Scaling: resource types column empty), so only '*'; the call itself filters on the tags bbb:slot, project and stage.
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['autoscaling:DescribeAutoScalingGroups'], resources: ['*'] }));
    // Only on a delete while a slot runs: DELETE_IN_PROGRESS tells a teardown of the whole stack from a removal.
    helper.role.addToPolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [stack.stackId] }));
    nagAcknowledge(helper.role, 'AwsSolutions-IAM5[Resource::*]',
      'autoscaling:DescribeAutoScalingGroups allows no resource but *; the action reads only, and the helper filters on the slot, project and stage tags.');
    // Only on the slot groups of this project and stage, as the scaler's writes (scaler-stack.ts grantScaler): the group
    // names come from CloudFormation, and the guard runs before CloudFormation deletes them.
    const groups = `arn:${stack.partition}:autoscaling:${stack.region}:${stack.account}:autoScalingGroup:*:autoScalingGroupName/*`;
    helper.role.addToPolicy(new iam.PolicyStatement({
      actions: ['autoscaling:DeleteLifecycleHook'],
      resources: [groups],
      conditions: {
        StringEquals: { 'aws:ResourceTag/project': PROJECT_TAG, 'aws:ResourceTag/stage': config.stage },
        Null: { 'aws:ResourceTag/bbb:slot': 'false' },
      },
    }));
    nagAcknowledge(helper.role, `AwsSolutions-IAM5[Resource::${groups}]`,
      'Only Auto Scaling groups tagged with this project, this stage and bbb:slot (the conditions); their names come from CloudFormation. Used only while the whole Media stack is being deleted.');

    const properties = { Project: PROJECT_TAG, Stage: config.stage, Slots: generations.flatMap((g) => g.slots), HookName: hookName };
    checkContract('generation-guard', properties, automationBuild().environment.generationGuard);
    this.resource = helper.resource('Guard', 'Custom::GenerationGuard', properties);
    // Deleted before anything whose removal ends a meeting: every slot's Auto Scaling group and daemon services.
    for (const g of generations) this.resource.node.addDependency(...Object.values(g.groups), ...Object.values(g.services));
  }
}
