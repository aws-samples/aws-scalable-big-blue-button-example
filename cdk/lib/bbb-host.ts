import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { FILE_KEYS, FileKey, REPO_ROOT, upstreamFile } from './upstream-image';

/**
 * The host side of a BigBlueButton slot, from the shared files in assets/bbb-host/:
 * the cloud-config every slot's instance boots with, the files it writes, and the host paths the two tasks mount.
 * The Terraform version reads the same files.
 */

export const HOST_ASSETS = path.join(REPO_ROOT, 'assets', 'bbb-host');

/**
 * The addresses the BigBlueButton images have built in (their Docker bridge network 10.7.7.0/24). On
 * the host the init container puts the whole /24 on lo, so every one of them is local and none leaves the instance.
 */
export const LOOPBACK = {
  cidr: '10.7.7.1/24',
  hostGateway: '10.7.7.1',
  bbbWeb: '10.7.7.2',
  redis: '10.7.7.5',
  appsAkka: '10.7.7.15',
  greenlight: '10.7.7.21',
  postgres: '10.7.7.22',
  sharedNotes: '10.7.7.23',
  graphqlActions: '10.7.7.30',
  graphqlServer: '10.7.7.31',
  graphqlMiddleware: '10.7.7.32',
  nginx: '10.7.7.34',
  webrtcSfu: '10.7.7.40',
} as const;

/**
 * The names the images resolve (their compose service names), as extra hosts of every container. nginx resolves its
 * proxy targets when it starts, greenlight included, and stops if one is unknown.
 */
export const EXTRA_HOSTS: Readonly<Record<string, string>> = {
  'host.docker.internal': LOOPBACK.hostGateway,
  'bbb-web': LOOPBACK.bbbWeb,
  redis: LOOPBACK.redis,
  'apps-akka': LOOPBACK.appsAkka,
  greenlight: LOOPBACK.greenlight,
  postgres: LOOPBACK.postgres,
  'bbb-shared-notes-server': LOOPBACK.sharedNotes,
  'bbb-graphql-actions': LOOPBACK.graphqlActions,
  'bbb-graphql-server': LOOPBACK.graphqlServer,
  'bbb-graphql-middleware': LOOPBACK.graphqlMiddleware,
  nginx: LOOPBACK.nginx,
  'webrtc-sfu': LOOPBACK.webrtcSfu,
};

/** The containers of a slot; host-files.json names them. */
export const CONTAINERS = [
  'init-lo', 'redis', 'postgres', 'caddy', 'nginx', 'livekit', 'shared-notes', 'export-annotations', 'recordings',
  'webrtc-recorder', 'wait-for-base', 'bbb-web', 'apps-akka', 'graphql-server', 'graphql-middleware', 'graphql-actions', 'webrtc-sfu',
  'default-presentation',
] as const;
export type ContainerName = (typeof CONTAINERS)[number];

export interface HostFile {
  readonly host: string;
  readonly asset?: string;
  readonly upstream?: FileKey;
  readonly empty?: boolean;
  /** Written only with recording.offHost (recordingOffHost of config.ts). */
  readonly offHost?: boolean;
}

export interface HostMount {
  readonly host: string;
  readonly path: string;
  readonly readOnly?: boolean;
  readonly containers: readonly ContainerName[];
  /** Mounted only with recording.offHost. */
  readonly offHost?: boolean;
}

export interface HostLayout {
  readonly files: readonly HostFile[];
  readonly mounts: readonly HostMount[];
}

const ABSOLUTE = /^\/[A-Za-z0-9._/-]+$/;

/**
 * Reads and checks assets/bbb-host/host-files.json; throws one Error that lists every problem. Returns the files and
 * mounts of a host without recording.offHost, or with it when `offHost` is true (entries with offHost true added).
 */
export function loadHostLayout(dir = HOST_ASSETS, offHost = false): HostLayout {
  const layout = JSON.parse(fs.readFileSync(path.join(dir, 'host-files.json'), 'utf8')) as HostLayout;
  const errors: string[] = [];
  const hostFiles = new Set<string>();
  for (const f of layout.files) {
    const sources = [f.asset !== undefined, f.upstream !== undefined, f.empty === true].filter(Boolean).length;
    if (sources !== 1) errors.push(`file ${f.host} needs exactly one of asset, upstream or empty`);
    if (!ABSOLUTE.test(f.host) || !f.host.startsWith('/etc/bbb/')) errors.push(`file ${f.host} must be an absolute path below /etc/bbb/`);
    if (f.asset !== undefined && (f.asset.includes('/') || !fs.existsSync(path.join(dir, f.asset)))) errors.push(`file ${f.host}: asset ${f.asset} is not a file of ${path.relative(REPO_ROOT, dir)}`);
    if (f.upstream !== undefined && !(FILE_KEYS as readonly string[]).includes(f.upstream)) errors.push(`file ${f.host}: ${f.upstream} is not a key of images.lock.json files`);
    if (hostFiles.has(f.host)) errors.push(`file ${f.host} is listed twice`);
    hostFiles.add(f.host);
  }
  for (const m of layout.mounts) {
    if (!ABSOLUTE.test(m.host) || !ABSOLUTE.test(m.path)) errors.push(`mount ${m.host} -> ${m.path} needs absolute paths`);
    // A mount of /etc/bbb is one of the written files or the directory that holds them, read-only; the rest are data
    // directories. The one exception: an empty written file, the placeholder a one-off container fills in place
    // (default.pdf, landing RC4); it must exist before any container mounts it, or Docker would make a directory there.
    // A mount without offHost must not rest on a file written only with it.
    const files = layout.files.filter((f) => m.offHost === true || f.offHost !== true).map((f) => f.host);
    const written = files.includes(m.host) || files.some((f) => f.startsWith(`${m.host}/`));
    const placeholder = layout.files.some((f) => f.host === m.host && f.empty === true);
    if (m.host.startsWith('/etc/bbb/') ? !written || (m.readOnly !== true && !placeholder) : !m.host.startsWith('/var/lib/bbb/')) {
      errors.push(`mount ${m.host} must be a written file or directory below /etc/bbb/ (read-only unless an empty placeholder) or a data directory below /var/lib/bbb/`);
    }
    for (const c of m.containers) if (!(CONTAINERS as readonly string[]).includes(c)) errors.push(`mount ${m.host}: unknown container ${c}`);
  }
  if (errors.length) throw new Error(`assets/bbb-host/host-files.json is invalid:\n  - ${errors.join('\n  - ')}`);
  const wanted = <T extends { offHost?: boolean }>(x: T) => offHost || x.offHost !== true;
  return { files: layout.files.filter(wanted), mounts: layout.mounts.filter(wanted) };
}

/** The content of one host file; an asset's ${name} values are filled in (upstream files stay as fetched). */
function fileContent(f: HostFile, dir: string, upstream: (key: FileKey) => Buffer, values: Record<string, string>): string {
  if (f.empty) return '';
  if (f.upstream) return upstream(f.upstream).toString('utf8');
  return fill(fs.readFileSync(path.join(dir, f.asset!), 'utf8'), path.relative(REPO_ROOT, path.join(dir, f.asset!)), values);
}

export interface SlotHost {
  /** The ECS cluster the agent joins. */
  readonly cluster: string;
  /** The slot, gN-k: the value of the instance attribute bbb-slot. */
  readonly slot: string;
  /** host:port of each STUN server LiveKit asks for the host's public IPv4 (livekit.yaml rtc.stun_servers). */
  readonly stunServers: readonly string[];
  /** Greenlight's name, conference.<domain>: the one private name bbb-web may call (bbb-web.custom.properties). */
  readonly greenlightHost: string;
}

/**
 * Each host file of a slot with its content, as renderCloudConfig() writes them: on platform eks the slot's ConfigMap
 * holds the same files (k8s-slots.ts), since Auto Mode nodes take no user data.
 */
export function hostFiles(host: Pick<SlotHost, 'stunServers' | 'greenlightHost'>, options: { dir?: string; upstream?: (key: FileKey) => Buffer; offHost?: boolean } = {}): { file: HostFile; content: string }[] {
  const dir = options.dir ?? HOST_ASSETS;
  const upstream = options.upstream ?? ((key: FileKey) => upstreamFile(key));
  const fileValues = { stun_servers: JSON.stringify(host.stunServers), greenlight_host: host.greenlightHost };
  return loadHostLayout(dir, options.offHost === true).files.map((file) => ({ file, content: fileContent(file, dir, upstream, fileValues) }));
}

/**
 * The cloud-config of one slot: assets/bbb-host/cloud-config.yaml with its three values, each asset with its
 * ${stun_servers} and ${greenlight_host}. Each file's content is a JSON string, which YAML reads as a double-quoted scalar: no indentation or
 * escaping rules of our own; stun_servers is a JSON array, which YAML reads as a flow sequence.
 */
export function renderCloudConfig(host: SlotHost, options: { dir?: string; upstream?: (key: FileKey) => Buffer; offHost?: boolean } = {}): string {
  const dir = options.dir ?? HOST_ASSETS;
  const upstream = options.upstream ?? ((key: FileKey) => upstreamFile(key));
  const fileValues = { stun_servers: JSON.stringify(host.stunServers), greenlight_host: host.greenlightHost };
  const writeFiles = loadHostLayout(dir, options.offHost === true).files.map((f) =>
    [`  - path: ${f.host}`, '    permissions: "0644"', `    content: ${JSON.stringify(fileContent(f, dir, upstream, fileValues))}`].join('\n'),
  ).join('\n');
  const values: Record<string, string> = { cluster: host.cluster, slot: host.slot, write_files: writeFiles };
  return fillCloudConfig(path.join(dir, 'cloud-config.yaml'), values);
}

/**
 * A cloud-config template of this repository with its ${name} values filled in; an unknown name is an error, and the
 * result must start with #cloud-config. Shared by the slot hosts and the TURN hosts.
 */
export function fillCloudConfig(file: string, values: Record<string, string>): string {
  const name = path.relative(REPO_ROOT, file);
  const rendered = fill(fs.readFileSync(file, 'utf8'), name, values);
  if (!rendered.startsWith('#cloud-config\n')) throw new Error(`${name} must start with #cloud-config`);
  return rendered;
}

/** The CloudWatch agent of hostMetrics (config/schema.json), the same for slot and TURN hosts and in Terraform. */
export const HOST_METRICS_ASSETS = path.join(REPO_ROOT, 'assets', 'host-metrics');
const AGENT_CONFIG = path.join(HOST_METRICS_ASSETS, 'cloudwatch-agent.json');
/**
 * The namespace the agent writes to, read from its configuration (metrics.namespace): the hosts' role may put metrics
 * into this namespace only (ClusterStack.instanceRole). Terraform reads the same field.
 */
export const HOST_METRICS_NAMESPACE: string = JSON.parse(fs.readFileSync(AGENT_CONFIG, 'utf8')).metrics.namespace;

/**
 * A host's cloud-config, and with hostMetrics on assets/host-metrics/cloud-config-part.yaml after it: one more entry of
 * write_files (the agent's configuration, a JSON string as in renderCloudConfig), the package and the command that
 * starts it. Both host cloud-configs end with their write_files list, which the part continues. Off: cloudConfig as
 * it is, byte for byte.
 */
export function withHostMetrics(cloudConfig: string, on: boolean): string {
  if (!on) return cloudConfig;
  if (!cloudConfig.endsWith('\n')) throw new Error('a cloud-config must end with a line break before the host metrics part');
  const part = path.join(HOST_METRICS_ASSETS, 'cloud-config-part.yaml');
  return cloudConfig + fill(fs.readFileSync(part, 'utf8'), path.relative(REPO_ROOT, part), { agent_config: JSON.stringify(fs.readFileSync(AGENT_CONFIG, 'utf8')) });
}

/** text with its ${name} values filled in; an unknown name is an error. */
function fill(text: string, name: string, values: Record<string, string>): string {
  return text.replace(/\$\{(\w+)\}/g, (whole, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`${name} names an unknown value ${whole}`);
    return values[key];
  });
}

/**
 * EC2 user data for a launch template: gzip of the cloud-config (cloud-init unpacks it), base64. gzip without a
 * timestamp, so the same cloud-config always gives the same user data.
 */
export function userData(cloudConfig: string): string {
  return zlib.gzipSync(Buffer.from(cloudConfig, 'utf8'), { level: 9 }).toString('base64');
}

/** EC2 accepts at most 16 KB of user data (EC2 user guide); the slot's stays below this share of it. */
export const USER_DATA_LIMIT = 16 * 1024;
export const USER_DATA_HEADROOM = 0.75;

/**
 * userData of a slot host; synth stops when it is not below USER_DATA_HEADROOM of USER_DATA_LIMIT, as the Terraform
 * precondition does (terraform/modules/media/slots.tf, the same sentence). Terraform's gzip may differ by a few bytes.
 */
export function slotUserData(slot: string, cloudConfig: string): string {
  const data = userData(cloudConfig);
  const limit = USER_DATA_LIMIT * USER_DATA_HEADROOM;
  if (data.length >= limit) throw new Error(`The user data of ${slot} uses more than 75 % of the 16 KB EC2 allows (USER_DATA_LIMIT, USER_DATA_HEADROOM): ${data.length} bytes in base64, limit ${limit}.`);
  return data;
}
