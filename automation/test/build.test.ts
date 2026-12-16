import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DB_USERS_PROPERTIES } from '../src/db-users.ts';
import { DEFAULT_PRESENTATION } from '../src/default-presentation.ts';
import { GENERATION_GUARD_EKS_PROPERTIES, GENERATION_GUARD_PROPERTIES } from '../src/generation-guard.ts';
import { SCALER_EKS_ENV } from '../src/handlers/scaler-eks.ts';
import { KUBE_ENV } from '../src/kube.ts';
import { K8S_APPLY_PROPERTIES } from '../src/k8s-apply.ts';
import { QUIET_API_LOG, SETUP_COMMAND, SETUP_ENV } from '../src/greenlight-command.ts';
import { PROBE_ENV } from '../src/handlers/probe.ts';
import { RECORDING_FILES_ENV } from '../src/handlers/recording-files.ts';
import { RETENTION_ENV } from '../src/handlers/retention.ts';
import { HANDOFF_FILES_ENV, RECORDING_HANDOFF_ENV } from '../src/recording-handoff.ts';
import { PROBE_HOST_CALLS, PROBE_PARALLEL, SCALER_ENV } from '../src/handlers/scaler.ts';
import { deriveSmtpPassword } from '../src/smtp-password.ts';
import { unzip } from './unzip.ts';

const root = path.join(import.meta.dirname, '..');

test('the build makes one reproducible zip with all fifteen handlers and the setup command file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-build-'));
  try {
    const build = (out: string) => execFileSync(process.execPath, ['build.mjs', out], { cwd: root, encoding: 'utf8' });
    build(path.join(dir, 'a'));
    build(path.join(dir, 'b'));
    const a = fs.readFileSync(path.join(dir, 'a', 'automation.zip'));
    assert.deepEqual(a, fs.readFileSync(path.join(dir, 'b', 'automation.zip')));
    const entries = unzip(a);
    assert.deepEqual(Object.keys(entries), ['index.js', 'index.js.LEGAL.txt']);
    for (const e of Object.values(entries)) assert.deepEqual([e.mode, e.date], [0o100644, 0x21]);
    const extracted = path.join(dir, 'x');
    fs.mkdirSync(extracted);
    fs.writeFileSync(path.join(extracted, 'index.js'), entries['index.js'].data);
    const names = execFileSync(process.execPath, ['-e', 'console.log(Object.keys(require("./index.js")).sort().join(","))'], { cwd: extracted, encoding: 'utf8' }).trim();
    assert.equal(names, 'classify,dbUsers,decide,defaultPresentation,generationGuard,generationGuardEks,greenlightSetup,handoffFiles,k8sApply,kube,minimumHosts,probe,recordingFiles,recordingHandoff,retention,scaler,scalerEks,scalerParams,smtpPassword');
    // The decision core runs from the bundle as it is (the scaler handler wires it up).
    const run = 'const { decide } = require("./index.js"); const p = { seatsPerHost: 120, reserveSeats: 60, videosPerHostTarget: 60, cpuTargetPercent: 70, startTimeoutMin: 20, scaleInHoldMin: 15, quietMin: 10, offlineBrokenMin: 3, brokenCooldownMin: 30, drainNotifyHours: 12, heartbeatIntervalMin: 20, minHostsSchedule: { timeZone: "Europe/Berlin", windows: [] }, generation: "g1", minHosts: 1, maxHosts: 1 };'
      + ' console.log(JSON.stringify(decide({ scaleliteReachable: true, slots: [{ slot: "g1-1", az: "a", desired: 0, warm: false, targetHealthy: false, tags: {} }], marks: {} }, p, 0).map((a) => a.kind)))';
    assert.equal(execFileSync(process.execPath, ['-e', run], { cwd: extracted, encoding: 'utf8' }).trim(), '["SetDesired","Tag","PutMetrics"]');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'a', 'greenlight-setup.json'), 'utf8')), { ...SETUP_COMMAND, variables: SETUP_ENV, quietApiLog: QUIET_API_LOG });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'a', 'environment.json'), 'utf8')), { scaler: SCALER_ENV, probe: PROBE_ENV, retention: RETENTION_ENV, recordingFiles: RECORDING_FILES_ENV, recordingHandoff: RECORDING_HANDOFF_ENV, handoffFiles: HANDOFF_FILES_ENV, dbUsers: DB_USERS_PROPERTIES, generationGuard: GENERATION_GUARD_PROPERTIES, k8sApply: K8S_APPLY_PROPERTIES, scalerEks: SCALER_EKS_ENV, kube: KUBE_ENV, generationGuardEks: GENERATION_GUARD_EKS_PROPERTIES, defaultPresentation: DEFAULT_PRESENTATION, scalerProbeCalls: { hostsAtOnce: PROBE_PARALLEL, callsPerHost: PROBE_HOST_CALLS } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the decision core is pure: it imports nothing but its own types (no AWS SDK, no node: module)', () => {
  for (const file of ['decide.ts', 'scaler-types.ts']) {
    const imports = [...fs.readFileSync(path.join(root, 'src', file), 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.deepEqual(imports.filter((i) => i !== './scaler-types.ts'), [], file);
  }
});

/**
 * The bundle's db-users and smtp-password handlers as Lambda runs them (index.ts wiring, the real SDK clients, the real
 * sleep and clock), against a fake AWS endpoint on 127.0.0.1 that refuses one call as IAM does: no AWS call.
 * `answer` gives the reply per call (X-Amz-Target of a JSON call, Action of an IAM query call).
 */
async function runBundled(index: string, handler: string, event: unknown, remainingMs: number, answer: (call: string, body: string) => { status: number; type: string; body: string }) {
  const seen: { call: string; at: number }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const call = String(req.headers['x-amz-target'] ?? new URLSearchParams(body).get('Action'));
      seen.push({ call, at: Date.now() });
      const a = answer(call, body);
      res.writeHead(a.status, { 'content-type': a.type, ...(a.type.includes('json') && a.status >= 400 ? { 'x-amzn-errortype': JSON.parse(a.body).__type } : {}) });
      res.end(a.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-home-'));
  const script = 'const [h, e, r] = process.argv.slice(1); require("./index.js")[h](JSON.parse(e), { getRemainingTimeInMillis: () => Number(r) })'
    + '.then((x) => console.log("RESULT " + JSON.stringify(x)), (x) => console.log("ERROR " + x.message));';
  const started = Date.now();
  try {
    const out = await new Promise<string>((resolve, reject) => execFile(process.execPath, ['-e', script, handler, JSON.stringify(event), String(remainingMs)], {
      cwd: path.dirname(index), encoding: 'utf8', timeout: 20_000,
      env: { PATH: process.env.PATH, HOME: home, AWS_CONFIG_FILE: path.join(home, 'none'), AWS_SHARED_CREDENTIALS_FILE: path.join(home, 'none'), AWS_REGION: 'eu-central-1', AWS_ACCESS_KEY_ID: 'fake-access-key-id', AWS_SECRET_ACCESS_KEY: 'example', AWS_ENDPOINT_URL: `http://127.0.0.1:${port}`, AWS_EC2_METADATA_DISABLED: 'true' },
    }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout + stderr))));
    return { lines: out.trim().split('\n'), seen, started, ended: Date.now() };
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const json = (status: number, body: unknown) => ({ status, type: 'application/x-amz-json-1.1', body: JSON.stringify(body) });
const xml = (body: string) => ({ status: 200, type: 'text/xml', body: `<?xml version="1.0"?>${body}` });
const refusal = (action: string, extra = '') => json(400, { __type: 'AccessDeniedException', message: `User: arn:aws:sts::123456789012:assumed-role/r/bbb-example-helper is not authorized to perform: ${action} because no identity-based policy allows the ${action} action${extra}` });
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/;

test('the bundled helpers wait with the real sleep and clock, name each call without a digit suffix, and log no secret', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-bundle-'));
  try {
    execFileSync(process.execPath, ['build.mjs', path.join(dir, 'out')], { cwd: root, encoding: 'utf8' });
    const index = path.join(dir, 'index.js');
    fs.writeFileSync(index, unzip(fs.readFileSync(path.join(dir, 'out', 'automation.zip')))['index.js'].data);

    // db-users, GetSecretValue refused for good; the deadline 2.5 s after the start allows one wait of 1 s, not the next of 2 s.
    const users = { ClusterArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:c', MasterSecretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:admin', PasswordRotation: '0', Users: [{ Role: 'greenlight', Database: 'greenlight', SecretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:gl', CreateDb: 'false' }] };
    const db = await runBundled(index, 'dbUsers', users, 32_500, () => refusal('secretsmanager:GetSecretValue'));
    assert.deepEqual(db.seen.map((s) => s.call), ['secretsmanager.GetSecretValue', 'secretsmanager.GetSecretValue']);
    assert.ok(db.seen[1].at - db.seen[0].at >= 1000, `the real sleep: ${db.seen[1].at - db.seen[0].at} ms between the attempts`);
    const line = db.lines.find((l) => l.startsWith('GetSecretValue refused (attempt 1, '));
    assert.ok(line, db.lines.join('\n'));
    const at = Date.parse(ISO.exec(line)![0]);
    assert.ok(at >= db.started && at <= db.ended, 'the real clock');
    assert.match(db.lines.at(-1)!, /^ERROR GetSecretValue still refused after 2 attempt\(s\) over 1 s /);

    // smtp-password, the whole create; PutSecretValue refused for good, its text echoing the request (worst case).
    const SECRET_KEY = 'CanarySecretAccessKeyOnlyForThisTest0000';
    const smtp = await runBundled(index, 'smtpPassword', { UserName: 'u', SecretId: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:smtp', Region: 'eu-central-1' }, 32_500, (call, body) => {
      if (call === 'secretsmanager.GetSecretValue') return json(400, { __type: 'ResourceNotFoundException', message: 'Secrets Manager can\'t find the specified secret value for staging label: AWSCURRENT' });
      if (call === 'ListAccessKeys') return xml('<ListAccessKeysResponse><ListAccessKeysResult><AccessKeyMetadata/><IsTruncated>false</IsTruncated></ListAccessKeysResult></ListAccessKeysResponse>');
      if (call === 'CreateAccessKey') return xml(`<CreateAccessKeyResponse><CreateAccessKeyResult><AccessKey><UserName>u</UserName><AccessKeyId>AKIAIOSFODNN7EXAMPLE</AccessKeyId><Status>Active</Status><SecretAccessKey>${SECRET_KEY}</SecretAccessKey></AccessKey></CreateAccessKeyResult></CreateAccessKeyResponse>`);
      return refusal('secretsmanager:PutSecretValue', `; request ${body}`);
    });
    assert.deepEqual(smtp.seen.map((s) => s.call), ['secretsmanager.GetSecretValue', 'ListAccessKeys', 'CreateAccessKey', 'secretsmanager.PutSecretValue', 'secretsmanager.PutSecretValue']);
    const named = smtp.lines.filter((l) => / refused \(attempt |^ERROR /.test(l)).map((l) => l.replace(/^ERROR /, '').split(' ')[0]);
    assert.deepEqual(named, ['PutSecretValue', 'PutSecretValue']);
    assert.match(smtp.lines.find((l) => l.startsWith('PutSecretValue refused (attempt 1, '))!, /; request .*<redacted>/);
    for (const l of smtp.lines) for (const secret of [SECRET_KEY, deriveSmtpPassword(SECRET_KEY, 'eu-central-1')]) assert.ok(!l.includes(secret), `a secret in: ${l}`);
    assert.ok(!smtp.lines.some((l) => /\b[A-Z][A-Za-z]+Command\d*\b/.test(l)), 'a class name in the log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
