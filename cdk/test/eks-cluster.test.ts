import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { ACCESS_POLICY, CONTROL_PLANE_LOGS, EKS_ADDONS, loadEksLock } from '../lib/eks-cluster-stack';
import { fill } from '../lib/k8s-manifests';
import { eksPreview } from '../lib/app';
import { ConfigError, EKS_NOT_BUILT } from '../lib/config';
import { ImageLock, loadImageLock } from '../lib/upstream-image';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan E02, eks-design.md 14)
// Landing E02: the Cluster layer of platform eks, built behind the preview switch (-c eksPreview=true). One test per
// fact of the landing; the ECS synth of config/example.json stays byte for byte as before (landings/E02.md).

const VALID = path.join(CONFIG_DIR, 'valid');
const newApp = (): App => new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });

/** The preview of config/valid/eks.json (adminRoleArn set), synthesized with cdk-nag: synth throws on a finding. */
function preview(change: (c: Record<string, any>) => void = () => {}, imageLock?: ImageLock) {
  const config = JSON.parse(JSON.stringify(loadConfig('eks', VALID)));
  change(config);
  const app = newApp();
  const stacks = buildApp(app, config, { imageLock });
  app.synth();
  return { stacks, data: Template.fromStack(stacks.Data), cluster: Template.fromStack(stacks.Cluster), network: Template.fromStack(stacks.Network) };
}
const built = preview();
const keyArn = { 'Fn::ImportValue': Match.stringLikeRegexp('^Bbb-eks-Data:ExportsOutputFnGetAttKey[0-9A-F]{8}Arn') };

describe('platform eks, Cluster layer (E02 preview)', () => {
  test('Network, Data, Registry, Cluster, Frontend (E05), Media (E06) and Scaler (E07), cdk-nag without an unacknowledged finding', () => {
    expect(Object.keys(built.stacks)).toEqual(['Network', 'Data', 'Registry', 'Cluster', 'Frontend', 'Media', 'Scaler']);
  });

  test('the Kubernetes API has no public endpoint', () => {
    built.cluster.hasResourceProperties('AWS::EKS::Cluster', {
      ResourcesVpcConfig: { EndpointPublicAccess: false, EndpointPrivateAccess: true, PublicAccessCidrs: Match.absent() },
      AccessConfig: { AuthenticationMode: 'API', BootstrapClusterCreatorAdminPermissions: false },
    });
  });

  test('Auto Mode is on with its three parts and none of its built-in node pools', () => {
    built.cluster.hasResourceProperties('AWS::EKS::Cluster', {
      Version: '1.37',
      ComputeConfig: { Enabled: true, NodePools: [], NodeRoleArn: Match.absent() },
      KubernetesNetworkConfig: { ElasticLoadBalancing: { Enabled: true } },
      StorageConfig: { BlockStorage: { Enabled: true } },
      BootstrapSelfManagedAddons: false,
    });
  });

  test('the stage key encrypts the Kubernetes API data', () => {
    built.cluster.hasResourceProperties('AWS::EKS::Cluster', { EncryptionConfig: [{ Provider: { KeyArn: keyArn }, Resources: ['secrets'] }] });
  });

  test('the key policy gives the cluster role what Auto Mode needs and nothing wider', () => {
    const [[, key]] = Object.entries(built.data.findResources('AWS::KMS::Key'));
    const role = { 'Fn::GetAtt': [Object.keys(built.data.findResources('AWS::IAM::Role', { Properties: { Description: Match.stringLikeRegexp('EKS cluster') } }))[0], 'Arn'] };
    const forRole = key.Properties.KeyPolicy.Statement.filter((s: any) => JSON.stringify(s.Principal) === JSON.stringify({ AWS: role }));
    expect(forRole).toEqual([
      { Effect: 'Allow', Principal: { AWS: role }, Action: ['kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'], Resource: '*' },
      { Effect: 'Allow', Principal: { AWS: role }, Action: ['kms:CreateGrant', 'kms:ListGrants', 'kms:RevokeGrant'], Resource: '*', Condition: { Bool: { 'kms:GrantIsForAWSResource': 'true' } } },
    ]);
    built.data.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: { Statement: [{ Action: ['sts:AssumeRole', 'sts:TagSession'], Effect: 'Allow', Principal: { Service: 'eks.amazonaws.com' } }] },
      // Literal, not EKS_CLUSTER_POLICIES (landing E04, finding 7 of the E02 verifier: the constant would follow a change).
      ManagedPolicyArns: ['AmazonEKSClusterPolicy', 'AmazonEKSComputePolicy', 'AmazonEKSBlockStoragePolicy', 'AmazonEKSLoadBalancingPolicy', 'AmazonEKSNetworkingPolicy'].map((p) => ({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:iam::aws:policy/${p}`]] })),
      Policies: Match.absent(),
    });
  });

  test('all five control plane logs go to a log group with the stage retention and key, made before the cluster', () => {
    const [[groupId]] = Object.entries(built.cluster.findResources('AWS::Logs::LogGroup', { Properties: { LogGroupName: '/aws/eks/bbb-eks/cluster', RetentionInDays: 7, KmsKeyId: keyArn } }));
    built.cluster.hasResource('AWS::EKS::Cluster', {
      Properties: { Logging: { ClusterLogging: { EnabledTypes: CONTROL_PLANE_LOGS.map((Type) => ({ Type })) } } },
      DependsOn: [groupId],
    });
  });

  // Landing E04, finding 1 of the E02 verifier: no add-on on a cluster without nodes; they come with the landings that
  // use them (E05, E09). The lock is still read: a Kubernetes version its pins do not cover is refused.
  test('no add-on in the Cluster layer, and the lock still refuses a version it does not pin', () => {
    expect(built.cluster.findResources('AWS::EKS::Addon')).toEqual({});
    const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'eks.lock.json'), 'utf8'));
    expect(Object.keys(lock.addons)).toEqual([...EKS_ADDONS]);
    expect(() => loadEksLock('1.38')).toThrow(/is not pinned for Kubernetes 1\.38/);
  });

  test('access entries: the nodes, the applier, and the operators only when eks.adminRoleArn is set', () => {
    const entries = (t: Template) => Object.values(t.findResources('AWS::EKS::AccessEntry')).map((e) => `${e.Properties.Type} ${e.Properties.AccessPolicies.map((p: any) => `${p.PolicyArn}@${p.AccessScope.Type}`).join(',')} ${JSON.stringify(e.Properties.PrincipalArn)}`);
    expect(entries(built.cluster)).toEqual([
      expect.stringMatching(new RegExp(`^EC2 ${ACCESS_POLICY.autoNode}@cluster .*EksNodeRole`)),
      expect.stringMatching(new RegExp(`^STANDARD ${ACCESS_POLICY.clusterAdmin}@cluster .*EksApplierRole`)),
      `STANDARD ${ACCESS_POLICY.clusterAdmin}@cluster "arn:aws:iam::123456789012:role/Admin"`,
    ]);
    expect(entries(preview((c) => { delete c.eks.adminRoleArn; }).cluster)).toHaveLength(2);
  });

  test('the control plane group admits HTTPS only from the node groups and the applier (E04), and reaches only the nodes\' kubelets and the operator\'s webhooks (F3)', () => {
    const rules = Object.values(built.network.findResources('AWS::EC2::SecurityGroupIngress')).concat(Object.values(built.network.findResources('AWS::EC2::SecurityGroupEgress')))
      .filter((r) => JSON.stringify(r).includes('EksControlPlane')).map((r) => `${r.Type.replace('AWS::EC2::SecurityGroup', '')} ${r.Properties.FromPort}-${r.Properties.ToPort} ${r.Properties.CidrIp ?? 'group'}`);
    expect(rules.sort()).toEqual([...Array(3).fill('Egress 10250-10250 group'), ...Array(3).fill('Ingress 10250-10250 group'), ...Array(4).fill('Egress 443-443 group'), ...Array(4).fill('Ingress 443-443 group'),
      'Egress 9443-9443 group', 'Ingress 9443-9443 group'].sort());
  });

  // Landing F13 (stage proof PE2d, finding F3): with snatPolicy Disabled on the TURN nodes, the Secrets Store provider
  // there reaches Secrets Manager only through this endpoint. Its private DNS name serves the whole VPC.
  test('with TURN hosts, a Secrets Manager interface endpoint: private DNS, the public subnets, HTTPS only from the three node groups, two reads by this account', () => {
    const t = built.network.toJSON().Resources as Record<string, any>;
    const endpoints = Object.entries(t).filter(([, r]) => r.Type === 'AWS::EC2::VPCEndpoint' && r.Properties.VpcEndpointType === 'Interface');
    expect(endpoints).toHaveLength(1);
    const [[, { Properties: p }]] = endpoints;
    expect(p.ServiceName).toBe('com.amazonaws.eu-central-1.secretsmanager');
    expect(p.PrivateDnsEnabled).toBe(true);
    expect(p.SubnetIds.map((s: any) => s.Ref)).toEqual([expect.stringMatching(/^VpcpublicSubnet1Subnet/), expect.stringMatching(/^VpcpublicSubnet2Subnet/)]);
    expect(p.SecurityGroupIds).toEqual([{ 'Fn::GetAtt': [expect.stringMatching(/^SecretsManagerEndpointSecurityGroup[0-9A-F]{8}$/), 'GroupId'] }]);
    const { account } = loadConfig('eks', VALID);
    expect(p.PolicyDocument.Statement).toEqual([{
      Effect: 'Allow', Principal: { AWS: `arn:aws:iam::${account}:root` },
      Action: ['secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue'],
      Resource: `arn:aws:secretsmanager:eu-central-1:${account}:secret:*`,
    }]);
    const groupId = p.SecurityGroupIds[0]['Fn::GetAtt'][0];
    const group = t[groupId].Properties;
    expect([group.GroupDescription, group.SecurityGroupIngress]).toEqual(['Secrets Manager endpoint: HTTPS only from the Auto Mode nodes', undefined]);
    // No way out (CDK's placeholder rule of a group without egress).
    expect(group.SecurityGroupEgress).toEqual([expect.objectContaining({ CidrIp: '255.255.255.255/32', IpProtocol: 'icmp' })]);
    const ingress = Object.values(t).filter((r: any) => r.Type === 'AWS::EC2::SecurityGroupIngress' && r.Properties.GroupId['Fn::GetAtt'][0] === groupId)
      .map((r: any) => `${r.Properties.IpProtocol} ${r.Properties.FromPort}-${r.Properties.ToPort} ${r.Properties.CidrIp ?? r.Properties.SourceSecurityGroupId['Fn::GetAtt'][0].replace(/[0-9A-F]{8}$/, '')}`);
    expect(ingress.sort()).toEqual(['tcp 443-443 BbbHostSecurityGroup', 'tcp 443-443 TaskSecurityGroup', 'tcp 443-443 TurnHostSecurityGroup']);
  });

  test('without TURN hosts no interface endpoint: the provider pods of the other nodes keep SNAT', () => {
    const noTurn = preview((c) => { c.turn.hosts = 0; });
    const t = noTurn.network.toJSON().Resources as Record<string, any>;
    expect(Object.values(t).filter((r: any) => r.Type === 'AWS::EC2::VPCEndpoint').map((r: any) => r.Properties.VpcEndpointType)).toEqual(['Gateway']);
    expect(JSON.stringify(t)).not.toMatch(/SecretsManagerEndpoint/);
  });
});

// Landing E04 (owner-order: 2026-12-02, EKS landing plan E04, eks-design.md 14): the applier and what it applies, and the
// findings of the E02 and E03 verifiers. The filled manifests are compared with the Terraform form by parity-check.
describe('platform eks, Cluster layer (E04: NodeClasses, NodePools, RBAC, admission, NetworkPolicies)', () => {
  /** A CloudFormation value with each intrinsic replaced by <Ref:id>, <Att:id.attr> or <Import:name>. */
  const text = (v: any): string => (typeof v === 'string' ? v : v.Ref ? `<Ref:${v.Ref}>` : v['Fn::GetAtt'] ? `<Att:${v['Fn::GetAtt'].join('.')}>`
    : v['Fn::ImportValue'] ? `<Import:${v['Fn::ImportValue']}>` : v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]));
  const [[applierId, applier]] = Object.entries(built.cluster.findResources('Custom::K8sApply'));
  const manifests: any[] = JSON.parse(text(applier.Properties.Manifests));
  const names = (list: any[]) => list.map((m) => `${m.kind} ${m.metadata.namespace ? `${m.metadata.namespace}/` : ''}${m.metadata.name}`);
  const role = (description: RegExp) => Object.entries(built.cluster.findResources('AWS::IAM::Role')).find(([, r]) => description.test(r.Properties.Description))!;

  test('the applier gets the manifests of assets/k8s in their order, and the properties of its contract', () => {
    expect(names(manifests)).toEqual([
      'ConfigMap kube-system/amazon-vpc-cni', 'Namespace bbb-media', 'Namespace bbb-turn', 'Namespace bbb-frontend', 'NodeClass bbb-media', 'NodeClass bbb-frontend', 'NodePool bbb-g1', 'NodePool frontend',
      'ClusterRole bbb-scaler-nodes', 'ClusterRoleBinding bbb-scaler-nodes', 'Role bbb-media/bbb-scaler', 'RoleBinding bbb-media/bbb-scaler', 'Role bbb-media/bbb-generation-guard',
      'RoleBinding bbb-media/bbb-generation-guard', 'ValidatingAdmissionPolicy bbb-host-network', 'ValidatingAdmissionPolicyBinding bbb-host-network',
      'NetworkPolicy bbb-frontend/default-deny', 'NetworkPolicy bbb-frontend/dns',
    ]);
    const { ServiceToken, ServiceTimeout, ...properties } = applier.Properties;
    expect(Object.keys(properties).sort()).toEqual(['CaData', 'ClusterName', 'Endpoint', 'Manifests', 'OnDelete', 'Region', 'TargetGroups']);
    // Landing E11: no binding of its own, and its objects go with the cluster.
    expect([properties.TargetGroups, properties.OnDelete]).toEqual(['[]', 'keep']);
    expect([properties.ClusterName, text(properties.Region), text(properties.Endpoint), text(properties.CaData), ServiceTimeout]).toEqual(['bbb-eks', 'eu-central-1', '<Att:Cluster.Endpoint>', '<Att:Cluster.CertificateAuthorityData>', '960']);
    expect(text(ServiceToken)).toMatch(/^<Att:K8sApplyFunction[0-9A-F]{8}\.Arn>$/);
    // After the access entries of the applier and of the nodes.
    expect(applier.DependsOn.sort()).toEqual(['ApplierAccess', 'NodeAccess']);
    // A second generation (bbb.retiring) gets its own NodePool.
    // Since landing E06 the Media layer builds g0's slots too, so g0 needs an image set.
    const images = loadImageLock();
    const two = preview((c) => { c.bbb.retiring = [{ generation: 'g0', recording: true }]; }, { ...images, generations: { ...images.generations, g0: images.generations.g1 } });
    const [[, other]] = Object.entries(two.cluster.findResources('Custom::K8sApply'));
    expect(names(JSON.parse(text(other.Properties.Manifests))).filter((n) => n.startsWith('NodePool'))).toEqual(['NodePool bbb-g1', 'NodePool bbb-g0', 'NodePool frontend']);
  });

  test('NodeClasses: the node role, the public subnets, the hosts\' or the tasks\' group, a public IPv4 and the stage key, no tags', () => {
    const [nodeRoleId] = role(/Auto Mode nodes/);
    const subnets = [{ id: expect.stringMatching(/^<Import:Bbb-eks-Network:ExportsOutputRefVpcpublicSubnet1/) }, { id: expect.stringMatching(/^<Import:Bbb-eks-Network:ExportsOutputRefVpcpublicSubnet2/) }];
    const key = expect.stringMatching(/^<Import:Bbb-eks-Data:ExportsOutputFnGetAttKey[0-9A-F]{8}Arn/);
    // Landing F15 (PE2e-F1): bbb-media with snatPolicy Disabled, because config/valid/eks.json has TURN hosts.
    expect(manifests.filter((m) => m.kind === 'NodeClass').map((m) => m.spec)).toEqual([
      { role: `<Ref:${nodeRoleId}>`, subnetSelectorTerms: subnets, securityGroupSelectorTerms: [{ id: expect.stringMatching(/BbbHostSecurityGroup/) }], snatPolicy: 'Disabled', advancedNetworking: { associatePublicIPAddress: true }, ephemeralStorage: { size: '130Gi', kmsKeyID: key } },
      { role: `<Ref:${nodeRoleId}>`, subnetSelectorTerms: subnets, securityGroupSelectorTerms: [{ id: expect.stringMatching(/TaskSecurityGroup/) }], advancedNetworking: { associatePublicIPAddress: true }, ephemeralStorage: { size: '50Gi', kmsKeyID: key } },
    ]);
  });

  test('without TURN hosts bbb-media keeps snatPolicy Random: without the Secrets Manager endpoint its Secrets Store provider needs SNAT', () => {
    const noTurn = preview((c) => { c.turn.hosts = 0; });
    const [[, other]] = Object.entries(noTurn.cluster.findResources('Custom::K8sApply'));
    expect(JSON.parse(text(other.Properties.Manifests)).filter((m: any) => m.kind === 'NodeClass').map((m: any) => [m.metadata.name, m.spec.snatPolicy])).toEqual([['bbb-media', 'Random'], ['bbb-frontend', undefined]]);
  });

  test('NodePools: no drift or consolidation of a media node, its life from eks.nodeMaxAgeHours and eks.forcedDrainHours', () => {
    const pools = manifests.filter((m) => m.kind === 'NodePool').map((m) => [m.metadata.name, m.spec.template.spec.requirements[0].values, m.spec.template.spec.expireAfter, m.spec.template.spec.terminationGracePeriod, m.spec.template.spec.taints ?? [], m.spec.disruption]);
    expect(pools).toEqual([
      ['bbb-g1', ['c6a.2xlarge'], '360h', '144h', [{ key: 'bbb-generation', value: 'g1', effect: 'NoSchedule' }], { consolidationPolicy: 'WhenEmpty', consolidateAfter: '60s', budgets: [{ nodes: '0', reasons: ['Drifted', 'Underutilized'] }, { nodes: '100%', reasons: ['Empty'] }] }],
      ['frontend', ['c6a.large', 'm6a.large'], '360h', '1h', [], { consolidationPolicy: 'WhenEmptyOrUnderutilized', consolidateAfter: '300s', budgets: [{ nodes: '1' }] }],
    ]);
    // The spike's admission limit (P-10): the sum stays at most 21 days for config/valid/eks.json; the loader's rule
    // (app.test.ts) holds it for every other file, and the next test checks the boundary file eks-edges.json.
    const pool = manifests.find((m) => m.metadata.name === 'bbb-g1').spec.template.spec;
    expect(parseInt(pool.expireAfter, 10) + parseInt(pool.terminationGracePeriod, 10)).toBeLessThanOrEqual(504);
    // On-demand in the two zones (never spot: a reclaimed host ends its meetings), and at most bbb.maxHosts + 1 nodes per
    // media pool (design 2.2: the slots and one node in replacement); the frontend pool has no limit in the design.
    expect(manifests.filter((m) => m.kind === 'NodePool').map((m) => [m.spec.template.spec.requirements.slice(1), m.spec.limits])).toEqual([
      [[{ key: 'karpenter.sh/capacity-type', operator: 'In', values: ['on-demand'] }, { key: 'topology.kubernetes.io/zone', operator: 'In', values: ['eu-central-1a', 'eu-central-1b'] }], { nodes: '4' }],
      [[{ key: 'karpenter.sh/capacity-type', operator: 'In', values: ['on-demand'] }, { key: 'topology.kubernetes.io/zone', operator: 'In', values: ['eu-central-1a', 'eu-central-1b'] }], undefined],
    ]);
  });

  // Landing F17 (F16-verify N3, mutant V10): config/valid/eks.json has eks.forcedDrainHours 72, where 2 x 72 and 72 + 72
  // agree; eks-edges.json (480 and 12) pins the factor: 24h, and 480 + 24 = 504 at the admission limit.
  test('NodePools of config/valid/eks-edges.json: terminationGracePeriod twice eks.forcedDrainHours (12 -> 24h), the sum at 504', () => {
    const app = newApp();
    const stacks = buildApp(app, loadConfig('eks-edges', VALID));
    app.synth();
    const [[, edgesApplier]] = Object.entries(Template.fromStack(stacks.Cluster).findResources('Custom::K8sApply'));
    const pools = (JSON.parse(text(edgesApplier.Properties.Manifests)) as any[]).filter((m) => m.kind === 'NodePool');
    expect(pools.map((m) => [m.metadata.name, m.spec.template.spec.expireAfter, m.spec.template.spec.terminationGracePeriod])).toEqual([
      ['bbb-g1', '480h', '24h'],
      ['frontend', '480h', '1h'],
    ]);
  });

  test('RBAC, admission and NetworkPolicies: what the scaler and the guard may do, where host network is allowed, deny by default in bbb-frontend', () => {
    const of = (kind: string) => manifests.filter((m) => m.kind === kind);
    expect(of('ClusterRole').map((m) => [m.metadata.name, m.rules])).toEqual([['bbb-scaler-nodes', [{ apiGroups: [''], resources: ['nodes'], verbs: ['get', 'list', 'watch'] }]]]);
    expect(of('Role').map((m) => [m.metadata.name, m.rules])).toEqual([
      ['bbb-scaler', [
        { apiGroups: ['apps'], resources: ['deployments'], verbs: ['get', 'list', 'watch', 'patch'] }, { apiGroups: ['apps'], resources: ['deployments/scale'], verbs: ['get', 'patch'] },
        { apiGroups: [''], resources: ['pods'], verbs: ['get', 'list', 'watch', 'delete'] }, { apiGroups: [''], resources: ['configmaps'], resourceNames: ['bbb-scaler'], verbs: ['get', 'patch'] },
        // Landing E07: the target groups of each slot, read by the scaler's kube function.
        { apiGroups: ['eks.amazonaws.com'], resources: ['targetgroupbindings'], verbs: ['get', 'list'] },
      ]],
      ['bbb-generation-guard', [{ apiGroups: ['apps'], resources: ['deployments'], verbs: ['get', 'list', 'watch'] }, { apiGroups: [''], resources: ['pods'], verbs: ['get', 'list', 'watch'] }]],
    ]);
    expect([...of('ClusterRoleBinding'), ...of('RoleBinding')].map((m) => `${m.metadata.name} ${m.roleRef.kind}/${m.roleRef.name} ${m.subjects.map((s: any) => `${s.kind}:${s.name}`).join(',')}`)).toEqual([
      'bbb-scaler-nodes ClusterRole/bbb-scaler-nodes Group:bbb-scaler,Group:bbb-generation-guard', 'bbb-scaler Role/bbb-scaler Group:bbb-scaler', 'bbb-generation-guard Role/bbb-generation-guard Group:bbb-generation-guard',
    ]);
    const [policy] = of('ValidatingAdmissionPolicy');
    expect([policy.spec.failurePolicy, policy.spec.matchConstraints.resourceRules, policy.spec.validations.length]).toEqual(['Fail', [{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['pods', 'pods/ephemeralcontainers'] }], 4]);
    expect(of('ValidatingAdmissionPolicyBinding').map((m) => m.spec)).toEqual([{
      policyName: 'bbb-host-network', validationActions: ['Deny'],
      matchResources: { namespaceSelector: { matchExpressions: [{ key: 'kubernetes.io/metadata.name', operator: 'NotIn', values: ['bbb-media', 'bbb-turn', 'kube-system', 'amazon-cloudwatch'] }] } },
    }]);
    expect(of('Namespace').map((m) => `${m.metadata.name} ${m.metadata.labels['pod-security.kubernetes.io/enforce']}`)).toEqual(['bbb-media privileged', 'bbb-turn privileged', 'bbb-frontend restricted']);
    // Every Pod Security label, audit and warn included (mutant V62 of the E04 verifier).
    expect(of('Namespace').map((m) => Object.entries(m.metadata.labels).filter(([k]) => k.startsWith('pod-security.')))).toEqual([
      [['pod-security.kubernetes.io/enforce', 'privileged']], [['pod-security.kubernetes.io/enforce', 'privileged']],
      [['pod-security.kubernetes.io/enforce', 'restricted'], ['pod-security.kubernetes.io/audit', 'restricted'], ['pod-security.kubernetes.io/warn', 'restricted']],
    ]);
    // The four validations word for word: NET_ADMIN and ALL in any case (CEL upperAscii), in containers, initContainers
    // and ephemeralContainers (mutant V50 of the E04 verifier; its finding 4).
    const adds = "has(c.securityContext) && has(c.securityContext.capabilities) && has(c.securityContext.capabilities.add) && c.securityContext.capabilities.add.exists(a, a.upperAscii() == 'NET_ADMIN' || a.upperAscii() == 'ALL')";
    expect(policy.spec.validations.map((v: any) => v.expression)).toEqual([
      '!has(object.spec.hostNetwork) || !object.spec.hostNetwork',
      `!object.spec.containers.exists(c, ${adds})`,
      `!has(object.spec.initContainers) || !object.spec.initContainers.exists(c, ${adds})`,
      `!has(object.spec.ephemeralContainers) || !object.spec.ephemeralContainers.exists(c, ${adds})`,
    ]);
    // Without the Network Policy Controller no NetworkPolicy takes effect (EKS User Guide, auto-net-pol, Step 1).
    expect(of('ConfigMap')).toEqual([{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'amazon-vpc-cni', namespace: 'kube-system' }, data: { 'enable-network-policy-controller': 'true' } }]);
    expect(of('NetworkPolicy').map((m) => m.spec)).toEqual([
      { podSelector: {}, policyTypes: ['Ingress', 'Egress'] },
      { podSelector: {}, policyTypes: ['Egress'], egress: [{ ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] }] },
    ]);
  });

  test('the applier role: Lambda of this account, its log stream, the stage key through CloudWatch Logs and its network interfaces, nothing else', () => {
    const [applierRoleId, r] = role(/applies the Kubernetes objects/);
    expect(r.Properties.AssumeRolePolicyDocument.Statement).toEqual([{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } } }]);
    expect([r.Properties.ManagedPolicyArns, r.Properties.Policies]).toEqual([undefined, undefined]);
    const policies = Object.values(built.cluster.findResources('AWS::IAM::Policy'));
    expect(policies.map((p) => p.Properties.Roles)).toEqual([[{ Ref: applierRoleId }]]);
    expect(policies[0].Properties.PolicyDocument.Statement).toEqual([
      { Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Effect: 'Allow', Resource: { 'Fn::GetAtt': [expect.stringMatching(/^K8sApplyLogGroup/), 'Arn'] } },
      { Action: ['kms:Decrypt', 'kms:GenerateDataKey'], Effect: 'Allow', Resource: { 'Fn::ImportValue': expect.stringMatching(/^Bbb-eks-Data:ExportsOutputFnGetAttKey[0-9A-F]{8}Arn/) }, Condition: { StringEquals: { 'kms:ViaService': 'logs.eu-central-1.amazonaws.com' } } },
      { Action: ['ec2:AssignPrivateIpAddresses', 'ec2:CreateNetworkInterface', 'ec2:DeleteNetworkInterface', 'ec2:DescribeNetworkInterfaces', 'ec2:DescribeSubnets', 'ec2:UnassignPrivateIpAddresses'], Effect: 'Allow', Resource: '*' },
    ]);
  });

  test('the node role: EC2, the minimal node policy and ECR pulls, nothing else', () => {
    const [, r] = role(/Auto Mode nodes/);
    expect(r.Properties.AssumeRolePolicyDocument.Statement).toEqual([{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' } }]);
    expect(r.Properties.ManagedPolicyArns).toEqual(['AmazonEKSWorkerNodeMinimalPolicy', 'AmazonEC2ContainerRegistryPullOnly'].map((p) => ({ 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:iam::aws:policy/${p}`]] })));
    expect(r.Properties.Policies).toBeUndefined();
  });

  test('the applier function: isolated subnets, its own group, one call at a time, no retry, and no resource policy', () => {
    built.cluster.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'index.k8sApply', ReservedConcurrentExecutions: 1, Timeout: 900, Environment: Match.absent(),
      VpcConfig: { SubnetIds: [{ 'Fn::ImportValue': Match.stringLikeRegexp('ExportsOutputRefVpcdataSubnet1') }, { 'Fn::ImportValue': Match.stringLikeRegexp('ExportsOutputRefVpcdataSubnet2') }], SecurityGroupIds: [{ 'Fn::ImportValue': Match.stringLikeRegexp('EksApplierSecurityGroup') }] },
      LoggingConfig: { LogGroup: { Ref: Match.stringLikeRegexp('^K8sApplyLogGroup') } },
    });
    built.cluster.hasResourceProperties('AWS::Lambda::EventInvokeConfig', { MaximumRetryAttempts: 0 });
    // No service and no other account may invoke it: CloudFormation calls it with the rights of the deployer.
    expect(built.cluster.findResources('AWS::Lambda::Permission')).toEqual({});
    expect(applierId).toBe('K8sApply');
    // Its group: HTTPS to the control plane and to S3, nothing reaches it.
    const rules = ['AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress'].flatMap((t) => Object.values(built.network.findResources(t)))
      .filter((r) => JSON.stringify(r).includes('EksApplier')).map((r) => `${r.Type.replace('AWS::EC2::SecurityGroup', '')} ${r.Properties.FromPort}-${r.Properties.ToPort} ${JSON.stringify(r.Properties.SourceSecurityGroupId ?? r.Properties.DestinationSecurityGroupId ?? '').includes('EksControlPlane') ? 'control plane' : 'other'}`);
    expect(rules.sort()).toEqual(['Egress 443-443 control plane', 'Ingress 443-443 other']);
    built.network.hasResourceProperties('AWS::EC2::SecurityGroup', { GroupDescription: 'Applier function: HTTPS to the Kubernetes API and to S3 only', SecurityGroupEgress: [{ CidrIp: '0.0.0.0/0', FromPort: 443, ToPort: 443, IpProtocol: 'tcp', Description: Match.anyValue() }], SecurityGroupIngress: Match.absent() });
  });

  // Finding 7 of the E02 verifier: the whole key policy, so that the same change in both forms cannot pass; finding 6:
  // no statement for the ECS service-linked role with platform eks (it stays with ecs, log-key-grants.test.ts).
  test('the whole stage key policy with platform eks', () => {
    const [[, key]] = Object.entries(built.data.findResources('AWS::KMS::Key'));
    const roleArn = { 'Fn::GetAtt': [Object.keys(built.data.findResources('AWS::IAM::Role', { Properties: { Description: Match.stringLikeRegexp('EKS cluster') } }))[0], 'Arn'] };
    const root = 'arn:aws:iam::123456789012:root';
    expect(key.Properties.KeyPolicy.Statement).toEqual([
      { Action: 'kms:*', Effect: 'Allow', Principal: { AWS: root }, Resource: '*' },
      { Action: ['kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:GenerateDataKeyWithoutPlaintext', 'kms:ReEncryptFrom', 'kms:ReEncryptTo'], Condition: { ArnLike: { 'kms:EncryptionContext:aws:logs:arn': 'arn:aws:logs:eu-central-1:123456789012:log-group:*' } }, Effect: 'Allow', Principal: { Service: 'logs.eu-central-1.amazonaws.com' }, Resource: '*' },
      { Action: ['kms:Decrypt', 'kms:GenerateDataKey*'], Condition: { ArnLike: { 'kms:EncryptionContext:aws:sns:topicArn': 'arn:aws:sns:eu-central-1:123456789012:*' } }, Effect: 'Allow', Principal: { Service: 'cloudwatch.amazonaws.com' }, Resource: '*' },
      { Action: ['kms:CreateGrant', 'kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'], Condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com' } }, Effect: 'Allow', Principal: { AWS: root }, Resource: '*' },
      { Action: ['kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'], Effect: 'Allow', Principal: { AWS: roleArn }, Resource: '*' },
      { Action: ['kms:CreateGrant', 'kms:ListGrants', 'kms:RevokeGrant'], Condition: { Bool: { 'kms:GrantIsForAWSResource': 'true' } }, Effect: 'Allow', Principal: { AWS: roleArn }, Resource: '*' },
    ]);
  });

  // Finding 7 of the E02 verifier (its mutant V21): the switch opens only for true and 'true'.
  test.each([undefined, false, 'false', 1, 'TRUE', 'yes'])('-c eksPreview=%p keeps platform eks refused, before any stack', (value) => {
    const app = new App({ context: { ...require('../cdk.json').context, ...(value === undefined ? {} : { eksPreview: value }) } });
    expect(eksPreview(app)).toBe(false);
    expect(() => buildApp(app, loadConfig('eks', VALID))).toThrow(new ConfigError(`config/eks.json: ${EKS_NOT_BUILT}`));
    expect(app.node.children).toHaveLength(0);
  });

  test('a template placeholder is a whole JSON string with a value; anything else stops synth', () => {
    expect(fill('[{"a": "${x}", "b": "${y}", "c": "${x}"}]', { x: ['p', 'q'], y: true })).toEqual([{ a: ['p', 'q'], b: true, c: ['p', 'q'] }]);
    expect(() => fill('[{"a": "${x}"}]', {})).toThrow('no value for the placeholder ${x}');
    expect(() => fill('[{"a": "bbb-${x}"}]', { x: 'g1' })).toThrow('a placeholder must be a whole JSON string');
    expect(() => fill('[{"a": ${x}}]', { x: 1 })).toThrow('a placeholder must be a whole JSON string');
    // A value cannot leave its field: quotes in it stay inside the string.
    expect(fill('[{"a": "${x}"}]', { x: '", "kind": "Secret' })).toEqual([{ a: '", "kind": "Secret' }]);
  });
});

// Landing F1 (stage pe1, landings/PE1.md): CloudFormation refused the Cluster stack because the export of the cluster's
// CA data had 1560 characters, more than the 1024 an export's value may have. Offline the value is a token, so the
// tests pin where it comes from: no export carries it, and every other layer reads the parameter of the Cluster layer.
describe('platform eks, the cluster CA data crosses no stack export (F1)', () => {
  const variants = fs.readdirSync(VALID).filter((f) => /^eks.*\.json$/.test(f)).map((f) => f.replace(/\.json$/, ''));
  const templates = (name: string) => {
    const app = newApp();
    const stacks = buildApp(app, loadConfig(name, VALID));
    app.synth();
    return Object.fromEntries(Object.entries(stacks).map(([layer, stack]) => [layer, Template.fromStack(stack).toJSON()]));
  };
  const synthesized = Object.fromEntries(variants.map((name) => [name, templates(name)]));
  const reference = (stage: string) => `{{resolve:ssm:/bbb/${stage}/eks/certificate-authority}}`;

  test('the variants of config/valid are the four of platform eks', () => {
    expect(variants.sort()).toEqual(['eks', 'eks-edges', 'eks-no-turn', 'eks-retiring']);
  });

  test.each(variants)('%s: no export holds CertificateAuthorityData, and no template imports it', (name) => {
    const exported = Object.entries(synthesized[name]).flatMap(([layer, t]) => Object.entries(t.Outputs ?? {})
      .filter(([, o]: [string, any]) => o.Export && JSON.stringify(o.Value).includes('CertificateAuthorityData')).map(([id]) => `${layer}:${id}`));
    expect(exported).toEqual([]);
    const imported = Object.entries(synthesized[name]).filter(([, t]) => /"Fn::ImportValue":"[^"]*CertificateAuthorityData/.test(JSON.stringify(t))).map(([layer]) => layer);
    expect(imported).toEqual([]);
  });

  test.each(variants)('%s: the Cluster layer writes the CA data into its parameter, and every other layer reads it from there', (name) => {
    const t = synthesized[name];
    const stage = loadConfig(name, VALID).stage;
    const parameters = Object.values(t.Cluster.Resources).filter((r: any) => r.Type === 'AWS::SSM::Parameter').map((r: any) => r.Properties);
    expect(parameters).toEqual([expect.objectContaining({ Name: `/bbb/${stage}/eks/certificate-authority`, Type: 'String', Tier: 'Standard', Value: { 'Fn::GetAtt': ['Cluster', 'CertificateAuthorityData'] } })]);
    // Each call of the applier outside the Cluster layer, and each kube function's CLUSTER_CA (guard and scaler).
    const read = Object.entries(t).filter(([layer]) => layer !== 'Cluster').flatMap(([layer, tpl]) => Object.entries(tpl.Resources).flatMap(([id, r]: [string, any]) => {
      if (r.Type === 'Custom::K8sApply') return [[`${layer}:${id}`, r.Properties.CaData]];
      const ca = r.Type === 'AWS::Lambda::Function' ? r.Properties.Environment?.Variables?.CLUSTER_CA : undefined;
      return ca === undefined ? [] : [[`${layer}:${id}`, ca]];
    }));
    const layers = [...new Set(read.map(([where]) => where.split(':')[0]))].sort();
    expect(layers).toEqual(['Frontend', 'Media', 'Scaler']);
    expect(read.filter(([, ca]) => ca !== reference(stage))).toEqual([]);
    // The Cluster layer's own call keeps the attribute: a value inside one template has no length limit.
    const own = Object.values(t.Cluster.Resources).filter((r: any) => r.Type === 'Custom::K8sApply').map((r: any) => r.Properties.CaData);
    expect(own).toEqual([{ 'Fn::GetAtt': ['Cluster', 'CertificateAuthorityData'] }]);
  });
});
