// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan E08, eks-design.md 2.2, 7, O-6)
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, Config, loadConfig, parseConfig } from '../lib/config';
import { DataStack } from '../lib/data-stack';
import { EksClusterStack } from '../lib/eks-cluster-stack';
import { EksMediaStack } from '../lib/eks-media-stack';
import { NetworkStack } from '../lib/network-stack';
import { RegistryStack } from '../lib/registry-stack';
import {
  COTURN_ENTRY_POINT, coturnArguments, EKS_CLUSTER_NAME_TAG, EksTurnService, TURN_DRAIN_SECONDS, TURN_POD_GRACE_SECONDS, TurnK8sRefs, turnManifests,
} from '../lib/turn-service';
import { REPO_ROOT } from '../lib/upstream-image';

// Landing E08: TURN on EKS Auto Mode. coturn runs what the ECS coturn task runs (compared with the synthesized ECS task
// definition of the same configuration), on a static-capacity NodePool behind the same NLB with target groups of type
// ip; every object passes the applier's content guard; the security groups are those of platform ecs.

const VALID = path.join(CONFIG_DIR, 'valid');
type Raw = Record<string, any>;
type Obj = Record<string, any>;

const eksRaw = (change: (r: Raw) => void = () => {}): Raw => {
  const r = JSON.parse(JSON.stringify(loadConfig('eks', VALID)));
  change(r);
  return r;
};
const asConfig = (r: Raw): Config => { const { stage, ...raw } = r; return parseConfig(stage, raw, ['g1']); };
/** The same configuration on platform ecs (no eks block). */
const ecsTwin = (r: Raw): Config => { const { platform: _p, eks: _e, ...rest } = r; return asConfig({ ...rest, stage: r.stage }); };

const REFS: TurnK8sRefs = {
  nodeRole: 'bbb-node-role',
  publicSubnets: ['subnet-0a', 'subnet-0b'],
  hostGroup: 'sg-0turnhost',
  stageKeyArn: 'arn:aws:kms:eu-central-1:123456789012:key/stage',
  region: 'eu-central-1',
  secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:turn',
  image: '123456789012.dkr.ecr.eu-central-1.amazonaws.com/coturn@sha256:0000000000000000000000000000000000000000000000000000000000000000',
  targetGroups: { tcp: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/tcp/0', udp: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/udp/0' },
};
const objects = (r: Raw = eksRaw(), refs: TurnK8sRefs = REFS) => turnManifests(asConfig(r), refs) as Obj[];
const byKind = (list: Obj[], kind: string, name?: string) => {
  const found = list.filter((o) => o.kind === kind && (name === undefined || o.metadata.name === name));
  expect(found).toHaveLength(1);
  return found[0];
};
const coturnOf = (list: Obj[]) => byKind(list, 'Deployment', 'coturn').spec.template.spec;

/**
 * check() of automation src/k8s-apply.ts on `list`, run by Node 24 on the TypeScript sources. The CI job cdk has no
 * automation/node_modules (landing E06), so the two packages the import graph of k8s-apply.ts names (k8s.ts and, since
 * landing E05, greenlight-setup.ts) resolve to empty classes; check() calls neither.
 */
const SHIMS: Record<string, string> = {
  '@smithy/signature-v4': 'export class SignatureV4 {}',
  '@aws-sdk/client-ecs': 'export class DescribeTasksCommand {} export class RunTaskCommand {} export class StopTaskCommand {}',
};
function guard(list: unknown[]): { ok: number; problems: string[] } {
  const script = [
    "import { registerHooks } from 'node:module';",
    `const shims = ${JSON.stringify(SHIMS)};`,
    "registerHooks({ resolve: (spec, ctx, next) => (Object.hasOwn(shims, spec) ? { url: 'data:text/javascript,' + encodeURIComponent(shims[spec]), shortCircuit: true } : next(spec, ctx)) });",
    "const { check } = await import('./src/k8s-apply.ts');",
    "let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => { const r = check(JSON.parse(s)); process.stdout.write(JSON.stringify({ ok: r.ok.length, problems: r.problems })); });",
  ].join('\n');
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: path.join(REPO_ROOT, 'automation'), input: JSON.stringify(list) }).toString());
}

/**
 * The eks preview of `r` (Network, Data, Registry, Cluster, Frontend, Media; the Media stack creates EksTurnService as
 * Turn) and a stack with EksTurnService alone (Bbb-<stage>-TurnTest, so that counts see TURN only), synthesized with cdk-nag.
 */
function stage(r: Raw = eksRaw()) {
  const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
  const config = asConfig(r);
  const stacks = buildApp(app, config) as unknown as { Network: NetworkStack; Data: DataStack; Registry: RegistryStack; Cluster: EksClusterStack; Media: EksMediaStack };
  const media = new Stack(app, `Bbb-${config.stage}-TurnTest`, { env: { account: config.account, region: config.region } });
  const turn = new EksTurnService(media, 'Turn', { config, network: stacks.Network, data: stacks.Data, registry: stacks.Registry, cluster: stacks.Cluster });
  app.synth();
  return { turn, media: Template.fromStack(media), network: Template.fromStack(stacks.Network), preview: stacks.Media as EksMediaStack };
}

/** The objects of a synthesized applier call, each CloudFormation reference as text (<Ref:Id>, <Import:Name>). */
function appliedObjects(call: Obj): Obj[] {
  const text = (v: any): string => (typeof v === 'string' ? v : v.Ref ? `<Ref:${v.Ref}>` : v['Fn::ImportValue'] ? `<Import:${v['Fn::ImportValue']}>`
    : v['Fn::GetAtt'] ? `<Att:${v['Fn::GetAtt'].join('.')}>` : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]) : '<?>');
  return JSON.parse(text(call.Properties.Manifests));
}
const built = stage();

/** The ECS coturn container of the same configuration (platform ecs). */
function ecsCoturn(r: Raw = eksRaw()) {
  const stacks = buildApp(new App({ context: require('../cdk.json').context, analyticsReporting: true }), ecsTwin(r));
  const media = Template.fromStack(stacks.Media).toJSON();
  const network = Template.fromStack(stacks.Network).toJSON();
  const td = Object.values(media.Resources as Record<string, Obj>).find((x) => x.Type === 'AWS::ECS::TaskDefinition' && x.Properties.Family === `bbb-${r.stage}-turn`)!;
  return { container: td.Properties.ContainerDefinitions[0], network };
}

describe('platform eks, TURN (E08)', () => {
  test('the objects, in order: NodeClass and NodePool, then coturn and its two bindings', () => {
    expect(objects().map((o) => `${o.kind} ${o.metadata.namespace ?? ''}/${o.metadata.name}`)).toEqual([
      'NodeClass /bbb-turn', 'NodePool /turn', 'ServiceAccount bbb-turn/coturn', 'SecretProviderClass bbb-turn/coturn',
      'Service bbb-turn/coturn', 'PodDisruptionBudget bbb-turn/coturn', 'Deployment bbb-turn/coturn',
      'TargetGroupBinding bbb-turn/coturn-tcp', 'TargetGroupBinding bbb-turn/coturn-udp',
    ]);
  });

  test.each([['eks', (_: Raw) => {}], ['one host', (r: Raw) => { r.turn.hosts = 1; }], ['eks-edges', (_: Raw) => {}]] as const)('%s: every object passes the content guard of the applier', (name, change) => {
    const r = name === 'eks-edges' ? JSON.parse(JSON.stringify(loadConfig('eks-edges', VALID))) : eksRaw(change);
    const list = objects(r);
    expect(guard(list)).toEqual({ ok: list.length, problems: [] });
  });

  test('the objects of the synthesized applier call of the eks Media stack pass the content guard', () => {
    const [call] = Object.entries(Template.fromStack(built.preview).toJSON().Resources as Record<string, Obj>).filter(([id, x]) => id.startsWith('Turn') && x.Type === 'Custom::K8sApply').map(([, x]) => x);
    // At deploy time Ref of a target group is its ARN; the other references the guard takes as they are.
    const resolved = JSON.parse(JSON.stringify(appliedObjects(call)).replace(/<Ref:(Turn(Tcp|Udp)Targets\w+)>/g, (_, id, p) => `arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/${p.toLowerCase()}-${id.slice(-8)}/0123456789abcdef`));
    expect(resolved).toHaveLength(9);
    expect(guard(resolved)).toEqual({ ok: 9, problems: [] });
  });

  test('the guard refuses coturn with a capability or privilege beyond the ECS task', () => {
    for (const change of [
      (c: Obj) => { c.securityContext.capabilities.add.push('SYS_ADMIN'); },
      (c: Obj) => { c.securityContext.privileged = true; },
    ]) {
      const list = objects();
      change(coturnOf(list).containers[0]);
      expect(guard(list).problems.length).toBeGreaterThan(0);
    }
    const moved = objects();
    for (const o of moved) if (o.metadata.namespace === 'bbb-turn') o.metadata.namespace = 'bbb-frontend';
    expect(guard(moved).problems).toContain('manifest 6 (Deployment coturn): pod template has hostNetwork outside bbb-media and bbb-turn');
  });

  // Landing F13 (stage proof PE2d, findings F3 and F9): snatPolicy Disabled, so the node keeps the source port coturn
  // relays from; set in the manifest, so the applier owns the field and its forced apply restores it. The NodeClasses
  // bbb-media and bbb-frontend keep Auto Mode's default (eks-cluster.test.ts, NodeClasses).
  test('NodeClass bbb-turn: public subnets, the TURN host group alone, no SNAT, a public IPv4, the stage key on 30 GiB', () => {
    expect(byKind(objects(), 'NodeClass').spec).toEqual({
      role: 'bbb-node-role',
      subnetSelectorTerms: [{ id: 'subnet-0a' }, { id: 'subnet-0b' }],
      securityGroupSelectorTerms: [{ id: 'sg-0turnhost' }],
      snatPolicy: 'Disabled',
      advancedNetworking: { associatePublicIPAddress: true },
      ephemeralStorage: { size: '30Gi', kmsKeyID: REFS.stageKeyArn },
    });
  });

  test('NodePool turn: static capacity turn.hosts and one more, turn.instanceType on demand, coturn alone, no drift replacement', () => {
    const pool = byKind(objects(eksRaw((r) => { r.turn.hosts = 3; r.turn.instanceType = 'c6a.large'; })), 'NodePool').spec;
    expect(pool.replicas).toBe(3);
    expect(pool.limits).toEqual({ nodes: '4' });
    expect(pool.template.metadata).toEqual({ labels: { 'bbb-role': 'turn' } });
    expect(pool.template.spec).toEqual({
      nodeClassRef: { group: 'eks.amazonaws.com', kind: 'NodeClass', name: 'bbb-turn' },
      requirements: [
        { key: 'node.kubernetes.io/instance-type', operator: 'In', values: ['c6a.large'] },
        { key: 'karpenter.sh/capacity-type', operator: 'In', values: ['on-demand'] },
        { key: 'topology.kubernetes.io/zone', operator: 'In', values: ['eu-central-1a', 'eu-central-1b'] },
      ],
      taints: [{ key: 'bbb-role', value: 'turn', effect: 'NoSchedule' }],
      expireAfter: '360h',
      terminationGracePeriod: '1h',
    });
    expect(pool.disruption).toEqual({ consolidateAfter: '0s', budgets: [{ nodes: '0', reasons: ['Drifted'] }] });
  });

  test('coturn runs the entry point, arguments, image rights and memory of the ECS coturn task', () => {
    const { container: ecs } = ecsCoturn();
    const c = coturnOf(objects()).containers[0];
    expect(ecs.EntryPoint).toEqual(COTURN_ENTRY_POINT);
    expect(c.command).toEqual(ecs.EntryPoint);
    expect(c.args).toEqual(ecs.Command);
    expect(c.args).toEqual(coturnArguments(asConfig(eksRaw())));
    expect(ecs.Secrets).toEqual([{ Name: 'TURN_SECRET', ValueFrom: expect.anything() }]);
    expect(c.env).toEqual([{ name: 'TURN_SECRET', valueFrom: { secretKeyRef: { name: 'coturn', key: 'turn' } } }]);
    expect(ecs.ReadonlyRootFilesystem).toBe(true);
    expect(ecs.LinuxParameters.Capabilities).toEqual({ Add: ['NET_BIND_SERVICE'], Drop: ['ALL'] });
    expect(c.securityContext).toEqual({ readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'], add: ['NET_BIND_SERVICE'] } });
    expect(ecs.LinuxParameters.Tmpfs).toEqual([{ ContainerPath: '/var/lib/coturn', Size: 64 }]);
    expect(coturnOf(objects()).volumes[0]).toEqual({ name: 'coturn-state', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } });
    expect(c.volumeMounts[0]).toEqual({ name: 'coturn-state', mountPath: '/var/lib/coturn' });
    expect(ecs.MemoryReservation).toBe(256);
    expect(c.resources).toEqual({ requests: { memory: '256Mi' } });
    expect(c.image).toBe(REFS.image);
  });

  test('Kubernetes passes command and args unchanged: no $$ and no $(VAR) of a defined variable', () => {
    const c = coturnOf(objects()).containers[0];
    const defined = c.env.map((e: Obj) => e.name);
    for (const s of [...c.command, ...c.args]) {
      expect(s).not.toContain('$$');
      for (const v of defined) expect(s).not.toContain(`$(${v})`);
    }
  });

  test('no secret value: the TURN secret only by ARN in the SecretProviderClass, mirrored for the environment', () => {
    const list = objects();
    const spc = byKind(list, 'SecretProviderClass').spec;
    expect(spc).toEqual({
      provider: 'aws',
      parameters: { region: 'eu-central-1', usePodIdentity: 'true', objects: JSON.stringify([{ objectAlias: 'turn', objectName: REFS.secretArn, objectType: 'secretsmanager' }]) },
      secretObjects: [{ secretName: 'coturn', type: 'Opaque', data: [{ objectName: 'turn', key: 'turn' }] }],
    });
    expect(list.filter((o) => JSON.stringify(o).includes(REFS.secretArn)).map((o) => o.kind)).toEqual(['SecretProviderClass']);
    expect(list.some((o) => o.kind === 'Secret')).toBe(false);
    expect(byKind(list, 'ServiceAccount').automountServiceAccountToken).toBe(false);
    expect(coturnOf(list).volumes[1]).toEqual({ name: 'secrets', csi: { driver: 'secrets-store.csi.k8s.io', readOnly: true, volumeAttributes: { secretProviderClass: 'coturn' } } });
  });

  test('the Deployment: turn.hosts host-network pods, one per TURN node, one restart at a time, drained as an ECS host', () => {
    const list = objects(eksRaw((r) => { r.turn.hosts = 3; }));
    const d = byKind(list, 'Deployment').spec;
    expect(d.replicas).toBe(3);
    expect(d.strategy).toEqual({ type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
    const pod = d.template.spec;
    expect(pod.hostNetwork).toBe(true);
    expect(pod.dnsPolicy).toBe('ClusterFirstWithHostNet');
    expect(pod.serviceAccountName).toBe('coturn');
    expect(pod.nodeSelector).toEqual({ 'karpenter.sh/nodepool': 'turn' });
    expect(pod.tolerations).toEqual([{ key: 'bbb-role', operator: 'Equal', value: 'turn', effect: 'NoSchedule' }]);
    expect(pod.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution).toEqual([
      { labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'coturn' } }, topologyKey: 'kubernetes.io/hostname' },
    ]);
    expect(TURN_DRAIN_SECONDS).toBe(300);
    expect(pod.terminationGracePeriodSeconds).toBe(TURN_POD_GRACE_SECONDS);
    expect(pod.containers[0].lifecycle).toEqual({ preStop: { sleep: { seconds: 300 } } });
    expect(pod.containers[0].readinessProbe).toEqual({ tcpSocket: { port: 3478 }, periodSeconds: 10, failureThreshold: 2 });
    expect(byKind(list, 'PodDisruptionBudget').spec).toEqual({ maxUnavailable: 1, selector: { matchLabels: { 'app.kubernetes.io/name': 'coturn' } } });
  });

  test('the bindings: type ip, each target group to its port of the Service coturn (TCP and UDP 3478)', () => {
    const list = objects();
    expect(byKind(list, 'Service').spec.ports).toEqual([
      { name: 'turn-tcp', port: 3478, targetPort: 3478, protocol: 'TCP' },
      { name: 'turn-udp', port: 3478, targetPort: 3478, protocol: 'UDP' },
    ]);
    expect(byKind(list, 'TargetGroupBinding', 'coturn-tcp').spec).toEqual({ serviceRef: { name: 'coturn', port: 'turn-tcp' }, targetGroupARN: REFS.targetGroups.tcp, targetType: 'ip' });
    expect(byKind(list, 'TargetGroupBinding', 'coturn-udp').spec).toEqual({ serviceRef: { name: 'coturn', port: 'turn-udp' }, targetGroupARN: REFS.targetGroups.udp, targetType: 'ip' });
  });

  test('the container ports: turn-tcp TCP and turn-udp UDP on 3478, the ports of the Service', () => {
    expect(coturnOf(objects()).containers[0].ports).toEqual([
      { name: 'turn-tcp', containerPort: 3478, protocol: 'TCP' },
      { name: 'turn-udp', containerPort: 3478, protocol: 'UDP' },
    ]);
  });

  test('the pod mounts no service account token (the pod field overrides the service account\'s)', () => {
    expect(coturnOf(objects()).automountServiceAccountToken).toBe(false);
  });

  test('the stack\'s objects: the NodeClass takes both public subnets and the TURN host group, each binding its own target group', () => {
    const t = built.media.toJSON();
    const [call] = Object.values(t.Resources as Record<string, Obj>).filter((x) => x.Type === 'Custom::K8sApply');
    const list = appliedObjects(call);
    const nodeClass = byKind(list, 'NodeClass').spec;
    expect(nodeClass.securityGroupSelectorTerms).toEqual([{ id: expect.stringMatching(/^<Import:Bbb-eks-Network:ExportsOutputFnGetAttTurnHostSecurityGroup\w+GroupId\w*>$/) }]);
    expect(nodeClass.subnetSelectorTerms).toEqual([
      { id: expect.stringMatching(/^<Import:Bbb-eks-Network:ExportsOutputRefVpcpublicSubnet1Subnet\w+>$/) },
      { id: expect.stringMatching(/^<Import:Bbb-eks-Network:ExportsOutputRefVpcpublicSubnet2Subnet\w+>$/) },
    ]);
    const group = (protocol: string) => Object.keys(t.Resources).find((id) => t.Resources[id].Type === 'AWS::ElasticLoadBalancingV2::TargetGroup' && t.Resources[id].Properties.Protocol === protocol);
    expect(byKind(list, 'TargetGroupBinding', 'coturn-tcp').spec.targetGroupARN).toBe(`<Ref:${group('TCP')}>`);
    expect(byKind(list, 'TargetGroupBinding', 'coturn-udp').spec.targetGroupARN).toBe(`<Ref:${group('UDP')}>`);
  });

  test('the Media stack of the eks preview creates EksTurnService as Turn: the same resources as the stack with it alone', () => {
    expect(built.preview.turn).toBeInstanceOf(EksTurnService);
    const preview = Template.fromStack(built.preview).toJSON().Resources as Record<string, Obj>;
    const alone = built.media.toJSON().Resources as Record<string, Obj>;
    const turnIds = Object.keys(preview).filter((id) => id.startsWith('Turn')).sort();
    expect(turnIds).toEqual(Object.keys(alone).filter((id) => id.startsWith('Turn')).sort());
    expect(turnIds.length).toBeGreaterThan(10);
    // The certificate's Name tag holds the construct path, so the stack name is the one allowed difference.
    const same = (x: Obj) => JSON.parse(JSON.stringify({ p: x.Properties, d: x.DependsOn }).split('Bbb-eks-TurnTest/').join('Bbb-eks-Media/'));
    for (const id of turnIds) expect({ id, ...same(preview[id]) }).toEqual({ id, ...same(alone[id]) });
  });

  test('without TURN hosts the Media stack of eks has no TURN', () => {
    const app = new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });
    const media = (buildApp(app, asConfig(eksRaw((r) => { r.turn.hosts = 0; }))) as unknown as { Media: EksMediaStack }).Media;
    expect(media.turn).toBeUndefined();
    expect(Object.keys(Template.fromStack(media).toJSON().Resources).filter((id) => id.startsWith('Turn'))).toEqual([]);
  });

  test('the stack: the NLB of ECS with ip target groups, tagged for the cluster, client address kept on TCP', () => {
    const t = built.media;
    t.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
    t.resourceCountIs('AWS::ElasticLoadBalancingV2::TargetGroup', 2);
    for (const protocol of ['TCP', 'UDP']) {
      t.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
        TargetType: 'ip', Protocol: protocol, Port: 3478,
        HealthCheckProtocol: 'TCP', HealthCheckPort: '3478', HealthCheckIntervalSeconds: 10, HealthyThresholdCount: 2, UnhealthyThresholdCount: 2,
        Tags: Match.arrayWith([{ Key: EKS_CLUSTER_NAME_TAG, Value: 'bbb-eks' }]),
      });
    }
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      Protocol: 'TCP',
      TargetGroupAttributes: Match.arrayWith([{ Key: 'deregistration_delay.timeout_seconds', Value: '300' }, { Key: 'preserve_client_ip.enabled', Value: 'true' }]),
    });
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 443, Protocol: 'TLS' });
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', { Port: 3478, Protocol: 'UDP' });
    for (const type of ['AWS::EC2::EIP', 'AWS::EC2::SecurityGroup', 'AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress', 'AWS::EC2::LaunchTemplate', 'AWS::AutoScaling::AutoScalingGroup', 'AWS::ECS::Service']) {
      t.resourceCountIs(type, 0);
    }
  });

  test('Pod Identity: a role for the pods of this account that reads exactly the TURN secret, for coturn in bbb-turn', () => {
    const t = built.media.toJSON();
    const roles = Object.values(t.Resources as Record<string, Obj>).filter((x) => x.Type === 'AWS::IAM::Role');
    expect(roles).toHaveLength(1);
    expect(roles[0].Properties.AssumeRolePolicyDocument.Statement).toEqual([{
      Action: ['sts:AssumeRole', 'sts:TagSession'], Effect: 'Allow', Principal: { Service: 'pods.eks.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } },
    }]);
    expect(roles[0].Properties.ManagedPolicyArns).toBeUndefined();
    const policies = Object.values(t.Resources as Record<string, Obj>).filter((x) => x.Type === 'AWS::IAM::Policy');
    expect(policies).toHaveLength(1);
    const secret = { 'Fn::ImportValue': expect.stringMatching(/^Bbb-eks-Data:ExportsOutputRefSecretturnSharedSecret/) };
    expect(policies[0].Properties.PolicyDocument.Statement).toEqual([
      { Action: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'], Effect: 'Allow', Resource: secret },
      {
        Action: 'kms:Decrypt', Effect: 'Allow', Resource: { 'Fn::ImportValue': expect.stringMatching(/^Bbb-eks-Data:ExportsOutputFnGetAttKey[0-9A-F]{8}Arn/) },
        Condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com', 'kms:EncryptionContext:SecretARN': [secret] } },
      },
    ]);
    built.media.hasResourceProperties('AWS::EKS::PodIdentityAssociation', { ClusterName: 'bbb-eks', Namespace: 'bbb-turn', ServiceAccount: 'coturn' });
  });

  test('one applier call with the objects, after the association; no secret value in the template', () => {
    const t = built.media.toJSON();
    const calls = Object.entries(t.Resources as Record<string, Obj>).filter(([, x]) => x.Type === 'Custom::K8sApply');
    expect(calls).toHaveLength(1);
    const [, call] = calls[0];
    expect(Object.keys(call.Properties).sort()).toEqual(['CaData', 'ClusterName', 'Endpoint', 'Manifests', 'OnDelete', 'Region', 'ServiceTimeout', 'ServiceToken', 'TargetGroups']);
    // Landing E11: the two TURN target groups are the only ones its bindings may fill.
    const groups = Object.keys(t.Resources).filter((k) => t.Resources[k].Type === 'AWS::ElasticLoadBalancingV2::TargetGroup');
    expect(groups).toHaveLength(2);
    expect([...JSON.stringify(call.Properties.TargetGroups).matchAll(/"Ref":"(\w+)"/g)].map((m) => m[1]).sort()).toEqual(groups.sort());
    // Landing E12a: TURN removes its objects when it leaves the configuration, as a generation does.
    expect(call.Properties.OnDelete).toBe('delete');
    // Landing T15 (E12a verifier mutant C01): CloudFormation sends the delete only to a call it deletes, not one it retains.
    expect(call.DeletionPolicy).toBe('Delete');
    expect(call.UpdateReplacePolicy).toBe('Delete');
    expect(call.Properties.ServiceToken).toEqual({ 'Fn::ImportValue': expect.stringMatching(/^Bbb-eks-Cluster:ExportsOutputFnGetAttK8sApplyFunction/) });
    const assoc = Object.keys(t.Resources).find((id) => t.Resources[id].Type === 'AWS::EKS::PodIdentityAssociation');
    expect(call.DependsOn).toEqual(expect.arrayContaining([assoc]));
    const text = JSON.stringify(t);
    expect(text).not.toMatch(/resolve:secretsmanager|SecretString/);
    const manifests = JSON.stringify(call.Properties.Manifests);
    for (const id of Object.keys(t.Resources).filter((k) => t.Resources[k].Type === 'AWS::ElasticLoadBalancingV2::TargetGroup')) expect(manifests).toContain(`"Ref":"${id}"`);
  });

  test('the TURN security groups of platform eks are those of platform ecs, plus the Kubernetes API and kubelet rules of E02 and the Secrets Manager endpoint of F13', () => {
    const rules = (network: Obj) => Object.entries(network.Resources as Record<string, Obj>)
      .filter(([id, x]) => id.startsWith('TurnHostSecurityGroup') || id.startsWith('TurnLoadBalancerSecurityGroup') || (x.Type?.startsWith('AWS::EC2::SecurityGroup') && JSON.stringify(x).includes('TurnHostSecurityGroup')))
      .map(([id, x]) => JSON.stringify({ id, p: x.Properties }))
      .filter((s) => !s.includes('EksControlPlane') && !s.includes('SecretsManagerEndpoint'))
      .sort();
    const ecs = rules(ecsCoturn().network);
    expect(ecs.length).toBeGreaterThan(2);
    expect(rules(built.network.toJSON())).toEqual(ecs);
  });

  test('without the TURN groups (turn.hosts 0) there is no TURN on eks', () => {
    expect(() => stage(eksRaw((r) => { r.turn.hosts = 0; }))).toThrow(/needs the TURN security groups/);
  });
});
