import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { AwsSolutionsChecks } from 'cdk-nag';
import { buildApp, DEPENDS_ON, Layer, LAYERS } from '../lib/app';
import { CONFIG_DIR, Config, ConfigError, EKS_NOT_BUILT, loadConfig, maintenanceGapHours, notBuiltYet, parseConfig, platformOf } from '../lib/config';

// Bbb.retiring and the generations of generations.lock.json; bbb.maxHosts at most 8.
// owner-order: 2026-11-13 (two generations side by side, max 8 hosts per generation; answered by the owner)

/** An app as `cdk synth` builds it: the feature flags of cdk.json and the CDKMetadata resource. */
const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
const example = (): Record<string, any> => JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));

/** parseConfig on the example with one change; returns the error text, or '' when it passes. `generations`: the lock's names. */
function problemsWith(change: (raw: Record<string, any>) => void, stage = 'example', generations?: string[]): string {
  const { stage: _ignored, ...raw } = example();
  change(raw);
  try {
    parseConfig(stage, raw, generations);
    return '';
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
}

describe('config', () => {
  test('config/example.json passes the schema and its name is the stage', () => {
    expect(loadConfig('example', CONFIG_DIR).stage).toBe('example');
  });

  test.each([
    [undefined, /pass -c config=<name>/],
    ['../etc/passwd', /must be lower-case letters/],
    ['schema', /is the schema, not a configuration/],
    ['nosuch', /config\/nosuch.json does not exist.*Present: example\./],
  ])('loadConfig(%p) fails with a clear message', (name, message) => {
    expect(() => loadConfig(name, CONFIG_DIR)).toThrow(message);
  });

  test.each<[string, (raw: Record<string, any>) => void, RegExp]>([
    ['unknown key', (r) => { r.natGatway = false; }, /natGatway is not a known setting/],
    ['missing key', (r) => { delete r.tags.owner; }, /tags.owner is missing/],
    ['other region', (r) => { r.region = 'us-east-1'; }, /region must be eu-central-1, the only region .*got "us-east-1"/],
    ['bad account', (r) => { r.account = '1234'; }, /account must be a 12-digit AWS account id, got "1234"/],
    ['empty CIDR list', (r) => { r.allowedIngressCidrs = []; }, /allowedIngressCidrs must NOT have fewer than 1 items/],
    ['duplicate CIDR', (r) => { r.allowedIngressCidrs = ['198.51.100.0/24', '198.51.100.0/24']; }, /allowedIngressCidrs must NOT have duplicate items/],
    ['host bits set', (r) => { r.allowedIngressCidrs = ['0.0.0.0/0', '203.0.113.7/24']; }, /allowedIngressCidrs\[1\] "203.0.113.7\/24" has host bits set/],
    ['/0 with host bits', (r) => { r.allowedIngressCidrs = ['0.0.0.1/0']; }, /\[0\] "0.0.0.1\/0" has host bits set/],
    ['IPv6 CIDR', (r) => { r.allowedIngressCidrs = ['2001:db8::/32']; }, /allowedIngressCidrs\[0\] must be an IPv4 CIDR like 203.0.113.0\/24, got "2001:db8::\/32"/],
    ['octet above 255', (r) => { r.allowedIngressCidrs = ['10.0.0.256/24']; }, /must be an IPv4 CIDR like/],
    ['prefix above 32', (r) => { r.allowedIngressCidrs = ['10.0.0.0/33']; }, /must be an IPv4 CIDR like/],
    ['leading zero', (r) => { r.allowedIngressCidrs = ['010.0.0.0/8']; }, /must be an IPv4 CIDR like/],
    ['no prefix', (r) => { r.allowedIngressCidrs = ['10.0.0.0']; }, /must be an IPv4 CIDR like/],
    ['arm64 host type', (r) => { r.bbb.instanceType = 'c7g.2xlarge'; }, /arm64 \(Graviton\).*x86_64 only/],
    ['max below min', (r) => { r.bbb.minHosts = 2; r.bbb.maxHosts = 1; }, /bbb.maxHosts must not be below bbb.minHosts/],
    ['warm pool above max', (r) => { r.bbb.warmPool = 4; }, /bbb.warmPool must not be above bbb.maxHosts/],
    ['more slots than two generations fit in one template', (r) => { r.bbb.maxHosts = 9; }, /bbb.maxHosts must be <= 8 \(.*two generations side by side must fit one CloudFormation template of 1 MB\)\), got 9/],
    ['a generation without a hash', (r) => { r.bbb.generation = 'g7'; }, /bbb.generation "g7" is not in generations.lock.json: a generation gets its hash there before it is deployed/],
    ['retiring the active generation', (r) => { r.bbb.retiring = [{ generation: 'g1', recording: true }]; }, /bbb.retiring\[0\].generation must not be bbb.generation \(g1\): the generation that drains is another one/],
    ['retiring a generation without a hash', (r) => { r.bbb.retiring = [{ generation: 'g7', recording: true }]; }, /bbb.retiring\[0\].generation "g7" is not in generations.lock.json/],
    ['two retiring generations', (r) => { r.bbb.retiring = [{ generation: 'g1', recording: true }, { generation: 'g1', recording: false }]; }, /bbb.retiring must NOT have more than 1 items/],
    ['a retiring generation with a leading zero', (r) => { r.bbb.retiring = [{ generation: 'g01', recording: true }]; }, /bbb.retiring\[0\].generation must be g followed by a number from 1 to 499/],
    ['a retiring generation without its recording value', (r) => { r.bbb.retiring = [{ generation: 'g2' }]; }, /bbb.retiring\[0\].recording is missing/],
    ['a retiring entry with another field', (r) => { r.bbb.retiring = [{ generation: 'g2', recording: true, maxHosts: 2 }]; }, /bbb.retiring\[0\].maxHosts is not a known setting/],
    ['generation 0', (r) => { r.bbb.generation = 'g0'; }, /bbb.generation must be g followed by a number from 1 to 499 .*got "g0"/],
    ['generation with a leading zero', (r) => { r.bbb.generation = 'g01'; }, /bbb.generation must be g followed by a number from 1 to 499/],
    ['generation above the ALB rule priorities', (r) => { r.bbb.generation = 'g500'; }, /bbb.generation must be g followed by a number from 1 to 499/],
    ['log retention CloudWatch refuses', (r) => { r.logRetentionDays = 10; }, /logRetentionDays must be one of 1, 3, 5, 7, .*got 10/],
    ['registration typo', (r) => { r.greenlight.registration = 'public'; }, /greenlight.registration must be one of "invite", "approval", "open", got "public"/],
    ['VPC larger than /16', (r) => { r.vpcCidr = '10.0.0.0/8'; }, /vpcCidr must be an IPv4 CIDR from \/16 to \/22/],
    ['VPC containing 10.7.7.0/24', (r) => { r.vpcCidr = '10.7.0.0/16'; }, /vpcCidr 10.7.0.0\/16 contains 10.7.7.0\/24/],
    ['VPC with host bits', (r) => { r.vpcCidr = '10.20.1.0/16'; }, /vpcCidr "10.20.1.0\/16" has host bits set/],
    ['Aurora max below min', (r) => { r.aurora = { minCapacity: 4, maxCapacity: 2 }; }, /aurora.maxCapacity must not be below aurora.minCapacity/],
    ['backup retention above 35', (r) => { r.backupRetentionDays = 36; }, /backupRetentionDays must be <= 35/],
    ['Docker Hub secret without the ECR prefix', (r) => { r.dockerHubCredentialArn = r.dockerHubCredentialArn.replace('ecr-pullthroughcache/', 'dockerhub/'); }, /dockerHubCredentialArn must be the full ARN of a Secrets Manager secret whose name starts with ecr-pullthroughcache\//],
    ['Docker Hub secret name without its ARN suffix', (r) => { r.dockerHubCredentialArn = r.dockerHubCredentialArn.replace(/-AbCdEf$/, ''); }, /dockerHubCredentialArn must be the full ARN/],
    ['Docker Hub secret in another account', (r) => { r.dockerHubCredentialArn = r.dockerHubCredentialArn.replace('123456789012', '210987654321'); }, /dockerHubCredentialArn must name a secret in account 123456789012 and region eu-central-1, got 210987654321 and eu-central-1/],
    ['Docker Hub secret as a bare name', (r) => { r.dockerHubCredentialArn = 'ecr-pullthroughcache/docker-hub'; }, /dockerHubCredentialArn must be the full ARN/],
    ['debugAccess missing', (r) => { delete r.debugAccess; }, /debugAccess is missing/],
    ['the scaler on Fargate (owner decision 2026-11-12: Lambda)', (r) => { r.controller = 'fargate'; }, /controller must be one of "lambda", got "fargate"/],
    ['no address for the scaler topic', (r) => { delete r.alertEmail; }, /alertEmail is missing/],
    ['the unused bbb.targetLoadPerServer (scaler.seatsPerHost)', (r) => { r.bbb.targetLoadPerServer = 120; }, /bbb.targetLoadPerServer is not a known setting/],
    ['albAccessLogs not a boolean', (r) => { r.albAccessLogs = 'yes'; }, /albAccessLogs must be boolean/],
    ['scaler time zone unknown', (r) => { r.scaler.minHostsSchedule.timeZone = 'Europe/Atlantis'; }, /scaler.minHostsSchedule.timeZone "Europe\/Atlantis" is not a time zone/],
    ['scaler window over midnight', (r) => { r.scaler.minHostsSchedule.windows[0].fromHour = 22; r.scaler.minHostsSchedule.windows[0].toHour = 6; }, /windows\[0\].toHour must be above fromHour/],
    ['scaler window above maxHosts', (r) => { r.scaler.minHostsSchedule.windows[0].minHosts = 4; }, /windows\[0\].minHosts must not be above bbb.maxHosts/],
    ['scaler field missing', (r) => { delete r.scaler.quietMin; }, /scaler.quietMin is missing/],
  ])('rejects %s', (_name, change, message) => {
    expect(problemsWith(change)).toMatch(message);
  });

  test.each([['0.0.0.0/0'], ['203.0.113.0/24'], ['198.51.100.17/32'], ['10.0.0.0/8']])('accepts %s', (cidr) => {
    expect(problemsWith((r) => { r.allowedIngressCidrs = [cidr]; })).toBe('');
  });

  test('accepts a retiring generation of the lock, lower or higher than bbb.generation, and an empty list; checks both against the lock it is given', () => {
    expect(problemsWith((r) => { r.bbb.retiring = []; })).toBe('');
    expect(problemsWith((r) => { r.bbb.generation = 'g2'; r.bbb.retiring = [{ generation: 'g1', recording: false }]; }, 'example', ['g1', 'g2'])).toBe('');
    expect(problemsWith((r) => { r.bbb.retiring = [{ generation: 'g2', recording: true }]; }, 'example', ['g1', 'g2'])).toBe('');
    // Each of the two is checked on its own: neither passes for the other.
    expect(problemsWith((r) => { r.bbb.generation = 'g2'; r.bbb.retiring = [{ generation: 'g1', recording: true }]; }, 'example', ['g1']))
      .toMatch(/^config\/example.json is invalid:\n  - bbb.generation "g2" is not in generations.lock.json[^\n]*$/);
    expect(problemsWith((r) => { r.bbb.generation = 'g2'; r.bbb.retiring = [{ generation: 'g1', recording: true }]; }, 'example', ['g2']))
      .toMatch(/^config\/example.json is invalid:\n  - bbb.retiring\[0\].generation "g1" is not in generations.lock.json[^\n]*$/);
    // loadConfig reads the lock file it is given (tools/config-parity.mjs: config/valid/generations.lock.json).
    expect(loadConfig('two-generations', `${CONFIG_DIR}/valid`, `${CONFIG_DIR}/valid/generations.lock.json`).bbb.retiring).toEqual([{ generation: 'g1', recording: true }]);
    // Landing E13: the repository's lock has g2 too; a lock with g1 alone refuses the same file.
    expect(loadConfig('two-generations', `${CONFIG_DIR}/valid`).bbb.generation).toBe('g2');
    const g1Only = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bbb-lock-')), 'generations.lock.json');
    fs.writeFileSync(g1Only, JSON.stringify({ generations: { g1: JSON.parse(fs.readFileSync(`${CONFIG_DIR}/valid/generations.lock.json`, 'utf8')).generations.g1 } }));
    expect(() => loadConfig('two-generations', `${CONFIG_DIR}/valid`, g1Only)).toThrow(/bbb.generation "g2" is not in generations.lock.json/);
  });

  test('accepts a config without a Docker Hub secret, absent or empty (images straight from Docker Hub)', () => {
    expect(problemsWith((r) => { delete r.dockerHubCredentialArn; })).toBe('');
    expect(problemsWith((r) => { r.dockerHubCredentialArn = ''; })).toBe('');
  });

  test('reports every problem at once', () => {
    const message = problemsWith((r) => { r.region = 'us-east-1'; r.waf = 'no'; });
    expect(message).toMatch(/region must be/);
    expect(message).toMatch(/waf must be boolean/);
  });
});

// Landing E01: platform (absent: ecs) and the eks block, rules of eks-design.md section 11 and 16.5.
// owner-order: 2026-11-18 (EKS Auto Mode as the base of platform eks; O-5 Kubernetes 1.37; O-9 432 and 72 hours)
describe('platform and the eks block', () => {
  const VALID = `${CONFIG_DIR}/valid`;
  const INVALID = `${CONFIG_DIR}/invalid`;
  const expected: Record<string, string> = require('../../config/invalid/expected.json');
  const eks = (): Record<string, any> => {
    const { stage: _ignored, ...raw } = JSON.parse(JSON.stringify(loadConfig('eks', VALID)));
    return raw;
  };
  const eksProblems = (change: (raw: Record<string, any>) => void): string => {
    const raw = eks();
    change(raw);
    try {
      parseConfig('eks', raw);
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  };

  test('platform is ecs when absent, as in config/example.json, and when written out', () => {
    const config = loadConfig('example', CONFIG_DIR);
    expect(config.platform).toBeUndefined();
    expect(platformOf(config)).toBe('ecs');
    expect(notBuiltYet(config)).toBeUndefined();
    expect(platformOf(loadConfig('ecs-explicit', VALID))).toBe('ecs');
  });

  test('a configuration with platform eks passes the checks of both files in config/valid', () => {
    expect(platformOf(loadConfig('eks', VALID))).toBe('eks');
    expect(loadConfig('eks-edges', VALID).eks).toEqual({ kubernetesVersion: '1.36', frontendInstanceTypes: expect.any(Array), nodeMaxAgeHours: 480, forcedDrainHours: 12 });
    // F11-verify N3 (mutant V15): platform eks refuses only offHost true; eks-edges carries a recording block with false.
    expect(loadConfig('eks-edges', VALID).recording).toEqual({ offHost: false });
  });

  test('buildApp stops on platform eks before any stack unless eksPreview: not built yet', () => {
    const app = newApp();
    expect(() => buildApp(app, loadConfig('eks', VALID))).toThrow(new ConfigError(`config/eks.json: ${EKS_NOT_BUILT}`));
    expect(app.node.children).toHaveLength(0);
  });

  test.each(Object.keys(expected).filter((name) => name.startsWith('eks-') || name.startsWith('platform-')))('config/invalid/%s.json is refused for its rule', (name) => {
    expect(() => loadConfig(name, INVALID)).toThrow(expected[name]);
  });

  test.each([['1.36', ''], ['1.37', ''], ['1.35', 'must be one of "1.36", "1.37"'], ['1.38', 'must be one of "1.36", "1.37"'], [1.37, 'must be one of']])(
    'eks.kubernetesVersion %p', (version, problem) => {
      const message = eksProblems((r) => { r.eks.kubernetesVersion = version; });
      if (problem === '') expect(message).toBe('');
      else expect(message).toContain(`eks.kubernetesVersion ${problem}`);
    });

  // Landing F16: the NodePool's terminationGracePeriod is twice eks.forcedDrainHours, and Auto Mode refuses expireAfter
  // plus terminationGracePeriod above 504 hours (spike P-10). The defaults before landing F16, 432 and 72, no longer pass.
  test('eks.nodeMaxAgeHours plus twice eks.forcedDrainHours: 504 passes, 505 not; 432 and 72 not', () => {
    expect(eksProblems((r) => { r.eks.nodeMaxAgeHours = 360; r.eks.forcedDrainHours = 72; })).toBe('');
    expect(eksProblems((r) => { r.eks.nodeMaxAgeHours = 480; r.eks.forcedDrainHours = 12; })).toBe('');
    expect(eksProblems((r) => { r.eks.nodeMaxAgeHours = 361; r.eks.forcedDrainHours = 72; })).toContain('plus twice eks.forcedDrainHours must be at most 504 (21 days, the longest a node runs on EKS Auto Mode; its terminationGracePeriod is twice eks.forcedDrainHours), got 505');
    expect(eksProblems((r) => { r.eks.nodeMaxAgeHours = 480; r.eks.forcedDrainHours = 13; })).toContain('got 506');
    expect(eksProblems((r) => { r.eks.nodeMaxAgeHours = 432; r.eks.forcedDrainHours = 72; })).toContain('got 576');
  });

  test.each<[string, NonNullable<Config['maintenance']>['windows'], number]>([
    ['daily 2 to 5', [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], fromHour: 2, toHour: 5 }], 21],
    ['saturday 2 to 5', [{ days: ['sat'], fromHour: 2, toHour: 5 }], 165],
    ['over the end of the week', [{ days: ['sun'], fromHour: 20, toHour: 24 }, { days: ['mon'], fromHour: 0, toHour: 4 }], 160],
    ['two gaps, the longer counts', [{ days: ['mon'], fromHour: 0, toHour: 1 }, { days: ['tue'], fromHour: 0, toHour: 1 }], 143],
    ['the whole week', [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], fromHour: 0, toHour: 24 }], 0],
    ['no hour (a window that is refused itself)', [{ days: ['mon'], fromHour: 5, toHour: 5 }], 168],
  ])('the longest time without a maintenance window: %s', (_name, windows, hours) => {
    expect(maintenanceGapHours(windows)).toBe(hours);
  });

  test('with platform eks, eks.nodeMaxAgeHours covers maintenance.hostMaxAgeHours, the longest gap and scaler.drainNotifyHours', () => {
    // config/valid/eks.json: 168 + 21 + 12 = 201
    expect(eksProblems((r) => { r.eks.nodeMaxAgeHours = 201; })).toBe('');
    expect(eksProblems((r) => { r.eks.nodeMaxAgeHours = 200; })).toContain('at least 201, got 200');
  });
});

describe('app', () => {
  const config: Config = loadConfig('example', CONFIG_DIR);
  const app = newApp();
  const stacks = buildApp(app, config);
  const assembly = app.synth();

  test('seven stacks with the stage in their names', () => {
    expect(assembly.stacks.map((s) => s.stackName).sort()).toEqual(
      Object.keys(LAYERS).map((layer) => `Bbb-example-${layer}`).sort(),
    );
  });

  test('every stack runs in the configured account and region', () => {
    for (const s of assembly.stacks) expect(s.environment).toMatchObject({ account: '123456789012', region: 'eu-central-1' });
  });

  test.each(Object.keys(LAYERS) as Layer[])('%s depends on exactly the stacks it takes values from', (layer) => {
    expect(stacks[layer].dependencies.map((s) => s.stackName).sort()).toEqual(
      DEPENDS_ON[layer].map((d) => `Bbb-example-${d}`).sort(),
    );
  });

  test('every stack carries the project, stage and owner tags', () => {
    for (const s of assembly.stacks) {
      expect(s.tags).toEqual({ project: 'scalable-bigbluebutton', stage: 'example', owner: 'example-team' });
    }
  });

  test('synth needs no lookup', () => {
    expect(assembly.manifest.missing).toBeUndefined();
  });

  test('cdk-nag AwsSolutionsChecks finds nothing in the app', () => {
    const report = new AwsSolutionsChecks(app).validateScope(app);
    expect(report.violations).toEqual([]);
    expect(report.success).toBe(true);
  });

  test('cdk-nag is wired into synth and stops it on a finding', () => {
    const bad = newApp();
    const badStacks = buildApp(bad, config);
    new s3.Bucket(badStacks.Data, 'UnencryptedInTransit');
    expect(() => bad.synth()).toThrow(/AwsSolutions-S/);
  });
});
