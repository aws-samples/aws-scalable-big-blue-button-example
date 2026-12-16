import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { HOST_ASSETS, loadHostLayout } from '../lib/bbb-host';
import { CONTAINER_IMAGES, DEFAULT_PRESENTATION_OUT, defaultPresentationStart } from '../lib/bbb-slot-generation';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { automationBuild } from '../lib/deploy-helpers';

/**
 * Landing RC4: the stage's copy of BigBlueButton's default.pdf. A deploy helper stores the pinned file in a secret of
 * the stage; the meet task's one-off container default-presentation writes it into the host file nginx serves as
 * /www/default.pdf; bbb-web keeps the image's own URL (the host itself). No host and no bbb-web fetches it from GitHub.
 * The helper's decisions: automation/test/default-presentation.test.ts.
 * owner-order: 2026-11-18 (no run-time dependency on GitHub for default.pdf); regression: D9 (default.pdf 404 on test1)
 */

type Resource = { Type: string; Properties: any; DependsOn?: string[]; DeletionPolicy?: string };
const example = loadConfig('example', CONFIG_DIR);
const { stage, ...raw } = JSON.parse(JSON.stringify(example));
const templates = Object.fromEntries(Object.entries(buildApp(new App({ context: require('../cdk.json').context, analyticsReporting: true }), parseConfig(stage, raw)))
  .map(([layer, s]) => [layer, Template.fromStack(s).toJSON()])) as Record<string, { Resources: Record<string, Resource> }>;
const md = templates.Media.Resources;
const ofType = (type: string) => Object.entries(md).filter(([, r]) => r.Type === type);
const pin = automationBuild().environment.defaultPresentation;
const [secretId, secret] = ofType('AWS::SecretsManager::Secret').find(([id]) => id.startsWith('DefaultPresentationSecret'))!;
const meetDefs = ofType('AWS::ECS::TaskDefinition').filter(([, r]) => r.Properties.Family.includes('-meet-')).map(([, r]) => r.Properties);
const baseDefs = ofType('AWS::ECS::TaskDefinition').filter(([, r]) => r.Properties.Family.includes('-base-')).map(([, r]) => r.Properties);
const container = (d: any, name: string) => d.ContainerDefinitions.find((c: any) => c.Name === name);
const hostPathOf = (d: any, c: any, containerPath: string) => {
  const m = c.MountPoints.find((x: any) => x.ContainerPath === containerPath);
  return [d.Volumes.find((v: any) => v.Name === m.SourceVolume)?.Host?.SourcePath, m.ReadOnly];
};

describe('default-presentation: the stored copy', () => {
  test('one secret under the stage key with a placeholder, deleted with the stack; one custom resource with the pin from the automation build', () => {
    expect(ofType('Custom::DefaultPresentation')).toHaveLength(1);
    const [, resource] = ofType('Custom::DefaultPresentation')[0];
    const { ServiceToken, ServiceTimeout, ...properties } = resource.Properties;
    expect(properties).toEqual({ SecretId: { Ref: secretId }, Url: pin.url, Sha256: pin.sha256, Bytes: String(pin.bytes) });
    expect(pin).toEqual({ url: expect.stringMatching(/^https:\/\/raw\.githubusercontent\.com\/bigbluebutton\/bigbluebutton\/[0-9a-f]{40}\//), sha256: 'c533f88668ba79bafc665a485abf9b6392ed4faf31c65c895b5d15d3b39a7b06', bytes: 42107, licence: 'LGPL-3.0' });
    expect(ServiceToken).toEqual({ 'Fn::GetAtt': [expect.stringMatching(/^DefaultPresentationHelperFunction/), 'Arn'] });
    expect(JSON.stringify(secret.Properties.KmsKeyId)).toMatch(/Bbb-example-Data:ExportsOutput/);
    expect(secret.Properties.GenerateSecretString).toEqual({ SecretStringTemplate: '{}', GenerateStringKey: 'placeholder', ExcludePunctuation: true });
    expect(secret.DeletionPolicy).toBe('Delete');
  });

  test('the helper: index.defaultPresentation outside the VPC, one at a time; IAM statement by statement: its log streams, the log key, this secret, the stage key only through Secrets Manager', () => {
    const [fnId, fn] = ofType('AWS::Lambda::Function').find(([id]) => id.startsWith('DefaultPresentationHelperFunction'))!;
    expect(fn.Properties).toMatchObject({ Handler: 'index.defaultPresentation', Runtime: 'nodejs24.x', Architectures: ['arm64'], Timeout: 900, ReservedConcurrentExecutions: 1 });
    expect(fn.Properties.VpcConfig).toBeUndefined();
    const [roleId] = ofType('AWS::IAM::Role').find(([id]) => id.startsWith('DefaultPresentationHelperRole'))!;
    const statements = ofType('AWS::IAM::Policy').filter(([, p]) => p.Properties.Roles.some((r: any) => r.Ref === roleId)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
    const text = (v: unknown) => JSON.stringify(v);
    expect(statements.map((s: any) => [[s.Action].flat().join(','), text(s.Resource), text(s.Condition ?? null)])).toEqual([
      ['logs:CreateLogStream,logs:PutLogEvents', expect.stringMatching(/DefaultPresentationHelperLogGroup/), 'null'],
      ['kms:Decrypt,kms:GenerateDataKey', expect.stringMatching(/Bbb-example-Data:ExportsOutput/), expect.stringContaining('logs.')],
      ['secretsmanager:GetSecretValue,secretsmanager:PutSecretValue', text({ Ref: secretId }), 'null'],
      ['kms:Decrypt,kms:GenerateDataKey', expect.stringMatching(/Bbb-example-Data:ExportsOutput/), text({ StringEquals: { 'kms:ViaService': 'secretsmanager.eu-central-1.amazonaws.com' } })],
    ]);
    expect(fn.DependsOn).toHaveLength(1);
    expect(fnId).toMatch(/^DefaultPresentationHelperFunction/);
  });

  test('every slot service starts after the copy is stored', () => {
    const [resourceId] = ofType('Custom::DefaultPresentation')[0];
    const services = ofType('AWS::ECS::Service').filter(([id]) => id.startsWith('Generation'));
    expect(services.length).toBeGreaterThan(0);
    for (const [id, s] of services) expect([id, s.DependsOn]).toEqual([id, expect.arrayContaining([resourceId])]);
  });
});

describe('default-presentation: the hosts', () => {
  test('the meet task\'s one-off container: alpine, not essential, read-only root, no capability, the secret, the start script; it writes the host file that nginx mounts read-only as /www/default.pdf', () => {
    expect(CONTAINER_IMAGES['default-presentation']).toBe(CONTAINER_IMAGES['init-lo']);
    for (const d of meetDefs) {
      const c = container(d, 'default-presentation');
      expect(c).toMatchObject({ Essential: false, ReadonlyRootFilesystem: true, EntryPoint: ['/bin/sh', '-c', defaultPresentationStart(pin.sha256, pin.bytes)],
        Secrets: [{ Name: 'DEFAULT_PRESENTATION', ValueFrom: { Ref: secretId } }], LinuxParameters: { Capabilities: { Drop: ['ALL'] }, InitProcessEnabled: false } });
      expect([c.Command, c.RestartPolicy, c.Environment]).toEqual([undefined, undefined, undefined]);
      expect(hostPathOf(d, c, DEFAULT_PRESENTATION_OUT)).toEqual(['/etc/bbb/nginx/default.pdf', false]);
      // bbb-web starts after it ended, also when it failed: without the file meetings start, only without the slide.
      expect(container(d, 'bbb-web').DependsOn).toEqual(expect.arrayContaining([{ ContainerName: 'default-presentation', Condition: 'COMPLETE' }]));
    }
    for (const d of baseDefs) expect(hostPathOf(d, container(d, 'nginx'), '/www/default.pdf')).toEqual(['/etc/bbb/nginx/default.pdf', true]);
    // cloud-init writes it empty at the first start, so that it is a file before any container mounts it.
    expect(loadHostLayout().files).toEqual(expect.arrayContaining([{ host: '/etc/bbb/nginx/default.pdf', empty: true }]));
  });

  test('no GitHub on the hosts: bbb-web keeps the image\'s own URL (the host itself) and no user data, host file or task names GitHub', () => {
    const properties = fs.readFileSync(path.join(HOST_ASSETS, 'bbb-web.custom.properties'), 'utf8');
    expect(properties.split('\n').filter((l) => l !== '' && !l.startsWith('#')).some((l) => l.startsWith('beans.presentationService.defaultUploadedPresentation'))).toBe(false);
    for (const f of fs.readdirSync(HOST_ASSETS)) expect([f, fs.readFileSync(path.join(HOST_ASSETS, f), 'utf8')]).not.toEqual([f, expect.stringMatching(/github/i)]);
    for (const [, lt] of ofType('AWS::EC2::LaunchTemplate')) {
      expect(zlib.gunzipSync(Buffer.from(lt.Properties.LaunchTemplateData.UserData, 'base64')).toString('utf8')).not.toMatch(/github/i);
    }
    for (const d of [...meetDefs, ...baseDefs]) expect(JSON.stringify(d)).not.toMatch(/github/i);
  });
});

/**
 * The start script under sh with the host's base64 and a sha256sum stand-in that maps busybox's -c -s to GNU's
 * --check --status; the output file is a temporary file instead of /out/default.pdf. Its inode must stay, because
 * nginx mounted that very file before.
 */
describe('default-presentation: the start script', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'default-presentation-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = Buffer.from('%PDF-1.4 stand-in\n'.repeat(30));
  const sha = createHash('sha256').update(file).digest('hex');
  const out = path.join(dir, 'default.pdf');
  const standIns = 'sha256sum() { command sha256sum --check --status; }';
  const run = (env: Record<string, string>) => {
    fs.writeFileSync(out, '');
    const inode = fs.statSync(out).ino;
    const script = defaultPresentationStart(sha, file.length).replaceAll(DEFAULT_PRESENTATION_OUT, out);
    const r = spawnSync('sh', ['-c', `${standIns}\n${script}`], { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8', timeout: 10_000 });
    return { ...r, content: fs.readFileSync(out), sameInode: fs.statSync(out).ino === inode };
  };

  test('the stored file: written in place, checked, exit 0', () => {
    const r = run({ DEFAULT_PRESENTATION: file.toString('base64') });
    expect([r.status, r.stderr, r.stdout.trim(), r.content.equals(file), r.sameInode]).toEqual([0, '', `default-presentation: /www/default.pdf written (${file.length} bytes, SHA-256 ${sha})`, true, true]);
  });

  test.each([
    ['the deploy\'s placeholder', { DEFAULT_PRESENTATION: '{"placeholder":"abc"}' }],
    ['another file', { DEFAULT_PRESENTATION: Buffer.from('another').toString('base64') }],
    ['no value', {}],
  ])('%s: the file is emptied, exit 1 with the reason; meetings start without the slide', (_, env) => {
    const r = run(env as Record<string, string>);
    expect([r.status, r.stdout, r.stderr.trim(), r.content.length, r.sameInode]).toEqual([1, '', `default-presentation: the stored default.pdf is missing or its SHA-256 is not ${sha}; meetings start without the default slide`, 0, true]);
  });
});
