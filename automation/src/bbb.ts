import { createHash } from 'node:crypto';
import type { RecordingSummary } from './retention.ts';
import type { BbbObservation, MeetingObservation } from './scaler-types.ts';

/**
 * The BigBlueButton API calls the scaler makes on a host (getMeetings, getRecordings): checksum-signed URLs and parsers
 * of the XML answers. Our own code after the API documentation (docs.bigbluebutton.org/development/api, "API Security
 * Model" and the two calls); no XML library: the answers are flat enough for the small reader below.
 */

export type ChecksumAlgorithm = 'sha1' | 'sha256' | 'sha512';

/**
 * The API checksum: the hex digest of call name + query string (without the checksum) + shared secret. BigBlueButton
 * defines it this way (API Security Model), and Scalelite checks its own management API the same way
 * (app/controllers/concerns/api_helper.rb, verify_checksum, v1.8.7). sha256 is what both accept by default.
 */
export function apiChecksum(call: string, query: string, secret: string, algorithm: ChecksumAlgorithm = 'sha256'): string {
  return createHash(algorithm).update(call + query + secret).digest('hex');
}

/**
 * `params` as a query string, each name and value percent-encoded, in the given order. `'` too: encodeURIComponent
 * leaves it, but the URL parser of the probe sends it as %27, and the checksum must cover the query as sent. It is the
 * only character where the two differ.
 */
export function queryString(params: Readonly<Record<string, string>>): string {
  const enc = (s: string) => encodeURIComponent(s).replaceAll("'", '%27');
  return Object.entries(params).map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
}

/** A signed URL of `call` below `base` (…/bigbluebutton/api): the checksum covers exactly the query string sent. */
export function bbbUrl(base: string, call: string, secret: string, params: Readonly<Record<string, string>> = {}): string {
  const query = queryString(params);
  const checksum = apiChecksum(call, query, secret);
  return `${base.replace(/\/+$/, '')}/${call}?${query === '' ? '' : `${query}&`}checksum=${checksum}`;
}

/** Recording states that are still on the host: archived and processed, not yet published to Scalelite's spool. */
export const RECORDING_STATES_IN_WORK = ['processing', 'processed'] as const;

/** The two calls that tell whether a host is empty. */
export function hostCalls(base: string, secret: string): { meetings: string; recordings: string } {
  return {
    meetings: bbbUrl(base, 'getMeetings', secret),
    recordings: bbbUrl(base, 'getRecordings', secret, { state: RECORDING_STATES_IN_WORK.join(',') }),
  };
}

/** sendChatMessage (BigBlueButton API since 3.0): `message` into the public chat of the running meeting `meetingId`. */
export function chatCall(base: string, secret: string, meetingId: string, message: string): string {
  return bbbUrl(base, 'sendChatMessage', secret, { meetingID: meetingId, message });
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (all, e: string) =>
    e.startsWith('#x') ? String.fromCodePoint(parseInt(e.slice(2), 16))
      : e.startsWith('#') ? String.fromCodePoint(Number(e.slice(1)))
        : ENTITIES[e] ?? all);
}

/** Removes every <name>…</name> and <name/> block, so that user-set metadata cannot shadow a field of the answer. */
function without(xml: string, ...names: string[]): string {
  let out = xml;
  for (const name of names) {
    out = out.replace(new RegExp(`<${name}(\\s[^>]*)?/>`, 'g'), '')
      .replace(new RegExp(`<${name}(\\s[^>]*)?>[\\s\\S]*?</${name}>`, 'g'), '');
  }
  return out;
}

/** The text of the first <name> element in `xml`, decoded; undefined when there is none. */
function field(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  if (!m) return undefined;
  return decode(m[1].replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').trim());
}

/** Every <name>…</name> block in `xml` (not nested in one another). */
function blocks(xml: string, name: string): string[] {
  return [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]);
}

/** Throws unless the answer is a BigBlueButton response with returncode SUCCESS. */
function success(xml: string, call: string): string {
  const response = blocks(xml, 'response')[0];
  if (response === undefined) throw new Error(`${call}: not a BigBlueButton API response`);
  const code = field(without(response, 'meetings', 'recordings'), 'returncode');
  if (code !== 'SUCCESS') {
    const key = field(response, 'messageKey') ?? '';
    throw new Error(`${call}: returncode ${code ?? 'missing'}${key ? ` (${key})` : ''}`);
  }
  return response;
}

function count(xml: string, name: string, call: string): number {
  const text = field(xml, name);
  const n = Number(text);
  if (text === undefined || text === '' || !Number.isInteger(n) || n < 0) throw new Error(`${call}: ${name} is not a count: ${JSON.stringify(text)}`);
  return n;
}

/** The meetings of a getMeetings answer; every meeting counts, breakout rooms included (they run on this host too). */
export function parseMeetings(xml: string): MeetingObservation[] {
  const response = success(xml, 'getMeetings');
  const list = blocks(response, 'meetings')[0] ?? '';
  return blocks(list, 'meeting').map((raw) => {
    const m = without(raw, 'metadata', 'attendees', 'breakoutRooms', 'breakout');
    const id = field(m, 'internalMeetingID');
    if (!id) throw new Error('getMeetings: a meeting without internalMeetingID');
    const meetingId = field(m, 'meetingID');
    const startTime = Number(field(m, 'startTime'));
    const createTime = Number(field(m, 'createTime'));
    const startedAt = Number.isFinite(startTime) && startTime > 0 ? startTime : createTime;
    if (!Number.isFinite(startedAt) || startedAt <= 0) throw new Error(`getMeetings: meeting ${id} has no start or create time`);
    return {
      id, ...(meetingId ? { meetingId } : {}), startedAt, participants: count(m, 'participantCount', 'getMeetings'), videos: count(m, 'videoCount', 'getMeetings'),
      ...(field(m, 'recording') === 'true' ? { recordKey: recordKey(id) } : {}),
    };
  });
}

/**
 * The short key of a record id (BigBlueButton's record id is the meeting's internalMeetingID): the first 8 hex
 * characters of its SHA-256, as the notified tag keeps meeting ids (observe.ts meetingHash), so that 28 fit
 * in one tag. The hand-off files function computes the same key of each name in ready/, queued/ and done/.
 */
export const recordKey = (recordId: string): string => createHash('sha256').update(recordId).digest('hex').slice(0, 8);

/** The number of recordings in a getRecordings answer that are still in work on the host (RECORDING_STATES_IN_WORK). */
export function parseProcessingRecordings(xml: string): number {
  const response = success(xml, 'getRecordings');
  const list = blocks(response, 'recordings')[0] ?? '';
  return blocks(list, 'recording')
    .map((raw) => field(without(raw, 'metadata', 'playback'), 'state'))
    .filter((state) => (RECORDING_STATES_IN_WORK as readonly (string | undefined)[]).includes(state)).length;
}

/**
 * The recordings of Scalelite's getRecordings answer (Scalelite v1.8.7 get_recordings.xml.builder, the
 * same form as BigBlueButton's): ID, state, published and end time, nothing else (no name, no metadata). Metadata and
 * playback are removed first, so that a user-set metadata field named like one of them cannot shadow it.
 */
export function parseRecordingList(xml: string): RecordingSummary[] {
  const response = success(xml, 'getRecordings');
  const list = blocks(response, 'recordings')[0] ?? '';
  return blocks(list, 'recording').map((raw) => {
    const r = without(raw, 'metadata', 'playback');
    const id = field(r, 'recordID');
    if (!id) throw new Error('getRecordings: a recording without recordID');
    const end = Number(field(r, 'endTime'));
    return { id, state: field(r, 'state') ?? '', published: field(r, 'published') === 'true', endTime: Number.isFinite(end) ? end : undefined };
  });
}

/** deleteRecordings' answer: deleted, or gone already (notFound: another run or a user deleted it first); else throws. */
export function parseDeleted(xml: string): 'deleted' | 'gone' {
  const response = blocks(xml, 'response')[0];
  if (response !== undefined && field(response, 'returncode') === 'FAILED' && field(response, 'messageKey') === 'notFound') return 'gone';
  if (field(success(xml, 'deleteRecordings'), 'deleted') !== 'true') throw new Error('deleteRecordings: SUCCESS without deleted true');
  return 'deleted';
}

/** sendChatMessage's answer: sent, or 'ended' (meetingNotFound: the meeting ended since the run read it); else throws. */
export function parseChatSent(xml: string): 'sent' | 'ended' {
  const response = blocks(xml, 'response')[0];
  if (response !== undefined && field(response, 'returncode') === 'FAILED' && field(response, 'messageKey') === 'meetingNotFound') return 'ended';
  success(xml, 'sendChatMessage');
  return 'sent';
}

/** Both answers of a host, or undefined when one of them is missing (a host that cannot be asked is unknown, never empty). */
export function hostObservation(meetingsXml: string | undefined, recordingsXml: string | undefined): BbbObservation | undefined {
  if (meetingsXml === undefined || recordingsXml === undefined) return undefined;
  return { meetings: parseMeetings(meetingsXml), processingRecordings: parseProcessingRecordings(recordingsXml) };
}
