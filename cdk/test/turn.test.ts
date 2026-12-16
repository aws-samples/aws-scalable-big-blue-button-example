import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { HOST_ASSETS } from '../lib/bbb-host';
import { ECS_AMI, LIVEKIT_ENTRY_POINT, LIVEKIT_START, PUBLIC_IPV4_FROM_METADATA, PUBLIC_STUN } from '../lib/bbb-slot-generation';
import { COLLABORA_LABEL } from '../lib/collabora-service';
import { CONFIG_DIR, IMAGE_BRIDGE_CIDR, loadConfig, parseConfig, RESERVED_LABELS } from '../lib/config';
import { BBB_HOSTS_LABEL, HOST_NAMES } from '../lib/frontend-stack';
import { RegistryStack } from '../lib/registry-stack';
import { cidrRange, COTURN_START, coturnArguments, TURN_CLOUD_CONFIG, turnMinHealthyPercent } from '../lib/turn-service';
import { REPO_ROOT } from '../lib/upstream-image';

/** TURN behind its Network Load Balancer, on the synthesized templates. */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });

function build(change: (raw: Record<string, any>) => void = () => undefined) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const config = parseConfig(stage, raw);
  const stacks = buildApp(newApp(), config);
  const templates = Object.fromEntries(Object.entries(stacks).map(([layer, s]) => [layer, Template.fromStack(s).toJSON()]));
  return { config, stacks, templates, md: templates.Media };
}

type Resource = { Type: string; Properties: any; UpdatePolicy?: unknown; Metadata?: any };
const ofType = (t: any, type: string): [string, Resource][] => Object.entries(t.Resources as Record<string, Resource>).filter(([, r]) => r.Type === type);
const turnOf = (t: any, type: string) => ofType(t, type).filter(([id]) => id.startsWith('Turn'));
const one = (t: any, type: string): [string, Resource] => {
  const found = turnOf(t, type);
  expect(found).toHaveLength(1);
  return found[0];
};
const tag = (r: any, key: string) => (r.Tags ?? []).find((x: any) => x.Key === key)?.Value;
const decode = (userData: string) => zlib.gunzipSync(Buffer.from(userData, 'base64')).toString('utf8');
const ipv4 = (a: string) => a.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
/** True when an --denied-peer-ip range of `args` holds every address of `cidr`. */
const denied = (args: string[], cidr: string) => {
  const [first, last] = cidrRange(cidr).split('-').map(ipv4);
  return args.filter((a) => a.startsWith('--denied-peer-ip=') && !a.includes(':')).some((a) => {
    const [lo, hi] = a.slice('--denied-peer-ip='.length).split('-').map(ipv4);
    return lo <= first && last <= hi;
  });
};
const turnName = 'turn.conference.example.com';

describe('turn: load balancer, certificate and name', () => {
  const { md, config } = build();
  const [lbId, lb] = one(md, 'AWS::ElasticLoadBalancingV2::LoadBalancer');
  const listeners = turnOf(md, 'AWS::ElasticLoadBalancingV2::Listener').map(([, r]) => r.Properties);
  const tgs = Object.fromEntries(turnOf(md, 'AWS::ElasticLoadBalancingV2::TargetGroup'));

  test('an internet-facing NLB in both public subnets, cross-zone, with the TURN load balancer security group only', () => {
    expect(lb.Properties).toMatchObject({ Type: 'network', Scheme: 'internet-facing', IpAddressType: 'ipv4' });
    expect(lb.Properties.Subnets).toHaveLength(2);
    expect(JSON.stringify(lb.Properties.Subnets)).toMatch(/publicSubnet1.*publicSubnet2/);
    expect(lb.Properties.SecurityGroups).toEqual([{ 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Network:.*TurnLoadBalancerSecurityGroup/) }]);
    expect(lb.Properties.LoadBalancerAttributes).toEqual(expect.arrayContaining([{ Key: 'load_balancing.cross_zone.enabled', Value: 'true' }, { Key: 'deletion_protection.enabled', Value: 'false' }]));
  });

  test('two listeners: TLS 443 with the TURN certificate and TLS 1.3/1.2 to TCP 3478, UDP 3478 to UDP 3478', () => {
    expect(listeners.map((l) => `${l.Protocol} ${l.Port}`).sort()).toEqual(['TLS 443', 'UDP 3478']);
    const [cert] = one(md, 'AWS::CertificateManager::Certificate');
    const target = (l: any) => tgs[l.DefaultActions[0].TargetGroupArn.Ref].Properties;
    for (const l of listeners) {
      expect(l.LoadBalancerArn).toEqual({ Ref: lbId });
      expect(l.DefaultActions).toEqual([{ Type: 'forward', TargetGroupArn: { Ref: expect.any(String) } }]);
    }
    const tls = listeners.find((l) => l.Protocol === 'TLS');
    expect(tls).toMatchObject({ Certificates: [{ CertificateArn: { Ref: cert } }], SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06' });
    expect(tls.AlpnPolicy).toBeUndefined();
    expect(target(tls)).toMatchObject({ Protocol: 'TCP', Port: 3478, TargetType: 'instance' });
    const udp = listeners.find((l) => l.Protocol === 'UDP');
    expect(udp.Certificates).toBeUndefined();
    expect(target(udp)).toMatchObject({ Protocol: 'UDP', Port: 3478, TargetType: 'instance' });
  });

  test('both target groups check coturn with TCP on 3478, and a leaving host keeps its relayed calls 300 s (drain)', () => {
    expect(Object.keys(tgs)).toHaveLength(2);
    for (const { Properties: p } of Object.values(tgs)) {
      expect(p).toMatchObject({ HealthCheckProtocol: 'TCP', HealthCheckPort: '3478', HealthyThresholdCount: 2, UnhealthyThresholdCount: 2 });
      expect(p.TargetGroupAttributes).toEqual([{ Key: 'deregistration_delay.timeout_seconds', Value: '300' }]);
    }
  });

  test('an ACM certificate for turn.<domain>, DNS-validated in the zone of the config, and an alias turn.<domain> to the NLB', () => {
    const [, cert] = one(md, 'AWS::CertificateManager::Certificate');
    expect(cert.Properties).toMatchObject({ DomainName: turnName, ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: turnName, HostedZoneId: config.hostedZoneId }] });
    expect(cert.Properties.SubjectAlternativeNames).toBeUndefined();
    const [, record] = one(md, 'AWS::Route53::RecordSet');
    expect(record.Properties).toMatchObject({ Name: `${turnName}.`, Type: 'A', HostedZoneId: config.hostedZoneId });
    expect(JSON.stringify(record.Properties.AliasTarget.DNSName)).toContain(lbId);
  });

  test('the label of the config sets the name; a label of another part or with a dot is refused', () => {
    const { md: other } = build((r) => { r.turn.label = 'relay'; });
    expect(one(other, 'AWS::CertificateManager::Certificate')[1].Properties.DomainName).toBe('relay.conference.example.com');
    expect([...RESERVED_LABELS].sort()).toEqual([...Object.values(HOST_NAMES), BBB_HOSTS_LABEL, COLLABORA_LABEL].sort());
    for (const label of RESERVED_LABELS) expect(() => build((r) => { r.turn.label = label; })).toThrow(/turn\.label .* is taken/);
    expect(() => build((r) => { r.turn.label = 'a.b'; })).toThrow(/turn\.label must be/);
  });
});

describe('turn: hosts', () => {
  const { md, config } = build();
  const [, group] = one(md, 'AWS::AutoScaling::AutoScalingGroup');
  const [ltId, lt] = one(md, 'AWS::EC2::LaunchTemplate');

  // Finding D12 (test1, rc.2): turn.hosts 2 -> 1 left the desired capacity at 2, since the template set none.
  test('one Auto Scaling group: turn.hosts hosts as minimum and desired capacity, room for one more, ELB health after 300 s, both zones, both target groups', () => {
    expect(config.turn.hosts).toBe(2);
    expect(group.Properties).toMatchObject({ MinSize: '2', MaxSize: '3', DesiredCapacity: '2', HealthCheckType: 'ELB', HealthCheckGracePeriod: 300 });
    expect(group.Properties.VPCZoneIdentifier).toHaveLength(2);
    expect(group.Properties.TargetGroupARNs.map((t: any) => t.Ref).sort()).toEqual(turnOf(md, 'AWS::ElasticLoadBalancingV2::TargetGroup').map(([id]) => id).sort());
    expect(group.Properties.LaunchTemplate).toEqual({ LaunchTemplateId: { Ref: ltId }, Version: { 'Fn::GetAtt': [ltId, 'LatestVersionNumber'] } });
    expect(group.Properties.LifecycleHookSpecificationList).toBeUndefined();
    // The alarm media-turn-targets reads the desired capacity (landing RC5, D14).
    expect(group.Properties.MetricsCollection).toEqual([{ Granularity: '1Minute', Metrics: ['GroupDesiredCapacity'] }]);
    const { md: single } = build((r) => { r.turn.hosts = 1; });
    expect(one(single, 'AWS::AutoScaling::AutoScalingGroup')[1].Properties).toMatchObject({ MinSize: '1', MaxSize: '2', DesiredCapacity: '1' });
  });

  /** Finding T2 (owner test on test1, rc.1): a new instance type never reached the running host (no UpdatePolicy). */
  test('a new launch template reaches the hosts in the deploy: instance refresh, one host at a time, the new one healthy and warmed up first', () => {
    expect(group.UpdatePolicy).toEqual({
      AutoScalingInstanceRefresh: { Strategy: 'Rolling', Preferences: { MinHealthyPercentage: 100, MaxHealthyPercentage: 100, InstanceWarmup: 180, SkipMatching: true } },
    });
    // The pinned cfn-lint 1.46.0 does not know the policy (E3016): ignored on this resource only, nowhere else.
    expect(group.Metadata['cfn-lint']).toEqual({ config: { ignore_checks: ['E3016'] } });
    for (const [id, r] of Object.entries(md.Resources as Record<string, Resource>)) if (r !== group) expect([id, r.Metadata?.['cfn-lint']]).toEqual([id, undefined]);
  });

  test('launch template: ECS AMI by SSM, the instance type of the config, IMDSv2 only, encrypted gp3 root, public IPv4, TURN host group, no key pair', () => {
    const d = lt.Properties.LaunchTemplateData;
    expect(d.ImageId).toBe(ECS_AMI);
    expect(d.InstanceType).toBe(config.turn.instanceType);
    expect(d.MetadataOptions).toEqual({ HttpEndpoint: 'enabled', HttpTokens: 'required', HttpPutResponseHopLimit: 1 });
    expect(d.BlockDeviceMappings).toEqual([{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 30, VolumeType: 'gp3', Encrypted: true, DeleteOnTermination: true } }]);
    expect(d.NetworkInterfaces).toEqual([{ DeviceIndex: 0, AssociatePublicIpAddress: true, DeleteOnTermination: true, Groups: [{ 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Network:.*TurnHostSecurityGroup/) }] }]);
    expect(d.KeyName).toBeUndefined();
  });

  test('user data: our cloud-config with the cluster and the attribute bbb-role=turn, nothing secret', () => {
    const cloudConfig = decode(lt.Properties.LaunchTemplateData.UserData);
    expect(cloudConfig).toBe(fs.readFileSync(TURN_CLOUD_CONFIG, 'utf8').replace('${cluster}', 'bbb-example'));
    expect(cloudConfig).toContain('ECS_CLUSTER=bbb-example\n');
    expect(cloudConfig).toContain('ECS_INSTANCE_ATTRIBUTES={"bbb-role":"turn"}\n');
    expect(cloudConfig).toContain('ECS_DISABLE_PRIVILEGED=true\n');
    expect(cloudConfig).not.toMatch(/SECRET|PASSWORD|resolve:/);
    expect(TURN_CLOUD_CONFIG).toBe(path.join(REPO_ROOT, 'assets', 'turn', 'cloud-config.yaml'));
  });

  test('user data: the source ports of the host end below every relay port, set at every boot before write_files (landing S1-05a)', () => {
    const cloudConfig = decode(lt.Properties.LaunchTemplateData.UserData);
    const lines = cloudConfig.split('\n');
    expect(lines.filter((l) => /^[a-z_]+:/.test(l))).toEqual(['bootcmd:', 'write_files:']);
    expect(lines.filter((l) => l.includes('ip_local_port_range'))).toEqual(['  - [sysctl, -w, "net.ipv4.ip_local_port_range=32768 49151"]']);
    const [, low, high] = cloudConfig.match(/ip_local_port_range=(\d+) (\d+)"/)!.map(Number);
    const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config', 'schema.json'), 'utf8'));
    // The lowest relay port the configuration allows is the first port above the host's own range.
    expect(schema.properties.turn.properties.relayPorts.properties.from.minimum).toBe(high + 1);
    expect(config.turn.relayPorts).toEqual({ from: 49152, to: 65535 });
    expect(high - low + 1).toBe(16384);
  });

  test('the instance role has only the ECS agent rights, like the slot hosts', () => {
    const roles = turnOf(md, 'AWS::IAM::Role').filter(([, r]) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('ec2.amazonaws.com'));
    expect(roles).toHaveLength(1);
    const actions = roles[0][1].Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement.flatMap((s: any) => [s.Action].flat()));
    expect(actions.sort()).toEqual(['ec2:DescribeTags', 'ecs:DeregisterContainerInstance', 'ecs:DiscoverPollEndpoint', 'ecs:Poll', 'ecs:RegisterContainerInstance',
      'ecs:StartTelemetrySession', 'ecs:Submit*', 'ecs:TagResource', 'ecs:UpdateContainerInstancesState']);
    expect(roles[0][1].Properties.ManagedPolicyArns).toBeUndefined();
  });

  test('tags: project, stage and owner on every TURN resource that takes tags, also on what the group launches', () => {
    for (const k of ['project', 'stage', 'owner']) {
      expect(group.Properties.Tags.find((t: any) => t.Key === k)).toMatchObject({ PropagateAtLaunch: true });
      for (const spec of lt.Properties.LaunchTemplateData.TagSpecifications) expect(spec.Tags.map((t: any) => t.Key)).toContain(k);
      for (const type of ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'AWS::ElasticLoadBalancingV2::TargetGroup', 'AWS::CertificateManager::Certificate', 'AWS::ECS::TaskDefinition', 'AWS::ECS::Service', 'AWS::IAM::Role', 'AWS::Logs::LogGroup']) {
        for (const [, r] of turnOf(md, type)) expect(tag(r.Properties, k)).toBeDefined();
      }
    }
  });
});

describe('turn: coturn', () => {
  const { md, config, stacks, templates } = build();
  const [tdId, td] = one(md, 'AWS::ECS::TaskDefinition');
  const container = td.Properties.ContainerDefinitions[0];
  const args: string[] = container.Command;

  test('one daemon service on the hosts with bbb-role=turn, in host network mode', () => {
    const [, service] = one(md, 'AWS::ECS::Service');
    expect(service.Properties).toMatchObject({ TaskDefinition: { Ref: tdId }, SchedulingStrategy: 'DAEMON', LaunchType: 'EC2', DeploymentConfiguration: { MaximumPercent: 100, MinimumHealthyPercent: 50 } });
    expect(service.Properties.PlacementConstraints).toEqual([{ Type: 'memberOf', Expression: 'attribute:bbb-role == turn' }]);
    expect(service.Properties.DesiredCount).toBeUndefined();
    expect(td.Properties).toMatchObject({ NetworkMode: 'host', RequiresCompatibilities: ['EC2'], Family: 'bbb-example-turn' });
    expect(td.Properties.ContainerDefinitions).toHaveLength(1);
    // The slot daemons never land on a TURN host: they place on bbb-slot.
    for (const [, s] of ofType(md, 'AWS::ECS::Service').filter(([i]) => !i.startsWith('Turn'))) expect(JSON.stringify(s.Properties.PlacementConstraints)).toMatch(/bbb-slot ==/);
  });

  /** Finding T4 (rc.1): minimumHealthyPercent 0 restarted coturn on every host at once. */
  test('a new coturn revision restarts one host at a time: ECS keeps hosts - 1 tasks (rounded up), 0 with one host', () => {
    for (let hosts = 1; hosts <= 8; hosts++) {
      expect([hosts, Math.ceil((hosts * turnMinHealthyPercent(hosts)) / 100)]).toEqual([hosts, hosts - 1]);
      const { md: m } = build((r) => { r.turn.hosts = hosts; });
      expect(one(m, 'AWS::ECS::Service')[1].Properties.DeploymentConfiguration).toEqual({ MaximumPercent: 100, MinimumHealthyPercent: turnMinHealthyPercent(hosts) });
    }
  });

  test('COTURN_START, then the image entry point with an argument list: no shell in the arguments, only the secret evaluated', () => {
    expect(container.EntryPoint).toEqual(['/bin/bash', '-c', COTURN_START, 'coturn']);
    expect(args).toEqual(coturnArguments(config));
    for (const [i, a] of args.entries()) expect(/(^|\/)(ba|da)?sh$/.test(a) && args[i + 1] === '-c').toBe(false);
    const evaluated = args.filter((a) => a.includes('$'));
    expect(evaluated).toEqual(['--static-auth-secret=$TURN_SECRET']);
    for (const a of args.filter((x) => !evaluated.includes(x))) expect(a).toMatch(/^--[a-z0-9-]+(=[A-Za-z0-9.:\-/]+)?$/);
    // No third party learns the TURN host's address: no detect-external-ip, no DNS name in the start lines.
    expect(JSON.stringify(container)).not.toMatch(/detect-external-ip|opendns|google/i);
  });

  /**
   * COTURN_START under bash with shell functions in place of busybox nc and wget and of the image's
   * entry point (functions come before PATH, so neither the metadata service nor any network is reached; `exec` cannot
   * run a function and is dropped here). coturn starts only with the IPv4 the metadata names.
   */
  describe('COTURN_START: the public IPv4 from IMDSv2, or no start', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coturn-start-'));
    const request = path.join(dir, 'request');
    const standIns = [
      // nc answers the token PUT as the metadata service does (HTTP/1.0, the token as the last line, no newline).
      'nc() { cat > "$REQUEST"; [ -n "$FAKE_TOKEN" ] || return 1; printf \'HTTP/1.0 200 OK\\r\\n\\r\\n%s\' "$FAKE_TOKEN"; }',
      // wget gives the address only for the right token, as IMDSv2 does; otherwise 401, exit 1.
      'wget() { [ -n "$FAKE_TOKEN" ] && [ "$7" = "X-aws-ec2-metadata-token: $FAKE_TOKEN" ] || return 1; printf \'%s\' "$FAKE_IP"; }',
      'docker-entrypoint.sh() { printf \'%s\\n\' "$@"; }',
    ].join('\n');
    const script = COTURN_START.replace('exec docker-entrypoint.sh', 'docker-entrypoint.sh');
    const run = (env: Record<string, string>) => spawnSync('bash', ['-c', `${standIns}\n${script}`, 'coturn', '--log-file=stdout', '--static-auth-secret=$TURN_SECRET'],
      { env: { PATH: '/usr/bin:/bin', REQUEST: request, FAKE_TOKEN: '', FAKE_IP: '', ...env }, encoding: 'utf8', timeout: 10_000 });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('with the metadata: the image entry point gets --external-ip=<public IPv4> before our arguments, unchanged', () => {
      const r = run({ FAKE_TOKEN: 'AQAEAtoken==', FAKE_IP: '203.0.113.10' });
      expect(script).not.toBe(COTURN_START);
      expect([r.status, r.stderr, r.stdout.split('\n')]).toEqual([0, '', ['--external-ip=203.0.113.10', '--log-file=stdout', '--static-auth-secret=$TURN_SECRET', '']]);
      expect(fs.readFileSync(request, 'utf8')).toBe('PUT /latest/api/token HTTP/1.0\r\nHost: 169.254.169.254\r\nX-aws-ec2-metadata-token-ttl-seconds: 60\r\n\r\n');
    });

    test.each([
      ['no token (metadata unreachable)', { FAKE_TOKEN: '', FAKE_IP: '203.0.113.10' }],
      ['no public IPv4 (wget fails)', { FAKE_TOKEN: 't', FAKE_IP: '' }],
      ['an answer that is no IPv4', { FAKE_TOKEN: 't', FAKE_IP: '<html>404</html>' }],
      ['two lines', { FAKE_TOKEN: 't', FAKE_IP: '203.0.113.10\n198.51.100.1' }],
    ])('%s: exit 1 with its reason, coturn never starts', (_, env) => {
      const r = run(env);
      expect([r.status, r.stdout, r.stderr.trim()]).toEqual([1, '', 'coturn: no public IPv4 from the instance metadata (IMDSv2), not starting']);
    });
  });

  test('ports, realm and features: listening 3478, relay ports of the config, TURN REST API secret, no TLS of its own, no TCP relay, no CLI or web admin', () => {
    expect(args).toEqual(expect.arrayContaining(['--log-file=stdout', '--listening-port=3478', '--min-port=49152', '--max-port=65535', '--use-auth-secret',
      `--realm=${turnName}`, '--fingerprint', '--no-tls', '--no-tcp-relay', '--no-multicast-peers']));
    for (const a of args) expect(a).not.toMatch(/^--(cli|web-admin|prometheus|server-relay|allow-loopback-peers|no-auth|lt-cred-mech|dtls|tls-listening-port|cert|pkey)/);
    const { md: other } = build((r) => { r.turn.relayPorts = { from: 50000, to: 50099 }; });
    expect(one(other, 'AWS::ECS::TaskDefinition')[1].Properties.ContainerDefinitions[0].Command).toEqual(expect.arrayContaining(['--min-port=50000', '--max-port=50099']));
  });

  test('relay only to public peers: private ranges with the VPC and 10.7.7.0/24, loopback, link-local with the metadata service, and the rest of RFC 6890 are denied', () => {
    for (const cidr of [config.vpcCidr, IMAGE_BRIDGE_CIDR, '169.254.169.254/32', '169.254.169.253/32', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16',
      '127.0.0.0/8', '100.64.0.0/10', '0.0.0.0/8', '224.0.0.0/4', '240.0.0.0/4', '198.18.0.0/15']) {
      expect([cidr, denied(args, cidr)]).toEqual([cidr, true]);
    }
    // A public peer such as a slot host's public IPv4 stays open.
    for (const cidr of ['3.120.0.1/32', '52.28.0.1/32', '8.8.8.8/32']) expect([cidr, denied(args, cidr)]).toEqual([cidr, false]);
    expect(args).toEqual(expect.arrayContaining(['--denied-peer-ip=::1', '--denied-peer-ip=::ffff:0.0.0.0-::ffff:255.255.255.255', '--denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff']));
    // coturn 4.18 matches "::-::1" against every IPv4 peer (measured): never a range that starts with "::-".
    expect(args.filter((a) => a.startsWith('--denied-peer-ip=::-'))).toEqual([]);
    // A VPC outside the private ranges is denied as well.
    const { md: odd } = build((r) => { r.vpcCidr = '100.70.0.0/16'; });
    expect(one(odd, 'AWS::ECS::TaskDefinition')[1].Properties.ContainerDefinitions[0].Command).toContain('--denied-peer-ip=100.70.0.0-100.70.255.255');
  });

  test('the secret only as an ECS secret from the Data stack; no secret value in any template', () => {
    expect(container.Secrets).toEqual([{ Name: 'TURN_SECRET', ValueFrom: { 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Data:.*SecretturnSharedSecret/) } }]);
    expect(container.Environment).toBeUndefined();
    expect(JSON.stringify(md)).not.toMatch(/static-auth-secret=(?!\$TURN_SECRET)|"SecretString"|resolve:secretsmanager/);
    for (const t of Object.values(templates)) expect(JSON.stringify(t)).not.toMatch(/static-auth-secret=(?!\$TURN_SECRET)/);
    // bbb-web derives the browsers' credentials from the same secret.
    const meet = ofType(md, 'AWS::ECS::TaskDefinition').filter(([, r]) => r.Properties.Family.includes('-meet-'));
    for (const [, r] of meet) {
      const web = r.Properties.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web');
      expect(web.Secrets.find((s: any) => s.Name === 'TURN_SECRET').ValueFrom).toEqual(container.Secrets[0].ValueFrom);
    }
  });

  test('least privilege in the container: all capabilities dropped but binding low ports, read-only root, tmpfs for its database, restarts in place, logs to CloudWatch', () => {
    expect(container.LinuxParameters).toMatchObject({ Capabilities: { Drop: ['ALL'], Add: ['NET_BIND_SERVICE'] }, InitProcessEnabled: true, Tmpfs: [{ ContainerPath: '/var/lib/coturn', Size: 64 }] });
    expect(container).toMatchObject({ ReadonlyRootFilesystem: true, Essential: true, RestartPolicy: { Enabled: true, RestartAttemptPeriod: 60 } });
    expect(container.Privileged).toBeUndefined();
    expect(container.LogConfiguration).toMatchObject({ LogDriver: 'awslogs', Options: { 'awslogs-group': { Ref: expect.stringMatching(/^TurnLogGroupturn/) }, mode: 'non-blocking', 'max-buffer-size': '26214400b' } });
    const [, logGroup] = one(md, 'AWS::Logs::LogGroup');
    expect(logGroup.Properties).toMatchObject({ LogGroupName: '/bbb/example/turn', RetentionInDays: 7 });
    // The task role has no right at all.
    const taskRole = td.Properties.TaskRoleArn['Fn::GetAtt'][0];
    expect(md.Resources[taskRole].Properties.Policies).toBeUndefined();
    expect(ofType(md, 'AWS::IAM::Policy').filter(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === taskRole))).toEqual([]);
  });

  test('the image is registry.image("coturn"): from this account\'s ECR with a Docker Hub credential', () => {
    const registry = stacks.Registry as RegistryStack;
    expect(container.Image).toEqual((stacks.Media as Stack).resolve(registry.image('coturn')));
    expect(JSON.stringify(container.Image)).toMatch(/\.dkr\.ecr\..*\/docker-hub\/coturn\/coturn@sha256:4e3e84aea0ed53ff2cb059ff5c8f48725c03646a6eec5ff2771c3fc12c46c8f5/);
  });

  test('without a Docker Hub credential: the same digest straight from Docker Hub, and no ECR right for coturn', () => {
    const { md: direct, stacks: s } = build((r) => { delete r.dockerHubCredentialArn; });
    const c = one(direct, 'AWS::ECS::TaskDefinition')[1].Properties.ContainerDefinitions[0];
    expect(c.Image).toBe('docker.io/coturn/coturn:4.19.1-alpine@sha256:4e3e84aea0ed53ff2cb059ff5c8f48725c03646a6eec5ff2771c3fc12c46c8f5');
    expect(c.Image).toBe((s.Registry as RegistryStack).image('coturn'));
    const exec = one(direct, 'AWS::ECS::TaskDefinition')[1].Properties.ExecutionRoleArn['Fn::GetAtt'][0];
    const statements = ofType(direct, 'AWS::IAM::Policy').filter(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === exec)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
    expect(JSON.stringify(statements)).not.toMatch(/ecr:/);
    expect(JSON.stringify(statements)).toMatch(/secretsmanager:GetSecretValue/);
  });
});

describe('turn: what bbb-web hands to the browsers', () => {
  const template = fs.readFileSync(path.join(HOST_ASSETS, 'turn-stun-servers.xml'), 'utf8');

  test('every slot\'s bbb-web gets TURN_HOST = turn.<domain>; none of the image\'s TURN variables is left', () => {
    const { md } = build();
    const meet = ofType(md, 'AWS::ECS::TaskDefinition').filter(([, r]) => r.Properties.Family.includes('-meet-'));
    expect(meet).toHaveLength(3);
    for (const [, r] of meet) {
      const env = Object.fromEntries(r.Properties.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web').Environment.map((e: any) => [e.Name, e.Value]));
      expect(env.TURN_HOST).toBe(turnName);
      expect(env.TURN_HOST).toBe(one(md, 'AWS::CertificateManager::Certificate')[1].Properties.DomainName);
      for (const old of ['TURN_EXT_SERVER', 'TURN_EXT_SECRET', 'ENABLE_HTTPS_PROXY']) expect(env[old]).toBeUndefined();
    }
  });

  test('our template replaces the image\'s: TURN over UDP 3478 and over TLS 443 at TURN_HOST, the secret from the environment, nothing without TURN_HOST', () => {
    const layout = require('../../assets/bbb-host/host-files.json');
    expect(layout.mounts).toEqual(expect.arrayContaining([{ host: '/etc/bbb/bbb-web/turn-stun-servers.xml', path: '/etc/bigbluebutton/turn-stun-servers.xml.tmpl', readOnly: true, containers: ['bbb-web'] }]));
    expect(template).toContain('value="turn:{{ .Env.TURN_HOST }}:3478"');
    expect(template).toContain('value="turns:{{ .Env.TURN_HOST }}:443?transport=tcp"');
    expect(template.match(/value="\{\{ \.Env\.TURN_SECRET \}\}"/g)).toHaveLength(2);
    expect(template).not.toMatch(/\.Env\.DOMAIN/);
    // Both TURN beans and their references sit inside {{ if .Env.TURN_HOST }} ... {{ end }}.
    const outside = template.replace(/\{\{ if \.Env\.TURN_HOST \}\}[\s\S]*?\{\{ end \}\}/g, '');
    expect(outside).not.toMatch(/TurnServer"|turnUdp|turnTls/);
    expect(outside).toMatch(/StunServer"/);
  });

  test('turn.hosts 0: no TURN resources, no TURN listener, and bbb-web offers no STUN or TURN server', () => {
    const { md, templates } = build((r) => { r.turn.hosts = 0; });
    expect(Object.keys(md.Resources).filter((id) => id.startsWith('Turn'))).toEqual([]);
    for (const t of Object.values(templates)) expect(JSON.stringify(t)).not.toMatch(/"Protocol":"UDP"|bbb-role|TurnLoadBalancer/);
    for (const [, r] of ofType(md, 'AWS::ECS::TaskDefinition').filter(([, x]) => x.Properties.Family.includes('-meet-'))) {
      expect(r.Properties.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web').Environment).toEqual(expect.arrayContaining([{ Name: 'TURN_HOST', Value: '' }, { Name: 'STUN_SERVER', Value: '' }]));
    }
  });
});

describe('turn: STUN at our own coturn, never Google', () => {
  const template = fs.readFileSync(path.join(HOST_ASSETS, 'turn-stun-servers.xml'), 'utf8');
  /** rtc.stun_servers of each slot's livekit.yaml, read from its launch template's user data. */
  const liveKitStun = (md: any): unknown[] => ofType(md, 'AWS::EC2::LaunchTemplate').filter(([id]) => !id.startsWith('Turn')).map(([, lt]) => {
    const lines = decode(lt.Properties.LaunchTemplateData.UserData).split('\n');
    const yaml: string = JSON.parse(lines[lines.indexOf('  - path: /etc/bbb/livekit/livekit.yaml') + 2].replace(/^ {4}content: /, ''));
    expect(yaml).toMatch(/^ {2}use_external_ip: false$/m);
    return JSON.parse(yaml.match(/^ {2}stun_servers: (.*)$/m)![1]);
  });

  test('every slot\'s bbb-web hands STUN_SERVER = stun:turn.<domain>:3478 to the browsers, the only STUN entry, and none without it', () => {
    const { md } = build();
    const meet = ofType(md, 'AWS::ECS::TaskDefinition').filter(([, r]) => r.Properties.Family.includes('-meet-'));
    expect(meet).toHaveLength(3);
    for (const [, r] of meet) {
      const env = r.Properties.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web').Environment;
      expect(env.filter((e: any) => e.Name === 'STUN_SERVER')).toEqual([{ Name: 'STUN_SERVER', Value: `stun:${turnName}:3478` }]);
    }
    expect(template.match(/StunServer"/g)).toHaveLength(1);
    expect(template).toContain('<constructor-arg index="0" value="{{ .Env.STUN_SERVER }}"/>');
    // The STUN bean and its reference sit inside {{ if .Env.STUN_SERVER }} ... {{ end }}.
    const outside = template.replace(/\{\{ if \.Env\.STUN_SERVER \}\}[\s\S]*?\{\{ end \}\}/g, '');
    expect(outside).not.toMatch(/StunServer"|bean="stun"/);
  });

  // Finding T1 (test1, rc.2): the hosts' STUN requests to our TURN load balancer were rejected (allowedIngressCidrs).
  test('LiveKit asks no STUN server for its address (node IP from the metadata) and hands its clients only the public fallback, with or without TURN hosts', () => {
    expect(liveKitStun(build().md)).toEqual(Array(3).fill([PUBLIC_STUN]));
    expect(liveKitStun(build((r) => { r.turn.hosts = 0; }).md)).toEqual(Array(3).fill([PUBLIC_STUN]));
    for (const [, r] of ofType(build().md, 'AWS::ECS::TaskDefinition').filter(([, t]) => t.Properties.Family.includes('-base-'))) {
      const livekit = r.Properties.ContainerDefinitions.find((c: any) => c.Name === 'livekit');
      expect([livekit.EntryPoint, livekit.Command]).toEqual([LIVEKIT_ENTRY_POINT, ['--config', '/etc/livekit/livekit.yaml']]);
    }
  });

  /**
   * LIVEKIT_START under sh with shell functions in place of busybox nc and wget and of /livekit-server (functions come
   * before PATH, so no metadata service and no network is reached; `exec` cannot run a function and is dropped here).
   */
  describe('LIVEKIT_START: the public IPv4 from IMDSv2 as --node-ip, or no start', () => {
    const standIns = [
      'nc() { cat > /dev/null; [ -n "$FAKE_TOKEN" ] || return 1; printf \'HTTP/1.0 200 OK\\r\\n\\r\\n%s\' "$FAKE_TOKEN"; }',
      'wget() { [ -n "$FAKE_TOKEN" ] && [ "$7" = "X-aws-ec2-metadata-token: $FAKE_TOKEN" ] || return 1; printf \'%s\' "$FAKE_IP"; }',
      'livekit_server() { printf \'%s\\n\' "$@"; }',
    ].join('\n');
    const script = LIVEKIT_START.replace('exec /livekit-server', 'livekit_server');
    const run = (env: Record<string, string>) => spawnSync('sh', ['-c', `${standIns}\n${script}`, 'livekit', '--config', '/etc/livekit/livekit.yaml'],
      { env: { PATH: '/usr/bin:/bin', FAKE_TOKEN: '', FAKE_IP: '', ...env }, encoding: 'utf8', timeout: 10_000 });

    test('with the metadata: /livekit-server gets --node-ip <public IPv4> before the command, unchanged', () => {
      expect(script).not.toBe(LIVEKIT_START);
      const r = run({ FAKE_TOKEN: 'AQAEAtoken==', FAKE_IP: '203.0.113.10' });
      expect([r.status, r.stderr, r.stdout.split('\n')]).toEqual([0, '', ['--node-ip', '203.0.113.10', '--config', '/etc/livekit/livekit.yaml', '']]);
      expect(LIVEKIT_START.split('\n').slice(0, 2)).toEqual([...PUBLIC_IPV4_FROM_METADATA]);
      expect(COTURN_START.split('\n').slice(0, 2)).toEqual([...PUBLIC_IPV4_FROM_METADATA]);
    });

    test.each([
      ['no token (metadata unreachable)', { FAKE_TOKEN: '', FAKE_IP: '203.0.113.10' }],
      ['no public IPv4 (wget fails)', { FAKE_TOKEN: 't', FAKE_IP: '' }],
      ['an answer that is no IPv4', { FAKE_TOKEN: 't', FAKE_IP: '<html>404</html>' }],
      ['two lines', { FAKE_TOKEN: 't', FAKE_IP: '203.0.113.10\n198.51.100.1' }],
      ['three parts', { FAKE_TOKEN: 't', FAKE_IP: '203.0.113' }],
      // The whole answer must be one address (grep -x, landing RC5, reviewer's mutant M5): digits and dots alone pass the case.
      ['five parts', { FAKE_TOKEN: 't', FAKE_IP: '1.2.3.4.5' }],
      ['a part of four digits', { FAKE_TOKEN: 't', FAKE_IP: '1203.0.113.10' }],
    ])('%s: exit 1 with its reason, LiveKit never starts', (_, env) => {
      const r = run(env);
      expect([r.status, r.stdout, r.stderr.trim()]).toEqual([1, '', 'livekit: no public IPv4 from the instance metadata (IMDSv2), not starting']);
    });
  });

  test('no synthesized template, no user data and no host file names Google', () => {
    const { templates } = build();
    for (const t of Object.values(templates)) {
      expect(JSON.stringify(t)).not.toMatch(/google/i);
      for (const [, lt] of ofType(t, 'AWS::EC2::LaunchTemplate')) expect(decode(lt.Properties.LaunchTemplateData.UserData)).not.toMatch(/google/i);
    }
    for (const f of fs.readdirSync(HOST_ASSETS)) expect(fs.readFileSync(path.join(HOST_ASSETS, f), 'utf8')).not.toMatch(/google/i);
    expect(PUBLIC_STUN).not.toMatch(/google/i);
  });
});

describe('turn: config', () => {
  test('relay ports in order, at 49152 or above; an arm64 TURN instance type is refused', () => {
    expect(() => build((r) => { r.turn.relayPorts = { from: 50000, to: 49999 }; })).toThrow(/turn\.relayPorts\.to must not be below turn\.relayPorts\.from/);
    expect(() => build((r) => { r.turn.relayPorts = { from: 40000, to: 40010 }; })).toThrow(/turn\.relayPorts\.from/);
    expect(() => build((r) => { r.turn.instanceType = 't4g.small'; })).toThrow(/turn\.instanceType t4g\.small is an arm64/);
    expect(() => build((r) => { delete r.turn.label; })).toThrow(/turn\.label is missing/);
  });

  test('cidrRange', () => {
    expect(cidrRange('10.20.0.0/16')).toBe('10.20.0.0-10.20.255.255');
    expect(cidrRange('0.0.0.0/8')).toBe('0.0.0.0-0.255.255.255');
    expect(cidrRange('240.0.0.0/4')).toBe('240.0.0.0-255.255.255.255');
    expect(cidrRange('192.0.2.7/32')).toBe('192.0.2.7-192.0.2.7');
  });
});
