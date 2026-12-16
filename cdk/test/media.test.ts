import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp, DEPENDS_ON } from '../lib/app';
import { ContainerName, HOST_ASSETS, loadHostLayout, LOOPBACK, USER_DATA_HEADROOM, USER_DATA_LIMIT } from '../lib/bbb-host';
import { spawnSync } from 'node:child_process';
import { BASE_LISTENERS, CONTAINER_IMAGES, LIVEKIT_ENTRY_POINT, RECORDINGS_ENTRY_POINT, RECORDINGS_START, SLOT_AMI, START_WAIT, START_WAIT_ENTRY_POINT, START_WAIT_SECONDS, TASKS } from '../lib/bbb-slot-generation';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { loadGenerationsLock } from '../lib/generation-lock';
import { RegistryStack } from '../lib/registry-stack';
import { HOST_IMAGE_KEYS, ImageLock, loadImageLock, lockEntries, parseRef, REPO_ROOT } from '../lib/upstream-image';

/** The BigBlueButton slot generation, asserted on the synthesized templates.
 *  The warm pools of the first bbb.warmPool slots, their warm-up hook, detailed monitoring.
 *  owner-order: 2026-11-10 (scale-out, warm pool and CPU signal)
 *  Two generations side by side (bbb.retiring), the template size at the schema maximum.
 *  owner-order: 2026-11-13 (two generations side by side, max 8 hosts per generation; answered by the owner) */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });

/** The generations these tests build besides the lock's (parseConfig accepts only generations of the lock it is given). */
const GENERATIONS = [...Object.keys(loadGenerationsLock()), 'g2', 'g12'];
/**
 * The image lock of these tests. g1 runs its set of generations.lock.json (SET); g2 a second set
 * (bbb-test: another bbb-web digest, alpine from another repository), as a new BigBlueButton version would; g12 runs SET;
 * a third set (bbb-other) belongs to g3, which no config here deploys.
 */
const BASE_LOCK = loadImageLock();
const SET = BASE_LOCK.generations.g1;
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const variant = (changes: Record<string, string>) => ({ ...BASE_LOCK.sets[SET], images: { ...BASE_LOCK.sets[SET].images,
  ...Object.fromEntries(Object.entries(changes).map(([k, ref]) => [k, { ...BASE_LOCK.sets[SET].images[k as 'alpine'], ref }])) } });
const IMAGE_LOCK: ImageLock = {
  ...BASE_LOCK,
  sets: {
    ...BASE_LOCK.sets,
    'bbb-test': variant({ 'bbb-web': `alangecker/bbb-docker-web:v4.0.3@${digest('b')}`, alpine: `example/other-alpine:1.0@${digest('c')}` }),
    'bbb-other': variant({ postgres: `postgres:17-alpine@${digest('d')}` }),
  },
  generations: { ...BASE_LOCK.generations, g2: 'bbb-test', g3: 'bbb-other', g12: SET },
};

function build(change: (raw: Record<string, any>) => void = () => undefined) {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const config = parseConfig(stage, raw, GENERATIONS);
  const stacks = buildApp(newApp(), config, { imageLock: IMAGE_LOCK });
  const templates = Object.fromEntries(Object.entries(stacks).map(([layer, s]) => [layer, Template.fromStack(s).toJSON()]));
  return { config, stacks, templates, md: templates.Media };
}

type Resource = { Type: string; Properties: any; UpdatePolicy?: unknown };
/** Resources of one type, without TURN's (logical ids Turn*, cdk/test/turn.test.ts), the generation guard's
 * (GenerationGuard*, cdk/test/generation-guard.test.ts) and the stored default.pdf's (DefaultPresentation*,
 * cdk/test/default-presentation.test.ts): these tests are about the slots. */
const ofType = (t: any, type: string): [string, Resource][] => Object.entries(t.Resources as Record<string, Resource>).filter(([id, r]) => r.Type === type && !id.startsWith('Turn') && !id.startsWith('GenerationGuard') && !id.startsWith('DefaultPresentation'));
const props = (t: any, type: string) => ofType(t, type).map(([, r]) => r.Properties);
const tag = (r: any, key: string) => (r.Tags ?? []).find((x: any) => x.Key === key)?.Value;
const decode = (userData: string) => zlib.gunzipSync(Buffer.from(userData, 'base64')).toString('utf8');
const slots = ['g1-1', 'g1-2', 'g1-3'];

describe('media: slots of generation g1', () => {
  const { md, templates, config } = build();
  const groups = ofType(md, 'AWS::AutoScaling::AutoScalingGroup');
  const lts = Object.fromEntries(ofType(md, 'AWS::EC2::LaunchTemplate'));
  const tgs = Object.fromEntries(ofType(md, 'AWS::ElasticLoadBalancingV2::TargetGroup'));

  test('one Auto Scaling group per slot: 0 to 1 instance, no desired capacity, EC2 health only, no UpdatePolicy', () => {
    expect(groups.map(([, g]) => tag(g.Properties, 'bbb:slot')).sort()).toEqual(slots);
    for (const [, g] of groups) {
      expect(g.Properties).toMatchObject({ MinSize: '0', MaxSize: '1', HealthCheckType: 'EC2' });
      expect(g.Properties.DesiredCapacity).toBeUndefined();
      expect(g.UpdatePolicy).toBeUndefined();
    }
    for (const t of Object.values(templates)) {
      for (const [id, r] of Object.entries(t.Resources as Record<string, Resource>)) if (!id.startsWith('TurnAutoScalingGroup')) expect([id, r.UpdatePolicy]).toEqual([id, undefined]);
    }
  });

  test('each slot in one subnet, odd slots in the first zone and even slots in the second', () => {
    const subnet = (slot: string) => groups.find(([, g]) => tag(g.Properties, 'bbb:slot') === slot)![1].Properties.VPCZoneIdentifier;
    for (const s of slots) expect(subnet(s)).toHaveLength(1);
    expect(subnet('g1-1')).toEqual(subnet('g1-3'));
    expect(subnet('g1-1')).not.toEqual(subnet('g1-2'));
    expect(JSON.stringify(subnet('g1-1'))).toMatch(/Subnet1/);
    expect(JSON.stringify(subnet('g1-2'))).toMatch(/Subnet2/);
  });

  test('a termination hook on every group: the scaler holds a host with meetings for up to an hour per heartbeat; the warm-up hook only where a warm pool is', () => {
    const drain = { LifecycleHookName: 'bbb-drain', LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING', HeartbeatTimeout: 3600, DefaultResult: 'ABANDON' };
    const warmUp = { LifecycleHookName: 'bbb-warm-up', LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING', HeartbeatTimeout: 60, DefaultResult: 'CONTINUE' };
    expect(config.bbb.warmPool).toBe(1);
    expect(Object.fromEntries(groups.map(([, g]) => [tag(g.Properties, 'bbb:slot'), g.Properties.LifecycleHookSpecificationList])))
      .toEqual({ 'g1-1': [drain, warmUp], 'g1-2': [drain], 'g1-3': [drain] });
  });

  test('a warm pool for the first bbb.warmPool slots only: Stopped, one instance at desired 0 and none next to a running host, no reuse on scale-in', () => {
    const pools = (t: any) => ofType(t, 'AWS::AutoScaling::WarmPool').map(([, r]) => r.Properties);
    const slotOfGroup = (t: any, ref: string) => tag(t.Resources[ref].Properties, 'bbb:slot');
    expect(pools(md)).toEqual([{ AutoScalingGroupName: { Ref: groups.find(([, g]) => tag(g.Properties, 'bbb:slot') === 'g1-1')![0] }, PoolState: 'Stopped', MinSize: 0, MaxGroupPreparedCapacity: 1 }]);
    for (const [warmPool, want] of [[0, []], [2, ['g1-1', 'g1-2']], [3, slots]] as const) {
      const other = build((r) => { r.bbb.warmPool = warmPool; }).md;
      expect(pools(other).map((p) => slotOfGroup(other, p.AutoScalingGroupName.Ref))).toEqual(want);
      const hooks = ofType(other, 'AWS::AutoScaling::AutoScalingGroup').filter(([, g]) => g.Properties.LifecycleHookSpecificationList.some((h: any) => h.LifecycleHookName === 'bbb-warm-up'));
      expect(hooks.map(([, g]) => tag(g.Properties, 'bbb:slot')).sort()).toEqual([...want]);
    }
    // The first two slots lie in the two zones: with warmPool 2 each zone has a warm slot.
    const two = build((r) => { r.bbb.warmPool = 2; }).md;
    const zones = pools(two).map((p) => JSON.stringify(two.Resources[p.AutoScalingGroupName.Ref].Properties.VPCZoneIdentifier));
    expect(new Set(zones).size).toBe(2);
  });

  test('nothing scales BigBlueButton but the scaler: no scaling policy, scheduled action, scalable target or capacity provider', () => {
    for (const t of Object.values(templates)) {
      const types = Object.values(t.Resources as Record<string, Resource>).map((r) => r.Type);
      for (const forbidden of ['AWS::AutoScaling::ScalingPolicy', 'AWS::AutoScaling::ScheduledAction', 'AWS::ApplicationAutoScaling::ScalableTarget', 'AWS::ApplicationAutoScaling::ScalingPolicy', 'AWS::ECS::CapacityProvider']) {
        expect(types).not.toContain(forbidden);
      }
    }
  });

  test('launch template: ECS-optimized AL2023 by SSM, IMDSv2 only, detailed monitoring, encrypted gp3 root of 130 GiB, public IPv4, host group', () => {
    for (const [, g] of groups) {
      const lt = lts[g.Properties.LaunchTemplate.LaunchTemplateId.Ref].Properties.LaunchTemplateData;
      expect(g.Properties.LaunchTemplate.Version).toEqual({ 'Fn::GetAtt': [g.Properties.LaunchTemplate.LaunchTemplateId.Ref, 'LatestVersionNumber'] });
      expect(lt.ImageId).toBe(SLOT_AMI);
      expect(lt.ImageId).toMatch(/^resolve:ssm:\/aws\/service\/ecs\/optimized-ami\/amazon-linux-2023\//);
      expect(lt.InstanceType).toBe(config.bbb.instanceType);
      expect(lt.MetadataOptions).toEqual({ HttpEndpoint: 'enabled', HttpTokens: 'required', HttpPutResponseHopLimit: 1 });
      // Detailed monitoring: the scaler's CPU signal reads 1-minute CPUUtilization.
      expect(lt.Monitoring).toEqual({ Enabled: true });
      expect(lt.BlockDeviceMappings).toEqual([{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 130, VolumeType: 'gp3', Encrypted: true, DeleteOnTermination: true } }]);
      expect(lt.NetworkInterfaces).toEqual([{ DeviceIndex: 0, AssociatePublicIpAddress: true, DeleteOnTermination: true, Groups: [{ 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Network:.*BbbHostSecurityGroup/) }] }]);
      expect(lt.KeyName).toBeUndefined();
    }
  });

  test('user data: our cloud-config with the slot attribute, gzip and base64, well below the 16 KB EC2 allows', () => {
    const lock = require('../../images.lock.json');
    for (const [, g] of groups) {
      const slot = tag(g.Properties, 'bbb:slot');
      const userData = lts[g.Properties.LaunchTemplate.LaunchTemplateId.Ref].Properties.LaunchTemplateData.UserData;
      expect(typeof userData).toBe('string');
      expect(userData.length).toBeLessThan(USER_DATA_LIMIT * USER_DATA_HEADROOM);
      const cloudConfig = decode(userData);
      expect(cloudConfig.startsWith('#cloud-config\n')).toBe(true);
      expect(cloudConfig).toContain('ECS_CLUSTER=bbb-example\n');
      expect(cloudConfig).toContain(`ECS_INSTANCE_ATTRIBUTES={"bbb-slot":"${slot}"}\n`);
      expect(cloudConfig).toContain('ECS_ENABLE_TASK_IAM_ROLE_NETWORK_HOST=true\n');
      expect(cloudConfig).toContain('ECS_WARM_POOLS_CHECK=true\n');
      for (const f of loadHostLayout().files) expect(cloudConfig).toContain(`  - path: ${f.host}\n`);
      // The upstream post-publish hook, byte for byte the pinned file.
      const line = cloudConfig.split('\n').find((l, i, all) => all[i - 2] === '  - path: /etc/bbb/recordings/scalelite_post_publish.rb')!;
      const hook = JSON.parse(line.replace(/^ {4}content: /, ''));
      expect(createHash('sha256').update(hook).digest('hex')).toBe(lock.files['scalelite-post-publish'].sha256);
      expect(cloudConfig).not.toMatch(/resolve:secretsmanager|SECRET=|PASSWORD=/);
    }
  });

  test('two target groups per slot, one per ALB: HTTPS to Caddy on 8443, health through nginx to bbb-web, 30 s deregistration', () => {
    const owners = new Map<string, string>();
    for (const [, g] of groups) {
      expect(g.Properties.TargetGroupARNs).toHaveLength(2);
      for (const ref of g.Properties.TargetGroupARNs) {
        expect(tgs[ref.Ref].Properties).toMatchObject({
          TargetType: 'instance', Protocol: 'HTTPS', Port: 8443,
          HealthCheckPath: '/bigbluebutton/api', HealthCheckProtocol: 'HTTPS', Matcher: { HttpCode: '200' },
          TargetGroupAttributes: expect.arrayContaining([{ Key: 'deregistration_delay.timeout_seconds', Value: '30' }]),
        });
      }
    }
    // A target group belongs to at most one load balancer (ELB quota): every group is forwarded to from one listener.
    for (const r of props(md, 'AWS::ElasticLoadBalancingV2::ListenerRule')) {
      const group = r.Actions[0].TargetGroupArn.Ref;
      expect(owners.has(group)).toBe(false);
      owners.set(group, r.ListenerArn['Fn::ImportValue']);
    }
    expect(owners.size).toBe(Object.keys(tgs).length);
  });

  test('a host rule gN-k.bbb.<domain> per slot on each Frontend HTTPS listener, public and internal, priority 100 x generation + k', () => {
    const rules = props(md, 'AWS::ElasticLoadBalancingV2::ListenerRule');
    const on = (listener: RegExp) => rules.filter((r) => listener.test(r.ListenerArn['Fn::ImportValue']))
      .map((r) => [r.Priority, r.Conditions[0].HostHeaderConfig.Values]);
    const expected = slots.map((s, i) => [101 + i, [`${s}.bbb.${config.domain}`]]);
    expect(on(/^Bbb-example-Frontend:ExportsOutputRefAlbHttps/)).toEqual(expected);
    expect(on(/^Bbb-example-Frontend:ExportsOutputRefInternalAlbHttps/)).toEqual(expected);
    expect(rules).toHaveLength(2 * slots.length);
    for (const r of rules) expect(r.Actions).toEqual([{ Type: 'forward', TargetGroupArn: { Ref: expect.stringMatching(/TargetGroup/) } }]);
  });

  test('the Frontend carries the wildcard certificate *.bbb.<domain> on both HTTPS listeners, one public wildcard alias, one private', () => {
    const fe = templates.Frontend;
    const wildcard = ofType(fe, 'AWS::CertificateManager::Certificate').find(([, r]) => r.Properties.DomainName === `*.bbb.${config.domain}`)!;
    expect(wildcard[1].Properties).toMatchObject({ ValidationMethod: 'DNS', DomainValidationOptions: [{ DomainName: `*.bbb.${config.domain}`, HostedZoneId: config.hostedZoneId }] });
    expect(props(fe, 'AWS::ElasticLoadBalancingV2::ListenerCertificate').map((c) => c.ListenerArn.Ref.replace(/Https.*/, ''))).toEqual(['Alb', 'InternalAlb']);
    for (const c of props(fe, 'AWS::ElasticLoadBalancingV2::ListenerCertificate')) expect(c.Certificates).toEqual([{ CertificateArn: { Ref: wildcard[0] } }]);
    const records = props(fe, 'AWS::Route53::RecordSet').filter((r) => r.Name === `*.bbb.${config.domain}.`);
    expect(records.map((r) => [r.Type, r.HostedZoneId.Ref ?? r.HostedZoneId, r.AliasTarget.HostedZoneId['Fn::GetAtt'][0]])).toEqual([
      ['A', config.hostedZoneId, expect.stringMatching(/^Alb/)],
      ['A', expect.stringMatching(/^PrivateZoneBbbHosts/), expect.stringMatching(/^InternalAlb/)],
    ]);
    expect(DEPENDS_ON.Media).toContain('Frontend');
  });
});

describe('media: tasks and services', () => {
  const { md, templates, stacks } = build();
  const taskDefs = ofType(md, 'AWS::ECS::TaskDefinition');
  const services = props(md, 'AWS::ECS::Service');
  const family = (id: string) => taskDefs.find(([i]) => i === id)![1].Properties.Family as string;
  const defs = (kind: 'base' | 'meet') => taskDefs.filter(([, r]) => r.Properties.Family.startsWith(`bbb-example-${kind}-`)).map(([, r]) => r.Properties);
  const allContainers = Object.values(templates).flatMap((t) => props(t, 'AWS::ECS::TaskDefinition').flatMap((d) => d.ContainerDefinitions as any[]));

  test('two task definitions per slot, both in host network mode, at most 10 containers each', () => {
    expect(taskDefs.map(([, r]) => r.Properties.Family).sort()).toEqual(['base', 'meet'].flatMap((k) => slots.map((s) => `bbb-example-${k}-${s}`)).sort());
    for (const [, r] of taskDefs) {
      expect(r.Properties).toMatchObject({ NetworkMode: 'host', RequiresCompatibilities: ['EC2'] });
      expect(r.Properties.ContainerDefinitions.length).toBeLessThanOrEqual(10);
    }
    for (const d of defs('base')) expect(d.ContainerDefinitions.map((c: any) => c.Name)).toEqual([...TASKS.base]);
    for (const d of defs('meet')) expect(d.ContainerDefinitions.map((c: any) => c.Name)).toEqual([...TASKS.meet]);
  });

  test('every BigBlueButton service is a DAEMON on its own slot only, deployment 100/0', () => {
    expect(services).toHaveLength(6);
    for (const s of services) {
      const slot = family(s.TaskDefinition.Ref).replace(/^bbb-example-(base|meet)-/, '');
      expect(s).toMatchObject({ SchedulingStrategy: 'DAEMON', LaunchType: 'EC2', DeploymentConfiguration: { MaximumPercent: 100, MinimumHealthyPercent: 0 } });
      expect(s.PlacementConstraints).toEqual([{ Type: 'memberOf', Expression: `attribute:bbb-slot == ${slot}` }]);
      expect(s.DesiredCount).toBeUndefined();
      expect(tag(s, 'bbb:slot')).toBe(slot);
    }
  });

  test('the init container: ip addr replace with NET_ADMIN only, not essential; every other container waits for its success and restarts in place', () => {
    for (const [, r] of taskDefs) {
      const [init, ...rest] = r.Properties.ContainerDefinitions;
      expect(init).toMatchObject({ Name: 'init-lo', Essential: false, Command: ['ip', 'addr', 'replace', LOOPBACK.cidr, 'dev', 'lo'] });
      expect(init.LinuxParameters.Capabilities).toEqual({ Add: ['NET_ADMIN'], Drop: ['ALL'] });
      expect(init.RestartPolicy).toBeUndefined();
      for (const c of rest.filter((x: any) => x.Name !== 'wait-for-base' && x.Name !== 'default-presentation')) {
        expect(c.Essential).toBe(true);
        expect(c.DependsOn).toEqual(expect.arrayContaining([{ ContainerName: 'init-lo', Condition: 'SUCCESS' }]));
        expect(c.RestartPolicy).toEqual({ Enabled: true, RestartAttemptPeriod: 60 });
        expect(c.LinuxParameters.Capabilities?.Add ?? []).not.toContain('NET_ADMIN');
        // No raw sockets in the host's network namespace.
        expect([c.Name, c.LinuxParameters.Capabilities.Drop]).toEqual([c.Name, ['NET_RAW']]);
        expect(c.Privileged).toBeUndefined();
      }
    }
  });

  test('the meet task starts its services only after the start wait saw the base task\'s redis and postgres', () => {
    expect(BASE_LISTENERS).toEqual([[LOOPBACK.redis, 6379], [LOOPBACK.postgres, 5432]]);
    for (const d of defs('base')) expect(d.ContainerDefinitions.map((c: any) => c.Name)).not.toContain('wait-for-base');
    for (const d of defs('meet')) {
      const [init, wait, ...services] = d.ContainerDefinitions;
      expect(init.Name).toBe('init-lo');
      expect(wait).toMatchObject({ Name: 'wait-for-base', Essential: false, ReadonlyRootFilesystem: true, EntryPoint: START_WAIT_ENTRY_POINT,
        DependsOn: [{ ContainerName: 'init-lo', Condition: 'SUCCESS' }], LinuxParameters: { Capabilities: { Drop: ['ALL'] }, InitProcessEnabled: false } });
      expect([wait.RestartPolicy, wait.LinuxParameters.Capabilities.Add]).toEqual([undefined, undefined]);
      // The same alpine image as init-lo: busybox sh, nc -z and date (read on the pinned digest).
      expect(CONTAINER_IMAGES['wait-for-base']).toBe(CONTAINER_IMAGES['init-lo']);
      // The last one is the one-off default-presentation (cdk/test/default-presentation.test.ts).
      expect(services.map((c: any) => c.Name).slice(-1)).toEqual(['default-presentation']);
      services.pop();
      expect(services).toHaveLength(6);
      for (const c of services) expect([c.Name, c.DependsOn]).toEqual([c.Name, expect.arrayContaining([{ ContainerName: 'wait-for-base', Condition: 'SUCCESS' }])]);
    }
  });

  /**
   * START_WAIT under sh with shell functions in place of busybox nc, date and sleep: nc accepts the listeners named in
   * $UP once $DOWN_CALLS probes have been refused, date moves a clock file on by 60 s per call. No network is reached.
   */
  describe('START_WAIT: exit 0 once redis and postgres accept connections, exit 1 at the limit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-wait-'));
    const clock = path.join(dir, 'clock');
    const calls = path.join(dir, 'calls');
    const standIns = [
      'nc() { echo "$*" >> "$CALLS"; n=$(wc -l < "$CALLS"); [ "$n" -gt "$DOWN_CALLS" ] || return 1; case " $UP " in *" $4:$5 "*) return 0;; esac; return 1; }',
      'date() { t=$(cat "$CLOCK"); echo $((t + 60)) > "$CLOCK"; echo "$t"; }',
      'sleep() { :; }',
    ].join('\n');
    const run = (up: string, downCalls = 0) => {
      fs.writeFileSync(clock, '1000');
      fs.writeFileSync(calls, '');
      const r = spawnSync('sh', ['-c', `${standIns}\n${START_WAIT}`],
        { env: { PATH: '/usr/bin:/bin', CLOCK: clock, CALLS: calls, UP: up, DOWN_CALLS: String(downCalls) }, encoding: 'utf8', timeout: 10_000 });
      return { status: r.status, stderr: r.stderr.trim(), calls: fs.readFileSync(calls, 'utf8').trim().split('\n') };
    };
    const both = BASE_LISTENERS.map(([h, p]) => `${h}:${p}`).join(' ');
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('both up: exit 0 after one probe of each', () => {
      expect(run(both)).toEqual({ status: 0, stderr: '', calls: BASE_LISTENERS.map(([h, p]) => `-z -w 1 ${h} ${p}`) });
    });
    test('up after two refused probes: it waits, then exit 0', () => {
      expect(run(both, 2)).toMatchObject({ status: 0, stderr: '' });
    });
    test.each([['nothing up', ''], ['only redis', `${LOOPBACK.redis}:6379`], ['only postgres', `${LOOPBACK.postgres}:5432`]])('%s: exit 1 with its reason at the limit', (_, up) => {
      const r = run(up);
      expect([r.status, r.stderr]).toEqual([1, `wait-for-base: redis or postgres of the base task not up after ${START_WAIT_SECONDS} s`]);
      // 60 s per date call from 1000: probes at 1060 and 1120, the limit at 1180, so three redis probes.
      expect(r.calls.filter((c) => c.includes(LOOPBACK.redis))).toHaveLength(START_WAIT_SECONDS / 60);
    });
  });

  test('no shell wrapper anywhere: no sh -c in an entry point, a command or a health check', () => {
    expect(allContainers.length).toBeGreaterThan(30);
    for (const c of allContainers) {
      const argv = [...(c.EntryPoint ?? []), ...(c.Command ?? [])];
      // The exceptions here: the meet task's start wait (its own tests above) and LiveKit's start (cdk/test/turn.test.ts).
      if (c.Name === 'wait-for-base') {
        expect([c.EntryPoint, c.Command]).toEqual([START_WAIT_ENTRY_POINT, undefined]);
        continue;
      }
      if (c.Name === 'livekit') {
        expect([c.EntryPoint, c.Command]).toEqual([LIVEKIT_ENTRY_POINT, ['--config', '/etc/livekit/livekit.yaml']]);
        continue;
      }
      if (c.Name === 'default-presentation') {
        expect([c.EntryPoint.slice(0, 2), c.Command]).toEqual([['/bin/sh', '-c'], undefined]);
        continue;
      }
      // Landing F15: the recordings container creates the watched directories first (its own test below).
      if (c.Name === 'recordings') {
        expect([c.EntryPoint, c.Command]).toEqual([RECORDINGS_ENTRY_POINT, undefined]);
        continue;
      }
      for (const [i, a] of argv.entries()) {
        expect(/(^|\/)(ba|da)?sh$/.test(a) && argv[i + 1] === '-c').toBe(false);
      }
      expect(c.HealthCheck?.Command?.[0] ?? 'CMD').toBe('CMD');
    }
  });

  test('every image comes from registry.image, by digest from this account\'s ECR', () => {
    const registry = stacks.Registry as RegistryStack;
    const media = stacks.Media as Stack;
    for (const [, r] of taskDefs) {
      for (const c of r.Properties.ContainerDefinitions) {
        expect(c.Image).toEqual(media.resolve(registry.image(CONTAINER_IMAGES[c.Name as ContainerName], SET)));
        expect(JSON.stringify(c.Image)).toMatch(/\.dkr\.ecr\..*@sha256:[0-9a-f]{64}/);
      }
    }
  });

  test('Valkey and PostgreSQL listen only on their addresses on lo; LiveKit gets SYS_NICE and SYS_RESOURCE', () => {
    for (const d of defs('base')) {
      const c = (n: string) => d.ContainerDefinitions.find((x: any) => x.Name === n);
      expect(c('redis').Command.slice(0, 5)).toEqual(['valkey-server', '--bind', LOOPBACK.redis, '--protected-mode', 'no']);
      // Landing F13 (PE2d-F10): no statement text after an error. Landing F16 (PE2f-N1): no DETAIL, HINT, QUERY or CONTEXT.
      expect(c('postgres').Command).toEqual(['postgres', '-c', `listen_addresses=${LOOPBACK.postgres}`, '-c', 'log_min_error_statement=panic', '-c', 'log_error_verbosity=terse']);
      expect(c('livekit').LinuxParameters.Capabilities.Add).toEqual(['SYS_NICE', 'SYS_RESOURCE']);
      expect(c('livekit').Command).toEqual(['--config', '/etc/livekit/livekit.yaml']);
    }
  });

  test('the bus is Valkey 8.1 of the lock, with AOF in /data on the host path /var/lib/bbb/redis, mounted into it alone (landing S1-02)', () => {
    const { ref } = BASE_LOCK.sets[SET].images[CONTAINER_IMAGES.redis];
    expect(ref).toMatch(/^valkey\/valkey:8\.1-alpine@sha256:[0-9a-f]{64}$/);
    const registry = stacks.Registry as RegistryStack;
    const media = stacks.Media as Stack;
    for (const d of defs('base')) {
      const c = d.ContainerDefinitions.find((x: any) => x.Name === 'redis');
      expect(c.Image).toEqual(media.resolve(registry.image('redis', SET)));
      expect(JSON.stringify(c.Image)).toContain(`valkey/valkey@${parseRef(ref).digest}`);
      expect(c.Command).toEqual(['valkey-server', '--bind', LOOPBACK.redis, '--protected-mode', 'no', '--dir', '/data', '--appendonly', 'yes']);
      expect(c.HealthCheck.Command).toEqual(['CMD', 'valkey-cli', '-h', LOOPBACK.redis, 'ping']);
      const volume = (name: string) => d.Volumes.find((v: any) => v.Name === name)?.Host?.SourcePath;
      expect(c.MountPoints.map((m: any) => [volume(m.SourceVolume), m.ContainerPath, m.ReadOnly])).toEqual([['/var/lib/bbb/redis', '/data', false]]);
      expect(c.Command[c.Command.indexOf('--dir') + 1]).toBe(c.MountPoints[0].ContainerPath);
      // No User: the image's entry point hands /data to valkey only when it starts as root (V-S1-02, v5: user 999
      // leaves the new host directory root-owned, and Valkey stops with "Can't open or create append-only dir").
      expect(c.User).toBeUndefined();
    }
    for (const [, r] of taskDefs) {
      const own = r.Properties.Volumes.filter((v: any) => v.Host?.SourcePath === '/var/lib/bbb/redis').map((v: any) => v.Name);
      const users = r.Properties.ContainerDefinitions.filter((c: any) => (c.MountPoints ?? []).some((m: any) => own.includes(m.SourceVolume))).map((c: any) => c.Name);
      expect(users).toEqual(r.Properties.Family.includes('-base-') ? ['redis'] : []);
    }
  });

  test('DOMAIN is the slot\'s fixed name in bbb-web, akka-apps and the recording chain', () => {
    for (const [, r] of taskDefs) {
      const slot = r.Properties.Family.replace(/^bbb-example-(base|meet)-/, '');
      const domains = r.Properties.ContainerDefinitions.flatMap((c: any) => (c.Environment ?? []).filter((e: any) => e.Name === 'DOMAIN').map((e: any) => [c.Name, e.Value]));
      expect(domains).toEqual(r.Properties.Family.includes('-base-') ? [['recordings', `${slot}.bbb.conference.example.com`]]
        : [['bbb-web', `${slot}.bbb.conference.example.com`], ['apps-akka', `${slot}.bbb.conference.example.com`]]);
    }
  });

  // Landing RC2A, finding D6: MeetingService (analytics lines with ids and names) and BaseUrlRedirectValidator (each
  // callback URL, Greenlight's meeting-end token among them) joined the four loggers of landing FIX6; landing RC3, D6:
  // CallbackUrlService (its callback_success line per meeting end with that token); landing RC5, D16:
  // DocumentConversionServiceImp and PresentationFileProcessor (presentation_conversion_* lines with the authzToken);
  // landing E12c, PROOF-C1 Nr. 2: PasswordValidator ("Validating password [<value>]" at create and join).
  test('bbb-web logs no API checksum, query string, session token, callback token, upload authorisation, meeting password or analytics line: its ten loggers that do, at WARN through SPRING_APPLICATION_JSON', () => {
    for (const d of defs('meet')) {
      const env = d.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web').Environment.find((e: any) => e.Name === 'SPRING_APPLICATION_JSON');
      expect(env.Value).toBe('{"logging":{"level":{"org.bigbluebutton.api.MeetingService":"WARN","org.bigbluebutton.api.ParamsProcessorUtil":"WARN",'
        + '"org.bigbluebutton.api.model.validator.GetChecksumValidator":"WARN","org.bigbluebutton.api.model.validator.PasswordValidator":"WARN",'
        + '"org.bigbluebutton.api.service.ValidationService":"WARN",'
        + '"org.bigbluebutton.api.service.impl.BaseUrlRedirectValidator":"WARN","org.bigbluebutton.presentation.DocumentConversionServiceImp":"WARN",'
        + '"org.bigbluebutton.presentation.imp.PresentationFileProcessor":"WARN","org.bigbluebutton.web.controllers.ApiController":"WARN",'
        + '"org.bigbluebutton.web.services.callback.CallbackUrlService":"WARN"}}}');
    }
  });

  test('bbb-web: a soft limit of 1024 MiB above its fixed 384 MiB heap and the 723 MiB measured on test1, no hard limit', () => {
    for (const d of defs('meet')) {
      const web = d.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web');
      expect([web.MemoryReservation, web.Memory]).toEqual([1024, undefined]);
    }
  });

  test('apps-akka logs no authToken, sessionToken or LiveKit token: Pekko at WARNING through JAVA_OPTS; HTTP on 10.7.7.15 only (F8)', () => {
    for (const d of defs('meet')) {
      const env = d.ContainerDefinitions.find((c: any) => c.Name === 'apps-akka').Environment;
      expect(env.map((e: any) => e.Name)).toEqual(['DOMAIN', 'JAVA_OPTS']);
      expect(env[1].Value).toBe(`-Dpekko.loglevel=WARNING -Dhttp.interface=${LOOPBACK.appsAkka}`);
    }
  });

  // Landing F15 (stage proof PE2e, finding F2): rap_starter and rap_caption_inbox watch these directories with inotify
  // and end with ENOENT when bbb-web, which also creates them, has not started yet; supervisord then gives up (FATAL).
  test('the recordings container creates the directories its watchers need, then runs the image\'s entry point', () => {
    expect(RECORDINGS_ENTRY_POINT).toEqual(['/bin/sh', '-c', RECORDINGS_START, 'recordings']);
    expect(RECORDINGS_START.split('\n')).toEqual([
      'set -e',
      'mkdir -p /var/bigbluebutton/recording/status/ended /var/bigbluebutton/recording/status/archived /var/bigbluebutton/recording/status/recorded /var/bigbluebutton/captions/inbox',
      'exec /entrypoint.sh',
    ]);
    for (const d of defs('base')) {
      const c = d.ContainerDefinitions.find((x: any) => x.Name === 'recordings');
      expect([c.EntryPoint, c.Command]).toEqual([RECORDINGS_ENTRY_POINT, undefined]);
      // The directories are on the host path the image's /var/bigbluebutton comes from, writable, as bbb-web's.
      const volume = (d.Volumes as any[]).find((v) => v.Host?.SourcePath === '/var/lib/bbb/bigbluebutton').Name;
      expect(c.MountPoints.filter((m: any) => m.SourceVolume === volume)).toEqual([{ SourceVolume: volume, ContainerPath: '/var/bigbluebutton', ReadOnly: false }]);
    }
    // Run under a shell with the root moved into a temporary directory: every directory exists before the exec.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recordings-start-'));
    const script = RECORDINGS_START.replaceAll('/var/bigbluebutton/', `${root}/var/bigbluebutton/`).replace('exec /entrypoint.sh', 'exec find "$0" -mindepth 1 -type d');
    const run = spawnSync('/bin/sh', ['-c', script, root], { encoding: 'utf8' });
    expect([run.status, run.stdout.split('\n').filter(Boolean).map((p) => p.slice(root.length)).sort()]).toEqual([0, [
      '/var', '/var/bigbluebutton', '/var/bigbluebutton/captions', '/var/bigbluebutton/captions/inbox', '/var/bigbluebutton/recording',
      '/var/bigbluebutton/recording/status', '/var/bigbluebutton/recording/status/archived', '/var/bigbluebutton/recording/status/ended', '/var/bigbluebutton/recording/status/recorded',
    ]]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // regression: PE2f finding F2 (stage pe2, 2026-12-07): apps-akka's batch writer logged a failed statement with its
  // sessionToken when a slot ended under an open meeting. Landing F16: our logback.xml over the image's, that logger off.
  test('apps-akka reads our logback.xml: console at INFO, the logger of its database batch writer off', () => {
    const layout = loadHostLayout();
    const host = '/etc/bbb/akka.xml';
    const xml = fs.readFileSync(path.join(HOST_ASSETS, layout.files.find((f) => f.host === host)!.asset!), 'utf8');
    expect(xml).toContain(`<logger name='org.bigbluebutton.core.db.DatabaseConnection$' level='OFF'/>`);
    expect(xml).toContain(`<root level='INFO'><appender-ref ref='O'/></root>`);
    expect(xml).toContain(`<appender name='O' class='ch.qos.logback.core.ConsoleAppender'>`);
    // One logger element only: every other logger keeps the image's INFO through the root.
    expect(xml.match(/<logger /g)).toHaveLength(1);
    for (const d of defs('meet')) {
      const volume = (d.Volumes as any[]).find((v) => v.Host?.SourcePath === host).Name;
      const mounts = d.ContainerDefinitions.flatMap((c: any) => (c.MountPoints ?? []).filter((m: any) => m.SourceVolume === volume).map((m: any) => [c.Name, m.ContainerPath, m.ReadOnly]));
      expect(mounts).toEqual([['apps-akka', '/bbb-apps-akka/conf/logback.xml', true]]);
    }
  });

  test('graphql-middleware at FATAL writes no session token, export-annotations redacts the upload token', () => {
    const layout = loadHostLayout();
    const mountOf = (d: any, container: string, host: string) => {
      const volume = (d.Volumes as any[]).find((v) => v.Host?.SourcePath === host).Name;
      return d.ContainerDefinitions.find((c: any) => c.Name === container).MountPoints.filter((m: any) => m.SourceVolume === volume);
    };
    // Our override file: log_level FATAL (landing F15: the error lines carried the session token) and the addresses on lo, which it must name because it hides the image's own.
    const middleware = '/etc/bbb/graphql-middleware/bbb-graphql-middleware.yml';
    const yml = fs.readFileSync(path.join(HOST_ASSETS, layout.files.find((f) => f.host === middleware)!.asset!), 'utf8');
    expect(yml.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual([
      'log_level: FATAL',
      'server:', `  listen_host: ${LOOPBACK.graphqlMiddleware}`,
      'redis:', `  host: ${LOOPBACK.redis}`,
      'hasura:', `  url: ws://${LOOPBACK.nginx}:8185/v1/graphql`,
      'graphql-actions:', `  url: http://${LOOPBACK.graphqlActions}:8093`,
      'auth_hook:', `  url: http://${LOOPBACK.bbbWeb}:8090/bigbluebutton/connection/checkGraphqlAuthorization`,
      'session_vars_hook:', `  url: http://${LOOPBACK.appsAkka}:8901/userInfo`,
    ]);
    for (const d of defs('meet')) {
      expect(mountOf(d, 'graphql-middleware', middleware)).toEqual([expect.objectContaining({ ContainerPath: '/etc/bigbluebutton/bbb-graphql-middleware.yml', ReadOnly: true })]);
    }
    // The preload, mounted and named in NODE_OPTIONS; run here on a line as the image's logger writes it.
    const preload = '/etc/bbb/export-annotations/redact-upload-token.mjs';
    for (const d of defs('base')) {
      expect(mountOf(d, 'export-annotations', preload)).toEqual([expect.objectContaining({ ContainerPath: '/etc/bbb-preload/redact-upload-token.mjs', ReadOnly: true })]);
      expect(d.ContainerDefinitions.find((c: any) => c.Name === 'export-annotations').Environment).toEqual([{ Name: 'NODE_OPTIONS', Value: '--import=/etc/bbb-preload/redact-upload-token.mjs' }]);
    }
    const job = '{"jobId":"J1","presentationUploadToken":"PresUploadToken-abc","parentMeetingId":"M1"}';
    const run = spawnSync(process.execPath, [`--import=${path.join(HOST_ASSETS, layout.files.find((f) => f.host === preload)!.asset!)}`, '-e',
      `console.log('2026-11-17T00:00:00.000Z', 'INFO\\t', '[presAnn Master]', 'Received job', ${JSON.stringify(job)})`], { encoding: 'utf8' });
    expect(run.stdout).toBe('2026-11-17T00:00:00.000Z INFO\t [presAnn Master] Received job {"jobId":"J1","presentationUploadToken":"[redacted]","parentMeetingId":"M1"}\n');
  });

  test('no secret value in the templates: secrets only as ECS secrets imported from the Data stack', () => {
    for (const [, r] of taskDefs) {
      for (const c of r.Properties.ContainerDefinitions) {
        // One name looks secret and is not: the LiveKit key id ("bbb").
        const notSecret: Record<string, string> = { BBBRECORDER_LIVEKIT_APIKEY: 'bbb' };
        for (const e of c.Environment ?? []) {
          if (Object.hasOwn(notSecret, e.Name)) expect(e.Value).toBe(notSecret[e.Name]);
          else expect(e.Name).not.toMatch(/PASSWORD|SECRET|KEYS?$|TOKEN/);
        }
        // The one secret of this stack: the stored default.pdf, no credential (cdk/test/default-presentation.test.ts).
        for (const s of c.Secrets ?? []) expect(s.ValueFrom).toEqual(c.Name === 'default-presentation' ? { Ref: expect.stringMatching(/^DefaultPresentationSecret[0-9A-F]{8}$/) } : { 'Fn::ImportValue': expect.stringMatching(/^Bbb-example-Data:/) });
      }
    }
    const names = (n: string) => defs(n.startsWith('bbb-web') || n === 'apps-akka' ? 'meet' : 'base')[0].ContainerDefinitions.find((c: any) => c.Name === n).Secrets.map((s: any) => s.Name).sort();
    expect(names('bbb-web')).toEqual(['SHARED_SECRET', 'TURN_SECRET']);
    expect(names('livekit')).toEqual(['LIVEKIT_KEYS']);
    expect(names('postgres')).toEqual(['POSTGRES_PASSWORD']);
    expect(JSON.stringify(md)).not.toMatch(/"SecretString"|resolve:secretsmanager/);
    // The only outputs are the TURN NLB's and target groups' full names and the TURN group's name, which the Scaler
    // stack's alarms and dashboard import; nothing of a generation (a generation change must not wait on an export).
    expect(Object.values(md.Outputs ?? {}).map((o: any) => (o.Value.Ref ? `${o.Value.Ref}.Ref` : o.Value['Fn::GetAtt'].join('.'))).sort()).toEqual([
      expect.stringMatching(/^TurnAutoScalingGroup[0-9A-F]{8}\.Ref$/),
      expect.stringMatching(/^TurnLoadBalancer[0-9A-F]{8}\.LoadBalancerFullName$/),
      expect.stringMatching(/^TurnTcpTargets[0-9A-F]{8}\.TargetGroupFullName$/),
      expect.stringMatching(/^TurnUdpTargets[0-9A-F]{8}\.TargetGroupFullName$/),
    ]);
  });

  test('host files are mounted where host-files.json says, read-only below /etc/bbb but the empty default.pdf the one-off default-presentation fills', () => {
    const layout = loadHostLayout();
    for (const [, r] of taskDefs) {
      const volumes = Object.fromEntries((r.Properties.Volumes as any[]).filter((v) => v.Host).map((v) => [v.Name, v.Host.SourcePath]));
      for (const c of r.Properties.ContainerDefinitions) {
        const expected = layout.mounts.filter((m) => m.containers.includes(c.Name)).map((m) => [m.host, m.path, m.readOnly === true]);
        const got = (c.MountPoints ?? []).filter((m: any) => volumes[m.SourceVolume]).map((m: any) => [volumes[m.SourceVolume], m.ContainerPath, m.ReadOnly]);
        expect(got).toEqual(expected);
        for (const [host, , readOnly] of got) if (host.startsWith('/etc/bbb/')) expect([c.Name, host, readOnly]).toEqual(c.Name === 'default-presentation' ? [c.Name, '/etc/bbb/nginx/default.pdf', false] : [c.Name, host, true]);
      }
    }
    expect(HOST_ASSETS).toBe(`${REPO_ROOT}/assets/bbb-host`);
  });

  test('nginx writes no access log and errors only at crit: one host file, at http level and in default.conf\'s server block', () => {
    const layout = loadHostLayout();
    const file = layout.files.find((f) => f.host === '/etc/bbb/nginx/no-access-log.nginx')!;
    expect(fs.readFileSync(path.join(HOST_ASSETS, file.asset!), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['access_log off;', 'error_log stderr crit;']);
    for (const d of defs('base')) {
      const volume = (d.Volumes as any[]).find((v) => v.Host?.SourcePath === file.host).Name;
      const nginx = d.ContainerDefinitions.find((c: any) => c.Name === 'nginx');
      expect(nginx.MountPoints.filter((m: any) => m.SourceVolume === volume)).toEqual([
        { SourceVolume: volume, ContainerPath: '/etc/nginx/conf.d/zz-no-access-log.conf', ReadOnly: true },
        { SourceVolume: volume, ContainerPath: '/etc/nginx/bbb/zz-no-access-log.nginx', ReadOnly: true },
      ]);
    }
  });

  test('awslogs never blocks a container of the slots or the Frontend: non-blocking, 25 MiB buffer', () => {
    for (const c of allContainers) expect([c.Name, c.LogConfiguration.Options.mode, c.LogConfiguration.Options['max-buffer-size']]).toEqual([c.Name, 'non-blocking', '26214400b']);
  });

  test('the recording chain mounts the spool access point with TLS and IAM; its task role may mount only that', () => {
    for (const d of defs('base')) {
      expect(d.Volumes).toEqual(expect.arrayContaining([{ Name: 'spool', EFSVolumeConfiguration: expect.objectContaining({ TransitEncryption: 'ENABLED', AuthorizationConfig: expect.objectContaining({ IAM: 'ENABLED' }) }) }]));
      expect(d.ContainerDefinitions.find((c: any) => c.Name === 'recordings').MountPoints).toEqual(expect.arrayContaining([{ SourceVolume: 'spool', ContainerPath: '/mnt/spool', ReadOnly: false }]));
    }
    const policies = props(md, 'AWS::IAM::Policy').flatMap((p) => p.PolicyDocument.Statement as any[]).filter((s) => JSON.stringify(s.Action).includes('elasticfilesystem'));
    expect(policies).toEqual([expect.objectContaining({ Action: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'], Condition: { StringEquals: { 'elasticfilesystem:AccessPointArn': expect.anything() } } })]);
  });

  test('tags: project, stage and owner everywhere, generation and slot on what belongs to a slot, also on what the group launches', () => {
    for (const [, g] of ofType(md, 'AWS::AutoScaling::AutoScalingGroup')) {
      const tags = Object.fromEntries(g.Properties.Tags.map((t: any) => [t.Key, t.PropagateAtLaunch]));
      expect(tags).toMatchObject({ project: true, stage: true, owner: true, 'bbb:generation': true, 'bbb:slot': true });
    }
    for (const [, lt] of ofType(md, 'AWS::EC2::LaunchTemplate')) {
      for (const spec of lt.Properties.LaunchTemplateData.TagSpecifications) {
        expect(spec.Tags.map((t: any) => t.Key).sort()).toEqual(['bbb:generation', 'bbb:slot', 'owner', 'project', 'stage']);
      }
    }
    for (const type of ['AWS::ECS::TaskDefinition', 'AWS::ECS::Service', 'AWS::ElasticLoadBalancingV2::TargetGroup', 'AWS::IAM::Role', 'AWS::Logs::LogGroup']) {
      for (const p of props(md, type)) for (const k of ['project', 'stage', 'owner', 'bbb:generation']) expect(tag(p, k)).toBeDefined();
    }
  });
});

describe('media: IAM and network of the hosts', () => {
  const { md, templates } = build();

  test('the instance role: only the ECS agent in this cluster, no managed policy, no image pull, no secrets', () => {
    const roles = ofType(md, 'AWS::IAM::Role').filter(([, r]) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('ec2.amazonaws.com'));
    expect(roles).toHaveLength(1);
    const role = roles[0][1].Properties;
    expect(role.ManagedPolicyArns).toBeUndefined();
    const actions = role.Policies.flatMap((p: any) => p.PolicyDocument.Statement.flatMap((s: any) => [s.Action].flat()));
    expect(actions.sort()).toEqual(['ec2:DescribeTags', 'ecs:DeregisterContainerInstance', 'ecs:DiscoverPollEndpoint', 'ecs:Poll', 'ecs:RegisterContainerInstance',
      'ecs:StartTelemetrySession', 'ecs:Submit*', 'ecs:TagResource', 'ecs:UpdateContainerInstancesState']);
    expect(props(md, 'AWS::IAM::Policy').filter((p) => p.Roles.some((r: any) => r.Ref === roles[0][0]))).toEqual([]);
  });

  test('with debugAccess the instance role gets Session Manager and the services ECS Exec', () => {
    const { md: debug } = build((r) => { r.debugAccess = true; });
    const role = ofType(debug, 'AWS::IAM::Role').find(([, r]) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('ec2.amazonaws.com'))![1].Properties;
    expect(JSON.stringify(role.ManagedPolicyArns)).toMatch(/AmazonSSMManagedInstanceCore/);
    for (const s of props(debug, 'AWS::ECS::Service')) expect(s.EnableExecuteCommand).toBe(true);
    for (const s of props(md, 'AWS::ECS::Service')) expect(s.EnableExecuteCommand).toBe(false);
  });

  test('the host security group admits TCP only from the two ALB groups and the probe group (8443) and UDP media only from allowedIngressCidrs; Media adds no rule', () => {
    const nw = templates.Network;
    const [hostId] = ofType(nw, 'AWS::EC2::SecurityGroup').find(([, r]) => r.Properties.GroupDescription === 'BigBlueButton hosts')!;
    const albIds = ofType(nw, 'AWS::EC2::SecurityGroup').filter(([, r]) => /^(Internal )?Application Load Balancer/.test(r.Properties.GroupDescription)).map(([id]) => id);
    expect(albIds).toHaveLength(2);
    const [probeId] = ofType(nw, 'AWS::EC2::SecurityGroup').find(([, r]) => r.Properties.GroupDescription.startsWith('Scaler probe function'))!;
    const inline = ofType(nw, 'AWS::EC2::SecurityGroup').find(([id]) => id === hostId)![1].Properties.SecurityGroupIngress ?? [];
    const separate = props(nw, 'AWS::EC2::SecurityGroupIngress').filter((r) => r.GroupId?.['Fn::GetAtt']?.[0] === hostId);
    const ingress = [...inline, ...separate];
    const tcp = ingress.filter((r: any) => r.IpProtocol === 'tcp');
    for (const rule of tcp) expect(rule).toMatchObject({ FromPort: 8443, ToPort: 8443 });
    expect(tcp.map((r: any) => r.SourceSecurityGroupId['Fn::GetAtt'][0]).sort()).toEqual([...albIds, probeId].sort());
    for (const rule of ingress.filter((r: any) => r.IpProtocol !== 'tcp')) expect(rule).toMatchObject({ IpProtocol: 'udp', FromPort: 16384, ToPort: 32768, CidrIp: expect.any(String) });
    expect(ingress.every((r: any) => ['tcp', 'udp'].includes(r.IpProtocol))).toBe(true);
    for (const type of ['AWS::EC2::SecurityGroup', 'AWS::EC2::SecurityGroupIngress', 'AWS::EC2::SecurityGroupEgress']) expect(ofType(md, type)).toEqual([]);
  });
});

describe('media: config', () => {
  test('recording off: no recording chain, no spool volume, no EFS right', () => {
    const { md } = build((r) => { r.bbb.recording = false; });
    const names = props(md, 'AWS::ECS::TaskDefinition').flatMap((d) => d.ContainerDefinitions.map((c: any) => c.Name));
    expect(names).not.toContain('recordings');
    expect(names).not.toContain('webrtc-recorder');
    expect(JSON.stringify(md)).not.toMatch(/elasticfilesystem|EFSVolumeConfiguration/);
    for (const d of props(md, 'AWS::ECS::TaskDefinition').filter((x) => x.Family.includes('-meet-'))) {
      expect(d.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web').Environment).toEqual(expect.arrayContaining([{ Name: 'ENABLE_RECORDING', Value: 'false' }]));
    }
  });

  test('maxHosts sets the number of slots; generation g12 gets its own names and rule priorities', () => {
    const { md } = build((r) => { r.bbb.maxHosts = 1; r.bbb.minHosts = 1; r.bbb.warmPool = 0; r.bbb.generation = 'g12'; r.scaler.minHostsSchedule.windows = []; });
    expect(ofType(md, 'AWS::AutoScaling::AutoScalingGroup')).toHaveLength(1);
    expect(props(md, 'AWS::ElasticLoadBalancingV2::ListenerRule').map((r) => [r.Priority, r.Conditions[0].HostHeaderConfig.Values[0]])).toEqual([[1201, 'g12-1.bbb.conference.example.com'], [1201, 'g12-1.bbb.conference.example.com']]);
    expect(props(md, 'AWS::ECS::TaskDefinition').map((d) => d.Family).sort()).toEqual(['bbb-example-base-g12-1', 'bbb-example-meet-g12-1']);
  });
});

describe('media: two generations side by side', () => {
  // A version change: g2 is bbb.generation, g1 drains with the recording value it was deployed with.
  const change = (r: Record<string, any>) => { r.bbb.generation = 'g2'; r.bbb.retiring = [{ generation: 'g1', recording: true }]; };
  const { md, templates } = build(change);
  const generationOf = (r: Resource) => tag(r.Properties, 'bbb:generation');
  const ownId = (id: string) => /^Generation(g\d+)/.exec(id)?.[1];

  test('every resource of a generation carries exactly its own generation tag, and both have the same resources', () => {
    const count: Record<string, number> = {};
    for (const [id, r] of Object.entries(md.Resources as Record<string, Resource>)) {
      const own = ownId(id);
      const tags = (r.Properties?.Tags ?? []).filter((t: any) => t.Key === 'bbb:generation').map((t: any) => t.Value);
      // A generation's resources live under its construct Generation-gN; nothing else carries a generation tag.
      expect([id, tags]).toEqual([id, own && r.Properties?.Tags ? [own] : []]);
      if (own) count[own] = (count[own] ?? 0) + 1;
    }
    expect(Object.keys(count).sort()).toEqual(['g1', 'g2']);
    expect(count.g1).toBe(count.g2);
    expect(ofType(md, 'AWS::AutoScaling::AutoScalingGroup').map(([, g]) => tag(g.Properties, 'bbb:slot')).sort()).toEqual(['g1-1', 'g1-2', 'g1-3', 'g2-1', 'g2-2', 'g2-3']);
  });

  test('host rules gN-k.bbb.<domain> on both ALBs with priorities 100 x N + k; the wildcard certificate *.bbb.<domain> covers every name', () => {
    const rules = props(md, 'AWS::ElasticLoadBalancingV2::ListenerRule').map((r) => [r.Priority, r.Conditions[0].HostHeaderConfig.Values[0]]);
    const want = ['g1-1', 'g1-2', 'g1-3', 'g2-1', 'g2-2', 'g2-3'].flatMap((slot) => {
      const [, n, k] = /^g(\d+)-(\d+)$/.exec(slot)!;
      return [[100 * Number(n) + Number(k), `${slot}.bbb.conference.example.com`], [100 * Number(n) + Number(k), `${slot}.bbb.conference.example.com`]];
    });
    expect(rules.sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual(want);
    const certificates = props(templates.Frontend, 'AWS::CertificateManager::Certificate').map((c) => c.DomainName);
    expect(certificates).toContain('*.bbb.conference.example.com');
    // A wildcard covers exactly one label: each slot name is one label below bbb.<domain>.
    for (const [, host] of rules) expect(host).toMatch(/^[a-z0-9-]+\.bbb\.conference\.example\.com$/);
  });

  test('each generation has its own instance role, profile, task and execution roles and log groups', () => {
    const roleGeneration = (ref: any) => generationOf(md.Resources[ref['Fn::GetAtt']?.[0] ?? ref.Ref]);
    const profiles = new Set<string>();
    for (const [, lt] of ofType(md, 'AWS::EC2::LaunchTemplate')) {
      const data = lt.Properties.LaunchTemplateData;
      const generation = data.TagSpecifications[0].Tags.find((t: any) => t.Key === 'bbb:generation').Value;
      const profile = data.IamInstanceProfile.Arn['Fn::GetAtt'][0];
      profiles.add(profile);
      expect([generation, md.Resources[profile].Properties.Roles.map((r: any) => generationOf(md.Resources[r.Ref]))]).toEqual([generation, [generation]]);
    }
    expect(profiles.size).toBe(2);
    for (const [, d] of ofType(md, 'AWS::ECS::TaskDefinition')) {
      const generation = generationOf(d);
      expect([generation, roleGeneration(d.Properties.TaskRoleArn), roleGeneration(d.Properties.ExecutionRoleArn)]).toEqual([generation, generation, generation]);
      const groups = d.Properties.ContainerDefinitions.map((c: any) => c.LogConfiguration.Options['awslogs-group'].Ref);
      for (const g of groups) expect([generation, ownId(g)]).toEqual([generation, generation]);
    }
  });

  test('a warm pool for the first bbb.warmPool slots of each generation', () => {
    const pooled = ofType(md, 'AWS::AutoScaling::WarmPool').map(([, p]) => tag(md.Resources[p.Properties.AutoScalingGroupName.Ref].Properties, 'bbb:slot'));
    expect(pooled.sort()).toEqual(['g1-1', 'g2-1']);
  });

  test('recording follows each generation: bbb.recording for the active one, its own entry for the one that drains', () => {
    const { md: off } = build((r) => { change(r); r.bbb.recording = false; });
    const of = (generation: string) => props(off, 'AWS::ECS::TaskDefinition').filter((d) => d.Tags.some((t: any) => t.Key === 'bbb:generation' && t.Value === generation));
    const recorder = (generation: string) => of(generation).some((d) => d.ContainerDefinitions.some((c: any) => c.Name === 'recordings'));
    const enabled = (generation: string) => of(generation).filter((d) => d.Family.includes('-meet-'))
      .map((d) => d.ContainerDefinitions.find((c: any) => c.Name === 'bbb-web').Environment.find((e: any) => e.Name === 'ENABLE_RECORDING').Value);
    expect([recorder('g1'), recorder('g2')]).toEqual([true, false]);
    expect([...new Set(enabled('g1')), ...new Set(enabled('g2'))]).toEqual(['true', 'false']);
  });

  // Each generation runs its own host image set.
  const digestsOf = (text: string) => new Set(text.match(/sha256:[0-9a-f]{64}/g) ?? []);
  const setDigests = (set: string) => new Set(HOST_IMAGE_KEYS.map((k) => parseRef(IMAGE_LOCK.sets[set].images[k].ref).digest));

  test('each generation\'s containers run the images of its own set: g1 those of its set, g2 those of the new one', () => {
    const registry = (build(change).stacks.Registry as RegistryStack);
    const sets: Record<string, string> = { g1: SET, g2: 'bbb-test' };
    const web: Record<string, string> = {};
    for (const [, d] of ofType(md, 'AWS::ECS::TaskDefinition')) {
      const generation = generationOf(d);
      for (const c of d.Properties.ContainerDefinitions) {
        expect([generation, c.Name, c.Image]).toEqual([generation, c.Name, Stack.of(registry).resolve(registry.image(CONTAINER_IMAGES[c.Name as ContainerName], sets[generation]))]);
        if (c.Name === 'bbb-web') web[generation] = JSON.stringify(c.Image);
      }
    }
    expect(web.g1).toContain(parseRef(IMAGE_LOCK.sets[SET].images['bbb-web'].ref).digest);
    expect(web.g2).toContain(digest('b'));
  });

  test('the Media stack names the digests of the active set, the retiring set and the shared images, and no third', () => {
    const found = digestsOf(JSON.stringify(md));
    const allowed = new Set([...setDigests(SET), ...setDigests('bbb-test'),
      ...lockEntries(IMAGE_LOCK).filter((e) => !e.set).map((e) => parseRef(e.entry.ref).digest)]);
    expect([...found].filter((d) => !allowed.has(d))).toEqual([]);
    for (const d of [digest('b'), digest('c'), parseRef(IMAGE_LOCK.sets[SET].images['bbb-web'].ref).digest]) expect(found).toContain(d);
    expect(found).not.toContain(digest('d'));
  });

  test('each generation\'s execution roles pull only from the repositories of its own set', () => {
    const pulls: Record<string, Set<string>> = {};
    for (const [, p] of ofType(md, 'AWS::IAM::Policy')) {
      const role = md.Resources[p.Properties.Roles[0].Ref];
      const generation = generationOf(role);
      for (const st of p.Properties.PolicyDocument.Statement.filter((x: any) => [x.Action].flat().includes('ecr:BatchGetImage'))) {
        for (const r of [st.Resource].flat()) (pulls[generation] ??= new Set()).add(JSON.stringify(r).match(/repository\/([^"]+)"/)![1]);
      }
    }
    expect([...pulls.g1].filter((r) => r.includes('alpine'))).toEqual(['ecr-public/docker/library/alpine']);
    expect([...pulls.g2].filter((r) => r.includes('alpine'))).toEqual(['docker-hub/example/other-alpine']);
  });
});

describe('media: template size at the schema maximum', () => {
  test('two generations of bbb.maxHosts slots, each slot with a warm pool: every template under 1,000,000 bytes and 500 resources', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'schema.json'), 'utf8'));
    const max: number = schema.properties.bbb.properties.maxHosts.maximum;
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbb-size-'));
    try {
      const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
      Object.assign(raw.bbb, { generation: 'g2', retiring: [{ generation: 'g1', recording: true }], minHosts: max, maxHosts: max, warmPool: max });
      raw.debugAccess = true;
      const app = new App({ context: require('../cdk.json').context, analyticsReporting: true, outdir });
      buildApp(app, parseConfig(stage, raw, GENERATIONS), { imageLock: IMAGE_LOCK });
      const sizes = app.synth().stacks.map((s) => ({ stack: s.stackName, bytes: fs.statSync(s.templateFullPath).size, resources: Object.keys(s.template.Resources).length }));
      expect(sizes).toHaveLength(7);
      const media = sizes.find((s) => s.stack.endsWith('-Media'))!;
      expect(media.resources).toBeGreaterThan(2 * max * 10);
      // CloudFormation quotas: template body 1 MB (from S3), 500 resources per stack.
      expect(sizes.filter((s) => s.bytes >= 1_000_000 || s.resources >= 500)).toEqual([]);
      // The Media template is written without indentation (suppressTemplateIndentation): it saves about a third.
      const mediaFile = app.synth().getStackByName(media.stack).templateFullPath;
      expect(fs.readFileSync(mediaFile, 'utf8')).not.toMatch(/\n\s+"/);
    } finally {
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  }, 120_000);
});
