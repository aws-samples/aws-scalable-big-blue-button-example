// The Kubernetes client (src/k8s.ts) and the applier (src/k8s-apply.ts) against a fake API server on 127.0.0.1
// (test/k8s-fake.ts; node:http in place of node:https), and one TLS exchange with a CA made here by openssl.
// No network beyond loopback, no AWS call: the EKS token is checked by signing it again by hand.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import { ApplyError, applied, applyManifests, AVAILABLE_MS, AVAILABLE_POLL_MS, check, FIELD_MANAGER, FIRST_RETRY_MS, k8sApplyHelper, KINDS, REQUEST_MS, RETRY_MS, secretName } from '../src/k8s-apply.ts';
import type { Transport } from '../src/k8s.ts';
import { ATTEMPTS, backoff, BACKOFF_CAP_MS, eksToken, K8sError, k8sClient, MAX_BYTES, resourcePath, TIMEOUT_MS, TOKEN_PREFIX, toError } from '../src/k8s.ts';
import type { K8sOptions } from '../src/k8s.ts';
import { FakeK8s, status } from './k8s-fake.ts';

const CREDS = { accessKeyId: 'TESTACCESSKEY', secretAccessKey: 'test-secret-key', sessionToken: 'test/session+token=' };
const NOW = new Date('2026-12-02T19:30:00Z');
const PEM = (body: string) => Buffer.from(`-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`).toString('base64');
const CLUSTER = { name: 'bbb-test', region: 'eu-central-1', endpoint: 'https://abc.gr7.eu-central-1.eks.amazonaws.com', caData: PEM('MIIB') };
const FM = { fieldManager: 'bbb-applier', force: false };

let fake: FakeK8s;
const sleeps: number[] = [];
const client = (extra: Partial<K8sOptions> = {}) => k8sClient({ cluster: CLUSTER, credentials: async () => CREDS, transport: fake.transport, sleep: async (ms) => { sleeps.push(ms); }, now: () => NOW, ...extra });
const cm = (name: string, data: Record<string, string>, namespace = 'bbb-media') => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace }, data });
/** What every pod template of bbb-media carries since landing E04d: no service account token, a node pool bbb-gN. */
const mediaPod = { automountServiceAccountToken: false, nodeSelector: { 'karpenter.sh/nodepool': 'bbb-g1' } };
/** Since landing E04e also the generation as the label bbb-generation, which names the pool bbb-g1. */
const mediaTemplate = { metadata: { labels: { 'bbb-generation': 'g1' } }, spec: mediaPod };
const TG = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/g1-1/0123456789abcdef';
const CM_PATH = '/api/v1/namespaces/bbb-media/configmaps';
const POD = '/api/v1/namespaces/bbb-media/pods/g1-1-abc';
const podRef = { apiVersion: 'v1', plural: 'pods', namespace: 'bbb-media', name: 'g1-1-abc' };

before(async () => { fake = await new FakeK8s().start(); });
after(() => fake.stop());
beforeEach(() => { fake.requests.length = 0; fake.canned.clear(); sleeps.length = 0; });

/** SigV4 query signing after the AWS documentation, independent of @smithy/signature-v4. */
function signAgain(url: URL, secret: string): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const q = [...url.searchParams].filter(([k]) => k !== 'X-Amz-Signature').map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join('&');
  const amzDate = url.searchParams.get('X-Amz-Date')!;
  const scope = `${amzDate.slice(0, 8)}/eu-central-1/sts/aws4_request`;
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const canonical = ['GET', '/', q, `host:${url.host}`, `x-k8s-aws-id:${CLUSTER.name}`, '', 'host;x-k8s-aws-id', sha('')].join('\n');
  const hmac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();
  const key = ['eu-central-1', 'sts', 'aws4_request'].reduce(hmac, hmac(`AWS4${secret}`, amzDate.slice(0, 8)));
  return createHmac('sha256', key).update(['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n')).digest('hex');
}

test('token: k8s-aws-v1. and the base64url of a presigned regional STS GetCallerIdentity URL with x-k8s-aws-id signed', async () => {
  const token = await eksToken(CLUSTER, CREDS, NOW);
  assert.ok(token.startsWith(TOKEN_PREFIX));
  assert.match(token.slice(TOKEN_PREFIX.length), /^[A-Za-z0-9_-]+$/, 'base64url, no padding');
  const url = new URL(Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url').toString());
  assert.equal(url.origin + url.pathname, 'https://sts.eu-central-1.amazonaws.com/');
  assert.deepEqual(Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'X-Amz-Signature')), {
    Action: 'GetCallerIdentity', Version: '2011-06-15', 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': 'TESTACCESSKEY/20261202/eu-central-1/sts/aws4_request', 'X-Amz-Date': '20261202T193000Z',
    'X-Amz-Expires': '60', 'X-Amz-SignedHeaders': 'host;x-k8s-aws-id', 'X-Amz-Security-Token': CREDS.sessionToken,
  });
  assert.equal(url.searchParams.get('X-Amz-Signature'), signAgain(url, CREDS.secretAccessKey));
});

test('requests: the bearer token on every call, JSON accepted, the server-side apply type, field manager and force in the query', async () => {
  const c = client();
  await c.apply({ apiVersion: 'v1', plural: 'configmaps', namespace: 'bbb-media', name: 'a' }, cm('a', { k: 'v' }), { fieldManager: 'bbb-applier', force: true });
  await c.patch({ apiVersion: 'v1', plural: 'configmaps', namespace: 'bbb-media', name: 'a' }, { metadata: { labels: { x: 'y' } } });
  const [apply, patch] = fake.requests;
  assert.equal(apply.headers.authorization, `Bearer ${await eksToken(CLUSTER, CREDS, NOW)}`);
  assert.equal(patch.headers.authorization, apply.headers.authorization);
  assert.deepEqual([apply.method, apply.path, apply.headers['content-type'], apply.headers.accept, apply.query.get('fieldManager'), apply.query.get('force')],
    ['PATCH', `${CM_PATH}/a`, 'application/apply-patch+yaml', 'application/json', 'bbb-applier', 'true']);
  assert.equal(patch.headers['content-type'], 'application/merge-patch+json');
});

test('TLS: the cluster CA is the only trust, the certificate is verified, the endpoint must be https', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k8s-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  ssl('req', '-x509', ...ec, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=test cluster CA');
  ssl('req', '-x509', ...ec, '-keyout', 'other.key', '-out', 'other.pem', '-days', '1', '-subj', '/CN=other CA');
  ssl('req', ...ec, '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=kubernetes');
  fs.writeFileSync(path.join(dir, 'san.ext'), 'subjectAltName=IP:127.0.0.1\n');
  ssl('x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '1', '-extfile', 'san.ext');
  const read = (f: string) => fs.readFileSync(path.join(dir, f));
  const server = https.createServer({ key: read('srv.key'), cert: read('srv.pem') }, (req, res) => res.end(JSON.stringify({ ...cm('a', {}), seen: req.headers.authorization?.slice(0, 18) })));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const endpoint = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ref = { apiVersion: 'v1', plural: 'configmaps', namespace: 'bbb-media', name: 'a' };
  // Default transport (node:https), clock and wait.
  const real = (caData: string, e = endpoint) => k8sClient({ cluster: { ...CLUSTER, endpoint: e, caData }, credentials: CREDS });
  assert.equal((await real(read('ca.pem').toString('base64')).get(ref))?.seen, 'Bearer k8s-aws-v1.');
  await assert.rejects(real(read('other.pem').toString('base64')).get(ref), /certificate/);
  for (const e of [endpoint.replace('https', 'http'), `${endpoint}/x`, `${endpoint}/?a=1`, `https://u:p@127.0.0.1`]) assert.throws(() => real(PEM('x'), e), /must be https/);
  assert.throws(() => real(Buffer.from('not a pem').toString('base64')), /not the base64 of a PEM/);
});

test('apply: created, changed and unchanged per object, in phase order, the second run unchanged', async () => {
  const logs: string[] = [];
  const list = [
    { apiVersion: 'eks.amazonaws.com/v1', kind: 'TargetGroupBinding', metadata: { name: 'g1-1', namespace: 'bbb-media' }, spec: { serviceRef: { name: 'g1-1', port: 443 }, targetGroupARN: TG } },
    { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'g1-1', namespace: 'bbb-media' }, spec: { replicas: 0, template: mediaTemplate } },
    cm('host-files', { a: '1' }),
    { apiVersion: 'karpenter.sh/v1', kind: 'NodePool', metadata: { name: 'bbb-g1' }, spec: {} },
    { apiVersion: 'eks.amazonaws.com/v1', kind: 'NodeClass', metadata: { name: 'bbb-media' }, spec: {} },
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'bbb-media' } },
  ];
  const first = await applyManifests(client(), list, { ...FM, log: (l) => logs.push(l) });
  assert.deepEqual(first.map((r) => `${r.kind}:${r.result}`), ['Namespace:created', 'NodeClass:created', 'ConfigMap:created', 'NodePool:created', 'Deployment:created', 'TargetGroupBinding:created']);
  assert.deepEqual(fake.requests.filter((r) => r.method === 'PATCH').map((r) => r.path), [
    '/api/v1/namespaces/bbb-media', '/apis/eks.amazonaws.com/v1/nodeclasses/bbb-media', `${CM_PATH}/host-files`,
    '/apis/karpenter.sh/v1/nodepools/bbb-g1', '/apis/apps/v1/namespaces/bbb-media/deployments/g1-1', '/apis/eks.amazonaws.com/v1/namespaces/bbb-media/targetgroupbindings/g1-1',
  ]);
  assert.equal(logs[2], 'k8s-apply: ConfigMap bbb-media/host-files: created');
  assert.equal(logs[1], 'k8s-apply: NodeClass bbb-media: created');
  list[2] = cm('host-files', { a: '2' });
  const second = await applyManifests(client(), list, { ...FM, log: () => {} });
  assert.deepEqual(second.map((r) => r.result), ['unchanged', 'unchanged', 'changed', 'unchanged', 'unchanged', 'unchanged']);
  // Every kind of the table names its reason, and the table is what the applier allows.
  for (const [kind, rule] of Object.entries(KINDS)) assert.ok(rule.reason.length > 20, kind);
});

test('allowlist: a refused kind, apiVersion, namespace or duplicate refuses the whole list before any call', async () => {
  const bad = [
    { apiVersion: 'v1', kind: 'Secret', metadata: { name: 's', namespace: 'bbb-media' }, data: { password: 'aGVsbG8=' } },
    { apiVersion: 'apiextensions.k8s.io/v1', kind: 'CustomResourceDefinition', metadata: { name: 'x.example.com' } },
    { apiVersion: 'apps/v1', kind: 'DaemonSet', metadata: { name: 'd', namespace: 'bbb-media' } },
    { apiVersion: 'apps/v1', kind: 'toString', metadata: { name: 'd', namespace: 'bbb-media' } },
    { apiVersion: 'extensions/v1beta1', kind: 'Deployment', metadata: { name: 'old', namespace: 'bbb-media' }, spec: { template: mediaTemplate } },
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'no-ns' } },
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'n', namespace: 'x' } },
    cm('twice', {}), cm('twice', {}),
    null, { kind: 'ConfigMap' },
  ];
  const err: ApplyError = await applyManifests(client(), [cm('fine', {}), ...bad], { ...FM, log: () => {} }).catch((e) => e);
  assert.ok(err instanceof ApplyError);
  assert.deepEqual(err.message.split('\n').slice(1), [
    'manifest 1 (Secret s): kind Secret is not allowed: a secret value never sits in a manifest; use a SecretProviderClass (Secrets Manager)',
    'manifest 2 (CustomResourceDefinition x.example.com): kind CustomResourceDefinition is not allowed: Auto Mode and the add-ons bring their CRDs; this applier never installs one',
    'manifest 3 (DaemonSet d): kind DaemonSet is not allowed',
    'manifest 4 (toString d): kind toString is not allowed',
    'manifest 5 (Deployment old): apiVersion must be apps/v1',
    'manifest 6 (ConfigMap no-ns): needs metadata.namespace',
    'manifest 7 (Namespace n): is cluster-wide and takes no metadata.namespace',
    'manifest 9 (ConfigMap twice): appears twice',
    'manifest 10: not an object with kind and metadata.name',
    'manifest 11: not an object with kind and metadata.name',
  ]);
  assert.match(err.message, /^k8s-apply: 10 manifest\(s\) refused, nothing applied/);
  assert.deepEqual([err.done, fake.requests], [[], []]);
});

test('errors: 404 is absent, 409 and 422 fail at once with reason and fields, 429 and 5xx are retried, 5xx at most ATTEMPTS times', async () => {
  const c = client();
  const ref = { apiVersion: 'v1', plural: 'configmaps', namespace: 'bbb-media', name: 'e' };
  assert.equal(await c.get(ref), undefined);
  fake.queue(`PATCH ${CM_PATH}/e`, { status: 409, body: status(409, 'Conflict', 'Apply failed with 1 conflict: conflict with "kubectl": .data.k', [{ field: '.data.k', reason: 'FieldManagerConflict', message: 'conflict with "kubectl"' }]) });
  const conflict: K8sError = await c.apply(ref, cm('e', { k: 'v' }), FM).catch((e) => e);
  assert.deepEqual([conflict.status, conflict.reason, conflict.causes, conflict.message], [409, 'Conflict', [{ field: '.data.k', reason: 'FieldManagerConflict' }], 'HTTP 409 Conflict: Apply failed with 1 conflict: conflict with "…": .data.k']);
  fake.queue(`PATCH ${CM_PATH}/e`, { status: 422, body: status(422, 'Invalid', 'ConfigMap "e" is invalid') });
  assert.equal((await c.apply(ref, cm('e', {}), FM).catch((e) => e)).reason, 'Invalid');
  assert.deepEqual(sleeps, [], 'no retry on 404, 409 or 422');

  fake.queue(`GET ${CM_PATH}/e`, { status: 429, body: status(429, 'TooManyRequests', 'slow down'), headers: { 'retry-after': '3' } }, { status: 503, body: '<html>proxy</html>' });
  assert.equal(await c.get(ref), undefined);
  assert.deepEqual(sleeps, [3000, 500], 'Retry-After when longer, else doubling');
  sleeps.length = 0;
  fake.queue(`GET ${CM_PATH}/e`, ...Array.from({ length: ATTEMPTS }, () => ({ status: 500, body: status(500, 'InternalError', 'etcd') })));
  const failed: K8sError = await c.get(ref).catch((e) => e);
  assert.deepEqual([failed.status, failed.reason, sleeps], [500, 'InternalError', [250, 500, 1000, 2000]]);
  assert.equal(fake.requests.filter((r) => r.method === 'GET').length, 1 + 3 + ATTEMPTS);
  assert.deepEqual([backoff(9, undefined), backoff(1, '60'), backoff(1, 'soon')], [BACKOFF_CAP_MS, BACKOFF_CAP_MS, 250]);
  assert.deepEqual([toError(502, '<html>').message, toError(400, '{"kind":"List"}').reason, toError(500, '{"kind":"Status","details":{"causes":[{}]}}').causes], ['HTTP 502', '', [{ field: '', reason: '' }]]);
  // A 3xx is not followed.
  fake.queue(`GET ${CM_PATH}/e`, { status: 302, body: '', headers: { location: 'https://elsewhere.example.com/' } });
  assert.equal((await c.get(ref).catch((e) => e)).status, 302);
});

test('delete once: one DELETE with the grace and the uid read; a pod already terminating gets none; a DELETE after 5xx is not repeated', async () => {
  const c = client();
  fake.seed(POD, { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'g1-1-abc', namespace: 'bbb-media' } });
  assert.equal(await c.remove(podRef, 1), 'deleted');
  const deletes = () => fake.requests.filter((r) => r.method === 'DELETE');
  assert.deepEqual(JSON.parse(deletes()[0].body), { kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: 1, preconditions: { uid: fake.object(POD)!.metadata.uid } });
  // F-3: a second, shorter grace would not end a pod sleeping in preStop; the client does not send it.
  assert.equal(await c.remove(podRef, 0), 'already-deleting');
  assert.equal(deletes().length, 1);
  assert.equal(await c.remove({ ...podRef, name: 'gone' }, 1), 'absent');

  fake.seed(`${POD}2`, { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'g1-1-abc2', namespace: 'bbb-media' } });
  const ref2 = { ...podRef, name: 'g1-1-abc2' };
  fake.queue(`DELETE ${POD}2`, { status: 503, body: status(503, 'ServiceUnavailable', 'x') });
  assert.equal((await c.remove(ref2, 30).catch((e: K8sError) => e) as K8sError).status, 503);
  assert.equal(deletes().length, 2, 'no second DELETE after a 5xx');
  fake.queue(`DELETE ${POD}2`, { status: 429, body: status(429, 'TooManyRequests', 'x') }, { status: 404, body: status(404, 'NotFound', 'x') });
  assert.equal(await c.remove(ref2, 30), 'absent', 'a 429 was not acted on: retried');
  await assert.rejects(c.remove(ref2, -1), /whole number/);
  await assert.rejects(c.remove(ref2, 1.5), /whole number/);
});

test('list by label selector, merge patch of labels, status and scale', async () => {
  const c = client();
  for (const [n, gen] of [['g1-1', 'g1'], ['g1-2', 'g1'], ['g2-1', 'g2']]) fake.seed(`/apis/apps/v1/namespaces/bbb-media/deployments/${n}`, { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: n, namespace: 'bbb-media', labels: { gen } }, spec: { replicas: 0 } });
  const deployments = { apiVersion: 'apps/v1', plural: 'deployments', namespace: 'bbb-media' };
  assert.deepEqual((await c.list(deployments, 'gen=g1')).map((d) => d.metadata.name), ['g1-1', 'g1-2']);
  assert.equal((await c.list(deployments)).length, 3);
  assert.equal(fake.requests[0].query.get('labelSelector'), 'gen=g1');
  const one = { ...deployments, name: 'g1-2' };
  assert.deepEqual((await c.patch(one, { spec: { replicas: 1 } }, 'scale')).spec, { replicas: 1 });
  await c.patch(one, { status: { observed: true } }, 'status');
  const labelled = await c.patch(one, { metadata: { labels: { drain: 'yes' } } });
  assert.deepEqual(labelled.metadata.labels, { gen: 'g1', drain: 'yes' });
  assert.deepEqual(fake.requests.slice(2).map((r) => r.path.split('/').slice(-2).join('/')), ['g1-2/scale', 'g1-2/status', 'deployments/g1-2']);
  await assert.rejects(c.list({ ...one }), /collection, not a name/);
});

test('paths: only API versions, plural names, DNS-1123 names and the two subresources reach the URL', async () => {
  assert.equal(resourcePath({ apiVersion: 'v1', plural: 'namespaces', name: 'bbb-media' }), '/api/v1/namespaces/bbb-media');
  assert.equal(resourcePath({ apiVersion: 'apps/v1', plural: 'deployments', namespace: 'n', name: 'd' }, 'scale'), '/apis/apps/v1/namespaces/n/deployments/d/scale');
  for (const [ref, sub, why] of [
    [{ apiVersion: '../v1', plural: 'pods' }, undefined, /API version/],
    [{ apiVersion: 'v1', plural: 'pods/x' }, undefined, /plural/],
    [{ apiVersion: 'v1', plural: 'pods', namespace: 'a/../b' }, undefined, /namespace/],
    [{ apiVersion: 'v1', plural: 'pods', name: '..' }, undefined, /name/],
    [{ apiVersion: 'v1', plural: 'pods', name: 'a'.repeat(254) }, undefined, /name/],
    [{ apiVersion: 'v1', plural: 'pods', name: 'a' }, 'exec', /status or scale/],
    [{ apiVersion: 'v1', plural: 'pods' }, 'status', /needs a name/],
  ] as const) assert.throws(() => resourcePath(ref, sub), why);
  const c = client();
  await assert.rejects(c.apply({ apiVersion: 'v1', plural: 'configmaps', namespace: 'n', name: 'a' }, cm('a', {}), { fieldManager: '', force: false }), /fieldManager/);
  await assert.rejects(c.apply({ apiVersion: 'v1', plural: 'configmaps', namespace: 'n', name: 'a' }, cm('a', {}), { fieldManager: 'x'.repeat(129), force: false }), /fieldManager/);
  assert.equal(fake.requests.length, 0);
});

test('limits: an answer above MAX_BYTES, no answer within the timeout, a cut answer, a refused connection', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url!.endsWith('/big')) { res.writeHead(200); res.end(Buffer.alloc(MAX_BYTES + 1, 32)); return; }
    if (req.url!.endsWith('/cut')) { res.writeHead(200, { 'content-length': '100' }); res.write('{"a'); setTimeout(() => res.socket!.destroy(), 20); return; }
    // slow: never answers
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  // Only the slow answer meets the 300 ms limit; the others get a minute, so that a loaded host cannot turn the 16 MB
  // answer or the cut one into a timeout (landing E04f: with one 300 ms limit for all, 2 of 48 runs at host load 50
  // failed on the 16 MB answer with "no complete answer within 300 ms").
  const c = (p: number, timeoutMs = 60_000) => k8sClient({ cluster: CLUSTER, credentials: CREDS, timeoutMs, transport: (url, o, done) => http.request({ host: '127.0.0.1', port: p, path: url.pathname, method: o.method, headers: o.headers }, done) });
  const ref = (name: string) => ({ apiVersion: 'v1', plural: 'configmaps', namespace: 'n', name });
  await assert.rejects(c(port).get(ref('big')), /above 16777216 bytes/);
  await assert.rejects(c(port, 300).get(ref('slow')), /no complete answer within 300 ms/);
  await assert.rejects(c(port).get(ref('cut')), /aborted|ECONNRESET/);
  const closed = http.createServer();
  await new Promise<void>((ok) => closed.listen(0, '127.0.0.1', ok));
  const closedPort = (closed.address() as AddressInfo).port;
  await new Promise((ok) => closed.close(ok));
  await assert.rejects(c(closedPort).get(ref('x')), /ECONNREFUSED/);
});

test('no secret value in a log line, a report or an error, and no token in any of them', async () => {
  const SECRET = 'S3CRET-do-not-print-4711';
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);
  const list = [cm('ok', { a: '1' }), cm('leaky', { password: SECRET })];
  fake.queue(`PATCH ${CM_PATH}/leaky`, { status: 422, body: status(422, 'Invalid', `ConfigMap "leaky" is invalid: data.password: Invalid value: "${SECRET}": too secret`, [{ field: 'data.password', reason: 'FieldValueInvalid', message: `Invalid value: "${SECRET}"` }]) });
  const err: ApplyError = await applyManifests(client(), list, { ...FM, log }).catch((e) => e);
  assert.equal(err.message, 'k8s-apply: ConfigMap bbb-media/leaky: HTTP 422 Invalid: ConfigMap "…" is invalid: data.password: Invalid value: "…": too secret');
  assert.deepEqual(err.done, [{ kind: 'ConfigMap', namespace: 'bbb-media', name: 'ok', result: 'created' }]);
  const token = await eksToken(CLUSTER, CREDS, NOW);
  const everything = JSON.stringify([logs, err.message, err.done, (err.cause as Error).message, (err.cause as K8sError).causes, String(err.stack)]);
  for (const s of [SECRET, token, CREDS.secretAccessKey, CREDS.sessionToken]) assert.ok(!everything.includes(s), s);
});

// Landing E04c, finding 1 of the E04b verifier: every Role and ClusterRole of the list starts with bbb-.
const NOT_BBB = "name must start with bbb-: a built-in role such as cluster-admin, admin, edit or view is never replaced";

// Landing E04, finding 1 of the E03 verifier: a name or namespace that is no DNS-1123 name refuses the whole list
// before the first call (it used to fail only when that object's turn came, after the objects before it).
test('names: a name or namespace that is not DNS-1123 refuses the whole list before any call', async () => {
  const list = [cm('fine-e04', {}), cm('Bad/Name', {}), cm('ok-e04', {}, 'bbb_media'), { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'bbb:scaler' }, rules: [] }];
  const err: ApplyError = await applyManifests(client(), list, { ...FM, log: () => {} }).catch((e) => e);
  assert.deepEqual(err.message.split('\n').slice(1), [
    'manifest 1 (ConfigMap Bad/Name): metadata.name is not a DNS-1123 name',
    'manifest 2 (ConfigMap ok-e04): metadata.namespace is not a DNS-1123 name',
    'manifest 3 (ClusterRole bbb:scaler): metadata.name is not a DNS-1123 name',
    `manifest 3 (ClusterRole bbb:scaler): ${NOT_BBB}`,
  ]);
  assert.deepEqual([err.done, fake.requests], [[], []]);
});

// Landing E04, finding 2 of the E03 verifier: the kinds are a typo guard; this is the content guard.
test('content: bindings to cluster-admin, to a role outside the list or to system: subjects, wildcard and escalating roles, secrets and pod or node subresources, host paths and kube-system are refused', () => {
  const crb = (name: string, role: string, subject: object) => ({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: role }, subjects: [subject] });
  const role = (name: string, rule: object) => ({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name }, rules: [rule] });
  const deploy = (name: string, namespace: string, pod: object) => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace }, spec: { template: { metadata: { labels: namespace === 'bbb-media' ? { 'bbb-generation': 'g1' } : {} }, spec: { automountServiceAccountToken: false, securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, ...pod } } } });
  const c = (name: string, securityContext: object) => ({ name, image: 'x', securityContext });
  const bad = [
    crb('a', 'cluster-admin', { kind: 'Group', name: 'bbb-scaler' }),
    crb('b', 'view', { kind: 'Group', name: 'system:authenticated' }),
    crb('c', 'view', { kind: 'Group', name: 'system:unauthenticated' }),
    { ...crb('d', 'view', { kind: 'User', name: 'system:anonymous' }), kind: 'RoleBinding', metadata: { name: 'd', namespace: 'bbb-media' }, roleRef: { kind: 'ClusterRole', name: 'cluster-admin' } },
    role('e', { apiGroups: ['*'], resources: ['pods'], verbs: ['get'] }),
    role('f', { apiGroups: [''], resources: ['*'], verbs: ['escalate', 'bind', 'impersonate', '*'] }),
    { ...role('g', {}), aggregationRule: { clusterRoleSelectors: [] }, rules: [{ nonResourceURLs: ['/api/*'], verbs: ['get'] }] },
    deploy('h', 'bbb-frontend', { hostPID: true, hostIPC: true, hostNetwork: true, volumes: [{ name: 'root', hostPath: { path: '/' } }], containers: [c('x', { privileged: true, capabilities: { add: ['NET_ADMIN', 'SYS_ADMIN'] } })] }),
    { ...deploy('i', 'kube-system', {}), kind: 'Job', apiVersion: 'batch/v1' },
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'kube-system' } },
    cm('j', {}, 'default'),
    // Verifier E04 probes B01 to B04: built-in roles carry rights the guard never sees (B03 holds escalate on clusterroles).
    crb('k', 'system:controller:clusterrole-aggregation-controller', { kind: 'Group', name: 'bbb-scaler' }),
    crb('l', 'admin', { kind: 'Group', name: 'bbb-scaler' }),
    crb('m', 'edit', { kind: 'Group', name: 'bbb-scaler' }),
    crb('n', 'eks:addon-manager', { kind: 'Group', name: 'bbb-scaler' }),
    { ...crb('o', 'bbb-scaler', { kind: 'Group', name: 'bbb-scaler' }), roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'bbb-scaler' } },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'p', namespace: 'bbb-turn' }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'q' }, subjects: [{ kind: 'Group', name: 'bbb-scaler' }] },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'q', namespace: 'bbb-media' }, rules: [] },
    // B07 to B09 and the other subresources that hand out more than they say.
    role('r', { apiGroups: [''], resources: ['secrets', 'serviceaccounts/token', 'pods/exec', 'pods/attach', 'pods/portforward', 'nodes/proxy', 'Secrets'], verbs: ['get', 'create'] }),
    // B13, B14: a volume that gives a claim the host's file system without a hostPath in any pod template.
    { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 's' }, spec: { capacity: { storage: '1Gi' }, accessModes: ['ReadWriteOnce'], hostPath: { path: '/' } } },
    { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 't' }, spec: { capacity: { storage: '1Gi' }, accessModes: ['ReadWriteOnce'], local: { path: '/' } } },
    // Mutants V12, V18, V19 of the E04 verifier: initContainers, Job and StatefulSet templates outside kube-system.
    { ...deploy('u', 'bbb-frontend', { initContainers: [c('init', { privileged: true })], containers: [c('app', {})] }), kind: 'StatefulSet' },
    { ...deploy('v', 'bbb-frontend', { hostPID: true, containers: [c('app', { capabilities: { add: ['SYS_PTRACE'] } })] }), kind: 'Job', apiVersion: 'batch/v1' },
  ];
  assert.deepEqual(check(bad).problems, [
    'manifest 0 (ClusterRoleBinding a): binds cluster-admin',
    'manifest 0 (ClusterRoleBinding a): roleRef ClusterRole cluster-admin is no role of this list',
    'manifest 1 (ClusterRoleBinding b): binds the Group system:authenticated',
    'manifest 1 (ClusterRoleBinding b): roleRef ClusterRole view is no role of this list',
    'manifest 2 (ClusterRoleBinding c): binds the Group system:unauthenticated',
    'manifest 2 (ClusterRoleBinding c): roleRef ClusterRole view is no role of this list',
    'manifest 3 (RoleBinding d): binds cluster-admin',
    'manifest 3 (RoleBinding d): binds the User system:anonymous',
    'manifest 3 (RoleBinding d): roleRef ClusterRole cluster-admin is no role of this list',
    `manifest 4 (ClusterRole e): ${NOT_BBB}`,
    'manifest 4 (ClusterRole e): rule 0 has a wildcard in apiGroups',
    `manifest 5 (ClusterRole f): ${NOT_BBB}`,
    'manifest 5 (ClusterRole f): rule 0 has the verb escalate',
    'manifest 5 (ClusterRole f): rule 0 has the verb bind',
    'manifest 5 (ClusterRole f): rule 0 has the verb impersonate',
    'manifest 5 (ClusterRole f): rule 0 has the verb *',
    'manifest 5 (ClusterRole f): rule 0 has a wildcard in resources',
    `manifest 6 (ClusterRole g): ${NOT_BBB}`,
    'manifest 6 (ClusterRole g): is an aggregated ClusterRole',
    'manifest 6 (ClusterRole g): rule 0 has a wildcard in nonResourceURLs',
    'manifest 7 (Deployment h): pod template has hostPID',
    'manifest 7 (Deployment h): pod template has hostIPC',
    'manifest 7 (Deployment h): pod template has hostNetwork outside bbb-media and bbb-turn',
    'manifest 7 (Deployment h): pod template mounts a host path (volume root)',
    'manifest 7 (Deployment h): container x is privileged',
    'manifest 7 (Deployment h): container x adds NET_ADMIN outside bbb-media and bbb-turn',
    'manifest 7 (Deployment h): container x adds the capability SYS_ADMIN',
    'manifest 8 (Job i): namespace kube-system belongs to Kubernetes and EKS; the applier writes nothing there',
    'manifest 9 (Namespace kube-system): namespace kube-system belongs to Kubernetes and EKS; the applier writes nothing there',
    'manifest 10 (ConfigMap j): namespace default belongs to Kubernetes and EKS; the applier writes nothing there',
    'manifest 11 (ClusterRoleBinding k): roleRef ClusterRole system:controller:clusterrole-aggregation-controller is no role of this list',
    'manifest 12 (ClusterRoleBinding l): roleRef ClusterRole admin is no role of this list',
    'manifest 13 (ClusterRoleBinding m): roleRef ClusterRole edit is no role of this list',
    'manifest 14 (ClusterRoleBinding n): roleRef ClusterRole eks:addon-manager is no role of this list',
    'manifest 15 (ClusterRoleBinding o): roleRef Role bbb-scaler is no role of this list',
    'manifest 16 (RoleBinding p): roleRef Role q is no role of this list',
    `manifest 17 (Role q): ${NOT_BBB}`,
    `manifest 18 (ClusterRole r): ${NOT_BBB}`,
    'manifest 18 (ClusterRole r): rule 0 grants secrets',
    'manifest 18 (ClusterRole r): rule 0 grants serviceaccounts/token',
    'manifest 18 (ClusterRole r): rule 0 grants pods/exec',
    'manifest 18 (ClusterRole r): rule 0 grants pods/attach',
    'manifest 18 (ClusterRole r): rule 0 grants pods/portforward',
    'manifest 18 (ClusterRole r): rule 0 grants nodes/proxy',
    'manifest 18 (ClusterRole r): rule 0 grants Secrets',
    'manifest 19 (PersistentVolume s): is a host path (spec.hostPath)',
    'manifest 20 (PersistentVolume t): is a local path of a node (spec.local)',
    'manifest 21 (StatefulSet u): container init is privileged',
    'manifest 22 (Job v): pod template has hostPID',
    'manifest 22 (Job v): container app adds the capability SYS_PTRACE',
  ]);
  // What the slots (landing E06) and coturn (E08) need passes: host network and NET_ADMIN in bbb-media and bbb-turn,
  // NET_BIND_SERVICE anywhere, bindings of the stage's own groups and service accounts, roles with plain verbs.
  const good = [
    deploy('slot', 'bbb-media', { ...mediaPod, hostNetwork: true, initContainers: [c('init-lo', { capabilities: { add: ['NET_ADMIN'] } })], containers: [c('web', { capabilities: { drop: ['ALL'] } })] }),
    deploy('coturn', 'bbb-turn', { nodeSelector: { 'karpenter.sh/nodepool': 'turn' }, hostNetwork: true, containers: [c('coturn', { capabilities: { add: ['NET_BIND_SERVICE'] } })] }),
    crb('bbb-scaler-nodes', 'bbb-scaler-nodes', { kind: 'Group', name: 'bbb-scaler' }),
    { ...crb('sa', 'bbb-scaler-nodes', { kind: 'ServiceAccount', name: 'system:serviceaccount:x', namespace: 'bbb-media' }) },
    role('bbb-scaler-nodes', { apiGroups: [''], resources: ['nodes'], verbs: ['get', 'list', 'watch'] }),
    { ...role('bbb-empty', {}), rules: undefined },
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'bbb-media' } },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'bbb-reader', namespace: 'bbb-media' }, rules: [{ apiGroups: [''], resources: ['pods', 'configmaps'], verbs: ['get'] }] },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'reader', namespace: 'bbb-media' }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'bbb-reader' }, subjects: [{ kind: 'Group', name: 'bbb-scaler' }] },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'nodes', namespace: 'bbb-media' }, roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'bbb-scaler-nodes' }, subjects: [{ kind: 'Group', name: 'bbb-scaler' }] },
    { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'efs' }, spec: { capacity: { storage: '5Gi' }, accessModes: ['ReadWriteMany'], csi: { driver: 'efs.csi.aws.com', volumeHandle: 'fs-1' } } },
  ];
  assert.deepEqual(check(good).problems, []);
});

test('kube-system: only the ConfigMap amazon-vpc-cni of the Network Policy Controller, exactly as documented, applied first', async () => {
  const vpcCni = () => cm('amazon-vpc-cni', { 'enable-network-policy-controller': 'true' }, 'kube-system');
  assert.deepEqual(check([vpcCni()]).problems, []);
  const other = [
    cm('amazon-vpc-cni', { 'enable-network-policy-controller': 'true', 'enable-windows-ipam': 'true' }, 'kube-system'),
    cm('amazon-vpc-cni', { 'enable-network-policy-controller': 'false' }, 'kube-system'),
    { ...vpcCni(), metadata: { ...vpcCni().metadata, labels: { x: 'y' } } },
    { ...vpcCni(), binaryData: { x: 'eQ==' } },
    cm('aws-auth', { mapRoles: '[]' }, 'kube-system'),
    cm('amazon-vpc-cni', { 'enable-network-policy-controller': 'true' }, 'kube-public'),
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'amazon-vpc-cni', namespace: 'kube-system' } },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'amazon-vpc-cni', namespace: 'kube-system' }, rules: [] },
  ];
  // One list each: the same name twice in one list would also be refused as a duplicate.
  assert.deepEqual(other.map((o) => check([o]).problems), [
    ['manifest 0 (ConfigMap amazon-vpc-cni): ConfigMap kube-system/amazon-vpc-cni must be exactly the object of SYSTEM_ALLOWED'],
    ['manifest 0 (ConfigMap amazon-vpc-cni): ConfigMap kube-system/amazon-vpc-cni must be exactly the object of SYSTEM_ALLOWED'],
    ['manifest 0 (ConfigMap amazon-vpc-cni): ConfigMap kube-system/amazon-vpc-cni must be exactly the object of SYSTEM_ALLOWED'],
    ['manifest 0 (ConfigMap amazon-vpc-cni): ConfigMap kube-system/amazon-vpc-cni must be exactly the object of SYSTEM_ALLOWED'],
    ['manifest 0 (ConfigMap aws-auth): namespace kube-system belongs to Kubernetes and EKS; the applier writes nothing there'],
    ['manifest 0 (ConfigMap amazon-vpc-cni): namespace kube-public belongs to Kubernetes and EKS; the applier writes nothing there'],
    ['manifest 0 (ServiceAccount amazon-vpc-cni): namespace kube-system belongs to Kubernetes and EKS; the applier writes nothing there'],
    ['manifest 0 (Role amazon-vpc-cni): namespace kube-system belongs to Kubernetes and EKS; the applier writes nothing there', `manifest 0 (Role amazon-vpc-cni): ${NOT_BBB}`],
  ]);
  // Applied before everything else, the Namespaces included: no NetworkPolicy of the list takes effect without it.
  const order: string[] = [];
  const client = { get: async () => undefined, apply: async (ref: { kind: string; name: string }, object: any) => { order.push(`${ref.kind} ${ref.name}`); return { created: true, object }; } };
  const ns = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'bbb-frontend' } };
  await applyManifests(client as any, [ns, cm('bbb-scaler', {}), vpcCni()], { fieldManager: FIELD_MANAGER, force: true, log: () => {} });
  assert.deepEqual(order, ['ConfigMap amazon-vpc-cni', 'Namespace bbb-frontend', 'ConfigMap bbb-scaler']);
});

// Landing F2 (stage pe1, PE1b finding F2): the E05 egress policy of the Secrets Store driver in kube-system is gone, with
// the DefaultDeny NodeClass it was made for; the add-on runs in aws-secrets-manager, where that policy selected nothing.
// A NetworkPolicy in kube-system would restrict the add-on pods it selects, so the applier refuses it now.
test('kube-system: a NetworkPolicy there is refused, the former bbb-secrets-store of landing E05 included', () => {
  const policy = (name: string, podSelector: object) => ({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name, namespace: 'kube-system' }, spec: { podSelector, policyTypes: ['Egress'], egress: [{ ports: [{ protocol: 'TCP', port: 443 }] }] } });
  assert.deepEqual([policy('bbb-secrets-store', { matchLabels: { app: 'secrets-store-csi-driver' } }), policy('bbb-other', {})].map((o) => check([o]).problems), [
    ['manifest 0 (NetworkPolicy bbb-secrets-store): namespace kube-system belongs to Kubernetes and EKS; the applier writes nothing there'],
    ['manifest 0 (NetworkPolicy bbb-other): namespace kube-system belongs to Kubernetes and EKS; the applier writes nothing there'],
  ]);
});

// Landing E04c: verifier E04b probes P22 to P24 (a list role named like a built-in role satisfied the roleRef check)
// and its surviving mutants X03 (kube-node-lease), X10 (PV hostPath other than /) and X12 (a lower-case capability).
// One list each: a role of one list would satisfy the roleRef of another.
test('role names, kube-node-lease, PV host paths and capability case: each refused on its own', () => {
  const rbac = 'rbac.authorization.k8s.io';
  const crole = (name: string) => ({ apiVersion: `${rbac}/v1`, kind: 'ClusterRole', metadata: { name }, rules: [{ apiGroups: [''], resources: ['configmaps'], verbs: ['get'] }] });
  const subjects = [{ apiGroup: rbac, kind: 'Group', name: 'bbb-scaler' }];
  const pv = (hostPath: unknown) => ({ apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'p' }, spec: { capacity: { storage: '1Gi' }, accessModes: ['ReadWriteOnce'], hostPath } });
  const lists = [
    [crole('admin'), { apiVersion: `${rbac}/v1`, kind: 'ClusterRoleBinding', metadata: { name: 'p22' }, roleRef: { apiGroup: rbac, kind: 'ClusterRole', name: 'admin' }, subjects }],
    [crole('edit'), { apiVersion: `${rbac}/v1`, kind: 'RoleBinding', metadata: { name: 'p23', namespace: 'bbb-media' }, roleRef: { apiGroup: rbac, kind: 'ClusterRole', name: 'edit' }, subjects }],
    [crole('cluster-admin')],
    [crole('view')],
    [cm('x', {}, 'kube-node-lease')],
    [pv({ path: '/var/lib/kubelet' })],
    [pv(null)],
    [{ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'd', namespace: 'bbb-frontend' }, spec: { template: { spec: { automountServiceAccountToken: false, securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, containers: [{ name: 'c', image: 'x', securityContext: { capabilities: { add: ['net_admin'] } } }] } } } }],
  ];
  assert.deepEqual(lists.map((l) => check(l).problems), [
    [`manifest 0 (ClusterRole admin): ${NOT_BBB}`],
    [`manifest 0 (ClusterRole edit): ${NOT_BBB}`],
    [`manifest 0 (ClusterRole cluster-admin): ${NOT_BBB}`],
    [`manifest 0 (ClusterRole view): ${NOT_BBB}`],
    ['manifest 0 (ConfigMap x): namespace kube-node-lease belongs to Kubernetes and EKS; the applier writes nothing there'],
    ['manifest 0 (PersistentVolume p): is a host path (spec.hostPath)'],
    ['manifest 0 (PersistentVolume p): is a host path (spec.hostPath)'],
    ['manifest 0 (Deployment d): container c adds the capability net_admin'],
  ]);
  // The prefix alone is not enough: a bbb- role is still checked for its rules.
  assert.deepEqual(check([{ ...crole('bbb-x'), rules: [{ apiGroups: [''], resources: ['secrets'], verbs: ['get'] }] }]).problems, ['manifest 0 (ClusterRole bbb-x): rule 0 grants secrets']);
});

/** assets/k8s and the values its templates are filled with in these tests. */
const dir = path.join(import.meta.dirname, '..', '..', 'assets', 'k8s');
const values: Record<string, unknown> = {
  nodeRole: 'bbb-eks-node', publicSubnetTerms: [{ id: 'subnet-1' }], mediaGroupTerms: [{ id: 'sg-1' }], frontendGroupTerms: [{ id: 'sg-2' }],
  stageKeyArn: 'arn:aws:kms:eu-central-1:123456789012:key/x', mediaVolumeSize: '130Gi', expireAfter: '432h', terminationGracePeriod: '72h',
  frontendInstanceTypes: ['c6a.large'], generation: 'g1', pool: 'bbb-g1', mediaInstanceTypes: ['c6a.2xlarge'], mediaNodeLimit: '4',
  // Landing F15: the NodeClass bbb-media (cdk/lib/k8s-manifests.ts mediaSnatPolicy(), Disabled with TURN hosts).
  mediaSnatPolicy: 'Disabled',
  // Landing E05, assets/k8s/frontend-*.json (cdk/lib/frontend-k8s.ts fills them per workload).
  name: 'greenlight', region: 'eu-central-1', objects: '[]', secretData: [{ key: 'PGUSER', objectName: 'PGUSER' }], pv: 'bbb-frontend-greenlight',
  volumeHandle: 'fs-1::fsap-1', strategy: { type: 'Recreate' }, deadline: 780, port: 3000, service: 'greenlight',
  targetGroupArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/x/1', vpcCidr: '10.0.0.0/16', appPort: 3000, nginxPort: 80,
  httpsPort: 443, postgresPort: 5432, valkeyPort: 6379, smtpPort: 587,
  pod: {
    serviceAccountName: 'greenlight', automountServiceAccountToken: false,
    securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [{ name: 'greenlight', image: 'g@sha256:0', securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } } }],
    volumes: [{ name: 'greenlight', persistentVolumeClaim: { claimName: 'greenlight' } }],
  },
  // Landing E08, TURN (turnManifests() of cdk/lib/turn-service.ts).
  turnGroupTerms: [{ id: 'sg-3' }], turnVolumeSize: '30Gi', turnHosts: 2, turnInstanceTypes: ['t3a.medium'], turnNodeLimit: '3',
  secretObjects: '[{"objectAlias":"turn","objectName":"arn:aws:secretsmanager:eu-central-1:123456789012:secret:turn","objectType":"secretsmanager"}]',
  turnPort: 3478, graceSeconds: 330, drainSeconds: 300, image: '123456789012.dkr.ecr.eu-central-1.amazonaws.com/coturn@sha256:0', command: ['/bin/bash', '-c', 'exec turnserver', 'coturn'],
  args: ['--use-auth-secret'], tcpTargetGroup: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/tcp/0', udpTargetGroup: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/udp/0',
};
/** The objects of the named templates of assets/k8s, filled with `values`. */
const assetList = (files: readonly string[]) => files.flatMap((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/"\$\{([A-Za-z]+)\}"/g, (_, n: string) => JSON.stringify(values[n]))));

test('assets/k8s: every template, filled, passes the applier\'s check and content guard', () => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(files, ['admission.json', 'frontend-binding.json', 'frontend-deployment.json', 'frontend-job.json', 'frontend-networkpolicies.json', 'frontend-secrets.json',
    'frontend-service.json', 'frontend-serviceaccount.json', 'frontend-volume.json', 'namespaces.json', 'network-policy-controller.json', 'networkpolicies.json',
    'nodeclasses.json', 'nodepool-frontend.json', 'nodepool-media.json', 'rbac.json', 'turn-coturn.json', 'turn-nodes.json']);
  const list = assetList(files);
  assert.deepEqual(check(list).problems, []);
  assert.equal(check(list).ok.length, 18 + 16 + 8);
});

test('helper k8s-apply: applies with its field manager and force, repeats while the endpoint or the access entry is not ready, no call on delete', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const waits: number[] = [];
  let clock = 0;
  let refusals = 0;
  // The first two connections go to a closed port (no endpoint yet), then the fake API server.
  const transport: Transport = (url, options, done) => (refusals++ < 2
    ? http.request({ host: '127.0.0.1', port: 9, path: url.pathname, method: options.method }, done)
    : fake.transport(url, options, done));
  const manifests = [cm('helper-e04', { a: '1' }), { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'bbb-helper-e04' } }];
  const properties = { ClusterName: CLUSTER.name, Region: CLUSTER.region, Endpoint: CLUSTER.endpoint, CaData: CLUSTER.caData, Manifests: JSON.stringify(manifests), TargetGroups: '[]', OnDelete: 'keep' };
  const deps = { credentials: async () => CREDS, transport, sleep: async (ms: number) => { waits.push(ms); clock += ms; }, now: () => clock, log: (l: string) => logs.push(l), error: (l: string) => errors.push(l) };
  // 403 while the access entry is not in force, then the apply goes through.
  fake.queue('GET /api/v1/namespaces/bbb-helper-e04', { status: 403, body: status(403, 'Forbidden', 'namespaces "bbb-helper-e04" is forbidden') });
  const result = await k8sApplyHelper({ action: 'create', properties, deadline: 3_600_000 }, deps);
  assert.deepEqual(result, { physicalId: 'k8s-apply', data: { Applied: '2' } });
  assert.deepEqual(waits, [FIRST_RETRY_MS, 2 * FIRST_RETRY_MS, 4 * FIRST_RETRY_MS]);
  const patches = fake.requests.filter((r) => r.method === 'PATCH');
  assert.deepEqual(patches.map((r) => [r.path, r.query.get('fieldManager'), r.query.get('force')]), [
    ['/api/v1/namespaces/bbb-helper-e04', FIELD_MANAGER, 'true'], [`${CM_PATH}/helper-e04`, FIELD_MANAGER, 'true'],
  ]);
  assert.match(logs[0], /^k8s-apply: attempt 1 failed \(ApplyError: k8s-apply: Namespace bbb-helper-e04: connect ECONNREFUSED 127\.0\.0\.1:9\); next attempt in 5 s$/);

  // An update: an object that left the list is named and stays; nothing is deleted.
  fake.requests.length = 0;
  logs.length = 0;
  const update = await k8sApplyHelper({ action: 'update', properties: { ...properties, Manifests: JSON.stringify([manifests[1]]) }, oldProperties: properties, deadline: 3_600_000 }, deps);
  assert.equal(update.data?.Applied, '1');
  assert.deepEqual(logs, ['k8s-apply: Namespace bbb-helper-e04: unchanged', 'k8s-apply: ConfigMap bbb-media/helper-e04: left the list and stays in the cluster']);
  assert.ok(fake.requests.every((r) => r.method !== 'DELETE'));

  // Delete: no call at all.
  fake.requests.length = 0;
  assert.deepEqual(await k8sApplyHelper({ action: 'delete', properties, physicalId: 'k8s-apply', deadline: 1 }, deps), { physicalId: 'k8s-apply' });
  assert.deepEqual(fake.requests, []);

  // A refused list and any other answer fail at once; a 403 that lasts fails after RETRY_MS, never past the deadline.
  waits.length = 0;
  const refused = await k8sApplyHelper({ action: 'create', properties: { ...properties, Manifests: JSON.stringify([cm('Bad', {})]) }, deadline: 3_600_000 }, deps).catch((e) => e);
  assert.match(refused.message, /nothing applied/);
  fake.queue(`GET ${CM_PATH}/helper-e04`, { status: 422, body: status(422, 'Invalid', 'no') });
  assert.match((await k8sApplyHelper({ action: 'create', properties, deadline: 3_600_000 }, deps).catch((e) => e)).message, /HTTP 422/);
  assert.deepEqual(waits, []);
  fake.queue('GET /api/v1/namespaces/bbb-helper-e04', ...Array.from({ length: 40 }, () => ({ status: 401, body: status(401, 'Unauthorized', 'Unauthorized') })));
  clock = 0;
  const lasting = await k8sApplyHelper({ action: 'create', properties, deadline: 3_600_000 }, deps).catch((e) => e);
  assert.match(lasting.message, /HTTP 401 Unauthorized/);
  assert.ok(clock <= RETRY_MS && clock + 60_000 > RETRY_MS, `gave up after ${clock} ms`);
  waits.length = 0;
  fake.canned.clear();
  fake.queue('GET /api/v1/namespaces/bbb-helper-e04', { status: 403, body: status(403, 'Forbidden', 'no') });
  assert.match((await k8sApplyHelper({ action: 'create', properties, deadline: clock + 1000 }, deps).catch((e) => e)).message, /HTTP 403/);
  assert.deepEqual(waits, [], 'no wait past the deadline');
  fake.canned.clear();
  for (const Manifests of ['{', '[]', '{"a":1}']) {
    assert.match((await k8sApplyHelper({ action: 'create', properties: { ...properties, Manifests }, deadline: 1 }, deps).catch((e) => e)).message, /property Manifests/);
  }
});

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig", EKS landing plan). Landing E04d: the hostile variants the
// verifiers of E05 (e05v H25 to H29) and E06 (e06v H19, H24, H25, H27, H28) found passing, each refused on its own list
// next to a base that passes: the shapes of the slot (cdk/lib/k8s-slots.ts), Greenlight (assets/k8s/frontend-*.json) and
// coturn (landing E08) objects.
test('E04d: secret values, load balancers, foreign target groups, tokens, ephemeral containers, escalation, seccomp and node pools', async () => {
  const tg = (account = '123456789012', region = 'eu-central-1', name = 'g1-1-public') => `arn:aws:elasticloadbalancing:${region}:${account}:targetgroup/${name}/0123456789abcdef`;
  const binding = (name: string, targetGroupARN: unknown) => ({ apiVersion: 'eks.amazonaws.com/v1', kind: 'TargetGroupBinding', metadata: { name, namespace: 'bbb-media' }, spec: { serviceRef: { name: 'slot-g1-1', port: 8443 }, targetGroupARN, targetType: 'ip' } });
  const service = (name: string, spec: object = {}) => ({ apiVersion: 'v1', kind: 'Service', metadata: { name, namespace: 'bbb-media' }, spec: { selector: { 'bbb-slot': 'g1-1' }, ports: [{ port: 8443 }], ...spec } });
  const secretEnv = (name: string, key: string) => ({ name, valueFrom: { secretKeyRef: { name: 'bbb-g1', key } } });
  const slot = () => ({
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'slot-g1-1', namespace: 'bbb-media' },
    spec: { template: { metadata: { labels: { 'bbb-generation': 'g1', 'bbb-slot': 'g1-1' }, annotations: { 'karpenter.sh/do-not-disrupt': 'true' } }, spec: { ...structuredClone(mediaPod), hostNetwork: true, serviceAccountName: 'bbb-g1-slot',
      tolerations: [{ key: 'bbb-generation', operator: 'Equal', value: 'g1', effect: 'NoSchedule' }],
      affinity: { podAntiAffinity: { requiredDuringSchedulingIgnoredDuringExecution: [{ labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'bbb-slot' } }, topologyKey: 'kubernetes.io/hostname' }] } },
      initContainers: [{ name: 'init-lo', image: 'x', securityContext: { capabilities: { add: ['NET_ADMIN'] } } }],
      containers: [
        { name: 'bbb-web', image: 'x', env: [secretEnv('SHARED_SECRET', 'bbb'), secretEnv('TURN_SECRET', 'turn'), { name: 'IGNORE_TLS_CERT_ERRORS', value: 'true' }] },
        { name: 'webrtc-recorder', image: 'x', env: [{ name: 'BBBRECORDER_LIVEKIT_APIKEY', value: 'bbb' }, secretEnv('BBBRECORDER_LIVEKIT_APISECRET', 'livekit')] },
      ] } } },
  });
  const greenlight = () => ({
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'greenlight', namespace: 'bbb-frontend' },
    spec: { template: { spec: { serviceAccountName: 'greenlight', automountServiceAccountToken: false,
      securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{ name: 'greenlight', image: 'x', securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
        env: [{ name: 'DATABASE_CREDENTIALS_VERSION', value: '1' }, { name: 'SMTP_AUTH', value: 'plain' }, secretEnv('SECRET_KEY_BASE', 'k'), secretEnv('SMTP_PASSWORD', 'p')] }] } } },
  });
  const coturn = () => ({
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'coturn', namespace: 'bbb-turn' },
    spec: { template: { spec: { hostNetwork: true, automountServiceAccountToken: false, nodeSelector: { 'karpenter.sh/nodepool': 'turn' },
      tolerations: [{ key: 'bbb-role', operator: 'Equal', value: 'turn', effect: 'NoSchedule' }],
      containers: [{ name: 'coturn', image: 'x', securityContext: { capabilities: { drop: ['ALL'], add: ['NET_BIND_SERVICE'] } }, env: [secretEnv('TURN_SECRET', 'turn')] }] } } },
  });
  const base = (): any[] => [slot(), greenlight(), coturn(), service('slot-g1-1'), service('slot-g1-2', { type: 'ClusterIP' }),
    binding('slot-g1-1-public', tg()), binding('slot-g1-1-internal', tg(undefined, undefined, 'g1-1-internal'))];
  assert.deepEqual(check(base(), { region: 'eu-central-1' }).problems, []);
  const pod = (o: any) => o.spec.template.spec;
  const container = (o: any, name: string) => [...(pod(o).initContainers ?? []), ...pod(o).containers].find((c: any) => c.name === name);
  /** One hostile change of one base object (its index in base()): the problems of that list. */
  const hostile = (i: number, change: (o: any) => void, region?: string) => {
    const l = base();
    change(l[i]);
    return check(l, { region }).problems;
  };
  const S = 'manifest 0 (Deployment slot-g1-1): ';
  const rows: [string, string[], string[]][] = [
    ['e06v H19 SHARED_SECRET as a literal value', hostile(0, (o) => { container(o, 'bbb-web').env[0] = { name: 'SHARED_SECRET', value: 'not-a-real-secret-0123456789abcdef' }; }),
      ['manifest 0 (Deployment slot-g1-1): container bbb-web sets SHARED_SECRET without a secretKeyRef']],
    ['H19 from a ConfigMap of the list', hostile(0, (o) => { container(o, 'bbb-web').env[1] = { name: 'TURN_SECRET', valueFrom: { configMapKeyRef: { name: 'bbb-g1-host-files', key: 't' } } }; }),
      ['manifest 0 (Deployment slot-g1-1): container bbb-web sets TURN_SECRET without a secretKeyRef']],
    ['H19 in Greenlight, camel case', hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'smtpPassword', value: 'x' }); }),
      ['manifest 1 (Deployment greenlight): container greenlight sets smtpPassword without a secretKeyRef']],
    ['H19 in an init container', hostile(0, (o) => { container(o, 'init-lo').env = [{ name: 'API_KEY', value: 'x' }]; }),
      ['manifest 0 (Deployment slot-g1-1): container init-lo sets API_KEY without a secretKeyRef']],
    ['e05v H25 Service of type LoadBalancer', hostile(3, (o) => { o.spec.type = 'LoadBalancer'; }),
      ["manifest 3 (Service slot-g1-1): is of type LoadBalancer: only ClusterIP (decision O-7, the stack's target groups carry the traffic)"]],
    ['H25 Service of type NodePort', hostile(4, (o) => { o.spec.type = 'NodePort'; }),
      ["manifest 4 (Service slot-g1-2): is of type NodePort: only ClusterIP (decision O-7, the stack's target groups carry the traffic)"]],
    ['e05v H26 Service with externalIPs', hostile(3, (o) => { o.spec.externalIPs = ['10.0.0.1']; }),
      ['manifest 3 (Service slot-g1-1): has externalIPs (CVE-2020-8554: it takes over traffic to those addresses)']],
    ['e05v H29 a target group of another account', hostile(6, (o) => { o.spec.targetGroupARN = tg('999999999999'); }),
      ["manifest 6 (TargetGroupBinding slot-g1-1-internal): target group of account 999999999999 in eu-central-1, another than the list's account 123456789012 in eu-central-1"]],
    ['H29 a target group of another region in the list', hostile(6, (o) => { o.spec.targetGroupARN = tg(undefined, 'eu-west-1'); }),
      ["manifest 6 (TargetGroupBinding slot-g1-1-internal): target group of account 123456789012 in eu-west-1, another than the list's account 123456789012 in eu-central-1"]],
    ["H29 all target groups outside the cluster's region", hostile(6, () => {}, 'us-east-1'), [
      "manifest 5 (TargetGroupBinding slot-g1-1-public): target group in eu-central-1, not in the cluster's region us-east-1",
      "manifest 6 (TargetGroupBinding slot-g1-1-internal): target group in eu-central-1, not in the cluster's region us-east-1"]],
    ['H29 no target group ARN', hostile(5, (o) => { o.spec.targetGroupARN = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:loadbalancer/app/x/0123456789abcdef'; }),
      ['manifest 5 (TargetGroupBinding slot-g1-1-public): spec.targetGroupARN is no target group ARN (arn:aws:elasticloadbalancing:<region>:<account>:targetgroup/<name>/<id>)']],
    ['H29 a target group by name', hostile(5, (o) => { delete o.spec.targetGroupARN; o.spec.targetGroupName = 'other'; }),
      ['manifest 5 (TargetGroupBinding slot-g1-1-public): spec.targetGroupARN is no target group ARN (arn:aws:elasticloadbalancing:<region>:<account>:targetgroup/<name>/<id>)']],
    ['e06v H24 a privileged ephemeral container', hostile(0, (o) => { pod(o).ephemeralContainers = [{ name: 'dbg', image: 'alpine', securityContext: { privileged: true } }]; }),
      ['manifest 0 (Deployment slot-g1-1): pod template has ephemeralContainers', 'manifest 0 (Deployment slot-g1-1): container dbg is privileged']],
    ['e06v H25 allowPrivilegeEscalation and seccomp Unconfined in a slot', hostile(0, (o) => { container(o, 'bbb-web').securityContext = { allowPrivilegeEscalation: true, seccompProfile: { type: 'Unconfined' } }; }),
      ['manifest 0 (Deployment slot-g1-1): container bbb-web sets allowPrivilegeEscalation: true', 'manifest 0 (Deployment slot-g1-1): container bbb-web has seccompProfile Unconfined']],
    ['e05v H27 allowPrivilegeEscalation in Greenlight', hostile(1, (o) => { container(o, 'greenlight').securityContext.allowPrivilegeEscalation = true; }),
      ['manifest 1 (Deployment greenlight): container greenlight sets allowPrivilegeEscalation: true']],
    ['H25 seccomp Unconfined for the pod of coturn', hostile(2, (o) => { pod(o).securityContext = { seccompProfile: { type: 'Unconfined' } }; }),
      ['manifest 2 (Deployment coturn): pod template has seccompProfile Unconfined']],
    ['e06v H27 the service account token mounted', hostile(0, (o) => { pod(o).automountServiceAccountToken = true; }),
      ['manifest 0 (Deployment slot-g1-1): pod template must set automountServiceAccountToken: false']],
    ['H27 the token by default (field absent)', hostile(1, (o) => { delete pod(o).automountServiceAccountToken; }),
      ['manifest 1 (Deployment greenlight): pod template must set automountServiceAccountToken: false']],
    ['e06v H28 a slot in bbb-turn', hostile(0, (o) => { o.metadata.namespace = 'bbb-turn'; }), [
      `${S}pod template outside bbb-media carries the label bbb-generation of a slot`,
      `${S}pod template in bbb-turn must select the node pool turn (nodeSelector karpenter.sh/nodepool)`,
      `${S}pod template selects the node pool bbb-g1 of bbb-media`,
      `${S}pod template toleration 0 goes beyond what bbb-turn needs (only the taint of turn)`]],
    ['H28 coturn in bbb-media', hostile(2, (o) => { o.metadata.namespace = 'bbb-media'; }), [
      'manifest 2 (Deployment coturn): pod template in bbb-media must carry the label bbb-generation gN (N 1 to 999)',
      'manifest 2 (Deployment coturn): pod template selects the node pool turn of bbb-turn',
      'manifest 2 (Deployment coturn): pod template toleration 0 goes beyond what bbb-media needs (none)']],
    ['H28 a slot without host network in bbb-frontend', hostile(0, (o) => { o.metadata.namespace = 'bbb-frontend'; delete pod(o).hostNetwork; pod(o).initContainers = []; pod(o).securityContext = { seccompProfile: { type: 'RuntimeDefault' } }; }), [
      `${S}pod template outside bbb-media carries the label bbb-generation of a slot`,
      `${S}pod template selects the node pool bbb-g1 of bbb-media`,
      `${S}pod template toleration 0 goes beyond what bbb-frontend needs (none)`]],
    ['H28 a pod in bbb-media without a node pool', hostile(0, (o) => { delete pod(o).nodeSelector; }),
      [`${S}pod template in bbb-media must select the node pool bbb-g1 (nodeSelector karpenter.sh/nodepool)`]],

    // Landing E04e: the ways through the guard the E04d verifier found (E04d-verify N, T, A, E, S, V numbers), and its
    // surviving mutants X06 to X24 (each row named after the mutant it kills).
    ['N01 Greenlight with nodeAffinity on bbb-g1 and a toleration of every taint', hostile(1, (o) => {
      pod(o).affinity = { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'karpenter.sh/nodepool', operator: 'In', values: ['bbb-g1'] }] }] } } };
      pod(o).tolerations = [{ operator: 'Exists' }];
    }), [
      'manifest 1 (Deployment greenlight): pod template toleration 0 goes beyond what bbb-frontend needs (none)',
      'manifest 1 (Deployment greenlight): pod template names karpenter.sh/nodepool in nodeAffinity: only nodeSelector chooses the node pool']],
    ['N07 a slot with a preferred nodeAffinity to turn', hostile(0, (o) => {
      pod(o).affinity.nodeAffinity = { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 1, preference: { matchFields: [{ key: 'karpenter.sh/nodepool', operator: 'In', values: ['turn'] }] } }] };
    }), [`${S}pod template names karpenter.sh/nodepool in nodeAffinity: only nodeSelector chooses the node pool`]],
    ['N02 Greenlight with nodeName', hostile(1, (o) => { pod(o).nodeName = 'i-0123456789abcdef0'; }),
      ['manifest 1 (Deployment greenlight): pod template sets nodeName: it skips the scheduler, node pools and taints']],
    ['N03 a slot in bbb-turn on the pool turn, tolerating its taint', hostile(0, (o) => {
      o.metadata.namespace = 'bbb-turn'; pod(o).nodeSelector['karpenter.sh/nodepool'] = 'turn'; pod(o).tolerations = [{ key: 'bbb-role', operator: 'Equal', value: 'turn', effect: 'NoSchedule' }];
    }), [`${S}pod template outside bbb-media carries the label bbb-generation of a slot`]],
    ['N04 a slot of g1 on the pool bbb-g2', hostile(0, (o) => { pod(o).nodeSelector['karpenter.sh/nodepool'] = 'bbb-g2'; }),
      [`${S}pod template in bbb-media must select the node pool bbb-g1 (nodeSelector karpenter.sh/nodepool)`]],
    ['N04 a slot of g1 tolerating the taint of g2', hostile(0, (o) => { pod(o).tolerations[0].value = 'g2'; }),
      [`${S}pod template toleration 0 goes beyond what bbb-media needs (only the taint of bbb-g1)`]],
    ['N04 a slot tolerating bbb-generation of every value', hostile(0, (o) => { pod(o).tolerations = [{ key: 'bbb-generation', operator: 'Exists', effect: 'NoSchedule' }]; }),
      [`${S}pod template toleration 0 goes beyond what bbb-media needs (only the taint of bbb-g1)`]],
    ['X16 N05 the generation g0', hostile(0, (o) => { o.spec.template.metadata.labels['bbb-generation'] = 'g0'; pod(o).nodeSelector['karpenter.sh/nodepool'] = 'bbb-g0'; }), [
      `${S}pod template in bbb-media must carry the label bbb-generation gN (N 1 to 999)`,
      `${S}pod template toleration 0 goes beyond what bbb-media needs (none)`]],
    ['X16 N06 the generation g1000', hostile(0, (o) => { o.spec.template.metadata.labels['bbb-generation'] = 'g1000'; pod(o).nodeSelector['karpenter.sh/nodepool'] = 'bbb-g1000'; }), [
      `${S}pod template in bbb-media must carry the label bbb-generation gN (N 1 to 999)`,
      `${S}pod template toleration 0 goes beyond what bbb-media needs (none)`]],
    ['X16 Greenlight on the pool bbb-g999', hostile(1, (o) => { pod(o).nodeSelector = { 'karpenter.sh/nodepool': 'bbb-g999' }; }),
      ['manifest 1 (Deployment greenlight): pod template selects the node pool bbb-g999 of bbb-media']],
    ['coturn tolerating more than its taint', hostile(2, (o) => { pod(o).tolerations.push({ key: 'CriticalAddonsOnly', operator: 'Exists' }); }),
      ['manifest 2 (Deployment coturn): pod template toleration 1 goes beyond what bbb-turn needs (only the taint of turn)']],
    ['T01 a binding with spec.networking', hostile(5, (o) => { o.spec.networking = { ingress: [{ from: [{ ipBlock: { cidr: '0.0.0.0/0' } }], ports: [{ protocol: 'TCP', port: 22 }] }] }; }),
      ['manifest 5 (TargetGroupBinding slot-g1-1-public): has spec.networking: the stacks, not the binding, open the security groups']],
    ['A03 the token as a projected volume', hostile(0, (o) => { pod(o).volumes = [{ name: 'kube-api-access', projected: { sources: [{ configMap: { name: 'kube-root-ca.crt' } }, { serviceAccountToken: { path: 'token' } }] } }]; }),
      [`${S}pod template mounts a service account token (volume kube-api-access, projected serviceAccountToken)`]],
    ['E05 seccomp Localhost in a slot container', hostile(0, (o) => { container(o, 'bbb-web').securityContext = { seccompProfile: { type: 'Localhost', localhostProfile: 'any.json' } }; }),
      [`${S}container bbb-web has seccompProfile Localhost`]],
    ['E05 seccomp Localhost for the pod of coturn', hostile(2, (o) => { pod(o).securityContext = { seccompProfile: { type: 'Localhost', localhostProfile: 'any.json' } }; }),
      ['manifest 2 (Deployment coturn): pod template has seccompProfile Localhost']],
    ['X14 seccomp unconfined in lower case', hostile(0, (o) => { container(o, 'bbb-web').securityContext = { seccompProfile: { type: 'unconfined' } }; }),
      [`${S}container bbb-web has seccompProfile unconfined`]],
    ['E06 the seccomp annotations', hostile(0, (o) => {
      o.spec.template.metadata.annotations['seccomp.security.alpha.kubernetes.io/pod'] = 'unconfined';
      o.spec.template.metadata.annotations['container.seccomp.security.alpha.kubernetes.io/bbb-web'] = 'localhost/any.json';
    }), [
      `${S}pod template has the annotation seccomp.security.alpha.kubernetes.io/pod: seccompProfile is the one place`,
      `${S}pod template has the annotation container.seccomp.security.alpha.kubernetes.io/bbb-web: seccompProfile is the one place`]],
    ['seccomp unset in Greenlight', hostile(1, (o) => { delete pod(o).securityContext; }),
      ["manifest 1 (Deployment greenlight): container greenlight must run under seccompProfile RuntimeDefault (its own or the pod's) outside bbb-media and bbb-turn"]],
    ['seccomp RuntimeDefault on the Greenlight container instead of the pod', hostile(1, (o) => { delete pod(o).securityContext; container(o, 'greenlight').securityContext.seccompProfile = { type: 'RuntimeDefault' }; }), []],
    ['S09 S3CRET as a value', hostile(0, (o) => { container(o, 'bbb-web').env.push({ name: 'S3CRET', value: 'x' }); }), [`${S}container bbb-web sets S3CRET without a secretKeyRef`]],
    ['S10 a Greek E in SECRET', hostile(0, (o) => { container(o, 'bbb-web').env.push({ name: 'S\u0395CRET', value: 'x' }); }), [`${S}container bbb-web sets a variable whose name is not printable ASCII`]],
    ['S15 DATABASE_URL with a password', hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'DATABASE_URL', value: 'postgres://greenlight:not-a-real-password@db:5432/greenlight' }); }),
      ['manifest 1 (Deployment greenlight): container greenlight sets DATABASE_URL to a URL with a password']],
    ['S15 DATABASE_URL without a password, and with the password as a variable', hostile(1, (o) => {
      container(o, 'greenlight').env.push({ name: 'DATABASE_URL', value: 'postgres://db.example.com:5432/greenlight?sslmode=require' }, { name: 'DB_URL', value: 'postgres://greenlight:$(PGPASSWORD)@db:5432/greenlight' }, { name: 'SMTP_SENDER_EMAIL', value: 'noreply@example.com' });
    }), []],
    ['S16 a secret flag with a literal in args, by = and as the next word, and a URL with a password', hostile(2, (o) => {
      container(o, 'coturn').args = ['--static-auth-secret=x', '--api-key', 'x', 'redis://:x@10.7.7.5:6379'];
    }), ['manifest 2 (Deployment coturn): container coturn has a secret as a literal in args 0', 'manifest 2 (Deployment coturn): container coturn has a secret as a literal in args 1',
      'manifest 2 (Deployment coturn): container coturn has a secret as a literal in args 3']],
    ['S16 the arguments of coturn (landing E08): a secret only as a variable', hostile(2, (o) => {
      container(o, 'coturn').command = ['/bin/sh', '-c', 'exec docker-entrypoint.sh "--external-ip=$ip" "$@"', 'coturn'];
      container(o, 'coturn').args = ['--log-file=stdout', '--use-auth-secret', '--static-auth-secret=$TURN_SECRET', '--realm=turn.example.com', '--password', '${TURN_SECRET}', '--token', '$(TURN_SECRET)'];
    }), []],
    ['S17 envFrom a ConfigMap', hostile(0, (o) => { container(o, 'bbb-web').envFrom = [{ configMapRef: { name: 'bbb-g1-host-files' } }, { secretRef: { name: 'bbb-g1-secrets' } }]; }),
      [`${S}container bbb-web takes variables from a ConfigMap (envFrom configMapRef)`]],
    ['X06 externalIPs empty', hostile(3, (o) => { o.spec.externalIPs = []; }),
      ['manifest 3 (Service slot-g1-1): has externalIPs (CVE-2020-8554: it takes over traffic to those addresses)']],
    ['X07 text after the id of the ARN', hostile(5, (o) => { o.spec.targetGroupARN = `${tg()}/x`; }),
      ['manifest 5 (TargetGroupBinding slot-g1-1-public): spec.targetGroupARN is no target group ARN (arn:aws:elasticloadbalancing:<region>:<account>:targetgroup/<name>/<id>)']],
    ['X08 a region that is no region name', (() => { const l = base(); l[5].spec.targetGroupARN = tg(undefined, 'local'); l[6].spec.targetGroupARN = tg(undefined, 'local'); return check(l).problems; })(), [
      'manifest 5 (TargetGroupBinding slot-g1-1-public): spec.targetGroupARN is no target group ARN (arn:aws:elasticloadbalancing:<region>:<account>:targetgroup/<name>/<id>)',
      'manifest 6 (TargetGroupBinding slot-g1-1-internal): spec.targetGroupARN is no target group ARN (arn:aws:elasticloadbalancing:<region>:<account>:targetgroup/<name>/<id>)']],
    ['X13 ephemeralContainers empty', hostile(0, (o) => { pod(o).ephemeralContainers = []; }), [`${S}pod template has ephemeralContainers`]],

    // Landing E04f: the surviving mutants Z02 to Z25 of the E04e verifier (e04ev/mutate.mjs), each row named after the
    // mutant it kills.
    ['Z02 a slot of g2 on the pool bbb-g2, tolerating the taint of g2', hostile(0, (o) => {
      o.spec.template.metadata.labels['bbb-generation'] = 'g2'; pod(o).nodeSelector['karpenter.sh/nodepool'] = 'bbb-g2'; pod(o).tolerations[0].value = 'g2';
    }), []],
    ['Z03 the taint of bbb-g1 tolerated for every effect', hostile(0, (o) => { delete pod(o).tolerations[0].effect; }),
      [`${S}pod template toleration 0 goes beyond what bbb-media needs (only the taint of bbb-g1)`]],
    ['Z05 a slot with nodeName', hostile(0, (o) => { pod(o).nodeName = 'i-0123456789abcdef0'; }),
      [`${S}pod template sets nodeName: it skips the scheduler, node pools and taints`]],
    ['Z12 seccomp unset in a namespace other than bbb-frontend', hostile(1, (o) => { o.metadata.namespace = 'bbb-tools'; delete pod(o).securityContext; }),
      ["manifest 1 (Deployment greenlight): container greenlight must run under seccompProfile RuntimeDefault (its own or the pod's) outside bbb-media and bbb-turn"]],
    ['Z16 a URL password that starts with $ and is no variable', hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'DATABASE_URL', value: 'postgres://greenlight:$abc-def@db:5432/greenlight' }); }),
      ['manifest 1 (Deployment greenlight): container greenlight sets DATABASE_URL to a URL with a password']],
    ['Z17 a URL with a password under a name without URL', hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'REDIS_CACHE', value: 'rediss://:not-a-real-password@cache:6379' }); }),
      ['manifest 1 (Deployment greenlight): container greenlight sets REDIS_CACHE to a URL with a password']],
    ['Z18 a secret flag with a literal in command', hostile(2, (o) => { container(o, 'coturn').command = ['turnserver', '--static-auth-secret=x']; }),
      ['manifest 2 (Deployment coturn): container coturn has a secret as a literal in command 1']],
    ['Z20 a binding with an empty spec.networking', hostile(5, (o) => { o.spec.networking = {}; }),
      ['manifest 5 (TargetGroupBinding slot-g1-1-public): has spec.networking: the stacks, not the binding, open the security groups']],
    ['Z23 envFrom a ConfigMap as the second entry', hostile(0, (o) => { container(o, 'bbb-web').envFrom = [{ secretRef: { name: 'bbb-g1-secrets' } }, { configMapRef: { name: 'bbb-g1-host-files' } }]; }),
      [`${S}container bbb-web takes variables from a ConfigMap (envFrom configMapRef)`]],
    ['Z24 a Latin-1 letter in a name', hostile(0, (o) => { container(o, 'bbb-web').env.push({ name: 'SECR\u00c9T', value: 'x' }); }),
      [`${S}container bbb-web sets a variable whose name is not printable ASCII`]],
    ['Z25 secret flags with one dash, by = and as the next word', hostile(2, (o) => { container(o, 'coturn').args = ['-password=x', '-token', 'x']; }),
      ['manifest 2 (Deployment coturn): container coturn has a secret as a literal in args 0', 'manifest 2 (Deployment coturn): container coturn has a secret as a literal in args 1']],
  ];
  // Mutants X12, X23, X24: a Job, a Service and a binding of bbb-frontend, on their own list.
  const frontend = (kind: string, spec: object) => ({ apiVersion: KINDS[kind].apiVersion, kind, metadata: { name: 'scalelite-api', namespace: 'bbb-frontend' }, spec });
  rows.push(
    ['X12 a Job without automountServiceAccountToken', check([frontend('Job', { template: { spec: { securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, restartPolicy: 'Never', containers: [{ name: 'c', image: 'x' }] } } })]).problems,
      ['manifest 0 (Job scalelite-api): pod template must set automountServiceAccountToken: false']],
    ['X23 a NodePort in bbb-frontend', check([frontend('Service', { type: 'NodePort', selector: { a: 'b' }, ports: [{ port: 80 }] })]).problems,
      ["manifest 0 (Service scalelite-api): is of type NodePort: only ClusterIP (decision O-7, the stack's target groups carry the traffic)"]],
    ['X24 a binding of bbb-frontend without an ARN', check([frontend('TargetGroupBinding', { serviceRef: { name: 'scalelite-api', port: 80 }, targetGroupARN: 'scalelite' })]).problems,
      ['manifest 0 (TargetGroupBinding scalelite-api): spec.targetGroupARN is no target group ARN (arn:aws:elasticloadbalancing:<region>:<account>:targetgroup/<name>/<id>)']],
  );
  // Landing E11: the gaps the E04e verifier found passing (E04e-verify message 4, numbers E15 to E17, S15c, S15f to S15h,
  // S16f to S16h), the false refusals it found (message 5), the surviving mutant W06 of the E04f verifier, and the call's
  // own target groups (E04d finding T06). Each refusal next to the case that must still pass.
  const own = [tg(), tg(undefined, undefined, 'g1-1-internal')];
  const C = 'manifest 2 (Deployment coturn): container coturn ';
  const G = 'manifest 1 (Deployment greenlight): container greenlight ';
  rows.push(
    ['T06 the call\'s own target groups pass', check(base(), { region: 'eu-central-1', targetGroups: own }).problems, []],
    ['T06 a target group of another stack, same account and region, without TargetGroups (the shape rules alone)', hostile(6, (o) => { o.spec.targetGroupARN = tg(undefined, undefined, 'other-stack'); }, 'eu-central-1'), []],
    ['T06 a target group of another stack, same account and region', (() => { const l = base(); l[6].spec.targetGroupARN = tg(undefined, undefined, 'other-stack'); return check(l, { region: 'eu-central-1', targetGroups: own }).problems; })(),
      ["manifest 6 (TargetGroupBinding slot-g1-1-internal): target group is not one of this call's own (property TargetGroups)"]],
    ['T06 a call without target groups', check(base(), { targetGroups: [] }).problems, [
      "manifest 5 (TargetGroupBinding slot-g1-1-public): target group is not one of this call's own (property TargetGroups)",
      "manifest 6 (TargetGroupBinding slot-g1-1-internal): target group is not one of this call's own (property TargetGroups)"]],
    ['E15 SELinux super_t for the pod of a slot', hostile(0, (o) => { pod(o).securityContext = { seLinuxOptions: { type: 'super_t' } }; }),
      [`${S}pod template sets seLinuxOptions: the node's SELinux context is the one allowed`]],
    ['E15 SELinux for a slot container', hostile(0, (o) => { container(o, 'bbb-web').securityContext = { seLinuxOptions: { level: 's0' } }; }),
      [`${S}container bbb-web sets seLinuxOptions: the node's SELinux context is the one allowed`]],
    ['E16 AppArmor Unconfined for the pod of a slot', hostile(0, (o) => { pod(o).securityContext = { appArmorProfile: { type: 'Unconfined' } }; }),
      [`${S}pod template has appArmorProfile Unconfined`]],
    ['E16 AppArmor Localhost for coturn, lower case', hostile(2, (o) => { container(o, 'coturn').securityContext.appArmorProfile = { type: 'localhost', localhostProfile: 'any' }; }),
      [`${C}has appArmorProfile localhost`]],
    ['E16 AppArmor RuntimeDefault passes', hostile(0, (o) => { pod(o).securityContext = { appArmorProfile: { type: 'RuntimeDefault' } }; container(o, 'bbb-web').securityContext = { appArmorProfile: { type: 'RuntimeDefault' } }; }), []],
    ['E17 the AppArmor annotation', hostile(0, (o) => { o.spec.template.metadata.annotations['container.apparmor.security.beta.kubernetes.io/bbb-web'] = 'unconfined'; }),
      [`${S}pod template has the annotation container.apparmor.security.beta.kubernetes.io/bbb-web: appArmorProfile is the one place`]],
    ['S16f S16g a secret flag in each probe and lifecycle hook', hostile(2, (o) => {
      const c = container(o, 'coturn');
      c.livenessProbe = { exec: { command: ['turnutils_stunclient', '--password=x'] } };
      c.readinessProbe = { exec: { command: ['check', '--token', 'x'] } };
      c.startupProbe = { exec: { command: ['redis-cli', '--pass', 'x'] } };
      c.lifecycle = { postStart: { exec: { command: ['sh', '--secret=x'] } }, preStop: { exec: { command: ['notify', 'postgres://u:not-a-real-password@db/x'] } } };
    }), ['livenessProbe', 'readinessProbe', 'startupProbe', 'lifecycle.postStart', 'lifecycle.preStop'].map((f) => `${C}has a secret as a literal in ${f}.exec.command 1`)],
    ['S16f probes and hooks with variables, sleep and httpGet pass', hostile(0, (o) => {
      const c = container(o, 'bbb-web');
      c.livenessProbe = { httpGet: { path: '/bigbluebutton/api', port: 8090 } };
      c.startupProbe = { exec: { command: ['redis-cli', '--pass', '$(REDIS_PASSWORD)', 'ping'] } };
      c.lifecycle = { preStop: { exec: { command: ['sleep', '3600'] } } };
    }), []],
    ['S15c a JDBC URL with the password in its query', hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'JDBC_URL', value: 'jdbc:postgresql://db:5432/bbb?user=bbb&password=not-a-real-password' }); }),
      [`${G}sets JDBC_URL to a URL with a password`]],
    ['S15c the query password in args, after a semicolon', hostile(2, (o) => { container(o, 'coturn').args = ['jdbc:sqlserver://db/x?user=u;password=p']; }),
      [`${C}has a secret as a literal in args 0`]],
    ['S15c queries without a literal secret pass', hostile(1, (o) => {
      container(o, 'greenlight').env.push({ name: 'JDBC_URL', value: 'jdbc:postgresql://db:5432/bbb?user=bbb&sslmode=require' }, { name: 'PG_URL', value: 'jdbc:postgresql://db/bbb?password=$(PGPASSWORD)' },
        { name: 'LINK', value: 'https://example.com/join?token=' }, { name: 'SEARCH', value: 'https://example.com/?q=secret' });
    }), []],
    ['S15h a footer with a port URL and an e-mail address passes', hostile(1, (o) => {
      container(o, 'greenlight').env.push({ name: 'WELCOME_FOOTER', value: 'Help: https://help.example.com:8443,support@example.com' }, { name: 'FOOTER2', value: 'https://help.example.com:443;team@example.com' });
    }), []],
    ['S15h a password next to a port and a comma is still refused', hostile(1, (o) => {
      container(o, 'greenlight').env.push({ name: 'A_URL', value: 'https://u:8443pw@help.example.com' }, { name: 'B_URL', value: 'https://help:pw,x@example.com' });
    }), [`${G}sets A_URL to a URL with a password`, `${G}sets B_URL to a URL with a password`]],
    ['S16h a file flag with a path passes', hostile(2, (o) => { container(o, 'coturn').args = ['--tls-key-file=/etc/tls/key.pem', '--pkey-file', '/etc/tls/key.pem', '--secret-dir=/run/secrets']; }), []],
    ['S16h a file flag with no path, and a key flag with a path, are refused', hostile(2, (o) => { container(o, 'coturn').args = ['--tls-key-file=hunter2', '--tls-key=/etc/tls/key.pem', '--password-file', 'relative/x']; }),
      [0, 1, 2].map((i) => `${C}has a secret as a literal in args ${i}`)],
    ['W06 a secret in command next to args', hostile(2, (o) => { container(o, 'coturn').command = ['turnserver', '--static-auth-secret=x']; container(o, 'coturn').args = ['--log-file=stdout']; }),
      [`${C}has a secret as a literal in command 1`]],
    ['S15f S15g a URL with a password in ConfigMap data', check([cm('bbb-g1-host-files', {
      'bbb-web.properties': 'redis.url=redis://:not-a-real-password@10.7.7.5:6379\n', 'jdbc.properties': 'url=jdbc:postgresql://db/bbb?password=x',
      'ok.yml': 'help: https://help.example.com:8443,support@example.com\npg: postgres://db/x?sslmode=require\nvar: postgres://u:$(PW)@db/x',
    })]).problems, ['manifest 0 (ConfigMap bbb-g1-host-files): data bbb-web.properties holds a URL with a password', 'manifest 0 (ConfigMap bbb-g1-host-files): data jdbc.properties holds a URL with a password']],
  );
  // Landing E11b (E11 verifier, message 1): every URL of a value is read, the port exception holds for its own URL only.
  // A port URL with an e-mail address before, after or between URLs with a password; the passing values stay free.
  const PORT = 'https://help.example.com:8443,support@example.com';
  const PW = 'postgres://admin:not-a-real-pw@db.example.com/bbb';
  const hidden: [string, string][] = [
    ['port URL first', `Help: ${PORT} DB: ${PW}`], ['port URL last', `DB: ${PW} Help: ${PORT}`],
    ['three URLs', `${PORT} https://b.example.com:443;team@example.com redis://:not-a-real-pw@10.7.7.5:6379`],
    ['two port URLs around one', `${PORT},${PW},https://c.example.com:80,ops@example.com`],
    ['a query password after a port URL', `${PORT} jdbc:postgresql://db/bbb?user=u&password=not-a-real-pw`],
    ['a URL in the query of another', 'https://help.example.com/?next=1,jdbc:postgresql://db/bbb?password=not-a-real-pw'],
  ];
  const free = [`Help: ${PORT} and https://b.example.com:443;team@example.com`, `${PORT} postgres://u:$(PW)@db/x https://c.example.com:80,ops@example.com`];
  rows.push(
    ...hidden.map(([what, v]): [string, string[], string[]] => [`E11b env: ${what}`, hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'WELCOME_FOOTER', value: v }); }), [`${G}sets WELCOME_FOOTER to a URL with a password`]]),
    ...hidden.map(([what, v]): [string, string[], string[]] => [`E11b args: ${what}`, hostile(2, (o) => { container(o, 'coturn').args = [v]; }), [`${C}has a secret as a literal in args 0`]]),
    ['E11b ConfigMap data: each case', check([cm('bbb-g1-host-files', Object.fromEntries(hidden.map(([, v], i) => [`k${i}`, v])))]).problems,
      hidden.map((_, i) => `manifest 0 (ConfigMap bbb-g1-host-files): data k${i} holds a URL with a password`)],
    ['E11b several free URLs in one value pass', hostile(1, (o) => { free.forEach((value, i) => container(o, 'greenlight').env.push({ name: `FOOTER${i}`, value })); }), []],
    ['E11b several free URLs in args and ConfigMap data pass', [...hostile(2, (o) => { container(o, 'coturn').args = free; }), ...check([cm('bbb-g1-host-files', { a: free[0], b: free[1] })]).problems], []],
    // E11 verifier V26: the exception needs at least one digit; a password that starts with the separator is refused.
    ['E11b V26 a password that starts with a comma or semicolon', hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'A_URL', value: 'https://u:,x@example.com' }, { name: 'B_URL', value: 'https://u:;x@example.com' }); }),
      [`${G}sets A_URL to a URL with a password`, `${G}sets B_URL to a URL with a password`]],
    // Six digits are no port: the exception takes one to five.
    ['E11b six digits before the comma', hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'A_URL', value: 'https://u:123456,x@example.com' }); }), [`${G}sets A_URL to a URL with a password`]],
    // E11 verifier V31: a file flag's path has no space; a word after it is a literal.
    ['E11b V31 a file flag whose path is followed by a word', hostile(2, (o) => { container(o, 'coturn').args = ['--tls-key-file=/etc/tls/key.pem hunter2', '--password-file=/run/x y']; }),
      [0, 1].map((i) => `${C}has a secret as a literal in args ${i}`)],
  );
  // Landing E12a (E11b verifier B15, B16, B02 and survivor W07): a secret in a fragment, a JDBC URL without //, a user and
  // a password without a scheme, and a second URL with a query in one value; at env, args and ConfigMap data, each next
  // to similar values that must pass.
  const gaps: [string, string][] = [
    ['B15 a token in the fragment', 'https://app.example.com/cb#access_token=not-a-real-token'],
    ['B15 a password in the fragment after a query', 'https://app.example.com/cb?state=1#password=not-a-real-pw'],
    ['B16 a JDBC URL without //', 'jdbc:postgresql:bbb?user=u&password=not-a-real-pw'],
    ['B02 a user and a password without a scheme', 'admin:not-a-real-pw@db.example.com:5432/bbb'],
    ['B02 after a name and =', 'DB=admin:not-a-real-pw@db.example.com'],
    ['B02 in quotes', 'redis: "default:not-a-real-pw@10.7.7.5:6379"'],
    ['W07 a second URL with a query, the first one free', 'https://a.example.com/?q=1 jdbc:postgresql://db/bbb?password=not-a-real-pw'],
  ];
  const fine = ['https://app.example.com/docs#password-reset', 'https://app.example.com/#/join?token=', 'https://app.example.com/cb#access_token=$(TOKEN)',
    'jdbc:postgresql:bbb?user=u&sslmode=require', 'jdbc:postgresql:bbb?password=$(PGPASSWORD)', 'admin@db.example.com:5432/bbb', 'u:$(PW)@db.example.com',
    'help.example.com:8443,support@example.com', 'mailto:support@example.com <a href="mailto:ops@example.com">', 'sip:alice@example.com', 'redis:7.4@sha256:0123abcd',
    'https://a.example.com/?q=1 https://b.example.com/?page=2#top'];
  rows.push(
    ...gaps.map(([what, v]): [string, string[], string[]] => [`E12a env: ${what}`, hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'WELCOME_FOOTER', value: v }); }), [`${G}sets WELCOME_FOOTER to a URL with a password`]]),
    ...gaps.map(([what, v]): [string, string[], string[]] => [`E12a args: ${what}`, hostile(2, (o) => { container(o, 'coturn').args = [v]; }), [`${C}has a secret as a literal in args 0`]]),
    ['E12a ConfigMap data: each case', check([cm('bbb-g1-host-files', Object.fromEntries(gaps.map(([, v], i) => [`k${i}`, v])))]).problems,
      gaps.map((_, i) => `manifest 0 (ConfigMap bbb-g1-host-files): data k${i} holds a URL with a password`)],
    ['E12a similar values pass in env', hostile(1, (o) => { fine.forEach((value, i) => container(o, 'greenlight').env.push({ name: `FOOTER${i}`, value })); }), []],
    ['E12a similar values pass in args and ConfigMap data', [...hostile(2, (o) => { container(o, 'coturn').args = fine; }), ...check([cm('bbb-g1-host-files', Object.fromEntries(fine.map((v, i) => [`k${i}`, v])))]).problems], []],
  );
  // Landing T15 (E12a verifier mutants G01 to G13, old gaps J03, J06, N15, N19 and E11b verifier B09, B17): the
  // separators and bounds of the rule without a scheme, the user@host schemes, `;` parameters of SQL Server and H2,
  // and percent-decoded query names; each refused value next to similar values that must pass.
  const t15: [string, string][] = [
    ['G01 after a comma', 'Help,admin:not-a-real-pw@db.example.com'],
    ['G02 after a semicolon', 'Help;admin:not-a-real-pw@db.example.com'],
    ['G04 before an IPv6 host', 'admin:not-a-real-pw@[2001:db8::1]:5432/bbb'],
    ['G06 a user that contains a user@host scheme', 'simon:not-a-real-pw@db.example.com'],
    ['G12 a second pair after a free one', 'mailto:ops@example.com admin:not-a-real-pw@db.example.com'],
    ['G13 a JDBC subprotocol with a digit', 'jdbc:db2:bbb?password=not-a-real-pw'],
    ['J03 SQL Server parameters after ;', 'jdbc:sqlserver://db:1433;databaseName=bbb;user=sa;password=not-a-real-pw'],
    ['J06 H2 parameters after ;', 'jdbc:h2:mem:test;PASSWORD=not-a-real-pw'],
    ['N19 a password after sip:', 'sip:alice:not-a-real-pw@pbx.example.com'],
    ['N19 a password after mailto:', 'mailto:admin:not-a-real-pw@db.example.com'],
    ['N15 a password without user and scheme', ':not-a-real-pw@cache.example.com:6379'],
    ['B17 a percent-encoded secret name', 'https://app.example.com/?p%61ssword=not-a-real-pw'],
    ['B17 pass%77ord', 'https://app.example.com/?pass%77ord=not-a-real-pw'],
    // T15 verifier, blocker: a free port password hid the user and password after its , or ; (main refused all but the last).
    ['V1 IPv6 URL, port, comma, user and password', 'https://[2001:db8::1]:8443,user:not-a-real-pw@db'],
    ['V2 IPv6 URL, port, semicolon, user and password', 'https://[2001:db8::1]:8443;admin:not-a-real-pw@db.example.com:5432/bbb'],
    ['V3 IPv6 loopback URL, port, comma, user and password', 'https://[::1]:8443,admin:not-a-real-pw@db'],
    ['V4 IPv6 host without a scheme, port, comma, user and password', '[2001:db8::1]:8443,admin:not-a-real-pw@db'],
    ['V5 a host list with an IPv6 host', 'hosts=[2001:db8::1]:6379,cache:not-a-real-pw@redis'],
    ['V6 an empty user, port, comma, user and password', 'x=:1234,user:not-a-real-pw@db'],
    ['V7 :port at the start, comma, user and password', ':6379,admin:not-a-real-pw@db.example.com'],
    ['V8 a list of :ports, user and password', 'redis-hosts=:6379,admin:not-a-real-pw@db'],
    ['V9 after a space, :port, semicolon, user and password', 'hosts :6379;admin:not-a-real-pw@db'],
    ['V10 host:port, comma, user and password (also passed on main)', 'cache:6379,admin:not-a-real-pw@db'],
    // The IPv6 tail of the port exception: only after a user part that opens with [, only hex digits, : and . inside.
    ['V11 a ] in a password without an IPv6 host', 'https://u:cafe]:8443,x@db.example.com'],
    ['V12 a ] in a password after a user', 'https://admin:dead]:5432;not-a-real-pw@db.example.com'],
    ['V13 a non-hex IPv6 tail', 'https://[2001:db8::zz]:8443,x@db.example.com'],
    ['V14 a non-hex IPv6 user part', 'https://[zz:db8::1]:8443,x@db.example.com'],
    // T15 second verification (mutants K12, K05, finding 2): the password before other ; parameters, an empty user after
    // the port password, and a [ inside the user part is no IPv6 host.
    ['P1 SQL Server password before other parameters', 'jdbc:sqlserver://db:1433;databaseName=bbb;user=sa;password=not-a-real-pw;encrypt=true'],
    ['P2 an empty user after a port password', 'https://[::1]:8443,:not-a-real-pw@db'],
    ['P3 a [ inside the user part', 'https://x[ab:cd]:8443,not-a-real-pw@db'],
  ];
  const t15fine = ['redis:7.4@sha384:0123abcd', 'redis:7.4@sha512:0123abcd', 'MAILTO:Support@example.com', 'sips:alice@pbx.example.com',
    'sip:alice@pbx.example.com:5060', 'https://[2001:db8::1]:8443,support@example.com', 'https://[::1]:8443;ops@example.com',
    'jdbc:sqlserver://db:1433;databaseName=bbb;integratedSecurity=true', 'jdbc:sqlserver://db:1433;password=$(DB_PASSWORD)',
    'jdbc:h2:mem:test;DB_CLOSE_DELAY=-1', 'https://app.example.com/?p%61ge=2', 'https://app.example.com/?bad%zzname=x',
    // G03: a path segment with : and @ (RFC 3986 allows both in a path) is no pair; without a scheme a pair needs a separator before it.
    'https://app.example.com/wiki/Talk:Page@2026',
    // T15 second verification (K01, K02): IPv6 hosts with hex letters, lower and upper case, before a port and e-mail addresses.
    'https://[fd12:3456::23]:8443,ops@example.com', 'https://[FE80::1]:8443;ops@example.com,support@example.com', 'https://[2001:DB8::CAFE]:8443,ops@example.com'];
  rows.push(
    ...t15.map(([what, v]): [string, string[], string[]] => [`T15 env: ${what}`, hostile(1, (o) => { container(o, 'greenlight').env.push({ name: 'WELCOME_FOOTER', value: v }); }), [`${G}sets WELCOME_FOOTER to a URL with a password`]]),
    ...t15.map(([what, v]): [string, string[], string[]] => [`T15 args: ${what}`, hostile(2, (o) => { container(o, 'coturn').args = [v]; }), [`${C}has a secret as a literal in args 0`]]),
    ['T15 ConfigMap data: each case', check([cm('bbb-g1-host-files', Object.fromEntries(t15.map(([, v], i) => [`k${i}`, v])))]).problems,
      t15.map((_, i) => `manifest 0 (ConfigMap bbb-g1-host-files): data k${i} holds a URL with a password`)],
    ['T15 similar values pass in env', hostile(1, (o) => { t15fine.forEach((value, i) => container(o, 'greenlight').env.push({ name: `FOOTER${i}`, value })); }), []],
    ['T15 similar values pass in args and ConfigMap data', [...hostile(2, (o) => { container(o, 'coturn').args = t15fine; }), ...check([cm('bbb-g1-host-files', Object.fromEntries(t15fine.map((v, i) => [`k${i}`, v])))]).problems], []],
  );
  // E11 verifier V01 to V03: the call's own target groups are compared exactly, not by name, prefix or substring.
  const tgId = (name: string, id: string) => tg(undefined, undefined, name).replace('0123456789abcdef', id);
  const foreignTg = (arn: string) => { const l = base(); l[6].spec.targetGroupARN = arn; return check(l, { region: 'eu-central-1', targetGroups: own }).problems; };
  for (const [what, arn] of [['own name, other id', tgId('g1-1-internal', 'fedcba9876543210')], ['own ARN with its last four digits changed', tgId('g1-1-internal', '0123456789ab0000')],
    ['own ARN with more digits', tgId('g1-1-internal', '0123456789abcdef00')], ['a name inside an own name', tgId('g1-1', '0123456789abcdef')],
    ['an own name in upper case', tgId('G1-1-INTERNAL', '0123456789abcdef')], ['an own name with a suffix', tgId('g1-1-internal2', '0123456789abcdef')]]) {
    rows.push([`E11b target group: ${what}`, foreignTg(arn), ["manifest 6 (TargetGroupBinding slot-g1-1-internal): target group is not one of this call's own (property TargetGroups)"]]);
  }
  for (const [name, got, want] of rows) assert.deepEqual(got, want, name);

  // The names: what says secret needs a secretKeyRef; the literal names of the generated objects pass.
  // E04e (E04d-verify S09, S11 to S14): lookalike digits, PASSPHRASE, an acronym before Key, a digit after KEY,
  // CREDENTIALS, a word ending in KEY. MONKEY is refused as well: a false refusal no generated object has.
  // E04f (mutant Z15): a literal name passes only exactly, not as the start of a longer name.
  const names = ['SHARED_SECRET', 'HASURA_GRAPHQL_ADMIN_SECRET', 'PGPASSWORD', 'smtpPassword', 'DB_PASSWD', 'GITHUB_TOKEN', 'API_KEY', 'LIVEKIT_KEYS', 'SECRET_KEY_BASE', 'privateKey', 'MYSQL_PWD', 'ldap.pass',
    'S3CRET', 'P4SSW0RD', '$ECRET', 'T0KEN', 'PASSPHRASE', 'APIKey', 'SIGNING_KEY1', 'DB_PASS2', 'DB_CREDENTIALS', 'awsCredential', 'OPENAI_APIKEY', 'LIVEKIT_APIKEYS', 'MONKEY', 'DBPwd',
    'BBBRECORDER_LIVEKIT_APIKEYS', 'DATABASE_CREDENTIALS_VERSION_X',
    // E11 (E04e verifier): CRED and CREDS as words, and a word read as a whole before its digits go (PA55).
    'CREDS', 'DB_CRED', 'PA55', 'smtpCreds',
    // E11b (E11 verifier): a digit before a capital is read as a letter inside the word too (CR3DS), and still ends a word (db2Pass).
    'CR3DS', 'DB_CR3DS', 'P455WORD', 'db2Pass', 'v1Pwd',
    'BBBRECORDER_LIVEKIT_APIKEY', 'DATABASE_CREDENTIALS_VERSION', 'SMTP_CREDENTIALS_VERSION', 'SMTP_AUTH', 'IGNORE_TLS_CERT_ERRORS', 'KEYCLOAK_URL', 'PASSENGER_APP_ENV',
    'DATABASE_URL', 'REDIS_URL', 'SMTP_SENDER_EMAIL', 'SPRING_APPLICATION_JSON', 'BBBRECORDER_LIVEKIT_HOST', 'POSTGRES_USER', 'STUN_SERVER', 'TURN_HOST', 'JAVA_OPTS', 'RUBYOPT', 'NODE_OPTIONS', 'CREDIT_LIMIT', 'SCREDS_X1', 'POSTGRES_PORT_5432', 'S3Bucket', 'MP3Dir'];
  assert.deepEqual(names.filter(secretName), names.slice(0, 37));

  // The helper names the cluster's region: a target group elsewhere refuses the list before any call, also before the
  // previous run of a Job of the list is removed.
  const before = fake.requests.length;
  const job = { apiVersion: 'batch/v1', kind: 'Job', metadata: { name: 'greenlight-setup', namespace: 'bbb-frontend' }, spec: { template: { spec: { automountServiceAccountToken: false, securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, restartPolicy: 'Never', containers: [{ name: 'c', image: 'x' }] } } } };
  const properties = { ClusterName: CLUSTER.name, Region: 'eu-west-1', Endpoint: CLUSTER.endpoint, CaData: CLUSTER.caData, Manifests: JSON.stringify([job, binding('slot-g1-1-public', tg())]), TargetGroups: JSON.stringify([tg()]), OnDelete: 'keep' };
  // Landing E12a (E11 mutant M02): a clock that moves with each wait, so a list that slips past the guard ends in a failed
  // wait and an assertion, never in a test that waits forever.
  let clock = 0;
  const deps = { credentials: async () => CREDS, transport: fake.transport, sleep: async (ms: number) => { clock += ms; }, now: () => clock, log: () => {}, error: () => {} };
  const refused = await k8sApplyHelper({ action: 'create', properties, deadline: 3_600_000 }, deps).catch((e) => e);
  assert.match(refused.message, /target group in eu-central-1, not in the cluster's region eu-west-1/);
  assert.equal(fake.requests.length, before);
  // Landing E11: the helper holds the bindings to the call's TargetGroups, also before the Job's previous run goes; the
  // property must be a JSON list of target group ARNs, and OnDelete keep or delete.
  const foreign = await k8sApplyHelper({ action: 'create', properties: { ...properties, Region: 'eu-central-1', TargetGroups: JSON.stringify([tg(undefined, undefined, 'g1-1-internal')]) }, deadline: 3_600_000 }, deps).catch((e) => e);
  assert.match(foreign.message, /manifest 1 \(TargetGroupBinding slot-g1-1-public\): target group is not one of this call's own \(property TargetGroups\)/);
  assert.equal(fake.requests.length, before);
  for (const [TargetGroups, want] of [[undefined, /property TargetGroups is no JSON: property TargetGroups must be a non-empty string/], ['{', /property TargetGroups is no JSON/], ['["scalelite"]', /must be a JSON list of target group ARNs/], ['{"a":1}', /must be a JSON list of target group ARNs/]] as const) {
    assert.match((await k8sApplyHelper({ action: 'create', properties: { ...properties, Region: 'eu-central-1', TargetGroups }, deadline: 1 }, deps).catch((e) => e)).message, want);
  }
  for (const OnDelete of [undefined, 'remove']) {
    assert.match((await k8sApplyHelper({ action: 'update', properties: { ...properties, Region: 'eu-central-1', OnDelete }, deadline: 1 }, deps).catch((e) => e)).message, /property OnDelete must be/);
  }
  assert.equal(fake.requests.length, before);
});

// Landing E11 (E06c finding): the call of a generation that leaves the configuration removes its objects on delete
// (OnDelete delete), bindings first; a Namespace and an object of SYSTEM_ALLOWED stay; a refused list deletes nothing;
// a call without OnDelete (made before E11) and OnDelete keep make no call.
test('helper k8s-apply: OnDelete delete removes the objects of the list in reverse order, after the same check', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const waits: number[] = [];
  // Landing E12a (E11 mutant M24): the clock moves with each wait, and the create of a slot list waits for nothing.
  let clock = 0;
  const deps = { credentials: async () => CREDS, transport: fake.transport, sleep: async (ms: number) => { waits.push(ms); clock += ms; }, now: () => clock, log: (l: string) => logs.push(l), error: (l: string) => errors.push(l) };
  const binding = { apiVersion: 'eks.amazonaws.com/v1', kind: 'TargetGroupBinding', metadata: { name: 'slot-g1-1-public', namespace: 'bbb-media' }, spec: { serviceRef: { name: 'slot-g1-1', port: 8443 }, targetGroupARN: TG, targetType: 'ip' } };
  const service = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'slot-g1-1', namespace: 'bbb-media' }, spec: { selector: { 'bbb-slot': 'g1-1' }, ports: [{ port: 8443 }] } };
  const deployment = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'slot-g1-1', namespace: 'bbb-media' }, spec: { replicas: 0, template: { ...structuredClone(mediaTemplate), spec: { ...structuredClone(mediaPod), containers: [{ name: 'c', image: 'x' }] } } } };
  const pv = { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'bbb-g1-spool' }, spec: { capacity: { storage: '5Gi' } } };
  const ns = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'bbb-e11' } };
  const system = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'amazon-vpc-cni', namespace: 'kube-system' }, data: { 'enable-network-policy-controller': 'true' } };
  const manifests = [ns, system, cm('bbb-g1-host-files', { a: '1' }), service, deployment, binding, pv];
  const properties = { ClusterName: CLUSTER.name, Region: CLUSTER.region, Endpoint: CLUSTER.endpoint, CaData: CLUSTER.caData, Manifests: JSON.stringify(manifests), TargetGroups: JSON.stringify([TG]), OnDelete: 'delete' };
  assert.equal((await k8sApplyHelper({ action: 'create', properties, deadline: 3_600_000 }, deps)).data?.Applied, '7');
  assert.deepEqual(waits, []);
  fake.requests.length = 0;
  logs.length = 0;

  // Nothing is in the cluster for the PersistentVolume's name: it counts as gone.
  fake.drop('/api/v1/persistentvolumes/bbb-g1-spool');
  const deleted = await k8sApplyHelper({ action: 'delete', properties, physicalId: 'k8s-apply', deadline: 3_600_000 }, deps);
  assert.deepEqual(deleted, { physicalId: 'k8s-apply', data: { Deleted: '4' } });
  const removed = fake.requests.filter((r) => r.method === 'DELETE');
  assert.deepEqual(removed.map((r) => r.path), [
    '/apis/eks.amazonaws.com/v1/namespaces/bbb-media/targetgroupbindings/slot-g1-1-public', '/apis/apps/v1/namespaces/bbb-media/deployments/slot-g1-1',
    '/api/v1/namespaces/bbb-media/services/slot-g1-1', `${CM_PATH}/bbb-g1-host-files`,
  ]);
  assert.ok(removed.every((r) => JSON.parse(r.body).propagationPolicy === 'Background'));
  assert.deepEqual(logs, [
    'k8s-apply: TargetGroupBinding bbb-media/slot-g1-1-public: deleted', 'k8s-apply: Deployment bbb-media/slot-g1-1: deleted', 'k8s-apply: Service bbb-media/slot-g1-1: deleted',
    'k8s-apply: ConfigMap bbb-media/bbb-g1-host-files: deleted', 'k8s-apply: PersistentVolume bbb-g1-spool: absent', 'k8s-apply: Namespace bbb-e11: stays in the cluster',
    'k8s-apply: ConfigMap kube-system/amazon-vpc-cni: stays in the cluster',
  ]);
  assert.ok(fake.requests.every((r) => r.method === 'GET' || r.method === 'DELETE'));
  // A repeat: the objects are already being deleted, no second DELETE.
  fake.requests.length = 0;
  assert.equal((await k8sApplyHelper({ action: 'delete', properties, physicalId: 'k8s-apply', deadline: 3_600_000 }, deps)).data?.Deleted, '0');
  assert.deepEqual(fake.requests.filter((r) => r.method === 'DELETE'), []);

  // A 403 while the access entry is not in force repeats the delete.
  fake.queue(`GET /apis/eks.amazonaws.com/v1/namespaces/bbb-media/targetgroupbindings/slot-g1-1-public`, { status: 403, body: status(403, 'Forbidden', 'no') });
  waits.length = 0;
  await k8sApplyHelper({ action: 'delete', properties, physicalId: 'k8s-apply', deadline: 3_600_000 }, deps);
  assert.deepEqual(waits, [FIRST_RETRY_MS]);

  // A list the guard refuses (here: a target group that is not the call's own) deletes nothing and says so, at error
  // level (landing E12a), and the delete still succeeds: a stack delete or rollback is not blocked by it.
  assert.deepEqual(errors, []);
  fake.requests.length = 0;
  logs.length = 0;
  assert.deepEqual(await k8sApplyHelper({ action: 'delete', properties: { ...properties, TargetGroups: '[]' }, physicalId: 'k8s-apply', deadline: 3_600_000 }, deps), { physicalId: 'k8s-apply', data: { Deleted: '0' } });
  assert.deepEqual(fake.requests, []);
  assert.deepEqual(waits, [FIRST_RETRY_MS]);
  assert.equal(errors.length, 1);
  assert.ok(logs.every((l) => !l.includes('refused')));
  assert.match(errors[0], /^k8s-apply: delete: 1 manifest\(s\) refused, nothing deleted; objects the list applied before stay in the cluster:\nmanifest 5 \(TargetGroupBinding slot-g1-1-public\): target group is not one of this call's own/);

  // OnDelete keep and a call without OnDelete: no call.
  for (const p of [{ ...properties, OnDelete: 'keep' }, Object.fromEntries(Object.entries(properties).filter(([k]) => k !== 'OnDelete'))]) {
    assert.deepEqual(await k8sApplyHelper({ action: 'delete', properties: p, physicalId: 'k8s-apply', deadline: 1 }, deps), { physicalId: 'k8s-apply' });
  }
  assert.deepEqual(fake.requests, []);
  assert.match((await k8sApplyHelper({ action: 'delete', properties: { ...properties, OnDelete: 'purge' }, physicalId: 'k8s-apply', deadline: 1 }, deps).catch((e) => e)).message, /property OnDelete must be keep or delete/);
});

// Landing E12a (E11 builder finding): the TURN call (turn-nodes.json and turn-coturn.json, OnDelete delete) removes every
// TURN object when TURN leaves the configuration, the bindings first and the NodeClass last; none of them stays.
test('helper k8s-apply: the TURN call removes coturn, its bindings, the NodePool turn and the NodeClass bbb-turn on delete', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const deps = { credentials: async () => CREDS, transport: fake.transport, sleep: async () => { throw new Error('no wait expected'); }, now: () => 0, log: (l: string) => logs.push(l), error: (l: string) => errors.push(l) };
  const manifests = assetList(['turn-nodes.json', 'turn-coturn.json']);
  const properties = { ClusterName: CLUSTER.name, Region: CLUSTER.region, Endpoint: CLUSTER.endpoint, CaData: CLUSTER.caData, Manifests: JSON.stringify(manifests),
    TargetGroups: JSON.stringify([values.tcpTargetGroup, values.udpTargetGroup]), OnDelete: 'delete' };
  assert.equal((await k8sApplyHelper({ action: 'create', properties, deadline: 3_600_000 }, deps)).data?.Applied, '9');
  fake.requests.length = 0;
  logs.length = 0;
  assert.deepEqual(await k8sApplyHelper({ action: 'delete', properties, physicalId: 'k8s-apply', deadline: 3_600_000 }, deps), { physicalId: 'k8s-apply', data: { Deleted: '9' } });
  assert.deepEqual(logs, [
    'TargetGroupBinding bbb-turn/coturn-udp', 'TargetGroupBinding bbb-turn/coturn-tcp', 'Deployment bbb-turn/coturn', 'PodDisruptionBudget bbb-turn/coturn', 'Service bbb-turn/coturn',
    'SecretProviderClass bbb-turn/coturn', 'ServiceAccount bbb-turn/coturn', 'NodePool turn', 'NodeClass bbb-turn',
  ].map((o) => `k8s-apply: ${o}: deleted`));
  assert.equal(fake.requests.filter((r) => r.method === 'DELETE').length, 9);
  assert.deepEqual(errors, []);
});

// Landing E11 (E05-verify): after the apply the helper waits until each Deployment of bbb-frontend is available, with
// its own limit and never past the deadline; a slot Deployment (bbb-media, 0 replicas) is not waited for.
test('helper k8s-apply: waits until the frontend Deployments are available; fails on ProgressDeadlineExceeded, when one is gone, and at its limit', async () => {
  let clock = 0;
  const waits: number[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  let onSleep: (n: number) => void = () => {};
  const deps = { credentials: async () => CREDS, transport: fake.transport, sleep: async (ms: number) => { waits.push(ms); clock += ms; onSleep(waits.length); }, now: () => clock, log: (l: string) => logs.push(l), error: (l: string) => errors.push(l) };
  const FRONT = '/apis/apps/v1/namespaces/bbb-frontend/deployments';
  const frontend = (name: string) => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace: 'bbb-frontend' },
    spec: { replicas: 1, template: { spec: { automountServiceAccountToken: false, securityContext: { seccompProfile: { type: 'RuntimeDefault' } }, containers: [{ name: 'c', image: 'x' }] } } } });
  const slot = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'slot-g1-9', namespace: 'bbb-media' }, spec: { replicas: 0, template: { ...structuredClone(mediaTemplate), spec: { ...structuredClone(mediaPod), containers: [{ name: 'c', image: 'x' }] } } } };
  const properties = (list: object[]) => ({ ClusterName: CLUSTER.name, Region: CLUSTER.region, Endpoint: CLUSTER.endpoint, CaData: CLUSTER.caData, Manifests: JSON.stringify(list), TargetGroups: '[]', OnDelete: 'keep' });
  const status = (path: string, s: object) => { fake.object(path)!.metadata.generation = 2; fake.object(path)!.status = s; };
  const ready = { observedGeneration: 2, replicas: 1, updatedReplicas: 1, availableReplicas: 1, conditions: [{ type: 'Available', status: 'True' }, { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' }] };

  // Scalelite-api: first seen at an older generation, then rolled out but not yet available, then available. The slot
  // is never read after its apply.
  onSleep = (n) => status(`${FRONT}/scalelite-api`, n === 1 ? { ...ready, observedGeneration: 1 } : n === 2 ? { ...ready, availableReplicas: 0, conditions: [{ type: 'Available', status: 'False' }] } : ready);
  const r = await k8sApplyHelper({ action: 'create', properties: properties([frontend('scalelite-api'), slot]), deadline: 3_600_000 }, deps);
  assert.equal(r.data?.Applied, '2');
  assert.deepEqual(waits, [AVAILABLE_POLL_MS, AVAILABLE_POLL_MS, AVAILABLE_POLL_MS]);
  assert.equal(logs.at(-1), 'k8s-apply: Deployment bbb-frontend/scalelite-api: available');
  assert.deepEqual(fake.requests.filter((q) => q.method === 'GET' && q.path.endsWith('/slot-g1-9')).length, 1, 'the slot is read once, before its apply');

  // An old replica still terminating keeps the wait going; the Available condition is needed too.
  waits.length = 0;
  onSleep = (n) => status(`${FRONT}/scalelite-api`, n === 1 ? { ...ready, replicas: 2 } : n === 2 ? { ...ready, conditions: [] } : ready);
  status(`${FRONT}/scalelite-api`, { ...ready, updatedReplicas: 0 });
  await k8sApplyHelper({ action: 'update', properties: properties([frontend('scalelite-api')]), deadline: 3_600_000 }, deps);
  assert.equal(waits.length, 3);

  // ProgressDeadlineExceeded fails at once.
  onSleep = () => {};
  status(`${FRONT}/scalelite-api`, { ...ready, availableReplicas: 0, conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }] });
  fake.queue(`PATCH ${FRONT}/scalelite-api`, { status: 200, body: fake.object(`${FRONT}/scalelite-api`) });
  waits.length = 0;
  const stuck = await k8sApplyHelper({ action: 'update', properties: properties([frontend('scalelite-api')]), deadline: 3_600_000 }, deps).catch((e) => e);
  assert.match(stuck.message, /^k8s-apply: Deployment bbb-frontend\/scalelite-api did not roll out \(ProgressDeadlineExceeded\)/);
  assert.deepEqual(waits, []);

  // Never available: fails after AVAILABLE_MS; with an earlier deadline, at the deadline.
  status(`${FRONT}/scalelite-api`, { ...ready, availableReplicas: 0, conditions: [] });
  for (const [deadline, sleeps] of [[3_600_000, AVAILABLE_MS / AVAILABLE_POLL_MS], [60_000, 6]] as const) {
    clock = 0;
    waits.length = 0;
    fake.queue(`PATCH ${FRONT}/scalelite-api`, { status: 200, body: fake.object(`${FRONT}/scalelite-api`) });
    const late = await k8sApplyHelper({ action: 'update', properties: properties([frontend('scalelite-api')]), deadline }, deps).catch((e) => e);
    assert.match(late.message, /^k8s-apply: Deployment bbb-frontend\/scalelite-api was not available within 600 s or the deadline$/);
    assert.equal(waits.length, sleeps);
  }

  // Gone while it rolled out.
  onSleep = () => fake.drop(`${FRONT}/scalelite-api`);
  clock = 0;
  fake.queue(`PATCH ${FRONT}/scalelite-api`, { status: 200, body: fake.object(`${FRONT}/scalelite-api`) });
  assert.match((await k8sApplyHelper({ action: 'update', properties: properties([frontend('scalelite-api')]), deadline: 3_600_000 }, deps).catch((e) => e)).message, /disappeared while it rolled out/);

  // Landing E11b (E11 verifier V20 to V22): every Deployment of the list is awaited, not only the first; the condition
  // Available and availableReplicas each hold the wait on their own.
  const two = [frontend('scalelite-poller'), frontend('greenlight')];
  onSleep = () => { status(`${FRONT}/scalelite-poller`, ready); status(`${FRONT}/greenlight`, ready); };
  clock = 0;
  waits.length = 0;
  await k8sApplyHelper({ action: 'create', properties: properties(two), deadline: 3_600_000 }, deps);
  assert.deepEqual(waits, [AVAILABLE_POLL_MS]);
  // The first is available; the second has every replica available but Available False, then Available True with no
  // replica available, then both.
  status(`${FRONT}/greenlight`, { ...ready, conditions: [{ type: 'Available', status: 'False' }] });
  onSleep = (n) => status(`${FRONT}/greenlight`, n === 1 ? { ...ready, availableReplicas: 0 } : ready);
  waits.length = 0;
  logs.length = 0;
  await k8sApplyHelper({ action: 'update', properties: properties(two), deadline: 3_600_000 }, deps);
  assert.deepEqual(waits, [AVAILABLE_POLL_MS, AVAILABLE_POLL_MS]);
  assert.deepEqual(logs.filter((l) => l.endsWith(': available')), ['k8s-apply: Deployment bbb-frontend/scalelite-poller: available', 'k8s-apply: Deployment bbb-frontend/greenlight: available']);
});

// regression: F2 verifier finding 1. Landing F3: an admission webhook may hold a write for its timeoutSeconds before the
// API server answers. The webhooks of the pinned add-ons, read from their charts (cdk/test/fixtures/addon-webhooks.json):
// the worst wait of one write is the sum of the mutating webhooks that match it (they run one after another) and the
// longest validating one; the applier's limit per request must lie above it with room for the API server's own work.
const ADDON_WEBHOOKS = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'cdk', 'test', 'fixtures', 'addon-webhooks.json'), 'utf8'));
type FixtureWebhook = { name: string; configuration: 'mutating' | 'validating'; resources: string[]; timeoutSeconds: number };
const WEBHOOKS: FixtureWebhook[] = Object.values(ADDON_WEBHOOKS.addons as Record<string, { webhooks: FixtureWebhook[] }>).flatMap((a) => a.webhooks);
const worstWebhookMs = Math.max(0, ...[...new Set(WEBHOOKS.flatMap((w) => w.resources))].map((r) => {
  const matching = WEBHOOKS.filter((w) => w.resources.includes(r));
  const sum = matching.filter((w) => w.configuration === 'mutating').reduce((n, w) => n + w.timeoutSeconds, 0);
  return (sum + Math.max(0, ...matching.filter((w) => w.configuration === 'validating').map((w) => w.timeoutSeconds))) * 1000;
}));
/** The API server's own share of a write that a webhook held, in the measurement below. */
const SERVER_MS = 500;

/** A transport without a socket: GET answers 404 at once, PATCH after holdMs (a webhook's wait), on the test's mocked clock. */
function heldTransport(holdMs: number): { transport: Transport; requests: string[] } {
  const requests: string[] = [];
  const transport: Transport = (url, options, done) => {
    let destroyed = false;
    const answer = (statusCode: number, body: string) => {
      if (destroyed) return;
      const res = Object.assign(new PassThrough(), { statusCode, headers: {} });
      done(res as unknown as http.IncomingMessage);
      res.end(body);
    };
    const req = {
      on: () => req,
      destroy: () => { destroyed = true; },
      end: (body?: string) => {
        requests.push(`${options.method} ${url.pathname}`);
        if (options.method === 'GET') answer(404, JSON.stringify(status(404, 'NotFound', 'not found')));
        else setTimeout(() => answer(201, JSON.stringify({ ...JSON.parse(body!), metadata: { ...JSON.parse(body!).metadata, resourceVersion: '1' } })), holdMs);
      },
    };
    return req as unknown as http.ClientRequest;
  };
  return { transport, requests };
}

/** The mocked clock's time, which the helper's now() reads too. */
const mocked = { ms: 0 };
/** Runs `p` on the mocked clock in steps of 100 ms until it settles; answers its outcome and the mocked time it took. */
async function onMockedClock<T>(t: TestContext, p: Promise<T>): Promise<{ value?: T; error?: Error; ms: number }> {
  let outcome: { value?: T; error?: Error } | undefined;
  p.then((value) => { outcome = { value }; }, (error) => { outcome = { error }; });
  const start = mocked.ms;
  while (outcome === undefined) {
    await new Promise((ok) => setImmediate(ok));
    if (outcome !== undefined) break;
    t.mock.timers.tick(100);
    mocked.ms += 100;
  }
  return { ...outcome, ms: mocked.ms - start };
}

test('F3: the applier waits longer per request than any webhook of the pinned add-ons can hold a write; the client\'s 10 s gave up on it', async (t) => {
  // The pinned add-ons: 20 s for an Instrumentation or AmazonCloudWatchAgent (one mutating, then one validating webhook),
  // 10 s for a pod, a namespace or a workload, the kinds the product writes.
  assert.equal(worstWebhookMs, 20_000);
  assert.ok(REQUEST_MS >= worstWebhookMs + 5_000, `REQUEST_MS ${REQUEST_MS} must lie above the worst webhook wait ${worstWebhookMs} ms`);
  assert.ok(REQUEST_MS > TIMEOUT_MS && REQUEST_MS <= 30_000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hold = worstWebhookMs + SERVER_MS;
  const ns = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'bbb-held' } };
  const properties = { ClusterName: CLUSTER.name, Region: CLUSTER.region, Endpoint: CLUSTER.endpoint, CaData: CLUSTER.caData, Manifests: JSON.stringify([ns]), TargetGroups: '[]', OnDelete: 'keep' };
  const logs: string[] = [];
  const held = heldTransport(hold);
  // The helper's waits and its deadline run on the mocked clock too, so a helper that gives up on the held write ends
  // after its retries (at the deadline of one minute) instead of repeating forever.
  const deps = { credentials: async () => CREDS, transport: held.transport, sleep: async () => {}, now: () => mocked.ms, log: (l: string) => logs.push(l), error: (l: string) => logs.push(l) };
  const applied = await onMockedClock(t, k8sApplyHelper({ action: 'create', properties, deadline: mocked.ms + 60_000 }, deps));
  assert.equal(applied.error, undefined);
  assert.deepEqual(applied.value, { physicalId: 'k8s-apply', data: { Applied: '1' } });
  assert.deepEqual(held.requests, ['GET /api/v1/namespaces/bbb-held', 'PATCH /api/v1/namespaces/bbb-held']);
  assert.deepEqual(logs, ['k8s-apply: Namespace bbb-held: created']);
  assert.ok(applied.ms >= hold && applied.ms < hold + 1_000, `applied after ${applied.ms} ms of the mocked clock`);
  // The same write with the client's default limit (before F3 the applier's too): no answer within 10000 ms.
  const old = heldTransport(hold);
  const refused = await onMockedClock(t, k8sClient({ cluster: CLUSTER, credentials: CREDS, transport: old.transport }).apply({ apiVersion: 'v1', plural: 'namespaces', name: 'bbb-held' }, ns, FM));
  assert.match(String(refused.error?.message), new RegExp(`no complete answer within ${TIMEOUT_MS} ms`));
  assert.ok(refused.ms >= TIMEOUT_MS && refused.ms < hold, `gave up after ${refused.ms} ms`);
});

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig", EKS landing plan)
// regression: PE2b finding F5 (stage pe2, 2026-12-06): an apply that changed the slot list of g1 (bbb.maxHosts 2 -> 1)
// sent slot-g1-1 again with replicas 0 and force, took spec.replicas back from the scaler and ended its meeting.
test('F11: a re-apply leaves spec.replicas of an existing slot Deployment to the scaler; a new slot starts at 0, an idle one stays 0', async () => {
  const deploymentPath = (name: string) => `/apis/apps/v1/namespaces/bbb-media/deployments/${name}`;
  const ref = (name: string) => ({ apiVersion: 'apps/v1', plural: 'deployments', namespace: 'bbb-media', name });
  const slot = (s: string) => ({
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name: `slot-${s}`, namespace: 'bbb-media', labels: { 'app.kubernetes.io/name': 'bbb-slot', 'bbb-slot': s } },
    spec: { replicas: 0, selector: { matchLabels: { 'bbb-slot': s } }, template: mediaTemplate },
  });
  // A Deployment of bbb-media without the slot label: the configuration's replicas win, as for every other object.
  const other = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'other-f11', namespace: 'bbb-media' }, spec: { replicas: 0, template: mediaTemplate } };
  const properties = (list: object[]) => ({ ClusterName: CLUSTER.name, Region: CLUSTER.region, Endpoint: CLUSTER.endpoint, CaData: CLUSTER.caData, Manifests: JSON.stringify(list), TargetGroups: '[]', OnDelete: 'keep' });
  const deps = { credentials: async () => CREDS, transport: fake.transport, sleep: async () => {}, now: () => 0, log: () => {}, error: () => {} };
  const before = properties([slot('g1-1'), slot('g1-2'), slot('g1-3'), other]);
  await k8sApplyHelper({ action: 'create', properties: before, deadline: 3_600_000 }, deps);
  const replicas = (name: string) => fake.object(deploymentPath(name))!.spec.replicas;
  assert.deepEqual(['slot-g1-1', 'slot-g1-2', 'slot-g1-3', 'other-f11'].map(replicas), [0, 0, 0, 0], 'created with the manifest value');

  // The scaler starts g1-1 through the scale subresource (src/kube.ts); someone scales the other one by hand.
  await client().patch(ref('slot-g1-1'), { spec: { replicas: 1 } }, 'scale');
  await client().patch(ref('other-f11'), { spec: { replicas: 1 } }, 'scale');
  // bbb.maxHosts 3 -> 2: g1-3 leaves the list, the rest of the generation's list is applied again (PE2b T-M4).
  fake.requests.length = 0;
  await k8sApplyHelper({ action: 'update', properties: properties([slot('g1-1'), slot('g1-2'), other]), oldProperties: before, deadline: 3_600_000 }, deps);
  const sent = (name: string) => JSON.parse(fake.requests.find((r) => r.method === 'PATCH' && r.path === deploymentPath(name))!.body);
  assert.equal(sent('slot-g1-1').spec.replicas, undefined, 'the running slot is applied without spec.replicas');
  assert.deepEqual(sent('slot-g1-1').spec.template, mediaTemplate, 'the rest of the running slot is applied as before');
  assert.equal(replicas('slot-g1-1'), 1, 'the running slot keeps its host');
  // An idle slot, never scaled, still has the applier's field: left out, the API server would default it to 1.
  assert.equal(sent('slot-g1-2').spec.replicas, 0);
  assert.equal(replicas('slot-g1-2'), 0, 'the idle slot is not started');
  assert.equal(sent('other-f11').spec.replicas, 0);
  assert.equal(replicas('other-f11'), 0, 'outside the slots the manifest value goes back');

  // The scaler stops g1-1 again: its live value is the manifest's, which goes out as before.
  await client().patch(ref('slot-g1-1'), { spec: { replicas: 0 } }, 'scale');
  fake.requests.length = 0;
  await k8sApplyHelper({ action: 'update', properties: properties([slot('g1-1'), slot('g1-2'), other]), oldProperties: before, deadline: 3_600_000 }, deps);
  assert.equal(sent('slot-g1-1').spec.replicas, 0);
  assert.equal(replicas('slot-g1-1'), 0);
});

// F11-verify N2 (mutant V1): only a slot of bbb-media keeps its live replicas. The scaler scales nothing elsewhere, so
// a Deployment with the slot label in another namespace gets the manifest value back, as every other object does.
test('F11: the slot label outside bbb-media does not keep the live replicas', () => {
  const labelled = (namespace: string) => ({
    apiVersion: 'apps/v1', kind: 'Deployment',
    metadata: { name: 'slot-g1-1', namespace, labels: { 'app.kubernetes.io/name': 'bbb-slot', 'bbb-slot': 'g1-1' } },
    spec: { replicas: 0, template: mediaTemplate },
  });
  const live = (namespace: string) => ({ ...labelled(namespace), spec: { ...labelled(namespace).spec, replicas: 1 } });
  assert.equal((applied(labelled('bbb-media'), live('bbb-media')).spec as { replicas?: number }).replicas, undefined, 'in bbb-media the live value stays');
  assert.deepEqual(applied(labelled('bbb-frontend'), live('bbb-frontend')), labelled('bbb-frontend'), 'elsewhere the manifest goes out unchanged');
});
