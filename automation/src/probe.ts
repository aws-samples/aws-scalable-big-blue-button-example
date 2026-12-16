import type { ClientRequest, IncomingMessage } from 'node:http';
import { RECORD_ID } from './retention.ts';
import { RECORD_ID_PREFIX_MAX, RECORDING_STATE_DELETED, RECORDING_STATES_DELETABLE } from './scalelite.ts';

/**
 * The probe: a small HTTPS fetcher inside the VPC, invoked only by the scaler.
 * It holds no secret and may call no AWS API (isolated subnets, no NAT, no interface endpoint); the scaler signs every
 * URL it asks for. It fetches only what is on its allowlist:
 *
 * - https://scalelite.<domain>/scalelite/api/{getServers,getServerInfo} (GET) and {addServer,updateServer} (POST), and
 * - https://gN-k.bbb.<domain>/bigbluebutton/api/{getMeetings,getRecordings} (GET),
 *   both names resolved by the private zones to the internal ALB, certificate checked;
 * - the one write to a host: https://gN-k.bbb.<domain>/bigbluebutton/api/sendChatMessage (GET), only when the probe has
 *   a chat message (PROBE_CHAT_MESSAGE, from maintenance.chatMessage of the configuration), with exactly meetingID,
 *   message and checksum, and the message equal to that text: whoever calls the probe can post the configured
 *   maintenance notice into a meeting's public chat and nothing else (landing M02);
 * - the one exception: https://<private IPv4 inside the VPC>:8443/bigbluebutton/api/{getMeetings,getRecordings} (GET),
 *   for a host in Terminating:Wait, which Auto Scaling has already taken out of its target groups. Caddy on the host
 *   serves `tls internal`, a certificate no public CA signed and that names no host, so for this case only the
 *   certificate is not checked. Acceptable because the path is fixed to two read-only calls, the address is
 *   VPC-private and reached only through the probe's security group, and the query is signed with the shared secret:
 *   whoever answered in the host's place could only make the scaler wait longer (an unknown or busy host is never
 *   released), not release a host with people on it, and the request carries no secret.
 *
 * Every request needs a checksum parameter, follows no redirect, and stops at MAX_BYTES or TIMEOUT_MS.
 *
 * A second probe function runs the same code with PROBE_CALLS=retention for the retention run. It
 * allows the two recording calls and nothing else, and the scaler's probe (PROBE_CALLS=scaler) never allows them:
 *
 * - https://scalelite.<domain>/bigbluebutton/api/getRecordings?recordID=<1 to 40 hex digits>&state=published,unpublished
 *   (a slice too large for MAX_BYTES or too slow for TIMEOUT_MS is listed by longer prefixes)
 * - https://scalelite.<domain>/bigbluebutton/api/deleteRecordings?recordID=<one recording ID>
 * - https://scalelite.<domain>/bigbluebutton/api/getRecordings?recordID=<one recording ID>&state=deleted
 *
 * both GET without a body, with exactly these parameters (each once) and a SHA-256 checksum. The probe cannot verify
 * the checksum (it holds no secret); Scalelite does. It checks the form, so that the retention probe can delete one
 * recording per call and do nothing else, whatever its caller sends.
 */

export interface ProbeRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  /** JSON body of a POST. */
  readonly body?: string;
}
export interface ProbeResponse {
  readonly status: number;
  readonly body: string;
}
export interface ProbeConfig {
  /** The deployment's domain (config `domain`): scalelite.<domain> and gN-k.bbb.<domain>. */
  readonly domain: string;
  /** The VPC's IPv4 range: the only addresses of the exception. */
  readonly vpcCidr: string;
  /** Which allowlist: the scaler's calls, or the retention run's two recording calls. */
  readonly calls: ProbeCalls;
  /** The only text sendChatMessage may carry (scaler calls only); absent: sendChatMessage is refused. */
  readonly chatMessage?: string;
}

export const PROBE_CALLS = ['scaler', 'retention'] as const;
export type ProbeCalls = (typeof PROBE_CALLS)[number];

export const MAX_BYTES = 1024 * 1024;
export const MAX_BODY_BYTES = 16 * 1024;
export const TIMEOUT_MS = 8_000;
/**
 * A host's own getMeetings and getRecordings: a host answers them from memory in well under a second, and the
 * scaler asks up to 9 hosts in one run of 50 s; one that takes longer counts as unknown for that run (held, never
 * released). Scalelite's calls and the retention run's keep TIMEOUT_MS.
 */
export const HOST_TIMEOUT_MS = 4_000;
export const HOST_PORT = '8443';

const SCALELITE_CALLS: Record<string, 'GET' | 'POST'> = { getServers: 'GET', getServerInfo: 'GET', addServer: 'POST', updateServer: 'POST' };
const BBB_CALLS = ['getMeetings', 'getRecordings'];
/** sendChatMessage's limits (BigBlueButton API): meetingID 2 to 256 characters without a comma, message 1 to 500. */
const CHAT_MEETING_ID = /^[^,]{2,256}$/;
export const CHAT_MESSAGE_MAX = 500;

export interface Target {
  readonly url: URL;
  readonly method: 'GET' | 'POST';
  readonly body?: string;
  /** True only for the private-address exception. */
  readonly insecure: boolean;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const toNumber = (ip: string) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
export function inCidr(ip: string, cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  if (!IPV4.test(ip) || !IPV4.test(base) || !/^\d+$/.test(bits) || Number(bits) > 32) return false;
  const size = 2 ** (32 - Number(bits));
  const first = toNumber(base) - (toNumber(base) % size);
  const n = toNumber(ip);
  return n >= first && n < first + size;
}

export class Refused extends Error {}

/** The retention probe's two calls: per call the forms it takes, each a state and the recordID that goes with it
 *  (getRecordings of one full record ID with state=deleted is the check before recording files are removed). */
const RETENTION_CALLS: Record<string, readonly { readonly recordID: RegExp; readonly what: string; readonly state?: string }[]> = {
  getRecordings: [
    { recordID: new RegExp(`^[0-9a-f]{1,${RECORD_ID_PREFIX_MAX}}$`), what: `1 to ${RECORD_ID_PREFIX_MAX} hex digits`, state: RECORDING_STATES_DELETABLE },
    { recordID: RECORD_ID, what: 'one recording ID', state: RECORDING_STATE_DELETED },
  ],
  deleteRecordings: [{ recordID: RECORD_ID, what: 'one recording ID' }],
};

function retentionTarget(url: URL, r: Partial<ProbeRequest>, domain: string): Target {
  if (url.hostname !== `scalelite.${domain}`) throw new Refused(`host ${url.hostname} is not allowed`);
  if (url.port !== '') throw new Refused('port 443 only');
  if (r.method !== 'GET' || r.body !== undefined) throw new Refused('recording calls are GET without a body');
  const c = url.pathname.startsWith('/bigbluebutton/api/') ? url.pathname.slice('/bigbluebutton/api/'.length) : undefined;
  if (c === undefined || !Object.hasOwn(RETENTION_CALLS, c)) throw new Refused(`path ${url.pathname} is not getRecordings or deleteRecordings`);
  const forms = RETENTION_CALLS[c];
  const keys = [...url.searchParams.keys()];
  const wanted = forms[0].state === undefined ? ['recordID', 'checksum'] : ['recordID', 'state', 'checksum'];
  if (keys.length !== wanted.length || wanted.some((k) => !keys.includes(k))) throw new Refused(`${c} takes exactly ${wanted.join(', ')}, each once`);
  const rule = forms.find((f) => f.state === (url.searchParams.get('state') ?? undefined));
  if (rule === undefined) throw new Refused(`${c}: state must be ${forms.map((f) => f.state).join(' or ')}`);
  if (!rule.recordID.test(url.searchParams.get('recordID')!)) throw new Refused(`${c}: recordID must be ${rule.what}${forms.length > 1 ? ` with state ${rule.state}` : ''}`);
  if (!/^[0-9a-f]{64}$/.test(url.searchParams.get('checksum')!)) throw new Refused(`${c}: the checksum must be SHA-256 in hex`);
  return { url, method: 'GET', insecure: false };
}

/** The request as a fetch target, or Refused with the reason. */
export function allow(input: unknown, config: ProbeConfig): Target {
  const r = input as Partial<ProbeRequest> | null;
  if (r === null || typeof r !== 'object' || typeof r.url !== 'string') throw new Refused('no url');
  if (r.method !== 'GET' && r.method !== 'POST') throw new Refused('method must be GET or POST');
  if (r.body !== undefined && (typeof r.body !== 'string' || r.method !== 'POST')) throw new Refused('a body only with POST, as a string');
  if (r.body !== undefined && Buffer.byteLength(r.body) > MAX_BODY_BYTES) throw new Refused('body too large');
  let url: URL;
  try {
    url = new URL(r.url);
  } catch {
    throw new Refused('not a URL');
  }
  if (url.protocol !== 'https:') throw new Refused('https only');
  if (url.username !== '' || url.password !== '' || url.hash !== '') throw new Refused('no user info and no fragment');
  if (!url.searchParams.has('checksum')) throw new Refused('unsigned request');
  const domain = config.domain.toLowerCase();
  const host = url.hostname;
  if (config.calls === 'retention') return retentionTarget(url, r, domain);
  if (config.calls !== 'scaler') throw new Refused('no allowlist configured');
  const call = (prefix: string) => (url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : undefined);
  const bbbCall = () => {
    const c = call('/bigbluebutton/api/');
    if (c === undefined || !BBB_CALLS.includes(c)) throw new Refused(`path ${url.pathname} is not getMeetings or getRecordings`);
    if (r.method !== 'GET' || r.body !== undefined) throw new Refused('BigBlueButton calls are GET without a body');
  };
  if (host === `scalelite.${domain}`) {
    if (url.port !== '') throw new Refused('port 443 only');
    const c = call('/scalelite/api/');
    if (c === undefined || !Object.hasOwn(SCALELITE_CALLS, c)) throw new Refused(`path ${url.pathname} is not an allowed Scalelite call`);
    if (SCALELITE_CALLS[c] !== r.method) throw new Refused(`${c} takes ${SCALELITE_CALLS[c]}`);
    return { url, method: r.method, body: r.body, insecure: false };
  }
  if (host.endsWith(`.bbb.${domain}`) && /^g[1-9][0-9]*-[1-9][0-9]*$/.test(host.slice(0, -`.bbb.${domain}`.length))) {
    if (url.port !== '') throw new Refused('port 443 only');
    if (call('/bigbluebutton/api/') === 'sendChatMessage') {
      if (config.chatMessage === undefined) throw new Refused('sendChatMessage: no chat message configured');
      if (r.method !== 'GET' || r.body !== undefined) throw new Refused('sendChatMessage is GET without a body');
      const keys = [...url.searchParams.keys()];
      if (keys.length !== 3 || !['meetingID', 'message', 'checksum'].every((k) => keys.includes(k))) throw new Refused('sendChatMessage takes exactly meetingID, message, checksum, each once');
      if (url.searchParams.get('message') !== config.chatMessage) throw new Refused('sendChatMessage: only the configured message');
      if (!CHAT_MEETING_ID.test(url.searchParams.get('meetingID')!)) throw new Refused('sendChatMessage: meetingID must be 2 to 256 characters without a comma');
      if (!/^[0-9a-f]{64}$/.test(url.searchParams.get('checksum')!)) throw new Refused('sendChatMessage: the checksum must be SHA-256 in hex');
      return { url, method: 'GET', insecure: false };
    }
    bbbCall();
    return { url, method: r.method, insecure: false };
  }
  if (IPV4.test(host)) {
    if (!inCidr(host, config.vpcCidr)) throw new Refused(`address ${host} is outside the VPC`);
    if (url.port !== HOST_PORT) throw new Refused(`a host address only on port ${HOST_PORT}`);
    bbbCall();
    return { url, method: r.method, insecure: true };
  }
  throw new Refused(`host ${host} is not allowed`);
}

/** What fetch() needs of node:https.request (tests pass node:http.request against a local server). */
export type Transport = (url: URL, options: { method: string; headers: Record<string, string | number>; rejectUnauthorized: boolean; timeout: number }, done: (res: IncomingMessage) => void) => ClientRequest;

/** Fetches the target once: no redirect, at most MAX_BYTES, at most TIMEOUT_MS in all. */
export function fetchTarget(target: Target, transport: Transport, limits = { maxBytes: MAX_BYTES, timeoutMs: TIMEOUT_MS }): Promise<ProbeResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | undefined, value?: ProbeResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        req.destroy();
        reject(err);
      } else resolve(value!);
    };
    const headers: Record<string, string | number> = { accept: 'application/json, application/xml' };
    if (target.body !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(target.body);
    }
    const req = transport(target.url, { method: target.method, headers, rejectUnauthorized: !target.insecure, timeout: limits.timeoutMs }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        finish(new Error(`HTTP ${status}: redirect refused`));
        return;
      }
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > limits.maxBytes) {
        finish(new Error(`answer of ${declared} bytes is above ${limits.maxBytes}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > limits.maxBytes) finish(new Error(`answer is above ${limits.maxBytes} bytes`));
        else chunks.push(c);
      });
      res.on('end', () => finish(undefined, { status, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => finish(e));
    });
    const timer = setTimeout(() => finish(new Error(`no answer within ${limits.timeoutMs} ms`)), limits.timeoutMs);
    req.on('timeout', () => finish(new Error(`no answer within ${limits.timeoutMs} ms`)));
    req.on('error', (e) => finish(e));
    req.end(target.body);
  });
}

/**
 * The two errors of fetchTarget a smaller request can avoid, an answer above maxBytes or none
 * within timeoutMs, as the caller sees them (probeInvoker puts "probe: " before the probe's message). Any other error,
 * an HTTP status, a refusal or a Lambda timeout, is not one of them.
 */
export function tooLargeOrSlow(message: string): boolean {
  return /^probe: (answer of \d+ bytes is above \d+|answer is above \d+ bytes|no answer within \d+ ms)$/.test(message);
}

/**
 * Scalelite's management calls (getServers, getServerInfo, addServer, updateServer) answer with each
 * server's shared `secret` in the clear (servers_controller.rb server_to_json, v1.8.7; seen in a proof run). The scaler
 * needs none of it, so the probe passes such an answer on only as JSON without any key `secret`, at any depth. A body
 * that is not JSON (Scalelite's XML checksum error, a load balancer page) is withheld; only whether it looked like XML
 * is kept, so that the scaler can still tell a checksum error from a broken answer. Other calls pass unchanged: the
 * hosts' getMeetings and getRecordings carry no server secret (getMeetings lists the meetings' attendeePW and
 * moderatorPW, which join nobody without a checksum of the shared secret).
 */
export const WITHHELD = 'withheld by the probe: not JSON';
const strip = (v: unknown): unknown => (Array.isArray(v) ? v.map(strip)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'secret').map(([k, x]) => [k, strip(x)])) : v);
export function withoutSecrets(target: Pick<Target, 'url'>, answer: ProbeResponse): ProbeResponse {
  if (!target.url.pathname.startsWith('/scalelite/api/')) return answer;
  let value: unknown;
  try {
    value = JSON.parse(answer.body);
  } catch {
    return { status: answer.status, body: answer.body.trimStart().startsWith('<') ? `<!-- ${WITHHELD} -->` : WITHHELD };
  }
  return { status: answer.status, body: JSON.stringify(strip(value)) };
}

/** The probe's whole work: refuse what is not allowed, else fetch it. Logs the host and path, never the query or the body. */
export async function probe(input: unknown, config: ProbeConfig, transport: Transport, log: (line: string) => void): Promise<ProbeResponse> {
  let target: Target;
  try {
    target = allow(input, config);
  } catch (e) {
    log(`refused: ${(e as Error).message}`);
    throw e;
  }
  const where = `${target.method} ${target.url.host}${target.url.pathname}`;
  const host = target.url.pathname.startsWith('/bigbluebutton/api/') && target.url.hostname !== `scalelite.${config.domain.toLowerCase()}`;
  try {
    const answer = withoutSecrets(target, await fetchTarget(target, transport, { maxBytes: MAX_BYTES, timeoutMs: host ? HOST_TIMEOUT_MS : TIMEOUT_MS }));
    log(`${where}: HTTP ${answer.status}, ${Buffer.byteLength(answer.body)} bytes`);
    return answer;
  } catch (e) {
    log(`${where}: ${(e as Error).message}`);
    throw e;
  }
}
