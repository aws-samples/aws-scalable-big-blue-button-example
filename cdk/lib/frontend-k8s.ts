import * as fs from 'node:fs';
import * as path from 'node:path';
import { fill, K8S_DIR } from './k8s-manifests';

/**
 * Landing E05: the Kubernetes objects of the Frontend layer with platform eks, from the same task specifications the
 * ECS services are made of (frontend-stack.ts specs), filled into the templates assets/k8s/frontend-*.json.
 * terraform/modules/frontend/eks.tf builds the same list from its local.tasks; tools/parity-check.mjs compares both.
 * No secret value: a secret is its ARN and JSON field, read by the Secrets Store CSI driver with the workload's Pod
 * Identity and mirrored into a Kubernetes Secret of the workload's name (design 8), which the container reads as env.
 */

export const FRONTEND_NAMESPACE = 'bbb-frontend';
/** The NodePool of assets/k8s/nodepool-frontend.json. */
export const FRONTEND_POOL = 'frontend';
/** The uid and gid of the EFS access points (data-stack.ts RECORDING_OWNER); Pod Security "restricted" needs a non-root user. */
export const FRONTEND_USER = 1000;
/** Where a seed container mounts the emptyDir it fills with the image's own files (FRONTEND_RUN writable seed). */
export const SEED_DIR = '/seed';

/**
 * Landing F4 (PE1c finding F4): who each Frontend pod runs as and what it may write, per workload, read from its pinned
 * image without starting it (landings/F4.md; the facts are cdk/test/fixtures/frontend-images.json). Pod Security
 * "restricted" in bbb-frontend refuses root, so an image that runs as root gets a non-root user of its own and an emptyDir
 * on each path its start writes. writable: an emptyDir on `path`; with seed an init container of the same image first
 * copies the image's files of `path` into it (cp -R), because the start reads files there too. sysctls: namespaced
 * sysctls of the pod, within Pod Security baseline's safe list. terraform/modules/frontend/eks.tf k8s_run is the same.
 */
export interface K8sRun {
  readonly user: number;
  readonly group: number;
  readonly writable: readonly { readonly volume: string; readonly path: string; readonly seed?: true }[];
  readonly sysctls?: readonly { readonly name: string; readonly value: string }[];
}
/** Greenlight's bin/start and the setup's Rake tasks (assets:precompile, bootsnap, puma): what they write under /usr/src/app. */
const GREENLIGHT_WRITABLE: K8sRun['writable'] = [
  { volume: 'rails-tmp', path: '/usr/src/app/tmp' },
  { volume: 'rails-log', path: '/usr/src/app/log' },
  { volume: 'assets-builds', path: '/usr/src/app/app/assets/builds' },
  { volume: 'public-assets', path: '/usr/src/app/public/assets' },
];
export const FRONTEND_RUN: Readonly<Record<string, K8sRun>> = {
  // The images' own user scalelite (1000:1000), which owns /srv/scalelite.
  'scalelite-api': { user: FRONTEND_USER, group: FRONTEND_USER, writable: [] },
  'scalelite-poller': { user: FRONTEND_USER, group: FRONTEND_USER, writable: [] },
  'scalelite-recording-importer': { user: FRONTEND_USER, group: FRONTEND_USER, writable: [] },
  // The image runs as root; its user nginx (100:101) owns /run/nginx, /var/lib/nginx and /var/log/nginx. The start writes
  // /etc/nginx/http.d/scalelite.conf next to the templates it reads there (root 755), and the templates listen on port 80:
  // ports below 1024 need the sysctl, a capability added for a non-root process is not effective (no ambient set).
  'scalelite-nginx': {
    user: 100,
    group: 101,
    writable: [{ volume: 'nginx-http-d', path: '/etc/nginx/http.d', seed: true }],
    sysctls: [{ name: 'net.ipv4.ip_unprivileged_port_start', value: '80' }],
  },
  // The image runs as root and has no other user; /usr/src/app is root 755. storage/ is the EFS access point (uid 1000).
  greenlight: { user: FRONTEND_USER, group: FRONTEND_USER, writable: GREENLIGHT_WRITABLE },
  'greenlight-setup': { user: FRONTEND_USER, group: FRONTEND_USER, writable: GREENLIGHT_WRITABLE },
};
/** Where a workload mounts its SecretProviderClass (the driver needs a mount to mirror the Secret). */
export const SECRETS_MOUNT = '/mnt/secrets-store';

export interface K8sSecretRef { readonly name: string; readonly arn: string; readonly field?: string }
export interface K8sMount { readonly volume: string; readonly path: string; readOnly: boolean }
export interface K8sContainer {
  readonly name: string;
  readonly image: string;
  /** Exec form; the entry point (Kubernetes command) and its arguments. */
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  readonly mounts: readonly K8sMount[];
}
export interface K8sWorkload {
  readonly name: string;
  readonly image: string;
  /** ECS CPU units and MiB, as the task definition. */
  readonly cpu: number;
  readonly memory: number;
  readonly environment: readonly { readonly name: string; readonly value: string }[];
  readonly secrets: readonly K8sSecretRef[];
  readonly command?: readonly string[];
  readonly args?: readonly string[];
  /** The ECS health check without "CMD", and its start period in seconds. */
  readonly health?: readonly string[];
  readonly start?: number;
  readonly port?: number;
  readonly mounts: readonly K8sMount[];
  /** The one-off containers of the task (NGINX_INCLUDES, RECORDING_WORK_DIR, QUIET_API_LOG), in the order ECS starts them. */
  readonly init: readonly K8sContainer[];
  /** Task-local volumes (ECS volume without EFS). */
  readonly scratch: readonly string[];
  readonly singleton: boolean;
}
export interface K8sFrontendInput {
  readonly region: string;
  readonly vpcCidr: string;
  readonly ports: { readonly app: number; readonly scaleliteNginx: number; readonly https: number; readonly postgres: number; readonly valkey: number; readonly smtp: number };
  /** The EFS access points the workloads mount, by volume name: `<file system id>::<access point id>`. */
  readonly volumes: Readonly<Record<string, string>>;
  readonly services: readonly K8sWorkload[];
  readonly setup: K8sWorkload;
  /** The setup Job's limit (automation src/greenlight-setup.ts DEFAULT_TIMEOUT_SECONDS). */
  readonly setupSeconds: number;
  /** The target groups of the stack by name: the Service and port they take. */
  readonly bindings: readonly { readonly name: string; readonly service: string; readonly port: number; readonly targetGroupArn: string }[];
}

const read = (file: string) => fs.readFileSync(path.join(K8S_DIR, file), 'utf8');
const template = (file: string, values: Record<string, unknown>) => fill(read(file), values, file);

/** ECS CPU units as Kubernetes millicores (1024 units are one vCPU). */
export const millicores = (units: number): string => `${Math.round((units * 1000) / 1024)}m`;

/**
 * The SecretProviderClass objects of one workload: per secret ARN one object, with a JSON path per field. Its keys are
 * in alphabetical order, as Terraform's jsonencode writes them. JSON is YAML, so `objects` is this list as JSON.
 */
export function secretObjects(secrets: readonly K8sSecretRef[]): unknown[] {
  const arns = [...new Set(secrets.map((s) => s.arn))];
  return arns.map((arn) => {
    const of = secrets.filter((s) => s.arn === arn);
    if (of.every((s) => s.field !== undefined)) return { jmesPath: of.map((s) => ({ objectAlias: s.name, path: s.field })), objectName: arn, objectType: 'secretsmanager' };
    if (of.length !== 1) throw new Error(`secret ${arn}: a whole secret and its fields in one workload`);
    return { objectAlias: of[0].name, objectName: arn, objectType: 'secretsmanager' };
  });
}

const restricted = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: false };

function container(w: K8sWorkload | K8sContainer, main: K8sWorkload | undefined): Record<string, unknown> {
  const mounts = [...w.mounts.map((m) => ({ name: m.volume, mountPath: m.path, readOnly: m.readOnly })),
    ...(main && main.secrets.length > 0 ? [{ name: 'secrets-store', mountPath: SECRETS_MOUNT, readOnly: true }] : [])];
  const c: Record<string, unknown> = { name: w.name, image: w.image };
  if (w.command) c.command = [...w.command];
  if (w.args) c.args = [...w.args];
  if (main) {
    const env = [...main.environment].sort((a, b) => (a.name < b.name ? -1 : 1)).map((e) => ({ name: e.name, value: e.value }));
    const secrets = [...main.secrets].sort((a, b) => (a.name < b.name ? -1 : 1)).map((s) => ({ name: s.name, valueFrom: { secretKeyRef: { name: main.name, key: s.name } } }));
    c.env = [...env, ...secrets];
    const cpu = millicores(main.cpu);
    const memory = `${main.memory}Mi`;
    c.resources = { requests: { cpu, memory }, limits: { cpu, memory } };
    if (main.port !== undefined) c.ports = [{ name: 'http', containerPort: main.port, protocol: 'TCP' }];
    if (main.health) {
      const exec = { command: [...main.health] };
      // ECS: every 30 s, 10 s timeout, unhealthy after 3 failures, failures in the start period do not count.
      c.startupProbe = { exec, periodSeconds: 30, timeoutSeconds: 10, failureThreshold: Math.ceil((main.start ?? 0) / 30) + 3 };
      c.livenessProbe = { exec, periodSeconds: 30, timeoutSeconds: 10, failureThreshold: 3 };
    }
  }
  c.securityContext = main ? restricted : { ...restricted, readOnlyRootFilesystem: true };
  c.volumeMounts = mounts;
  return c;
}

function pod(workload: K8sWorkload, restartPolicy: 'Always' | 'Never'): Record<string, unknown> {
  const run = FRONTEND_RUN[workload.name];
  if (!run) throw new Error(`platform eks: workload ${workload.name} has no FRONTEND_RUN entry (read its image first, landing F4)`);
  const w: K8sWorkload = {
    ...workload,
    mounts: [...workload.mounts, ...run.writable.map((v) => ({ volume: v.volume, path: v.path, readOnly: false }))],
    scratch: [...workload.scratch, ...run.writable.map((v) => v.volume)],
    init: [...workload.init, ...run.writable.filter((v) => v.seed).map((v) => ({
      name: `${v.volume}-seed`, image: workload.image, command: ['cp', '-R', `${v.path}/.`, SEED_DIR], mounts: [{ volume: v.volume, path: SEED_DIR, readOnly: false }],
    }))],
  };
  const volumes = [
    ...[...new Set(w.mounts.map((m) => m.volume))].filter((v) => !w.scratch.includes(v)).map((v) => ({ name: v, persistentVolumeClaim: { claimName: v } })),
    ...w.scratch.map((v) => ({ name: v, emptyDir: {} })),
    ...(w.secrets.length > 0 ? [{ name: 'secrets-store', csi: { driver: 'secrets-store.csi.k8s.io', readOnly: true, volumeAttributes: { secretProviderClass: w.name } } }] : []),
  ];
  return {
    serviceAccountName: w.name,
    automountServiceAccountToken: false,
    // Landing F5 (PE1d finding F5): no docker-link variables of the namespace's Services. Kubernetes would set
    // SCALELITE_API_PORT=tcp://<ip>:3000, which the nginx image's start reads as the port of proxy_pass (default 3000),
    // and nginx exits. ECS sets none; every workload gets its peers' names and ports from its own env.
    enableServiceLinks: false,
    nodeSelector: { 'karpenter.sh/nodepool': FRONTEND_POOL },
    restartPolicy,
    securityContext: {
      runAsNonRoot: true, runAsUser: run.user, runAsGroup: run.group, seccompProfile: { type: 'RuntimeDefault' },
      ...(run.sysctls ? { sysctls: run.sysctls.map((s) => ({ ...s })) } : {}),
    },
    initContainers: w.init.map((i) => container(i, undefined)),
    containers: [container(w, w)],
    volumes,
  };
}

/** Every Kubernetes object of the Frontend layer but the setup Job and Greenlight's Deployment and bindings. */
export function frontendBase(input: K8sFrontendInput): unknown[] {
  const all = [...input.services, input.setup];
  return [
    ...all.flatMap((w) => template('frontend-serviceaccount.json', { name: w.name })),
    ...all.filter((w) => w.secrets.length > 0).flatMap((w) => template('frontend-secrets.json', {
      name: w.name,
      region: input.region,
      objects: JSON.stringify(secretObjects(w.secrets)),
      secretData: w.secrets.map((s) => ({ key: s.name, objectName: s.name })),
    })),
    ...Object.entries(input.volumes).flatMap(([name, volumeHandle]) => template('frontend-volume.json', { name, pv: `bbb-frontend-${name}`, volumeHandle })),
    ...template('frontend-networkpolicies.json', {
      vpcCidr: input.vpcCidr, appPort: input.ports.app, nginxPort: input.ports.scaleliteNginx, httpsPort: input.ports.https,
      postgresPort: input.ports.postgres, valkeyPort: input.ports.valkey, smtpPort: input.ports.smtp,
    }),
    ...input.services.filter((w) => w.port !== undefined).flatMap((w) => template('frontend-service.json', { name: w.name, port: w.port })),
    ...input.services.filter((w) => w.name !== GREENLIGHT).flatMap(deployment),
    ...bindings(input, (s) => s !== GREENLIGHT),
  ];
}

/**
 * The setup Job alone (the greenlight-setup step of k8s-apply waits for it). Its pod template carries
 * karpenter.sh/do-not-disrupt "true" (assets/k8s/frontend-job.json, landing F6): with backoffLimit 0 an eviction fails the Job.
 */
export function frontendSetup(input: K8sFrontendInput): unknown[] {
  return template('frontend-job.json', { name: input.setup.name, deadline: input.setupSeconds, pod: pod(input.setup, 'Never') });
}

/** Greenlight's Deployment and bindings, applied after the setup Job succeeded. */
export function frontendGreenlight(input: K8sFrontendInput): unknown[] {
  return [...input.services.filter((w) => w.name === GREENLIGHT).flatMap(deployment), ...bindings(input, (s) => s === GREENLIGHT)];
}

const GREENLIGHT = 'greenlight';

function deployment(w: K8sWorkload): unknown[] {
  // One pod at a time for the poller and the importer (ECS minimum 0 %, maximum 100 %); the others start the new pod first.
  const strategy = w.singleton ? { type: 'Recreate' } : { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } };
  return template('frontend-deployment.json', { name: w.name, strategy, pod: pod(w, 'Always') });
}

function bindings(input: K8sFrontendInput, which: (service: string) => boolean): unknown[] {
  return input.bindings.filter((b) => which(b.service)).flatMap((b) => template('frontend-binding.json', { name: b.name, service: b.service, port: b.port, targetGroupArn: b.targetGroupArn }));
}
