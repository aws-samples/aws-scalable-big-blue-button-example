import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { ClusterStack } from '../lib/cluster-stack';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { automationBuild } from '../lib/deploy-helpers';
import { BLOCKED_SCALELITE_PATHS, DEMO_LOGO, DEMO_LOGO_FILE, ECS_OVERRIDE_LIMIT, FrontendStack, GREENLIGHT_SETUP, INTERNAL_ALB_NO_ACCESS_LOGS, INTERNAL_BLOCKED_SCALELITE_PATHS, INTERNAL_GREENLIGHT_PATHS, NGINX_INCLUDES, NGINX_INCLUDES_COMMAND, RECORDING_WORK_DIR, RECORDING_WORK_DIR_COMMAND } from '../lib/frontend-stack';
import { RegistryStack } from '../lib/registry-stack';
import { ImageKey, REPO_ROOT } from '../lib/upstream-image';

/** The Cluster and Frontend stacks, asserted on the synthesized templates. */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });

/** The example config with one change. */
function build(change: (raw: Record<string, any>) => void = () => undefined) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const config = parseConfig(stage, raw);
  const app = newApp();
  const stacks = buildApp(app, config);
  const frontend = stacks.Frontend as FrontendStack;
  const cluster = stacks.Cluster as ClusterStack;
  return { config, stacks, frontend, cluster, fe: Template.fromStack(frontend), cl: Template.fromStack(cluster) };
}

type Resource = { Type: string; Properties: any; DeletionPolicy?: string; Metadata?: any };
const resources = (t: Template): Record<string, Resource> => t.toJSON().Resources;
const ofType = (t: Template, type: string) => Object.entries(resources(t)).filter(([, r]) => r.Type === type);
const containers = (t: Template) => ofType(t, 'AWS::ECS::TaskDefinition').flatMap(([, r]) => r.Properties.ContainerDefinitions as any[]);
const container = (t: Template, name: string) => containers(t).find((c) => c.Name === name);
const env = (c: any): Record<string, any> => Object.fromEntries((c.Environment ?? []).map((e: any) => [e.Name, e.Value]));
/** A CloudFormation string value as text: Fn::Join joined, a Ref as ${Name}, an import as ${import:Name}. */
const text = (v: any): string => typeof v === 'string' ? v
  : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0])
  : v['Fn::ImportValue'] ? `\${import:${v['Fn::ImportValue']}}` : v.Ref ? `\${${v.Ref}}` : JSON.stringify(v);
const SERVICES = ['scalelite-api', 'scalelite-nginx', 'scalelite-poller', 'scalelite-recording-importer', 'greenlight'];
/** The one-off containers: the Greenlight setup, the nginx includes, the importer's work directory. */
const QUIET = automationBuild().setup.quietApiLog;
const ONE_OFF = [GREENLIGHT_SETUP, NGINX_INCLUDES.container, RECORDING_WORK_DIR.container, QUIET.container];
/** The containers of the five services, without the one-off containers. */
const serviceContainers = (t: Template) => containers(t).filter((c) => !ONE_OFF.includes(c.Name));
/** The lock key of a container's image: each one-off container runs the image of the task it serves. */
const imageKey = (name: string) => ({ [GREENLIGHT_SETUP]: 'greenlight', [NGINX_INCLUDES.container]: 'scalelite-nginx', [RECORDING_WORK_DIR.container]: 'scalelite-recording-importer', [QUIET.container]: 'greenlight' }[name] ?? name) as ImageKey;

describe('frontend: load balancer', () => {
  const { fe, config } = build();
  const listenerIds = ofType(fe, 'AWS::ElasticLoadBalancingV2::Listener');
  const listeners = listenerIds.map(([, r]) => r.Properties);
  const publicListeners = listenerIds.filter(([id]) => id.startsWith('Alb')).map(([, r]) => r.Properties);
  const https = publicListeners.find((l) => l.Port === 443);
  const http = publicListeners.find((l) => l.Port === 80);
  const rulesOn = (listener: RegExp) => ofType(fe, 'AWS::ElasticLoadBalancingV2::ListenerRule').map(([, r]) => r.Properties)
    .filter((r) => listener.test(r.ListenerArn.Ref)).sort((a, b) => a.Priority - b.Priority);
  const summary = (rules: any[]) => rules.map((r) => [r.Priority, r.Actions[0].Type, ...r.Conditions.map((c: any) => `${c.Field}=${(c.HostHeaderConfig ?? c.PathPatternConfig).Values.join(',')}`)]);

  test('three listeners: public HTTPS 443 with TLS 1.3/1.2 and the certificate, public HTTP 80 that only redirects, internal HTTPS 443', () => {
    expect(listeners).toHaveLength(3);
    expect(publicListeners).toHaveLength(2);
    expect(https).toMatchObject({ Protocol: 'HTTPS', SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06', Certificates: [{ CertificateArn: { Ref: expect.stringMatching(/^Certificate/) } }] });
    expect(http.Protocol).toBe('HTTP');
    expect(http.DefaultActions).toEqual([{ Type: 'redirect', RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' } }]);
    const rules = ofType(fe, 'AWS::ElasticLoadBalancingV2::ListenerRule').map(([, r]) => r.Properties);
    for (const rule of rules) expect(rule.ListenerArn).toEqual({ Ref: expect.stringMatching(/^(Internal)?AlbHttps/) });
  });

  test('HTTPS: 404 by default, the blocked Scalelite paths first, then one forward per public name', () => {
    expect(https.DefaultActions).toEqual([{ Type: 'fixed-response', FixedResponseConfig: expect.objectContaining({ StatusCode: '404' }) }]);
    expect(summary(rulesOn(/^AlbHttps/))).toEqual([
      [10, 'fixed-response', `host-header=scalelite.${config.domain}`, `path-pattern=${BLOCKED_SCALELITE_PATHS.join(',')}`],
      [20, 'forward', `host-header=scalelite.${config.domain}`],
      [30, 'forward', `host-header=conference.${config.domain}`],
    ]);
    expect(BLOCKED_SCALELITE_PATHS).toEqual(['*/scalelite/*', '*/fsapi*']);
    // ALB quotas: at most five match values and five wildcards per rule.
    for (const rule of rulesOn(/^AlbHttps/)) {
      const values = rule.Conditions.flatMap((c: any) => (c.HostHeaderConfig ?? c.PathPatternConfig).Values as string[]);
      expect(values.length).toBeLessThanOrEqual(5);
      expect(values.join('').replace(/[^*?]/g, '').length).toBeLessThanOrEqual(5);
      for (const v of values) expect(v.length).toBeLessThanOrEqual(128);
    }
  });

  // The public listener's rules of the Frontend and Media stacks, evaluated as the ALB
  // does (lowest priority first; host case-insensitive, path case-sensitive; * any run, ? one character).
  // Landing FIX8: the HTML5 client reads GET /bigbluebutton/api of its host for its GraphQL addresses (bbb-html5
  // imports/api/bbb-web-api/index.ts); a fixed answer there broke every browser join in proof run PT2.
  test('public ALB routing: the management API and dial-in answer 404 also behind a double slash; join, the client and the API index of a slot host reach the slot', () => {
    const { stacks } = build();
    const glob = (pattern: string, flags = '') => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, flags);
    const isPublic = (arn: any) => /^AlbHttps/.test(arn.Ref ?? '') || /Frontend:ExportsOutputRefAlbHttps/.test(arn['Fn::ImportValue'] ?? '');
    const rules = [stacks.Frontend, stacks.Media].flatMap((s) => ofType(Template.fromStack(s), 'AWS::ElasticLoadBalancingV2::ListenerRule').map(([, r]) => r.Properties))
      .filter((r) => isPublic(r.ListenerArn)).sort((a, b) => a.Priority - b.Priority);
    const route = (host: string, path: string): string => {
      const rule = rules.find((r) => r.Conditions.every((c: any) => c.Field === 'host-header'
        ? c.HostHeaderConfig.Values.some((v: string) => glob(v, 'i').test(host))
        : c.PathPatternConfig.Values.some((v: string) => glob(v).test(path))));
      if (!rule) return '404 default';
      const action = rule.Actions[0];
      return action.Type === 'fixed-response' ? `404 rule ${rule.Priority}` : `forward ${text(action.TargetGroupArn)}`;
    };
    const scalelite = `scalelite.${config.domain}`;
    const slot = `g1-1.bbb.${config.domain}`;
    for (const path of ['/scalelite/api/getServers', '//scalelite/api/getServers', '///scalelite/api/addServer', '/fsapi', '/fsapi/x', '//fsapi']) {
      expect([path, route(scalelite, path)]).toEqual([path, '404 rule 10']);
    }
    expect(route(scalelite, '/bigbluebutton/api/join')).toMatch(/^forward \$\{Targetscalelitenginx/);
    expect(route(scalelite, '/bigbluebutton/api')).toMatch(/^forward \$\{Targetscalelitenginx/);
    expect(route(scalelite, '/playback/presentation/2.3/abc')).toMatch(/^forward \$\{Targetscalelitenginx/);
    expect(route(`conference.${config.domain}`, '/')).toMatch(/^forward \$\{Targetgreenlight/);
    for (const path of ['/bigbluebutton/api/join', '/bigbluebutton/api/enter', '/bigbluebutton/api/stuns', '/html5client/join', '/bigbluebutton/api/join/', '/bigbluebutton/api', '/bigbluebutton/api/']) {
      expect([path, route(slot, path)]).toEqual([path, expect.stringMatching(/^forward \$\{Generationg1g11TargetGroup[0-9A-F]{8}\}$/)]);
    }
    // No fixed answer of any stack can catch a slot host's name before its slot rule.
    const hostFixed = rules.filter((r) => r.Actions[0].Type === 'fixed-response'
      && r.Conditions.some((c: any) => c.Field === 'host-header' && c.HostHeaderConfig.Values.some((v: string) => glob(v, 'i').test(slot))));
    expect(hostFixed).toEqual([]);
  });

  test('internal ALB: internal scheme in the isolated subnets, the Network internal ALB group only, invalid header fields dropped', () => {
    const [[, alb]] = ofType(fe, 'AWS::ElasticLoadBalancingV2::LoadBalancer').filter(([id]) => id.startsWith('InternalAlb'));
    expect(alb.Properties.Scheme).toBe('internal');
    expect(alb.Properties.Subnets.map(text)).toEqual([expect.stringMatching(/import:Bbb-example-Network:ExportsOutputRefVpcdataSubnet1/), expect.stringMatching(/import:Bbb-example-Network:ExportsOutputRefVpcdataSubnet2/)]);
    expect(alb.Properties.SecurityGroups.map(text)).toEqual([expect.stringMatching(/^\$\{import:Bbb-example-Network:ExportsOutputFnGetAttInternalAlbSecurityGroup/)]);
    const attributes = Object.fromEntries(alb.Properties.LoadBalancerAttributes.map((a: any) => [a.Key, a.Value]));
    expect(attributes).toMatchObject({ 'routing.http.drop_invalid_header_fields.enabled': 'true', 'deletion_protection.enabled': 'false' });
    expect(attributes['access_logs.s3.enabled']).not.toBe('true');
    const kept = build((r) => { r.retainData = true; });
    const [[, keptAlb]] = ofType(kept.fe, 'AWS::ElasticLoadBalancingV2::LoadBalancer').filter(([id]) => id.startsWith('InternalAlb'));
    expect(keptAlb.Properties.LoadBalancerAttributes).toEqual(expect.arrayContaining([{ Key: 'deletion_protection.enabled', Value: 'true' }]));
  });

  test('internal ALB: one listener, HTTPS 443 with TLS 1.3/1.2, the Scalelite certificate and the wildcard; 404 by default', () => {
    const internal = listenerIds.filter(([id]) => id.startsWith('InternalAlb')).map(([, r]) => r.Properties);
    expect(internal).toEqual([expect.objectContaining({
      Port: 443, Protocol: 'HTTPS', SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
      Certificates: [{ CertificateArn: { Ref: expect.stringMatching(/^Certificate/) } }],
      DefaultActions: [{ Type: 'fixed-response', FixedResponseConfig: expect.objectContaining({ StatusCode: '404' }) }],
    })]);
    const wildcard = ofType(fe, 'AWS::ElasticLoadBalancingV2::ListenerCertificate').map(([, r]) => r.Properties).filter((c) => /^InternalAlbHttps/.test(c.ListenerArn.Ref));
    expect(wildcard).toEqual([{ ListenerArn: { Ref: expect.stringMatching(/^InternalAlbHttps/) }, Certificates: [{ CertificateArn: { Ref: expect.stringMatching(/^BbbHostsCertificate/) } }] }]);
  });

  test('internal ALB: Scalelite, dial-in blocked, the management API forwarded (scaler probe); Greenlight only for its callbacks; own target groups', () => {
    const internal = rulesOn(/^InternalAlbHttps/);
    expect(summary(internal)).toEqual([
      [10, 'fixed-response', `host-header=scalelite.${config.domain}`, `path-pattern=${INTERNAL_BLOCKED_SCALELITE_PATHS.join(',')}`],
      [20, 'forward', `host-header=scalelite.${config.domain}`],
      [30, 'forward', `host-header=conference.${config.domain}`, `path-pattern=${INTERNAL_GREENLIGHT_PATHS.join(',')}`],
    ]);
    expect(INTERNAL_GREENLIGHT_PATHS).toEqual(['/meeting_ended', '/recording_ready', '/rails/active_storage/*']);
    const greenlight = ofType(fe, 'AWS::ECS::Service').find(([id]) => id.startsWith('greenlight'))![1].Properties;
    expect(greenlight.LoadBalancers.map((l: any) => [l.ContainerName, l.ContainerPort, l.TargetGroupArn.Ref]).sort()).toEqual([
      ['greenlight', 3000, internal[2].Actions[0].TargetGroupArn.Ref], ['greenlight', 3000, rulesOn(/^AlbHttps/)[2].Actions[0].TargetGroupArn.Ref],
    ].sort());
    expect(INTERNAL_BLOCKED_SCALELITE_PATHS).not.toContain('*/scalelite/*');
    expect(INTERNAL_BLOCKED_SCALELITE_PATHS).toEqual(['*/fsapi*']);
    // A target group belongs to at most one load balancer: nginx is registered in two groups, one per ALB.
    const publicGroup = rulesOn(/^AlbHttps/)[1].Actions[0].TargetGroupArn.Ref;
    const internalGroup = internal[1].Actions[0].TargetGroupArn.Ref;
    expect(internalGroup).not.toBe(publicGroup);
    const nginx = ofType(fe, 'AWS::ECS::Service').find(([id]) => id.startsWith('scalelitenginx'))![1].Properties;
    expect(nginx.LoadBalancers.map((l: any) => [l.ContainerName, l.ContainerPort, l.TargetGroupArn.Ref]).sort()).toEqual([
      ['scalelite-nginx', 80, internalGroup], ['scalelite-nginx', 80, publicGroup],
    ].sort());
  });

  // Landing RC2A, findings D2 and D3: inside the VPC conference.<domain> resolves to the internal ALB, which forwards
  // the callbacks and the room presentation to Greenlight and nothing else of it.
  test('internal ALB routing: Greenlight\'s callbacks and signed presentation links reach Greenlight; every other Greenlight path is 404', () => {
    const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
    const rules = rulesOn(/^InternalAlbHttps/);
    const route = (host: string, p: string): string => {
      const rule = rules.find((r) => r.Conditions.every((c: any) => c.Field === 'host-header'
        ? c.HostHeaderConfig.Values.includes(host) : c.PathPatternConfig.Values.some((v: string) => glob(v).test(p))));
      return !rule ? '404 default' : rule.Actions[0].Type === 'fixed-response' ? `404 rule ${rule.Priority}` : `forward ${text(rule.Actions[0].TargetGroupArn)}`;
    };
    const conference = `conference.${config.domain}`;
    for (const p of ['/meeting_ended', '/recording_ready', '/rails/active_storage/blobs/redirect/abc/x.pdf', '/rails/active_storage/disk/abc/x.pdf']) {
      expect([p, route(conference, p)]).toEqual([p, expect.stringMatching(/^forward \$\{Targetgreenlightinternal/)]);
    }
    for (const p of ['/', '/signin', '/api/v1/users.json', '/admin', '/meeting_ended/x', '/health_check']) {
      expect([p, route(conference, p)]).toEqual([p, '404 default']);
    }
  });

  test('private zones: exactly scalelite.<domain>, bbb.<domain> and conference.<domain>, attached to the VPC, never the parent domain; aliases to the internal ALB', () => {
    const zones = ofType(fe, 'AWS::Route53::HostedZone');
    expect(zones.map(([, z]) => z.Properties.Name).sort()).toEqual([`bbb.${config.domain}.`, `conference.${config.domain}.`, `scalelite.${config.domain}.`]);
    for (const [, z] of zones) {
      expect(z.Properties.Name).not.toBe(`${config.domain}.`);
      expect(z.Properties.VPCs).toEqual([{ VPCId: { 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Network:ExportsOutputRefVpc/) }, VPCRegion: 'eu-central-1' }]);
    }
    const zoneName = Object.fromEntries(zones.map(([id, z]) => [id, z.Properties.Name]));
    const records = ofType(fe, 'AWS::Route53::RecordSet').map(([, r]) => r.Properties).filter((r) => r.HostedZoneId.Ref in zoneName);
    expect(records.map((r) => [zoneName[r.HostedZoneId.Ref], r.Name, r.Type, r.AliasTarget.DNSName['Fn::Join'][1][1]['Fn::GetAtt'][0]]).sort()).toEqual([
      [`bbb.${config.domain}.`, `*.bbb.${config.domain}.`, 'A', expect.stringMatching(/^InternalAlb/)],
      [`conference.${config.domain}.`, `conference.${config.domain}.`, 'A', expect.stringMatching(/^InternalAlb/)],
      [`scalelite.${config.domain}.`, `scalelite.${config.domain}.`, 'A', expect.stringMatching(/^InternalAlb/)],
    ]);
  });

  test('internet-facing in the public subnets, invalid header fields dropped, the Network ALB group only, HSTS', () => {
    const [, alb] = ofType(fe, 'AWS::ElasticLoadBalancingV2::LoadBalancer').find(([id]) => id.startsWith('Alb'))!;
    expect(alb.Properties.Scheme).toBe('internet-facing');
    expect(alb.Properties.Subnets.map(text)).toEqual([expect.stringMatching(/import:Bbb-example-Network:ExportsOutputRefVpcpublicSubnet1/), expect.stringMatching(/publicSubnet2/)]);
    expect(alb.Properties.SecurityGroups.map(text)).toEqual([expect.stringMatching(/^\$\{import:Bbb-example-Network:ExportsOutputFnGetAttAlbSecurityGroup/)]);
    const attributes = Object.fromEntries(alb.Properties.LoadBalancerAttributes.map((a: any) => [a.Key, a.Value]));
    expect(attributes).toMatchObject({ 'routing.http.drop_invalid_header_fields.enabled': 'true', 'deletion_protection.enabled': 'false' });
    expect(attributes['access_logs.s3.enabled']).not.toBe('true');
    expect(https.ListenerAttributes).toEqual([{ Key: 'routing.http.response.strict_transport_security.header_value', Value: 'max-age=31536000; includeSubDomains' }]);
  });

  test('neither Cluster nor Frontend creates a security group or a rule: every rule is in Network', () => {
    const { cl } = build();
    for (const t of [fe, cl]) {
      for (const type of ['AWS::EC2::SecurityGroup', 'AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress']) expect([type, ofType(t, type)]).toEqual([type, []]);
    }
  });

  test('the certificate names both hosts and validates in the configured zone; in the public zone both names alias the public ALB', () => {
    fe.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: `conference.${config.domain}`,
      SubjectAlternativeNames: [`scalelite.${config.domain}`],
      ValidationMethod: 'DNS',
      DomainValidationOptions: [
        { DomainName: `conference.${config.domain}`, HostedZoneId: config.hostedZoneId },
        { DomainName: `scalelite.${config.domain}`, HostedZoneId: config.hostedZoneId },
      ],
    });
    const aliases = ofType(fe, 'AWS::Route53::RecordSet').map(([, r]) => r.Properties).filter((r) => r.Type === 'A' && r.HostedZoneId === config.hostedZoneId);
    expect(aliases.map((r) => [r.Name, r.HostedZoneId, r.AliasTarget.DNSName['Fn::Join'][1][1]['Fn::GetAtt'][0]])).toEqual([
      [`conference.${config.domain}.`, config.hostedZoneId, expect.stringMatching(/^Alb/)],
      [`scalelite.${config.domain}.`, config.hostedZoneId, expect.stringMatching(/^Alb/)],
      [`*.bbb.${config.domain}.`, config.hostedZoneId, expect.stringMatching(/^Alb/)],
    ]);
  });

  test('SES: an identity for the domain with its DKIM records in the zone', () => {
    fe.hasResourceProperties('AWS::SES::EmailIdentity', { EmailIdentity: config.domain, DkimSigningAttributes: { NextSigningKeyLength: 'RSA_2048_BIT' } });
    const cnames = ofType(fe, 'AWS::Route53::RecordSet').map(([, r]) => r.Properties).filter((r) => r.Type === 'CNAME');
    expect(cnames).toHaveLength(3);
    for (const c of cnames) expect(c.HostedZoneId).toBe(config.hostedZoneId);
  });

  test('no WAF and no access log bucket by default', () => {
    fe.resourceCountIs('AWS::WAFv2::WebACL', 0);
    fe.resourceCountIs('AWS::S3::Bucket', 0);
  });
});

describe('frontend: switches', () => {
  test('without dockerHubCredentialArn (images straight from Docker Hub) the internal ALB and the three private zones are still there', () => {
    const { fe } = build((r) => { delete r.dockerHubCredentialArn; });
    expect(ofType(fe, 'AWS::ElasticLoadBalancingV2::LoadBalancer').map(([, r]) => r.Properties.Scheme).sort()).toEqual(['internal', 'internet-facing']);
    expect(ofType(fe, 'AWS::Route53::HostedZone')).toHaveLength(3);
  });
  test('waf: a web ACL with the rate rule and two AWS managed rule groups on the ALB, no sampled requests', () => {
    const { fe } = build((r) => { r.waf = true; });
    const [, acl] = ofType(fe, 'AWS::WAFv2::WebACL')[0];
    expect(acl.Properties.Scope).toBe('REGIONAL');
    expect(acl.Properties.Rules.map((r: any) => r.Name)).toEqual(['rate-per-ip', 'AWSManagedRulesKnownBadInputsRuleSet', 'AWSManagedRulesAmazonIpReputationList']);
    expect(acl.Properties.Rules[0]).toMatchObject({ Action: { Block: {} }, Statement: { RateBasedStatement: { AggregateKeyType: 'IP', Limit: 2000 } } });
    for (const v of [acl.Properties.VisibilityConfig, ...acl.Properties.Rules.map((r: any) => r.VisibilityConfig)]) expect(v.SampledRequestsEnabled).toBe(false);
    fe.hasResourceProperties('AWS::WAFv2::WebACLAssociation', { ResourceArn: { Ref: Match.stringLikeRegexp('^Alb') } });
  });

  test('albAccessLogs: one private, TLS-only bucket for the public ALB that expires the logs after logRetentionDays, per retainData', () => {
    for (const retainData of [false, true]) {
      const { fe, config } = build((r) => { r.albAccessLogs = true; r.retainData = retainData; });
      const [[bucketId, bucket]] = ofType(fe, 'AWS::S3::Bucket');
      expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
      expect(bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm).toBe('AES256');
      expect(bucket.Properties.LifecycleConfiguration.Rules).toEqual([expect.objectContaining({ ExpirationInDays: config.logRetentionDays, Status: 'Enabled' })]);
      expect(bucket.DeletionPolicy).toBe(retainData ? 'Retain' : 'Delete');
      const policy = ofType(fe, 'AWS::S3::BucketPolicy').map(([, r]) => r.Properties).find((p) => p.Bucket.Ref === bucketId);
      expect(policy.PolicyDocument.Statement).toEqual(expect.arrayContaining([
        expect.objectContaining({ Effect: 'Deny', Principal: { AWS: '*' }, Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
      ]));
      for (const s of policy.PolicyDocument.Statement.filter((x: any) => x.Effect === 'Allow')) expect(s.Principal).not.toEqual({ AWS: '*' });
      const albs = ofType(fe, 'AWS::ElasticLoadBalancingV2::LoadBalancer');
      expect(albs).toHaveLength(2);
      for (const [id, alb] of albs) {
        const attributes = Object.fromEntries(alb.Properties.LoadBalancerAttributes.map((a: any) => [a.Key, a.Value]));
        expect(attributes).toMatchObject({ 'deletion_protection.enabled': String(retainData) });
        if (!id.startsWith('Internal')) expect(attributes).toMatchObject({ 'access_logs.s3.enabled': 'true', 'access_logs.s3.prefix': 'alb' });
      }
    }
  });

  // CDK's bucket emptying function logs to a group of the stage, not to an unmanaged
  // /aws/lambda/<name> that would outlive cdk destroy; with retainData nothing is emptied, so there is no function.
  test('albAccessLogs without retainData: the bucket-emptying function logs to /bbb/<stage>/access-log-bucket-cleanup, which goes with the stack after the emptying', () => {
    const { fe, config } = build((r) => { r.albAccessLogs = true; r.retainData = false; });
    const res = resources(fe);
    const [[handlerId, handler]] = ofType(fe, 'AWS::Lambda::Function').filter(([id]) => id.startsWith('CustomS3AutoDeleteObjectsCustomResourceProviderHandler'));
    const [groupId, group] = ofType(fe, 'AWS::Logs::LogGroup').find(([, g]) => g.Properties.LogGroupName === '/bbb/example/access-log-bucket-cleanup')!;
    expect(handler.Properties.LoggingConfig).toEqual({ LogFormat: 'Text', LogGroup: { Ref: groupId } });
    expect(group).toMatchObject({ DeletionPolicy: 'Delete', Properties: { RetentionInDays: config.logRetentionDays } });
    expect(text(group.Properties.KmsKeyId)).toMatch(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttKey/);
    const [[, emptying]] = Object.entries(res).filter(([, r]) => r.Type === 'Custom::S3AutoDeleteObjects') as [string, any][];
    expect(emptying.DependsOn).toEqual(expect.arrayContaining([groupId]));
    expect(emptying.Properties.ServiceToken).toEqual({ 'Fn::GetAtt': [handlerId, 'Arn'] });
    // The function's role writes to the group with the stage key, only through CloudWatch Logs (log-key-grants.test.ts).
    const [, role] = Object.entries(res).find(([id]) => id.startsWith('CustomS3AutoDeleteObjectsCustomResourceProviderRole'))!;
    const statements = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
    expect(statements).toEqual(expect.arrayContaining([expect.objectContaining({ Action: ['kms:GenerateDataKey', 'kms:Decrypt'], Condition: expect.objectContaining({ StringEquals: { 'kms:ViaService': 'logs.eu-central-1.amazonaws.com' } }) })]));
    const kept = build((r) => { r.albAccessLogs = true; r.retainData = true; });
    expect(ofType(kept.fe, 'AWS::Lambda::Function').filter(([id]) => id.startsWith('CustomS3AutoDeleteObjects'))).toEqual([]);
    expect(ofType(kept.fe, 'AWS::Logs::LogGroup').map(([, g]) => g.Properties.LogGroupName)).not.toContain('/bbb/example/access-log-bucket-cleanup');
  });

  test('the internal ALB never writes access or connection logs, whatever albAccessLogs says (unsigned Scalelite POST bodies)', () => {
    for (const albAccessLogs of [false, true]) {
      const { fe } = build((r) => { r.albAccessLogs = albAccessLogs; });
      const [[, alb]] = ofType(fe, 'AWS::ElasticLoadBalancingV2::LoadBalancer').filter(([id]) => id.startsWith('InternalAlb'));
      const attributes = Object.fromEntries(alb.Properties.LoadBalancerAttributes.map((a: any) => [a.Key, a.Value]));
      expect([albAccessLogs, attributes['access_logs.s3.enabled']]).toEqual([albAccessLogs, undefined]);
      expect(Object.keys(attributes).filter((k) => /^(access|connection)_logs\./.test(k))).toEqual([]);
      expect(alb.Metadata.checkov.skip).toEqual([{ id: 'CKV_AWS_91', comment: INTERNAL_ALB_NO_ACCESS_LOGS }]);
      // No Service Connect proxy writes access logs either: they would hold the same URLs (nginx to the API).
      for (const [, s] of ofType(fe, 'AWS::ECS::Service')) expect(s.Properties.ServiceConnectConfiguration?.AccessLogConfiguration).toBeUndefined();
    }
  });
});

describe('frontend: services', () => {
  const { fe, frontend, stacks, config } = build();
  const registry = stacks.Registry as RegistryStack;
  const services = ofType(fe, 'AWS::ECS::Service').map(([, r]) => r.Properties);

  test('the five Fargate services, one task each, on FARGATE explicitly, platform 1.4.0, with rollback', () => {
    expect(containers(fe).map((c) => c.Name).sort()).toEqual([...SERVICES, ...ONE_OFF].sort());
    expect(services).toHaveLength(5);
    for (const s of services) {
      expect(s).toMatchObject({
        DesiredCount: 1, PlatformVersion: '1.4.0', CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }],
        DeploymentConfiguration: expect.objectContaining({ DeploymentCircuitBreaker: { Enable: true, Rollback: true } }),
      });
      expect(s.LaunchType).toBeUndefined();
    }
  });

  test('the poller and the importer never run twice, also not during a deployment', () => {
    const byFamily = (family: string) => {
      const [id] = ofType(fe, 'AWS::ECS::TaskDefinition').find(([, r]) => r.Properties.Family === `bbb-example-${family}`)!;
      return services.find((s) => s.TaskDefinition.Ref === id);
    };
    for (const name of ['scalelite-poller', 'scalelite-recording-importer']) {
      expect(byFamily(name).DeploymentConfiguration).toMatchObject({ MinimumHealthyPercent: 0, MaximumPercent: 100 });
    }
    expect(byFamily('greenlight').DeploymentConfiguration).toMatchObject({ MinimumHealthyPercent: 100, MaximumPercent: 200 });
  });

  test('tasks: public subnets with a public IPv4 (no NAT) and only the task security group of Network', () => {
    for (const s of services) {
      const net = s.NetworkConfiguration.AwsvpcConfiguration;
      expect(net.AssignPublicIp).toBe('ENABLED');
      expect(net.SecurityGroups.map(text)).toEqual([expect.stringMatching(/^\$\{import:Bbb-example-Network:ExportsOutputFnGetAttTaskSecurityGroup/)]);
      for (const subnet of net.Subnets) expect(text(subnet)).toMatch(/ExportsOutputRefVpcpublicSubnet/);
    }
  });

  test('no ECS Exec by default; debugAccess turns it on', () => {
    for (const s of services) expect(s.EnableExecuteCommand).toBe(false);
    const debug = build((r) => { r.debugAccess = true; });
    for (const [, s] of ofType(debug.fe, 'AWS::ECS::Service')) expect(s.Properties.EnableExecuteCommand).toBe(true);
    debug.cl.hasResourceProperties('AWS::ECS::Cluster', { Configuration: { ExecuteCommandConfiguration: { Logging: 'DEFAULT' } } });
  });

  test('every health check is exec form (CMD, no shell) and checks something; the one-off setup task has none', () => {
    expect(container(fe, GREENLIGHT_SETUP).HealthCheck).toBeUndefined();
    expect(container(fe, NGINX_INCLUDES.container).HealthCheck).toBeUndefined();
    expect(container(fe, RECORDING_WORK_DIR.container).HealthCheck).toBeUndefined();
    for (const c of serviceContainers(fe)) {
      expect([c.Name, c.HealthCheck.Command[0]]).toEqual([c.Name, 'CMD']);
      expect(c.HealthCheck.Command.join(' ')).not.toMatch(/^CMD (true|exit)/);
      expect(c.HealthCheck).toMatchObject({ Interval: 30, Timeout: 10, Retries: 3 });
    }
    expect(container(fe, 'greenlight').HealthCheck.Command).toEqual(['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:3000/health_check']);
    expect(container(fe, 'scalelite-api').HealthCheck.Command.slice(-1)[0]).toMatch(/health_check'\)\) == 'success'$/);
    expect(container(fe, 'scalelite-recording-importer').HealthCheck.Command).toEqual(['CMD', 'test', '-w', '/mnt/spool']);
  });

  test('no service overrides its command; the setup task runs the built command; no sh -c anywhere', () => {
    for (const c of serviceContainers(fe)) expect([c.Name, c.EntryPoint, c.Command]).toEqual([c.Name, undefined, undefined]);
    const { setup } = automationBuild();
    expect(container(fe, GREENLIGHT_SETUP)).toMatchObject({ EntryPoint: ['bin/rails', 'runner'], Command: setup.command });
    expect(setup.entryPoint).toEqual(['bin/rails', 'runner']);
    expect(container(fe, NGINX_INCLUDES.container)).toMatchObject({ Command: NGINX_INCLUDES_COMMAND });
    expect(container(fe, NGINX_INCLUDES.container).EntryPoint).toBeUndefined();
    expect(container(fe, RECORDING_WORK_DIR.container)).toMatchObject({ Command: RECORDING_WORK_DIR_COMMAND });
    expect(container(fe, RECORDING_WORK_DIR.container).EntryPoint).toBeUndefined();
    expect(container(fe, QUIET.container)).toMatchObject({ EntryPoint: QUIET.entryPoint });
    expect(container(fe, QUIET.container).Command).toBeUndefined();
    for (const c of containers(fe)) expect(JSON.stringify(c)).not.toMatch(/"(\/bin\/)?(ba)?sh","-c"|CMD-SHELL/);
  });

  // Finding D11 (test1, rc.2): Greenlight logged its BigBlueButton API calls with checksum= and the meeting-end token.
  test('Greenlight requires the API client\'s quiet-log preload: a one-off container of its image writes it into a task-local volume that Greenlight mounts read-only', () => {
    const [, td] = ofType(fe, 'AWS::ECS::TaskDefinition').find(([, r]) => r.Properties.Family === 'bbb-example-greenlight')!;
    const defs = td.Properties.ContainerDefinitions;
    expect(defs.map((c: any) => c.Name)).toEqual(['greenlight', QUIET.container]);
    const [greenlight, writer] = defs;
    expect(td.Properties.Volumes).toEqual(expect.arrayContaining([{ Name: QUIET.volume }]));
    expect(writer).toMatchObject({ Essential: false, ReadonlyRootFilesystem: true, MountPoints: [{ ContainerPath: QUIET.dir, ReadOnly: false, SourceVolume: QUIET.volume }] });
    expect(text(writer.Image)).toBe(text(greenlight.Image));
    expect(writer.LogConfiguration).toEqual(greenlight.LogConfiguration);
    expect(greenlight.DependsOn).toEqual([{ ContainerName: QUIET.container, Condition: 'SUCCESS' }]);
    expect(greenlight.MountPoints).toEqual(expect.arrayContaining([{ ContainerPath: QUIET.dir, ReadOnly: true, SourceVolume: QUIET.volume }]));
    expect(env(greenlight).RUBYOPT).toBe(QUIET.rubyopt);
    expect(QUIET.rubyopt).toBe(`-r${writer.EntryPoint[3]}`);
    expect(writer.EntryPoint[4]).toContain('@logger.level = ::Logger::WARN');
    // Only the service: the setup task makes no API call of its own.
    expect(env(container(fe, GREENLIGHT_SETUP)).RUBYOPT).toBeUndefined();
  });

  test('every image is the Registry reference of its lock key, by digest', () => {
    for (const c of containers(fe)) {
      expect([c.Name, text(c.Image)]).toEqual([c.Name, text(Stack.of(registry).resolve(registry.image(imageKey(c.Name))))]);
      expect(text(c.Image)).toMatch(/^123456789012\.dkr\.ecr\.eu-central-1\.\$\{AWS::URLSuffix\}\/docker-hub\/[a-z/-]+@sha256:[0-9a-f]{64}$/);
    }
  });

  test('licence rule 4 accepts every image of the Frontend stack', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-rule4-'));
    try {
      const file = path.join(dir, 'taskdef.json');
      fs.writeFileSync(file, JSON.stringify({ containerDefinitions: containers(fe).map((c) => ({ name: c.Name, image: text(c.Image) })) }));
      const run = () => execFileSync(process.execPath, ['tools/licence-check.mjs', '--upstream-dir', fs.mkdtempSync(path.join(dir, 'up-')), file], { cwd: REPO_ROOT, stdio: 'pipe', encoding: 'utf8' });
      expect(run).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('execution roles pull only their own repository and never create one', () => {
    const policies = ofType(fe, 'AWS::IAM::Policy').map(([, r]) => r.Properties);
    for (const name of [...SERVICES, GREENLIGHT_SETUP]) {
      const role = ofType(fe, 'AWS::IAM::Role').find(([id]) => id.startsWith(`${name.replace(/-/g, '')}ExecutionRole`))!;
      const statements = policies.filter((p) => (p.Roles ?? []).some((r: any) => r.Ref === role[0])).flatMap((p) => p.PolicyDocument.Statement);
      const pull = statements.find((s) => [s.Action].flat().includes('ecr:BatchGetImage'));
      const repository = imageKey(name) === 'greenlight' ? 'bigbluebutton/greenlight' : 'blindsidenetwks/scalelite';
      expect([name, [pull.Resource].flat().map(text)]).toEqual([name, [`arn:\${AWS::Partition}:ecr:eu-central-1:123456789012:repository/docker-hub/${repository}`]]);
      expect(JSON.stringify(statements)).not.toMatch(/CreateRepository|"Action":"\*"|"ecr:\*"/);
    }
  });

  test('task roles: EFS only through the named access point, read-only where the mount is', () => {
    const statements = ofType(fe, 'AWS::IAM::Policy').flatMap(([, r]) => r.Properties.PolicyDocument.Statement).filter((s: any) => JSON.stringify(s.Action).includes('elasticfilesystem'));
    expect(statements).toHaveLength(5);
    for (const s of statements) expect(text(s.Condition.StringEquals['elasticfilesystem:AccessPointArn'])).toMatch(/import:Bbb-example-Data:/);
    const nginx = container(fe, 'scalelite-nginx');
    expect(nginx.MountPoints).toEqual([
      { ContainerPath: '/var/bigbluebutton/published', ReadOnly: true, SourceVolume: 'efs-0' },
      { ContainerPath: '/etc/bigbluebutton/nginx', ReadOnly: true, SourceVolume: 'nginx-includes' },
    ]);
    for (const [, td] of ofType(fe, 'AWS::ECS::TaskDefinition')) {
      for (const v of td.Properties.Volumes ?? []) {
        if (v.Name === NGINX_INCLUDES.volume || v.Name === QUIET.volume) continue;
        expect(v.EFSVolumeConfiguration).toMatchObject({ TransitEncryption: 'ENABLED', AuthorizationConfig: { IAM: 'ENABLED' } });
      }
    }
  });

  // GetServers answers with every host's secret, and its signed URL never changes; the join
  // URLs carry names, roles and checksums. nginx writes no access log; its error log stays.
  test('Scalelite nginx writes no access log: a one-off container of its image writes the include directory with access_log off, nginx reads it read-only', () => {
    const [, td] = ofType(fe, 'AWS::ECS::TaskDefinition').find(([, r]) => r.Properties.Family === 'bbb-example-scalelite-nginx')!;
    const defs = td.Properties.ContainerDefinitions as any[];
    expect(defs.map((c) => c.Name)).toEqual(['scalelite-nginx', NGINX_INCLUDES.container]);
    const [nginx, includes] = defs;
    expect(td.Properties.Volumes).toEqual(expect.arrayContaining([{ Name: 'nginx-includes' }]));
    expect(includes).toMatchObject({ Essential: false, ReadonlyRootFilesystem: true, MountPoints: [{ ContainerPath: '/includes', ReadOnly: false, SourceVolume: 'nginx-includes' }] });
    expect(text(includes.Image)).toBe(text(nginx.Image));
    expect(includes.LogConfiguration).toEqual(nginx.LogConfiguration);
    expect(nginx.DependsOn).toEqual([{ ContainerName: NGINX_INCLUDES.container, Condition: 'SUCCESS' }]);
    expect(nginx.MountPoints).toEqual(expect.arrayContaining([{ ContainerPath: '/etc/bigbluebutton/nginx', ReadOnly: true, SourceVolume: 'nginx-includes' }]));
    // The command: the image's own *.nginx files of that directory, copied, and the one line in a file of its own.
    const [find, dir, , , , glob, exec, awk, program, files, plus] = includes.Command;
    expect([find, dir, glob, exec, awk, files, plus]).toEqual(['find', '/etc/bigbluebutton/nginx', '*.nginx', '-exec', 'awk', '{}', '+']);
    expect(program).toMatch(/^BEGIN \{ print "access_log off;\\nerror_log stderr crit;" > "\/includes\/zz-no-access-log\.nginx" \} \{ f = FILENAME; sub\("\.\*\/", "", f\); print > \("\/includes\/" f\) \}$/);
  });

  test('no secret value in the templates: secrets only as ECS secrets from Secrets Manager, no password in a URL', () => {
    for (const c of containers(fe)) {
      for (const name of Object.keys(env(c))) expect(name).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY_BASE|REDIS_URL|PGUSER/);
      for (const s of c.Secrets ?? []) expect(text(s.ValueFrom)).toMatch(/^\$\{import:Bbb-example-Data:|:(username|password|email)::$/);
      for (const value of Object.values(env(c))) expect(text(value)).not.toMatch(/:\/\/[^/@]*:[^/@]*@/);
    }
    const names = (n: string) => (container(fe, n).Secrets ?? []).map((s: any) => s.Name).sort();
    expect(names('greenlight')).toEqual(['BIGBLUEBUTTON_SECRET', 'PGPASSWORD', 'PGUSER', 'REDIS_URL', 'SECRET_KEY_BASE', 'SMTP_PASSWORD', 'SMTP_USERNAME']);
    expect(names(GREENLIGHT_SETUP)).toEqual(['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'BIGBLUEBUTTON_SECRET', 'PGPASSWORD', 'PGUSER', 'REDIS_URL', 'SECRET_KEY_BASE']);
    expect(names('scalelite-api')).toEqual(['LOADBALANCER_SECRET', 'PGPASSWORD', 'PGUSER', 'REDIS_URL', 'SECRET_KEY_BASE']);
    // The importer signs the recording_ready callback with the API's secret (landing RC3, D10); the poller signs nothing.
    expect(names('scalelite-recording-importer')).toEqual(['LOADBALANCER_SECRET', 'PGPASSWORD', 'PGUSER', 'REDIS_URL', 'SECRET_KEY_BASE']);
    expect(names('scalelite-poller')).toEqual(['PGPASSWORD', 'PGUSER', 'REDIS_URL', 'SECRET_KEY_BASE']);
    expect(names('scalelite-nginx')).toEqual([]);
    // The only outputs: the two HTTPS listeners' ARNs, which the Media stack's slot rules import; and the
    // full names of the ALBs and target groups and the services' names, for the Scaler stack's alarms and dashboard.
    const outputs: string[] = Object.values(fe.toJSON().Outputs).map((o: any) => o.Value.Ref ?? o.Value['Fn::GetAtt'].join('.'));
    expect(outputs.filter((v) => /^(AlbHttps|InternalAlbHttps)[0-9A-F]{8}$/.test(v))).toHaveLength(2);
    expect(outputs.filter((v) => /^(Alb|InternalAlb)[0-9A-F]{8}\.LoadBalancerFullName$/.test(v))).toHaveLength(2);
    expect(outputs.filter((v) => /^Target(greenlight|scalelitenginx|scalelitenginxinternal)[0-9A-F]{8}\.TargetGroupFullName$/.test(v))).toHaveLength(3);
    expect(outputs.filter((v) => /^\w+Service[0-9A-F]{8}\.Name$/.test(v))).toHaveLength(5);
    expect(outputs).toHaveLength(12);
    expect(JSON.stringify(fe.toJSON())).not.toMatch(/"SecretString"|resolve:secretsmanager/);
  });

  test('Greenlight reaches Scalelite over HTTPS under its public name, through the internal ALB; nginx reaches the API through Service Connect', () => {
    const scaleliteName = `scalelite.${config.domain}`;
    expect(env(container(fe, 'greenlight')).BIGBLUEBUTTON_ENDPOINT).toBe(`https://${scaleliteName}/bigbluebutton/api/`);
    const connect = (family: string) => {
      const [id] = ofType(fe, 'AWS::ECS::TaskDefinition').find(([, r]) => r.Properties.Family === `bbb-example-${family}`)!;
      return services.find((s) => s.TaskDefinition.Ref === id).ServiceConnectConfiguration;
    };
    // No Service Connect alias may shadow the public Scalelite name in a client task: it would bypass the private zone.
    expect(connect('scalelite-nginx')).toMatchObject({ Enabled: true });
    expect(connect('scalelite-nginx').Services).toBeUndefined();
    expect(connect('scalelite-api').Services).toEqual([expect.objectContaining({ PortName: 'api', ClientAliases: [{ DnsName: 'scalelite-api', Port: 3000 }] })]);
    for (const family of ['greenlight', 'scalelite-poller', 'scalelite-recording-importer']) expect(connect(family)).toBeUndefined();
    expect(JSON.stringify(fe.toJSON())).not.toMatch(new RegExp(`"DnsName":"${scaleliteName.replace(/\./g, '\\.')}"`));
    expect(JSON.stringify(fe.toJSON())).not.toMatch(/http:\/\/scalelite\./);
    // Greenlight starts after the private record exists: its health check asks Scalelite.
    const [, greenlight] = ofType(fe, 'AWS::ECS::Service').find(([id]) => id.startsWith('greenlight'))!;
    expect((greenlight as any).DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/^PrivateRecordScalelite/), expect.stringMatching(/^scalelitenginxService/)]));
    expect(env(container(fe, 'scalelite-nginx'))).toEqual({ NGINX_BEHIND_PROXY: 'true' });
  });

  test('Greenlight and Scalelite settings from the config', () => {
    const gl = env(container(fe, 'greenlight'));
    expect(gl).toMatchObject({ URL_HOST: `conference.${config.domain}`, LOG_LEVEL: 'info' });
    expect(text(gl.DATABASE_URL)).toMatch(/^postgres:\/\/\$\{import:Bbb-example-Data:[^}]+\}:5432\/greenlight\?sslmode=require$/);
    expect(env(container(fe, 'scalelite-api'))).toMatchObject({ RECORDING_DISABLED: 'false', RAILS_LOG_LEVEL: 'warn', PROTECTED_RECORDINGS_ENABLED: 'true' });
    expect(env(container(fe, 'scalelite-api')).URL_HOST).toBeUndefined();
    expect(frontend.greenlightSiteSettings).toEqual({ RegistrationMethod: 'invite', DefaultRecordingVisibility: 'Unpublished', BrandingImage: DEMO_LOGO });
    expect(JSON.parse(env(container(fe, GREENLIGHT_SETUP)).SITE_SETTINGS)).toEqual(frontend.greenlightSiteSettings);
    const other = build((r) => { r.bbb.recording = false; r.bbb.recordingsDeleted = true; r.greenlight = { registration: 'approval', recordingDefault: 'protected', brandingImage: 'https://logo.example.org/a.png?x=1&y=<2>' }; });
    expect(env(container(other.fe, 'scalelite-api')).RECORDING_DISABLED).toBe('true');
    expect(other.frontend.greenlightSiteSettings).toEqual({ RegistrationMethod: 'approval', DefaultRecordingVisibility: 'Protected', BrandingImage: 'https://logo.example.org/a.png?x=1&y=<2>' });
    expect(JSON.parse(env(container(other.fe, GREENLIGHT_SETUP)).SITE_SETTINGS)).toEqual(other.frontend.greenlightSiteSettings);
  });

  // Landing RC2A, finding D1: the importer failed every 2 minutes with dir_s_mkdir on test1, because nothing created it.
  test('the importer starts after a one-off container of its image created RECORDING_WORK_DIR on its recordings volume', () => {
    const [, td] = ofType(fe, 'AWS::ECS::TaskDefinition').find(([, r]) => r.Properties.Family === 'bbb-example-scalelite-recording-importer')!;
    const defs = td.Properties.ContainerDefinitions as any[];
    expect(defs.map((c) => c.Name)).toEqual(['scalelite-recording-importer', RECORDING_WORK_DIR.container]);
    const [importer, init] = defs;
    expect(init.Command).toEqual(['mkdir', '-p', '-m', '750', env(importer).RECORDING_WORK_DIR]);
    expect(env(importer).RECORDING_WORK_DIR).toBe('/mnt/recordings/work');
    const recordings = importer.MountPoints.find((m: any) => m.ContainerPath === '/mnt/recordings');
    expect(init).toMatchObject({ Essential: false, ReadonlyRootFilesystem: true, MountPoints: [{ ...recordings, ReadOnly: false }] });
    expect(text(init.Image)).toBe(text(importer.Image));
    expect(init.LogConfiguration).toEqual(importer.LogConfiguration);
    expect(importer.DependsOn).toEqual([{ ContainerName: RECORDING_WORK_DIR.container, Condition: 'SUCCESS' }]);
  });

  // Landing RC2A, finding D4: without them Greenlight falls back to the vendor's public test server.
  test('the setup task names Scalelite as the service does: the same endpoint, the same secret as an ECS secret', () => {
    const setup = container(fe, GREENLIGHT_SETUP);
    const service = container(fe, 'greenlight');
    expect(env(setup).BIGBLUEBUTTON_ENDPOINT).toBe(env(service).BIGBLUEBUTTON_ENDPOINT);
    const secretOf = (c: any) => c.Secrets.find((s: any) => s.Name === 'BIGBLUEBUTTON_SECRET').ValueFrom;
    expect(text(secretOf(setup))).toBe(text(secretOf(service)));
    expect(JSON.stringify(fe.toJSON())).not.toMatch(/blindsidenetworks/);
  });

  // Landing RC2A, finding D7: Greenlight's migration stores a link to github.com when its asset path cannot be resolved.
  test('BrandingImage: the demo logo as a data: URI by default; the longest value the schema allows fits in one RunTask override', () => {
    expect(DEMO_LOGO).toBe(`data:image/svg+xml;base64,${fs.readFileSync(DEMO_LOGO_FILE).toString('base64')}`);
    expect(fs.readFileSync(DEMO_LOGO_FILE, 'utf8')).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]* aria-label="BigBlueButton on AWS - Demo">/);
    expect(DEMO_LOGO.length).toBe(1094);
    const schema = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'schema.json'), 'utf8')).properties.greenlight.properties.brandingImage;
    const longest = build((r) => { r.greenlight.brandingImage = `https://${'a'.repeat(schema.maxLength - 8)}`; });
    const value = env(container(longest.fe, GREENLIGHT_SETUP)).SITE_SETTINGS;
    expect(JSON.parse(value).BrandingImage).toHaveLength(schema.maxLength);
    const overrides = JSON.stringify({ containerOverrides: [{ name: GREENLIGHT_SETUP, environment: [{ name: 'SITE_SETTINGS', value }] }] });
    expect(overrides.length).toBeLessThanOrEqual(ECS_OVERRIDE_LIMIT);
    expect(() => build((r) => { r.greenlight.brandingImage = `https://${'a'.repeat(schema.maxLength - 7)}`; })).toThrow(/greenlight\.brandingImage must NOT have more than 7000 characters/);
  });

  test('Greenlight mails through SES with STARTTLS, the login only as ECS secrets from the smtp-password secret', () => {
    const gl = container(fe, 'greenlight');
    expect(env(gl)).toMatchObject({ SMTP_SERVER: 'email-smtp.eu-central-1.amazonaws.com', SMTP_PORT: '587', SMTP_STARTTLS_AUTO: 'true', SMTP_SSL_VERIFY: 'true', SMTP_SENDER_EMAIL: `noreply@${config.domain}` });
    const secrets = Object.fromEntries(gl.Secrets.map((s: any) => [s.Name, text(s.ValueFrom)]));
    expect(secrets.SMTP_USERNAME).toMatch(/^\$\{SmtpSecret[0-9A-F]+\}:username::$/);
    expect(secrets.SMTP_PASSWORD).toMatch(/^\$\{SmtpSecret[0-9A-F]+\}:password::$/);
    expect(env(gl).SMTP_CREDENTIALS_VERSION).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^SmtpHelperCredentials/), 'CredentialsVersion'] });
  });

  test('every log group: encrypted with the stage key, retention at most logRetentionDays; one per service, task and helper', () => {
    const { cl } = build();
    const groups = [...ofType(fe, 'AWS::Logs::LogGroup'), ...ofType(cl, 'AWS::Logs::LogGroup')].map(([, r]) => r.Properties);
    const own = [...SERVICES, GREENLIGHT_SETUP, 'greenlight-setup-helper', 'smtp-password-helper', 'db-users-helper'];
    expect(groups.map((g) => g.LogGroupName).sort()).toEqual([...own.map((s) => `/bbb/example/${s}`), '/aws/ecs/containerinsights/bbb-example/performance'].sort());
    for (const g of groups) {
      expect(g.RetentionInDays).toBeLessThanOrEqual(config.logRetentionDays);
      expect(text(g.KmsKeyId)).toMatch(/^\$\{import:Bbb-example-Data:ExportsOutputFnGetAttKey/);
    }
    for (const c of containers(fe)) expect(c.LogConfiguration.LogDriver).toBe('awslogs');
    // Awslogs never blocks a container; 25 MiB buffer.
    for (const c of containers(fe)) expect([c.Name, c.LogConfiguration.Options.mode, c.LogConfiguration.Options['max-buffer-size']]).toEqual([c.Name, 'non-blocking', '26214400b']);
  });
});

describe('cluster', () => {
  const { cl, cluster } = build();

  test('one ECS cluster with Container Insights, FARGATE and FARGATE_SPOT, FARGATE the default; its log group deleted last', () => {
    cl.hasResourceProperties('AWS::ECS::Cluster', { ClusterName: 'bbb-example', ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }] });
    cl.hasResourceProperties('AWS::ECS::ClusterCapacityProviderAssociations', {
      CapacityProviders: ['FARGATE', 'FARGATE_SPOT'], DefaultCapacityProviderStrategy: [{ CapacityProvider: 'FARGATE', Weight: 1 }],
    });
    // Landing FIX8: teardown order cluster, namespace (about 40 s), Container Insights group, so that ECS's last write
    // after the cluster is gone (proof run PT2: 19 s) lands before the group is deleted, not in a new group.
    const [[insights]] = ofType(cl, 'AWS::Logs::LogGroup');
    const [[namespace, ns]] = ofType(cl, 'AWS::ServiceDiscovery::PrivateDnsNamespace');
    expect((ns as any).DependsOn).toEqual([insights]);
    for (const type of ['AWS::ECS::Cluster', 'AWS::ECS::ClusterCapacityProviderAssociations']) {
      const [[, r]] = ofType(cl, type);
      expect([type, [...(r as any).DependsOn].sort()]).toEqual([type, [insights, namespace].sort()]);
    }
  });

  test('a private DNS namespace in the VPC; no EC2 capacity in the Cluster stack', () => {
    cl.hasResourceProperties('AWS::ServiceDiscovery::PrivateDnsNamespace', { Name: 'bbb-example.internal' });
    for (const type of ['AWS::AutoScaling::AutoScalingGroup', 'AWS::EC2::LaunchTemplate', 'AWS::ECS::CapacityProvider', 'AWS::EC2::Instance']) expect([type, ofType(cl, type)]).toEqual([type, []]);
    expect(cluster.hosts.clusterName).toBe('bbb-example');
  });
});

describe('stacks', () => {
  const { fe, cl, stacks } = build();
  const imports = (t: Template) => new Set((JSON.stringify(t.toJSON()).match(/"Fn::ImportValue":"[^:"]+/g) ?? []).map((i) => i.split('"')[3]));

  test('Cluster takes values from Network and Data; Frontend from Network, Data and Cluster (Registry by name)', () => {
    expect(imports(cl)).toEqual(new Set(['Bbb-example-Network', 'Bbb-example-Data']));
    expect(imports(fe)).toEqual(new Set(['Bbb-example-Network', 'Bbb-example-Data', 'Bbb-example-Cluster']));
    expect(stacks.Frontend.dependencies.map((s) => s.stackName).sort()).toEqual(['Bbb-example-Cluster', 'Bbb-example-Data', 'Bbb-example-Network', 'Bbb-example-Registry']);
  });

  test.each([['Cluster'], ['Frontend']])('every taggable resource of %s carries project, stage and owner', (layer) => {
    const t = layer === 'Cluster' ? cl : fe;
    const untagged = ['AWS::ElasticLoadBalancingV2::Listener', 'AWS::ElasticLoadBalancingV2::ListenerRule'];
    const mustTag = ['AWS::ECS::Cluster', 'AWS::ECS::Service', 'AWS::ECS::TaskDefinition', 'AWS::IAM::Role', 'AWS::Logs::LogGroup', 'AWS::ElasticLoadBalancingV2::LoadBalancer',
      'AWS::ElasticLoadBalancingV2::TargetGroup', 'AWS::CertificateManager::Certificate', 'AWS::ServiceDiscovery::PrivateDnsNamespace', 'AWS::SES::EmailIdentity',
      'AWS::Route53::HostedZone'];
    for (const [id, r] of Object.entries(resources(t))) {
      if (!mustTag.includes(r.Type)) continue;
      expect(untagged).not.toContain(r.Type);
      const tags = r.Properties.Tags ?? r.Properties.EmailIdentityTags ?? r.Properties.HostedZoneTags;
      expect([id, Object.fromEntries((tags ?? []).map((x: any) => [x.Key, x.Value]))]).toEqual([id, expect.objectContaining({ project: 'scalable-bigbluebutton', stage: 'example', owner: 'example-team' })]);
    }
  });
});
