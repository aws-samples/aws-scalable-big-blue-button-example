import * as fs from 'node:fs';
import * as path from 'node:path';
import Ajv2020, { ErrorObject } from 'ajv/dist/2020';
import { GENERATIONS_LOCK, loadGenerationsLock } from './generation-lock';

/**
 * The deployment configuration: one JSON file per stage at repository level, config/<stage>.json,
 * chosen with `-c config=<stage>`. The CDK app and the Terraform version share it and its schema,
 * config/schema.json. Only config/example.json is committed; it holds documentation values.
 * The file is checked at synth time without any AWS call or lookup; every problem is reported at once.
 */

export const PROJECT_TAG = 'scalable-bigbluebutton';
export const CONFIG_DIR = path.join(__dirname, '..', '..', 'config');

/** A generation that drains beside bbb.generation during a version change. */
export interface RetiringGeneration {
  readonly generation: string;
  /** The bbb.recording it was deployed with: it reaches its task definitions, so it stays with the generation. */
  readonly recording: boolean;
}

export interface BbbConfig {
  readonly generation: string;
  /** Absent or empty: only bbb.generation. At most one entry, another generation than bbb.generation. */
  readonly retiring?: readonly RetiringGeneration[];
  readonly instanceType: string;
  readonly minHosts: number;
  readonly maxHosts: number;
  readonly warmPool: number;
  readonly recording: boolean;
  /** Days after a recording's end until the nightly retention run deletes it. */
  readonly recordingRetentionDays: number;
  /** The most recordings one retention run deletes; more due: none deleted, a mail. 0: report only. */
  readonly recordingRetentionMaxPerRun: number;
  /** The operator confirms that no recording is stored any more (cdk/README.md, Turning recording off). Absent: false. */
  readonly recordingsDeleted?: boolean;
}

/**
 * Whether any deployed generation records, the active one (bbb.recording) or the one that drains (its
 * entry in bbb.retiring). Each generation's own tasks follow its own value (MediaStack), never this. Terraform: output
 * recording_anywhere of terraform/modules/config; tools/config-parity.mjs compares the two.
 */
export function recordingAnywhere(bbb: Pick<BbbConfig, 'recording' | 'retiring'>): boolean {
  return bbb.recording || (bbb.retiring ?? []).some((r) => r.recording);
}

/**
 * Whether the recording parts outside the hosts exist. They follow this, not bbb.recording and not
 * recordingAnywhere alone: Scalelite's RECORDING_DISABLED, the retention run with its probe, schedule and alarms, the
 * recording files function with its access point and security group. They stay while a generation records, and after
 * that until the operator sets bbb.recordingsDeleted, so that recordings stored before recording was turned off stay
 * reachable in Greenlight and are deleted after bbb.recordingRetentionDays (cdk/README.md, Turning recording off).
 * A stage that never recorded has them too until it sets the field. Terraform: output recording_services of
 * terraform/modules/config; tools/config-parity.mjs compares the two.
 */
export function recordingServices(bbb: Pick<BbbConfig, 'recording' | 'retiring' | 'recordingsDeleted'>): boolean {
  return recordingAnywhere(bbb) || !bbb.recordingsDeleted;
}

/** The shape config/schema.json describes, plus the stage; the schema's descriptions explain each field. */
export interface Config {
  /** The config file's name; used in stack names and as the `stage` tag. */
  readonly stage: string;
  readonly account: string;
  readonly region: string;
  readonly domain: string;
  readonly hostedZoneId: string;
  readonly adminEmail: string;
  readonly retainData: boolean;
  readonly allowedIngressCidrs: readonly string[];
  readonly vpcCidr: string;
  /** Absent: false. One VPC Block Public Access exclusion per public subnet (network-stack.ts). */
  readonly vpcBlockPublicAccessExclusion?: boolean;
  readonly aurora: {
    readonly minCapacity: number;
    readonly maxCapacity: number;
    /** Absent: 0. A new value gives the Greenlight and Scalelite database users new passwords at the next deploy. */
    readonly passwordRotation?: number;
  };
  readonly cacheNodeType: string;
  readonly backupRetentionDays: number;
  readonly bbb: BbbConfig;
  readonly turn: {
    readonly instanceType: string;
    readonly hosts: number;
    readonly label: string;
    readonly relayPorts: { readonly from: number; readonly to: number };
    /** Absent: OWN_HOSTS_MAX_ENTRIES (ownHostsMaxEntries). The size of the prefix list bbb-<stage>-own-hosts. */
    readonly ownHostsMaxEntries?: number;
  };
  readonly controller: 'lambda';
  /** Absent: ecs (platformOf). eks is built only up to its Cluster layer, behind the preview switch (notBuiltYet). */
  readonly platform?: 'ecs' | 'eks';
  /** Set exactly with platform eks; config/schema.json describes each field. */
  readonly eks?: {
    readonly kubernetesVersion: '1.36' | '1.37';
    readonly frontendInstanceTypes: readonly string[];
    readonly nodeMaxAgeHours: number;
    readonly forcedDrainHours: number;
    /** Absent: no person has access to the cluster's Kubernetes API (eks-cluster-stack.ts, access entries). */
    readonly adminRoleArn?: string;
  };
  /**
   * The full type is ScalerConfig in automation/src/scaler-types.ts. The CDK app checks the schedule, reads
   * drainNotifyHours for an alarm, and hands the whole block to the scaler function (SCALER_PARAMS).
   */
  readonly scaler: {
    readonly drainNotifyHours: number;
    readonly minHostsSchedule: {
      readonly timeZone: string;
      readonly windows: readonly { readonly fromHour: number; readonly toHour: number; readonly minHosts: number }[];
    };
  };
  /** The address the scaler's notification topic mails (long meetings, alarms). */
  readonly alertEmail: string;
  /**
   * Absent: no host is replaced for its age. The full type is MaintenanceConfig in automation/src/scaler-types.ts; the
   * CDK app checks the time zone and the windows and hands the block to the scaler function (SCALER_PARAMS).
   */
  readonly maintenance?: {
    readonly timeZone: string;
    readonly windows: readonly { readonly days: readonly string[]; readonly fromHour: number; readonly toHour: number }[];
    readonly hostMaxAgeHours: number;
    /** Posted into the meetings of a host closed for its age (M02); the scaler's probe allows only this text. */
    readonly chatMessage?: string;
  };
  readonly greenlight: {
    readonly registration: 'invite' | 'approval' | 'open';
    readonly recordingDefault: 'unpublished' | 'published' | 'protected';
    /** Greenlight's BrandingImage site setting. Absent: DEMO_LOGO of frontend-stack.ts. */
    readonly brandingImage?: string;
  };
  readonly cacheAzMode: 'single-az' | 'cross-az';
  readonly waf: boolean;
  readonly albAccessLogs: boolean;
  readonly debugAccess: boolean;
  /** Absent: false (hostMetricsOn). The CloudWatch agent on the slot and TURN hosts (assets/host-metrics). */
  readonly hostMetrics?: boolean;
  /** Absent: offHost false (recordingOffHost). worker: the recording worker's task size (recordingWorker). */
  readonly recording?: { readonly offHost: boolean; readonly worker?: RecordingWorkerSize; readonly handoffHoldMin?: number };
  /** Absent: enabled false (collaboraOn). The office conversion service (cdk/lib/collabora-service.ts, landing S1-04). */
  readonly collabora?: { readonly enabled: boolean; readonly desiredCount?: number };
  readonly logRetentionDays: number;
  /** Absent or empty: the Docker Hub images are pulled directly from Docker Hub (RegistryStack). */
  readonly dockerHubCredentialArn?: string;
  readonly tags: { readonly owner: string };
}

export class ConfigError extends Error {}

const STAGE = /^[a-z][a-z0-9-]{0,19}$/;
const STAGE_HINT = 'must be lower-case letters, digits and hyphens, starting with a letter, at most 20 characters';
/** Graviton families carry a g after the generation digit (c6g, c7gn, m6gd, t4g). */
const ARM_FAMILY = /^[a-z]+\d+[a-z]*g[a-z]*\./;

const validate = new Ajv2020({ allErrors: true, verbose: true, strict: true }).compile(
  JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'schema.json'), 'utf8')),
);

/** "/bbb/minHosts" -> "bbb.minHosts", "/allowedIngressCidrs/0" -> "allowedIngressCidrs[0]". */
function where(pointer: string): string {
  const at = pointer.split('/').slice(1).map((p) => (/^\d+$/.test(p) ? `[${p}]` : `.${p}`)).join('').replace(/^\./, '');
  return at === '' ? 'config' : at;
}

function describe(e: ErrorObject): string {
  const at = where(e.instancePath);
  if (e.keyword === 'required') return `${at === 'config' ? '' : `${at}.`}${e.params.missingProperty} is missing`;
  if (e.keyword === 'additionalProperties') return `${at === 'config' ? '' : `${at}.`}${e.params.additionalProperty} is not a known setting`;
  const hint = (e.parentSchema as { description?: string } | undefined)?.description;
  const got = `got ${JSON.stringify(e.data)}`;
  if (e.keyword === 'enum') return `${at} must be one of ${e.params.allowedValues.map((v: unknown) => JSON.stringify(v)).join(', ')}, ${got}`;
  if ((e.keyword === 'pattern' || e.keyword === 'const') && hint) return `${at} must be ${hint}, ${got}`;
  return `${at} ${e.message}${hint ? ` (${hint})` : ''}, ${got}`;
}

/** The first address and the size of an IPv4 CIDR the schema has already accepted. */
function range(cidr: string): { first: number; size: number } {
  const [address, bits] = cidr.split('/');
  return { first: address.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0), size: 2 ** (32 - Number(bits)) };
}

/** Returns why `cidr` (already a valid IPv4 CIDR by the schema) has host bits set, or undefined. */
export function hostBitsProblem(cidr: string): string | undefined {
  const { first, size } = range(cidr);
  return first % size === 0 ? undefined : 'has host bits set (the address is not the first of its network)';
}

/** DNS labels below `domain` that other parts use (frontend-stack.ts HOST_NAMES and BBB_HOSTS_LABEL, collabora-service.ts COLLABORA_LABEL); TURN takes none of them. */
export const RESERVED_LABELS = ['conference', 'scalelite', 'bbb', 'collabora'] as const;

/** The Docker bridge network whose addresses are built into the BigBlueButton images. */
export const IMAGE_BRIDGE_CIDR = '10.7.7.0/24';

/** True when two IPv4 CIDRs share an address. */
export function overlaps(a: string, b: string): boolean {
  const x = range(a);
  const y = range(b);
  return x.first < y.first + y.size && y.first < x.first + x.size;
}

/**
 * A time zone the scaler can use: the test the scaler makes at run time (automation/src/decide.ts), so aliases such
 * as Europe/Kyiv and Asia/Kolkata pass, which Intl.supportedValuesOf('timeZone') does not list, and UTC. Node.js
 * ignores the case of the name. terraform/modules/config/time-zones.json is this rule as a list (tools/time-zones.mjs).
 */
export function knownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The problem of a generation without a hash in generations.lock.json (checked for every stage). */
const NOT_LOCKED = 'is not in generations.lock.json: a generation gets its hash there before it is deployed (cdk/test/generation-freeze.test.ts)';

/** config.platform; absent: ecs. Terraform: local.platform of terraform/modules/config. */
export function platformOf(config: Pick<Config, 'platform'>): 'ecs' | 'eks' {
  return config.platform ?? 'ecs';
}

/** config.hostMetrics; absent: false. Terraform: local.host_metrics of terraform/modules/media. */
export function hostMetricsOn(config: Pick<Config, 'hostMetrics'>): boolean {
  return config.hostMetrics === true;
}

/**
 * recording.offHost; absent: false (landing S1-06b). The recording chain of a slot host ends after sanity and hands
 * raw/<id> to the EFS access point /handoff (assets/bbb-host/recording-handoff.rb). Terraform: local.off_host of
 * terraform/modules/media and terraform/modules/data.
 */
export function recordingOffHost(config: Pick<Config, 'recording'>): boolean {
  return config.recording?.offHost === true;
}

/** One recording worker task on Fargate (landing S1-06c): CPU units, memory in MiB, ephemeral storage in GiB. */
export interface RecordingWorkerSize {
  readonly cpu: 1024 | 2048 | 4096;
  readonly memoryMiB: number;
  readonly storageGiB: number;
}
/** recording.worker when it is absent: 2 vCPU and 4 GiB as an estimate (S1-06a), 50 GiB for the raw and the processed recording. */
export const RECORDING_WORKER_DEFAULT: RecordingWorkerSize = { cpu: 2048, memoryMiB: 4096, storageGiB: 50 };
/** recording.worker, absent RECORDING_WORKER_DEFAULT. Terraform: local.worker of terraform/modules/media. */
export function recordingWorker(config: Pick<Config, 'recording'>): RecordingWorkerSize {
  return config.recording?.worker ?? RECORDING_WORKER_DEFAULT;
}

/**
 * collabora.enabled; absent: false (landing S1-04). The Collabora service, its groups and its image repository, and
 * bbb-web's own conversion on the slot hosts. Terraform: local.collabora of terraform/modules/network, media and the
 * root module.
 */
export function collaboraOn(config: Pick<Config, 'collabora'>): boolean {
  return config.collabora?.enabled === true;
}
/** The size of one Collabora task (owner decision 2026-12-02): 1 vCPU, 2 GiB, about 41 USD a month in eu-central-1. */
export const COLLABORA_TASK = { cpu: 1024, memoryMiB: 2048 } as const;
/** collabora.desiredCount, absent 1. Terraform: local.collabora_count of terraform/modules/media. */
export function collaboraCount(config: Pick<Config, 'collabora'>): number {
  return config.collabora?.desiredCount ?? 1;
}

/** recording.handoffHoldMin when it is absent (landing S1-06d): an hour for archive, sanity and the copy (an estimate,
 *  REC-1 measures it). */
export const RECORDING_HOLD_DEFAULT_MIN = 60;
/** The scaler's recordingHoldMin: only with recording.offHost, absent RECORDING_HOLD_DEFAULT_MIN; undefined without the
 *  flag. Terraform: local.recording_hold_min of terraform/modules/scaler. */
export function recordingHoldMin(config: Pick<Config, 'recording'>): number | undefined {
  return recordingOffHost(config) ? config.recording?.handoffHoldMin ?? RECORDING_HOLD_DEFAULT_MIN : undefined;
}

/**
 * The size of the prefix list bbb-<stage>-own-hosts when turn.ownHostsMaxEntries is absent (landing S1-05b): 8 + 8 slot
 * hosts during a generation change, up to 9 TURN hosts (8 and one more in an instance refresh), and room for a
 * replacement beside a host in its termination hook. Terraform: local.own_hosts_max_entries of terraform/modules/network.
 */
export const OWN_HOSTS_MAX_ENTRIES = 32;
export function ownHostsMaxEntries(config: Pick<Config, 'turn'>): number {
  return config.turn.ownHostsMaxEntries ?? OWN_HOSTS_MAX_ENTRIES;
}

/** Sizes EKS Auto Mode does not launch ("Instance size is not nano, micro or small", Auto Mode managed instances). */
const AUTO_MODE_SMALL = /\.(nano|micro|small)$/;
/** The longest a node runs on EKS Auto Mode: 21 days. */
const AUTO_MODE_MAX_NODE_HOURS = 504;
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/**
 * The longest run of hours of the week, read in maintenance.timeZone and over the end of the week, that no maintenance
 * window covers; 168 when none covers an hour. Terraform: local.maintenance_gap of terraform/modules/config.
 * shortcut: it counts local hours of a 168-hour week, so in the week a daylight saving change falls in the real gap is
 * one hour longer or shorter (Europe/Berlin, window Saturday 2-5: 166 real hours from 2026-10-24 05:00 instead of 165),
 * and a window of only the hour that the spring change skips does not happen that week; eks.forcedDrainHours (at
 * least 1) covers that hour. automation/src/decide.ts says the same of the scaler. Upgrade to real time stamps if a
 * stage needs the bound exact to the hour.
 */
export function maintenanceGapHours(windows: NonNullable<Config['maintenance']>['windows']): number {
  const covered = Array.from({ length: 168 }, (_, i) =>
    windows.some((w) => w.days.includes(WEEKDAYS[Math.floor(i / 24)]) && w.fromHour <= i % 24 && i % 24 < w.toHour));
  const hours = covered.flatMap((c, i) => (c ? [i] : []));
  if (hours.length === 0) return 168;
  return Math.max(...covered.map((_, h) => Math.min(...hours.map((c) => (c - h + 168) % 168))));
}

/**
 * Size medium outside the burstable t family: 1 vCPU (c7a.medium, m7a.medium, r7a.medium, c8a.medium and the Graviton
 * types; t2, t3, t3a and t4g have 2 at medium). Auto Mode launches only types with "More than 1 CPU" (Auto Mode managed
 * instances, read 2026-12-03), so the design's c7a.medium for TURN (eks-design.md 1) would never start (landing E08, O-6).
 */
const AUTO_MODE_ONE_CPU = /^[a-su-z][a-z0-9-]*\.medium$/;

/** Why one node type cannot serve on EKS Auto Mode, or undefined. */
function autoModeSizeProblem(at: string, type: string): string | undefined {
  if (AUTO_MODE_ONE_CPU.test(type)) return `${at} ${type} has 1 vCPU (size medium outside the t family), and EKS Auto Mode launches only types with more than 1 CPU; choose large or larger, or a t type such as t3a.medium`;
  return AUTO_MODE_SMALL.test(type) ? `${at} ${type} is of size nano, micro or small, which EKS Auto Mode does not launch; choose medium or larger` : undefined;
}

/**
 * The refusal of a configuration that is valid but names a part not built yet: platform eks (recording.offHost with
 * it as well, since eks comes first); undefined otherwise. recording.offHost on ecs is built since landing S1-06c.
 * buildApp() throws it before any stack, terraform/modules/config refuses its output config with the same words.
 * `eksPreview` (CDK context eksPreview, Terraform variable eks_preview): platform eks builds its seven layers with
 * their alarms and dashboard (landings E02 to E09b), without the office conversion, the recording worker and the
 * recording retention run. Stage proofs PE1e (CDK app) and PE2 to PE2g (Terraform form) ran it on EKS Auto Mode; not
 * measured there: Karpenter's own expiry path and the scaler with a meeting still open at the node's deadline. A
 * customer could take such a stage for a finished conference system, so only the switch builds it. Landing E10
 * removes the guard.
 */
export function notBuiltYet(config: Pick<Config, 'stage' | 'platform'>, eksPreview = false): string | undefined {
  if (platformOf(config) === 'eks' && !eksPreview) return `config/${config.stage}.json: ${EKS_NOT_BUILT}`;
  return undefined;
}
/** The words of the refusal after the file name; terraform/modules/config/outputs.tf has the same. */
export const EKS_NOT_BUILT = 'platform eks is not built yet: landings E02 to E09b build its Network, Data, Registry, Cluster, Frontend, Media and Scaler layers '
  + 'with their alarms only as a preview (without office conversion, recording worker and retention run; run on EKS Auto Mode in stage proofs PE1e and PE2 to PE2g, '
  + 'where Karpenter\'s own expiry path and the scaler with a meeting still open at the node\'s deadline were not measured), with cdk -c eksPreview=true or terraform -var eks_preview=true, '
  + 'and landing E10 removes this guard; set platform ecs or leave it out';

/** Why platform eks refuses recording.offHost (landing F11); terraform/modules/config/main.tf has the same words. */
export const EKS_NO_RECORDING_WORKER = 'platform eks has no recording worker yet, so no recording a host hands off would be processed or published; leave recording out or set offHost false';

/**
 * Checks the parsed content of config/<stage>.json; throws one ConfigError that lists every problem. `generations`: the
 * names in generations.lock.json; a test that builds another generation passes its own.
 */
export function parseConfig(stage: string, raw: unknown, generations: readonly string[] = Object.keys(loadGenerationsLock())): Config {
  const errors: string[] = [];
  if (!STAGE.test(stage)) errors.push(`config name ${STAGE_HINT}`);
  if (!validate(raw)) {
    errors.push(...(validate.errors ?? []).map(describe));
  } else {
    // What the schema cannot express; checked only on a file of the right shape.
    const c = raw as Omit<Config, 'stage'>;
    c.allowedIngressCidrs.forEach((cidr, i) => {
      const problem = hostBitsProblem(cidr);
      if (problem) errors.push(`allowedIngressCidrs[${i}] ${JSON.stringify(cidr)} ${problem}`);
    });
    const vpcProblem = hostBitsProblem(c.vpcCidr);
    if (vpcProblem) errors.push(`vpcCidr ${JSON.stringify(c.vpcCidr)} ${vpcProblem}`);
    if (overlaps(c.vpcCidr, IMAGE_BRIDGE_CIDR)) {
      errors.push(`vpcCidr ${c.vpcCidr} contains ${IMAGE_BRIDGE_CIDR}, the addresses built into the BigBlueButton images; choose another range like 10.20.0.0/16`);
    }
    if (c.aurora.maxCapacity < c.aurora.minCapacity) errors.push('aurora.maxCapacity must not be below aurora.minCapacity');
    // Fargate's CPU and memory pairs (1024: 2-8 GiB, 2048: 4-16 GiB, 4096: 8-30 GiB, 1 GiB steps); the schema has the steps and 30 GiB.
    const w = c.recording?.worker;
    if (w && (w.memoryMiB < 2 * w.cpu || w.memoryMiB > 8 * w.cpu)) {
      errors.push(`recording.worker.memoryMiB must be from 2 to 8 times recording.worker.cpu (Fargate), from ${2 * w.cpu} to ${Math.min(8 * w.cpu, 30720)} for cpu ${w.cpu}, got ${w.memoryMiB}`);
    }
    if (ARM_FAMILY.test(c.bbb.instanceType)) {
      errors.push(`bbb.instanceType ${c.bbb.instanceType} is an arm64 (Graviton) type; the BigBlueButton images run on x86_64 only`);
    }
    if (ARM_FAMILY.test(c.turn.instanceType)) {
      errors.push(`turn.instanceType ${c.turn.instanceType} is an arm64 (Graviton) type; the TURN hosts boot the x86_64 ECS-optimized AMI`);
    }
    if (c.turn.relayPorts.to < c.turn.relayPorts.from) errors.push('turn.relayPorts.to must not be below turn.relayPorts.from');
    if ((RESERVED_LABELS as readonly string[]).includes(c.turn.label)) errors.push(`turn.label ${JSON.stringify(c.turn.label)} is taken; choose another, like turn`);
    if (c.bbb.maxHosts < c.bbb.minHosts) errors.push('bbb.maxHosts must not be below bbb.minHosts');
    if (c.bbb.warmPool > c.bbb.maxHosts) errors.push('bbb.warmPool must not be above bbb.maxHosts');
    if (!generations.includes(c.bbb.generation)) errors.push(`bbb.generation ${JSON.stringify(c.bbb.generation)} ${NOT_LOCKED}`);
    (c.bbb.retiring ?? []).forEach((r, i) => {
      if (r.generation === c.bbb.generation) errors.push(`bbb.retiring[${i}].generation must not be bbb.generation (${c.bbb.generation}): the generation that drains is another one`);
      else if (!generations.includes(r.generation)) errors.push(`bbb.retiring[${i}].generation ${JSON.stringify(r.generation)} ${NOT_LOCKED}`);
    });
    const schedule = c.scaler.minHostsSchedule;
    if (!knownTimeZone(schedule.timeZone)) {
      errors.push(`scaler.minHostsSchedule.timeZone ${JSON.stringify(schedule.timeZone)} is not a time zone this runtime knows, like Europe/Berlin`);
    }
    schedule.windows.forEach((w, i) => {
      if (w.toHour <= w.fromHour) errors.push(`scaler.minHostsSchedule.windows[${i}].toHour must be above fromHour (a window over midnight is two windows)`);
      if (w.minHosts > c.bbb.maxHosts) errors.push(`scaler.minHostsSchedule.windows[${i}].minHosts must not be above bbb.maxHosts`);
    });
    if (c.maintenance) {
      if (!knownTimeZone(c.maintenance.timeZone)) {
        errors.push(`maintenance.timeZone ${JSON.stringify(c.maintenance.timeZone)} is not a time zone this runtime knows, like Europe/Berlin`);
      }
      c.maintenance.windows.forEach((w, i) => {
        if (w.toHour <= w.fromHour) errors.push(`maintenance.windows[${i}].toHour must be above fromHour (a window over midnight is two windows)`);
      });
    }
    const eks = platformOf(c) === 'eks';
    if (eks && !c.eks) errors.push('eks is missing: platform eks needs the eks block');
    if (!eks && c.eks) errors.push('eks must not be set unless platform is eks (absent: ecs)');
    if (c.eks) {
      c.eks.frontendInstanceTypes.forEach((t, i) => {
        if (ARM_FAMILY.test(t)) errors.push(`eks.frontendInstanceTypes[${i}] ${t} is an arm64 (Graviton) type; the Greenlight and Scalelite nodes are x86_64 only`);
        const small = autoModeSizeProblem(`eks.frontendInstanceTypes[${i}]`, t);
        if (small) errors.push(small);
      });
      // Landing F16: the media NodePool's terminationGracePeriod is twice eks.forcedDrainHours (k8s-manifests.ts), and
      // Auto Mode refuses a NodePool whose expireAfter plus terminationGracePeriod exceeds 21 days (spike P-10).
      const life = c.eks.nodeMaxAgeHours + 2 * c.eks.forcedDrainHours;
      if (life > AUTO_MODE_MAX_NODE_HOURS) {
        errors.push(`eks.nodeMaxAgeHours plus twice eks.forcedDrainHours must be at most ${AUTO_MODE_MAX_NODE_HOURS} (21 days, the longest a node runs on EKS Auto Mode; its terminationGracePeriod is twice eks.forcedDrainHours), got ${life}`);
      }
    }
    if (eks) {
      if (c.bbb.warmPool !== 0) errors.push('bbb.warmPool must be 0 with platform eks: EKS Auto Mode keeps no stopped hosts');
      // Landing F11 (PE2b finding F4): the hand-off of recording.offHost needs the recording worker, which platform eks
      // does not build yet; the hosts would hand off what nothing processes. Terraform: modules/config main.tf.
      if (recordingOffHost(c)) errors.push(`recording.offHost must be false with platform eks: ${EKS_NO_RECORDING_WORKER}`);
      for (const problem of [autoModeSizeProblem('bbb.instanceType', c.bbb.instanceType), autoModeSizeProblem('turn.instanceType', c.turn.instanceType)]) {
        if (problem) errors.push(problem);
      }
      if (!c.maintenance) {
        errors.push('maintenance is missing: platform eks needs it, so that the scaler replaces each node in a window before EKS Auto Mode does');
      } else if (c.eks) {
        const gap = maintenanceGapHours(c.maintenance.windows);
        const need = c.maintenance.hostMaxAgeHours + gap + c.scaler.drainNotifyHours;
        if (c.eks.nodeMaxAgeHours < need) {
          errors.push(`eks.nodeMaxAgeHours must be at least maintenance.hostMaxAgeHours plus the longest time without a maintenance window (${gap} hours) plus scaler.drainNotifyHours, so that the scaler replaces a node before EKS Auto Mode does: at least ${need}, got ${c.eks.nodeMaxAgeHours}`);
        }
      }
    }
    if (c.dockerHubCredentialArn) {
      const [, , , secretRegion, secretAccount] = c.dockerHubCredentialArn.split(':');
      if (secretRegion !== c.region || secretAccount !== c.account) {
        errors.push(`dockerHubCredentialArn must name a secret in account ${c.account} and region ${c.region}, got ${secretAccount} and ${secretRegion}`);
      }
    }
  }
  if (errors.length > 0) throw new ConfigError(`config/${stage}.json is invalid:\n  - ${errors.join('\n  - ')}`);
  return { stage, ...(raw as Omit<Config, 'stage'>) };
}

/**
 * Reads and checks config/<name>.json; `name` is the value of `-c config=<name>`. `lock`: generations.lock.json, unless a
 * test reads a fixture (config/valid/generations.lock.json).
 */
export function loadConfig(name: unknown, dir = CONFIG_DIR, lock = GENERATIONS_LOCK): Config {
  if (typeof name !== 'string' || name === '') {
    throw new ConfigError('No configuration chosen: pass -c config=<name> to use config/<name>.json (for example -c config=example).');
  }
  if (!STAGE.test(name)) throw new ConfigError(`Config name ${JSON.stringify(name)} ${STAGE_HINT}.`);
  if (name === 'schema') throw new ConfigError('config/schema.json is the schema, not a configuration; choose another name.');
  const file = path.join(dir, `${name}.json`);
  if (!fs.existsSync(file)) {
    const known = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'schema.json').map((f) => f.slice(0, -5));
    throw new ConfigError(`config/${name}.json does not exist. Copy config/example.json and fill in your values. Present: ${known.join(', ')}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new ConfigError(`config/${name}.json is not valid JSON: ${(e as Error).message}`);
  }
  return parseConfig(name, raw, Object.keys(loadGenerationsLock(lock)));
}
