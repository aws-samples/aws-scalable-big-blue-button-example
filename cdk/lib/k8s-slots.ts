import * as path from 'node:path';
import { BbbSlotGeneration, CONTAINER_IMAGES, ContainerSpec, HANDOFF_MOUNT, LIVEKIT_STUN_SERVERS, ONE_OFF, RECORDING_ONLY, SlotSecret, slotNames, TASKS } from './bbb-slot-generation';
import { ContainerName, EXTRA_HOSTS, HostFile, hostFiles, loadHostLayout } from './bbb-host';
import { collaboraOn, Config, recordingOffHost } from './config';
import { collaboraUrl } from './collabora-service';
import { fqdn, bbbHostsDomain } from './frontend-stack';
import { AVAILABILITY_ZONES, PORTS } from './network-stack';
import { turnName } from './turn-service';
import { FileKey, HostImageKey } from './upstream-image';

/**
 * The BigBlueButton slots of platform eks (eks-design.md 3.2, 4.1, 6.2; landing E06): per generation its host files as
 * one ConfigMap, the Secrets Manager secrets of its pods (SecretProviderClass), its service account and, while it
 * records, the EFS volumes of the recording spool and the hand-off; per slot gN-k one Deployment of 0 or 1 replica,
 * one Service, two TargetGroupBindings (public and internal ALB) and one PodDisruptionBudget.
 * The pod runs what the two ECS tasks of a slot run, from the same containers() of bbb-slot-generation.ts, so a container
 * cannot differ by platform except where listed here. terraform/modules/media/k8s-slots builds the same list from the
 * same files; tools/parity-check.mjs compares the two.
 *
 * Differences to the ECS tasks, each forced by Auto Mode or by the applier's content guard (automation src/k8s-apply.ts):
 * - Host files: a ConfigMap instead of cloud-init (Auto Mode nodes take no user data). Data directories below
 *   /var/lib/bbb are emptyDir volumes of the pod, the tmpfs mounts emptyDir in memory (256 MiB as on ECS). The empty
 *   placeholder that a container fills (default.pdf) is an emptyDir the writer mounts as its directory.
 * - wait-for-base is gone: redis and postgres are native sidecars (init containers with restartPolicy Always and a
 *   startup probe from their ECS health check), so every main container starts after both answer.
 * - default-presentation is an init container before the sidecars. Its failure ends the container with 0, so the pod
 *   starts without the default slide, as bbb-web waits for it COMPLETE on ECS.
 * - livekit adds no capability: the guard allows only NET_ADMIN and NET_BIND_SERVICE, so SYS_NICE and SYS_RESOURCE
 *   (FIFO scheduling of the media threads on ECS) are absent. Every other container drops NET_RAW as on ECS; init-lo
 *   drops all and adds NET_ADMIN, default-presentation drops all.
 * - Secrets: environment from the Secret bbb-<g>-secrets, which the Secrets Store CSI driver writes from Secrets Manager
 *   when the pod mounts its SecretProviderClass (Pod Identity of the service account bbb-<g>-slot). No value here.
 * - No ECS init process and no awslogs: the container logs stay on the node until the CloudWatch add-on (landing E09).
 * - Each main container sleeps eks.forcedDrainHours in preStop, and the pod's grace is as long (design 3.2, spike P-4).
 * - The recordings container has a liveness probe (RECORDINGS_LIVENESS, landing F15); ECS has no health check there.
 */

/** The namespace of the slots (assets/k8s/namespaces.json: Pod Security privileged, host network allowed). */
export const MEDIA_NAMESPACE = 'bbb-media';
/** The pod label every slot pod carries: one slot pod per node (podAntiAffinity). */
export const SLOT_APP = 'bbb-slot';
/** The labels of every object of this file, as assets/k8s writes them. */
const PART_OF = { 'app.kubernetes.io/part-of': 'scalable-bigbluebutton', 'app.kubernetes.io/managed-by': 'bbb-applier' };
/** ECS tmpfs size (bbb-slot-generation.ts daemon(): 256 MiB). */
const TMPFS_MIB = 256;
/** Placeholder size of a static EFS volume: EFS has none, Kubernetes needs one. */
const EFS_CAPACITY = '5Gi';
const CONFIG_ROOT = '/etc/bbb/';
/**
 * Landing F15 (PE2e-F2): the liveness probe of the recordings container on eks. `supervisorctl status` (supervisor
 * 4.2.5 of the image) ends with 3 when a named program is STOPPED, EXITED or FATAL and with 4 without supervisord;
 * after three failed probes the kubelet restarts the container, which a FATAL rap_starter otherwise never gets (the
 * container stays Ready, nothing alarms). The probe's own grace cuts the main containers' preStop sleep to 60 s for
 * this restart. ECS has no such restart of one container: an unhealthy essential container replaces the whole base task.
 */
export const RECORDINGS_LIVENESS = {
  exec: { command: ['supervisorctl', 'status', 'rap_starter', 'rap_caption_inbox'] },
  initialDelaySeconds: 120, periodSeconds: 60, timeoutSeconds: 30, failureThreshold: 3, terminationGracePeriodSeconds: 60,
} as const;

/** The stack's own values the slot objects take (CloudFormation tokens in the Media stack, fixed strings in tests). */
export interface SlotRefs {
  /** The image reference of a host image key in the generation's set (RegistryStack.image()). */
  readonly image: (key: HostImageKey) => string;
  /** The two target groups of a slot (type ip, HTTPS 8443). */
  readonly targetGroups: (slot: string) => { readonly public: string; readonly internal: string };
  readonly secretArns: Readonly<Record<SlotSecret, string>>;
  readonly fileSystemId: string;
  /** The access points the recordings container mounts: spool always, handoff with recording.offHost. */
  readonly accessPoints: { readonly spool: string; readonly handoff?: string };
  /** The pinned default.pdf (automation dist/environment.json defaultPresentation). */
  readonly presentation: { readonly sha256: string; readonly bytes: number };
  /** Tests give the upstream files; synth fetches them (upstreamFile()). */
  readonly upstream?: (key: FileKey) => Buffer;
}

export interface SlotGenerationEntry {
  readonly generation: string;
  readonly recording: boolean;
}

/** The ConfigMap key of a host file: its path below /etc/bbb/ with each / as _ (ConfigMap keys allow no /). */
export const configKey = (host: string): string => host.slice(CONFIG_ROOT.length).replaceAll('/', '_');
/** A placeholder file a container fills (empty, mounted writable somewhere): an emptyDir, not part of the ConfigMap. */
const placeholders = (files: readonly HostFile[], mounts: ReturnType<typeof loadHostLayout>['mounts']) =>
  files.filter((f) => f.empty === true && mounts.some((m) => m.host === f.host && m.readOnly !== true)).map((f) => f.host);
const volumeName = (host: string, prefix: string) => `${prefix}-${host.replace(/^\/(etc|var\/lib)\/bbb\//, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;

/** The containers of a slot pod on platform eks, in pod order: initContainers, then containers. */
export function podContainerNames(recording: boolean): { init: ContainerName[]; sidecars: ContainerName[]; main: ContainerName[] } {
  const all = [...TASKS.base, ...TASKS.meet].filter((n, i, a) => a.indexOf(n) === i && (recording || !RECORDING_ONLY.includes(n)));
  const sidecars: ContainerName[] = ['redis', 'postgres'];
  return { init: ['init-lo', 'default-presentation'], sidecars, main: all.filter((n) => !ONE_OFF.includes(n) && !sidecars.includes(n)) };
}

/** Every object of one generation's slots, in the order the applier gets them (it sorts them by phase). */
export function slotManifests(config: Config, entry: SlotGenerationEntry, refs: SlotRefs): Record<string, unknown>[] {
  const g = entry.generation;
  const offHost = recordingOffHost(config);
  const layout = loadHostLayout(undefined, offHost);
  const files = hostFiles({ stunServers: [...LIVEKIT_STUN_SERVERS], greenlightHost: fqdn(config, 'greenlight') }, { offHost, upstream: refs.upstream });
  const writable = placeholders(layout.files, layout.mounts);
  const graceSeconds = config.eks!.forcedDrainHours * 3600;
  const meta = (name: string, labels: Record<string, string> = {}) => ({ name, namespace: MEDIA_NAMESPACE, labels: { ...PART_OF, 'bbb-generation': g, ...labels } });
  const names = { configMap: `bbb-${g}-host-files`, secrets: `bbb-${g}-secrets`, account: `bbb-${g}-slot`, spool: `bbb-${g}-spool`, handoff: `bbb-${g}-handoff` };
  const secretNames = Object.keys(refs.secretArns) as SlotSecret[];

  const generationObjects: Record<string, unknown>[] = [
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(names.account), automountServiceAccountToken: false },
    {
      apiVersion: 'v1', kind: 'ConfigMap', metadata: meta(names.configMap),
      data: Object.fromEntries(files.filter(({ file }) => !writable.includes(file.host)).map(({ file, content }) => [configKey(file.host), content])),
    },
    {
      apiVersion: 'secrets-store.csi.x-k8s.io/v1', kind: 'SecretProviderClass', metadata: meta(names.secrets),
      spec: {
        provider: 'aws',
        parameters: { usePodIdentity: 'true', objects: JSON.stringify(secretNames.map((s) => ({ objectAlias: s, objectName: refs.secretArns[s], objectType: 'secretsmanager' }))) },
        secretObjects: [{ secretName: names.secrets, type: 'Opaque', data: secretNames.map((s) => ({ objectName: s, key: s })) }],
      },
    },
  ];
  const efs = (name: string, accessPoint: string) => [
    {
      apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name, labels: { ...PART_OF, 'bbb-generation': g } },
      spec: {
        capacity: { storage: EFS_CAPACITY }, volumeMode: 'Filesystem', accessModes: ['ReadWriteMany'], persistentVolumeReclaimPolicy: 'Retain', storageClassName: '',
        mountOptions: ['tls', 'iam'], csi: { driver: 'efs.csi.aws.com', volumeHandle: `${refs.fileSystemId}::${accessPoint}` },
        claimRef: { namespace: MEDIA_NAMESPACE, name },
      },
    },
    {
      apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: meta(name),
      spec: { accessModes: ['ReadWriteMany'], storageClassName: '', volumeName: name, resources: { requests: { storage: EFS_CAPACITY } } },
    },
  ];
  if (entry.recording) {
    generationObjects.push(...efs(names.spool, refs.accessPoints.spool));
    if (offHost) generationObjects.push(...efs(names.handoff, refs.accessPoints.handoff!));
  }

  const slots = slotNames(config, g).flatMap((slot, index) => {
    const domain = `${slot}.${bbbHostsDomain(config)}`;
    const secrets = Object.fromEntries(secretNames.map((s) => [s, s])) as Record<SlotSecret, SlotSecret>;
    const specs = BbbSlotGeneration.containers(entry.recording, domain, config.turn.hosts > 0 ? turnName(config) : '', secrets, refs.presentation,
      offHost ? config.stage : undefined, collaboraOn(config) ? collaboraUrl(config) : undefined);
    const order = podContainerNames(entry.recording);
    const volumes: Record<string, unknown>[] = [];
    const addVolume = (v: Record<string, unknown>) => { if (!volumes.some((x) => x.name === v.name)) volumes.push(v); };
    const container = (name: ContainerName, kind: 'init' | 'sidecar' | 'main') => podContainer(name, specs[name], kind, {
      image: refs.image(CONTAINER_IMAGES[name]), secretName: names.secrets, graceSeconds, layout, writable, addVolume, names, recording: entry.recording, offHost,
    });
    const labels = { 'app.kubernetes.io/name': SLOT_APP, 'bbb-slot': slot };
    const initContainers = [...order.init.map((n) => container(n, 'init')), ...order.sidecars.map((n) => container(n, 'sidecar'))];
    const containers = order.main.map((n) => container(n, 'main'));
    const hostAliases = [...new Set(Object.values(EXTRA_HOSTS))].map((ip) => ({ ip, hostnames: Object.keys(EXTRA_HOSTS).filter((h) => EXTRA_HOSTS[h] === ip) }));
    const { public: publicGroup, internal: internalGroup } = refs.targetGroups(slot);
    const service = `slot-${slot}`;
    return [
      {
        apiVersion: 'v1', kind: 'Service', metadata: meta(service, { 'bbb-slot': slot }),
        spec: { selector: { 'bbb-slot': slot }, ports: [{ name: 'https', port: PORTS.bbbHost, targetPort: PORTS.bbbHost, protocol: 'TCP' }] },
      },
      { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget', metadata: meta(service, { 'bbb-slot': slot }), spec: { maxUnavailable: 0, selector: { matchLabels: { 'bbb-slot': slot } } } },
      {
        // The scaler and the generation guard list the slot Deployments by app.kubernetes.io/name (automation
        // src/kube.ts SLOT_SELECTOR), as they list the pods: the label stands on both (landing F7). The selector stays
        // bbb-slot alone: a Deployment's spec.selector cannot change on an existing stage.
        apiVersion: 'apps/v1', kind: 'Deployment', metadata: meta(service, labels),
        spec: {
          // The value at creation. Only the scaler sets the replica (0 or 1): on an existing Deployment the applier sends
          // the field only with its live value (automation src/k8s-apply.ts applied(), landing F11), so an apply of
          // a changed slot list leaves a running slot running.
          replicas: 0,
          strategy: { type: 'Recreate' },
          selector: { matchLabels: { 'bbb-slot': slot } },
          template: {
            metadata: { labels: { ...PART_OF, 'bbb-generation': g, ...labels }, annotations: { 'karpenter.sh/do-not-disrupt': 'true' } },
            spec: {
              hostNetwork: true,
              dnsPolicy: 'ClusterFirstWithHostNet',
              enableServiceLinks: false,
              serviceAccountName: names.account,
              automountServiceAccountToken: false,
              hostAliases,
              nodeSelector: { 'karpenter.sh/nodepool': `bbb-${g}`, 'topology.kubernetes.io/zone': AVAILABILITY_ZONES[index % AVAILABILITY_ZONES.length] },
              tolerations: [{ key: 'bbb-generation', operator: 'Equal', value: g, effect: 'NoSchedule' }],
              affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { 'app.kubernetes.io/name': SLOT_APP } }, topologyKey: 'kubernetes.io/hostname' }] } },
              terminationGracePeriodSeconds: graceSeconds,
              initContainers,
              containers,
              // By name (code point order, as Terraform's sort()), whichever container needed one first.
              volumes: volumes.sort((a, b) => (String(a.name) < String(b.name) ? -1 : 1)),
            },
          },
        },
      },
      ...([['public', publicGroup], ['internal', internalGroup]] as const).map(([which, arn]) => ({
        apiVersion: 'eks.amazonaws.com/v1', kind: 'TargetGroupBinding', metadata: meta(`${service}-${which}`, { 'bbb-slot': slot }),
        spec: { serviceRef: { name: service, port: PORTS.bbbHost }, targetGroupARN: arn, targetType: 'ip' },
      })),
    ];
  });
  return [...generationObjects, ...slots];
}

interface PodContext {
  readonly image: string;
  readonly secretName: string;
  readonly graceSeconds: number;
  readonly layout: ReturnType<typeof loadHostLayout>;
  readonly writable: readonly string[];
  readonly addVolume: (v: Record<string, unknown>) => void;
  readonly names: { configMap: string; secrets: string; spool: string; handoff: string };
  readonly recording: boolean;
  readonly offHost: boolean;
}

/** One container of the pod from its ECS spec (BbbSlotGeneration.containers()). */
function podContainer(name: ContainerName, spec: ContainerSpec<SlotSecret>, kind: 'init' | 'sidecar' | 'main', ctx: PodContext): Record<string, unknown> {
  const mounts: Record<string, unknown>[] = [];
  for (const m of ctx.layout.mounts.filter((x) => x.containers.includes(name))) {
    if (m.host.startsWith('/var/lib/bbb/')) {
      const v = volumeName(m.host, 'data');
      ctx.addVolume({ name: v, emptyDir: {} });
      mounts.push({ name: v, mountPath: m.path });
    } else if (ctx.writable.includes(m.host)) {
      const v = volumeName(m.host, 'out');
      ctx.addVolume({ name: v, emptyDir: {} });
      // The writer gets the directory, every reader the one file.
      mounts.push(m.readOnly === true ? { name: v, mountPath: m.path, subPath: path.posix.basename(m.host), readOnly: true } : { name: v, mountPath: path.posix.dirname(m.path) });
    } else {
      ctx.addVolume({ name: 'host-files', configMap: { name: ctx.names.configMap, items: ctx.layout.files.filter((f) => !ctx.writable.includes(f.host)).map((f) => ({ key: configKey(f.host), path: f.host.slice(CONFIG_ROOT.length) })) } });
      mounts.push({ name: 'host-files', mountPath: m.path, subPath: m.host.slice(CONFIG_ROOT.length), readOnly: true });
    }
  }
  (spec.tmpfs ?? []).forEach((p, i) => {
    const v = `tmp-${name}-${i + 1}`;
    ctx.addVolume({ name: v, emptyDir: { medium: 'Memory', sizeLimit: `${TMPFS_MIB}Mi` } });
    mounts.push({ name: v, mountPath: p });
  });
  if (name === 'recordings' && ctx.recording) {
    ctx.addVolume({ name: 'spool', persistentVolumeClaim: { claimName: ctx.names.spool } });
    mounts.push({ name: 'spool', mountPath: '/mnt/spool' });
    if (ctx.offHost) {
      ctx.addVolume({ name: 'handoff', persistentVolumeClaim: { claimName: ctx.names.handoff } });
      mounts.push({ name: 'handoff', mountPath: HANDOFF_MOUNT });
    }
  }
  // The pod's one mount of its SecretProviderClass: the CSI driver writes the Secret of the environment then.
  if (name === 'default-presentation') {
    ctx.addVolume({ name: 'secrets', csi: { driver: 'secrets-store.csi.k8s.io', readOnly: true, volumeAttributes: { secretProviderClass: ctx.names.secrets } } });
    mounts.push({ name: 'secrets', mountPath: '/mnt/secrets-store', readOnly: true });
  }
  const env = [
    ...Object.entries(spec.environment ?? {}).map(([n, value]) => ({ name: n, value })),
    ...Object.entries(spec.secrets ?? {}).map(([n, key]) => ({ name: n, valueFrom: { secretKeyRef: { name: ctx.secretName, key } } })),
  ];
  let command = spec.entryPoint;
  if (name === 'default-presentation' && command) command = [command[0], command[1], `(\n${command[2]}\n) || true`];
  const capabilities = name === 'init-lo' ? { drop: ['ALL'], add: ['NET_ADMIN'] } : ONE_OFF.includes(name) ? { drop: ['ALL'] } : { drop: ['NET_RAW'] };
  return {
    name,
    image: ctx.image,
    ...(command ? { command } : {}),
    ...(spec.command ? { args: spec.command } : {}),
    ...(env.length ? { env } : {}),
    resources: { requests: { memory: `${spec.memoryMiB}Mi` } },
    securityContext: { capabilities, ...(name === 'default-presentation' ? { readOnlyRootFilesystem: true } : {}) },
    ...(kind === 'sidecar' ? { restartPolicy: 'Always' } : {}),
    ...(spec.healthCheck ? { startupProbe: { exec: { command: spec.healthCheck.slice(1) }, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 9 } } : {}),
    ...(name === 'recordings' ? { livenessProbe: RECORDINGS_LIVENESS } : {}),
    ...(kind === 'main' ? { lifecycle: { preStop: { sleep: { seconds: ctx.graceSeconds } } } } : {}),
    ...(mounts.length ? { volumeMounts: mounts } : {}),
  };
}
