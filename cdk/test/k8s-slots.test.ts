import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONTAINER_IMAGES } from '../lib/bbb-slot-generation';
import { CONFIG_DIR, Config, loadConfig, parseConfig } from '../lib/config';
import { EKS_CLUSTER_NAME_TAG } from '../lib/eks-media-stack';
import { configKey, podContainerNames, SlotRefs, slotManifests } from '../lib/k8s-slots';
import { loadImageLock, lockedImage, REPO_ROOT } from '../lib/upstream-image';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan E06, eks-design.md 3.2, 4.1, 6.2)
// Landing E06: the slot objects of platform eks. The pod of a slot runs what the two ECS tasks of the same slot run:
// each container is compared with the synthesized ECS task definitions of the same configuration on platform ecs, and
// each host file with what the ECS launch template's user data writes. Every filled object passes the applier's
// content guard (automation src/k8s-apply.ts check()), run by Node itself on the automation sources.

const VALID = path.join(CONFIG_DIR, 'valid');
const lock = loadImageLock();
type Raw = Record<string, any>;
type Obj = Record<string, any>;

const eksRaw = (change: (r: Raw) => void = () => {}): Raw => {
  const r = JSON.parse(JSON.stringify(loadConfig('eks', VALID)));
  change(r);
  return r;
};
// Landing F11: the loader refuses recording.offHost with platform eks until an eks recording worker exists. The slot
// objects of the flag stay built and checked: the file is parsed without the block, which is set afterwards.
const asConfig = (r: Raw): Config => { const { stage, recording, ...raw } = r; return { ...parseConfig(stage, raw, ['g1']), ...(recording ? { recording } : {}) }; };
/** The same configuration on platform ecs: what its ECS tasks run. */
const ecsTwin = (r: Raw): Config => {
  const { eks: _eks, ...rest } = JSON.parse(JSON.stringify(r));
  return asConfig({ ...rest, platform: 'ecs', bbb: { ...rest.bbb, warmPool: 0 } });
};

const tgArn = (slot: string, which: string) => `arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/${slot}-${which}/0123456789abcdef`;
const refs: SlotRefs = {
  image: (key) => lockedImage(lock, key, lock.generations.g1).ref,
  // Target group ARNs as CloudFormation resolves them: the applier's guard refuses anything else (landing E04d).
  targetGroups: (slot) => ({ public: tgArn(slot, 'public'), internal: tgArn(slot, 'internal') }),
  secretArns: { bbb: 'arn:s:bbb', postgres: 'arn:s:postgres', hasura: 'arn:s:hasura', livekit: 'arn:s:livekit', livekitKeys: 'arn:s:livekitKeys', turn: 'arn:s:turn', defaultPresentation: 'arn:s:defaultPresentation' },
  fileSystemId: 'fs-0123', accessPoints: { spool: 'fsap-spool', handoff: 'fsap-handoff' },
  presentation: require(path.join(REPO_ROOT, 'automation', 'dist', 'environment.json')).defaultPresentation,
};
const manifests = (r: Raw, recording = true) => slotManifests(asConfig(r), { generation: 'g1', recording }, refs) as Obj[];
const deployment = (list: Obj[], slot = 'g1-1') => list.find((o) => o.kind === 'Deployment' && o.metadata.name === `slot-${slot}`)!;
const podContainers = (d: Obj): Obj[] => [...d.spec.template.spec.initContainers, ...d.spec.template.spec.containers];

/** The ECS Media stack of the twin: its task definitions' containers of slot g1-1, by name; its user data of g1-1. */
function ecsSide(r: Raw): { containers: Record<string, Obj>; files: Record<string, string> } {
  const app = new App({ context: require('../cdk.json').context, analyticsReporting: true });
  const media = Template.fromStack(buildApp(app, ecsTwin(r)).Media).toJSON() as { Resources: Record<string, Obj> };
  const containers: Record<string, Obj> = {};
  for (const res of Object.values(media.Resources)) {
    if (res.Type !== 'AWS::ECS::TaskDefinition' || !String(JSON.stringify(res.Properties.Family)).includes('-g1-1')) continue;
    for (const c of res.Properties.ContainerDefinitions) containers[c.Name] = { ...c, volumes: res.Properties.Volumes };
  }
  const template = Object.values(media.Resources).find((x) => x.Type === 'AWS::EC2::LaunchTemplate'
    && x.Properties.LaunchTemplateData.TagSpecifications[0].Tags.some((t: Obj) => t.Key === 'bbb:slot' && t.Value === 'g1-1'))!;
  const cloudConfig = zlib.gunzipSync(Buffer.from(template.Properties.LaunchTemplateData.UserData, 'base64')).toString('utf8');
  const files: Record<string, string> = {};
  const lines = cloudConfig.split('\n');
  lines.forEach((l, i) => {
    const m = /^ {2}- path: (\/etc\/bbb\/\S+)$/.exec(l);
    if (m) files[m[1]] = JSON.parse(lines[i + 2].replace(/^ {4}content: /, ''));
  });
  return { containers, files };
}

/**
 * The applier's check() of automation src/k8s-apply.ts on `list`, run by Node 24 on the TypeScript sources. The CI job
 * cdk has no automation/node_modules, so the packages the sources import resolve to empty classes here, and only for
 * an import from automation/src (the packages' own requires stay untouched): @smithy/signature-v4 of src/k8s.ts
 * (request signing) and, since landing E05, @aws-sdk/client-ecs of src/greenlight-setup.ts (through
 * src/greenlight-setup-eks.ts). check() calls neither. A new package import there fails this test with
 * ERR_MODULE_NOT_FOUND in CI until it is added to STUBS.
 */
function automation(input: unknown, ...lines: string[]): any {
  const script = [
    "import { registerHooks } from 'node:module';",
    "const STUBS = { '@smithy/signature-v4': 'export class SignatureV4 {}', '@aws-sdk/client-ecs': 'export class DescribeTasksCommand {} export class RunTaskCommand {} export class StopTaskCommand {}' };",
    "registerHooks({ resolve: (spec, ctx, next) => (Object.hasOwn(STUBS, spec) && ctx.parentURL?.includes('/automation/src/') ? { url: 'data:text/javascript,' + encodeURIComponent(STUBS[spec]), shortCircuit: true } : next(spec, ctx)) });",
    ...lines,
  ].join('\n');
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: path.join(REPO_ROOT, 'automation'), input: JSON.stringify(input) }).toString());
}
function guard(list: unknown[]): { ok: number; problems: string[] } {
  return automation(list,
    "const { check } = await import('./src/k8s-apply.ts');",
    "let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => { const r = check(JSON.parse(s)); process.stdout.write(JSON.stringify({ ok: r.ok.length, problems: r.problems })); });");
}
/** Landing E13: the applier's delete (removeManifests of src/k8s-apply.ts) on `list`, against a client that records each delete. */
function removed(list: unknown[], targetGroups: string[]): { removed: string[]; errors: string[] } {
  return automation({ list, targetGroups },
    "const { removeManifests } = await import('./src/k8s-apply.ts');",
    "let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', async () => { const { list, targetGroups } = JSON.parse(s); const out = { removed: [], errors: [] };",
    "  const client = { remove: async (ref) => { out.removed.push(`${ref.kind} ${ref.namespace ?? ''}/${ref.name}`); return 'deleted'; } };",
    "  const done = await removeManifests(client, list, { region: 'eu-central-1', targetGroups, log: () => {}, error: (l) => out.errors.push(l) });",
    "  if (done.some((d) => d.result !== 'deleted')) out.errors.push('not deleted: ' + JSON.stringify(done.filter((d) => d.result !== 'deleted')));",
    "  process.stdout.write(JSON.stringify(out)); });");
}

/**
 * Landing F11: the applier's apply (applyManifests of src/k8s-apply.ts) of `list` on a cluster that already holds the
 * slot Deployments with the replicas of `live` (the scaler's values), against a client that records what each apply
 * sends. Returns spec.replicas as sent per Deployment, null when the apply leaves the field out.
 */
function reapplied(list: unknown[], live: Record<string, number>): Record<string, number | null> {
  return automation({ list, live },
    "const { applyManifests } = await import('./src/k8s-apply.ts');",
    "let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', async () => { const { list, live } = JSON.parse(s); const out = {};",
    "  const existing = (ref) => ref.kind === 'Deployment' && Object.hasOwn(live, ref.name) ? { kind: 'Deployment', metadata: { name: ref.name, namespace: ref.namespace, resourceVersion: '1' }, spec: { replicas: live[ref.name] } } : undefined;",
    "  const client = { get: async (ref) => existing(ref), apply: async (ref, object) => { if (object.kind === 'Deployment') out[ref.name] = object.spec.replicas ?? null; return { created: false, object: { ...object, metadata: { ...object.metadata, resourceVersion: '2' } } }; } };",
    "  await applyManifests(client, list, { fieldManager: 'bbb-applier', force: true, region: 'eu-central-1', log: () => {} });",
    "  process.stdout.write(JSON.stringify(out)); });");
}

const VARIANTS: Record<string, (r: Raw) => void> = {
  eks: () => {},
  'recording off': (r) => { r.bbb.recording = false; },
  'recording.offHost on': (r) => { r.recording = { offHost: true }; },
  'collabora on': (r) => { r.collabora = { enabled: true }; },
  'no TURN hosts': (r) => { r.turn.hosts = 0; },
};

describe('platform eks, slot objects (E06)', () => {
  test.each(Object.keys(VARIANTS))('%s: every container of the pod runs what its ECS task container runs', (variant) => {
    const r = eksRaw(VARIANTS[variant]);
    const recording = r.bbb.recording;
    const pod = podContainers(deployment(manifests(r, recording)));
    const ecs = ecsSide(r).containers;
    // wait-for-base is the one ECS container the pod has not: its sidecars start redis and postgres first.
    expect(Object.keys(ecs).filter((n) => n !== 'wait-for-base').sort()).toEqual(pod.map((c) => c.name).sort());
    for (const c of pod) {
      const e = ecs[c.name];
      const at = `${variant} ${c.name}`;
      expect([at, c.image]).toEqual([at, lockedImage(lock, CONTAINER_IMAGES[c.name as keyof typeof CONTAINER_IMAGES], lock.generations.g1).ref]);
      expect([at, c.image]).toEqual([at, expect.stringMatching(/@sha256:[0-9a-f]{64}$/)]);
      const command = c.name === 'default-presentation' ? [e.EntryPoint[0], e.EntryPoint[1], `(\n${e.EntryPoint[2]}\n) || true`] : e.EntryPoint;
      expect([at, c.command, c.args]).toEqual([at, command, e.Command]);
      expect([at, (c.env ?? []).filter((v: Obj) => 'value' in v)]).toEqual([at, (e.Environment ?? []).map((v: Obj) => ({ name: v.Name, value: v.Value }))]);
      expect([at, (c.env ?? []).filter((v: Obj) => 'valueFrom' in v).map((v: Obj) => v.name).sort()]).toEqual([at, (e.Secrets ?? []).map((s: Obj) => s.Name).sort()]);
      expect([at, c.resources]).toEqual([at, { requests: { memory: `${e.MemoryReservation}Mi` } }]);
      // The mount paths: the ECS mount points, the tmpfs mounts, and the one SecretProviderClass mount; the writer of
      // the placeholder default.pdf mounts its directory.
      const ecsPaths = [...(e.MountPoints ?? []).map((m: Obj) => (c.name === 'default-presentation' ? path.posix.dirname(m.ContainerPath) : m.ContainerPath)),
        ...(e.LinuxParameters?.Tmpfs ?? []).map((t: Obj) => t.ContainerPath), ...(c.name === 'default-presentation' ? ['/mnt/secrets-store'] : [])];
      expect([at, (c.volumeMounts ?? []).map((m: Obj) => m.mountPath).sort()]).toEqual([at, ecsPaths.sort()]);
      for (const m of e.MountPoints ?? []) {
        const mine = (c.volumeMounts as Obj[]).find((x) => x.mountPath === m.ContainerPath);
        if (mine) expect([at, m.ContainerPath, mine.readOnly === true]).toEqual([at, m.ContainerPath, m.ReadOnly === true]);
      }
      // Capabilities: as on ECS, except that the guard allows no SYS_NICE or SYS_RESOURCE (livekit).
      const add = (e.LinuxParameters?.Capabilities?.Add ?? []).filter((x: string) => x === 'NET_ADMIN');
      expect([at, c.securityContext.capabilities]).toEqual([at, { drop: e.LinuxParameters.Capabilities.Drop, ...(add.length ? { add } : {}) }]);
      expect([at, c.securityContext.readOnlyRootFilesystem === true]).toEqual([at, e.ReadonlyRootFilesystem === true]);
      if (e.HealthCheck) expect([at, c.startupProbe.exec.command]).toEqual([at, e.HealthCheck.Command.slice(1)]);
      // Landing F15 (PE2e-F2): only recordings has a liveness probe; it restarts the container when rap_starter or
      // rap_caption_inbox is not running, with a grace of its own instead of the preStop sleep of eks.forcedDrainHours.
      expect([at, c.livenessProbe]).toEqual([at, c.name === 'recordings' ? {
        exec: { command: ['supervisorctl', 'status', 'rap_starter', 'rap_caption_inbox'] },
        initialDelaySeconds: 120, periodSeconds: 60, timeoutSeconds: 30, failureThreshold: 3, terminationGracePeriodSeconds: 60,
      } : undefined]);
    }
  });

  test.each(Object.keys(VARIANTS))('%s: the ConfigMap holds every host file the ECS user data writes, byte for byte', (variant) => {
    const r = eksRaw(VARIANTS[variant]);
    const configMap = manifests(r, r.bbb.recording).find((o) => o.kind === 'ConfigMap')!;
    const files = ecsSide(r).files;
    // The placeholder default.pdf is an emptyDir of the pod.
    const expected = Object.fromEntries(Object.entries(files).filter(([f]) => f !== '/etc/bbb/nginx/default.pdf').map(([f, content]) => [configKey(f), content]));
    expect(configMap.data).toEqual(expected);
  });

  test.each(Object.keys(VARIANTS))('%s: every object passes the content guard of the applier', (variant) => {
    const r = eksRaw(VARIANTS[variant]);
    const list = manifests(r, r.bbb.recording);
    expect(guard(list)).toEqual({ ok: list.length, problems: [] });
  });

  test('the guard refuses a slot pod with livekit\'s ECS capabilities (it is not weakened for the slots)', () => {
    const list = manifests(eksRaw());
    const d = JSON.parse(JSON.stringify(deployment(list)));
    d.spec.template.spec.containers.find((c: Obj) => c.name === 'livekit').securityContext.capabilities.add = ['SYS_NICE', 'SYS_RESOURCE'];
    expect(guard([d]).problems).toEqual([
      'manifest 0 (Deployment slot-g1-1): container livekit adds the capability SYS_NICE',
      'manifest 0 (Deployment slot-g1-1): container livekit adds the capability SYS_RESOURCE',
    ]);
  });

  test('per generation its service account, ConfigMap, SecretProviderClass and spool volume; per slot Service, PDB, Deployment and two bindings', () => {
    const list = manifests(eksRaw());
    expect(list.map((o) => `${o.kind} ${o.metadata.name}`)).toEqual([
      'ServiceAccount bbb-g1-slot', 'ConfigMap bbb-g1-host-files', 'SecretProviderClass bbb-g1-secrets', 'PersistentVolume bbb-g1-spool', 'PersistentVolumeClaim bbb-g1-spool',
      ...['g1-1', 'g1-2', 'g1-3'].flatMap((s) => [`Service slot-${s}`, `PodDisruptionBudget slot-${s}`, `Deployment slot-${s}`, `TargetGroupBinding slot-${s}-public`, `TargetGroupBinding slot-${s}-internal`]),
    ]);
    expect(list.filter((o) => o.kind !== 'PersistentVolume').every((o) => o.metadata.namespace === 'bbb-media')).toBe(true);
    expect(manifests(eksRaw((r) => { r.bbb.recording = false; }), false).some((o) => o.kind.startsWith('PersistentVolume'))).toBe(false);
    expect(manifests(eksRaw((r) => { r.recording = { offHost: true }; })).filter((o) => o.kind === 'PersistentVolume').map((o) => [o.metadata.name, o.spec.csi.volumeHandle]))
      .toEqual([['bbb-g1-spool', 'fs-0123::fsap-spool'], ['bbb-g1-handoff', 'fs-0123::fsap-handoff']]);
  });

  test('the slot pod: host network, one per node of its generation\'s pool, in its zone, protected, held for eks.forcedDrainHours', () => {
    const list = manifests(eksRaw());
    const grace = 72 * 3600;
    ['g1-1', 'g1-2', 'g1-3'].forEach((slot, i) => {
      const d = deployment(list, slot);
      expect(d.spec.replicas).toBe(0);
      expect(d.spec.strategy).toEqual({ type: 'Recreate' });
      const t = d.spec.template;
      expect(t.metadata.annotations).toEqual({ 'karpenter.sh/do-not-disrupt': 'true' });
      expect(t.spec.hostNetwork).toBe(true);
      expect(t.spec.dnsPolicy).toBe('ClusterFirstWithHostNet');
      expect(t.spec.enableServiceLinks).toBe(false);
      expect(t.spec.nodeSelector).toEqual({ 'karpenter.sh/nodepool': 'bbb-g1', 'topology.kubernetes.io/zone': ['eu-central-1a', 'eu-central-1b'][i % 2] });
      expect(t.spec.tolerations).toEqual([{ key: 'bbb-generation', operator: 'Equal', value: 'g1', effect: 'NoSchedule' }]);
      expect(t.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution).toEqual([{ labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'bbb-slot' } }, topologyKey: 'kubernetes.io/hostname' }]);
      expect(t.spec.terminationGracePeriodSeconds).toBe(grace);
      expect(t.spec.hostAliases.find((a: Obj) => a.ip === '10.7.7.5')).toEqual({ ip: '10.7.7.5', hostnames: ['redis'] });
      expect(t.spec.initContainers.map((c: Obj) => [c.name, c.restartPolicy ?? null])).toEqual([['init-lo', null], ['default-presentation', null], ['redis', 'Always'], ['postgres', 'Always']]);
      for (const c of t.spec.containers) expect([c.name, c.lifecycle]).toEqual([c.name, { preStop: { sleep: { seconds: grace } } }]);
      for (const c of t.spec.initContainers) expect([c.name, c.lifecycle]).toEqual([c.name, undefined]);
      expect(list.find((o) => o.kind === 'PodDisruptionBudget' && o.metadata.name === `slot-${slot}`)!.spec).toEqual({ maxUnavailable: 0, selector: { matchLabels: { 'bbb-slot': slot } } });
      for (const which of ['public', 'internal']) {
        expect(list.find((o) => o.kind === 'TargetGroupBinding' && o.metadata.name === `slot-${slot}-${which}`)!.spec)
          .toEqual({ serviceRef: { name: `slot-${slot}`, port: 8443 }, targetGroupARN: tgArn(slot, which), targetType: 'ip' });
      }
    });
    expect(podContainerNames(false).main).not.toContain('recordings');
  });

  // regression: PE2b finding F5 (stage pe2, 2026-12-06): bbb.maxHosts 2 -> 1 applied slot-g1-1 again with replicas 0,
  // which took the field back from the scaler and ended the meeting on it. The Terraform form hands the same objects
  // (tools/parity-check.mjs) to the same helper.
  test('F11: applied again with fewer slots, a running slot Deployment goes out without spec.replicas, an idle one with its 0', () => {
    const fewer = manifests(eksRaw((r) => { r.bbb.maxHosts = 2; r.scaler.minHostsSchedule.windows.forEach((w: Raw) => { w.minHosts = Math.min(w.minHosts, 2); }); }));
    expect(fewer.filter((o) => o.kind === 'Deployment').map((d) => [d.metadata.name, d.spec.replicas])).toEqual([['slot-g1-1', 0], ['slot-g1-2', 0]]);
    expect(reapplied(fewer, { 'slot-g1-1': 1, 'slot-g1-2': 0, 'slot-g1-3': 0 })).toEqual({ 'slot-g1-1': null, 'slot-g1-2': 0 });
    // A slot not yet in the cluster is created with the manifest's 0.
    expect(reapplied(fewer, {})).toEqual({ 'slot-g1-1': 0, 'slot-g1-2': 0 });
  });

  test('no secret value in any object: the environment names the Secret of the SecretProviderClass, which names the ARNs', () => {
    const list = manifests(eksRaw());
    const spc = list.find((o) => o.kind === 'SecretProviderClass')!;
    expect(JSON.parse(spc.spec.parameters.objects).map((o: Obj) => [o.objectAlias, o.objectName])).toEqual(Object.entries(refs.secretArns));
    for (const c of podContainers(deployment(list))) {
      for (const v of (c.env ?? []).filter((x: Obj) => 'valueFrom' in x)) expect(v.valueFrom.secretKeyRef.name).toBe('bbb-g1-secrets');
    }
  });

  // Landing E12c, PROOF-C1 Nr. 2: bbb-web's PasswordValidator wrote the meeting passwords of create and join at INFO.
  test('bbb-web in every slot pod: the ten loggers that write credentials, passwords or analytics lines at WARN, as on ECS', () => {
    const list = manifests(eksRaw());
    const ecs = ecsSide(eksRaw()).containers['bbb-web'].Environment.find((e: Obj) => e.Name === 'SPRING_APPLICATION_JSON').Value;
    for (const slot of ['g1-1', 'g1-2', 'g1-3']) {
      const web = deployment(list, slot).spec.template.spec.containers.find((c: Obj) => c.name === 'bbb-web');
      const value = web.env.find((e: Obj) => e.name === 'SPRING_APPLICATION_JSON').value;
      expect(JSON.parse(value)).toEqual({ logging: { level: Object.fromEntries([
        'api.MeetingService', 'api.ParamsProcessorUtil', 'api.model.validator.GetChecksumValidator', 'api.model.validator.PasswordValidator',
        'api.service.ValidationService', 'api.service.impl.BaseUrlRedirectValidator', 'presentation.DocumentConversionServiceImp',
        'presentation.imp.PresentationFileProcessor', 'web.controllers.ApiController', 'web.services.callback.CallbackUrlService',
      ].map((l) => [`org.bigbluebutton.${l}`, 'WARN'])) } });
      expect(value).toBe(ecs);
    }
  });
});

describe('platform eks, Media layer of the preview (E06, E06b)', () => {
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  const stacks = buildApp(app, loadConfig('eks', VALID));
  const assembly = app.synth();
  const media = Template.fromStack(stacks.Media);
  const all = media.toJSON().Resources as Record<string, Obj>;
  // The slots' resources; TURN (construct Turn, landing E08) is pinned in cdk/test/turn-eks.test.ts.
  const resources = Object.fromEntries(Object.entries(all).filter(([id]) => !id.startsWith('Turn')));
  // The same stage on platform ecs: its slots' target groups, host rules, roles and default presentation are the reference.
  const ecsApp = new App({ context: require('../cdk.json').context, analyticsReporting: true });
  const ecsResources = Template.fromStack(buildApp(ecsApp, ecsTwin(eksRaw())).Media).toJSON().Resources as Record<string, Obj>;
  const ofType = (r: Record<string, Obj>, type: string) => Object.entries(r).filter(([, x]) => x.Type === type);
  /** A CloudFormation value with each intrinsic as text, so that values of two templates compare. */
  const text = (v: any): string => (typeof v === 'string' ? v : v.Ref ? `<Ref:${v.Ref}>` : v['Fn::GetAtt'] ? `<Att:${v['Fn::GetAtt'].join('.')}>`
    : v['Fn::ImportValue'] ? `<Import:${v['Fn::ImportValue']}>` : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]) : JSON.stringify(v));
  const statements = (r: Record<string, Obj>, roleId: string) => ofType(r, 'AWS::IAM::Policy')
    .filter(([, p]) => (p.Properties.Roles ?? []).some((x: Obj) => x.Ref === roleId)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement);

  test('the preview builds Network, Data, Registry, Cluster, Frontend (E05), Media and Scaler (E07); Media deploys after Frontend', () => {
    expect(Object.keys(stacks)).toEqual(['Network', 'Data', 'Registry', 'Cluster', 'Frontend', 'Media', 'Scaler']);
    // The host rules sit on the Frontend's listeners: Media must deploy after it and be deleted before it.
    expect(stacks.Media.dependencies).toContain(stacks.Frontend);
    expect(assembly.getStackArtifact(stacks.Media.artifactId).dependencies.map((d) => d.id)).toEqual(expect.arrayContaining([stacks.Frontend.artifactId]));
  });

  test('two target groups per slot as on ECS (same ids, health, deregistration delay 30 s, matcher 200), but type ip with the cluster name tag', () => {
    const groups = ofType(resources, 'AWS::ElasticLoadBalancingV2::TargetGroup');
    expect(groups).toHaveLength(6);
    for (const [id, g] of groups) {
      const { TargetType, Tags, ...rest } = g.Properties;
      expect(TargetType).toBe('ip');
      expect(Tags).toEqual(expect.arrayContaining([{ Key: EKS_CLUSTER_NAME_TAG, Value: 'bbb-eks' }]));
      const { TargetType: ecsType, Tags: _ecsTags, ...ecsRest } = ecsResources[id].Properties;
      expect(ecsType).toBe('instance');
      expect(rest).toEqual(ecsRest);
      expect(rest.TargetGroupAttributes).toEqual(expect.arrayContaining([{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }]));
      expect(rest.Matcher).toEqual({ HttpCode: '200' });
    }
  });

  test('the host rule gN-k.bbb.<domain> of each slot on both Frontend HTTPS listeners, as the ECS slots have them', () => {
    const rules = ofType(resources, 'AWS::ElasticLoadBalancingV2::ListenerRule');
    expect(rules.map(([id]) => id).sort()).toEqual(ofType(ecsResources, 'AWS::ElasticLoadBalancingV2::ListenerRule').map(([id]) => id).sort());
    expect(rules).toHaveLength(6);
    for (const [id, r] of rules) {
      expect(r.Properties).toEqual(ecsResources[id].Properties);
      expect(text(r.Properties.ListenerArn)).toMatch(/^<Import:Bbb-eks-Frontend:ExportsOutputRef(Internal)?AlbHttps/);
    }
    const hosts = rules.map(([, r]) => `${r.Properties.Priority} ${r.Properties.Conditions[0].HostHeaderConfig.Values[0]}`).sort();
    expect([...new Set(hosts)]).toEqual(['101 g1-1.bbb.conference.example.com', '102 g1-2.bbb.conference.example.com', '103 g1-3.bbb.conference.example.com']);
  });

  test('Pod Identity of the slots: one role per generation that reads exactly what the ECS execution roles of its slots read', () => {
    const [[, association]] = ofType(resources, 'AWS::EKS::PodIdentityAssociation');
    expect(ofType(resources, 'AWS::EKS::PodIdentityAssociation')).toHaveLength(1);
    expect([association.Properties.ClusterName, association.Properties.Namespace, association.Properties.ServiceAccount]).toEqual(['bbb-eks', 'bbb-media', 'bbb-g1-slot']);
    const roleId = association.Properties.RoleArn['Fn::GetAtt'][0];
    expect(resources[roleId].Properties.AssumeRolePolicyDocument.Statement).toEqual([{ Action: ['sts:AssumeRole', 'sts:TagSession'], Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } }, Effect: 'Allow', Principal: { Service: 'pods.eks.amazonaws.com' } }]);
    const own = statements(resources, roleId);
    expect(own).toHaveLength(2);
    const read = own.find((x: Obj) => x.Action.includes('secretsmanager:GetSecretValue'));
    expect(read.Action).toEqual(['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue']);
    const arns = [read.Resource].flat().map(text).sort();
    expect(arns).toHaveLength(7);
    // The ECS execution roles of g1 (base and meet task), together: the same seven secrets, read the same way.
    const execution = ofType(ecsResources, 'AWS::IAM::Role').filter(([id]) => /^Generationg1Roles(base|meet)ExecutionRole/.test(id)).map(([id]) => id);
    expect(execution).toHaveLength(2);
    const ecsStatements = execution.flatMap((id) => statements(ecsResources, id));
    const ecsRead = ecsStatements.filter((x: Obj) => JSON.stringify(x.Action).includes('secretsmanager:GetSecretValue'));
    expect([...new Set(ecsRead.flatMap((x: Obj) => [x.Resource].flat().map(text)))].sort()).toEqual(arns);
    const kms = own.find((x: Obj) => x.Action === 'kms:Decrypt');
    expect(Object.keys(kms.Condition.StringEquals).sort()).toEqual(['kms:EncryptionContext:SecretARN', 'kms:ViaService']);
    expect(kms.Condition.StringEquals['kms:ViaService']).toBe('secretsmanager.eu-central-1.amazonaws.com');
    expect([kms.Condition.StringEquals['kms:EncryptionContext:SecretARN']].flat().map(text).sort()).toEqual(arns);
    const ecsKms = ecsStatements.filter((x: Obj) => x.Action === 'kms:Decrypt' && x.Condition?.StringEquals?.['kms:ViaService']?.startsWith('secretsmanager.'));
    expect([...new Set(ecsKms.flatMap((x: Obj) => [x.Condition.StringEquals['kms:EncryptionContext:SecretARN']].flat().map(text)))].sort()).toEqual(arns);
    expect(text(kms.Resource)).toBe(text(ecsKms[0].Resource));
  });

  test('the default-presentation helper of the ECS Media stack: same secret, helper rights and pinned file', () => {
    for (const type of ['Custom::DefaultPresentation', 'AWS::SecretsManager::Secret']) {
      const [[id, x]] = ofType(resources, type);
      expect(ofType(resources, type)).toHaveLength(1);
      expect(x.Properties).toEqual(ecsResources[id].Properties);
    }
    const [[roleId]] = ofType(resources, 'AWS::IAM::Role').filter(([id]) => id.startsWith('DefaultPresentationHelperRole'));
    expect(statements(resources, roleId)).toEqual(statements(ecsResources, roleId));
  });

  test('one applier call per generation: the Cluster layer\'s applier, the helper\'s contract, 16 minutes, after the Pod Identity and the stored default.pdf', () => {
    const calls = ofType(resources, 'Custom::K8sApply');
    expect(calls).toHaveLength(1);
    expect(ofType(all, 'Custom::K8sApply').map(([id]) => id).filter((id) => !id.startsWith('Generation'))).toEqual([expect.stringMatching(/^TurnK8sApply/)]);
    media.hasResourceProperties('Custom::K8sApply', {
      ServiceToken: { 'Fn::ImportValue': Match.stringLikeRegexp('^Bbb-eks-Cluster:ExportsOutputFnGetAttK8sApplyFunction') },
      ClusterName: 'bbb-eks', Manifests: Match.anyValue(), Endpoint: Match.anyValue(), CaData: Match.anyValue(), Region: 'eu-central-1',
      ServiceTimeout: '960',
    });
    const [[, call]] = calls;
    const after = (call.DependsOn as string[]).map((d) => resources[d].Type).sort();
    expect(after).toEqual(['AWS::EKS::PodIdentityAssociation', 'AWS::IAM::Policy', 'AWS::IAM::Role', 'Custom::DefaultPresentation']);
    // The manifests read the secrets through the service account the association names.
    expect(text(call.Properties.Manifests)).toContain('"serviceAccountName":"bbb-g1-slot"');
    // Landing E11: the generation's own target groups (two per slot) are the only ones its bindings may fill, and its
    // delete removes its objects (the generation left the configuration).
    const groups = ofType(resources, 'AWS::ElasticLoadBalancingV2::TargetGroup').map(([id]) => id).filter((id) => id.startsWith('Generationg1'));
    expect(groups.length).toBeGreaterThanOrEqual(2);
    expect([...JSON.stringify(call.Properties.TargetGroups).matchAll(/"Ref":"(\w+)"/g)].map((m) => m[1]).sort()).toEqual(groups.sort());
    expect(call.Properties.OnDelete).toBe('delete');
  });

  // Landing E06c: the generation guard of platform eks (EksGenerationGuard).
  const guardOf = (r: Record<string, Obj>) => ofType(r, 'Custom::GenerationGuard');
  const byPrefix = (type: string, prefix: string) => ofType(resources, type).filter(([id]) => id.startsWith(prefix));

  test('the generation guard: every slot of the stack as on ECS, its own kube function, after every slot applier call', () => {
    const [[, guard], ...more] = guardOf(resources);
    expect(more).toHaveLength(0);
    const [[, ecsGuard]] = guardOf(ecsResources);
    const { ServiceToken, ServiceTimeout, KubeFunction, ...props } = guard.Properties;
    expect(props).toEqual({ Project: 'scalable-bigbluebutton', Stage: 'eks', Slots: ecsGuard.Properties.Slots });
    expect(props.Slots).toEqual(['g1-1', 'g1-2', 'g1-3']);
    expect(ServiceTimeout).toBe('960');
    const [[kubeId]] = byPrefix('AWS::Lambda::Function', 'GenerationGuardKube');
    expect(KubeFunction).toEqual({ Ref: kubeId });
    const [[helperId, helper]] = byPrefix('AWS::Lambda::Function', 'GenerationGuardHelper');
    expect(ServiceToken).toEqual({ 'Fn::GetAtt': [helperId, 'Arn'] });
    expect(helper.Properties.Handler).toBe('index.generationGuardEks');
    expect(helper.Properties.VpcConfig).toBeUndefined();
    // Deleted before the applier calls that delete the slot Deployments, changed after them.
    const appliers = ofType(resources, 'Custom::K8sApply').map(([id]) => id);
    expect(appliers.length).toBeGreaterThan(0);
    expect(guard.DependsOn).toEqual(expect.arrayContaining(appliers));
  });

  test('the guard helper may invoke its kube function and read this stack, nothing else (no Auto Scaling right)', () => {
    const [[roleId]] = byPrefix('AWS::IAM::Role', 'GenerationGuardHelperRole');
    const [[kubeId]] = byPrefix('AWS::Lambda::Function', 'GenerationGuardKube');
    const s = statements(resources, roleId);
    expect(s.map((x: Obj) => x.Action)).toEqual([['logs:CreateLogStream', 'logs:PutLogEvents'], ['kms:Decrypt', 'kms:GenerateDataKey'], 'lambda:InvokeFunction', 'cloudformation:DescribeStacks']);
    expect(s[2].Resource).toEqual({ 'Fn::GetAtt': [kubeId, 'Arn'] });
    expect(s[3].Resource).toEqual({ Ref: 'AWS::StackId' });
    expect(JSON.stringify(s)).not.toContain('autoscaling:');
  });

  test('the guard\'s kube function: KUBE_CALLS guard, in the isolated subnets with the applier\'s group, access entry bbb-generation-guard without access policy', () => {
    const [[kubeId, kube]] = byPrefix('AWS::Lambda::Function', 'GenerationGuardKube');
    const p = kube.Properties;
    expect(p.Handler).toBe('index.kube');
    expect(p.Environment.Variables.KUBE_CALLS).toBe('guard');
    expect(Object.keys(p.Environment.Variables).sort()).toEqual(['CLUSTER_CA', 'CLUSTER_ENDPOINT', 'CLUSTER_NAME', 'KUBE_CALLS']);
    expect(p.ReservedConcurrentExecutions).toBe(1);
    expect(p.Timeout).toBe(30);
    const scalerKube = Template.fromStack(stacks.Scaler).toJSON().Resources as Record<string, Obj>;
    const [[, theirs]] = ofType(scalerKube, 'AWS::Lambda::Function').filter(([, f]) => f.Properties.Handler === 'index.kube');
    // The same cluster values as the scaler's kube function (only KUBE_CALLS differs), and the same place in the VPC.
    const { KUBE_CALLS: _mine, ...cluster } = p.Environment.Variables;
    const { KUBE_CALLS: theirCalls, ...theirCluster } = theirs.Properties.Environment.Variables;
    expect(theirCalls).toBe('scaler');
    expect(Object.fromEntries(Object.entries(cluster).map(([k, v]) => [k, text(v)]))).toEqual(Object.fromEntries(Object.entries(theirCluster).map(([k, v]) => [k, text(v)])));
    expect(text(p.VpcConfig.SecurityGroupIds[0])).toBe(text(theirs.Properties.VpcConfig.SecurityGroupIds[0]));
    expect(p.VpcConfig.SubnetIds.map(text)).toEqual(theirs.Properties.VpcConfig.SubnetIds.map(text));
    const [[accessId, access]] = byPrefix('AWS::EKS::AccessEntry', 'GenerationGuardKubeAccess');
    expect(access.Properties.KubernetesGroups).toEqual(['bbb-generation-guard']);
    expect(access.Properties.Type).toBe('STANDARD');
    expect(access.Properties.AccessPolicies).toBeUndefined();
    const [[roleId]] = byPrefix('AWS::IAM::Role', 'GenerationGuardKubeRole');
    expect(access.Properties.PrincipalArn).toEqual({ 'Fn::GetAtt': [roleId, 'Arn'] });
    const [[policyId]] = byPrefix('AWS::IAM::Policy', 'GenerationGuardKubeRoleDefaultPolicy');
    expect(kube.DependsOn).toEqual([policyId, accessId]);
    // Its role: its log stream, the log key and its network interfaces only.
    const s = statements(resources, roleId);
    expect(s.map((x: Obj) => (x.Resource === '*' ? [x.Action].flat().every((a: string) => /^ec2:(\w+NetworkInterfaces?|DescribeSubnets|\w+PrivateIpAddresses)$/.test(a)) : 'own'))).toEqual(['own', 'own', true]);
  });

  test('assets/k8s/rbac.json lets bbb-generation-guard only read Deployments and pods of bbb-media and the nodes', () => {
    const rbac = require('../../assets/k8s/rbac.json') as Obj[];
    const role = rbac.find((o) => o.kind === 'Role' && o.metadata.name === 'bbb-generation-guard')!;
    expect(role.metadata.namespace).toBe('bbb-media');
    expect([...new Set(role.rules.flatMap((r: Obj) => r.verbs))].sort()).toEqual(['get', 'list', 'watch']);
    const bound = rbac.filter((o) => /Binding$/.test(o.kind) && o.subjects.some((s: Obj) => s.kind === 'Group' && s.name === 'bbb-generation-guard'));
    expect(bound.map((b) => `${b.kind}:${b.roleRef.name}`).sort()).toEqual(['ClusterRoleBinding:bbb-scaler-nodes', 'RoleBinding:bbb-generation-guard']);
    const nodes = rbac.find((o) => o.kind === 'ClusterRole' && o.metadata.name === 'bbb-scaler-nodes')!;
    expect([...new Set(nodes.rules.flatMap((r: Obj) => r.verbs))].sort()).toEqual(['get', 'list', 'watch']);
  });
});

// Landing E09b (E06c-verify mutants V02, V03): config/valid/eks-retiring.json, g2 current and g1 retiring, the case the
// guard is for. Since landing E13 with the repository's generations.lock.json, whose g2 runs the image set of g1.
describe('platform eks, a retiring generation (E09b)', () => {
  const config = loadConfig('eks-retiring', VALID);
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  const stacks = buildApp(app, config);
  const resources = Template.fromStack(stacks.Media).toJSON().Resources as Record<string, Obj>;
  const ofType = (type: string) => Object.entries(resources).filter(([, x]) => x.Type === type);
  const appliers = ofType('Custom::K8sApply').filter(([id]) => !id.startsWith('Turn'));

  test('one applier call per generation, g1 and g2, each with its own slots', () => {
    expect(config.bbb.retiring).toEqual([{ generation: 'g1', recording: true }]);
    expect(appliers.map(([id]) => id.match(/^Generationg(\d)/)?.[1])).toEqual(['1', '2']);
    const text = (m: any) => JSON.stringify(m);
    expect(text(appliers[0][1].Properties.Manifests)).toContain('slot-g1-3');
    expect(text(appliers[0][1].Properties.Manifests)).not.toContain('slot-g2-');
    expect(text(appliers[1][1].Properties.Manifests)).toContain('slot-g2-3');
  });

  test('the guard lists the slots of both generations, in the order of their numbers, and waits for both applier calls', () => {
    const guards = ofType('Custom::GenerationGuard');
    expect(guards).toHaveLength(1);
    const [[, guard]] = guards;
    expect(guard.Properties.Slots).toEqual(['g1-1', 'g1-2', 'g1-3', 'g2-1', 'g2-2', 'g2-3']);
    expect(guard.DependsOn).toEqual(expect.arrayContaining(appliers.map(([id]) => id)));
  });

  // Landing E12b (E11-verify mutant K02): each call names the target groups of its own generation's slots only.
  test('each generation\'s call has the target groups of its own slots, two per slot, none of the other generation', () => {
    const groups = (g: string) => ofType('AWS::ElasticLoadBalancingV2::TargetGroup').map(([id]) => id).filter((id) => id.startsWith(`Generation${g}`)).sort();
    for (const [i, g] of [[0, 'g1'], [1, 'g2']] as const) {
      expect(groups(g)).toHaveLength(6);
      expect([...JSON.stringify(appliers[i][1].Properties.TargetGroups).matchAll(/"Ref":"(\w+)"/g)].map((m) => m[1]).sort()).toEqual(groups(g));
    }
  });

  // Landing E13 (E10-prep M12): g1 leaves the configuration. Its applier call, Pod Identity and target groups leave the
  // Media stack, so CloudFormation deletes the call (OnDelete delete) after the guard took the slots of g2 alone; that
  // delete removes every object of g1's list, and none of g2's.
  test('g1 removed: its resources leave the stack, the guard lists g2 alone, and the delete of its call removes every object of g1', () => {
    const { stage, ...raw } = JSON.parse(JSON.stringify(config));
    raw.bbb.retiring = [];
    const after = Template.fromStack(buildApp(new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true }), parseConfig(stage, raw)).Media).toJSON().Resources as Record<string, Obj>;
    const g1 = (r: Record<string, Obj>) => Object.keys(r).filter((id) => id.startsWith('Generationg1'));
    expect(g1(resources).length).toBeGreaterThan(0);
    expect(g1(after)).toEqual([]);
    expect(Object.entries(after).filter(([id, x]) => x.Type === 'Custom::K8sApply' && !id.startsWith('Turn')).map(([id]) => id)).toEqual([expect.stringMatching(/^Generationg2K8sApply/)]);
    expect(Object.values(after).find((x) => x.Type === 'Custom::GenerationGuard')!.Properties.Slots).toEqual(['g2-1', 'g2-2', 'g2-3']);

    const list = slotManifests(config, { generation: 'g1', recording: true }, refs) as Obj[];
    const objects = list.map((o) => `${o.kind} ${o.metadata.namespace ?? ''}/${o.metadata.name}`);
    const result = removed(list, ['g1-1', 'g1-2', 'g1-3'].flatMap((s) => [tgArn(s, 'public'), tgArn(s, 'internal')]));
    expect(result.errors).toEqual([]);
    expect([...result.removed].sort()).toEqual([...objects].sort());
    expect([...new Set(list.map((o) => o.kind))].sort()).toEqual(expect.arrayContaining(['ConfigMap', 'Deployment', 'SecretProviderClass', 'ServiceAccount', 'TargetGroupBinding']));
    // Landing T15 (E13 verifier point 3): the delete removes only what g1's list names, so g2 keeps its objects when no
    // object of g2's list has the kind, namespace and name of one of g1's (the line before T15 read g1's list alone).
    const g2 = (slotManifests(config, { generation: 'g2', recording: true }, refs) as Obj[]).map((o) => `${o.kind} ${o.metadata.namespace ?? ''}/${o.metadata.name}`);
    expect(g2).toHaveLength(objects.length);
    expect(g2.filter((o) => result.removed.includes(o))).toEqual([]);
  });
});
