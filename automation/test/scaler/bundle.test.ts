// The scaler as Lambda runs it (landing F9): index.scalerEks and index.scaler of the zip that `npm run build` writes
// (build.mjs; dist/automation.zip, which synth and the Terraform plan deploy; test/build.test.ts holds that two builds are
// byte-for-byte the same), each run a node process of its own with the real SDK clients of the bundle and their wire
// protocols, against the worlds of fake-eks.ts and fake-cloud.ts behind a fake AWS endpoint on 127.0.0.1
// (AWS_ENDPOINT_URL): no AWS call. The other tests run the TypeScript unbundled, where a class keeps its name; in the
// bundle esbuild renames classes (SetDesiredCapacityCommand2), and act-eks.ts dispatched on that name until F9.
// regression: F9 (PE2), the eks scaler fails every step on Lambda: platform eks has no SetDesiredCapacityCommand2
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { params, seeded } from '../scaler-world.ts';
import { unzip } from '../unzip.ts';
import { DOMAIN, ENV, FakeCloud } from './fake-cloud.ts';
import { EKS_ENV, FakeEks } from './fake-eks.ts';

const root = path.join(import.meta.dirname, '..', '..');
const SLOTS = [{ slot: 'g1-1', az: 'eu-central-1a' }, { slot: 'g1-2', az: 'eu-central-1b' }];
const NEVER = { timeZone: 'Europe/Berlin', windows: [{ days: ['sun' as const], fromHour: 3, toHour: 4 }], hostMaxAgeHours: 168 };

let dir: string;
let index: string;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-scaler-bundle-'));
  execFileSync(process.execPath, ['build.mjs', path.join(dir, 'out')], { cwd: root, encoding: 'utf8' });
  index = path.join(dir, 'index.js');
  fs.writeFileSync(index, unzip(fs.readFileSync(path.join(dir, 'out', 'automation.zip')))['index.js'].data);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

type Fake = { send(command: unknown): Promise<any> };
/** A command as the fakes read it: its SDK class name (unbundled, fake-cloud.ts dispatches on it) and its input. */
const command = (name: string, input: Record<string, unknown>) => ({ constructor: { name: `${name}Command` }, input });

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** awsQuery XML (Auto Scaling, ELB, SNS): lists as <member>. */
const queryXml = (v: unknown): string => {
  if (Array.isArray(v)) return v.map((x) => `<member>${queryXml(x)}</member>`).join('');
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === 'object') return Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `<${k}>${queryXml(x)}</${k}>`).join('');
  return esc(String(v));
};
/** ec2Query XML: lower-camel names, lists as <item>, a few names of their own. */
const EC2_NAMES: Record<string, string> = { Reservations: 'reservationSet', Instances: 'instancesSet', Tags: 'tagSet', State: 'instanceState', PublicIpAddress: 'ipAddress', BlockDeviceMappings: 'blockDeviceMapping', PrefixLists: 'prefixListSet', Entries: 'entrySet' };
const ec2Xml = (v: unknown): string => {
  if (Array.isArray(v)) return v.map((x) => `<item>${ec2Xml(x)}</item>`).join('');
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === 'object') {
    return Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => {
      const name = EC2_NAMES[k] ?? k[0].toLowerCase() + k.slice(1);
      return `<${name}>${ec2Xml(x)}</${name}>`;
    }).join('');
  }
  return esc(String(v));
};
/** A query request's form back into the SDK's input: `A.member.1.B` (awsQuery) and `A.1.B` (ec2Query) as lists. */
const EC2_LISTS: Record<string, string> = { Filter: 'Filters', Value: 'Values', InstanceId: 'InstanceIds', PrefixListId: 'PrefixListIds', AddEntry: 'AddEntries', RemoveEntry: 'RemoveEntries' };
function queryInput(form: URLSearchParams, ec2: boolean): Record<string, unknown> {
  const out: Record<string, any> = {};
  for (const [key, raw] of form) {
    if (key === 'Action' || key === 'Version') continue;
    const value = /^-?\d+$/.test(raw) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
    const parts = key.split('.').filter((p) => p !== 'member');
    let at = out;
    parts.forEach((p, n) => {
      const last = n === parts.length - 1;
      const next = parts[n + 1];
      const k: string | number = /^\d+$/.test(p) ? Number(p) - 1 : ec2 && next !== undefined && /^\d+$/.test(next) ? EC2_LISTS[p] ?? p : p;
      if (last) at[k] = value;
      else at = (at[k] ??= /^\d+$/.test(next) ? [] : {});
    });
  }
  return out;
}
/** JSON 1.0 (CloudWatch) carries times as epoch seconds. */
const seconds = (v: any): any => (v instanceof Date ? v.getTime() / 1000 : Array.isArray(v) ? v.map(seconds) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, seconds(x)])) : v);

/** The fake AWS endpoint: each wire request as a call of `cloud`'s fakes, their answer in the service's protocol. */
async function endpoint(clients: { autoscaling?: Fake; elb: Fake; ec2: Fake; cloudwatch: Fake; sns: Fake; secrets: Fake; lambda: Fake }) {
  const wire: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const target = String(req.headers['x-amz-target'] ?? '');
      const invoke = /^\/2015-03-31\/functions\/([^/]+)\/invocations/.exec(req.url ?? '');
      const form = new URLSearchParams(body.toString());
      const action = form.get('Action') ?? '';
      const service = /Credential=[^/]+\/[^/]+\/[^/]+\/([^/]+)\//.exec(String(req.headers.authorization))?.[1];
      wire.push(invoke ? `lambda.Invoke ${decodeURIComponent(invoke[1])}` : target ? target : `${service}.${action}`);
      const fail = (status: number, code: string, message: string, xml: 'query' | 'ec2' | 'json') => {
        if (xml === 'json') {
          res.writeHead(status, { 'content-type': 'application/x-amz-json-1.1', 'x-amzn-errortype': code });
          res.end(JSON.stringify({ __type: code, message }));
        } else {
          res.writeHead(status, { 'content-type': 'text/xml' });
          res.end(xml === 'ec2' ? `<Response><Errors><Error><Code>${code}</Code><Message>${esc(message)}</Message></Error></Errors><RequestID>r</RequestID></Response>`
            : `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${esc(message)}</Message></Error><RequestId>r</RequestId></ErrorResponse>`);
        }
      };
      try {
        if (invoke) {
          const a = await clients.lambda.send(command('Invoke', { FunctionName: decodeURIComponent(invoke[1]), Payload: new Uint8Array(body) }));
          res.writeHead(a.StatusCode ?? 200, { 'content-type': 'application/json', ...(a.FunctionError ? { 'x-amz-function-error': a.FunctionError } : {}) });
          res.end(Buffer.from(a.Payload ?? []));
        } else if (target.startsWith('secretsmanager.') || target.startsWith('GraniteServiceVersion20100801.')) {
          const [prefix, call] = target.split('.');
          const json = prefix === 'secretsmanager';
          const input = JSON.parse(body.toString() || '{}');
          for (const k of ['StartTime', 'EndTime']) if (typeof input[k] === 'number') input[k] = new Date(input[k] * 1000);
          try {
            const a = await (json ? clients.secrets : clients.cloudwatch).send(command(call, input));
            res.writeHead(200, { 'content-type': `application/x-amz-json-${json ? '1.1' : '1.0'}` });
            res.end(JSON.stringify(seconds(a)));
          } catch (e) {
            fail(400, (e as Error).name, (e as Error).message, 'json');
          }
        } else {
          const client = { autoscaling: clients.autoscaling, elasticloadbalancing: clients.elb, ec2: clients.ec2, sns: clients.sns }[service ?? ''];
          const ec2 = service === 'ec2';
          if (!client) return fail(400, 'UnknownService', `fake endpoint: ${service} ${action}`, ec2 ? 'ec2' : 'query');
          try {
            const a = await client.send(command(action, queryInput(form, ec2)));
            res.writeHead(200, { 'content-type': 'text/xml' });
            res.end(ec2 ? `<${action}Response><requestId>r</requestId>${ec2Xml(a)}</${action}Response>`
              : `<${action}Response><${action}Result>${queryXml(a)}</${action}Result><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></${action}Response>`);
          } catch (e) {
            fail(400, (e as Error).name, (e as Error).message, ec2 ? 'ec2' : 'query');
          }
        }
      } catch (e) {
        fail(500, 'InternalFailure', (e as Error).message, 'json');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, wire, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** One run of the bundle's `handler` at the world's time, as Lambda calls it; its log lines and its outcome. */
async function runBundled(handler: 'scaler' | 'scalerEks', env: Record<string, string>, url: string, now: number): Promise<string[]> {
  const home = fs.mkdtempSync(path.join(dir, 'home-'));
  // The world's clock instead of the real one: the handler reads Date.now when it is called.
  const script = 'const [h, t] = process.argv.slice(1); Date.now = () => Number(t); require("./index.js")[h]({}, { getRemainingTimeInMillis: () => 50000 })'
    + '.then((x) => console.log("RESULT " + JSON.stringify(x)), (x) => console.log("ERROR " + x.message));';
  try {
    const out = await new Promise<string>((resolve, reject) => execFile(process.execPath, ['-e', script, handler, String(now)], {
      cwd: dir, encoding: 'utf8', timeout: 20_000,
      env: { PATH: process.env.PATH, HOME: home, AWS_CONFIG_FILE: path.join(home, 'none'), AWS_SHARED_CREDENTIALS_FILE: path.join(home, 'none'), AWS_REGION: 'eu-central-1', AWS_ACCESS_KEY_ID: 'fake-access-key-id', AWS_SECRET_ACCESS_KEY: 'example', AWS_ENDPOINT_URL: url, AWS_EC2_METADATA_DISABLED: 'true', ...env },
    }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout + stderr))));
    return out.trim().split('\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const serverOf = (cloud: FakeCloud, slot: string) => cloud.servers.find((x) => x.url === `https://${slot}.bbb.${DOMAIN}/bigbluebutton/api`);

test('bundle, platform eks: the cold start of the zip\'s index.scalerEks scales slot g1-1 to 1, registers and enables its host in Scalelite, and annotates the Deployment', { timeout: 120_000 }, async () => {
  const cloud = await new FakeEks(SLOTS, seeded(1).next).start();
  const aws = await endpoint({ ...cloud.eksDeps(), lambda: cloud.eksLambda });
  const env = { ...EKS_ENV, SCALER_PARAMS: JSON.stringify(params({ minHosts: 1, maxHosts: 2, maintenance: NEVER, urgentAgeHours: 420 })) };
  const lines: string[] = [];
  try {
    for (let t = 0; t < 12 && serverOf(cloud, 'g1-1')?.state !== 'enabled'; t++) {
      cloud.advance();
      lines.push(...await runBundled('scalerEks', env, aws.url, cloud.now));
    }
  } finally {
    await aws.close();
    await cloud.stop();
  }
  const log = lines.join('\n');
  if (process.env.BUNDLE_DEBUG) console.log(JSON.stringify({ kubeOps: cloud.kubeOps, wire: aws.wire, scalelite: cloud.scaleliteCalls.map((c) => c.call), lines }, null, 1));
  assert.ok(!/platform eks has no/.test(log), log);
  assert.deepEqual(lines.filter((l) => l.startsWith('ERROR ')), [], 'every run without a failed step');
  assert.equal(cloud.replicas('g1-1'), 1, 'SetDesiredCapacity 1: replicas 1 of slot-g1-1');
  assert.ok(cloud.annotations('g1-1')['bbb-scaler/startedAt'], 'CreateOrUpdateTags: the start time is an annotation of the Deployment');
  assert.equal(serverOf(cloud, 'g1-1')?.state, 'enabled', 'AddServer and Enable through the probe');
  assert.ok(['scale', 'annotate'].every((op) => cloud.kubeOps.includes(op)), cloud.kubeOps.join(' '));
  assert.ok(cloud.scaleliteCalls.some((c) => c.call === 'addServer') && cloud.scaleliteCalls.some((c) => c.call === 'updateServer'), JSON.stringify(cloud.scaleliteCalls));
  assert.equal(cloud.replicas('g1-2'), 0, 'the minimum is one host');
  assert.ok(!aws.wire.some((w) => w.startsWith('autoscaling.')), 'no Auto Scaling call on eks');
});

test('bundle, platform eks: with the minimum down from 2 to 1, the zip\'s index.scalerEks drains a host, deletes its idle pod once with the short grace, scales it to 0 and clears its annotations', { timeout: 180_000 }, async () => {
  const cloud = await new FakeEks(SLOTS, seeded(1).next).start();
  const aws = await endpoint({ ...cloud.eksDeps(), lambda: cloud.eksLambda });
  const env = (minHosts: number) => ({ ...EKS_ENV, SCALER_PARAMS: JSON.stringify(params({ minHosts, maxHosts: 2, maintenance: NEVER, urgentAgeHours: 420 })) });
  const lines: string[] = [];
  try {
    for (let t = 0; t < 15 && !SLOTS.every((s) => serverOf(cloud, s.slot)?.state === 'enabled'); t++) {
      cloud.advance();
      lines.push(...await runBundled('scalerEks', env(2), aws.url, cloud.now));
    }
    assert.deepEqual(SLOTS.map((s) => serverOf(cloud, s.slot)?.state), ['enabled', 'enabled'], lines.join('\n'));
    assert.ok(SLOTS.every((s) => cloud.annotations(s.slot)['bbb-scaler/startedAt']), 'both started');
    for (let t = 0; t < 60 && (cloud.replicas('g1-1') + cloud.replicas('g1-2') > 1 || cloud.podDeletes.length === 0); t++) {
      cloud.advance();
      lines.push(...await runBundled('scalerEks', env(1), aws.url, cloud.now));
    }
  } finally {
    await aws.close();
    await cloud.stop();
  }
  if (process.env.BUNDLE_DEBUG) console.log(JSON.stringify({ kubeOps: cloud.kubeOps, scalelite: cloud.scaleliteCalls.map((c) => c.call), lines }, null, 1));
  assert.deepEqual(lines.filter((l) => l.startsWith('ERROR ') || l.startsWith('failed ')), [], 'every run without a failed step');
  const gone = SLOTS.find((s) => cloud.replicas(s.slot) === 0)!.slot;
  assert.deepEqual(cloud.podDeletes.map(({ instance, ...d }) => d), [{ slot: gone, graceSeconds: 30, meetings: 0, by: 'scaler' }], 'CompleteLifecycleAction or SetDesiredCapacity 0: one DELETE, short grace');
  assert.ok(cloud.kubeOps.includes('release'), cloud.kubeOps.join(' '));
  assert.equal(cloud.annotations(gone)['bbb-scaler/startedAt'], undefined, `DeleteTags: the start time of slot-${gone} is cleared (${JSON.stringify(cloud.annotations(gone))})`);
});

test('bundle, platform ecs: the cold start of the zip\'s index.scaler sends SetDesiredCapacity and CreateOrUpdateTags to Auto Scaling and enables the host in Scalelite', { timeout: 120_000 }, async () => {
  const cloud = new FakeCloud(SLOTS, seeded(1).next);
  const aws = await endpoint(cloud.deps());
  const env = { ...ENV, SCALER_PARAMS: JSON.stringify(params({ minHosts: 1, maxHosts: 2 })) };
  const lines: string[] = [];
  try {
    for (let t = 0; t < 12 && serverOf(cloud, 'g1-1')?.state !== 'enabled'; t++) {
      cloud.advance();
      lines.push(...await runBundled('scaler', env, aws.url, cloud.now));
    }
  } finally {
    await aws.close();
  }
  assert.deepEqual(lines.filter((l) => l.startsWith('ERROR ')), [], lines.join('\n'));
  assert.ok(aws.wire.includes('autoscaling.SetDesiredCapacity') && aws.wire.includes('autoscaling.CreateOrUpdateTags'), aws.wire.join(' '));
  assert.equal([...cloud.groups.values()].find((g) => g.slot === 'g1-1')!.desired, 1);
  assert.equal(serverOf(cloud, 'g1-1')?.state, 'enabled');
});
