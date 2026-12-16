// A fake Kubernetes API server on 127.0.0.1 (random port) for src/k8s.ts and src/k8s-apply.ts: objects in memory,
// GET of an object or a collection (label selector with = only), server-side apply (201 on create, the
// resourceVersion unchanged when the applied object is the same), JSON merge patch, DELETE that only marks the object
// (like a pod in its preStop hook), every request recorded, and canned answers queued per "METHOD path".
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Transport } from '../src/k8s.ts';

export interface Recorded { readonly method: string; readonly path: string; readonly query: URLSearchParams; readonly headers: http.IncomingHttpHeaders; readonly body: string }
export interface Canned { readonly status: number; readonly body: unknown; readonly headers?: Record<string, string> }
type Obj = { metadata: Record<string, any>; [k: string]: any };

export const status = (code: number, reason: string, message: string, causes: { field: string; reason: string; message: string }[] = []) =>
  ({ kind: 'Status', apiVersion: 'v1', status: 'Failure', code, reason, message, details: { causes } });

function mergePatch(target: any, patch: any): any {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = target !== null && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** The paths of the leaves of a JSON value (an array or a scalar is a leaf). */
const leaves = (v: unknown, at: string[] = []): string[][] => (isMap(v) && Object.keys(v).length > 0 ? Object.entries(v).flatMap(([k, x]) => leaves(x, [...at, k])) : [at]);
const valueAt = (v: any, path: readonly string[]): any => path.reduce((x, k) => (isMap(x) ? x[k] : undefined), v);
function setAt(v: any, path: readonly string[], value: unknown): void {
  let x = v;
  for (const k of path.slice(0, -1)) x = isMap(x[k]) ? x[k] : (x[k] = {});
  x[path[path.length - 1]] = value;
}

/** /api/v1/<plural> or /apis/<group>/<version>/<plural>, with namespaces/<ns>/ before the plural or not. */
function isCollection(path: string): boolean {
  const rest = path.split('/').slice(path.startsWith('/apis/') ? 4 : 3);
  return (rest[0] === 'namespaces' && rest.length >= 3 ? rest.slice(2) : rest).length === 1;
}

export class FakeK8s {
  readonly requests: Recorded[] = [];
  readonly canned = new Map<string, Canned[]>();
  /** `updated`: the leaf fields a merge patch wrote since the last apply that set them (landing F11, see handle()). */
  private readonly objects = new Map<string, { applied: string; object: Obj; updated?: Set<string> }>();
  private version = 100;
  private server = http.createServer((req, res) => this.handle(req, res));
  port = 0;

  async start(): Promise<this> {
    await new Promise<void>((ok) => this.server.listen(0, '127.0.0.1', ok));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }
  stop(): Promise<void> {
    return new Promise((ok) => this.server.close(() => ok()));
  }
  /** The client's https URL goes to this server over plain http; the TLS case has its own test. */
  readonly transport: Transport = (url, options, done) =>
    http.request({ host: '127.0.0.1', port: this.port, path: url.pathname + url.search, method: options.method, headers: options.headers }, done);

  queue(key: string, ...answers: Canned[]): void {
    this.canned.set(key, [...(this.canned.get(key) ?? []), ...answers]);
  }
  /** Puts an object in place as if another client had created it. */
  seed(path: string, object: Obj): void {
    this.objects.set(path, { applied: '', object: { ...object, metadata: { uid: `uid-${this.version}`, resourceVersion: String(this.version++), ...object.metadata } } });
  }
  /** Removes an object, as its controller does when it is gone (a pod after its grace, a node after its instance). */
  drop(path: string): void {
    this.objects.delete(path);
  }
  object(path: string): Obj | undefined {
    return this.objects.get(path)?.object;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://fake');
      const body = Buffer.concat(chunks).toString('utf8');
      this.requests.push({ method: req.method!, path: url.pathname, query: url.searchParams, headers: req.headers, body });
      const send = (code: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(code, { 'content-type': 'application/json', ...headers });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      };
      const next = this.canned.get(`${req.method} ${url.pathname}`)?.shift();
      if (next) return send(next.status, next.body, next.headers);
      const path = url.pathname.replace(/\/(status|scale)$/, '');
      const found = this.objects.get(path);
      if (req.method === 'GET') {
        if (found) return send(200, found.object);
        const items = [...this.objects.entries()].filter(([p]) => p.startsWith(`${url.pathname}/`) && !p.slice(url.pathname.length + 1).includes('/')).map(([, o]) => o.object);
        const selector = url.searchParams.get('labelSelector');
        const want = selector === null ? [] : selector.split(',').map((t) => t.split('='));
        const matching = items.filter((o) => want.every(([k, v]) => o.metadata.labels?.[k] === v));
        if (isCollection(url.pathname)) return send(200, { kind: 'List', items: matching });
        return send(404, status(404, 'NotFound', `"${path.split('/').pop()}" not found`));
      }
      // Landing F11: field ownership as server-side apply keeps it, for the one case the applier meets. A field a merge
      // patch wrote (the scaler's scale and annotations: an update, its manager owns the field) stays when the next
      // apply leaves it out; an apply that sends it takes it back (force). Every other field is the applier's: an
      // apply without it removes it. A Deployment without spec.replicas gets the API server's default, 1.
      if (req.method === 'PATCH' && req.headers['content-type'] === 'application/apply-patch+yaml') {
        const applied = JSON.parse(body);
        if (found && found.applied === body && ![...(found.updated ?? [])].some((p) => valueAt(applied, JSON.parse(p)) !== undefined)) return send(200, found.object);
        const updated = new Set([...(found?.updated ?? [])].filter((p) => valueAt(applied, JSON.parse(p)) === undefined));
        for (const p of updated) setAt(applied, JSON.parse(p), valueAt(found!.object, JSON.parse(p)));
        if (applied.kind === 'Deployment' && applied.spec?.replicas === undefined) applied.spec = { ...applied.spec, replicas: 1 };
        const metadata = { ...applied.metadata, uid: found?.object.metadata.uid ?? `uid-${this.version}`, resourceVersion: String(this.version++) };
        this.objects.set(path, { applied: body, object: { ...applied, metadata }, updated });
        return send(found ? 200 : 201, this.objects.get(path)!.object);
      }
      if (!found) return send(404, status(404, 'NotFound', `"${path.split('/').pop()}" not found`));
      if (req.method === 'PATCH') {
        const patch = JSON.parse(body);
        const merged = mergePatch(found.object, patch);
        found.object = { ...merged, metadata: { ...merged.metadata, resourceVersion: String(this.version++) } };
        found.updated = new Set([...(found.updated ?? []), ...leaves(patch).filter((p) => valueAt(patch, p) !== null).map((p) => JSON.stringify(p))]);
        return send(200, found.object);
      }
      // DELETE: the object stays, marked, as a pod does while its preStop hook runs.
      const options = JSON.parse(body);
      if (options.preconditions?.uid !== undefined && options.preconditions.uid !== found.object.metadata.uid) return send(409, status(409, 'Conflict', 'Precondition failed: UID in precondition'));
      found.object = { ...found.object, metadata: { ...found.object.metadata, deletionTimestamp: '2026-12-02T20:00:00Z', deletionGracePeriodSeconds: options.gracePeriodSeconds } };
      return send(200, found.object);
    });
  }
}
