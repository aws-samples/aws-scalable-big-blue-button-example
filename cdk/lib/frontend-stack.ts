import * as fs from 'node:fs';
import * as path from 'node:path';
import { CfnResource, CustomResourceProviderBase, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';
import { checkovSkip, nagAcknowledge } from './checks';
import { ClusterStack, FARGATE_STRATEGY, LOG_MODE } from './cluster-stack';
import { Config, PROJECT_TAG, recordingServices } from './config';
import { APP_DATABASES, AppDatabase, DataStack, logKeyStatement } from './data-stack';
import { automationBuild, DbUsers, GreenlightSetup, LogHome, smtpSender, SmtpPassword } from './deploy-helpers';
import { NetworkStack, PORTS } from './network-stack';
import { RegistryStack } from './registry-stack';
import { ImageKey, REPO_ROOT } from './upstream-image';
import { EksClusterStack } from './eks-cluster-stack';
import { eksFrontend, EksSecrets } from './frontend-eks';

/** The public names, below the hosted zone `domain` (host rules for conference. and scalelite.). */
export const HOST_NAMES = { greenlight: 'conference', scalelite: 'scalelite' } as const;
export const fqdn = (config: Config, host: keyof typeof HOST_NAMES): string => `${HOST_NAMES[host]}.${config.domain}`;

/** The BigBlueButton slot hosts' names: gN-k.bbb.<domain>, all below one wildcard. */
export const BBB_HOSTS_LABEL = 'bbb';
export const bbbHostsDomain = (config: Config): string => `${BBB_HOSTS_LABEL}.${config.domain}`;

/**
 * What the Media stack needs to put a slot behind both ALBs: the public HTTPS listener and the internal one,
 * both with the wildcard certificate, and the domain below which each slot has its name. TLS of the
 * hosts ends here; the fallback to a certificate on the host would replace only this entry and the
 * slots' target groups.
 */
export interface BbbHostEntry {
  readonly listener: elbv2.IApplicationListener;
  /** Inside the VPC the slot names resolve to this listener's ALB (private zone bbb.<domain>). */
  readonly internalListener: elbv2.IApplicationListener;
  readonly domain: string;
}

/** TLS 1.3 and 1.2 only. */
export const TLS_POLICY = elbv2.SslPolicy.RECOMMENDED_TLS;

/**
 * The FreeSWITCH dial-in endpoint of Scalelite, which this deployment does not use: no ALB forwards it. The leading
 * wildcard also catches `//fsapi` and other prefixes: nginx passes the request URI on unchanged, and Rails squeezes
 * repeated slashes before it routes.
 */
export const FSAPI_PATHS = ['*/fsapi*'];

/**
 * Scalelite paths the public ALB never forwards: the management API (getServers, addServer, ...; checksum-protected,
 * but nothing outside the VPC needs it) and the dial-in endpoint. `*\/scalelite/*` matches `/scalelite/...` as well as
 * `//scalelite/...`. One rule holds at most five match values and five wildcards (ALB quotas): with the host
 * this is three values and four wildcards.
 */
export const BLOCKED_SCALELITE_PATHS = ['*/scalelite/*', ...FSAPI_PATHS];

/**
 * Scalelite paths the internal ALB never forwards. The management API stays reachable here, for the scaler's probe;
 * only the tasks and the probe group reach this ALB at all.
 */
export const INTERNAL_BLOCKED_SCALELITE_PATHS = FSAPI_PATHS;

/**
 * The only Greenlight paths the internal ALB forwards (landing RC2A, findings D2 and D3), each one that a caller inside
 * the VPC reaches under Greenlight's public name: the meeting-end callback of bbb-web (GET /meeting_ended, with its
 * token), the recording-ready callback of the Scalelite importer (POST /recording_ready, a signed JWT), and the
 * room's presentation bbb-web loads at create (rails_blob_url, a signed ActiveStorage link and its redirect;
 * routes.rb and meeting_starter.rb of 3.9.1). Every other Greenlight path answers 404 there.
 */
export const INTERNAL_GREENLIGHT_PATHS = ['/meeting_ended', '/recording_ready', '/rails/active_storage/*'];

/**
 * Why the internal ALB never writes access logs, whatever albAccessLogs says. Scalelite signs only the
 * call name and the query of its management API (api_helper.rb, v1.8.7), not the body of the POST calls addServer
 * and updateServer: their signed URL is the same for every call with one secret. An access log line holds that URL,
 * and whoever reads it and reaches this ALB could send it again with any body.
 */
export const INTERNAL_ALB_NO_ACCESS_LOGS =
  'The internal ALB carries the Scalelite management API, whose POST calls sign only the call name and query, not the body: the signed URL is constant per secret, and an access log would keep it for replay. Only the public ALB logs (albAccessLogs).';

/** Requests per client IPv4 in 5 minutes before the WAF rate rule blocks (config `waf`). */
export const WAF_RATE_LIMIT = 2000;

/**
 * Scalelite's nginx without access log. It wrote every request line with its query: the scaler's
 * getServers URL, whose answer holds every BigBlueButton host's secret, and every join URL. The pinned image
 * (scalelite:v1.8.7-nginx, http.d/scalelite-proxy.template) includes `dir`/*.nginx inside its one server block; an
 * `access_log off;` there ends both access logs it sets at the http level (stderr, and access.log, a link to stdout);
 * the error log stays. That directory holds the image's own playback locations, and Fargate has no host files: a
 * one-off container of the same image copies them into a task-local volume and adds `file`, and nginx mounts that
 * volume read-only in the directory's place. Exec form, no shell: find hands the files to awk, which copies them and
 * writes the one line. A new Scalelite image is checked again (cdk/README.md, Internal load balancer).
 */
export const NGINX_INCLUDES = { container: 'nginx-includes', volume: 'nginx-includes', dir: '/etc/bigbluebutton/nginx', out: '/includes', file: 'zz-no-access-log.nginx' } as const;
export const NGINX_INCLUDES_COMMAND = [
  'find', NGINX_INCLUDES.dir, '-maxdepth', '1', '-name', '*.nginx', '-exec', 'awk',
  `BEGIN { print "access_log off;\\nerror_log stderr crit;" > "${NGINX_INCLUDES.out}/${NGINX_INCLUDES.file}" } { f = FILENAME; sub(".*/", "", f); print > ("${NGINX_INCLUDES.out}/" f) }`,
  '{}', '+',
];

/** Where the Scalelite containers mount the EFS access points of the Data stack. */
export const MOUNTS = { spool: '/mnt/spool', recordings: '/mnt/recordings', published: '/var/bigbluebutton/published', greenlight: '/usr/src/app/storage' };

/**
 * Scalelite's work directory below the access point /recordings (landing RC2A, finding D1). The importer extracts each
 * recording with Dir.mktmpdir(nil, RECORDING_WORK_DIR) (lib/recording_importer.rb, v1.8.7), which does not create the
 * parent, and an access point creates only its own root. A one-off container of the importer's image creates it
 * before the importer starts, at every task start, so an existing stage gets it with its next importer task. The
 * access point makes every file uid/gid 1000, as for its other directories; mode 750 as the access points have.
 * published and unpublished need nothing: Scalelite creates their format directories with mkdir_p.
 */
export const RECORDING_WORK_DIR = { container: 'recording-work-dir', dir: `${MOUNTS.recordings}/work` } as const;
export const RECORDING_WORK_DIR_COMMAND = ['mkdir', '-p', '-m', '750', RECORDING_WORK_DIR.dir];

/** Greenlight 3.9.1 site settings by config value; they live in its database, not in its environment. */
export const GREENLIGHT_SITE_SETTINGS = {
  RegistrationMethod: { invite: 'invite', approval: 'approval', open: 'open' },
  DefaultRecordingVisibility: { unpublished: 'Unpublished', published: 'Published', protected: 'Protected' },
} as const;

/** The name of the one-off task that sets Greenlight up (database, site settings, administrator). */
export const GREENLIGHT_SETUP = 'greenlight-setup';

/**
 * Greenlight's BrandingImage when greenlight.brandingImage is absent (landing RC2A, finding D7): this project's own
 * demo logo as a data: URI. Greenlight 3.9.1's data migration 20220713143528 stores the logo's asset path, or a link
 * to a page on github.com when the asset path cannot be resolved, which no browser shows as an image. The setup
 * writes the value at each run; a logo uploaded in Greenlight's Admin Panel is shown instead while it is attached
 * (SettingGetter, 3.9.1).
 */
export const DEMO_LOGO_FILE = path.join(REPO_ROOT, 'assets', 'greenlight', 'demo-logo.svg');
export const DEMO_LOGO = `data:image/svg+xml;base64,${fs.readFileSync(DEMO_LOGO_FILE).toString('base64')}`;

/** RunTask takes at most 8192 characters of overrides (ECS API reference, TaskOverride). */
export const ECS_OVERRIDE_LIMIT = 8192;

export interface FrontendStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  /** The ECS cluster layer, or with platform eks the EKS cluster layer (landing E05). */
  readonly cluster: ClusterStack | EksClusterStack;
}

export interface Volume { readonly accessPoint: efs.IAccessPoint; readonly path: string; readonly readOnly: boolean }

/** One task definition with its own roles and log group. */
export interface TaskSpec {
  readonly name: string;
  readonly image: ImageKey;
  readonly cpu: number;
  readonly memoryLimitMiB: number;
  readonly environment: Record<string, string>;
  readonly secrets: Record<string, ecs.Secret>;
  /** Exec form (no shell); only for a task that is not the image's own server (the Greenlight setup). */
  readonly entryPoint?: string[];
  readonly command?: string[];
  /** Exec form (CMD, no shell): what the container checks about itself. */
  readonly healthCheck?: string[];
  readonly startPeriod?: Duration;
  readonly port?: { readonly name: string; readonly containerPort: number };
  readonly volumes?: readonly Volume[];
}

export interface ServiceSpec extends TaskSpec {
  readonly healthCheck: string[];
  readonly startPeriod: Duration;
  /** One task at a time, also while a deployment runs (Scalelite poller and importer). */
  readonly singleton?: boolean;
  /** Only for a service that serves or calls a Service Connect name; the proxy sidecar costs CPU and memory. */
  readonly serviceConnect?: ecs.ServiceConnectProps;
}

/**
 * The front end: one internet-facing ALB with TLS 1.2+ and the certificate for the
 * Greenlight and Scalelite names, their Route 53 records, the SES identity, optionally WAF and access logs, and the
 * Fargate services Scalelite api, nginx, poller and recording importer and Greenlight.
 * The internal ALB: the same certificates, reachable only from the tasks, the scaler's probe and the BigBlueButton hosts,
 * and three narrow private zones (scalelite.<domain>, bbb.<domain>, conference.<domain>) that point those names at it
 * inside the VPC. So Greenlight calls Scalelite over HTTPS under its public name and gets https recording links, the
 * Scalelite poller and the probe reach each BigBlueButton host's API, and the hosts and the Scalelite importer reach
 * Greenlight's callbacks (INTERNAL_GREENLIGHT_PATHS), without leaving the VPC, whatever allowedIngressCidrs says.
 * The deploy helpers: the Greenlight setup task runs before the Greenlight service is created, so no
 * user is served before registration is "invite" and the administrator exists; SMTP credentials for SES.
 * The db-users helper: Greenlight and Scalelite log in as their own database users with their own
 * secrets; no service and no task reads the admin secret, which RDS rotates.
 */
export class FrontendStack extends Stack {
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  readonly internalLoadBalancer: elbv2.ApplicationLoadBalancer;
  readonly services: Record<string, ecs.FargateService>;
  /** The services' target groups by their construct name (scalelite-nginx, greenlight, scalelite-nginx-internal): the alarms and dashboard of the Scaler stack. */
  readonly targetGroups: Record<string, elbv2.ApplicationTargetGroup> = {};
  /** The Greenlight site settings this stage asks for; the Greenlight setup task writes them (rails runner). */
  readonly greenlightSiteSettings: { readonly RegistrationMethod: string; readonly DefaultRecordingVisibility: string; readonly BrandingImage: string };
  /** The ECS setup task's helper; with platform eks the Job greenlight-setup instead (frontend-eks.ts). */
  readonly greenlightSetup?: GreenlightSetup;
  readonly smtp: SmtpPassword;
  readonly dbUsers: DbUsers;
  readonly bbbHosts: BbbHostEntry;

  constructor(scope: Construct, id: string, props: FrontendStackProps) {
    super(scope, id, props);
    const { config, network, data, registry, cluster } = props;
    const removalPolicy = config.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    // Imported unchanged: every rule stays in the Network stack (and its tests); nothing here adds one.
    const group = (id: string, sg: ec2.ISecurityGroup) =>
      ec2.SecurityGroup.fromSecurityGroupId(this, id, sg.securityGroupId, { mutable: false, allowAllOutbound: false });
    const albGroup = group('AlbSecurityGroup', network.securityGroups.alb);
    const internalAlbGroup = group('InternalAlbSecurityGroup', network.securityGroups.internalAlb);
    const taskGroup = group('TaskSecurityGroup', network.securityGroups.tasks);
    // The secrets again, imported by ARN with the stage key imported by ARN: with the Data stack's objects a grant would
    // write the role into the key policy and make Data depend on Frontend. Secret.grantRead then grants nothing on the
    // key (its KMS part goes to a kms.ViaServicePrincipal, which holds no policy, and an imported key has no key policy
    // CDK could extend): every ECS secret goes through cluster.ecsSecret, which gives the execution role kms:Decrypt
    // itself; the helpers' Lambda roles get it from their own statements (deploy-helpers.ts).
    const key = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);
    const secret = (id: string, s: secretsmanager.ISecret) =>
      secretsmanager.Secret.fromSecretAttributes(this, `Secret-${id}`, { secretCompleteArn: s.secretArn, encryptionKey: key });
    // Platform eks (landing E05): the same task specifications become Kubernetes objects; a secret is its ARN and field.
    const ecsCluster = cluster instanceof ClusterStack ? cluster : undefined;
    const eksSecrets = new EksSecrets();
    const ecsSecret = (s: secretsmanager.ISecret, field?: string): ecs.Secret => (ecsCluster ? ecsCluster.ecsSecret(s, field) : eksSecrets.secret(s, field));
    const greenlightName = fqdn(config, 'greenlight');
    const scaleliteName = fqdn(config, 'scalelite');

    // Names, certificate, mail identity: all in the public zone of the config, without a lookup.
    const zone = route53.PublicHostedZone.fromPublicHostedZoneAttributes(this, 'Zone', { hostedZoneId: config.hostedZoneId, zoneName: config.domain });
    const certificate = new acm.Certificate(this, 'Certificate', {
      domainName: greenlightName,
      subjectAlternativeNames: [scaleliteName],
      validation: acm.CertificateValidation.fromDns(zone),
    });
    // SES's default key length, written out (the Terraform form needs it for the DKIM tokens).
    new ses.EmailIdentity(this, 'MailIdentity', {
      identity: ses.Identity.publicHostedZone(zone),
      dkimIdentity: ses.DkimIdentity.easyDkim(ses.EasyDkimSigningKeyLength.RSA_2048_BIT),
    });

    // Both ALBs: TLS on 443, invalid header fields dropped, deletion protection when the stage keeps its data.
    const albSettings = {
      vpc: network.vpc,
      ipAddressType: elbv2.IpAddressType.IPV4,
      dropInvalidHeaderFields: true,
      http2Enabled: true,
      idleTimeout: Duration.seconds(60),
      deletionProtection: config.retainData,
    };
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      ...albSettings,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      internetFacing: true,
      securityGroup: albGroup,
    });
    // Internal scheme in the isolated subnets: only private addresses, and only the tasks and the probe group reach it.
    const internalAlb = new elbv2.ApplicationLoadBalancer(this, 'InternalAlb', {
      ...albSettings,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      internetFacing: false,
      securityGroup: internalAlbGroup,
    });
    // ALB access logs accept only SSE-S3; the bucket is private, TLS-only, and keeps logRetentionDays days. Only the
    // public ALB writes them; the internal one never does (INTERNAL_ALB_NO_ACCESS_LOGS).
    const logBucket = config.albAccessLogs
      ? new s3.Bucket(this, 'AccessLogBucket', {
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        encryption: s3.BucketEncryption.S3_MANAGED,
        enforceSSL: true,
        objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
        lifecycleRules: [{ expiration: Duration.days(config.logRetentionDays) }],
        removalPolicy,
        autoDeleteObjects: !config.retainData,
      })
      : undefined;
    if (logBucket) {
      nagAcknowledge(logBucket, 'AwsSolutions-S1', 'This bucket holds the ALB access logs itself; logging its own access would only log the log delivery.');
      checkovSkip(logBucket, 'CKV_AWS_18', 'This bucket holds the ALB access logs itself; logging its own access would only log the log delivery.');
      checkovSkip(logBucket, 'CKV_AWS_21', `Logs are written once and expire after ${config.logRetentionDays} days; versions would keep them longer.`);
      if (!config.retainData) this.autoDeleteLogGroup(logBucket, cluster, key);
    }
    if (logBucket) {
      alb.logAccessLogs(logBucket, 'alb');
    } else {
      const reason = `albAccessLogs is false for stage ${config.stage}: access logs hold the IP address and request path of every participant, and BIG plan 5 keeps no unnecessary personal data; the switch turns them on.`;
      nagAcknowledge(alb, 'AwsSolutions-ELB2', reason);
      checkovSkip(alb, 'CKV_AWS_91', reason);
    }
    nagAcknowledge(internalAlb, 'AwsSolutions-ELB2', INTERNAL_ALB_NO_ACCESS_LOGS);
    checkovSkip(internalAlb, 'CKV_AWS_91', INTERNAL_ALB_NO_ACCESS_LOGS);
    if (config.waf) this.webAcl(alb, config);

    const https = alb.addListener('Https', {
      protocol: elbv2.ApplicationProtocol.HTTPS,
      port: PORTS.https,
      open: false,
      certificates: [elbv2.ListenerCertificate.fromCertificateManager(certificate)],
      sslPolicy: TLS_POLICY,
      defaultAction: elbv2.ListenerAction.fixedResponse(404, { contentType: 'text/plain', messageBody: 'Not found' }),
    });
    // Browsers that saw a response once never ask over plain HTTP again (also for Scalelite's recording links).
    https.setAttribute('routing.http.response.strict_transport_security.header_value', 'max-age=31536000; includeSubDomains');
    alb.addListener('Http', {
      protocol: elbv2.ApplicationProtocol.HTTP,
      port: PORTS.http,
      open: false,
      defaultAction: elbv2.ListenerAction.redirect({ protocol: 'HTTPS', port: String(PORTS.https), permanent: true }),
    });
    for (const [host, name] of [['Greenlight', greenlightName], ['Scalelite', scaleliteName]]) {
      new route53.ARecord(this, `Record${host}`, {
        zone,
        recordName: `${name}.`,
        target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(alb)),
      });
    }
    // Only 443 on the internal ALB: no client of it is a browser that might start with plain HTTP.
    const internalHttps = internalAlb.addListener('Https', {
      protocol: elbv2.ApplicationProtocol.HTTPS,
      port: PORTS.https,
      open: false,
      certificates: [elbv2.ListenerCertificate.fromCertificateManager(certificate)],
      sslPolicy: TLS_POLICY,
      defaultAction: elbv2.ListenerAction.fixedResponse(404, { contentType: 'text/plain', messageBody: 'Not found' }),
    });
    const scalelitePrivateRecord = this.privateAlias('Scalelite', network.vpc, scaleliteName, scaleliteName, internalAlb);
    // The callbacks to Greenlight stay inside the VPC too (landing RC2A, finding D2); the browsers keep the public ALB.
    this.privateAlias('Greenlight', network.vpc, greenlightName, greenlightName, internalAlb);
    this.bbbHosts = this.bbbHostEntry(config, zone, network.vpc, { public: [alb, https], internal: [internalAlb, internalHttps] });

    // Each application's own database user, made by the db-users helper before any service starts.
    const appUsers = Object.fromEntries((Object.keys(APP_DATABASES) as AppDatabase[]).map((app) =>
      [app, { ...data.appDatabases[app], secret: secret(`databaseUser-${app}`, data.appDatabases[app].secret) }])) as Record<AppDatabase, (typeof data.appDatabases)[AppDatabase]>;
    const dbUsers = new DbUsers(this, 'DbUsers', {
      config,
      cluster,
      databaseClusterArn: data.database.clusterArn,
      adminSecret: secret('database', data.databaseSecret),
      key,
      users: appUsers,
    });
    // The database through PGUSER/PGPASSWORD (libpq), never a URL with a password; TLS required (rds.force_ssl).
    // DATABASE_CREDENTIALS_VERSION is not read by the applications: a rotated password changes the task definition, so
    // the tasks restart with it.
    const database = (app: AppDatabase) => ({
      url: `postgres://${data.database.clusterEndpoint.hostname}:${PORTS.postgres}/${appUsers[app].database}?sslmode=require`,
      version: dbUsers.version(appUsers[app].user),
      secrets: {
        PGUSER: ecsSecret(appUsers[app].secret, 'username'),
        PGPASSWORD: ecsSecret(appUsers[app].secret, 'password'),
      },
    });
    const scaleliteDb = database('scalelite');
    const greenlightDb = database('greenlight');
    const scaleliteApiSecret = secret('scaleliteApiSecret', data.secrets.scaleliteApiSecret);
    const scaleliteSecrets = {
      ...scaleliteDb.secrets,
      SECRET_KEY_BASE: ecsSecret(secret('scaleliteSecretKeyBase', data.secrets.scaleliteSecretKeyBase)),
      REDIS_URL: ecsSecret(secret('redisUrl-scalelite', data.redisUrls.scalelite)),
    };
    const scaleliteEnvironment = {
      DATABASE_URL: scaleliteDb.url,
      DATABASE_CREDENTIALS_VERSION: scaleliteDb.version,
      RAILS_LOG_LEVEL: 'info',
      // On while any deployed generation records, so a change that turns it off keeps the old hosts'.
      // And until bbb.recordingsDeleted, so that stored recordings stay listed, playable and deletable.
      RECORDING_DISABLED: String(!recordingServices(config.bbb)),
      // On whatever Greenlight's default visibility is: a recording marked protected is never served without a token.
      PROTECTED_RECORDINGS_ENABLED: 'true',
      RECORDING_WORK_DIR: RECORDING_WORK_DIR.dir,
      RECORDING_PUBLISH_DIR: `${MOUNTS.recordings}/published`,
      RECORDING_UNPUBLISH_DIR: `${MOUNTS.recordings}/unpublished`,
    };
    const recordings: Volume = { accessPoint: data.accessPoints.recordings, path: MOUNTS.recordings, readOnly: false };
    const namespace = ecsCluster?.namespace.namespaceArn;
    const probe = (url: string) => ['CMD', 'wget', '-q', '-O', '/dev/null', url];
    this.greenlightSiteSettings = {
      RegistrationMethod: GREENLIGHT_SITE_SETTINGS.RegistrationMethod[config.greenlight.registration],
      DefaultRecordingVisibility: GREENLIGHT_SITE_SETTINGS.DefaultRecordingVisibility[config.greenlight.recordingDefault],
      BrandingImage: config.greenlight.brandingImage ?? DEMO_LOGO,
    };
    const smtp = new SmtpPassword(this, 'Smtp', { config, cluster, key, removalPolicy });
    const scaleliteEndpoint = `https://${scaleliteName}/bigbluebutton/api/`;
    // Greenlight 3.9.1 needs no secret beyond these to boot; the setup task gets the same, plus the administrator.
    const greenlightBase = {
      environment: { DATABASE_URL: greenlightDb.url, LOG_LEVEL: 'info' },
      secrets: {
        ...greenlightDb.secrets,
        SECRET_KEY_BASE: ecsSecret(secret('greenlightSecretKeyBase', data.secrets.greenlightSecretKeyBase)),
        REDIS_URL: ecsSecret(secret('redisUrl-greenlight', data.redisUrls.greenlight)),
      },
    };

    const specs: ServiceSpec[] = [
      {
        // bin/start creates or migrates the database, then starts puma. Without URL_HOST: Rails would then refuse every
        // request whose Host is not the public name, the health checks included; the ALB's host rules are that gate.
        name: 'scalelite-api',
        image: 'scalelite-api',
        cpu: 1024,
        memoryLimitMiB: 2048,
        environment: {
          ...scaleliteEnvironment,
          // Not info: Rails would log every request's path and query and its parameters, with only passwords filtered
          // (filter_parameter_logging.rb, v1.8.7): the signed addServer and updateServer URLs, the BigBlueButton secret
          // in the addServer body, and the participants' names in join calls. warn keeps errors.
          RAILS_LOG_LEVEL: 'warn',
        },
        secrets: { ...scaleliteSecrets, LOADBALANCER_SECRET: ecsSecret(scaleliteApiSecret) },
        // /health_check answers 200 also on failure; only its body says "success" (health_check_controller.rb, v1.8.7).
        healthCheck: ['CMD', 'ruby', '-rnet/http', '-e', `exit Net::HTTP.get(URI('http://127.0.0.1:${PORTS.app}/health_check')) == 'success'`],
        startPeriod: Duration.seconds(180),
        port: { name: 'api', containerPort: PORTS.app },
        volumes: [recordings],
        serviceConnect: { namespace, services: [{ portMappingName: 'api', discoveryName: 'scalelite-api', dnsName: 'scalelite-api', port: PORTS.app }] },
      },
      {
        // The proxy configuration: everything to the API under the name scalelite-api (Service Connect), recording files
        // from EFS when the API answers with X-Accel-Redirect. NGINX_RECORDINGS_ONLY cannot serve them: that template
        // holds only the player and redirects, not the /static-resource location the API points to.
        name: 'scalelite-nginx',
        image: 'scalelite-nginx',
        cpu: 512,
        memoryLimitMiB: 1024,
        environment: { NGINX_BEHIND_PROXY: 'true' },
        secrets: {},
        healthCheck: probe(`http://127.0.0.1:${PORTS.scaleliteNginx}/playback/presentation/2.3/`),
        startPeriod: Duration.seconds(60),
        port: { name: 'web', containerPort: PORTS.scaleliteNginx },
        volumes: [{ accessPoint: data.accessPoints.published, path: MOUNTS.published, readOnly: true }],
        // A Service Connect client only: it calls the API under the name scalelite-api. Greenlight reaches nginx through
        // the internal ALB (private zone scalelite.<domain>), so nginx serves no Service Connect name.
        serviceConnect: { namespace },
      },
      {
        name: 'scalelite-poller',
        image: 'scalelite-poller',
        cpu: 256,
        memoryLimitMiB: 512,
        environment: { DATABASE_URL: scaleliteDb.url, DATABASE_CREDENTIALS_VERSION: scaleliteDb.version, RAILS_LOG_LEVEL: 'info' },
        secrets: scaleliteSecrets,
        // shortcut: liveness only (the rake loop runs); upgrade when Scalelite gives the poller a status to read.
        healthCheck: ['CMD', 'pgrep', '-f', 'rake poll'],
        startPeriod: Duration.seconds(60),
        singleton: true,
      },
      {
        name: 'scalelite-recording-importer',
        image: 'scalelite-recording-importer',
        cpu: 256,
        memoryLimitMiB: 512,
        environment: { ...scaleliteEnvironment, RECORDING_SPOOL_DIR: MOUNTS.spool },
        // The importer signs the recording_ready callback to Greenlight with LOADBALANCER_SECRET (a JWT,
        // RecordingReadyNotifierService, v1.8.7); without it the secret list is empty and no callback is sent
        // (landing RC3, finding D10). Greenlight checks it with BIGBLUEBUTTON_SECRET, the same secret, and only then
        // applies its default recording visibility. The poller signs nothing and gets no copy.
        secrets: { ...scaleliteSecrets, LOADBALANCER_SECRET: ecsSecret(scaleliteApiSecret) },
        // The spool on EFS is mounted and writable; the import loop itself ends the container when it dies.
        healthCheck: ['CMD', 'test', '-w', MOUNTS.spool],
        startPeriod: Duration.seconds(60),
        volumes: [{ accessPoint: data.accessPoints.spool, path: MOUNTS.spool, readOnly: false }, recordings],
        singleton: true,
      },
      {
        // bin/start precompiles the assets and runs db:create, db:migrate and db:migrate:with_data (about 2 minutes).
        name: 'greenlight',
        image: 'greenlight',
        cpu: 1024,
        memoryLimitMiB: 2048,
        environment: {
          ...greenlightBase.environment,
          DATABASE_CREDENTIALS_VERSION: greenlightDb.version,
          URL_HOST: greenlightName,
          // Inside the VPC this name resolves to the internal ALB (private zone): HTTPS under the public name, so the
          // recording links Scalelite builds from the request (protocol and host) start with https://.
          BIGBLUEBUTTON_ENDPOINT: scaleliteEndpoint,
          // The health check covers Valkey and Scalelite. The SMTP check fails whenever SMTP_AUTH is set, and the
          // database check (connection.active?) is false on a pooled connection no request has used yet: both would
          // keep a healthy task from ever turning healthy (found in Phase 1, Greenlight 3.9.1).
          SMTP_HEALTH_CHECK_DISABLED: 'true',
          DATABASE_HEALTH_CHECK_DISABLED: 'true',
          SMTP_SERVER: `email-smtp.${this.region}.amazonaws.com`,
          SMTP_PORT: String(PORTS.smtp),
          SMTP_DOMAIN: config.domain,
          SMTP_AUTH: 'login',
          SMTP_STARTTLS_AUTO: 'true',
          SMTP_SSL_VERIFY: 'true',
          SMTP_SENDER_EMAIL: smtpSender(config),
          SMTP_SENDER_NAME: 'BigBlueButton',
          // Not read by Greenlight: a new SMTP key changes the task definition, so the tasks restart with the new password.
          SMTP_CREDENTIALS_VERSION: smtp.version,
        },
        secrets: {
          ...greenlightBase.secrets,
          BIGBLUEBUTTON_SECRET: ecsSecret(scaleliteApiSecret),
          SMTP_USERNAME: ecsSecret(smtp.secret, smtp.usernameField),
          SMTP_PASSWORD: ecsSecret(smtp.secret, smtp.passwordField),
        },
        healthCheck: probe(`http://127.0.0.1:${PORTS.app}/health_check`),
        startPeriod: Duration.seconds(300),
        port: { name: 'web', containerPort: PORTS.app },
        volumes: [{ accessPoint: data.accessPoints.greenlight, path: MOUNTS.greenlight, readOnly: false }],
      },
    ];

    const services: Record<string, ecs.FargateService> = {};
    if (ecsCluster) {
      for (const spec of specs) services[spec.name] = this.service(spec, { config, data, registry, cluster: ecsCluster, taskGroup });
      this.nginxWithoutAccessLog(services['scalelite-nginx'].taskDefinition, registry);
      this.recordingWorkDir(services['scalelite-recording-importer'].taskDefinition, registry);
      this.greenlightQuietApiLog(services.greenlight.taskDefinition, registry);
      // No service that uses the database starts before its user, password and database exist.
      for (const name of ['scalelite-api', 'scalelite-poller', 'scalelite-recording-importer', 'greenlight']) services[name].node.addDependency(dbUsers.resource);
      // Clients start after the services they resolve: names exist only for tasks started after their endpoint (ECS docs).
      services['scalelite-nginx'].node.addDependency(services['scalelite-api']);
      // Greenlight's health check asks Scalelite, through the private name of the internal ALB.
      services.greenlight.node.addDependency(services['scalelite-nginx'], scalelitePrivateRecord);
    }

    // The Greenlight setup: Greenlight's own image with its own bin/rails, the administrator only as ECS secrets.
    const admin = new secretsmanager.Secret(this, 'GreenlightAdmin', {
      description: `${PROJECT_TAG} ${config.stage}: Greenlight administrator (email, password)`,
      encryptionKey: key,
      removalPolicy,
      // Greenlight asks for a lower- and an upper-case letter, a digit and a symbol (User model, 3.9.1); every
      // punctuation character Secrets Manager picks is in Greenlight's list.
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ email: config.adminEmail }),
        generateStringKey: 'password',
        passwordLength: 32,
        includeSpace: false,
        requireEachIncludedType: true,
      },
    });
    nagAcknowledge(admin, 'AwsSolutions-SMG4',
      'The administrator\'s first password, read once by the setup task; Greenlight keeps its own hash, so a rotated value would not reach it. The administrator changes it in Greenlight.');
    const setup = automationBuild().setup;
    const setupSpec: TaskSpec = {
      name: GREENLIGHT_SETUP,
      image: 'greenlight',
      cpu: 1024,
      memoryLimitMiB: 2048,
      entryPoint: setup.entryPoint,
      command: setup.command,
      // Scalelite's endpoint and secret as the service has them (landing RC2A, finding D4): without them every call to
      // BigBlueButton from this task definition, such as a resync (cdk/README.md, Greenlight maintenance), would go to
      // Greenlight's built-in default, the vendor's public test server.
      environment: {
        ...greenlightBase.environment,
        BIGBLUEBUTTON_ENDPOINT: scaleliteEndpoint,
        [setup.variables.siteSettings]: JSON.stringify(this.greenlightSiteSettings),
      },
      secrets: {
        ...greenlightBase.secrets,
        BIGBLUEBUTTON_SECRET: ecsSecret(scaleliteApiSecret),
        [setup.variables.adminEmail]: ecsSecret(admin, 'email'),
        [setup.variables.adminPassword]: ecsSecret(admin, 'password'),
      },
    };
    if (ecsCluster) {
      const setupTask = this.taskDefinition(setupSpec, { config, data, registry, cluster: ecsCluster });
      const greenlightSetup = new GreenlightSetup(this, 'GreenlightSetup', {
        config,
        cluster: ecsCluster,
        taskDefinition: setupTask.taskDefinition,
        containerName: GREENLIGHT_SETUP,
        subnets: network.vpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnetIds,
        securityGroups: [taskGroup.securityGroupId],
      });
      this.greenlightSetup = greenlightSetup;
      // No Greenlight task, and so no user, before registration is set and the administrator exists.
      services.greenlight.node.addDependency(greenlightSetup.resource);
      // The setup migrates Greenlight's database as Greenlight's user: both must exist. The setup task reads the secret at
      // its start, so it needs no version of its own.
      greenlightSetup.resource.node.addDependency(dbUsers.resource);
    }

    const target = (name: string, service: ecs.FargateService | undefined, containerName: string, port: number, path: string) =>
      this.targetGroups[name] = new elbv2.ApplicationTargetGroup(this, `Target-${name}`, {
        vpc: network.vpc,
        targetType: elbv2.TargetType.IP,
        protocol: elbv2.ApplicationProtocol.HTTP,
        port,
        // Platform eks: no target here; a TargetGroupBinding of the Frontend's Kubernetes objects registers the pods.
        targets: service ? [service.loadBalancerTarget({ containerName, containerPort: port })] : undefined,
        deregistrationDelay: Duration.seconds(30),
        healthCheck: {
          path,
          protocol: elbv2.Protocol.HTTP,
          healthyHttpCodes: '200',
          interval: Duration.seconds(30),
          timeout: Duration.seconds(10),
          healthyThresholdCount: 2,
          unhealthyThresholdCount: 3,
        },
      });
    const host = (name: string) => elbv2.ListenerCondition.hostHeaders([name]);
    https.addAction('ScaleliteBlocked', {
      priority: 10,
      conditions: [host(scaleliteName), elbv2.ListenerCondition.pathPatterns(BLOCKED_SCALELITE_PATHS)],
      action: elbv2.ListenerAction.fixedResponse(404, { contentType: 'text/plain', messageBody: 'Not found' }),
    });
    https.addAction('Scalelite', {
      priority: 20,
      conditions: [host(scaleliteName)],
      action: elbv2.ListenerAction.forward([target('scalelite-nginx', services['scalelite-nginx'], 'scalelite-nginx', PORTS.scaleliteNginx, '/playback/presentation/2.3/')]),
    });
    https.addAction('Greenlight', {
      priority: 30,
      conditions: [host(greenlightName)],
      action: elbv2.ListenerAction.forward([target('greenlight', services.greenlight, 'greenlight', PORTS.app, '/health_check')]),
    });
    // The internal ALB: Scalelite under its public name, with a target group of its own (a target group belongs to at
    // most one load balancer, ELB quota "Load balancers per target group: 1"), and Greenlight for its callbacks only.
    internalHttps.addAction('ScaleliteBlocked', {
      priority: 10,
      conditions: [host(scaleliteName), elbv2.ListenerCondition.pathPatterns(INTERNAL_BLOCKED_SCALELITE_PATHS)],
      action: elbv2.ListenerAction.fixedResponse(404, { contentType: 'text/plain', messageBody: 'Not found' }),
    });
    internalHttps.addAction('Scalelite', {
      priority: 20,
      conditions: [host(scaleliteName)],
      action: elbv2.ListenerAction.forward([target('scalelite-nginx-internal', services['scalelite-nginx'], 'scalelite-nginx', PORTS.scaleliteNginx, '/playback/presentation/2.3/')]),
    });
    internalHttps.addAction('Greenlight', {
      priority: 30,
      conditions: [host(greenlightName), elbv2.ListenerCondition.pathPatterns(INTERNAL_GREENLIGHT_PATHS)],
      action: elbv2.ListenerAction.forward([target('greenlight-internal', services.greenlight, 'greenlight', PORTS.app, '/health_check')]),
    });

    this.loadBalancer = alb;
    this.internalLoadBalancer = internalAlb;
    this.services = services;
    this.smtp = smtp;
    this.dbUsers = dbUsers;
    if (cluster instanceof EksClusterStack) {
      eksFrontend(this, { config, network, data, registry, cluster, specs, setupSpec, secrets: eksSecrets, dbUsers, targetGroups: this.targetGroups, key });
    }
  }

  /**
   * TLS for the BigBlueButton slot hosts at both ALBs: a free ACM wildcard
   * certificate *.bbb.<domain> as a second certificate of each HTTPS listener (SNI), one static wildcard alias to the
   * public ALB, and inside the VPC the same wildcard in the private zone bbb.<domain> to the internal ALB. No name per
   * host, no certificate on a host. Media (UDP) goes straight to each host's public IPv4, never through here.
   */
  private bbbHostEntry(
    config: Config, zone: route53.IHostedZone, vpc: ec2.IVpc,
    albs: Record<'public' | 'internal', readonly [elbv2.ApplicationLoadBalancer, elbv2.ApplicationListener]>,
  ): BbbHostEntry {
    const domain = bbbHostsDomain(config);
    const certificate = new acm.Certificate(this, 'BbbHostsCertificate', {
      domainName: `*.${domain}`,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    checkovSkip(certificate, 'CKV2_AWS_71', 'One wildcard for the BigBlueButton slot hosts gN-k.bbb.<domain> (owner decision A2): the slots come and go without a certificate or DNS record of their own; the wildcard covers only that one subdomain level.');
    const [alb, https] = albs.public;
    const [internalAlb, internalHttps] = albs.internal;
    https.addCertificates('BbbHosts', [elbv2.ListenerCertificate.fromCertificateManager(certificate)]);
    internalHttps.addCertificates('BbbHosts', [elbv2.ListenerCertificate.fromCertificateManager(certificate)]);
    // No rule of this stack answers for the host names: the HTML5 client reads GET /bigbluebutton/api (the API index,
    // which names the BigBlueButton version) for its GraphQL addresses, so every path goes to the slot rules (landing FIX8).
    new route53.ARecord(this, 'RecordBbbHosts', {
      zone,
      recordName: `*.${domain}.`,
      target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(alb)),
    });
    this.privateAlias('BbbHosts', vpc, domain, `*.${domain}`, internalAlb);
    return { listener: https, internalListener: internalHttps, domain };
  }

  /**
   * Split horizon: a private zone named exactly `zoneName`, attached to the VPC, with one alias
   * record to the internal ALB. Inside the VPC the zone answers for that name and everything below it; outside, the
   * public zone still answers with the public ALB. Never the parent domain: a private zone hides every record of the
   * public zone below its name from the VPC.
   */
  private privateAlias(id: string, vpc: ec2.IVpc, zoneName: string, recordName: string, internalAlb: elbv2.ApplicationLoadBalancer): route53.ARecord {
    const zone = new route53.PrivateHostedZone(this, `PrivateZone${id}`, {
      zoneName,
      vpc,
      comment: `${PROJECT_TAG}: ${zoneName} inside the VPC, to the internal ALB`,
    });
    return new route53.ARecord(this, `PrivateRecord${id}`, {
      zone,
      recordName: `${recordName}.`,
      target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(internalAlb)),
    });
  }

  /**
   * With retainData false, CDK empties the access log bucket before it deletes it, through its
   * function Custom::S3AutoDeleteObjects. That function would log to /aws/lambda/<name>, a group no stack owns, without
   * retention or key, which outlives the teardown. Here it logs to a group of the stage like every other function
   * (retention, stage key, deleted with the stack); the emptying runs before that group goes (dependency), so nothing
   * writes the old name again. The Terraform form needs none of it: force_destroy empties the bucket from Terraform.
   */
  private autoDeleteLogGroup(bucket: s3.Bucket, cluster: LogHome, key: kms.IKey): void {
    const provider = this.node.tryFindChild('Custom::S3AutoDeleteObjectsCustomResourceProvider') as CustomResourceProviderBase | undefined;
    const handler = provider?.node.tryFindChild('Handler') as CfnResource | undefined;
    const emptying = bucket.node.tryFindChild('AutoDeleteObjectsCustomResource');
    if (!provider || !handler || !emptying) throw new Error('aws-cdk-lib no longer builds Custom::S3AutoDeleteObjects as FrontendStack.autoDeleteLogGroup expects; adapt it');
    const group = cluster.logGroup(this, 'access-log-bucket-cleanup');
    handler.addPropertyOverride('LoggingConfig', { LogFormat: 'Text', LogGroup: group.logGroupName });
    provider.addToRolePolicy(logKeyStatement(key.keyArn, this.region).toStatementJson());
    emptying.node.addDependency(group);
  }

  /** NGINX_INCLUDES: the one-off container that writes nginx's include directory, and nginx reading it read-only. */
  private nginxWithoutAccessLog(taskDefinition: ecs.TaskDefinition, registry: RegistryStack): void {
    const nginx = taskDefinition.defaultContainer!;
    const log = nginx.logDriverConfig!;
    taskDefinition.addVolume({ name: NGINX_INCLUDES.volume });
    const includes = taskDefinition.addContainer(NGINX_INCLUDES.container, {
      image: ecs.ContainerImage.fromRegistry(registry.image('scalelite-nginx')),
      essential: false,
      readonlyRootFilesystem: true,
      command: NGINX_INCLUDES_COMMAND,
      // Logs as its nginx does, into the same group.
      logging: new ecs.GenericLogDriver({ logDriver: log.logDriver, options: log.options }),
    });
    includes.addMountPoints({ sourceVolume: NGINX_INCLUDES.volume, containerPath: NGINX_INCLUDES.out, readOnly: false });
    nginx.addMountPoints({ sourceVolume: NGINX_INCLUDES.volume, containerPath: NGINX_INCLUDES.dir, readOnly: true });
    nginx.addContainerDependencies({ container: includes, condition: ecs.ContainerDependencyCondition.SUCCESS });
  }

  /**
   * QUIET_API_LOG (automation/src/greenlight-command.ts; landing RC3, finding D11): a one-off container of the Greenlight
   * image writes the preload that sets the BigBlueButton API client's own logger to WARN into a task-local volume;
   * Greenlight mounts it read-only, requires it through RUBYOPT and starts after it succeeded. It logs as Greenlight does.
   */
  private greenlightQuietApiLog(taskDefinition: ecs.TaskDefinition, registry: RegistryStack): void {
    const quiet = automationBuild().setup.quietApiLog;
    const greenlight = taskDefinition.defaultContainer!;
    const log = greenlight.logDriverConfig!;
    taskDefinition.addVolume({ name: quiet.volume });
    const writer = taskDefinition.addContainer(quiet.container, {
      image: ecs.ContainerImage.fromRegistry(registry.image('greenlight')),
      essential: false,
      readonlyRootFilesystem: true,
      entryPoint: quiet.entryPoint,
      logging: new ecs.GenericLogDriver({ logDriver: log.logDriver, options: log.options }),
    });
    writer.addMountPoints({ sourceVolume: quiet.volume, containerPath: quiet.dir, readOnly: false });
    greenlight.addMountPoints({ sourceVolume: quiet.volume, containerPath: quiet.dir, readOnly: true });
    greenlight.addEnvironment('RUBYOPT', quiet.rubyopt);
    greenlight.addContainerDependencies({ container: writer, condition: ecs.ContainerDependencyCondition.SUCCESS });
  }

  /** RECORDING_WORK_DIR: the one-off container that creates the importer's work directory on its recordings volume. */
  private recordingWorkDir(taskDefinition: ecs.TaskDefinition, registry: RegistryStack): void {
    const importer = taskDefinition.defaultContainer!;
    const log = importer.logDriverConfig!;
    const mount = importer.mountPoints.find((m) => m.containerPath === MOUNTS.recordings)!;
    const init = taskDefinition.addContainer(RECORDING_WORK_DIR.container, {
      image: ecs.ContainerImage.fromRegistry(registry.image('scalelite-recording-importer')),
      essential: false,
      readonlyRootFilesystem: true,
      command: RECORDING_WORK_DIR_COMMAND,
      logging: new ecs.GenericLogDriver({ logDriver: log.logDriver, options: log.options }),
    });
    init.addMountPoints({ ...mount });
    importer.addContainerDependencies({ container: init, condition: ecs.ContainerDependencyCondition.SUCCESS });
  }

  /** One task definition with its task role, execution role (pulls only its image), log group and EFS volumes. */
  private taskDefinition(spec: TaskSpec, ctx: { config: Config; data: DataStack; registry: RegistryStack; cluster: ClusterStack }) {
    const { config, data, registry, cluster } = ctx;
    const scope = new Construct(this, spec.name);
    const logGroup = cluster.logGroup(scope, spec.name);
    const taskRole = new iam.Role(scope, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }),
      description: `${PROJECT_TAG} ${config.stage}: ${spec.name} task role`,
    });
    const taskDefinition = new ecs.FargateTaskDefinition(scope, 'TaskDefinition', {
      family: `bbb-${config.stage}-${spec.name}`,
      cpu: spec.cpu,
      memoryLimitMiB: spec.memoryLimitMiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      executionRole: cluster.executionRole(scope, 'ExecutionRole', registry, [spec.image]),
      taskRole,
    });
    const container = taskDefinition.addContainer(spec.name, {
      image: ecs.ContainerImage.fromRegistry(registry.image(spec.image)),
      essential: true,
      entryPoint: spec.entryPoint,
      command: spec.command,
      environment: spec.environment,
      secrets: spec.secrets,
      healthCheck: spec.healthCheck
        ? { command: spec.healthCheck, interval: Duration.seconds(30), timeout: Duration.seconds(10), retries: 3, startPeriod: spec.startPeriod }
        : undefined,
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: spec.name, ...LOG_MODE }),
      linuxParameters: new ecs.LinuxParameters(scope, 'LinuxParameters', { initProcessEnabled: true }),
      portMappings: spec.port ? [{ name: spec.port.name, containerPort: spec.port.containerPort, protocol: ecs.Protocol.TCP, appProtocol: ecs.AppProtocol.http }] : [],
    });
    for (const [i, volume] of (spec.volumes ?? []).entries()) {
      const name = `efs-${i}`;
      taskDefinition.addVolume({
        name,
        efsVolumeConfiguration: {
          fileSystemId: data.fileSystem.fileSystemId,
          transitEncryption: 'ENABLED',
          authorizationConfig: { accessPointId: volume.accessPoint.accessPointId, iam: 'ENABLED' },
        },
      });
      container.addMountPoints({ sourceVolume: name, containerPath: volume.path, readOnly: volume.readOnly });
      taskRole.addToPolicy(new iam.PolicyStatement({
        actions: volume.readOnly ? ['elasticfilesystem:ClientMount'] : ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [data.fileSystem.fileSystemArn],
        conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': volume.accessPoint.accessPointArn } },
      }));
    }
    nagAcknowledge(taskDefinition, 'AwsSolutions-ECS2',
      'Only configuration that is not secret is set as environment (host names, paths, log level, switches); every secret comes from Secrets Manager through ECS secrets.');
    return { scope, taskDefinition, taskRole, logGroup };
  }

  /** One Fargate service on its own task definition. */
  private service(spec: ServiceSpec, ctx: { config: Config; data: DataStack; registry: RegistryStack; cluster: ClusterStack; taskGroup: ec2.ISecurityGroup }): ecs.FargateService {
    const { config, cluster, taskGroup } = ctx;
    const { scope, taskDefinition, taskRole, logGroup } = this.taskDefinition(spec, ctx);

    const service = new ecs.FargateService(scope, 'Service', {
      cluster: cluster.cluster,
      taskDefinition,
      desiredCount: 1,
      capacityProviderStrategies: FARGATE_STRATEGY,
      platformVersion: ecs.FargatePlatformVersion.VERSION1_4,
      // Public subnets and a public IPv4: no NAT gateway. The task group admits only the ALB and tasks.
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      assignPublicIp: true,
      securityGroups: [taskGroup],
      enableExecuteCommand: config.debugAccess,
      circuitBreaker: { enable: true, rollback: true },
      minHealthyPercent: spec.singleton ? 0 : 100,
      maxHealthyPercent: spec.singleton ? 100 : 200,
      healthCheckGracePeriod: spec.port ? spec.startPeriod.plus(Duration.seconds(120)) : undefined,
      serviceConnectConfiguration: spec.serviceConnect
        ? { ...spec.serviceConnect, logDriver: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'service-connect' }) }
        : undefined,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
      enableECSManagedTags: true,
    });
    if (config.debugAccess) {
      nagAcknowledge(taskRole, 'AwsSolutions-IAM5[Resource::*]',
        `debugAccess is true for stage ${config.stage}: ECS Exec needs the ssmmessages channel actions, which have no resource-level permission.`);
    }
    return service;
  }

  /** AWS WAF in front of the ALB: a rate rule per client IP and two AWS managed rule groups, no sampled requests kept. */
  private webAcl(alb: elbv2.ApplicationLoadBalancer, config: Config): void {
    const visibility = (metricName: string) => ({ cloudWatchMetricsEnabled: true, metricName, sampledRequestsEnabled: false });
    const managed = (priority: number, name: string) => ({
      name,
      priority,
      overrideAction: { none: {} },
      statement: { managedRuleGroupStatement: { vendorName: 'AWS', name } },
      visibilityConfig: visibility(name),
    });
    const acl = new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      description: `${PROJECT_TAG} ${config.stage}: rate limit and AWS managed rules in front of the ALB`,
      visibilityConfig: visibility(`bbb-${config.stage}`),
      rules: [
        {
          name: 'rate-per-ip',
          priority: 0,
          action: { block: {} },
          statement: { rateBasedStatement: { limit: WAF_RATE_LIMIT, aggregateKeyType: 'IP', evaluationWindowSec: 300 } },
          visibilityConfig: visibility('rate-per-ip'),
        },
        managed(1, 'AWSManagedRulesKnownBadInputsRuleSet'),
        managed(2, 'AWSManagedRulesAmazonIpReputationList'),
      ],
    });
    new wafv2.CfnWebACLAssociation(this, 'WebAclAssociation', { resourceArn: alb.loadBalancerArn, webAclArn: acl.attrArn });
  }
}
