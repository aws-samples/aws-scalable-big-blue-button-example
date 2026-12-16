import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp, Layer } from '../lib/app';
import { BBB_WEB_ENTRY_POINT, BBB_WEB_START, OFFICE_CONVERT, OFFICE_CONVERT_PATH } from '../lib/bbb-slot-generation';
import { CONFIG_DIR, loadConfig, parseConfig } from '../lib/config';
import { PORTS } from '../lib/network-stack';
import { upstreamImage } from '../lib/upstream-image';

/**
 * The office conversion (collabora.enabled, landing S1-04): without the switch no part of it exists and bbb-web keeps
 * the image's conversion; with it the Fargate service behind its internal TLS load balancer, reachable only from the
 * BigBlueButton hosts, and bbb-web's own conversion, which checks the certificate. That the example's synth is byte for
 * byte main's is measured in the landing (diff -r of cdk.out), not here.
 * owner-order: 2026-12-02 ("mach EKS und Collabora fertig und beweise"; Office uploads as a switch, default off, 1 task)
 */

const newApp = (): App => new App({ context: require('../cdk.json').context, analyticsReporting: true });
type Resource = { Type: string; Properties: any };
type T = { Resources: Record<string, Resource> };
const all = (t: T, type: string): [string, Resource][] => Object.entries(t.Resources).filter(([, r]) => r.Type === type);

function build(change: (raw: Record<string, any>) => void): Record<Layer, T> {
  const { stage, ...raw } = JSON.parse(JSON.stringify(loadConfig('example', CONFIG_DIR)));
  change(raw);
  const stacks = buildApp(newApp(), parseConfig(stage, raw));
  return Object.fromEntries(Object.entries(stacks).map(([l, s]) => [l, Template.fromStack(s).toJSON()])) as Record<Layer, T>;
}
const bbbWeb = (media: T) => all(media, 'AWS::ECS::TaskDefinition').flatMap(([, r]) => r.Properties.ContainerDefinitions).filter((c: { Name: string }) => c.Name === 'bbb-web');
const groupId = (net: T, description: string) => all(net, 'AWS::EC2::SecurityGroup').find(([, r]) => r.Properties.GroupDescription === description)?.[0];

const off = build(() => undefined);
const on = build((r) => { r.collabora = { enabled: true, desiredCount: 2 }; });

test('collabora absent or false: no service, load balancer, group or repository, and bbb-web runs the image\'s conversion', () => {
  const disabled = build((r) => { r.collabora = { enabled: false }; });
  for (const layer of ['Network', 'Registry', 'Media'] as const) expect(disabled[layer]).toEqual(off[layer]);
  expect(JSON.stringify(off).toLowerCase()).not.toContain('collabora');
  for (const c of bbbWeb(off.Media)) expect(c.EntryPoint).toBeUndefined();
});

test('collabora.enabled: the service runs the pinned image behind an internal HTTPS load balancer that only the hosts reach', () => {
  const media = on.Media;
  const [, service] = all(media, 'AWS::ECS::Service').find(([id]) => id.startsWith('Collabora'))!;
  expect(service.Properties.DesiredCount).toBe(2);
  const [, task] = all(media, 'AWS::ECS::TaskDefinition').find(([, r]) => r.Properties.Family === 'bbb-example-collabora')!;
  expect(task.Properties).toMatchObject({ Cpu: '1024', Memory: '2048' });
  expect(JSON.stringify(task.Properties.ContainerDefinitions[0].Image)).toContain(upstreamImage('collabora').split('@')[1]);
  const [, lb] = all(media, 'AWS::ElasticLoadBalancingV2::LoadBalancer').find(([id]) => id.startsWith('Collabora'))!;
  expect(lb.Properties.Scheme).toBe('internal');
  const listeners = all(media, 'AWS::ElasticLoadBalancingV2::Listener').filter(([, r]) => JSON.stringify(r.Properties.LoadBalancerArn).includes('Collabora'));
  expect(listeners.map(([, r]) => [r.Properties.Protocol, r.Properties.Port])).toEqual([['HTTPS', 443]]);
  expect(all(media, 'AWS::Route53::HostedZone').map(([, r]) => r.Properties.Name)).toEqual(['collabora.conference.example.com.']);
  expect(all(on.Registry, 'AWS::ECR::Repository').map(([, r]) => r.Properties.RepositoryName)).toContain('docker-hub/collabora/code');

  // Ingress: the load balancer only HTTPS from the host group, the tasks only Collabora's port from the load balancer.
  const net = on.Network;
  const [hosts, balancer, tasks] = ['BigBlueButton hosts', 'Collabora load balancer: HTTPS only from the BigBlueButton hosts', 'Collabora tasks: reached only from their load balancer'].map((d) => groupId(net, d));
  const ingress = (group: string | undefined) => all(net, 'AWS::EC2::SecurityGroupIngress').filter(([, r]) => r.Properties.GroupId['Fn::GetAtt'][0] === group)
    .map(([, r]) => `${r.Properties.CidrIp ?? r.Properties.SourceSecurityGroupId['Fn::GetAtt'][0]} ${r.Properties.FromPort}`);
  expect(ingress(balancer)).toEqual([`${hosts} ${PORTS.https}`]);
  expect(ingress(tasks)).toEqual([`${balancer} ${PORTS.collabora}`]);
  for (const g of [balancer, tasks]) expect(all(net, 'AWS::EC2::SecurityGroup').find(([id]) => id === g)![1].Properties.SecurityGroupIngress).toBeUndefined();
});

test('collabora.enabled: bbb-web gets COLLABORA_URL and its own conversion, which checks the certificate', () => {
  const containers = bbbWeb(on.Media);
  expect(containers.length).toBeGreaterThan(0);
  for (const c of containers) {
    expect(c.Environment).toContainEqual({ Name: 'COLLABORA_URL', Value: 'https://collabora.conference.example.com/cool' });
    expect(c.EntryPoint).toEqual(BBB_WEB_ENTRY_POINT);
  }
  expect(BBB_WEB_ENTRY_POINT[2]).toContain(`cat > ${OFFICE_CONVERT_PATH} <<'CONVERT'\n${OFFICE_CONVERT}\nCONVERT\n`);
  expect(OFFICE_CONVERT).toMatch(/curl --fail .*--proto =https /);
  expect(OFFICE_CONVERT).not.toMatch(/ -k\b|--insecure|curl -[a-zA-Z]*k/);
});

/** local.bbb_web_start of terraform/modules/media/slots.tf: its heredoc, indentation and Terraform's escapes undone. */
function terraformStart(): string {
  const tf = fs.readFileSync(path.join(__dirname, '../../terraform/modules/media/slots.tf'), 'utf8');
  const lines = /bbb_web_start = chomp\(<<-EOT\n([\s\S]*?)\n *EOT\n/.exec(tf)![1].split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
  const text = lines.map((l) => l.slice(indent)).join('\n').replaceAll('${local.office_convert_path}', OFFICE_CONVERT_PATH);
  // No other interpolation or directive left, only the escaped $${ and %%{.
  expect(text).not.toMatch(/(^|[^$])\$\{|(^|[^%])%\{/);
  return text.replaceAll('$${', '${').replaceAll('%%{', '%{');
}
const convertOf = (start: string) => start.split("<<'CONVERT'\n")[1].split('\nCONVERT\n')[0];

test('both lines write the same bbb-web start', () => {
  expect(terraformStart()).toBe(BBB_WEB_START);
});

/**
 * bbb-web's start and conversion under sh, in both lines (landing S1-04b). A shell function stands in for curl: it
 * writes $BODY to --output (an empty file for an empty body, so that a status without a body still leaves a file to
 * remove), prints $CODE for --write-out '%{http_code}' and returns $EXIT, as curl does in each case
 * (exit 22: a status of 400 or above with --fail; 18: a cut transfer; 28: the time limit). No network is reached.
 */
describe.each([['CDK app', BBB_WEB_START], ['Terraform form', terraformStart()]])('%s: bbb-web start and office conversion under sh', (_, start) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'office-convert-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const curl = 'curl() { out=; wo=; while [ $# -gt 0 ]; do case $1 in --output) out=$2; shift;; --write-out) wo=$2; shift;; esac; shift; done; '
    + 'printf %s "$BODY" > "$out"; if [ "$wo" = "%{http_code}" ]; then printf %s "$CODE"; fi; return "$EXIT"; }';
  const convert = (code: string, exit: number, body: string) => {
    const src = path.join(dir, 'slides.pptx');
    const dst = path.join(dir, `slides-${code}-${exit}.pdf`);
    fs.writeFileSync(src, 'pptx');
    const r = spawnSync('sh', ['-c', `${curl}\n${convertOf(start)}`, 'convert', src, dst, 'pdf', '5'], {
      env: { PATH: '/usr/bin:/bin', COLLABORA_URL: 'https://collabora.conference.example.com/cool', CODE: code, EXIT: String(exit), BODY: body },
      encoding: 'utf8', timeout: 10_000,
    });
    return { status: r.status, pdf: fs.existsSync(dst) ? fs.readFileSync(dst, 'utf8') : undefined, part: fs.existsSync(`${dst}.part`) };
  };

  test('200, complete: the PDF is written, no part file is left', () => {
    expect(convert('200', 0, '%PDF-1.7 complete')).toEqual({ status: 0, pdf: '%PDF-1.7 complete', part: false });
  });
  test.each([
    ['204 No Content', '204', 0, ''],
    ['302 redirect, its body', '302', 0, '<html>moved</html>'],
    ['404 with --fail (curl exit 22)', '404', 22, 'not found'],
    ['200 cut off (curl exit 18)', '200', 18, '%PDF-1.7 cut'],
    ['200 past the time limit (curl exit 28)', '200', 28, '%PDF-1.7 cut'],
  ])('%s: exit 1, no PDF and no part file', (_, code, exit, body) => {
    expect(convert(code, exit, body)).toEqual({ status: 1, pdf: undefined, part: false });
  });

  // The start with the script's path and the image's /entrypoint.sh moved into the test's directory.
  const startWith = (target: string) => {
    const entry = path.join(dir, 'entrypoint.sh');
    const marker = path.join(dir, 'started');
    fs.writeFileSync(entry, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    fs.rmSync(marker, { force: true });
    expect(start.endsWith('\nexec /entrypoint.sh')).toBe(true);
    const script = start.replaceAll(OFFICE_CONVERT_PATH, target).replace(/exec \/entrypoint\.sh$/, `exec ${entry}`);
    const r = spawnSync('sh', ['-c', script, 'bbb-web'], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10_000 });
    return { status: r.status, started: fs.existsSync(marker) };
  };
  test('start: the script is written with mode 0755, then the image\'s entry point starts', () => {
    const target = path.join(dir, 'convert.sh');
    expect(startWith(target)).toEqual({ status: 0, started: true });
    expect(fs.readFileSync(target, 'utf8')).toBe(`${convertOf(start)}\n`);
    expect(fs.statSync(target).mode & 0o777).toBe(0o755);
  });
  test('start: the script cannot be written, so the container stops and the image\'s script (curl -k) never runs', () => {
    const r = startWith(path.join(dir, 'missing', 'convert.sh'));
    expect(r.started).toBe(false);
    expect(r.status).not.toBe(0);
  });
});
