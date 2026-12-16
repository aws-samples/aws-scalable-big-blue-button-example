import { Duration, RemovalPolicy, SecretValue, Stack, StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge } from './checks';
import { Config, platformOf, PROJECT_TAG, recordingOffHost, recordingServices } from './config';
import { AVAILABILITY_ZONES, NetworkStack, PORTS } from './network-stack';

/** Aurora PostgreSQL version: the repository's pin (BBBDBEngineVersion of the CloudFormation line, tag v7.0.0-rc.5). */
export const AURORA_VERSION = rds.AuroraPostgresEngineVersion.VER_17_7;
/** Valkey version and its default parameter group: the pin of the CloudFormation line's cache template (tag v7.0.0-rc.5). */
export const VALKEY_VERSION = '8.1';
export const VALKEY_PARAMETER_GROUP = 'default.valkey8';
/**
 * The POSIX identity every EFS access point enforces. The access point replaces the identity of
 * each NFS call, so the uid inside the BigBlueButton and Scalelite images does not matter.
 */
export const RECORDING_OWNER = '1000';

/** Secrets the deploy generates; their values never appear in a template, a log or an output. */
export const GENERATED_SECRETS = {
  valkeyAuth: { length: 64, description: 'Valkey AUTH token' },
  bbbSharedSecret: { length: 64, description: 'BigBlueButton API shared secret' },
  livekitApiSecret: { length: 64, description: 'LiveKit API secret' },
  turnSharedSecret: { length: 64, description: 'TURN shared secret (coturn static-auth-secret)' },
  scaleliteApiSecret: { length: 64, description: 'Scalelite API secret (LOADBALANCER_SECRET)' },
  scaleliteSecretKeyBase: { length: 128, description: 'Scalelite Rails SECRET_KEY_BASE' },
  greenlightSecretKeyBase: { length: 128, description: 'Greenlight Rails SECRET_KEY_BASE' },
  bbbPostgresPassword: { length: 64, description: 'PostgreSQL on the BigBlueButton hosts (POSTGRES_PASSWORD)' },
  hasuraAdminSecret: { length: 64, description: 'Hasura admin secret of bbb-graphql-server on the BigBlueButton hosts' },
} as const;
export type GeneratedSecret = keyof typeof GENERATED_SECRETS;

/**
 * Valkey logical databases: Scalelite and Greenlight share the replication group and each keeps its keys in its own
 * database, so a FLUSHDB of one never touches the other.
 */
export const VALKEY_DATABASES = { scalelite: 0, greenlight: 1 } as const;
export type ValkeyClient = keyof typeof VALKEY_DATABASES;

/**
 * The database users: per application one PostgreSQL login role with its own secret and the one
 * database it owns. The db-users deploy helper (automation/src/db-users.ts, Frontend stack) creates them through the
 * RDS Data API; no application reads the admin secret. CREATEDB only where the application's start needs it:
 * Scalelite's bin/start (v1.8.7) runs db:create and loads the schema unless the answer says "already exists", which
 * PostgreSQL gives only to a role with CREATEDB (it checks CREATEDB first, dbcommands.c); Greenlight's bin/start
 * (release-3.9.1) goes on after a failed db:create.
 */
export const APP_DATABASES = {
  greenlight: { user: 'greenlight', database: 'greenlight', createDb: false },
  scalelite: { user: 'scalelite', database: 'scalelite', createDb: true },
} as const;
export type AppDatabase = keyof typeof APP_DATABASES;

/** What an application needs to log in: its secret (JSON username, password) and the names. */
export interface AppDatabaseUser {
  readonly secret: secretsmanager.ISecret;
  readonly user: string;
  readonly database: string;
  readonly createDb: boolean;
}

/**
 * The stage key's rights of a principal that writes to a log group the key encrypts (a proof run: 51 AccessDenied
 * kms:GenerateDataKey for 17 writers). CloudWatch Logs calls KMS with the writer's own identity as well as with its
 * service principal, so the writer needs the key too, only through CloudWatch Logs (CloudWatch Logs User Guide, "Encrypt
 * log data in CloudWatch Logs using AWS KMS", step 3). No encryption-context condition: the denied requests of that run
 * carried none (encryptionContext null in CloudTrail), so a condition on the log group's ARN could never match.
 */
export const LOG_KEY_ACTIONS = ['kms:GenerateDataKey', 'kms:Decrypt'];
export const logKeyStatement = (keyArn: string, region: string): iam.PolicyStatement => new iam.PolicyStatement({
  actions: LOG_KEY_ACTIONS,
  resources: [keyArn],
  conditions: { StringEquals: { 'kms:ViaService': `logs.${region}.amazonaws.com` } },
});
/**
 * The service-linked role through which Amazon ECS writes Container Insights to /aws/ecs/containerinsights/<cluster>/
 * (7 of the denials in a proof run). Its policy is AWS's and cannot be extended, so only the key policy can name it. KMS refuses a
 * key policy that names a role which does not exist: the role must exist before the first deploy (cdk/README.md, Deploy).
 */
export const ECS_SERVICE_LINKED_ROLE = 'aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS';

export interface DataStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
}

/**
 * The state of a stage: one KMS key with rotation for everything below, Aurora PostgreSQL
 * Serverless v2, Valkey, EFS with access points, the generated secrets and the VPC flow log.
 * retainData decides deletion protection and what cdk destroy deletes.
 */
export class DataStack extends Stack {
  readonly key: kms.IKey;
  readonly database: rds.DatabaseCluster;
  /** The cluster identifier bbb-<stage>, as a value (not the Ref token): the dimension of the Aurora alarms and dashboard. */
  readonly databaseIdentifier: string;
  readonly cache: elasticache.CfnReplicationGroup;
  readonly fileSystem: efs.FileSystem;
  readonly accessPoints: {
    readonly spool: efs.AccessPoint;
    readonly recordings: efs.AccessPoint;
    readonly published: efs.AccessPoint;
    readonly greenlight: efs.AccessPoint;
    /**
     * Only while recordingServices (a generation records, or bbb.recordingsDeleted is not
     * set): Scalelite's RECORDING_UNPUBLISH_DIR (/recordings/unpublished), for the recording files function alone. It sees nothing above
     * that directory.
     */
    readonly unpublished?: efs.AccessPoint;
    /**
     * Only with recording.offHost (landing S1-06b): /handoff, where the slot hosts' base tasks hand archived recordings
     * off (tmp/<id>, then ready/<id>; assets/bbb-host/recording-handoff.rb).
     */
    readonly handoff?: efs.AccessPoint;
  };
  readonly secrets: Record<GeneratedSecret, secretsmanager.ISecret>;
  /** The Aurora admin secret RDS manages and rotates (JSON keys username and password), encrypted with the stage key.
   * Only the db-users helper reads it, through the Data API; no application and no task. */
  readonly databaseSecret: secretsmanager.ISecret;
  /** Per application its own database user and database (APP_DATABASES), made by the db-users helper. */
  readonly appDatabases: Record<AppDatabase, AppDatabaseUser>;
  /**
   * REDIS_URL per client: rediss://:<AUTH token>@<primary endpoint>:6379/<database>. Greenlight and Scalelite read
   * the URL whole and have no separate password setting, so the deploy writes it into a secret of its own; the
   * template holds only a dynamic reference to the AUTH token, never its value.
   */
  readonly redisUrls: Record<ValkeyClient, secretsmanager.ISecret>;
  /**
   * LIVEKIT_KEYS of LiveKit on the BigBlueButton hosts: "bbb: <LiveKit API secret>". LiveKit takes key and secret only
   * as one value; the template holds only a dynamic reference to the secret, never its value.
   */
  readonly livekitKeys: secretsmanager.ISecret;
  /** Only with platform eks: the role of the EKS cluster, here because the stage key's policy names it (eksClusterRole()). */
  readonly eksClusterRole?: iam.Role;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, { ...props, terminationProtection: props.config.retainData });
    const { config, network } = props;
    const { vpc, securityGroups } = network;
    const removalPolicy = config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const isolated: ec2.SubnetSelection = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };
    const retention = config.logRetentionDays as logs.RetentionDays;
    const sandboxOnly = (what: string) =>
      `retainData is false for stage ${config.stage}: a sandbox or test stage whose ${what} cdk destroy must delete; with retainData true it is on.`;

    const key = new kms.Key(this, 'Key', {
      alias: `alias/bbb-${config.stage}`,
      description: `${PROJECT_TAG} ${config.stage}: EFS, Aurora, Valkey, secrets and logs`,
      enableKeyRotation: true,
      pendingWindow: Duration.days(7),
      removalPolicy,
    });
    // CloudWatch Logs encrypts a log group only with a key whose policy names the service.
    key.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
      actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncryptFrom', 'kms:ReEncryptTo', 'kms:GenerateDataKey', 'kms:GenerateDataKeyWithoutPlaintext', 'kms:DescribeKey'],
      resources: ['*'],
      conditions: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:*` } },
    }));
    // CloudWatch alarms publish to the scaler's topic (Scaler stack), which this key encrypts; SNS asks KMS with the
    // topic's ARN as encryption context, and only topics of this account and region qualify.
    key.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
      resources: ['*'],
      conditions: { ArnLike: { 'kms:EncryptionContext:aws:sns:topicArn': `arn:${this.partition}:sns:${this.region}:${this.account}:*` } },
    }));
    // Container Insights: Amazon ECS writes its log group with its service-linked role, through CloudWatch Logs only.
    // Only with platform ecs (landing E04): platform eks has no ECS cluster, and KMS refuses a key policy that names a
    // role which does not exist, which an account that never used ECS lacks.
    if (platformOf(config) === 'ecs') {
      key.addToResourcePolicy(new iam.PolicyStatement({
        principals: [new iam.ArnPrincipal(`arn:${this.partition}:iam::${this.account}:role/${ECS_SERVICE_LINKED_ROLE}`)],
        actions: LOG_KEY_ACTIONS,
        resources: ['*'],
        conditions: { StringEquals: { 'kms:ViaService': `logs.${this.region}.amazonaws.com` } },
      }));
    }
    const logGroup = (id: string, logGroupName: string) =>
      new logs.LogGroup(this, id, { logGroupName, retention, encryptionKey: key, removalPolicy });

    // VPC flow log, here rather than in Network because its log group needs the key; its role writes with the key.
    const flowLog = new ec2.FlowLog(this, 'FlowLog', {
      resourceType: ec2.FlowLogResourceType.fromVpc(vpc),
      destination: ec2.FlowLogDestination.toCloudWatchLogs(logGroup('FlowLogGroup', `/bbb/${config.stage}/vpc-flow-log`)),
      trafficType: ec2.FlowLogTrafficType.ALL,
      maxAggregationInterval: ec2.FlowLogMaxAggregationInterval.TEN_MINUTES,
    });
    flowLog.iamRole!.addToPrincipalPolicy(logKeyStatement(key.keyArn, this.region));

    const secrets = {} as Record<GeneratedSecret, secretsmanager.Secret>;
    for (const [name, { length, description }] of Object.entries(GENERATED_SECRETS) as [GeneratedSecret, { length: number; description: string }][]) {
      secrets[name] = new secretsmanager.Secret(this, `Secret-${name}`, {
        description: `${PROJECT_TAG} ${config.stage}: ${description}`,
        encryptionKey: key,
        removalPolicy,
        // Letters and digits only: valid as Valkey AUTH token, in URLs and in every config file.
        generateSecretString: { passwordLength: length, excludePunctuation: true, includeSpace: false, requireEachIncludedType: true },
      });
    }
    const noRotation =
      'Generated at deploy and shared between services that read it only at start; no service here can take a ' +
      'rotated value without a coordinated restart, which a later landing would have to add. Encrypted with the stage key.';
    nagAcknowledge(Object.values(secrets), 'AwsSolutions-SMG4', noRotation);

    // Aurora PostgreSQL Serverless v2: a writer and a reader, TLS forced, password managed by RDS.
    const clusterIdentifier = `bbb-${config.stage}`;
    const databaseLogs = logGroup('DatabaseLogGroup', `/aws/rds/cluster/${clusterIdentifier}/postgresql`);
    const engine = rds.DatabaseClusterEngine.auroraPostgres({ version: AURORA_VERSION });
    const instance = {
      publiclyAccessible: false,
      autoMinorVersionUpgrade: true,
      allowMajorVersionUpgrade: false,
      enablePerformanceInsights: true,
      performanceInsightEncryptionKey: key,
      performanceInsightRetention: rds.PerformanceInsightRetention.DEFAULT,
    };
    const database = new rds.DatabaseCluster(this, 'Database', {
      engine,
      clusterIdentifier,
      parameterGroup: new rds.ParameterGroup(this, 'DatabaseParameters', {
        engine,
        description: `${PROJECT_TAG} ${config.stage}: TLS required`,
        parameters: { 'rds.force_ssl': '1' },
      }),
      vpc,
      vpcSubnets: isolated,
      securityGroups: [securityGroups.database],
      port: PORTS.postgres,
      writer: rds.ClusterInstance.serverlessV2('writer', instance),
      readers: [rds.ClusterInstance.serverlessV2('reader', { ...instance, scaleWithWriter: true })],
      serverlessV2MinCapacity: config.aurora.minCapacity,
      serverlessV2MaxCapacity: config.aurora.maxCapacity,
      credentials: rds.Credentials.fromUsername('bbbadmin', { encryptionKey: key }),
      manageMasterUserPassword: true,
      // The RDS Data API (HTTPS, IAM and the admin secret): the db-users helper runs SQL from outside the VPC, without a
      // NAT gateway or an endpoint. Aurora PostgreSQL 17.4 and later in eu-central-1 have it (Aurora user guide, Data API
      // Region and version availability).
      enableDataApi: true,
      iamAuthentication: false,
      storageEncrypted: true,
      storageEncryptionKey: key,
      storageType: rds.DBClusterStorageType.AURORA,
      backup: { retention: Duration.days(config.backupRetentionDays), preferredWindow: '01:00-02:00' },
      preferredMaintenanceWindow: 'sun:03:00-sun:04:00',
      copyTagsToSnapshot: true,
      // The postgresql log (errors), no query log: SQL of Greenlight and Scalelite carries names and
      // e-mail addresses of users (logs without unnecessary personal data).
      cloudwatchLogsExports: ['postgresql'],
      deletionProtection: config.retainData,
      removalPolicy,
    });
    database.node.addDependency(databaseLogs);
    const iamAuth =
      'Greenlight and Scalelite take a fixed password from DATABASE_URL and cannot renew the 15-minute IAM auth tokens. ' +
      'The cluster is reachable only from the task security group, in isolated subnets; each application logs in as its own ' +
      'database user with a password from Secrets Manager (owner decision F3), and rds.force_ssl = 1 makes TLS mandatory.';
    nagAcknowledge(database, 'AwsSolutions-RDS6', iamAuth);
    if (!config.retainData) nagAcknowledge(database, 'AwsSolutions-RDS10', sandboxOnly('database'));
    checkovSkip(database, 'CKV_AWS_162', iamAuth);
    for (const dbInstance of database.node.findAll().filter((c) => c instanceof rds.CfnDBInstance)) {
      checkovSkip(dbInstance, 'CKV_AWS_118', 'Enhanced Monitoring adds OS metrics only; it needs an extra IAM role and a log group RDS creates itself, which deleting the stack would leave behind. The standard RDS metrics and Performance Insights stay on.');
    }

    // Valkey: TLS required, AUTH token from Secrets Manager (a dynamic reference, never a value), encrypted at rest.
    const crossAz = config.cacheAzMode === 'cross-az';
    const cacheSubnets = new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      description: `${PROJECT_TAG} ${config.stage}: Valkey in the isolated subnets`,
      subnetIds: vpc.selectSubnets(isolated).subnetIds,
    });
    const cache = new elasticache.CfnReplicationGroup(this, 'Cache', {
      replicationGroupDescription: `${PROJECT_TAG} ${config.stage}: Valkey for Scalelite and Greenlight`,
      engine: 'valkey',
      engineVersion: VALKEY_VERSION,
      cacheParameterGroupName: VALKEY_PARAMETER_GROUP,
      cacheNodeType: config.cacheNodeType,
      port: PORTS.valkey,
      cacheSubnetGroupName: cacheSubnets.ref,
      securityGroupIds: [securityGroups.cache.securityGroupId],
      networkType: 'ipv4',
      ipDiscovery: 'ipv4',
      // cross-az: a primary and a replica in two zones with automatic failover; single-az: one node.
      numCacheClusters: crossAz ? 2 : 1,
      preferredCacheClusterAZs: crossAz ? [...AVAILABILITY_ZONES] : [AVAILABILITY_ZONES[0]],
      automaticFailoverEnabled: crossAz,
      multiAzEnabled: crossAz,
      atRestEncryptionEnabled: true,
      kmsKeyId: key.keyArn,
      transitEncryptionEnabled: true,
      transitEncryptionMode: 'required',
      authToken: secrets.valkeyAuth.secretValue.unsafeUnwrap(),
      snapshotRetentionLimit: config.backupRetentionDays,
      snapshotWindow: '02:00-03:00',
      preferredMaintenanceWindow: 'sun:04:00-sun:05:00',
      autoMinorVersionUpgrade: true,
    });
    cache.applyRemovalPolicy(removalPolicy);
    if (!crossAz) {
      nagAcknowledge(cache, 'AwsSolutions-AEC4', `cacheAzMode is single-az for stage ${config.stage}: one node by the owner's configuration, for test runs; cross-az runs a replica in the second zone.`);
    }
    const redisUrls = {} as Record<ValkeyClient, secretsmanager.Secret>;
    for (const [client, database] of Object.entries(VALKEY_DATABASES) as [ValkeyClient, number][]) {
      redisUrls[client] = new secretsmanager.Secret(this, `RedisUrl-${client}`, {
        description: `${PROJECT_TAG} ${config.stage}: REDIS_URL of ${client} (Valkey with TLS and AUTH)`,
        encryptionKey: key,
        removalPolicy,
        // The token is letters and digits only (GENERATED_SECRETS), so it needs no escaping in the URL.
        secretStringValue: SecretValue.unsafePlainText(
          `rediss://:${secrets.valkeyAuth.secretValue.unsafeUnwrap()}@${cache.attrPrimaryEndPointAddress}:${PORTS.valkey}/${database}`,
        ),
      });
    }
    nagAcknowledge(Object.values(redisUrls), 'AwsSolutions-SMG4', `Derived from the Valkey AUTH token at deploy. ${noRotation}`);
    const livekitKeys = new secretsmanager.Secret(this, 'LivekitKeys', {
      description: `${PROJECT_TAG} ${config.stage}: LIVEKIT_KEYS of LiveKit on the BigBlueButton hosts`,
      encryptionKey: key,
      removalPolicy,
      secretStringValue: SecretValue.unsafePlainText(`bbb: ${secrets.livekitApiSecret.secretValue.unsafeUnwrap()}`),
    });
    nagAcknowledge(livekitKeys, 'AwsSolutions-SMG4', `Derived from the LiveKit API secret at deploy. ${noRotation}`);

    // EFS: recording spool and published recordings. Mounts only with TLS, through an access point.
    const fileSystem = new efs.FileSystem(this, 'FileSystem', {
      vpc,
      vpcSubnets: isolated,
      securityGroup: securityGroups.fileSystem,
      encrypted: true,
      kmsKey: key,
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
      throughputMode: efs.ThroughputMode.ELASTIC,
      lifecyclePolicy: efs.LifecyclePolicy.AFTER_30_DAYS,
      enableAutomaticBackups: config.retainData,
      allowAnonymousAccess: true,
      removalPolicy,
    });
    // Set in both states (the L2 writes it only when on), so the template says what it means.
    (fileSystem.node.defaultChild as efs.CfnFileSystem).backupPolicy = { status: config.retainData ? 'ENABLED' : 'DISABLED' };
    // Only IAM principals of this account whose role grants it may mount, never anonymous NFS clients:
    // the policy names the account and no wildcard principal. allowAnonymousAccess: true only stops CDK
    // from adding its own statement, which grants write and root access to principal "*".
    const nfsClient = ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite', 'elasticfilesystem:ClientRootAccess'];
    const account = new iam.AccountRootPrincipal();
    fileSystem.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'MountThroughTheMountTargets',
      principals: [account],
      actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
      conditions: { Bool: { 'elasticfilesystem:AccessedViaMountTarget': 'true' } },
    }));
    fileSystem.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'MountOnlyThroughAnAccessPoint',
      effect: iam.Effect.DENY,
      principals: [account],
      actions: nfsClient,
      conditions: { Null: { 'elasticfilesystem:AccessPointArn': 'true' } },
    }));
    fileSystem.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'MountOnlyWithTls',
      effect: iam.Effect.DENY,
      principals: [account],
      actions: nfsClient,
      conditions: { Bool: { 'aws:SecureTransport': 'false' } },
    }));
    const accessPoint = (id: string, path: string) =>
      fileSystem.addAccessPoint(id, {
        path,
        createAcl: { ownerUid: RECORDING_OWNER, ownerGid: RECORDING_OWNER, permissions: '750' },
        posixUser: { uid: RECORDING_OWNER, gid: RECORDING_OWNER },
      });

    this.key = key;
    this.database = database;
    this.databaseIdentifier = clusterIdentifier;
    this.cache = cache;
    this.fileSystem = fileSystem;
    // published sits inside recordings: Scalelite's importer and API move recordings within one mount (a rename,
    // not a copy), while Scalelite nginx mounts only the published part, read-only, where its player expects it.
    this.accessPoints = {
      spool: accessPoint('SpoolAccessPoint', '/spool'),
      recordings: accessPoint('RecordingsAccessPoint', '/recordings'),
      published: accessPoint('PublishedAccessPoint', '/recordings/published'),
      // Greenlight's uploaded files (ActiveStorage "local" service): Greenlight 3.9.1 picks S3 only with a static
      // access key (S3_ACCESS_KEY_ID), which a task role cannot give it.
      greenlight: accessPoint('GreenlightAccessPoint', '/greenlight'),
      // The same POSIX identity as Scalelite's own access point (RECORDING_OWNER), so that the function owns
      // what Scalelite wrote there; mounted by nothing but the recording files function (Scaler stack).
      unpublished: recordingServices(config.bbb) ? accessPoint('UnpublishedAccessPoint', '/recordings/unpublished') : undefined,
      // The archived recordings the slot hosts hand off; mounted by the base tasks alone (BbbSlotGeneration).
      handoff: recordingOffHost(config) ? accessPoint('HandoffAccessPoint', '/handoff') : undefined,
    };
    this.secrets = secrets;
    this.databaseSecret = secretsmanager.Secret.fromSecretAttributes(this, 'DatabaseSecret', {
      secretCompleteArn: (database.node.defaultChild as rds.CfnDBCluster).attrMasterUserSecretSecretArn,
      encryptionKey: key,
    });
    this.redisUrls = redisUrls;
    this.livekitKeys = livekitKeys;
    const appDatabases = {} as Record<AppDatabase, AppDatabaseUser>;
    for (const [app, names] of Object.entries(APP_DATABASES) as [AppDatabase, (typeof APP_DATABASES)[AppDatabase]][]) {
      const secret = new secretsmanager.Secret(this, `DatabaseUser-${app}`, {
        description: `${PROJECT_TAG} ${config.stage}: Aurora PostgreSQL user ${names.user} (username, password), applied by the db-users helper`,
        encryptionKey: key,
        removalPolicy,
        // Letters and digits only, like the other generated secrets; the helper sends the database only its SCRAM verifier.
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username: names.user }),
          generateStringKey: 'password',
          passwordLength: 64,
          excludePunctuation: true,
          includeSpace: false,
          requireEachIncludedType: true,
        },
      });
      appDatabases[app] = { secret, ...names };
    }
    nagAcknowledge(Object.values(appDatabases).map((a) => a.secret), 'AwsSolutions-SMG4',
      'Rotated on purpose, never on a timer: a new aurora.passwordRotation in the config makes the db-users helper store and apply a new password, and the services restart with it (cdk/README.md). Encrypted with the stage key.');
    this.appDatabases = appDatabases;
    if (platformOf(config) === 'eks') this.eksClusterRole = eksClusterRole(this, key, config);
  }
}

/**
 * The managed policies of the EKS cluster role with Auto Mode: the cluster itself and the three parts of Auto Mode that
 * create and remove instances (compute), their volumes (block storage), network interfaces and the targets of
 * TargetGroupBinding (networking, load balancing) (EKS User Guide, "Cluster IAM role", Auto Mode).
 */
export const EKS_CLUSTER_POLICIES = ['AmazonEKSClusterPolicy', 'AmazonEKSComputePolicy', 'AmazonEKSBlockStoragePolicy', 'AmazonEKSLoadBalancingPolicy', 'AmazonEKSNetworkingPolicy'];

/**
 * Platform eks (landing E02): the role the EKS cluster runs with, and the two statements of the stage key's policy it
 * needs, word for word those of the EKS User Guide, "Enable EBS Volume Encryption with Customer Managed KMS Keys for EKS
 * Auto Mode": use of the key (the root volumes Auto Mode launches with the key of a NodeClass, landing E04, and the
 * envelope encryption of the Kubernetes API data, encryptionConfig of the Cluster stack), and grants only for AWS
 * resources. KMS refuses a key policy that names a role which does not exist, and the Data stack deploys before the
 * Cluster stack, so the role is made here and the policy names it by its ARN.
 */
function eksClusterRole(scope: DataStack, key: kms.Key, config: Config): iam.Role {
  const role = new iam.Role(scope, 'EksClusterRole', {
    assumedBy: new iam.ServicePrincipal('eks.amazonaws.com').withSessionTags(),
    description: `${PROJECT_TAG} ${config.stage}: EKS cluster with Auto Mode`,
    managedPolicies: EKS_CLUSTER_POLICIES.map((p) => iam.ManagedPolicy.fromAwsManagedPolicyName(p)),
  });
  for (const p of EKS_CLUSTER_POLICIES) nagAcknowledge(role, `AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/${p}]`, `The EKS cluster role with Auto Mode takes AWS's managed policies ${EKS_CLUSTER_POLICIES.join(', ')} (EKS User Guide, Auto Mode cluster IAM role); EKS Auto Mode is built and changed against them.`);
  key.addToResourcePolicy(new iam.PolicyStatement({
    principals: [role],
    actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
    resources: ['*'],
  }));
  key.addToResourcePolicy(new iam.PolicyStatement({
    principals: [role],
    actions: ['kms:CreateGrant', 'kms:ListGrants', 'kms:RevokeGrant'],
    resources: ['*'],
    conditions: { Bool: { 'kms:GrantIsForAWSResource': 'true' } },
  }));
  return role;
}
