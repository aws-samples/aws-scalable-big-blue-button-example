import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import * as bbbHost from '../lib/bbb-host';
import { HOST_ASSETS, loadHostLayout, slotUserData, USER_DATA_HEADROOM, USER_DATA_LIMIT, userData } from '../lib/bbb-host';
import { HANDOFF_MOUNT } from '../lib/bbb-slot-generation';
import { CONFIG_DIR, ConfigError, loadConfig, notBuiltYet, parseConfig, recordingOffHost } from '../lib/config';

/**
 * The recording hand-off on the slot hosts (recording.offHost, landing S1-06b): the chain on the host ends after
 * sanity, assets/bbb-host/recording-handoff.rb copies raw/<id> to the EFS access point /handoff. Since landing S1-06c
 * the worker processes it (cdk/test/recording-worker.test.ts) and the flag is no longer refused.
 * owner-order: 2026-11-24 (S1 landing plan approved by the owner, landing S1-06b; glue code S1-O5)
 */

const VALID = path.join(CONFIG_DIR, 'valid');
const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });

type Resource = { Type: string; Properties: any };
const entries = (t: any, type: string): [string, Resource][] => Object.entries(t.Resources as Record<string, Resource>).filter(([, r]) => r.Type === type);
const decode = (userData: string) => zlib.gunzipSync(Buffer.from(userData, 'base64')).toString('utf8');

/** Every template of the example config with `change`. */
function build(change: (raw: Record<string, any>) => void): Record<string, any> {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const stacks = buildApp(newApp(), parseConfig(stage, raw));
  return Object.fromEntries(Object.entries(stacks).map(([layer, s]) => [layer, Template.fromStack(s).toJSON()]));
}

const IMAGE_TEMPLATE_KEYS = [
  // bigbluebutton/docker@2af25e4 mod/recordings/recording.yml, which its Dockerfile copies to recording.yml.tmpl.
  'redis_host: redis',
  'bn_notes_endpoint: http://bbb-shared-notes-server:8787/loopback/api/documents',
  'playback_host: {{ .Env.DOMAIN }}',
  'playback_protocol: https',
];
const FILES = {
  template: { host: '/etc/bbb/recordings/recording.yml.tmpl', asset: 'recording.yml.tmpl', path: '/etc/bigbluebutton/recording/recording.yml.tmpl' },
  script: { host: '/etc/bbb/recordings/recording-handoff.rb', asset: 'recording-handoff.rb', path: '/usr/local/bigbluebutton/core/scripts/post_archive/recording-handoff.rb' },
  // Landing S1-06e: the program recording_norecord of the container's supervisord.
  program: { host: '/etc/bbb/recordings/recording-norecord.conf', asset: 'recording-norecord.conf', path: '/etc/supervisor/conf.d/recording-norecord.conf' },
};
const MOUNT_ACTIONS = ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'];

describe('recording.offHost: the switch', () => {
  test('absent and false are off, true is on; config/example.json has none', () => {
    expect(recordingOffHost({})).toBe(false);
    expect(recordingOffHost({ recording: { offHost: false } })).toBe(false);
    expect(recordingOffHost({ recording: { offHost: true } })).toBe(true);
    const example = loadConfig('example', CONFIG_DIR);
    expect(example.recording).toBeUndefined();
    expect(notBuiltYet(example)).toBeUndefined();
  });

  test('config/valid/recording-offhost.json passes the checks and builds every stack since S1-06c', () => {
    const config = loadConfig('recording-offhost', VALID);
    expect(recordingOffHost(config)).toBe(true);
    expect(notBuiltYet(config)).toBeUndefined();
    expect(Object.keys(buildApp(newApp(), config))).toHaveLength(7);
  });

  test('platform eks keeps its refusal, with recording.offHost as well', () => {
    const app = newApp();
    const eks = { ...loadConfig('recording-offhost', VALID), platform: 'eks' as const };
    expect(notBuiltYet(eks)).toMatch(/platform eks is not built yet: landings E02 to E09b/);
    expect(() => buildApp(app, eks)).toThrow(ConfigError);
    expect(app.node.children).toHaveLength(0);
  });

  test('offHost false written out builds the same templates as the example, which has none', () => {
    const absent = build(() => undefined);
    const off = build((r) => { r.recording = { offHost: false }; });
    expect(off).toEqual(absent);
  });
});

describe('recording.offHost: the host files', () => {
  test('host-files.json names the three files and their mounts only with the flag', () => {
    const on = loadHostLayout(HOST_ASSETS, true);
    const off = loadHostLayout();
    const without = <T>(all: readonly T[], some: readonly T[]) => all.filter((x) => !some.some((y) => JSON.stringify(y) === JSON.stringify(x)));
    expect(without(on.files, off.files)).toEqual(Object.values(FILES).map((f) => ({ host: f.host, asset: f.asset, offHost: true })));
    expect(without(on.files, off.files)).toHaveLength(on.files.length - off.files.length);
    expect(without(on.mounts, off.mounts)).toHaveLength(on.mounts.length - off.mounts.length);
    expect(without(on.mounts, off.mounts)).toEqual(Object.values(FILES).map((f) => ({ host: f.host, path: f.path, readOnly: true, containers: ['recordings'], offHost: true })));
    expect([...off.files, ...off.mounts].some((x) => x.offHost)).toBe(false);
  });

  test('a mount without offHost on a file written only with it is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbb-host-'));
    for (const f of fs.readdirSync(HOST_ASSETS)) fs.copyFileSync(path.join(HOST_ASSETS, f), path.join(dir, f));
    const file = path.join(dir, 'host-files.json');
    const layout = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete layout.mounts.find((m: { host: string }) => m.host === FILES.script.host).offHost;
    fs.writeFileSync(file, JSON.stringify(layout));
    expect(() => loadHostLayout(dir)).toThrow(/mount \/etc\/bbb\/recordings\/recording-handoff\.rb must be a written file/);
  });

  test('recording.yml.tmpl: the four keys of the image\'s template, then steps that end the chain after sanity', () => {
    const lines = fs.readFileSync(path.join(HOST_ASSETS, FILES.template.asset), 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#'));
    expect(lines).toEqual([...IMAGE_TEMPLATE_KEYS, 'steps:', '  archive: sanity']);
  });

  test('recording-handoff.rb hands off to the mount of the access point, below the image\'s post_archive scripts', () => {
    const script = fs.readFileSync(path.join(HOST_ASSETS, FILES.script.asset), 'utf8');
    expect(script).toContain(`TARGET = ENV.fetch('HANDOFF_DIR', '${HANDOFF_MOUNT}')`);
    expect(script).toContain("RAW_DIR = ENV.fetch('HANDOFF_RAW_DIR', '/var/bigbluebutton/recording/raw')");
    expect(script).toContain("STATUS_DIR = ENV.fetch('HANDOFF_STATUS_DIR', '/var/bigbluebutton/recording/status/handoff')");
    expect(path.dirname(FILES.script.path)).toBe('/usr/local/bigbluebutton/core/scripts/post_archive');
    // ASCII only: JSON.stringify and Terraform's jsonencode then write the same string into the cloud-config.
    expect(script).toMatch(/^[\x20-\x7e\n]*$/);
    expect(fs.readFileSync(path.join(HOST_ASSETS, FILES.template.asset), 'utf8')).toMatch(/^[\x20-\x7e\n]*$/);
  });

  test('recording-norecord.conf (landing S1-06e): one supervisord program, the mounted script with --norecord as uid 998, in the conf.d the image\'s supervisord includes', () => {
    const conf = fs.readFileSync(path.join(HOST_ASSETS, FILES.program.asset), 'utf8');
    expect(conf).toMatch(/^[\x20-\x7e\n]*$/);
    const lines = conf.split('\n').filter((l) => l !== '' && !l.startsWith(';'));
    expect(lines).toEqual([
      '[program:recording_norecord]',
      `command=ruby ${FILES.script.path} --norecord`,
      'user=998',
      'autorestart=true',
      'redirect_stderr=true',
      'stdout_logfile=/dev/fd/1',
      'stdout_logfile_maxbytes=0',
    ]);
    expect(FILES.program.path).toMatch(/^\/etc\/supervisor\/conf\.d\/[a-z-]+\.conf$/);
    expect(fs.readFileSync(path.join(HOST_ASSETS, FILES.script.asset), 'utf8')).toContain("exit(ARGV == ['--norecord'] ? watch_norecord : run_with_deadline(ARGV))");
  });
});

describe('recording.offHost on: the slot hosts', () => {
  const on = build((r) => { r.recording = { offHost: true }; });
  const off = build(() => undefined);
  const md = on.Media;

  test('the Data stack: one more access point, /handoff, with the identity and permissions of the others; nothing else changes', () => {
    const points = (t: any) => entries(t, 'AWS::EFS::AccessPoint').map(([id, r]) => [id, r.Properties]);
    const extra = points(on.Data).filter(([id]) => !points(off.Data).some(([o]) => o === id));
    expect(extra).toHaveLength(1);
    const [id, p] = extra[0];
    expect(id).toMatch(/^FileSystemHandoffAccessPoint/);
    expect(p).toMatchObject({ PosixUser: { Uid: '1000', Gid: '1000' }, RootDirectory: { Path: '/handoff', CreationInfo: { OwnerUid: '1000', OwnerGid: '1000', Permissions: '750' } } });
    // CDKMetadata holds the construct tree, which has the access point too.
    const without = (t: any) => ({ ...t, Resources: Object.fromEntries(Object.entries(t.Resources).filter(([r]) => r !== id && r !== 'CDKMetadata')), Outputs: undefined });
    expect(without(on.Data).Resources).toEqual(without(off.Data).Resources);
  });

  test('each base task mounts the hand-off access point (TLS, IAM) and the three files in recordings; the meet task none of it; 10 containers', () => {
    const defs = entries(md, 'AWS::ECS::TaskDefinition').map(([, r]) => r.Properties).filter((d) => /-base-g1-\d$/.test(d.Family));
    expect(defs).toHaveLength(3);
    for (const d of defs) {
      expect(d.ContainerDefinitions).toHaveLength(10);
      const handoff = d.Volumes.filter((v: any) => v.Name === 'handoff');
      expect(handoff).toEqual([{ Name: 'handoff', EFSVolumeConfiguration: { FilesystemId: expect.anything(), TransitEncryption: 'ENABLED', AuthorizationConfig: { AccessPointId: expect.anything(), IAM: 'ENABLED' } } }]);
      expect(JSON.stringify(handoff[0].EFSVolumeConfiguration.AuthorizationConfig.AccessPointId)).toMatch(/HandoffAccessPoint/);
      const recordings = d.ContainerDefinitions.find((c: any) => c.Name === 'recordings');
      const volumeOf = (host: string) => d.Volumes.find((v: any) => v.Host?.SourcePath === host).Name;
      expect(recordings.MountPoints).toEqual(expect.arrayContaining([
        { SourceVolume: volumeOf(FILES.template.host), ContainerPath: FILES.template.path, ReadOnly: true },
        { SourceVolume: volumeOf(FILES.script.host), ContainerPath: FILES.script.path, ReadOnly: true },
        { SourceVolume: volumeOf(FILES.program.host), ContainerPath: FILES.program.path, ReadOnly: true },
        { SourceVolume: 'handoff', ContainerPath: HANDOFF_MOUNT, ReadOnly: false },
      ]));
      for (const c of d.ContainerDefinitions.filter((x: any) => x.Name !== 'recordings')) expect(JSON.stringify(c.MountPoints ?? [])).not.toMatch(/handoff|recording\.yml\.tmpl|norecord/);
    }
    for (const [, r] of entries(md, 'AWS::ECS::TaskDefinition').filter(([, x]) => /-meet-/.test(x.Properties.Family))) {
      expect(JSON.stringify(r.Properties)).not.toMatch(/handoff|recording\.yml\.tmpl|norecord/);
    }
  });

  test('IAM, statement by statement: the base task role may mount the spool and the hand-off access point, each alone; no other role gets an EFS right', () => {
    // The recording worker's two roles (recording-worker.ts, cdk/test/recording-worker.test.ts) aside.
    const efs = entries(md, 'AWS::IAM::Policy').filter(([id]) => !id.startsWith('RecordingWorker')).flatMap(([id, r]) => (r.Properties.PolicyDocument.Statement as any[])
      .filter((s) => JSON.stringify(s.Action).includes('elasticfilesystem')).map((s) => [id, s] as const));
    expect(efs.map(([id]) => id)).toEqual([expect.stringMatching(/^Generationg1Rolesbase/), expect.stringMatching(/^Generationg1Rolesbase/)]);
    const [spool, handoff] = efs.map(([, s]) => s);
    for (const s of [spool, handoff]) {
      expect(Object.keys(s).sort()).toEqual(['Action', 'Condition', 'Effect', 'Resource']);
      expect(s).toMatchObject({ Effect: 'Allow', Action: MOUNT_ACTIONS });
      expect(JSON.stringify(s.Resource)).toMatch(/FileSystem/);
    }
    expect(JSON.stringify(spool.Condition)).toMatch(/SpoolAccessPoint/);
    expect(JSON.stringify(handoff.Condition)).toMatch(/HandoffAccessPoint/);
    expect(Object.keys(handoff.Condition.StringEquals)).toEqual(['elasticfilesystem:AccessPointArn']);
  });

  test('every slot host writes the three files, each as one JSON string; the user data stays within its share of the EC2 limit', () => {
    for (const [, lt] of entries(md, 'AWS::EC2::LaunchTemplate').filter(([id]) => !id.startsWith('Turn'))) {
      const cloudConfig = decode(lt.Properties.LaunchTemplateData.UserData);
      for (const f of Object.values(FILES)) {
        expect(cloudConfig).toContain(`  - path: ${f.host}\n    permissions: "0644"\n    content: ${JSON.stringify(fs.readFileSync(path.join(HOST_ASSETS, f.asset), 'utf8'))}\n`);
      }
      expect(Buffer.byteLength(lt.Properties.LaunchTemplateData.UserData)).toBeLessThan(USER_DATA_LIMIT * USER_DATA_HEADROOM);
    }
  });

  test('no new ingress and no secret in a template: the Network stack has only the worker\'s two groups more, and no template holds a secret value', () => {
    const groups = (t: any) => entries(t, 'AWS::EC2::SecurityGroupIngress').map(([, r]) => r.Properties)
      .filter((r) => !/RecordingWorker|HandoffFiles/.test(JSON.stringify(r.SourceSecurityGroupId)));
    expect(groups(on.Network)).toEqual(groups(off.Network));
    for (const [, g] of entries(on.Network, 'AWS::EC2::SecurityGroup')) expect(JSON.stringify(g.Properties.SecurityGroupIngress ?? [])).toEqual(JSON.stringify(entries(off.Network, 'AWS::EC2::SecurityGroup').find(([, o]) => o.Properties.GroupDescription === g.Properties.GroupDescription)?.[1].Properties.SecurityGroupIngress ?? []));
    const templates = JSON.stringify(on);
    expect(templates).not.toMatch(/"(SecretString|SecretStringValue)":\s*"[^"{]/);
  });

  test('a generation that does not record gets neither the mount nor the right', () => {
    const t = build((r) => { r.recording = { offHost: true }; r.bbb.recording = false; }).Media;
    const slots = (type: string) => JSON.stringify(entries(t, type).filter(([id]) => !id.startsWith('RecordingWorker')));
    expect(slots('AWS::ECS::TaskDefinition')).not.toMatch(/handoff/);
    expect(slots('AWS::IAM::Policy')).not.toMatch(/elasticfilesystem/);
  });
});

// Landing S1-06i (S1-06h-verify, bad news 1): hostMetrics with recording.offHost gave slot user data above its share
// of the EC2 limit, and synth went on; only Jest and the Terraform precondition looked at it.
describe('the user data of a slot host: synth stops at the limit', () => {
  const limit = USER_DATA_LIMIT * USER_DATA_HEADROOM;

  test('the first cloud-config whose user data reaches the limit is refused with the sentence of the Terraform precondition, the one before it passes', () => {
    // Text gzip barely shrinks, cut where its user data first reaches the limit.
    let noise = '';
    for (let h = 'S1-06i'; noise.length < 20000; noise += h) h = createHash('sha256').update(h).digest('base64');
    const size = (n: number) => userData(noise.slice(0, n)).length;
    let [lo, hi] = [0, noise.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (size(mid) >= limit) hi = mid;
      else lo = mid + 1;
    }
    expect(size(lo)).toBe(limit);
    expect(slotUserData('g1-1', noise.slice(0, lo - 1))).toBe(userData(noise.slice(0, lo - 1)));
    expect(() => slotUserData('g1-1', noise.slice(0, lo)))
      .toThrow(`The user data of g1-1 uses more than 75 % of the 16 KB EC2 allows (USER_DATA_LIMIT, USER_DATA_HEADROOM): ${limit} bytes in base64, limit ${limit}.`);
  });

  test('the Media stack uses that check: a slot host whose user data reaches the limit stops synth', () => {
    let noise = '';
    for (let h = 'S1-06i'; noise.length < 20000; noise += h) h = createHash('sha256').update(h).digest('base64');
    const spy = jest.spyOn(bbbHost, 'withHostMetrics').mockImplementation((cloudConfig: string) => `${cloudConfig}# ${noise}\n`);
    try {
      expect(() => build(() => undefined)).toThrow(/^The user data of g1-1 uses more than 75 % of the 16 KB EC2 allows/);
    } finally {
      spy.mockRestore();
    }
  });

  // The Terraform tests carry a stand-in for the upstream hook, so only this test sees the real size.
  test('hostMetrics with recording.offHost builds, and each slot host stays below the limit (12776 bytes before landing S1-06i)', () => {
    const lts = entries(build((r) => { r.recording = { offHost: true }; r.hostMetrics = true; }).Media, 'AWS::EC2::LaunchTemplate').filter(([id]) => !id.startsWith('Turn'));
    expect(lts).toHaveLength(3);
    for (const [, lt] of lts) {
      const cloudConfig = decode(lt.Properties.LaunchTemplateData.UserData);
      expect(cloudConfig).toContain(`  - path: ${FILES.script.host}\n`);
      expect(cloudConfig).toContain('amazon-cloudwatch-agent');
      expect(Buffer.byteLength(lt.Properties.LaunchTemplateData.UserData)).toBeLessThan(limit);
    }
  });
});
