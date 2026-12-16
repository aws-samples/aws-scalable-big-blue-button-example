import { createHash, createHmac } from 'node:crypto';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { SignatureV4 } from '@smithy/signature-v4';

/**
 * The Kubernetes client of the EKS line (design S2 section 10): REST over node:https against the cluster's API endpoint,
 * shared by the applier (src/k8s-apply.ts), the scaler and the generation guard. No kubectl, no shell, no Kubernetes
 * client library.
 *
 * - Authentication: the EKS token scheme of aws-iam-authenticator and `aws eks get-token`. A GetCallerIdentity request to
 *   the regional STS endpoint, presigned locally with SigV4 (service sts, 60 s) and the header x-k8s-aws-id = cluster
 *   name signed with it; the token is `k8s-aws-v1.` and the base64url of that URL without padding, sent as Bearer. The
 *   API server replays the URL to STS and maps the role to its access entry. A fresh token per request: signing is local.
 * - TLS: the endpoint must be https; the only trusted CA is the cluster's (DescribeCluster
 *   cluster.certificateAuthority.data, CloudFormation Fn::GetAtt CertificateAuthorityData: base64 of the PEM), and
 *   the server certificate is always verified. There is no insecure mode.
 * - Limits: TIMEOUT_MS per request (connection to last byte), MAX_BYTES per answer; a redirect is an error like any 3xx.
 * - Retries: only on 429 and 5xx, with doubling waits from BACKOFF_MS up to BACKOFF_CAP_MS (a Retry-After of the server
 *   counts when longer), ATTEMPTS in all. A DELETE is retried on 429 only, which says the server did not act on it:
 *   after a 5xx it may have, and a second DELETE must not follow (see remove()).
 * - Errors carry the HTTP status, the Status reason and the field paths of its causes. The message has every quoted
 *   string of the server's message replaced, because the API server quotes the values it refuses (spec S1-plan: no
 *   secret value in a log); the token never leaves the request.
 */

export const TOKEN_PREFIX = 'k8s-aws-v1.';
/** aws-iam-authenticator and `aws eks get-token` presign for 60 s; the API server accepts the token for 15 minutes. */
export const TOKEN_EXPIRES_S = 60;
export const TIMEOUT_MS = 10_000;
export const MAX_BYTES = 16 * 1024 * 1024;
export const ATTEMPTS = 5;
export const BACKOFF_MS = 250;
export const BACKOFF_CAP_MS = 8_000;

export interface Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface Cluster {
  /** The EKS cluster name, signed into the token. */
  readonly name: string;
  readonly region: string;
  /** DescribeCluster cluster.endpoint: https://<id>.<suffix>.<region>.eks.amazonaws.com */
  readonly endpoint: string;
  /** DescribeCluster cluster.certificateAuthority.data: base64 of the CA's PEM. */
  readonly caData: string;
}

/** What request() needs of node:https.request (tests pass node:http.request against a server on 127.0.0.1). */
export type Transport = (url: URL, options: { method: string; headers: Record<string, string | number>; ca: string; rejectUnauthorized: true }, done: (res: IncomingMessage) => void) => ClientRequest;

export interface K8sOptions {
  readonly cluster: Cluster;
  /** The function's own role: the SDK's provider chain, or fixed credentials. */
  readonly credentials: Credentials | (() => Promise<Credentials>);
  readonly transport?: Transport;
  readonly sleep?: (ms: number) => Promise<unknown>;
  readonly now?: () => Date;
  /** Per request, connection to last byte; default TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

/** A REST resource: apiVersion as in a manifest (v1, apps/v1), the plural resource name, and for a namespaced one its namespace. */
export interface Ref {
  readonly apiVersion: string;
  readonly plural: string;
  readonly namespace?: string;
  readonly name?: string;
}

export interface K8sObject {
  readonly apiVersion: string;
  readonly kind: string;
  readonly metadata: {
    readonly name: string;
    readonly namespace?: string;
    readonly uid?: string;
    readonly resourceVersion?: string;
    readonly deletionTimestamp?: string;
    readonly labels?: Record<string, string>;
    readonly annotations?: Record<string, string>;
  };
  readonly [field: string]: unknown;
}

export class K8sError extends Error {
  readonly status: number;
  /** The Status reason (NotFound, Conflict, AlreadyExists, Invalid, TooManyRequests, InternalError, ...), or '' without one. */
  readonly reason: string;
  readonly causes: readonly { readonly field: string; readonly reason: string }[];
  constructor(status: number, reason: string, message: string, causes: K8sError['causes']) {
    super(`HTTP ${status}${reason === '' ? '' : ` ${reason}`}${message === '' ? '' : `: ${message}`}`);
    this.name = 'K8sError';
    this.status = status;
    this.reason = reason;
    this.causes = causes;
  }
}

/** The API server quotes names and refused values with Go's %q; every quoted string goes, the structure stays. */
export function redact(message: string): string {
  return message.replace(/"(?:[^"\\]|\\.)*"/g, '"…"');
}

/** A Status answer as K8sError; an answer that is not one (a proxy's page) gives only the status. */
export function toError(status: number, body: string): K8sError {
  let s: { reason?: unknown; message?: unknown; details?: { causes?: { field?: unknown; reason?: unknown }[] } } = {};
  try {
    const parsed = JSON.parse(body);
    if (parsed?.kind === 'Status') s = parsed;
  } catch { /* not JSON */ }
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const causes = (Array.isArray(s.details?.causes) ? s.details.causes : []).map((c) => ({ field: str(c?.field), reason: str(c?.reason) }));
  return new K8sError(status, str(s.reason), redact(str(s.message)), causes);
}

type SourceData = string | ArrayBuffer | ArrayBufferView;
/** A Buffer.from of a typed array copies its view; of an ArrayBuffer, the whole buffer. */
const bytes = (d: SourceData) => (typeof d === 'string' ? d : Buffer.from(d as ArrayBuffer));

/** SigV4's hash: node:crypto SHA-256, as HMAC when given a key. */
class Sha256 {
  private readonly hash;
  constructor(secret?: SourceData) {
    this.hash = secret === undefined ? createHash('sha256') : createHmac('sha256', bytes(secret));
  }
  update(data: SourceData): void {
    this.hash.update(bytes(data));
  }
  async digest(): Promise<Uint8Array> {
    return new Uint8Array(this.hash.digest());
  }
}

/** The bearer token for `cluster`: a GetCallerIdentity URL presigned with the cluster name in x-k8s-aws-id. */
export async function eksToken(cluster: Pick<Cluster, 'name' | 'region'>, credentials: K8sOptions['credentials'], now: Date): Promise<string> {
  const hostname = `sts.${cluster.region}.amazonaws.com`;
  const signer = new SignatureV4({ service: 'sts', region: cluster.region, credentials, sha256: Sha256 });
  const signed = await signer.presign(
    { method: 'GET', protocol: 'https:', hostname, path: '/', query: { Action: 'GetCallerIdentity', Version: '2011-06-15' }, headers: { host: hostname, 'x-k8s-aws-id': cluster.name } },
    { expiresIn: TOKEN_EXPIRES_S, signingDate: now },
  );
  const url = new URL(`https://${hostname}/`);
  for (const [k, v] of Object.entries(signed.query!)) url.searchParams.append(k, String(v));
  return TOKEN_PREFIX + Buffer.from(url.toString()).toString('base64url');
}

const API_VERSION = /^(?:[a-z0-9]([-a-z0-9.]*[a-z0-9])?\/)?v[0-9]+(?:(?:alpha|beta)[0-9]+)?$/;
const PLURAL = /^[a-z][a-z0-9]*$/;
/** DNS-1123 subdomain: every object and namespace name the API accepts, and nothing that could leave the path segment. */
const NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
/** Whether `v` is a DNS-1123 subdomain of at most 253 characters: what resourcePath() accepts as a name or namespace. */
export const isDnsName = (v: string): boolean => v.length <= 253 && NAME.test(v);
const SUBRESOURCE = new Set(['status', 'scale']);

/** The request path of `ref` (and its subresource); refuses anything that is not a plain path segment. */
export function resourcePath(ref: Ref, subresource?: string): string {
  if (!API_VERSION.test(ref.apiVersion)) throw new Error(`apiVersion ${JSON.stringify(ref.apiVersion)} is not a Kubernetes API version`);
  if (!PLURAL.test(ref.plural)) throw new Error(`resource ${JSON.stringify(ref.plural)} is not a plural resource name`);
  for (const [what, v] of [['namespace', ref.namespace], ['name', ref.name]] as const) {
    if (v !== undefined && !isDnsName(v)) throw new Error(`${what} ${JSON.stringify(v)} is not a DNS-1123 name`);
  }
  if (subresource !== undefined && (ref.name === undefined || !SUBRESOURCE.has(subresource))) throw new Error(`subresource ${subresource} needs a name and is status or scale`);
  return [
    ref.apiVersion.includes('/') ? `/apis/${ref.apiVersion}` : `/api/${ref.apiVersion}`,
    ref.namespace === undefined ? '' : `/namespaces/${ref.namespace}`,
    `/${ref.plural}`,
    ref.name === undefined ? '' : `/${ref.name}`,
    subresource === undefined ? '' : `/${subresource}`,
  ].join('');
}

/** The wait before attempt `attempt + 1`: doubling from BACKOFF_MS to BACKOFF_CAP_MS, or the server's Retry-After when longer (capped too). */
export function backoff(attempt: number, retryAfter: string | undefined): number {
  const own = Math.min(BACKOFF_CAP_MS, BACKOFF_MS * 2 ** (attempt - 1));
  const server = Number(retryAfter) * 1000;
  return Number.isFinite(server) && server > own ? Math.min(BACKOFF_CAP_MS, server) : own;
}

interface Answer { readonly status: number; readonly body: string; readonly retryAfter: string | undefined }

export interface ApplyOptions {
  /** metadata.managedFields manager name, at most 128 characters. */
  readonly fieldManager: string;
  /** Take over fields another manager owns (409 Conflict otherwise). */
  readonly force: boolean;
}

export interface K8sClient {
  /** The object, or undefined on 404. */
  get(ref: Ref & { name: string }): Promise<K8sObject | undefined>;
  /** The objects of a collection, filtered by a label selector (`app=x,tier!=y`). */
  list(ref: Omit<Ref, 'name'>, labelSelector?: string): Promise<K8sObject[]>;
  /** Server-side apply of the whole object; `created` when the server answered 201. */
  apply(ref: Ref & { name: string }, object: K8sObject, options: ApplyOptions): Promise<{ created: boolean; object: K8sObject }>;
  /** JSON merge patch (labels, annotations, a status field, the scale subresource's spec.replicas). */
  patch(ref: Ref & { name: string }, patch: object, subresource?: 'status' | 'scale'): Promise<K8sObject>;
  /**
   * Deletes the object ONCE with `gracePeriodSeconds`. An object that already has a deletionTimestamp is left alone:
   * a second DELETE with a shorter grace does not end a pod whose preStop hook is running (spike E00 finding F-3), so
   * the first one must carry the right grace. The DELETE names the uid it read, so it cannot hit a successor of the same name.
   * `propagationPolicy`: what happens to the objects it owns (a Job's pods: the API's default for a Job is Orphan).
   */
  remove(ref: Ref & { name: string }, gracePeriodSeconds: number, propagationPolicy?: 'Background' | 'Foreground'): Promise<'deleted' | 'already-deleting' | 'absent'>;
}

export function k8sClient(options: K8sOptions): K8sClient {
  const { cluster, credentials } = options;
  const base = new URL(cluster.endpoint);
  if (base.protocol !== 'https:' || base.username !== '' || base.password !== '' || base.pathname !== '/' || base.search !== '' || base.hash !== '') {
    throw new Error(`cluster endpoint must be https://host[:port] with nothing else, not ${JSON.stringify(cluster.endpoint)}`);
  }
  const ca = Buffer.from(cluster.caData, 'base64').toString('utf8');
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('cluster caData is not the base64 of a PEM certificate');
  const transport: Transport = options.transport ?? https.request;
  const wait = options.sleep ?? sleep;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  function once(method: string, url: URL, token: string, body: string | undefined, contentType: string | undefined): Promise<Answer> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err: Error | undefined, value?: Answer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          req.destroy();
          reject(err);
        } else resolve(value!);
      };
      const headers: Record<string, string | number> = { accept: 'application/json', authorization: `Bearer ${token}` };
      if (body !== undefined) {
        headers['content-type'] = contentType!;
        headers['content-length'] = Buffer.byteLength(body);
      }
      const req = transport(url, { method, headers, ca, rejectUnauthorized: true }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) finish(new Error(`${method} ${url.pathname}: answer is above ${MAX_BYTES} bytes`));
          else chunks.push(c);
        });
        res.on('end', () => finish(undefined, { status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), retryAfter: res.headers['retry-after'] as string | undefined }));
        res.on('error', (e) => finish(e));
      });
      const timer = setTimeout(() => finish(new Error(`${method} ${url.pathname}: no complete answer within ${timeoutMs} ms`)), timeoutMs);
      req.on('error', (e) => finish(e));
      req.end(body);
    });
  }

  /** One call with the retries of the header comment; answers 2xx, or `allow` statuses, and throws a K8sError otherwise. */
  async function call(method: string, path: string, query: Record<string, string>, body?: { text: string; type: string }, allow: readonly number[] = []): Promise<Answer> {
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    for (let attempt = 1; ; attempt++) {
      const answer = await once(method, url, await eksToken(cluster, credentials, now()), body?.text, body?.type);
      if ((answer.status >= 200 && answer.status < 300) || allow.includes(answer.status)) return answer;
      const retryable = answer.status === 429 || (answer.status >= 500 && method !== 'DELETE');
      if (!retryable || attempt >= ATTEMPTS) throw toError(answer.status, answer.body);
      await wait(backoff(attempt, answer.retryAfter));
    }
  }

  const json = (a: Answer) => JSON.parse(a.body);
  const get: K8sClient['get'] = async (ref) => {
    const a = await call('GET', resourcePath(ref), {}, undefined, [404]);
    return a.status === 404 ? undefined : json(a);
  };

  return {
    get,
    async list(ref, labelSelector) {
      if ((ref as Ref).name !== undefined) throw new Error('list takes a collection, not a name');
      return json(await call('GET', resourcePath(ref), labelSelector === undefined ? {} : { labelSelector })).items;
    },
    async apply(ref, object, { fieldManager, force }) {
      if (fieldManager === '' || fieldManager.length > 128) throw new Error('fieldManager must have 1 to 128 characters');
      const a = await call('PATCH', resourcePath(ref), { fieldManager, force: String(force) }, { text: JSON.stringify(object), type: 'application/apply-patch+yaml' });
      return { created: a.status === 201, object: json(a) };
    },
    async patch(ref, patch, subresource) {
      return json(await call('PATCH', resourcePath(ref, subresource), {}, { text: JSON.stringify(patch), type: 'application/merge-patch+json' }));
    },
    async remove(ref, gracePeriodSeconds, propagationPolicy) {
      if (!Number.isInteger(gracePeriodSeconds) || gracePeriodSeconds < 0) throw new Error('gracePeriodSeconds must be a whole number of seconds, 0 or more');
      const current = await get(ref);
      if (current === undefined) return 'absent';
      if (current.metadata.deletionTimestamp !== undefined) return 'already-deleting';
      const options = { kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds, preconditions: { uid: current.metadata.uid }, ...(propagationPolicy ? { propagationPolicy } : {}) };
      const a = await call('DELETE', resourcePath(ref), {}, { text: JSON.stringify(options), type: 'application/json' }, [404]);
      return a.status === 404 ? 'absent' : 'deleted';
    },
  };
}
