import { Annotations, Duration, Stack, Tags } from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { ContainerName, EXTRA_HOSTS, loadHostLayout, LOOPBACK, renderCloudConfig, slotUserData, withHostMetrics } from './bbb-host';
import { checkovSkip, nagAcknowledge, UNTAGGED_IN_TEMPLATE } from './checks';
import { ClusterStack, LOG_MODE } from './cluster-stack';
import { Config, hostMetricsOn, PROJECT_TAG, recordingOffHost } from './config';
import { DataStack } from './data-stack';
import type { DefaultPresentation } from './deploy-helpers';
import { BbbHostEntry, fqdn } from './frontend-stack';
import { AVAILABILITY_ZONES, NetworkStack, PORTS } from './network-stack';
import { RegistryStack } from './registry-stack';
import { HostImageKey } from './upstream-image';

/** The ECS-optimized Amazon Linux 2023 AMI, resolved by CloudFormation at each deploy (the TURN hosts). */
export const ECS_AMI = '{{resolve:ssm:/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id}}';
/**
 * The same parameter for the slot hosts, resolved by EC2 at each launch (EC2 Auto Scaling user guide, "Use Systems
 * Manager parameters instead of AMI IDs in launch templates"): a host the scaler starts in place of an old one
 * (maintenance) boots the newest ECS AMI without a deploy. Not covered by generations.lock.json; running hosts keep theirs.
 */
export const SLOT_AMI = 'resolve:ssm:/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id';
/** Root volume of a slot host: system, images (the recording image alone is about 2 GB) and the meeting data. */
export const ROOT_VOLUME_GIB = 130;
/** The instance attribute that ties a host to its slot (ECS_INSTANCE_ATTRIBUTES in the cloud-config). */
export const SLOT_ATTRIBUTE = 'bbb-slot';
/** Termination hook: the scaler sends heartbeats while a host still has meetings or recordings. */
export const TERMINATION_HOOK = { name: 'bbb-drain', heartbeatSeconds: 3600, defaultResult: 'ABANDON' } as const;
/**
 * The warm pool of a slot: one stopped instance while the slot is off. Pool size =
 * maxGroupPreparedCapacity - desired, so 1 at desired 0 and 0 at desired 1 (never a second instance next to a running
 * host). Stopped costs only the root volume. No instance reuse on scale-in: Amazon ECS does not allow it, and a host
 * that held meetings always leaves through the termination hook and is replaced by a fresh one.
 */
export const WARM_POOL = { poolState: 'Stopped', minSize: 0, maxGroupPreparedCapacity: 1 } as const;
/**
 * Launch hook of a slot with a warm pool: Auto Scaling stops an instance entering the pool as soon as it has launched,
 * without waiting for cloud-init, whose per-instance modules (our write_files) would not run again after an
 * interruption (EC2 Auto Scaling user guide, warm pool lifecycle hooks). The instance waits here 60 s, then goes on
 * by itself (CONTINUE): a proof run measured cloud-init done 12 s after launch on c6a.2xlarge. The same hook holds an instance leaving the pool (Pending:Wait); the scaler completes that at
 * once (automation src/decide.ts, ProceedHook).
 */
export const WARM_UP_HOOK = { name: 'bbb-warm-up', heartbeatSeconds: 60, defaultResult: 'CONTINUE' } as const;
/**
 * The slots with a warm pool: the first bbb.warmPool of the generation (they alternate between the two zones). A
 * running slot's pool is empty (pool size = 1 - desired), so the scaler starts these only for load, not for the
 * minimum, and cordons them first on a scale-in (automation src/decide.ts).
 */
export const warmSlots = (config: Config, generation: string): string[] => slotNames(config, generation).slice(0, config.bbb.warmPool);
/** The ALB health check of a slot: through Caddy and nginx to bbb-web. */
export const HEALTH_CHECK_PATH = '/bigbluebutton/api';
/** ALB rule priorities of the slots: 100 x generation number + slot number; Frontend uses 10 to 30. */
export const rulePriority = (generationNumber: number, k: number): number => 100 * generationNumber + k;
/** The metric of the failed hand-offs (landing S1-06f), from the base task's log; namespace as the scaler's metrics. */
export const HANDOFF_FAILURES = { namespace: 'BBB/Cluster', metric: 'HandoffFailures' } as const;
/** Where the recordings container mounts the hand-off access point with recording.offHost (recording-handoff.rb TARGET). */
export const HANDOFF_MOUNT = '/mnt/handoff';
/** The ECS limit of containers in one task definition. */
export const MAX_CONTAINERS = 10;
/**
 * bbb-web's loggers that write API credentials at INFO, raised to WARN (proof run P3b Nr. 3; read from the pinned
 * image's classes): GetChecksumValidator and ParamsProcessorUtil the received and the computed checksum of every call
 * (also the right one after a failed check), ValidationService every query string with its checksum, ApiController the
 * join redirect and its analytics line with the session token. Landing RC2A, finding D6: BaseUrlRedirectValidator (the
 * class every URL validator of bbb-web extends) each callback URL it checks, Greenlight's meetingEndedURL with its token
 * among them, twice per meeting end; MeetingService its 12 " --analytics-- " lines with meeting and user ids, names,
 * external user ids and roles, and 6 other lines (plugin fetch, invalid paging values, breakout ends, its start); its
 * WARN and ERROR lines stay. Landing RC3, finding D6: CallbackUrlService its three " --analytics-- " lines per callback
 * (callback_success, callback_failed_retry, callback_failed_validation), each with the callback URL and so with
 * Greenlight's meeting-end token; its WARN and ERROR lines (queue and subscription errors) stay. A failed meeting-end
 * callback then shows only on Greenlight's side (no GET /meeting_ended). Landing RC5, finding D16:
 * DocumentConversionServiceImp (presentation_conversion_start) and PresentationFileProcessor
 * (presentation_conversion_num_pages) put the presentation's upload authorisation authzToken into their analytics
 * lines, since RC4 for the default presentation of every meeting; at WARN they also drop presentation_conversion_end
 * and four lines about the presentation cache and the page extraction (read in bbb-common-web of v4.0.2); their WARN
 * and ERROR lines stay. Landing E12c, finding PROOF-C1 Nr. 2: PasswordValidator writes "Validating password [<value>]"
 * at INFO for each password parameter of create and join (the meeting's attendee and moderator passwords), and a length
 * message at INFO; it has no WARN or ERROR line (bbb-common-web of v4.0.2). Spring Boot applies logging.level from
 * SPRING_APPLICATION_JSON over the image's logback.xml; every other logger keeps its level. Keys in the order
 * Terraform's jsonencode writes them.
 */
export const BBB_WEB_LOG_LEVELS = JSON.stringify({
  logging: {
    level: {
      'org.bigbluebutton.api.MeetingService': 'WARN',
      'org.bigbluebutton.api.ParamsProcessorUtil': 'WARN',
      'org.bigbluebutton.api.model.validator.GetChecksumValidator': 'WARN',
      'org.bigbluebutton.api.model.validator.PasswordValidator': 'WARN',
      'org.bigbluebutton.api.service.ValidationService': 'WARN',
      'org.bigbluebutton.api.service.impl.BaseUrlRedirectValidator': 'WARN',
      'org.bigbluebutton.presentation.DocumentConversionServiceImp': 'WARN',
      'org.bigbluebutton.presentation.imp.PresentationFileProcessor': 'WARN',
      'org.bigbluebutton.web.controllers.ApiController': 'WARN',
      'org.bigbluebutton.web.services.callback.CallbackUrlService': 'WARN',
    },
  },
});
/**
 * apps-akka's Pekko log level, WARNING instead of the image's DEBUG (read from the pinned image's classes): its
 * AnalyticsActor writes at INFO the whole JSON of 148 message types, among them RegisterUserReqMsg with the user's
 * authToken and sessionToken, GenerateLiveKitTokenRespMsg with the LiveKit token, and chat messages; its other INFO
 * lines name users. 124 of its 126 INFO calls go through Pekko and go; the two SLF4J ones (whiteboard annotation types,
 * plugin names) stay, as do WARNING and ERROR.
 * The image's start script puts JAVA_OPTS first on the java command line, and Typesafe Config lets a system property
 * override the config file. A -Dlogback.configurationFile there would lose to the one of the image's application.ini.
 * http.interface: apps-akka's HTTP endpoint (port 8901, Boot binds http.interface and http.port of ConfigFactory.load())
 * on its own address on lo instead of the 0.0.0.0 of the image's bbb-apps-akka.conf.tmpl (landing F8). On an EKS Auto
 * Mode node the network policy agent holds 127.0.0.1:8901, so the bind on 0.0.0.0 failed; its two callers, Hasura's
 * auth hook (http://apps-akka:8901, an extra host) and graphql-middleware's session_vars_hook, call 10.7.7.15. The
 * image's INTERFACE variable would not do: the template sets the interface after the line that reads it.
 */
export const APPS_AKKA_JAVA_OPTS = `-Dpekko.loglevel=WARNING -Dhttp.interface=${LOOPBACK.appsAkka}`;

/**
 * export-annotations preloads our redact-upload-token.mjs (assets/bbb-host, mounted read-only): its master.js logs each
 * export job's JSON at info with the job's presentationUploadToken, and its logger writes info whatever level its
 * settings.json names. The module replaces the token's value in what console.log receives. The image starts with
 * npm start, and NODE_OPTIONS reaches the node process npm starts.
 */
export const EXPORT_ANNOTATIONS_NODE_OPTIONS = '--import=/etc/bbb-preload/redact-upload-token.mjs';

/**
 * A public STUN server outside Google: the first of LiveKit's own defaults (mediatransportutil DefaultStunServers, the
 * other two are Google's).
 */
export const PUBLIC_STUN = 'global.stun.twilio.com:3478';
/**
 * livekit.yaml rtc.stun_servers: only the list LiveKit hands its own clients, the recorder on the host, in their join
 * answer (roommanager.go, v1.13.11; without a list LiveKit hands out its defaults, two of them Google's). LiveKit itself
 * asks no STUN server any more: it takes its public IPv4 from LIVEKIT_START. Our coturn is not in the list (landing RC3,
 * finding T1): its load balancer admits only allowedIngressCidrs, so the hosts' STUN requests there were rejected.
 */
export const LIVEKIT_STUN_SERVERS: readonly string[] = [PUBLIC_STUN];

/**
 * Two lines of busybox sh that set $ip to the instance's public IPv4 from its metadata (IMDSv2; the tasks run in host
 * network mode, so the hop limit 1 of the launch templates is enough): busybox nc sends the token PUT (busybox wget only
 * GETs and POSTs), wget reads the address. Nothing here is secret. Shared by LIVEKIT_START and COTURN_START.
 */
export const PUBLIC_IPV4_FROM_METADATA = [
  'token=$(printf \'PUT /latest/api/token HTTP/1.0\\r\\nHost: 169.254.169.254\\r\\nX-aws-ec2-metadata-token-ttl-seconds: 60\\r\\n\\r\\n\' | nc -w 5 169.254.169.254 80 | tail -n 1)',
  'ip=$(wget -q -T 5 -O - --header "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4)',
] as const;
/**
 * LiveKit's start (container livekit, busybox sh of its Alpine image; landing RC3, finding T1): the public IPv4 from the
 * metadata, no start without one, then the image's /livekit-server with --node-ip before the command. With
 * rtc.use_external_ip false and an explicit node IP, LiveKit skips its STUN discovery and announces that address in place
 * of the private one ("using explicit node IP for NAT1To1Ips", rtcconfig of mediatransportutil), as it did with the
 * STUN answer. A warm-pool host that starts again reads its new address. The case drops any answer with a character
 * other than digits and dots (a second line among them), so grep sees one line.
 */
export const LIVEKIT_START = [
  ...PUBLIC_IPV4_FROM_METADATA,
  'case $ip in *[!0-9.]*) ip= ;; esac',
  'if ! printf \'%s\\n\' "$ip" | grep -Eqx \'[0-9]{1,3}(\\.[0-9]{1,3}){3}\'; then echo "livekit: no public IPv4 from the instance metadata (IMDSv2), not starting" >&2; exit 1; fi',
  'exec /livekit-server --node-ip "$ip" "$@"',
].join('\n');
/** The livekit container's entry point: LIVEKIT_START, $0 livekit, then the command as "$@". */
export const LIVEKIT_ENTRY_POINT = ['/bin/sh', '-c', LIVEKIT_START, 'livekit'];

/**
 * Landing F15 (stage proof PE2e, finding F2): the directories that the supervisord programs rap_starter and
 * rap_caption_inbox of the recordings image watch with inotify (rap-starter.rb, rap-caption-inbox.rb of bigbluebutton
 * v4.0.2). bbb-web's entry point creates them (and chowns /var/bigbluebutton to its user), but the recordings container
 * can start first: in 2 of 3 slot pod starts on eks both programs ended with ENOENT on the new emptyDir, supervisord
 * gave up after its 3 retries (FATAL) and the slot processed no recording. On a new ECS host the base task with the
 * recordings container starts before the meet task with bbb-web, so the same order holds there (not measured). The
 * container now creates them before the image's entry point; bbb-web's chown still follows.
 */
export const RECORDING_WATCH_DIRS = ['/var/bigbluebutton/recording/status/ended', '/var/bigbluebutton/recording/status/archived',
  '/var/bigbluebutton/recording/status/recorded', '/var/bigbluebutton/captions/inbox'] as const;
export const RECORDINGS_START = ['set -e', `mkdir -p ${RECORDING_WATCH_DIRS.join(' ')}`, 'exec /entrypoint.sh'].join('\n');
/** The recordings container's entry point: RECORDINGS_START, then the image's own /entrypoint.sh. */
export const RECORDINGS_ENTRY_POINT = ['/bin/sh', '-c', RECORDINGS_START, 'recordings'];

/** Where bbb-web runs its office conversion: presOfficeConversionExec of the pinned bbb-web image (its bigbluebutton.properties). */
export const OFFICE_CONVERT_PATH = '/usr/share/bbb-libreoffice-conversion/convert.sh';
/**
 * Our office conversion for bbb-web (collabora.enabled, landing S1-04), in place of the image's own script there, whose
 * curl accepts any certificate (-k). bbb-web runs it as "<path>" "<source>" "<destination>" pdf <timeout> under timeout
 * (Office2PdfPageConverter of bbb-common-web v4.0.2) and takes the conversion as done when the destination exists. curl
 * goes over HTTPS only, checks the certificate against the image's CA store, and writes the destination only from a
 * complete answer with status 200: a part file, renamed at the end, and removed when curl fails (an error, a cut
 * transfer, a status of 400 or above with --fail) or the status is another (a 204 or a 3xx; landing S1-04b).
 * COLLABORA_URL comes from the task's environment.
 */
export const OFFICE_CONVERT = [
  '#!/bin/sh',
  'set -eu',
  'code=$(curl --fail --silent --show-error --proto =https --max-time "${4:-60}" --form "data=@$1" --output "$2.part" --write-out \'%{http_code}\' "$COLLABORA_URL/convert-to/${3:-pdf}") || { rm -f "$2.part"; exit 1; }',
  '[ "$code" = 200 ] || { rm -f "$2.part"; echo "office conversion: HTTP $code, no PDF written" >&2; exit 1; }',
  'mv "$2.part" "$2"',
].join('\n');
/**
 * bbb-web's start with collabora.enabled (sh of its Debian image, as root before the image's entry point drops to the
 * user bigbluebutton): writes OFFICE_CONVERT over the image's script, then the image's own /entrypoint.sh. set -e: when
 * the script cannot be written, the container stops instead of starting with the image's script (landing S1-04b).
 */
export const BBB_WEB_START = ['set -e', `cat > ${OFFICE_CONVERT_PATH} <<'CONVERT'`, OFFICE_CONVERT, 'CONVERT', `chmod 0755 ${OFFICE_CONVERT_PATH}`, 'exec /entrypoint.sh'].join('\n');
/** The bbb-web container's entry point with collabora.enabled: BBB_WEB_START, $0 bbb-web. */
export const BBB_WEB_ENTRY_POINT = ['/bin/sh', '-c', BBB_WEB_START, 'bbb-web'];

/** The slot names of a generation: gN-1 to gN-maxHosts (bbb.maxHosts slots in every generation of the stack). */
export const slotNames = (config: Config, generation: string): string[] =>
  Array.from({ length: config.bbb.maxHosts }, (_, i) => `${generation}-${i + 1}`);

/** The two tasks of a slot; both live as long as the instance (10 + 8 containers). */
export const TASKS = {
  base: ['init-lo', 'redis', 'postgres', 'caddy', 'nginx', 'livekit', 'shared-notes', 'export-annotations', 'recordings', 'webrtc-recorder'],
  meet: ['init-lo', 'wait-for-base', 'bbb-web', 'apps-akka', 'graphql-server', 'graphql-middleware', 'graphql-actions', 'webrtc-sfu', 'default-presentation'],
} as const satisfies Record<string, readonly ContainerName[]>;
export type TaskKind = keyof typeof TASKS;

/** The listeners of the base task the meet task's services need when they start: redis and postgres on lo. */
export const BASE_LISTENERS = [[LOOPBACK.redis, 6379], [LOOPBACK.postgres, 5432]] as const;
/** How long the meet task waits for them before it gives up and ECS starts it again. */
export const START_WAIT_SECONDS = 180;
/**
 * The start wait of the meet task (container wait-for-base, busybox sh and nc of the alpine image): the two daemon
 * tasks start in any order, and a meet task started first lost graphql-server ("psql: … Connection refused") and with
 * it the whole task, once per host start (proof run P3a). Exit 0 as soon as both accept a connection; exit 1 after
 * START_WAIT_SECONDS, so the task stops and the daemon scheduler starts a new one.
 */
export const START_WAIT = [
  `end=$(($(date +%s) + ${START_WAIT_SECONDS}))`,
  `until ${BASE_LISTENERS.map(([host, port]) => `nc -z -w 1 ${host} ${port}`).join(' && ')}; do`,
  `  if [ "$(date +%s)" -ge "$end" ]; then echo "wait-for-base: redis or postgres of the base task not up after ${START_WAIT_SECONDS} s" >&2; exit 1; fi`,
  '  sleep 1',
  'done',
].join('\n');
/** The container's entry point: START_WAIT under busybox sh. */
export const START_WAIT_ENTRY_POINT = ['/bin/sh', '-c', START_WAIT];

/** Where the one-off container default-presentation writes the host file nginx serves as /www/default.pdf (host-files.json). */
export const DEFAULT_PRESENTATION_OUT = '/out/default.pdf';
/**
 * The meet task's one-off container default-presentation (busybox sh of the alpine image; landing RC4): writes the
 * stored default.pdf (ECS secret DEFAULT_PRESENTATION, base64; automation/src/default-presentation.ts) into the host
 * file that nginx mounts read-only as /www/default.pdf, and checks its SHA-256. The write keeps the file's inode, so
 * nginx, started before in the base task, serves the new content. bbb-web waits for it to end (COMPLETE, not SUCCESS):
 * without the file meetings still start, only without the default slide; then the file is emptied and the container
 * ends with 1 and its reason in the log. No call outside the host: the ECS agent fetches the secret.
 */
export const defaultPresentationStart = (sha256: string, bytes: number): string => [
  `if printf '%s' "$DEFAULT_PRESENTATION" | base64 -d 2> /dev/null > ${DEFAULT_PRESENTATION_OUT} && printf '%s  %s\\n' ${sha256} ${DEFAULT_PRESENTATION_OUT} | sha256sum -c -s; then`,
  `  echo "default-presentation: /www/default.pdf written (${bytes} bytes, SHA-256 ${sha256})"`,
  'else',
  `  : > ${DEFAULT_PRESENTATION_OUT}`,
  `  echo "default-presentation: the stored default.pdf is missing or its SHA-256 is not ${sha256}; meetings start without the default slide" >&2`,
  '  exit 1',
  'fi',
].join('\n');
/** The containers that run once and end; the task's services wait for their success. */
export const ONE_OFF: readonly ContainerName[] = ['init-lo', 'wait-for-base', 'default-presentation'];

/**
 * The image of each container (the specs below use the same keys; the execution roles pull only these), taken from the
 * generation's host image set (images.lock.json hostImageSets).
 */
export const CONTAINER_IMAGES: Record<ContainerName, HostImageKey> = {
  'init-lo': 'alpine', 'wait-for-base': 'alpine', redis: 'redis', postgres: 'postgres', caddy: 'bbb-caddy', nginx: 'bbb-nginx', livekit: 'bbb-livekit',
  'shared-notes': 'bbb-shared-notes-server', 'export-annotations': 'bbb-export-annotations', recordings: 'bbb-recordings',
  'webrtc-recorder': 'bbb-webrtc-recorder', 'bbb-web': 'bbb-web', 'apps-akka': 'bbb-apps-akka', 'graphql-server': 'bbb-graphql-server',
  'graphql-middleware': 'bbb-graphql-middleware', 'graphql-actions': 'bbb-graphql-actions', 'webrtc-sfu': 'bbb-webrtc-sfu',
  'default-presentation': 'alpine',
};

/** Only with recording on (bbb.recording, or the generation's entry in bbb.retiring). */
export const RECORDING_ONLY: readonly ContainerName[] = ['recordings', 'webrtc-recorder'];

export interface BbbSlotGenerationProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  readonly cluster: ClusterStack;
  /** gN: bbb.generation, or one of bbb.retiring. */
  readonly generation: string;
  /** Whether this generation records: bbb.recording for bbb.generation, the entry's own value for one of bbb.retiring. */
  readonly recording: boolean;
  /** The host image set of images.lock.json the generation runs (generations.lock.json, field images). */
  readonly images: string;
  readonly entry: BbbHostEntry;
  /** The TURN name bbb-web hands to the browsers (TurnService.name), or '' without TURN hosts: then only STUN. */
  readonly turnHost: string;
  /** The stage's stored default.pdf (DefaultPresentation of deploy-helpers.ts); the slot services start after it is stored. */
  readonly defaultPresentation: DefaultPresentation;
  /** Only with collabora.enabled (landing S1-04): COLLABORA_URL, which bbb-web's own conversion calls. */
  readonly collaboraUrl?: string;
}

/** The secrets of a slot's containers, by the names BbbSlotGeneration.containers() takes. */
export type SlotSecret = 'bbb' | 'postgres' | 'hasura' | 'livekit' | 'livekitKeys' | 'turn' | 'defaultPresentation';

/** One container of a slot; S is an ECS secret on platform ecs and a secret name on platform eks (k8s-slots.ts). */
export interface ContainerSpec<S = ecs.Secret> {
  /** Soft limit (memoryReservation): the containers share the instance and may use more when it is free. */
  readonly memoryMiB: number;
  readonly entryPoint?: string[];
  readonly command?: string[];
  readonly environment?: Record<string, string>;
  readonly secrets?: Record<string, S>;
  readonly capabilities?: ecs.Capability[];
  readonly tmpfs?: string[];
  /** Exec form (CMD), only where a container of the same task waits for it. */
  readonly healthCheck?: string[];
  readonly waitsFor?: readonly ContainerName[];
}

/**
 * One BigBlueButton generation in the slot model: per slot gN-k a launch template, an Auto
 * Scaling group of 0 or 1 instance in one subnet, a target group with a host rule gN-k.bbb.<domain> on each ALB, and two
 * ECS daemon services with the slot's DOMAIN fixed. Only the scaler sets a slot's desired capacity.
 * A deployed generation never changes (generations.lock.json, cdk/test/generation-freeze.test.ts): a change to a task
 * definition or a daemon service restarts its tasks and ends the meetings on the host.
 */
export class BbbSlotGeneration extends Construct {
  readonly generation: string;
  /** Its host image set. */
  readonly images: string;
  readonly slots: readonly string[];
  readonly instanceRole: iam.Role;
  readonly services: Record<string, ecs.Ec2Service> = {};
  readonly groups: Record<string, autoscaling.CfnAutoScalingGroup> = {};

  constructor(scope: Construct, id: string, props: BbbSlotGenerationProps) {
    super(scope, id);
    const { config, network, data, registry, cluster, entry } = props;
    this.generation = props.generation;
    this.images = props.images;
    this.slots = slotNames(config, this.generation);
    const warm = new Set(warmSlots(config, this.generation));
    const generationNumber = Number(this.generation.slice(1));
    const offHost = recordingOffHost(config);
    const layout = loadHostLayout(undefined, offHost);
    Tags.of(this).add('bbb:generation', this.generation, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });

    // Imported unchanged: every rule of the host group stays in the Network stack (TCP 8443 only from the two ALB groups).
    const hostGroup = ec2.SecurityGroup.fromSecurityGroupId(this, 'HostSecurityGroup', network.securityGroups.bbbHost.securityGroupId, { mutable: false, allowAllOutbound: false });
    // Secrets and key by ARN, as in the Frontend stack, so that no grant reaches the Data stack; cluster.ecsSecret gives
    // the execution roles kms:Decrypt on the stage key.
    const key = kms.Key.fromKeyArn(this, 'Key', data.key.keyArn);
    const secret = (name: string, s: secretsmanager.ISecret) =>
      cluster.ecsSecret(secretsmanager.Secret.fromSecretAttributes(this, `Secret-${name}`, { secretCompleteArn: s.secretArn, encryptionKey: key }));
    const secrets = {
      bbb: secret('bbbSharedSecret', data.secrets.bbbSharedSecret),
      postgres: secret('bbbPostgresPassword', data.secrets.bbbPostgresPassword),
      hasura: secret('hasuraAdminSecret', data.secrets.hasuraAdminSecret),
      livekit: secret('livekitApiSecret', data.secrets.livekitApiSecret),
      livekitKeys: secret('livekitKeys', data.livekitKeys),
      turn: secret('turnSharedSecret', data.secrets.turnSharedSecret),
      defaultPresentation: cluster.ecsSecret(props.defaultPresentation.secret),
    };

    this.instanceRole = cluster.instanceRole(this, `BigBlueButton slot hosts of ${this.generation}`);
    const profile = new iam.CfnInstanceProfile(this, 'InstanceProfile', { roles: [this.instanceRole.roleName] });
    const logGroups = {
      base: cluster.logGroup(this, `bbb-base-${this.generation}`),
      meet: cluster.logGroup(this, `bbb-meet-${this.generation}`),
    };
    const recording = props.recording;
    // recording.offHost (landing S1-06f): the watcher in the recordings container writes one JSON line per failed
    // hand-off (recording-handoff.rb report_failures); the alarm recording-handoff-failed (Scaler stack) reads the metric.
    if (offHost && recording) {
      new logs.MetricFilter(this, 'HandoffFailures', {
        logGroup: logGroups.base,
        filterPattern: logs.FilterPattern.stringValue('$.recordingHandoff', '=', 'failed'),
        metricNamespace: HANDOFF_FAILURES.namespace,
        metricName: HANDOFF_FAILURES.metric,
        metricValue: '1',
        dimensions: { Stage: '$.stage' },
      });
    }
    const containerNames = (kind: TaskKind) => TASKS[kind].filter((n) => recording || !RECORDING_ONLY.includes(n));
    // One task role and one execution role per task kind, shared by the slots: a slot adds no IAM role.
    const roles = {
      base: this.taskRoles(config, registry, cluster, data, 'base', containerNames('base')),
      meet: this.taskRoles(config, registry, cluster, data, 'meet', containerNames('meet')),
    };
    const publicSubnets = network.vpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnets;

    for (const [index, slot] of this.slots.entries()) {
      const k = index + 1;
      const slotScope = new Construct(this, slot);
      Tags.of(slotScope).add('bbb:slot', slot, { excludeResourceTypes: UNTAGGED_IN_TEMPLATE });
      const domain = `${slot}.${entry.domain}`;
      const specs = BbbSlotGeneration.containers(recording, domain, props.turnHost, secrets, props.defaultPresentation.pin, offHost ? config.stage : undefined, props.collaboraUrl);

      // The host: ECS AMI resolved at launch, IMDSv2 only, an encrypted gp3 root volume, a public IPv4 for the media, our
      // cloud-config, detailed monitoring for the scaler's CPU signal (1-minute CPUUtilization).
      const cloudConfig = renderCloudConfig({ cluster: cluster.hosts.clusterName, slot, stunServers: [...LIVEKIT_STUN_SERVERS], greenlightHost: fqdn(config, 'greenlight') }, { offHost });
      const template = new ec2.CfnLaunchTemplate(slotScope, 'LaunchTemplate', {
        launchTemplateData: {
          imageId: SLOT_AMI,
          instanceType: config.bbb.instanceType,
          iamInstanceProfile: { arn: profile.attrArn },
          metadataOptions: { httpEndpoint: 'enabled', httpTokens: 'required', httpPutResponseHopLimit: 1 },
          monitoring: { enabled: true },
          // The AWS managed EBS key: Auto Scaling's service-linked role may use it without a grant in the stage key.
          blockDeviceMappings: [{ deviceName: '/dev/xvda', ebs: { volumeSize: ROOT_VOLUME_GIB, volumeType: 'gp3', encrypted: true, deleteOnTermination: true } }],
          networkInterfaces: [{ deviceIndex: 0, associatePublicIpAddress: true, groups: [hostGroup.securityGroupId], deleteOnTermination: true }],
          userData: slotUserData(slot, withHostMetrics(cloudConfig, hostMetricsOn(config))),
          tagSpecifications: ['instance', 'volume'].map((resourceType) => ({
            resourceType,
            tags: [
              { key: 'project', value: PROJECT_TAG },
              { key: 'stage', value: config.stage },
              { key: 'owner', value: config.tags.owner },
              { key: 'bbb:generation', value: this.generation },
              { key: 'bbb:slot', value: slot },
            ],
          })),
        },
      });
      checkovSkip(template, 'CKV_AWS_88', 'BigBlueButton media (WebRTC over UDP) goes straight to the host, which needs a public IPv4; the security group admits TCP only from the ALBs.');

      // TLS ends at the ALBs: HTTPS to Caddy on 8443, health through nginx to bbb-web. One
      // target group per ALB, because a target group belongs to at most one load balancer (ELB quota "Load balancers
      // per target group: 1"); each ALB checks the host's health through its own group.
      const targetGroups = ([['', entry.listener], ['Internal', entry.internalListener]] as const).map(([prefix, listener]) => {
        const targetGroup = new elbv2.ApplicationTargetGroup(slotScope, `${prefix}TargetGroup`, {
          vpc: network.vpc,
          targetType: elbv2.TargetType.INSTANCE,
          protocol: elbv2.ApplicationProtocol.HTTPS,
          port: PORTS.bbbHost,
          deregistrationDelay: Duration.seconds(30),
          healthCheck: {
            path: HEALTH_CHECK_PATH,
            protocol: elbv2.Protocol.HTTPS,
            healthyHttpCodes: '200',
            interval: Duration.seconds(15),
            timeout: Duration.seconds(5),
            healthyThresholdCount: 2,
            unhealthyThresholdCount: 3,
          },
        });
        new elbv2.ApplicationListenerRule(slotScope, `${prefix}ListenerRule`, {
          listener,
          priority: rulePriority(generationNumber, k),
          conditions: [elbv2.ListenerCondition.hostHeaders([domain])],
          targetGroups: [targetGroup],
        });
        return targetGroup;
      });

      // 0 or 1 instance in one subnet (odd k zone a, even k zone b), EC2 health only, no UpdatePolicy, and no desired
      // capacity in the template: CloudFormation never resets what the scaler set. A warm slot also has the warm-up hook.
      const subnet = publicSubnets[index % AVAILABILITY_ZONES.length];
      const group = new autoscaling.CfnAutoScalingGroup(slotScope, 'AutoScalingGroup', {
        minSize: '0',
        maxSize: '1',
        launchTemplate: { launchTemplateId: template.ref, version: template.attrLatestVersionNumber },
        vpcZoneIdentifier: [subnet.subnetId],
        healthCheckType: 'EC2',
        targetGroupArns: targetGroups.map((g) => g.targetGroupArn),
        lifecycleHookSpecificationList: [{
          lifecycleHookName: TERMINATION_HOOK.name,
          lifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
          heartbeatTimeout: TERMINATION_HOOK.heartbeatSeconds,
          defaultResult: TERMINATION_HOOK.defaultResult,
        }, ...(warm.has(slot) ? [{
          lifecycleHookName: WARM_UP_HOOK.name,
          lifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
          heartbeatTimeout: WARM_UP_HOOK.heartbeatSeconds,
          defaultResult: WARM_UP_HOOK.defaultResult,
        }] : [])],
      });
      if (warm.has(slot)) {
        new autoscaling.CfnWarmPool(slotScope, 'WarmPool', { autoScalingGroupName: group.ref, ...WARM_POOL });
      }
      nagAcknowledge(group, 'AwsSolutions-AS3', 'The scaler reads the group state every minute (addendum 3.5); no notification would reach anyone who acts on it.');
      this.groups[slot] = group;

      for (const kind of Object.keys(TASKS) as TaskKind[]) {
        this.services[`${kind}-${slot}`] = this.daemon(slotScope, { config, registry, data, cluster, kind, slot, names: containerNames(kind), specs, layout, logGroup: logGroups[kind], roles: roles[kind] });
      }
      // The meet task reads the stored default.pdf at its start: the slot's services come after the helper stored it.
      for (const kind of Object.keys(TASKS) as TaskKind[]) this.services[`${kind}-${slot}`].node.addDependency(props.defaultPresentation.resource);
    }
    nagAcknowledge(this, 'AwsSolutions-ECS2', 'Only configuration that is not secret is set as environment (the slot\'s name, switches, addresses on lo); every secret comes from Secrets Manager through ECS secrets.');
  }

  /**
   * What each container runs: the image's own entry point, our arguments, our environment, secrets from Secrets Manager.
   * One source for both platforms: S is ecs.Secret here and the secret's name in the pod of platform eks (k8s-slots.ts).
   */
  static containers<S>(recording: boolean, domain: string, turnHost: string, s: Record<SlotSecret, S>,
    presentation: { readonly sha256: string; readonly bytes: number }, handoffStage?: string, collaboraUrl?: string): Record<ContainerName, ContainerSpec<S>> {
    return {
      // Puts 10.7.7.0/24 on lo; ip addr replace ends with 0 also when the address is there already.
      'init-lo': { memoryMiB: 16, command: ['ip', 'addr', 'replace', LOOPBACK.cidr, 'dev', 'lo'] },
      'wait-for-base': { memoryMiB: 16, entryPoint: START_WAIT_ENTRY_POINT },
      'default-presentation': {
        memoryMiB: 16,
        entryPoint: ['/bin/sh', '-c', defaultPresentationStart(presentation.sha256, presentation.bytes)],
        secrets: { DEFAULT_PRESENTATION: s.defaultPresentation },
      },
      // The bus (landing S1-02): Valkey, under the image key and container name redis that the BigBlueButton images
      // address. No password: bound to an address on lo only, which no other host can reach. AOF in /data (host path
      // /var/lib/bbb/redis, host-files.json), fsync once a second: a container restart or a new task on the same host
      // reads the recording events and queues back; a replaced host loses them. The image's entry point gives /data to
      // its user valkey and drops root only for a command that starts with valkey-server.
      redis: {
        memoryMiB: 128,
        command: ['valkey-server', '--bind', LOOPBACK.redis, '--protected-mode', 'no', '--dir', '/data', '--appendonly', 'yes'],
        healthCheck: ['CMD', 'valkey-cli', '-h', LOOPBACK.redis, 'ping'],
      },
      postgres: {
        memoryMiB: 256,
        // Landing F13 (stage proof PE2d, finding F10): no statement text in the log after an error. With the default
        // ERROR, a query cancelled at a meeting's end was logged whole (a Hasura subscription over sessionToken).
        // Landing F16 (stage proof PE2f, note N1): log_error_verbosity terse, so an error writes no DETAIL, HINT, QUERY
        // or CONTEXT line; on PE2f a duplicate key wrote its key value in clear in the DETAIL line.
        command: ['postgres', '-c', `listen_addresses=${LOOPBACK.postgres}`, '-c', 'log_min_error_statement=panic', '-c', 'log_error_verbosity=terse'],
        environment: { POSTGRES_USER: 'postgres' },
        secrets: { POSTGRES_PASSWORD: s.postgres },
        healthCheck: ['CMD', 'pg_isready', '-h', LOOPBACK.postgres, '-U', 'postgres'],
      },
      caddy: { memoryMiB: 64 },
      nginx: { memoryMiB: 128, tmpfs: ['/tmp'] },
      livekit: {
        memoryMiB: 512,
        entryPoint: LIVEKIT_ENTRY_POINT,
        command: ['--config', '/etc/livekit/livekit.yaml'],
        secrets: { LIVEKIT_KEYS: s.livekitKeys },
        // FIFO scheduling and raised limits for the media threads (U-K 4.2).
        capabilities: [ecs.Capability.SYS_NICE, ecs.Capability.SYS_RESOURCE],
        waitsFor: ['redis'],
      },
      'shared-notes': { memoryMiB: 256, secrets: { POSTGRES_PASSWORD: s.postgres }, waitsFor: ['redis', 'postgres'] },
      'export-annotations': { memoryMiB: 256, environment: { NODE_OPTIONS: EXPORT_ANNOTATIONS_NODE_OPTIONS }, tmpfs: ['/tmp'], waitsFor: ['redis'] },
      // HANDOFF_STAGE only with recording.offHost: the dimension Stage of the hand-off's failure line (landing S1-06f).
      // Landing F15: the watched directories first (RECORDINGS_START).
      recordings: { memoryMiB: 1024, entryPoint: RECORDINGS_ENTRY_POINT, environment: { DOMAIN: domain, ...(handoffStage === undefined ? {} : { HANDOFF_STAGE: handoffStage }) }, secrets: { SHARED_SECRET: s.bbb }, tmpfs: ['/var/log/bigbluebutton', '/tmp'], waitsFor: ['redis'] },
      'webrtc-recorder': {
        memoryMiB: 256,
        environment: { BBBRECORDER_LIVEKIT_APIKEY: 'bbb', BBBRECORDER_LIVEKIT_HOST: `ws://${LOOPBACK.hostGateway}:7880`, BBBRECORDER_LOG_LEVEL: 'info' },
        secrets: { BBBRECORDER_LIVEKIT_APISECRET: s.livekit },
        waitsFor: ['redis'],
      },
      'bbb-web': {
        // The image fixes the heap at 384 MiB (-Xms384m -Xmx384m in its entrypoint.sh); heap pages, metaspace, code cache
        // and threads come on top: 723 MiB on test1 without a meeting (landing RC2A). A soft limit with room above that.
        memoryMiB: 1024,
        // collabora.enabled: our own office conversion (BBB_WEB_START) and the address it calls; without it the image's.
        ...(collaboraUrl === undefined ? {} : { entryPoint: BBB_WEB_ENTRY_POINT }),
        // Every variable its templates read is set, so none renders as "<no value>". TURN: our own turn-stun-servers.xml
        // (assets/bbb-host) names TURN_HOST; the image's template would name the slot itself, which points to the ALB.
        // STUN: our own coturn too, so no third party learns a participant's address; '' without TURN.
        environment: {
          DOMAIN: domain,
          ENABLE_RECORDING: String(recording),
          ENABLE_LEARNING_DASHBOARD: 'true',
          IGNORE_TLS_CERT_ERRORS: 'false',
          STUN_SERVER: turnHost ? `stun:${turnHost}:${PORTS.turn}` : '',
          TURN_HOST: turnHost,
          WELCOME_MESSAGE: '',
          WELCOME_FOOTER: '',
          DEFAULT_DIAL_ACCESS_NUMBER: '',
          SPRING_APPLICATION_JSON: BBB_WEB_LOG_LEVELS,
          ...(collaboraUrl === undefined ? {} : { COLLABORA_URL: collaboraUrl }),
        },
        secrets: { SHARED_SECRET: s.bbb, TURN_SECRET: s.turn },
      },
      'apps-akka': { memoryMiB: 1024, environment: { DOMAIN: domain, JAVA_OPTS: APPS_AKKA_JAVA_OPTS }, secrets: { SHARED_SECRET: s.bbb, POSTGRES_PASSWORD: s.postgres } },
      // The Hasura admin secret replaces the image's fixed default; Hasura's own CLI talks to it on localhost.
      'graphql-server': { memoryMiB: 512, environment: { POSTGRES_USER: 'postgres' }, secrets: { POSTGRES_PASSWORD: s.postgres, HASURA_GRAPHQL_ADMIN_SECRET: s.hasura } },
      'graphql-middleware': { memoryMiB: 256 },
      'graphql-actions': { memoryMiB: 256 },
      // mediasoup and FreeSWITCH off: LiveKit carries all media.
      'webrtc-sfu': { memoryMiB: 512, environment: { MEDIA_SERVER_ADAPTERS: '[]' }, secrets: { LIVEKIT_SECRET: s.livekit } },
    };
  }

  /**
   * The task role and the execution role of one task kind: the execution role pulls only this kind's images; the base
   * task role may mount only the recording spool access point, and only when recording is on; with recording.offHost
   * also the hand-off access point, in a statement of its own.
   */
  private taskRoles(config: Config, registry: RegistryStack, cluster: ClusterStack, data: DataStack, kind: TaskKind, names: readonly ContainerName[]) {
    const stack = Stack.of(this);
    const scope = new Construct(this, `Roles-${kind}`);
    const taskRole = new iam.Role(scope, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': stack.account } } }),
      description: `${PROJECT_TAG} ${config.stage}: bbb-${kind} tasks of ${this.generation}`,
    });
    if (names.includes('recordings')) {
      taskRole.addToPolicy(new iam.PolicyStatement({
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [data.fileSystem.fileSystemArn],
        conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': data.accessPoints.spool.accessPointArn } },
      }));
      if (data.accessPoints.handoff) {
        taskRole.addToPolicy(new iam.PolicyStatement({
          actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
          resources: [data.fileSystem.fileSystemArn],
          conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': data.accessPoints.handoff.accessPointArn } },
        }));
      }
    }
    if (config.debugAccess) {
      nagAcknowledge(taskRole, 'AwsSolutions-IAM5[Resource::*]',
        `debugAccess is true for stage ${config.stage}: ECS Exec needs the ssmmessages channel actions, which have no resource-level permission.`);
    }
    const images = [...new Set(names.map((n) => CONTAINER_IMAGES[n]))];
    return { taskRole, executionRole: cluster.executionRole(scope, 'ExecutionRole', registry, images, this.images) };
  }

  /** One task definition in host network mode and its daemon service on the slot's instance. */
  private daemon(scope: Construct, ctx: {
    config: Config; registry: RegistryStack; data: DataStack; cluster: ClusterStack; kind: TaskKind; slot: string;
    names: readonly ContainerName[]; specs: Record<ContainerName, ContainerSpec>; layout: ReturnType<typeof loadHostLayout>;
    logGroup: ReturnType<ClusterStack['logGroup']>; roles: { taskRole: iam.Role; executionRole: iam.Role };
  }): ecs.Ec2Service {
    const { config, registry, data, cluster, kind, slot, names, specs, layout, logGroup, roles } = ctx;
    if (names.length > MAX_CONTAINERS) throw new Error(`${kind}-${slot} has ${names.length} containers; ECS allows ${MAX_CONTAINERS}`);
    const own = new Construct(scope, kind);
    const taskDefinition = new ecs.Ec2TaskDefinition(own, 'TaskDefinition', {
      family: `bbb-${config.stage}-${kind}-${slot}`,
      networkMode: ecs.NetworkMode.HOST,
      executionRole: roles.executionRole,
      taskRole: roles.taskRole,
    });

    const volumes = new Map<string, string>();
    const volume = (hostPath: string): string => {
      if (!volumes.has(hostPath)) {
        const name = `host${hostPath.replace(/[^a-zA-Z0-9]+/g, '-')}`;
        taskDefinition.addVolume({ name, host: { sourcePath: hostPath } });
        volumes.set(hostPath, name);
      }
      return volumes.get(hostPath)!;
    };

    const init = names[0];
    const containers: Partial<Record<ContainerName, ecs.ContainerDefinition>> = {};
    for (const name of names) {
      const spec = specs[name];
      const oneOff = ONE_OFF.includes(name);
      const linuxParameters = new ecs.LinuxParameters(own, `LinuxParameters-${name}`, { initProcessEnabled: !oneOff });
      if (name === init) {
        linuxParameters.dropCapabilities(ecs.Capability.ALL);
        linuxParameters.addCapabilities(ecs.Capability.NET_ADMIN);
      } else if (oneOff) {
        // A TCP connect needs no capability.
        linuxParameters.dropCapabilities(ecs.Capability.ALL);
      } else {
        // In the host's network namespace NET_RAW would let a container read lo and eth0 (AF_PACKET): Redis, PostgreSQL
        // and the ECS agent's credential replies. No image here opens raw sockets; Docker's other
        // default capabilities stay, because the images' entry points switch users and own their files.
        linuxParameters.dropCapabilities(ecs.Capability.NET_RAW);
      }
      if (spec.capabilities) linuxParameters.addCapabilities(...spec.capabilities);
      for (const containerPath of spec.tmpfs ?? []) linuxParameters.addTmpfs({ containerPath, size: 256 });
      const container = taskDefinition.addContainer(name, {
        containerName: name,
        image: ecs.ContainerImage.fromRegistry(registry.image(CONTAINER_IMAGES[name], this.images)),
        memoryReservationMiB: spec.memoryMiB,
        // The one-off containers run once and end; every other container is the host's service and restarts in place.
        essential: !oneOff,
        enableRestartPolicy: oneOff ? undefined : true,
        restartAttemptPeriod: oneOff ? undefined : Duration.seconds(60),
        readonlyRootFilesystem: name === 'wait-for-base' || name === 'default-presentation' ? true : undefined,
        entryPoint: spec.entryPoint,
        command: spec.command,
        environment: spec.environment,
        secrets: spec.secrets,
        extraHosts: { ...EXTRA_HOSTS },
        linuxParameters,
        healthCheck: spec.healthCheck
          ? { command: spec.healthCheck, interval: Duration.seconds(10), timeout: Duration.seconds(5), retries: 6, startPeriod: Duration.seconds(30) }
          : undefined,
        logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: slot, ...LOG_MODE }),
      });
      containers[name] = container;
      for (const m of layout.mounts.filter((x) => x.containers.includes(name))) {
        container.addMountPoints({ sourceVolume: volume(m.host), containerPath: m.path, readOnly: m.readOnly === true });
      }
    }
    for (const name of names.slice(1)) {
      containers[name]!.addContainerDependencies({ container: containers[init]!, condition: ecs.ContainerDependencyCondition.SUCCESS });
      // The meet task's services start only after the start wait saw the base task's redis and postgres.
      if (containers['wait-for-base'] && !ONE_OFF.includes(name)) {
        containers[name]!.addContainerDependencies({ container: containers['wait-for-base'], condition: ecs.ContainerDependencyCondition.SUCCESS });
      }
      for (const other of specs[name].waitsFor ?? []) {
        if (containers[other]) containers[name]!.addContainerDependencies({ container: containers[other]!, condition: ecs.ContainerDependencyCondition.HEALTHY });
      }
    }
    // bbb-web loads the default presentation at each meeting start: it starts after default-presentation ended, also
    // when that failed (DEFAULT_PRESENTATION_START).
    if (containers['default-presentation'] && containers['bbb-web']) {
      containers['bbb-web'].addContainerDependencies({ container: containers['default-presentation'], condition: ecs.ContainerDependencyCondition.COMPLETE });
    }

    // The recording chain hands published recordings to Scalelite through the spool access point (TLS, IAM).
    if (containers.recordings) {
      taskDefinition.addVolume({
        name: 'spool',
        efsVolumeConfiguration: {
          fileSystemId: data.fileSystem.fileSystemId,
          transitEncryption: 'ENABLED',
          authorizationConfig: { accessPointId: data.accessPoints.spool.accessPointId, iam: 'ENABLED' },
        },
      });
      containers.recordings.addMountPoints({ sourceVolume: 'spool', containerPath: '/mnt/spool', readOnly: false });
      // recording.offHost: recording-handoff.rb copies each archived recording to the hand-off access point (TLS, IAM).
      if (data.accessPoints.handoff) {
        taskDefinition.addVolume({
          name: 'handoff',
          efsVolumeConfiguration: {
            fileSystemId: data.fileSystem.fileSystemId,
            transitEncryption: 'ENABLED',
            authorizationConfig: { accessPointId: data.accessPoints.handoff.accessPointId, iam: 'ENABLED' },
          },
        });
        containers.recordings.addMountPoints({ sourceVolume: 'handoff', containerPath: HANDOFF_MOUNT, readOnly: false });
      }
    }

    const service = new ecs.Ec2Service(own, 'Service', {
      cluster: cluster.cluster,
      taskDefinition,
      daemon: true,
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      placementConstraints: [ecs.PlacementConstraint.memberOf(`attribute:${SLOT_ATTRIBUTE} == ${slot}`)],
      enableExecuteCommand: config.debugAccess,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
      enableECSManagedTags: true,
    });
    // A generation's services are created once and never updated (generations.lock.json); with the host's tasks
    // restarting in place there is no rollout a circuit breaker could stop.
    Annotations.of(service).acknowledgeWarning('@aws-cdk/aws-ecs:shouldUseCircuitBreaker',
      'A daemon service of an immutable generation: created once, never rolled out again.');
    return service;
  }
}
