import * as fs from 'node:fs';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
// regression: F1 (stage pe1, CloudFormation refused the export of the cluster CA data: 1560 characters, limit 1024)

// Landing T15 (PE1 run 1, landings/PE1.md; F1-verify point 4): CloudFormation refuses an export whose value has more
// than 1024 characters, and only at deploy time: offline the value is a token, so synth, cfn-lint, checkov and the other
// tests cannot see its length. This gate reads every export of every stack of config/example.json and of each
// config/valid/*.json (platform eks in the preview) and gives each value an upper bound from what AWS allows for it
// (BOUNDS). It fails on a value of a known-long attribute (KNOWN_LONG), on a composed value (Fn::Join, Fn::Sub, a
// dynamic reference, a policy or other JSON), on a value without a known bound, and on a bound above the limit; and it
// prints the longest bound of the rest.
// shortcut: the bounds come from the AWS limits on names, ids and ARNs (stage at most 20 characters, cdk/lib/config.ts),
// not from a deployment; a new attribute gets its bound here with its source before it may be exported.

const LIMIT = 1024;
const VALID = path.join(CONFIG_DIR, 'valid');
const newApp = (): App => new App({ context: { ...require('../cdk.json').context, eksPreview: 'true' }, analyticsReporting: true });

/** Attributes whose value is long by nature: never exported (the CA data had 1560 characters on stage pe1). */
const KNOWN_LONG = ['AWS::EKS::Cluster.CertificateAuthorityData'];

/** ARN prefix bound: arn:aws-us-gov:<service>:<region>:<account>: with a region of at most 20 and a service of at most 20 characters. */
const ARN = 4 + 10 + 1 + 20 + 1 + 20 + 1 + 12 + 1;
/**
 * Upper bounds of exported values, by `Ref <type>` or `<type>.<attribute>`, with their source. Ids: sg-, subnet-, vpc-,
 * pl-, fs- and fsap- with 17 hex digits. Names: ElastiCache replication group 40, RDS cluster 63, IAM role 64, Lambda
 * function 64, load balancer and target group 32 (ARNs and full names with a 16-hex id), secret name 512 plus `-` and 6,
 * ECS cluster and service and Auto Scaling group 255, Cloud Map namespace id ns- with 16 characters.
 */
const BOUNDS: Record<string, number> = {
  'AWS::EC2::SecurityGroup.GroupId': 24,
  'Ref AWS::EC2::SecurityGroup': 24,
  'Ref AWS::EC2::Subnet': 24,
  'Ref AWS::EC2::VPC': 21,
  'AWS::EC2::PrefixList.PrefixListId': 24,
  'Ref AWS::EC2::PrefixList': 24,
  'AWS::EC2::PrefixList.Arn': ARN + 'prefix-list/'.length + 20,
  'Ref AWS::EFS::AccessPoint': 24,
  'AWS::EFS::AccessPoint.AccessPointId': 24,
  'Ref AWS::EFS::FileSystem': 24,
  'AWS::EFS::FileSystem.FileSystemId': 24,
  'AWS::EFS::FileSystem.Arn': ARN + 'file-system/'.length + 20,
  'Ref AWS::ElastiCache::ReplicationGroup': 40,
  'Ref AWS::RDS::DBCluster': 63,
  'AWS::RDS::DBCluster.Endpoint.Address': 63 + '.cluster-'.length + 12 + 1 + 20 + '.rds.amazonaws.com.cn'.length,
  'AWS::RDS::DBCluster.Endpoint.Port': 5,
  'AWS::RDS::DBCluster.MasterUserSecret.SecretArn': ARN + 'secret:'.length + 512 + 7,
  'Ref AWS::IAM::Role': 64,
  'AWS::IAM::Role.Arn': 4 + 10 + 1 + 3 + 2 + 12 + 1 + 'role'.length + 512 + 64,
  'AWS::KMS::Key.Arn': ARN + 'key/'.length + 36,
  'AWS::Lambda::Function.Arn': ARN + 'function:'.length + 64,
  'AWS::ElasticLoadBalancingV2::LoadBalancer.LoadBalancerFullName': 'app/'.length + 32 + 1 + 16,
  'AWS::ElasticLoadBalancingV2::LoadBalancer.DNSName': 32 + 1 + 16 + 1 + 20 + '.elb.amazonaws.com.cn'.length + 'internal-'.length,
  'Ref AWS::ElasticLoadBalancingV2::LoadBalancer': ARN + 'loadbalancer/app/'.length + 32 + 1 + 16,
  'AWS::ElasticLoadBalancingV2::TargetGroup.TargetGroupFullName': 'targetgroup/'.length + 32 + 1 + 16,
  'Ref AWS::ElasticLoadBalancingV2::TargetGroup': ARN + 'targetgroup/'.length + 32 + 1 + 16,
  'Ref AWS::ElasticLoadBalancingV2::Listener': ARN + 'listener/app/'.length + 32 + 1 + 16 + 1 + 16,
  'Ref AWS::SecretsManager::Secret': ARN + 'secret:'.length + 512 + 7,
  'Ref AWS::ECS::Cluster': 255,
  'AWS::ECS::Cluster.Arn': ARN + 'cluster/'.length + 255,
  'AWS::ECS::Service.Name': 255,
  'Ref AWS::AutoScaling::AutoScalingGroup': 255,
  'AWS::ServiceDiscovery::PrivateDnsNamespace.Arn': ARN + 'namespace/'.length + 19,
  'AWS::EKS::Cluster.Endpoint': 'https://'.length + 32 + '.gr7.'.length + 20 + '.eks.amazonaws.com.cn'.length,
};

type Out = { variant: string; stack: string; id: string; kind: string; bound?: number; refused?: string };

/** The kind of an exported value and its bound, or why it has none. */
function exportBound(value: unknown, resources: Record<string, { Type: string }>): { kind: string; bound?: number; refused?: string } {
  if (typeof value === 'string') {
    return value.includes('{{resolve:') ? { kind: 'dynamic reference', refused: 'a dynamic reference resolves to a value of unknown length' } : { kind: 'literal', bound: value.length };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { kind: JSON.stringify(value), refused: 'not a string, Ref or Fn::GetAtt' };
  const keys = Object.keys(value);
  const v = value as Record<string, any>;
  if (keys.length === 1 && typeof v.Ref === 'string') {
    const kind = `Ref ${resources[v.Ref]?.Type ?? v.Ref}`;
    return BOUNDS[kind] === undefined ? { kind, refused: 'no known bound' } : { kind, bound: BOUNDS[kind] };
  }
  if (keys.length === 1 && Array.isArray(v['Fn::GetAtt']) && v['Fn::GetAtt'].length === 2 && v['Fn::GetAtt'].every((x: unknown) => typeof x === 'string')) {
    const kind = `${resources[v['Fn::GetAtt'][0]]?.Type ?? v['Fn::GetAtt'][0]}.${v['Fn::GetAtt'][1]}`;
    if (KNOWN_LONG.includes(kind)) return { kind, refused: 'a known-long attribute' };
    return BOUNDS[kind] === undefined ? { kind, refused: 'no known bound' } : { kind, bound: BOUNDS[kind] };
  }
  return { kind: keys.join(','), refused: 'a composed value (Fn::Join, Fn::Sub, a policy or other JSON)' };
}

const variants: [string, string][] = [['example', CONFIG_DIR], ...fs.readdirSync(VALID).filter((f) => f.endsWith('.json') && f !== 'generations.lock.json')
  .map((f): [string, string] => [f.replace(/\.json$/, ''), VALID])];
const lockFor = (name: string, dir: string) => { try { loadConfig(name, dir); return undefined; } catch { return path.join(VALID, 'generations.lock.json'); } };

function exportsOf(name: string, dir: string): Out[] {
  const stacks = buildApp(newApp(), loadConfig(name, dir, lockFor(name, dir)));
  return Object.entries(stacks).flatMap(([stack, s]) => {
    const t = Template.fromStack(s).toJSON() as { Resources: Record<string, { Type: string }>; Outputs?: Record<string, { Value: unknown; Export?: unknown }> };
    return Object.entries(t.Outputs ?? {}).filter(([, o]) => o.Export !== undefined).map(([id, o]) => ({ variant: name, stack, id, ...exportBound(o.Value, t.Resources) }));
  });
}

describe('every stack export has a value of at most 1024 characters (T15)', () => {
  const all = variants.map(([name, dir]) => [name, exportsOf(name, dir)] as const);

  test('the variants: config/example.json and every config/valid file, eks and ecs, each with exports', () => {
    expect(all.length).toBe(variants.length);
    expect(all.filter(([n]) => n.startsWith('eks')).length).toBe(4);
    expect(all.filter(([, outs]) => outs.length === 0).map(([n]) => n)).toEqual([]);
  });

  test.each(variants.map(([n]) => n))('%s: no export is long, composed or without a bound, and every bound is within the limit', (name) => {
    const outs = all.find(([n]) => n === name)![1];
    expect(outs.filter((o) => o.refused !== undefined).map((o) => `${o.stack}:${o.id} ${o.kind}: ${o.refused}`)).toEqual([]);
    expect(outs.filter((o) => (o.bound ?? 0) > LIMIT).map((o) => `${o.stack}:${o.id} ${o.kind}: ${o.bound}`)).toEqual([]);
  });

  test('the longest bound of all exports', () => {
    const outs = all.flatMap(([, o]) => o).filter((o) => o.bound !== undefined).sort((a, b) => b.bound! - a.bound!);
    const top = outs[0];
    // One line for the log: what the gate measured.
    process.stdout.write(`export-length: ${outs.length} exports in ${all.length} variants; longest bound ${top.bound} of ${LIMIT} (${top.kind}, ${top.variant} ${top.stack}:${top.id})\n`);
    expect(top.bound).toBeLessThanOrEqual(LIMIT);
  });

  test('the gate refuses the CA data, a Join, a Sub, a dynamic reference and a value it has no bound for', () => {
    const r = { C: { Type: 'AWS::EKS::Cluster' }, Q: { Type: 'AWS::SQS::Queue' } };
    expect(exportBound({ 'Fn::GetAtt': ['C', 'CertificateAuthorityData'] }, r).refused).toBe('a known-long attribute');
    expect(exportBound({ 'Fn::Join': ['', ['a', 'b']] }, r).refused).toMatch(/^a composed value/);
    expect(exportBound({ 'Fn::Sub': 'x' }, r).refused).toMatch(/^a composed value/);
    expect(exportBound('{{resolve:ssm:/x}}', r).refused).toMatch(/^a dynamic reference/);
    expect(exportBound({ Ref: 'Q' }, r)).toEqual({ kind: 'Ref AWS::SQS::Queue', refused: 'no known bound' });
    expect(exportBound({ 'Fn::GetAtt': ['C', 'Endpoint'] }, r)).toEqual({ kind: 'AWS::EKS::Cluster.Endpoint', bound: BOUNDS['AWS::EKS::Cluster.Endpoint'] });
  });
});
