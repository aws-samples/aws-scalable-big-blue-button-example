// Landing F7 (stage pe1, PE1e): the kube function of automation src/kube.ts against a Kubernetes API that holds the
// objects the product applies, run by Node 24 on the TypeScript sources. cdk/test/eks-kube-selectors.test.ts gives it,
// on stdin, every manifest of every Custom::K8sApply of one eks variant; it answers on stdout with what the real code
// saw: each list request with the objects the selector selected, the world of `read` for the scaler and the guard,
// and the result of scale, annotate and release of every slot it read.
//
// The cluster around the manifests, as its controllers make it: each Deployment (and Job) has one pod with the labels
// of its pod template (the ReplicaSet controller copies them) on the node of the NodePool its nodeSelector names (the
// frontend's NodePool when none), named <deployment>-<hash>-<suffix>; each NodePool has one node with the labels
// Karpenter sets (karpenter.sh/nodepool, the zone) and an instance id. Label selectors are evaluated as the API server
// does (equality, inequality, existence, in and notin); any other form answers 400.
import http from 'node:http';
import { registerHooks } from 'node:module';

// The CI job cdk has no automation/node_modules: the packages the sources import resolve to stubs, only for an import
// from automation/src (as cdk/test/k8s-slots.test.ts does). The token is not checked by this server.
const STUBS = {
  '@smithy/signature-v4': 'export class SignatureV4 { async presign() { return { query: { "X-Amz-Signature": "0" } }; } }',
  '@aws-sdk/client-ecs': 'export class DescribeTasksCommand {} export class RunTaskCommand {} export class StopTaskCommand {}',
};
registerHooks({ resolve: (spec, ctx, next) => (Object.hasOwn(STUBS, spec) && ctx.parentURL?.includes('/automation/src/') ? { url: `data:text/javascript,${encodeURIComponent(STUBS[spec])}`, shortCircuit: true } : next(spec, ctx)) });
const src = (file) => new URL(`../../../automation/src/${file}`, import.meta.url).href;
const { runKube, MEDIA_NAMESPACE } = await import(src('kube.ts'));
const { KINDS } = await import(src('k8s-apply.ts'));
const { TURN_ROLE } = await import(src('prefix-list.ts'));

const RESOURCES = { ...KINDS, Pod: { apiVersion: 'v1', plural: 'pods', namespaced: true }, Node: { apiVersion: 'v1', plural: 'nodes', namespaced: false } };
const collection = (kind, namespace) => {
  const r = RESOURCES[kind];
  if (!r) throw new Error(`no resource for kind ${kind}`);
  const base = r.apiVersion.includes('/') ? `/apis/${r.apiVersion}` : `/api/${r.apiVersion}`;
  return r.namespaced ? `${base}/namespaces/${namespace}/${r.plural}` : `${base}/${r.plural}`;
};

/** Requirements of a label selector, split at the commas outside parentheses. */
function requirements(selector) {
  const out = [];
  let depth = 0, start = 0;
  for (let i = 0; i <= selector.length; i++) {
    const c = selector[i];
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (i === selector.length || (c === ',' && depth === 0)) { out.push(selector.slice(start, i).trim()); start = i + 1; }
  }
  return out;
}
const KEY = '(?:[a-z0-9A-Z.-]+/)?[a-zA-Z0-9](?:[-a-zA-Z0-9_.]*[a-zA-Z0-9])?';
const VALUE = '(?:[a-zA-Z0-9](?:[-a-zA-Z0-9_.]*[a-zA-Z0-9])?)?';
/** A predicate on a labels map for `selector`; throws on a form the API server would refuse. */
function selects(selector) {
  if (selector.trim() === '') return () => true;
  const tests = requirements(selector).map((r) => {
    let m;
    if ((m = new RegExp(`^(${KEY})\\s*(==|!=|=)\\s*(${VALUE})$`).exec(r))) {
      const [, k, op, value] = m;
      return op === '!=' ? (l) => l[k] !== value : (l) => l[k] === value;
    }
    if ((m = new RegExp(`^(${KEY})\\s+(in|notin)\\s*\\(([^()]*)\\)$`).exec(r))) {
      const [, k, op, list] = m;
      const set = list.split(',').map((s) => s.trim());
      return op === 'in' ? (l) => Object.hasOwn(l, k) && set.includes(l[k]) : (l) => !Object.hasOwn(l, k) || !set.includes(l[k]);
    }
    if ((m = new RegExp(`^!(${KEY})$`).exec(r))) { const k = m[1]; return (l) => !Object.hasOwn(l, k); }
    if ((m = new RegExp(`^(${KEY})$`).exec(r))) { const k = m[1]; return (l) => Object.hasOwn(l, k); }
    throw new Error(`unable to parse requirement: ${JSON.stringify(r)}`);
  });
  return (labels) => tests.every((t) => t(labels ?? {}));
}

/** The objects of the cluster by path: the manifests, their pods and the nodes of their NodePools. */
function cluster(manifests) {
  const objects = new Map();
  const put = (o) => objects.set(`${collection(o.kind, o.metadata.namespace)}/${o.metadata.name}`, o);
  let uid = 1;
  const nextUid = () => `00000000-0000-4000-8000-${String(uid++).padStart(12, '0')}`;
  for (const m of manifests) put({ ...m, metadata: { ...m.metadata, uid: nextUid() } });
  const pools = manifests.filter((m) => m.kind === 'NodePool').map((m) => m.metadata.name);
  let n = 1;
  const nodeOf = new Map(pools.map((pool) => {
    const id = `i-0${String(n).padStart(16, '0')}`;
    const node = { apiVersion: 'v1', kind: 'Node', metadata: { name: `ip-10-0-0-${n}.eu-central-1.compute.internal`, uid: nextUid(), creationTimestamp: '2026-12-05T10:00:00Z', labels: { 'karpenter.sh/nodepool': pool, 'topology.kubernetes.io/zone': 'eu-central-1a', 'kubernetes.io/hostname': `ip-10-0-0-${n}` } },
      spec: { providerID: `aws:///eu-central-1a/${id}` }, status: { addresses: [{ type: 'InternalIP', address: `10.0.0.${n}` }, { type: 'ExternalIP', address: `198.51.100.${n}` }] } };
    n++;
    put(node);
    return [pool, node];
  }));
  for (const w of manifests.filter((m) => m.kind === 'Deployment' || m.kind === 'Job')) {
    const t = w.spec.template;
    const node = nodeOf.get(t.spec.nodeSelector?.['karpenter.sh/nodepool'] ?? 'frontend');
    put({
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: w.kind === 'Job' ? `${w.metadata.name}-x7k2p` : `${w.metadata.name}-7d4b9c8f6d-q2x7z`, namespace: w.metadata.namespace, uid: nextUid(), labels: { ...(t.metadata?.labels ?? {}), 'pod-template-hash': '7d4b9c8f6d' } },
      spec: { ...(node ? { nodeName: node.metadata.name } : {}) },
      status: { phase: 'Running', podIP: node ? node.status.addresses[0].address : '10.1.0.1', conditions: [{ type: 'Ready', status: 'True' }] },
    });
  }
  return objects;
}

let input = '';
process.stdin.on('data', (d) => { input += d; }).on('end', async () => {
  const manifests = JSON.parse(input);
  const objects = cluster(manifests);
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; }).on('end', () => {
      const url = new URL(req.url, 'http://fake');
      const send = (code, payload) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
      const path = url.pathname.replace(/\/scale$/, '');
      const record = { method: req.method, path: url.pathname, ...(url.searchParams.has('labelSelector') ? { selector: url.searchParams.get('labelSelector') } : {}) };
      requests.push(record);
      const notFound = () => send(404, { kind: 'Status', apiVersion: 'v1', status: 'Failure', code: 404, reason: 'NotFound', message: 'not found' });
      if (req.method === 'GET' && !objects.has(path)) {
        let pick;
        try {
          pick = url.searchParams.has('labelSelector') ? selects(url.searchParams.get('labelSelector')) : () => true;
        } catch (e) {
          record.items = [];
          return send(400, { kind: 'Status', apiVersion: 'v1', status: 'Failure', code: 400, reason: 'BadRequest', message: e.message });
        }
        const items = [...objects.entries()].filter(([p]) => p.startsWith(`${url.pathname}/`) && !p.slice(url.pathname.length + 1).includes('/')).map(([, o]) => o).filter((o) => pick(o.metadata.labels));
        record.items = items.map((o) => `${o.kind} ${o.metadata.namespace ?? ''}/${o.metadata.name}`);
        return send(200, { kind: 'List', items });
      }
      const found = objects.get(path);
      if (!found) return notFound();
      if (req.method === 'GET') return send(200, found);
      if (req.method === 'PATCH') return send(200, found);
      if (req.method === 'DELETE') { objects.set(path, { ...found, metadata: { ...found.metadata, deletionTimestamp: '2026-12-05T11:00:00Z' } }); return send(200, found); }
      return send(405, {});
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  const transport = (url, options, done) => http.request({ host: '127.0.0.1', port, path: url.pathname + url.search, method: options.method, headers: options.headers }, done);
  const PEM = Buffer.from('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n').toString('base64');
  const env = (calls) => ({ CLUSTER_NAME: 'bbb-test', CLUSTER_ENDPOINT: 'https://abc.gr7.eu-central-1.eks.amazonaws.com', CLUSTER_CA: PEM, KUBE_CALLS: calls });
  const deps = { credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'fake' }, region: 'eu-central-1', transport, sleep: async () => {}, log: () => {} };
  const out = { namespace: MEDIA_NAMESPACE, turnRole: TURN_ROLE, calls: {} };
  try {
    for (const calls of ['scaler', 'guard']) {
      const from = requests.length;
      const world = await runKube({ op: 'read' }, env(calls), deps);
      out.calls[calls] = { requests: requests.slice(from), world };
    }
    const writes = [];
    const world = out.calls.scaler.world;
    for (const d of world.deployments) {
      const pod = world.pods.find((p) => p.slot === d.slot);
      for (const request of [{ op: 'scale', slot: d.slot, replicas: 1 }, { op: 'annotate', slot: d.slot, annotations: { 'bbb-scaler/startedAt': '1' } }, ...(pod ? [{ op: 'release', slot: d.slot, pod: pod.name, uid: pod.uid }] : [])]) {
        const from = requests.length;
        try {
          writes.push({ request, result: await runKube(request, env('scaler'), deps), requests: requests.slice(from) });
        } catch (e) {
          writes.push({ request, error: e.message, requests: requests.slice(from) });
        }
      }
    }
    out.writes = writes;
  } catch (e) {
    out.error = e.message;
  }
  server.close();
  process.stdout.write(JSON.stringify(out));
});
