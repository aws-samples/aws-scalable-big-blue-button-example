import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { loadEksLock } from '../lib/eks-cluster-stack';
import { EFS_CSI_SERVICE_ACCOUNT, GREENLIGHT_SETUP_SECONDS, OBSERVABILITY_CONFIGURATION, OBSERVABILITY_SERVICE_ACCOUNT, SECRETS_STORE_CONFIGURATION } from '../lib/frontend-eks';
import { FRONTEND_RUN, millicores } from '../lib/frontend-k8s';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan E05, eks-design.md 14)
// Landing E05: the Frontend layer of platform eks. The Kubernetes workloads are checked against the ECS task
// definitions the same configuration gets with platform ecs (environment, secrets, probes, ports, CPU and memory,
// commands, one-off containers, mounts); no secret value in the template; Pod Identity, add-ons, bindings, order.

const VALID = path.join(CONFIG_DIR, 'valid');
const context = require('../cdk.json').context;
const eksConfig = loadConfig('eks', VALID);

function frontend(config: Record<string, any>, preview: boolean): Template {
  const app = new App({ context: { ...context, ...(preview ? { eksPreview: 'true' } : {}) }, analyticsReporting: true });
  const stacks = buildApp(app, config as any);
  app.synth();
  return Template.fromStack(stacks.Frontend);
}
const eks = frontend(eksConfig, true);
// The same stage with platform ecs: the reference the Kubernetes objects are compared with.
const ecsConfig = JSON.parse(JSON.stringify(eksConfig));
ecsConfig.platform = 'ecs';
delete ecsConfig.eks;
const ecs = frontend(ecsConfig, false);

/** A CloudFormation value with each intrinsic replaced by <Ref:id>, <Att:id.attr> or <Import:name>. */
const text = (v: any): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : v.Ref ? `<Ref:${v.Ref}>` : v['Fn::GetAtt'] ? `<Att:${v['Fn::GetAtt'].join('.')}>`
  : v['Fn::ImportValue'] ? `<Import:${v['Fn::ImportValue']}>` : v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]));
const applies = eks.findResources('Custom::K8sApply');
const list = (id: string): any[] => JSON.parse(text(applies[id].Properties.Manifests));
const base = list('K8sApplyFrontend');
const setupList = list('K8sApplySetup');
const greenlightList = list('K8sApplyGreenlight');
const all = [...base, ...setupList, ...greenlightList];
const names = (l: any[]) => l.map((m) => `${m.kind} ${m.metadata.namespace ? `${m.metadata.namespace}/` : ''}${m.metadata.name}`);
const WORKLOADS = ['scalelite-api', 'scalelite-nginx', 'scalelite-poller', 'scalelite-recording-importer', 'greenlight'];
const SECRET_HOLDERS = ['scalelite-api', 'scalelite-poller', 'scalelite-recording-importer', 'greenlight', 'greenlight-setup'];

const taskDefinition = (family: string) => Object.values(ecs.findResources('AWS::ECS::TaskDefinition')).find((r) => r.Properties.Family === `bbb-eks-${family}`)!.Properties;
const podOf = (name: string) => all.find((m) => (m.kind === 'Deployment' || m.kind === 'Job') && m.metadata.name === name)!.spec.template.spec;
/** ENV name -> `<arn>` or `<arn>:<field>::` (the ECS valueFrom), from the workload's SecretProviderClass. */
function secretSources(name: string): Record<string, string> {
  const spc = base.find((m) => m.kind === 'SecretProviderClass' && m.metadata.name === name);
  if (!spc) return {};
  const out: Record<string, string> = {};
  for (const o of JSON.parse(spc.spec.parameters.objects)) {
    if (o.jmesPath) for (const j of o.jmesPath) out[j.objectAlias] = `${o.objectName}:${j.path}::`;
    else out[o.objectAlias] = o.objectName;
  }
  return out;
}

describe('platform eks, Frontend layer (E05): the workloads are the ECS task definitions', () => {
  test.each([...WORKLOADS, 'greenlight-setup'])('%s: image, environment, secrets, command, CPU and memory, ports, probes and mounts as its task definition', (name) => {
    const td = taskDefinition(name);
    const [main, ...extra] = td.ContainerDefinitions;
    const pod = podOf(name);
    const [c] = pod.containers;
    expect(pod.containers).toHaveLength(1);
    expect(c.name).toBe(name);
    expect(c.image).toBe(text(main.Image));
    expect(c.command).toEqual(main.EntryPoint);
    expect(c.args).toEqual(main.Command);
    const env = Object.fromEntries(c.env.filter((e: any) => e.value !== undefined).map((e: any) => [e.name, e.value]));
    expect(env).toEqual(Object.fromEntries((main.Environment ?? []).map((e: any) => [e.Name, text(e.Value)])));
    // Each secret: a key of the workload's mirrored Secret, whose source is exactly the ECS valueFrom.
    const secretEnv = c.env.filter((e: any) => e.valueFrom);
    expect(secretEnv.every((e: any) => e.valueFrom.secretKeyRef.name === name && e.valueFrom.secretKeyRef.key === e.name)).toBe(true);
    const sources = secretSources(name);
    expect(Object.fromEntries(secretEnv.map((e: any) => [e.name, sources[e.name]]))).toEqual(Object.fromEntries((main.Secrets ?? []).map((s: any) => [s.Name, text(s.ValueFrom)])));
    expect(c.resources).toEqual({ requests: { cpu: millicores(Number(td.Cpu)), memory: `${td.Memory}Mi` }, limits: { cpu: millicores(Number(td.Cpu)), memory: `${td.Memory}Mi` } });
    expect((c.ports ?? []).map((p: any) => p.containerPort)).toEqual((main.PortMappings ?? []).map((p: any) => p.ContainerPort));
    if (main.HealthCheck) {
      const h = main.HealthCheck;
      expect(c.livenessProbe).toEqual({ exec: { command: h.Command.slice(1) }, periodSeconds: h.Interval, timeoutSeconds: h.Timeout, failureThreshold: h.Retries });
      expect(c.startupProbe).toEqual({ exec: { command: h.Command.slice(1) }, periodSeconds: h.Interval, timeoutSeconds: h.Timeout, failureThreshold: Math.ceil(h.StartPeriod / h.Interval) + h.Retries });
    } else {
      expect(c.livenessProbe).toBeUndefined();
    }
    // Mounts: every ECS mount point at the same path and mode (EFS or task-local); plus the secrets volume when it has secrets,
    // and (landing F4) the writable emptyDirs of FRONTEND_RUN, which ECS does not need: its tasks run as the image's root.
    const writable = FRONTEND_RUN[name].writable.map((v) => v.volume);
    const mounts = c.volumeMounts.filter((m: any) => m.name !== 'secrets-store' && !writable.includes(m.name)).map((m: any) => `${m.mountPath} ${m.readOnly}`).sort();
    expect(mounts).toEqual((main.MountPoints ?? []).map((m: any) => `${m.ContainerPath} ${m.ReadOnly}`).sort());
    expect(c.volumeMounts.some((m: any) => m.name === 'secrets-store')).toBe(SECRET_HOLDERS.includes(name));
    // The one-off containers: init containers with the same image, entry point, command and mounts; then F4's seed containers.
    const seeds = FRONTEND_RUN[name].writable.filter((v) => v.seed).map((v) => `${v.volume}-seed`);
    expect(pod.initContainers.slice(pod.initContainers.length - seeds.length).map((i: any) => i.name)).toEqual(seeds);
    expect(pod.initContainers.slice(0, pod.initContainers.length - seeds.length).map((i: any) => [i.name, i.image, i.command, i.args, i.volumeMounts.map((m: any) => `${m.mountPath} ${m.readOnly}`)]))
      .toEqual(extra.map((x: any) => [x.Name, text(x.Image), x.EntryPoint, x.Command, (x.MountPoints ?? []).map((m: any) => `${m.ContainerPath} ${m.ReadOnly}`)]));
  });

  test('EFS: one static PersistentVolume per access point, the EFS CSI driver with TLS and IAM, claimed in bbb-frontend; no host path', () => {
    const pvs = base.filter((m) => m.kind === 'PersistentVolume');
    expect(pvs.map((p) => [p.metadata.name, p.spec.csi.driver, p.spec.mountOptions, p.spec.claimRef, p.spec.hostPath, p.spec.local])).toEqual(['spool', 'recordings', 'published', 'greenlight'].map((n) =>
      [`bbb-frontend-${n}`, 'efs.csi.aws.com', ['tls', 'iam'], { namespace: 'bbb-frontend', name: n }, undefined, undefined]));
    expect(pvs.every((p) => /^<Import:Bbb-eks-Data:ExportsOutputRefFileSystem[0-9A-F]{8}[0-9A-F]+>::<Import:Bbb-eks-Data:ExportsOutputRef\w+AccessPoint\w+>$/.test(p.spec.csi.volumeHandle))).toBe(true);
    expect(base.filter((m) => m.kind === 'PersistentVolumeClaim').map((p) => [p.metadata.name, p.spec.volumeName, p.spec.storageClassName])).toEqual(['spool', 'recordings', 'published', 'greenlight'].map((n) => [n, `bbb-frontend-${n}`, '']));
  });

  test('no secret value: secrets are ARNs in SecretProviderClasses read with Pod Identity, mirrored per workload; no Secret object', () => {
    const json = JSON.stringify(Object.values(applies).map((a) => a.Properties)) + JSON.stringify(eks.findResources("AWS::EKS::PodIdentityAssociation"));
    expect(json).not.toMatch(/resolve:secretsmanager|SecretString|secretValue/);
    expect(all.filter((m) => m.kind === 'Secret')).toEqual([]);
    const spcs = base.filter((m) => m.kind === 'SecretProviderClass');
    expect(spcs.map((s) => s.metadata.name)).toEqual(SECRET_HOLDERS);
    for (const s of spcs) {
      expect(s.spec.parameters.usePodIdentity).toBe('true');
      expect(s.spec.parameters.region).toBe('eu-central-1');
      for (const o of JSON.parse(s.spec.parameters.objects)) expect(o.objectName).toMatch(/^(<Import:Bbb-eks-Data:|<Ref:)/);
      expect(s.spec.secretObjects).toEqual([{ secretName: s.metadata.name, type: 'Opaque', data: s.spec.secretObjects[0].data }]);
    }
    // Every pod mounts its own class only.
    for (const n of SECRET_HOLDERS) expect(podOf(n).volumes.find((v: any) => v.csi)?.csi).toEqual({ driver: 'secrets-store.csi.k8s.io', readOnly: true, volumeAttributes: { secretProviderClass: n } });
  });

  test('Pod Identity: one role per workload with secrets, reading exactly the secrets of its ECS execution role', () => {
    const assoc = Object.values(eks.findResources('AWS::EKS::PodIdentityAssociation')).map((a) => a.Properties);
    expect(assoc.map((a) => [a.ClusterName, a.Namespace, a.ServiceAccount])).toEqual(SECRET_HOLDERS.map((n) => ['bbb-eks', 'bbb-frontend', n]));
    const policies = eks.findResources('AWS::IAM::Policy');
    for (const a of assoc) {
      const roleId = a.RoleArn['Fn::GetAtt'][0];
      const role = eks.findResources('AWS::IAM::Role')[roleId];
      expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([{ Action: ['sts:AssumeRole', 'sts:TagSession'], Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } }, Effect: 'Allow', Principal: { Service: 'pods.eks.amazonaws.com' } }]);
      const [policy] = Object.values(policies).filter((p) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId));
      const read = policy.Properties.PolicyDocument.Statement.find((s: any) => s.Action.includes('secretsmanager:GetSecretValue'));
      const exec = Object.values(ecs.findResources('AWS::IAM::Policy')).flatMap((p) => p.Properties.PolicyDocument.Statement)
        .filter((s: any) => JSON.stringify(s.Action).includes('secretsmanager:GetSecretValue'));
      const wanted = [...new Set(Object.values(secretSources(a.ServiceAccount)).map((v) => v.replace(/:[a-z]+::$/, '')))].sort();
      expect([read.Resource].flat().map(text).sort()).toEqual(wanted);
      expect(exec.some((s: any) => JSON.stringify([s.Resource].flat().map(text).sort()) === JSON.stringify(wanted))).toBe(true);
      const kms = policy.Properties.PolicyDocument.Statement.find((s: any) => s.Action === 'kms:Decrypt');
      expect([kms.Condition.StringEquals['kms:EncryptionContext:SecretARN']].flat().map(text).sort()).toEqual(wanted);
    }
  });

  test('add-ons: EFS CSI driver with the Pod Identity of its node plugin, Secrets Store provider with the mirror on, versions from eks.lock.json', () => {
    const lock = loadEksLock('1.37');
    const addons = Object.values(eks.findResources('AWS::EKS::Addon')).map((a) => a.Properties);
    expect(addons.map((a) => [a.AddonName, a.AddonVersion, a.ClusterName, a.ResolveConflicts, a.PreserveOnDelete, a.ConfigurationValues, (a.PodIdentityAssociations ?? []).map((p: any) => p.ServiceAccount)])).toEqual([
      ['aws-efs-csi-driver', lock['aws-efs-csi-driver'].version, 'bbb-eks', 'OVERWRITE', false, undefined, [EFS_CSI_SERVICE_ACCOUNT]],
      ['aws-secrets-store-csi-driver-provider', lock['aws-secrets-store-csi-driver-provider'].version, 'bbb-eks', 'OVERWRITE', false, SECRETS_STORE_CONFIGURATION, []],
      // Landing E09: the container logs (cdk/test/eks-operations.test.ts).
      ['amazon-cloudwatch-observability', lock['amazon-cloudwatch-observability'].version, 'bbb-eks', 'OVERWRITE', false, OBSERVABILITY_CONFIGURATION, [OBSERVABILITY_SERVICE_ACCOUNT]],
    ]);
    const efsRole = addons[0].PodIdentityAssociations[0].RoleArn['Fn::GetAtt'][0];
    const [policy] = Object.values(eks.findResources('AWS::IAM::Policy')).filter((p) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === efsRole));
    expect(policy.Properties.PolicyDocument.Statement.map((s: any) => [s.Action, s.Condition.StringEquals['elasticfilesystem:AccessPointArn'].length])).toEqual([['elasticfilesystem:ClientMount', 4], ['elasticfilesystem:ClientWrite', 3]]);
  });

  test('bindings: the four target groups of the stack, tagged for the controller, filled from the Services; no load balancer of Auto Mode', () => {
    const tgb = all.filter((m) => m.kind === 'TargetGroupBinding');
    expect(tgb.map((b) => [b.metadata.name, b.spec.serviceRef, b.spec.targetType, b.spec.networking])).toEqual([
      ['scalelite-nginx', { name: 'scalelite-nginx', port: 80 }, 'ip', undefined], ['scalelite-nginx-internal', { name: 'scalelite-nginx', port: 80 }, 'ip', undefined],
      ['greenlight', { name: 'greenlight', port: 3000 }, 'ip', undefined], ['greenlight-internal', { name: 'greenlight', port: 3000 }, 'ip', undefined],
    ]);
    const tgs = eks.findResources('AWS::ElasticLoadBalancingV2::TargetGroup');
    for (const b of tgb) expect(Object.keys(tgs)).toContain(b.spec.targetGroupARN.match(/^<Ref:(\w+)>$/)[1]);
    for (const tg of Object.values(tgs)) {
      expect(tg.Properties.Tags).toContainEqual({ Key: 'eks:eks-cluster-name', Value: 'bbb-eks' });
      expect(tg.Properties.Targets).toBeUndefined();
    }
    for (const tg of Object.values(ecs.findResources('AWS::ElasticLoadBalancingV2::TargetGroup'))) expect(JSON.stringify(tg.Properties.Tags)).not.toContain('eks:');
    expect(all.filter((m) => ['Ingress', 'Gateway'].includes(m.kind) || m.spec?.type === 'LoadBalancer')).toEqual([]);
    expect(Object.keys(eks.findResources('AWS::ECS::Service'))).toEqual([]);
    expect(base.filter((m) => m.kind === 'Service').map((s) => [s.metadata.name, s.spec.type, s.spec.ports[0].port])).toEqual([['scalelite-api', 'ClusterIP', 3000], ['scalelite-nginx', 'ClusterIP', 80], ['greenlight', 'ClusterIP', 3000]]);
  });

  test('order: everything but Greenlight, then the setup Job (the applier waits for it), then Greenlight and its bindings', () => {
    expect(names(setupList)).toEqual(['Job bbb-frontend/greenlight-setup']);
    expect(names(greenlightList)).toEqual(['Deployment bbb-frontend/greenlight', 'TargetGroupBinding bbb-frontend/greenlight', 'TargetGroupBinding bbb-frontend/greenlight-internal']);
    expect(names(base).filter((n) => n.startsWith('Deployment'))).toEqual(['scalelite-api', 'scalelite-nginx', 'scalelite-poller', 'scalelite-recording-importer'].map((n) => `Deployment bbb-frontend/${n}`));
    expect(applies.K8sApplySetup.DependsOn).toEqual(['K8sApplyFrontend']);
    expect(applies.K8sApplyGreenlight.DependsOn).toEqual(['K8sApplySetup']);
    expect(applies.K8sApplyFrontend.DependsOn).toEqual(expect.arrayContaining(['Addonawsefscsidriver', 'Addonawssecretsstorecsidriverprovider']));
    // Landing E09 (mutant C08): the first pods read their secrets with the pod roles' policies, so the call waits for them.
    const podPolicies = Object.keys(eks.findResources('AWS::IAM::Policy')).filter((id) => id.startsWith('PodRole'));
    expect(podPolicies.length).toBeGreaterThan(0);
    expect(applies.K8sApplyFrontend.DependsOn).toEqual(expect.arrayContaining(podPolicies));
    expect(JSON.stringify(applies.K8sApplyFrontend.Properties.Manifests)).toMatch(/DbUsersHelperUsers/);
    expect(setupList[0].spec).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: GREENLIGHT_SETUP_SECONDS, template: { spec: { restartPolicy: 'Never' } } });
    // Landing E11: each call names exactly the target groups of its own bindings; every call's objects stay on delete.
    for (const [id, l] of [['K8sApplyFrontend', base], ['K8sApplySetup', setupList], ['K8sApplyGreenlight', greenlightList]] as const) {
      expect(JSON.parse(text(applies[id].Properties.TargetGroups)).sort()).toEqual(l.filter((m) => m.kind === 'TargetGroupBinding').map((b) => b.spec.targetGroupARN).sort());
      expect(applies[id].Properties.OnDelete).toBe('keep');
    }
    expect(JSON.parse(text(applies.K8sApplyFrontend.Properties.TargetGroups))).toHaveLength(2);
    for (const id of Object.keys(applies)) expect(text(applies[id].Properties.ServiceToken)).toMatch(/^<Import:Bbb-eks-Cluster:ExportsOutputFnGetAttK8sApplyFunction[0-9A-F]{8}Arn/);
  });

  test('the setup Job\'s pod, and no other pod, carries karpenter.sh/do-not-disrupt "true" (landing F6): with backoffLimit 0 an eviction fails the Job', () => {
    expect(setupList[0].spec.template.metadata.annotations).toEqual({ 'karpenter.sh/do-not-disrupt': 'true' });
    const templates = Object.fromEntries(all.filter((m) => m.spec?.template).map((m) => [`${m.kind} ${m.metadata.name}`, m.spec.template.metadata.annotations ?? null]));
    expect(templates).toEqual({ ...Object.fromEntries(WORKLOADS.map((n) => [`Deployment ${n}`, null])), 'Job greenlight-setup': { 'karpenter.sh/do-not-disrupt': 'true' } });
    expect(all.filter((m) => JSON.stringify(m).includes('do-not-disrupt')).map((m) => `${m.kind} ${m.metadata.name}`)).toEqual(['Job greenlight-setup']);
  });

  test('pods: Pod Security restricted, non-root (FRONTEND_RUN, landing F4), on the NodePool frontend, no token, singletons recreated', () => {
    for (const n of [...WORKLOADS, 'greenlight-setup']) {
      const pod = podOf(n);
      expect([pod.serviceAccountName, pod.automountServiceAccountToken, pod.nodeSelector, pod.securityContext, pod.hostNetwork]).toEqual([n, false, { 'karpenter.sh/nodepool': 'frontend' },
        { runAsNonRoot: true, runAsUser: FRONTEND_RUN[n].user, runAsGroup: FRONTEND_RUN[n].group, seccompProfile: { type: 'RuntimeDefault' }, ...(FRONTEND_RUN[n].sysctls ? { sysctls: FRONTEND_RUN[n].sysctls } : {}) }, undefined]);
      expect(pod.securityContext.runAsUser).toBeGreaterThan(0);
      for (const c of [...pod.initContainers, ...pod.containers]) expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
    }
    // Each volume once: the EFS claims, the task-local ones as emptyDir, the secrets; every mount names one of them.
    for (const n of [...WORKLOADS, 'greenlight-setup']) {
      const pod = podOf(n);
      const vols = pod.volumes.map((v: any) => v.name);
      expect(new Set(vols).size).toBe(vols.length);
      for (const c of [...pod.initContainers, ...pod.containers]) for (const m of c.volumeMounts) expect(vols).toContain(m.name);
    }
    expect(podOf('scalelite-nginx').volumes).toEqual([{ name: 'published', persistentVolumeClaim: { claimName: 'published' } }, { name: 'nginx-includes', emptyDir: {} }, { name: 'nginx-http-d', emptyDir: {} }]);
    const strategies = Object.fromEntries(all.filter((m) => m.kind === 'Deployment').map((d) => [d.metadata.name, d.spec.strategy.type]));
    expect(strategies).toEqual({ 'scalelite-api': 'RollingUpdate', 'scalelite-nginx': 'RollingUpdate', 'scalelite-poller': 'Recreate', 'scalelite-recording-importer': 'Recreate', greenlight: 'RollingUpdate' });
    // Landing F2: nothing in an add-on's namespace; a NetworkPolicy there would restrict the add-on's pods (PE1b finding F2).
    expect(names(all.filter((m) => m.metadata.namespace !== undefined && m.metadata.namespace !== 'bbb-frontend'))).toEqual([]);
  });

  test('NetworkPolicies: the load balancers reach Greenlight and nginx from the VPC, nginx the API; out only HTTPS, the data stores and SES', () => {
    const np = Object.fromEntries(base.filter((m) => m.kind === 'NetworkPolicy' && m.metadata.namespace === 'bbb-frontend').map((p) => [p.metadata.name, [p.spec.podSelector.matchLabels?.['app.kubernetes.io/name'] ?? '*', p.spec.policyTypes.join(), JSON.stringify(p.spec.ingress ?? p.spec.egress)]]));
    expect(np).toEqual({
      'greenlight-from-load-balancers': ['greenlight', 'Ingress', '[{"from":[{"ipBlock":{"cidr":"10.20.0.0/16"}}],"ports":[{"protocol":"TCP","port":3000}]}]'],
      'scalelite-nginx-from-load-balancers': ['scalelite-nginx', 'Ingress', '[{"from":[{"ipBlock":{"cidr":"10.20.0.0/16"}}],"ports":[{"protocol":"TCP","port":80}]}]'],
      'scalelite-api-from-nginx': ['scalelite-api', 'Ingress', '[{"from":[{"podSelector":{"matchLabels":{"app.kubernetes.io/name":"scalelite-nginx"}}}],"ports":[{"protocol":"TCP","port":3000}]}]'],
      'scalelite-nginx-to-api': ['scalelite-nginx', 'Egress', '[{"to":[{"podSelector":{"matchLabels":{"app.kubernetes.io/name":"scalelite-api"}}}],"ports":[{"protocol":"TCP","port":3000}]}]'],
      'https-out': ['*', 'Egress', '[{"to":[{"ipBlock":{"cidr":"0.0.0.0/0"}}],"ports":[{"protocol":"TCP","port":443}]}]'],
      'data-stores': ['*', 'Egress', '[{"to":[{"ipBlock":{"cidr":"10.20.0.0/16"}}],"ports":[{"protocol":"TCP","port":5432},{"protocol":"TCP","port":6379}]}]'],
      'greenlight-smtp': ['greenlight', 'Egress', '[{"to":[{"ipBlock":{"cidr":"0.0.0.0/0"}}],"ports":[{"protocol":"TCP","port":587}]}]'],
    });
  });
});
