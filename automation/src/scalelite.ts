import { apiChecksum, bbbUrl } from './bbb.ts';
import type { ServerObservation } from './scaler-types.ts';

/**
 * The Scalelite management API calls of the scaler (Scalelite v1.8.7 docs/api-README.md):
 * getServers, addServer and updateServer. Our own code after the documentation and the controller it names
 * (app/controllers/api/servers_controller.rb, v1.8.7).
 *
 * - The checksum covers the call name and the query string only (api_helper.rb verify_checksum, with
 *   LOADBALANCER_SECRET): for the POST calls the query is empty, and the JSON body is not signed. The calls go only
 *   from the probe inside the VPC to the internal ALB, over TLS.
 * - POST bodies are JSON with Content-Type application/json (scalelite_api_controller.rb verify_content_type).
 * - getServers answers 404 with "No servers are configured" when there is none; a checksum error comes as XML.
 */

export interface ScaleliteRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  /** JSON, for POST only. */
  readonly body?: string;
}

/** A server as getServers lists it: only the fields the scaler needs. Scalelite also sends the host's shared `secret`;
 *  the probe strips it before the answer leaves the VPC function (src/probe.ts withoutSecrets). */
export interface ScaleliteServer extends ServerObservation {
  readonly id: string;
  readonly url: string;
}

export type ScaleliteState = ServerObservation['state'];
/** updateServer's verbs (ServerUpdateService) for the states they set. */
export const STATE_VERB = { enabled: 'enable', cordoned: 'cordon', disabled: 'disable' } as const satisfies Record<ScaleliteState, string>;

function signed(base: string, call: string, secret: string, query = ''): string {
  return `${base.replace(/\/+$/, '')}/scalelite/api/${call}?${query === '' ? '' : `${query}&`}checksum=${apiChecksum(call, query, secret)}`;
}

export function getServersRequest(base: string, secret: string): ScaleliteRequest {
  return { method: 'GET', url: signed(base, 'getServers', secret) };
}

/** Registers a host; Scalelite creates it disabled. `bbbSecret` is the hosts' shared secret, which the poller signs with. */
export function addServerRequest(base: string, secret: string, serverUrl: string, bbbSecret: string): ScaleliteRequest {
  return { method: 'POST', url: signed(base, 'addServer', secret), body: JSON.stringify({ server: { url: serverUrl, secret: bbbSecret } }) };
}

export function updateServerRequest(base: string, secret: string, id: string, state: ScaleliteState): ScaleliteRequest {
  return { method: 'POST', url: signed(base, 'updateServer', secret), body: JSON.stringify({ id, server: { state: STATE_VERB[state] } }) };
}

/**
 * Scalelite's recording calls of the retention run: its BigBlueButton API under /bigbluebutton/api,
 * signed with the same LOADBALANCER_SECRET. Both are GET with the whole request in the signed query string, so a URL
 * seen once cannot be reused for another recording (unlike the unsigned POST bodies above). Scalelite 1.8.7 has no
 * paging on getRecordings; the run asks once per first hex digit of the recording ID (with_recording_id_prefixes:
 * record_id LIKE '<prefix>%'). A slice too large or too slow for the probe is asked again as
 * its 16 sub-prefixes (subPrefixes), down to the 40 hex digits of one meeting.
 */
export const RECORDING_STATES_DELETABLE = 'published,unpublished';
export const RECORD_ID_PREFIXES = [...'0123456789abcdef'];
/** The longest listing prefix: the hex part of a recording ID (the meeting's sha1); the probe allows no longer one. */
export const RECORD_ID_PREFIX_MAX = 40;

/** The 16 prefixes one hex digit longer, or none when the prefix is as long as RECORD_ID_PREFIX_MAX already. */
export function subPrefixes(prefix: string): string[] {
  return prefix.length >= RECORD_ID_PREFIX_MAX ? [] : RECORD_ID_PREFIXES.map((d) => prefix + d);
}

export function getRecordingsRequest(base: string, secret: string, prefix: string): ScaleliteRequest {
  return { method: 'GET', url: bbbUrl(`${base.replace(/\/+$/, '')}/bigbluebutton/api`, 'getRecordings', secret, { recordID: prefix, state: RECORDING_STATES_DELETABLE }) };
}

/** One recording per call: Scalelite stops a multi-ID call at the first failure, which would hide the rest. */
export function deleteRecordingRequest(base: string, secret: string, recordId: string): ScaleliteRequest {
  return { method: 'GET', url: bbbUrl(`${base.replace(/\/+$/, '')}/bigbluebutton/api`, 'deleteRecordings', secret, { recordID: recordId }) };
}

/**
 * Is this recording deleted? getRecordings of one full record ID (a prefix that only it has) with
 * state=deleted, before the recording files function removes its directory on EFS. Scalelite 1.8.7 keeps the row of a
 * deleted recording (mark_delete! sets the state, recording.rb) and lists it for state=deleted.
 */
export const RECORDING_STATE_DELETED = 'deleted';
export function getDeletedRecordingRequest(base: string, secret: string, recordId: string): ScaleliteRequest {
  return { method: 'GET', url: bbbUrl(`${base.replace(/\/+$/, '')}/bigbluebutton/api`, 'getRecordings', secret, { recordID: recordId, state: RECORDING_STATE_DELETED }) };
}

/** The same host URL however it was written (trailing slashes, case of the host name). */
export function sameServerUrl(a: string, b: string): boolean {
  const norm = (u: string) => {
    const x = new URL(u);
    return `${x.protocol}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}`;
  };
  return norm(a) === norm(b);
}

function server(raw: unknown, call: string): ScaleliteServer {
  const r = raw as Record<string, unknown>;
  if (r === null || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.url !== 'string') throw new Error(`${call}: a server without id or url`);
  if (r.state !== 'enabled' && r.state !== 'cordoned' && r.state !== 'disabled') throw new Error(`${call}: server ${r.id} has state ${JSON.stringify(r.state)}`);
  if (r.online !== 'online' && r.online !== 'offline') throw new Error(`${call}: server ${r.id} has online ${JSON.stringify(r.online)}`);
  // "unavailable" until the poller has measured it.
  const load = Number(r.load);
  return { id: r.id, url: r.url, state: r.state, online: r.online === 'online', load: Number.isFinite(load) && load >= 0 ? load : 0 };
}

function json(status: number, body: string, call: string): unknown {
  if (body.trimStart().startsWith('<')) throw new Error(`${call}: HTTP ${status}, an XML error (checksum or parameters)`);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${call}: HTTP ${status}, not JSON`);
  }
}

export function parseServers(status: number, body: string): ScaleliteServer[] {
  if (status === 404) {
    const r = json(status, body, 'getServers') as { error?: unknown };
    if (r?.error === 'No servers are configured') return [];
    throw new Error('getServers: HTTP 404');
  }
  if (status !== 200) throw new Error(`getServers: HTTP ${status}`);
  const list = json(status, body, 'getServers');
  if (!Array.isArray(list)) throw new Error('getServers: not a list');
  return list.map((s) => server(s, 'getServers'));
}

/** The server in the answer to addServer (201) or updateServer (200). */
export function parseServer(call: 'addServer' | 'updateServer', status: number, body: string): ScaleliteServer {
  if (status !== 200 && status !== 201) throw new Error(`${call}: HTTP ${status}`);
  return server(json(status, body, call), call);
}
