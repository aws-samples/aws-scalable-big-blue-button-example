import { App, CfnElement } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig, OWN_HOSTS_MAX_ENTRIES, parseConfig } from '../lib/config';
import { APP_DATABASES, DataStack, GENERATED_SECRETS, VALKEY_DATABASES } from '../lib/data-stack';
import { NetworkStack, NetworkSecurityGroups } from '../lib/network-stack';

/** The Network and Data stacks, asserted on the synthesized templates.
 *  The recording files function's group (NFS to EFS only) and its access point /recordings/unpublished.
 *  owner-order: 2026-11-10 (recording files on EFS removed after retention) */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });

/** The example config with one change, built into an app; returns both stacks and their templates. */
function build(change: (raw: Record<string, any>) => void = () => undefined) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const config = parseConfig(stage, raw);
  const stacks = buildApp(newApp(), config);
  const network = stacks.Network as NetworkStack;
  const data = stacks.Data as DataStack;
  return { config, network, data, net: Template.fromStack(network), dat: Template.fromStack(data) };
}

type Resources = Record<string, { Type: string; Properties?: any; DeletionPolicy?: string }>;
const resources = (t: Template): Resources => t.toJSON().Resources;
const ofType = (t: Template, type: string) => Object.entries(resources(t)).filter(([, r]) => r.Type === type);

interface Rule { group: string; protocol: string; from?: number; to?: number; cidr?: string; cidrV6?: string; source?: string }

/** Every ingress rule of the Network stack: inline ones and AWS::EC2::SecurityGroupIngress resources. */
function ingressRules(t: Template): Rule[] {
  const rules: Rule[] = [];
  const rule = (group: string, r: any): Rule => ({
    group, protocol: String(r.IpProtocol), from: r.FromPort, to: r.ToPort, cidr: r.CidrIp, cidrV6: r.CidrIpv6,
    source: r.SourceSecurityGroupId?.['Fn::GetAtt']?.[0] ?? r.SourcePrefixListId?.['Fn::GetAtt']?.[0],
  });
  for (const [id, r] of ofType(t, 'AWS::EC2::SecurityGroup')) for (const i of r.Properties.SecurityGroupIngress ?? []) rules.push(rule(id, i));
  for (const [, r] of ofType(t, 'AWS::EC2::SecurityGroupIngress')) rules.push(rule(r.Properties.GroupId['Fn::GetAtt'][0], r.Properties));
  return rules;
}

/** Egress rules of a group, inline and separate: "<peer> <protocol> <from>-<to>", the peer a CIDR, group or prefix list. */
function egressRules(t: Template, group: string): string[] {
  return [
    ...(resources(t)[group].Properties.SecurityGroupEgress ?? []),
    ...ofType(t, 'AWS::EC2::SecurityGroupEgress').filter(([, r]) => r.Properties.GroupId['Fn::GetAtt'][0] === group).map(([, r]) => r.Properties),
  ].map((r: any) => `${r.CidrIp ?? (r.DestinationSecurityGroupId ?? r.DestinationPrefixListId)['Fn::GetAtt'][0]} ${r.IpProtocol} ${r.FromPort}-${r.ToPort}`).sort();
}
const ownHostsId = (t: Template) => ofType(t, 'AWS::EC2::PrefixList')[0][0];

/** Logical id of each security group the Network stack exports; the TURN groups as turnLoadBalancer and turnHost, Collabora's as collaboraLoadBalancer and collabora. */
function groupIds(network: NetworkStack): Record<Exclude<keyof NetworkSecurityGroups, 'turn'> | 'turnLoadBalancer' | 'turnHost' | 'collaboraLoadBalancer', string> {
  const { turn, recordingFiles, recordingWorker, handoffFiles, collabora, eksControlPlane, eksApplier, secretsManagerEndpoint, ...groups } = network.securityGroups;
  const all: Record<string, ec2.ISecurityGroup> = { ...groups, ...(recordingFiles ? { recordingFiles } : {}), ...(recordingWorker ? { recordingWorker } : {}), ...(handoffFiles ? { handoffFiles } : {}),
    ...(eksControlPlane ? { eksControlPlane } : {}), ...(eksApplier ? { eksApplier } : {}), ...(secretsManagerEndpoint ? { secretsManagerEndpoint } : {}),
    ...(turn ? { turnLoadBalancer: turn.loadBalancer, turnHost: turn.host } : {}), ...(collabora ? { collaboraLoadBalancer: collabora.loadBalancer, collabora: collabora.tasks } : {}) };
  return Object.fromEntries(Object.entries(all).map(([name, group]) => [name, network.resolve(group.securityGroupId)['Fn::GetAtt'][0]])) as ReturnType<typeof groupIds>;
}

describe('network', () => {
  const { net, network } = build();

  test('no NAT gateway, no Elastic IP, no interface endpoint, one S3 gateway endpoint', () => {
    net.resourceCountIs('AWS::EC2::NatGateway', 0);
    net.resourceCountIs('AWS::EC2::EIP', 0);
    const endpoints = ofType(net, 'AWS::EC2::VPCEndpoint').map(([, r]) => r.Properties);
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0].VpcEndpointType ?? 'Gateway').toBe('Gateway');
    expect(JSON.stringify(endpoints[0].ServiceName)).toMatch(/\.s3/);
  });

  test('VPC 10.20.0.0/16 in two zones: two public and two isolated subnets, no public IPv4 by default', () => {
    // DNS support and host names: without both, the VPC ignores the private zones of the Frontend stack.
    net.hasResourceProperties('AWS::EC2::VPC', { CidrBlock: '10.20.0.0/16', EnableDnsSupport: true, EnableDnsHostnames: true });
    const subnets = ofType(net, 'AWS::EC2::Subnet').map(([, r]) => r.Properties);
    expect(subnets).toHaveLength(4);
    expect(new Set(subnets.map((s) => s.AvailabilityZone))).toEqual(new Set(['eu-central-1a', 'eu-central-1b']));
    expect(subnets.map((s) => s.Tags.find((t: any) => t.Key === 'aws-cdk:subnet-type').Value).sort()).toEqual(['Isolated', 'Isolated', 'Public', 'Public']);
    for (const s of subnets) expect(s.MapPublicIpOnLaunch).toBe(false);
  });

  test('vpcBlockPublicAccessExclusion: absent or false no exclusion; true one allow-bidirectional exclusion per public subnet, none for the data subnets or the VPC', () => {
    net.resourceCountIs('AWS::EC2::VPCBlockPublicAccessExclusion', 0);
    build((r) => { r.vpcBlockPublicAccessExclusion = false; }).net.resourceCountIs('AWS::EC2::VPCBlockPublicAccessExclusion', 0);
    const { net: on } = build((r) => { r.vpcBlockPublicAccessExclusion = true; });
    const publicSubnets = ofType(on, 'AWS::EC2::Subnet')
      .filter(([, r]) => r.Properties.Tags.some((t: any) => t.Key === 'aws-cdk:subnet-type' && t.Value === 'Public'))
      .map(([id]) => id);
    const exclusions = ofType(on, 'AWS::EC2::VPCBlockPublicAccessExclusion').map(([, r]) => r.Properties);
    expect(exclusions).toHaveLength(2);
    for (const e of exclusions) {
      expect(e.InternetGatewayExclusionMode).toBe('allow-bidirectional');
      expect(e.VpcId).toBeUndefined();
    }
    expect(exclusions.map((e) => e.SubnetId.Ref).sort()).toEqual([...publicSubnets].sort());
    // The subnets and everything else stay as they are: the switch only adds the two exclusions.
    // (CDKMetadata lists the construct types used, so it changes with them.)
    const without = (t: Template) => Object.fromEntries(Object.entries(resources(t))
      .filter(([, r]) => !['AWS::EC2::VPCBlockPublicAccessExclusion', 'AWS::CDK::Metadata'].includes(r.Type)));
    expect(without(on)).toEqual(without(net));
  });

  test('the isolated subnets have no route out of the VPC', () => {
    const isolated = ofType(net, 'AWS::EC2::Subnet')
      .filter(([, r]) => r.Properties.Tags.some((t: any) => t.Key === 'aws-cdk:subnet-type' && t.Value === 'Isolated'))
      .map(([id]) => id);
    const tables = ofType(net, 'AWS::EC2::SubnetRouteTableAssociation')
      .filter(([, r]) => isolated.includes(r.Properties.SubnetId.Ref))
      .map(([, r]) => r.Properties.RouteTableId.Ref);
    expect(tables).toHaveLength(2);
    for (const [, route] of ofType(net, 'AWS::EC2::Route')) expect(tables).not.toContain(route.Properties.RouteTableId.Ref);
  });

  test('with narrowed allowedIngressCidrs no ingress rule is open to the world', () => {
    const cidrs = ['203.0.113.0/24', '198.51.100.0/24'];
    const { net: narrowed, network: n } = build((r) => { r.allowedIngressCidrs = cidrs; });
    const ids = groupIds(n);
    const rules = ingressRules(narrowed);
    for (const r of rules) {
      expect(r.cidrV6).toBeUndefined();
      if (r.cidr !== undefined) expect(cidrs).toContain(r.cidr);
    }
    const external = rules.filter((r) => r.cidr !== undefined);
    const name = (group: string) => Object.entries(ids).find(([, id]) => id === group)?.[0] ?? group;
    expect(external.map((r) => `${name(r.group)} ${r.protocol} ${r.from}-${r.to} ${r.cidr}`).sort()).toEqual(
      cidrs.flatMap((c) => [`alb tcp 443-443 ${c}`, `alb tcp 80-80 ${c}`, `bbbHost udp 16384-32768 ${c}`,
        `turnLoadBalancer tcp 443-443 ${c}`, `turnLoadBalancer udp 3478-3478 ${c}`, `turnHost udp 49152-65535 ${c}`]).sort(),
    );
  });

  test('every rule open to 0.0.0.0/0 comes from allowedIngressCidrs: ALB 80 and 443, media UDP, TURN 443 and 3478 at its NLB, the relay ports', () => {
    const ids = groupIds(network);
    const open = ingressRules(net).filter((r) => r.cidr === '0.0.0.0/0');
    expect(open.map((r) => `${r.group} ${r.protocol} ${r.from}-${r.to}`).sort()).toEqual(
      [`${ids.alb} tcp 443-443`, `${ids.alb} tcp 80-80`, `${ids.bbbHost} udp 16384-32768`,
        `${ids.turnLoadBalancer} tcp 443-443`, `${ids.turnLoadBalancer} udp 3478-3478`, `${ids.turnHost} udp 49152-65535`].sort(),
    );
  });

  test('TURN hosts take 3478 (TCP and UDP) only from the TURN load balancer, the relay ports only from allowedIngressCidrs, nothing else', () => {
    const ids = groupIds(network);
    const host = ingressRules(net).filter((r) => r.group === ids.turnHost).map((r) => `${r.source ?? r.cidr} ${r.protocol} ${r.from}-${r.to}`);
    expect(host.sort()).toEqual([`${ids.turnLoadBalancer} tcp 3478-3478`, `${ids.turnLoadBalancer} udp 3478-3478`, '0.0.0.0/0 udp 49152-65535'].sort());
    // The NLB reaches only coturn; the hosts go out on HTTPS (images, AWS APIs) and, landing S1-05b, UDP only to the
    // own BigBlueButton hosts' media ports: no UDP to 0.0.0.0/0 any more.
    expect(egressRules(net, ids.turnLoadBalancer)).toEqual([`${ids.turnHost} tcp 3478-3478`, `${ids.turnHost} udp 3478-3478`].sort());
    expect(egressRules(net, ids.turnHost)).toEqual(['0.0.0.0/0 tcp 443-443', `${ownHostsId(net)} udp 16384-32768`]);
    expect(JSON.stringify(egressRules(net, ids.turnHost))).not.toMatch(/0\.0\.0\.0\/0 (udp|-1)/);
  });

  // Landing S1-05b, owner-order: 2026-11-24 (S1 landing plan approved by the owner).
  test('the prefix list bbb-<stage>-own-hosts: IPv4, no entry in the template, turn.ownHostsMaxEntries (absent: 32), deleted with the stack', () => {
    const [[, list], ...more] = ofType(net, 'AWS::EC2::PrefixList');
    expect(more).toEqual([]);
    expect(list.Properties).toEqual({ PrefixListName: 'bbb-example-own-hosts', AddressFamily: 'IPv4', MaxEntries: 32, Tags: expect.any(Array) });
    expect(list.DeletionPolicy).toBeUndefined();
    const { net: absent } = build((r) => { delete r.turn.ownHostsMaxEntries; });
    expect(ofType(absent, 'AWS::EC2::PrefixList')[0][1].Properties.MaxEntries).toBe(OWN_HOSTS_MAX_ENTRIES);
    expect(OWN_HOSTS_MAX_ENTRIES).toBe(32);
    const { net: sized } = build((r) => { r.turn.ownHostsMaxEntries = 12; });
    expect(ofType(sized, 'AWS::EC2::PrefixList')[0][1].Properties.MaxEntries).toBe(12);
    for (const bad of [0, 60, 2.5]) expect(() => build((r) => { r.turn.ownHostsMaxEntries = bad; })).toThrow(/turn\.ownHostsMaxEntries/);
    // The schema's maximum is the largest size the TURN hosts' outbound rules deploy with under the default quota of
    // 60: the list's rule counts with MaxEntries, every other rule with 1, and together they fill exactly 60.
    const max: number = require('../../config/schema.json').properties.turn.properties.ownHostsMaxEntries.maximum;
    const atMax = build((r) => { r.turn.ownHostsMaxEntries = max; });
    const egress = egressRules(atMax.net, groupIds(atMax.network).turnHost);
    const size: number = ofType(atMax.net, 'AWS::EC2::PrefixList')[0][1].Properties.MaxEntries;
    expect(size).toBe(max);
    expect(egress.reduce((sum, rule) => sum + (rule.startsWith(`${ownHostsId(atMax.net)} `) ? size : 1), 0)).toBe(60);
  });

  test('with a narrowed allowedIngressCidrs the relay passes through the list both ways; with 0.0.0.0/0 only the TURN egress names it; no other group, no wider rule', () => {
    const narrow = build((r) => { r.allowedIngressCidrs = ['203.0.113.0/24', '198.51.100.0/24']; });
    const i = groupIds(narrow.network);
    const pl = ownHostsId(narrow.net);
    const byList = (t: Template) => ingressRules(t).filter((r) => r.source === ownHostsId(t)).map((r) => `${r.group} ${r.protocol} ${r.from}-${r.to}`).sort();
    expect(byList(narrow.net)).toEqual([`${i.bbbHost} udp 16384-32768`, `${i.turnHost} udp 49152-65535`].sort());
    expect(egressRules(narrow.net, i.turnHost)).toEqual(['0.0.0.0/0 tcp 443-443', `${pl} udp 16384-32768`]);
    // The networks of the configuration keep one rule each per port; the list adds one rule per group, never a network.
    const ingress = ingressRules(narrow.net);
    expect(ingress.filter((r) => r.cidr !== undefined).length).toBe(2 * 6);
    expect(ingress.filter((r) => r.group === i.alb).every((r) => r.cidr !== undefined)).toBe(true);
    expect(byList(net)).toEqual([]);
    // Without TURN hosts the list exists (the scaler keeps it) but no rule names it.
    const none = build((r) => { r.turn.hosts = 0; r.allowedIngressCidrs = ['203.0.113.0/24']; });
    expect(ofType(none.net, 'AWS::EC2::PrefixList')).toHaveLength(1);
    expect(JSON.stringify(resources(none.net))).not.toMatch(/PrefixListId/);
  });

  test('turn.hosts 0: no TURN security group and no TURN rule', () => {
    const { net: none, network: n } = build((r) => { r.turn.hosts = 0; });
    expect(n.securityGroups.turn).toBeUndefined();
    expect(ofType(none, 'AWS::EC2::SecurityGroup').map(([, r]) => r.Properties.GroupDescription)).not.toEqual(expect.arrayContaining([expect.stringMatching(/TURN/)]));
    expect(JSON.stringify(resources(none))).not.toMatch(/TURN|49152|3478/);
  });

  test('BigBlueButton hosts take TCP only on 8443, from the public and the internal ALB and the scaler probe', () => {
    const ids = groupIds(network);
    const tcp = ingressRules(net).filter((r) => r.group === ids.bbbHost && r.protocol !== 'udp');
    expect(tcp.map((r) => `${r.source} ${r.protocol} ${r.from}-${r.to} ${r.cidr}`).sort()).toEqual([`${ids.alb} tcp 8443-8443 undefined`, `${ids.internalAlb} tcp 8443-8443 undefined`, `${ids.probe} tcp 8443-8443 undefined`].sort());
  });

  // Landing RC2A, findings D2 and D8: the hosts reach Greenlight's callbacks and their own default.pdf through it.
  test('the internal ALB: HTTPS 443 only from the tasks, the probe group and the hosts, out only to Scalelite nginx, Greenlight and the hosts\' Caddy', () => {
    const ids = groupIds(network);
    const egress = (group: string) => [
      ...(resources(net)[group].Properties.SecurityGroupEgress ?? []),
      ...ofType(net, 'AWS::EC2::SecurityGroupEgress').filter(([, r]) => r.Properties.GroupId['Fn::GetAtt'][0] === group).map(([, r]) => r.Properties),
    ].map((r: any) => `${r.CidrIp ?? r.DestinationSecurityGroupId['Fn::GetAtt'][0]} ${r.IpProtocol} ${r.FromPort}-${r.ToPort}`).sort();
    for (const narrowed of [false, true]) {
      const b = narrowed ? build((r) => { r.allowedIngressCidrs = ['203.0.113.0/24']; }) : { net, network };
      const i = groupIds(b.network);
      const ingress = ingressRules(b.net).filter((r) => r.group === i.internalAlb);
      expect(ingress.map((r) => `${r.source} ${r.protocol} ${r.from}-${r.to} ${r.cidr}`).sort()).toEqual([`${i.tasks} tcp 443-443 undefined`, `${i.probe} tcp 443-443 undefined`, `${i.bbbHost} tcp 443-443 undefined`].sort());
      expect(ingressRules(b.net).filter((r) => r.group === i.probe)).toEqual([]);
    }
    expect(egress(ids.internalAlb)).toEqual([`${ids.tasks} tcp 80-80`, `${ids.tasks} tcp 3000-3000`, `${ids.bbbHost} tcp 8443-8443`].sort());
    // The probe: the internal ALB, and the hosts' Caddy for a host in Terminating:Wait; no address, no ingress.
    expect(egress(ids.probe)).toEqual([`${ids.internalAlb} tcp 443-443`, `${ids.bbbHost} tcp 8443-8443`].sort());
  });

  test('tasks are reached only from the two ALBs and from tasks; data stores only from the tasks (EFS also from the hosts and the recording files function)', () => {
    const ids = groupIds(network);
    const by = (group: string) => ingressRules(net).filter((r) => r.group === group).map((r) => `${r.source} ${r.protocol} ${r.from}`).sort();
    // Task to task: only Scalelite nginx to the Scalelite API on 3000 (Service Connect); Greenlight reaches nginx
    // through the internal ALB, which forwards to 80; the internal ALB reaches Greenlight on 3000 for its callbacks.
    expect(by(ids.tasks)).toEqual([`${ids.alb} tcp 3000`, `${ids.alb} tcp 80`, `${ids.internalAlb} tcp 80`, `${ids.internalAlb} tcp 3000`, `${ids.tasks} tcp 3000`].sort());
    expect(by(ids.database)).toEqual([`${ids.tasks} tcp 5432`]);
    expect(by(ids.cache)).toEqual([`${ids.tasks} tcp 6379`]);
    expect(by(ids.fileSystem)).toEqual([`${ids.bbbHost} tcp 2049`, `${ids.recordingFiles} tcp 2049`, `${ids.tasks} tcp 2049`].sort());
  });

  test('the recording files group reaches EFS on NFS and nothing else, and nothing reaches it; without recording it does not exist', () => {
    const ids = groupIds(network);
    const group = resources(net)[ids.recordingFiles];
    expect(group.Properties.GroupDescription).toBe('Recording files function: NFS to EFS only');
    const egress = [
      ...(group.Properties.SecurityGroupEgress ?? []),
      ...ofType(net, 'AWS::EC2::SecurityGroupEgress').filter(([, r]) => r.Properties.GroupId['Fn::GetAtt'][0] === ids.recordingFiles).map(([, r]) => r.Properties),
    ].map((r: any) => `${r.CidrIp ?? r.DestinationSecurityGroupId['Fn::GetAtt'][0]} ${r.IpProtocol} ${r.FromPort}-${r.ToPort}`);
    expect(egress).toEqual([`${ids.fileSystem} tcp 2049-2049`]);
    expect(ingressRules(net).filter((r) => r.group === ids.recordingFiles)).toEqual([]);
    // Only the file system takes it as a source, on NFS: no way to the internal ALB (Scalelite), the hosts or a data store.
    expect(ingressRules(net).filter((r) => r.source === ids.recordingFiles).map((r) => `${r.group} ${r.protocol} ${r.from}-${r.to}`)).toEqual([`${ids.fileSystem} tcp 2049-2049`]);
    const { net: off, network: n } = build((r) => { r.bbb.recording = false; r.bbb.recordingsDeleted = true; });
    expect(n.securityGroups.recordingFiles).toBeUndefined();
    expect(JSON.stringify(resources(off))).not.toMatch(/RecordingFiles|Recording files/);
    expect(ofType(off, 'AWS::EC2::SecurityGroup')).toHaveLength(ofType(net, 'AWS::EC2::SecurityGroup').length - 1);
  });

  test('tasks go out only on HTTPS and SMTP with STARTTLS to the internet, and to the data stores, the internal ALB and each other', () => {
    const ids = groupIds(network);
    const egress = [
      ...(resources(net)[ids.tasks].Properties.SecurityGroupEgress ?? []),
      ...ofType(net, 'AWS::EC2::SecurityGroupEgress').filter(([, r]) => r.Properties.GroupId['Fn::GetAtt'][0] === ids.tasks).map(([, r]) => r.Properties),
    ].map((r: any) => `${r.CidrIp ?? r.DestinationSecurityGroupId['Fn::GetAtt'][0]} ${r.IpProtocol} ${r.FromPort}-${r.ToPort}`);
    expect(egress.sort()).toEqual([
      '0.0.0.0/0 tcp 443-443', '0.0.0.0/0 tcp 587-587',
      `${ids.database} tcp 5432-5432`, `${ids.cache} tcp 6379-6379`, `${ids.fileSystem} tcp 2049-2049`,
      `${ids.internalAlb} tcp 443-443`, `${ids.tasks} tcp 3000-3000`,
    ].sort());
  });

  test('the data security groups have no way out', () => {
    const ids = groupIds(network);
    for (const group of [ids.database, ids.cache, ids.fileSystem]) {
      expect(resources(net)[group].Properties.SecurityGroupEgress).toEqual([expect.objectContaining({ CidrIp: '255.255.255.255/32', Description: 'Disallow all traffic' })]);
      expect(ofType(net, 'AWS::EC2::SecurityGroupEgress').filter(([, r]) => r.Properties.GroupId['Fn::GetAtt'][0] === group)).toEqual([]);
    }
  });
});

describe('data', () => {
  const { dat, data, config } = build();
  const keyArn = { 'Fn::GetAtt': [data.getLogicalId(data.key.node.defaultChild as CfnElement), 'Arn'] };

  test('one KMS key with rotation', () => {
    dat.resourceCountIs('AWS::KMS::Key', 1);
    dat.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true, PendingWindowInDays: 7 });
  });

  test('Aurora PostgreSQL 17.7 Serverless v2: encrypted with the key, TLS forced, password managed by RDS', () => {
    dat.hasResourceProperties('AWS::RDS::DBCluster', {
      Engine: 'aurora-postgresql',
      EngineVersion: '17.7',
      StorageEncrypted: true,
      KmsKeyId: keyArn,
      ManageMasterUserPassword: true,
      MasterUserSecret: { KmsKeyId: keyArn },
      ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 2 },
      BackupRetentionPeriod: config.backupRetentionDays,
    });
    const [[groupId]] = ofType(dat, 'AWS::RDS::DBClusterParameterGroup').filter(([, r]) => r.Properties.Parameters['rds.force_ssl'] === '1');
    dat.hasResourceProperties('AWS::RDS::DBCluster', { DBClusterParameterGroupName: { Ref: groupId } });
    const instances = ofType(dat, 'AWS::RDS::DBInstance').map(([, r]) => r.Properties);
    expect(instances).toHaveLength(2);
    for (const i of instances) expect(i).toMatchObject({ PubliclyAccessible: false, DBInstanceClass: 'db.serverless', PerformanceInsightsKMSKeyId: keyArn });
  });

  test('database users: the Data API on; one generated database user secret per application, with the key and its user name', () => {
    dat.hasResourceProperties('AWS::RDS::DBCluster', { EnableHttpEndpoint: true });
    const users = ofType(dat, 'AWS::SecretsManager::Secret').filter(([id]) => id.startsWith('DatabaseUser')).map(([, r]) => r.Properties);
    expect(users.map((u) => u.GenerateSecretString)).toEqual(Object.values(APP_DATABASES).map(({ user }) => ({
      SecretStringTemplate: JSON.stringify({ username: user }), GenerateStringKey: 'password', PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false, RequireEachIncludedType: true,
    })));
    for (const u of users) expect([u.KmsKeyId, u.SecretString]).toEqual([keyArn, undefined]);
    expect(APP_DATABASES).toEqual({
      greenlight: { user: 'greenlight', database: 'greenlight', createDb: false },
      scalelite: { user: 'scalelite', database: 'scalelite', createDb: true },
    });
    expect(Object.values(data.appDatabases).map((a) => a.secret.secretArn)).toHaveLength(2);
  });

  test('Valkey 8.1: TLS required, AUTH token from Secrets Manager, encrypted at rest with the key, two zones', () => {
    dat.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', {
      Engine: 'valkey',
      EngineVersion: '8.1',
      TransitEncryptionEnabled: true,
      TransitEncryptionMode: 'required',
      AtRestEncryptionEnabled: true,
      KmsKeyId: keyArn,
      NumCacheClusters: 2,
      MultiAZEnabled: true,
      AutomaticFailoverEnabled: true,
    });
    const single = build((r) => { r.cacheAzMode = 'single-az'; }).dat;
    single.hasResourceProperties('AWS::ElastiCache::ReplicationGroup', { NumCacheClusters: 1, MultiAZEnabled: false, AutomaticFailoverEnabled: false });
  });

  test('EFS: encrypted with the key; mounts only with TLS and through an access point that enforces its user', () => {
    dat.hasResourceProperties('AWS::EFS::FileSystem', { Encrypted: true, KmsKeyId: keyArn });
    const policy = ofType(dat, 'AWS::EFS::FileSystem')[0][1].Properties.FileSystemPolicy.Statement;
    expect(policy).toEqual(expect.arrayContaining([
      expect.objectContaining({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
      expect.objectContaining({ Effect: 'Deny', Action: expect.arrayContaining(['elasticfilesystem:ClientMount']), Condition: { Null: { 'elasticfilesystem:AccessPointArn': 'true' } } }),
    ]));
    for (const statement of policy) expect(statement.Principal).toEqual({ AWS: 'arn:aws:iam::123456789012:root' });
    for (const statement of policy.filter((s: any) => s.Effect === 'Allow')) expect(statement.Action).not.toContain('elasticfilesystem:ClientRootAccess');
    const points = ofType(dat, 'AWS::EFS::AccessPoint').map(([, r]) => r.Properties);
    expect(points.map((p) => p.RootDirectory.Path).sort()).toEqual(['/greenlight', '/recordings', '/recordings/published', '/recordings/unpublished', '/spool']);
    for (const p of points) expect(p.PosixUser).toEqual({ Uid: '1000', Gid: '1000' });
  });

  test('the access point /recordings/unpublished, Scalelite\'s identity, only with recording', () => {
    const [[, unpublished]] = ofType(dat, 'AWS::EFS::AccessPoint').filter(([, r]) => r.Properties.RootDirectory.Path === '/recordings/unpublished');
    expect(unpublished.Properties).toMatchObject({
      FileSystemId: { Ref: expect.stringMatching(/^FileSystem/) },
      PosixUser: { Uid: '1000', Gid: '1000' },
      RootDirectory: { Path: '/recordings/unpublished', CreationInfo: { OwnerUid: '1000', OwnerGid: '1000', Permissions: '750' } },
    });
    expect(data.accessPoints.unpublished).toBeDefined();
    const { dat: off, data: d } = build((r) => { r.bbb.recording = false; r.bbb.recordingsDeleted = true; });
    expect(d.accessPoints.unpublished).toBeUndefined();
    expect(ofType(off, 'AWS::EFS::AccessPoint').map(([, r]) => r.Properties.RootDirectory.Path).sort()).toEqual(['/greenlight', '/recordings', '/recordings/published', '/spool']);
  });

  test('every secret is generated at deploy or derived from one, and encrypted with the key', () => {
    const secrets = ofType(dat, 'AWS::SecretsManager::Secret').map(([, r]) => r.Properties);
    const derived = secrets.filter((s) => s.SecretString !== undefined);
    // Derived: one REDIS_URL per Valkey client and LIVEKIT_KEYS for the BigBlueButton hosts; one database user per application.
    expect(secrets).toHaveLength(Object.keys(GENERATED_SECRETS).length + Object.keys(VALKEY_DATABASES).length + 1 + Object.keys(APP_DATABASES).length);
    for (const s of secrets.filter((x) => x.SecretString === undefined)) expect(s.GenerateSecretString).toMatchObject({ ExcludePunctuation: true });
    for (const s of secrets) expect(s.KmsKeyId).toEqual(keyArn);
    // The REDIS_URL secrets: TLS scheme, the AUTH token only as a dynamic reference, one database per client.
    expect(VALKEY_DATABASES).toEqual({ scalelite: 0, greenlight: 1 });
    const urls = derived.map((s) => JSON.stringify(s.SecretString)).filter((s) => s.includes('rediss://')).sort();
    expect(urls).toEqual([0, 1].map((db) =>
      expect.stringMatching(new RegExp(`^\\{"Fn::Join":\\["",\\["rediss://:\\{\\{resolve:secretsmanager:",\\{"Ref":"Secretvalkey.*"\\},":SecretString:::\\}\\}@",\\{"Fn::GetAtt":\\["Cache","PrimaryEndPoint.Address"\\]\\},":6379/${db}"\\]\\]\\}$`))));
    // LIVEKIT_KEYS: the key name and only a dynamic reference to the LiveKit API secret.
    expect(derived.map((s) => JSON.stringify(s.SecretString)).filter((s) => !s.includes('rediss://'))).toEqual([
      expect.stringMatching(/^\{"Fn::Join":\["",\["bbb: \{\{resolve:secretsmanager:",\{"Ref":"SecretlivekitApiSecret[0-9A-F]+"\},":SecretString:::\}\}"\]\]\}$/),
    ]);
  });

  test('every log group is encrypted with the key and keeps logs at most logRetentionDays', () => {
    const groups = ofType(dat, 'AWS::Logs::LogGroup').map(([, r]) => r.Properties);
    expect(groups.length).toBeGreaterThanOrEqual(2);
    for (const g of groups) {
      expect(g.KmsKeyId).toEqual(keyArn);
      expect(g.RetentionInDays).toBeLessThanOrEqual(config.logRetentionDays);
    }
  });

  test('the flow log records all traffic of the VPC', () => {
    dat.hasResourceProperties('AWS::EC2::FlowLog', {
      ResourceType: 'VPC',
      TrafficType: 'ALL',
      ResourceId: { 'Fn::ImportValue': Match.stringLikeRegexp('^Bbb-example-Network:ExportsOutputRefVpc[0-9A-F]+$') },
    });
  });

  test('Aurora, Valkey and EFS sit only in the isolated subnets', () => {
    const isolatedSubnet = { 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Network:ExportsOutputRefVpcdataSubnet\d/) };
    for (const [, r] of ofType(dat, 'AWS::RDS::DBSubnetGroup')) expect(r.Properties.SubnetIds).toEqual([isolatedSubnet, isolatedSubnet]);
    for (const [, r] of ofType(dat, 'AWS::ElastiCache::SubnetGroup')) expect(r.Properties.SubnetIds).toEqual([isolatedSubnet, isolatedSubnet]);
    const targets = ofType(dat, 'AWS::EFS::MountTarget');
    expect(targets).toHaveLength(2);
    for (const [, r] of targets) expect(r.Properties.SubnetId).toEqual(isolatedSubnet);
  });

  test('no secret value in a template: no password property, AUTH token only as a dynamic reference, outputs only ids', () => {
    const text = JSON.stringify(dat.toJSON());
    expect(text).not.toMatch(/"MasterUserPassword"/);
    const token = ofType(dat, 'AWS::ElastiCache::ReplicationGroup')[0][1].Properties.AuthToken;
    expect(token['Fn::Join'][1][0]).toBe('{{resolve:secretsmanager:');
    // The exports later stacks import: references and attributes (ARNs, ids, endpoints), never a literal value.
    for (const output of Object.values(dat.toJSON().Outputs ?? {}) as { Value: Record<string, unknown> }[]) {
      expect(Object.keys(output.Value)).toEqual([expect.stringMatching(/^(Ref|Fn::GetAtt)$/)]);
    }
  });
});

describe('retainData', () => {
  const stateful = ['AWS::KMS::Key', 'AWS::RDS::DBCluster', 'AWS::ElastiCache::ReplicationGroup', 'AWS::EFS::FileSystem', 'AWS::SecretsManager::Secret', 'AWS::Logs::LogGroup'];
  const policies = (t: Template) => new Set(Object.values(resources(t)).filter((r) => stateful.includes(r.Type)).map((r) => r.DeletionPolicy));

  test('false: everything is deleted with the stacks, no deletion protection, no backup vault', () => {
    const { dat, data } = build((r) => { r.retainData = false; });
    expect(policies(dat)).toEqual(new Set(['Delete']));
    dat.hasResourceProperties('AWS::RDS::DBCluster', { DeletionProtection: false });
    dat.hasResourceProperties('AWS::EFS::FileSystem', { BackupPolicy: { Status: 'DISABLED' } });
    expect(data.terminationProtection).toBe(false);
  });

  test('true: data is retained, deletion and termination protection are on, EFS is backed up', () => {
    const { dat, data } = build((r) => { r.retainData = true; });
    expect(policies(dat)).toEqual(new Set(['Retain']));
    dat.hasResourceProperties('AWS::RDS::DBCluster', { DeletionProtection: true });
    dat.hasResourceProperties('AWS::EFS::FileSystem', { BackupPolicy: { Status: 'ENABLED' } });
    expect(data.terminationProtection).toBe(true);
  });
});

describe('stacks', () => {
  const { net, dat } = build();

  test('Data takes its values from Network; Network imports nothing', () => {
    const imports = JSON.stringify(dat.toJSON()).match(/"Fn::ImportValue":"[^"]+"/g) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    for (const i of imports) expect(i).toMatch(/"Fn::ImportValue":"Bbb-example-Network:/);
    expect(JSON.stringify(net.toJSON())).not.toMatch(/Fn::ImportValue/);
  });

  test.each([['Network'], ['Data']])('every taggable resource of %s carries project, stage and owner', (layer) => {
    const t = layer === 'Network' ? net : dat;
    const tagged = Object.entries(resources(t)).filter(([, r]) => r.Properties && ['Tags', 'FileSystemTags', 'AccessPointTags'].some((k) => k in r.Properties));
    // These types take tags; each must have them.
    const mustTag = ['AWS::EC2::VPC', 'AWS::EC2::Subnet', 'AWS::EC2::SecurityGroup', 'AWS::KMS::Key', 'AWS::RDS::DBCluster', 'AWS::RDS::DBInstance',
      'AWS::ElastiCache::ReplicationGroup', 'AWS::EFS::FileSystem', 'AWS::EFS::AccessPoint', 'AWS::SecretsManager::Secret', 'AWS::Logs::LogGroup', 'AWS::EC2::FlowLog'];
    for (const [id, r] of Object.entries(resources(t))) if (mustTag.includes(r.Type)) expect([id, tagged.some(([tid]) => tid === id)]).toEqual([id, true]);
    for (const [, r] of tagged) {
      const tags = r.Properties.Tags ?? r.Properties.FileSystemTags ?? r.Properties.AccessPointTags;
      const list = Array.isArray(tags) ? tags : Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
      expect(list).toEqual(expect.arrayContaining([
        { Key: 'project', Value: 'scalable-bigbluebutton' }, { Key: 'stage', Value: 'example' }, { Key: 'owner', Value: 'example-team' },
      ]));
    }
  });
});
