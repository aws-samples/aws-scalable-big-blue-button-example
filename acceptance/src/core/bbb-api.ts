// Read calls and the end call of the BigBlueButton API as Scalelite serves it, with the SHA-256 checksum.
// The secret is passed in by the caller and never logged; every URL it signs stays inside this module.
import { createHash } from 'node:crypto';

export type Fetch = (url: string) => Promise<{ status: number; text(): Promise<string> }>;

export interface Meeting {
  meetingID: string;
  meetingName: string;
  participantCount: number;
  voiceParticipantCount: number;
  videoCount: number;
  recording: boolean;
  isBreakout: boolean;
  /** When the meeting was created, ms since 1970 (0 when the response has none). */
  createTime: number;
}

export interface Recording {
  recordID: string;
  state: string;
  published: boolean;
  /** Start of the recorded meeting, ms since 1970. */
  startTime: number;
}

export function signedUrl(base: string, call: string, params: Record<string, string>, secret: string): string {
  const query = new URLSearchParams(params).toString();
  const checksum = createHash('sha256').update(call + query + secret).digest('hex');
  return `${base.replace(/\/$/, '')}/bigbluebutton/api/${call}?${query}${query ? '&' : ''}checksum=${checksum}`;
}

const unxml = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? unxml(m[1].trim()) : undefined;
};
const blocks = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]);

/** Parses a getMeetings response. Attendee lists inside a meeting are not read. */
export function parseMeetings(xml: string): Meeting[] {
  if (tag(xml, 'returncode') !== 'SUCCESS') throw new Error(`getMeetings: ${tag(xml, 'messageKey') ?? 'no SUCCESS'}`);
  return blocks(xml, 'meeting').map((m) => ({
    meetingID: tag(m, 'meetingID') ?? '',
    meetingName: tag(m, 'meetingName') ?? '',
    participantCount: Number(tag(m, 'participantCount') ?? 0),
    voiceParticipantCount: Number(tag(m, 'voiceParticipantCount') ?? 0),
    videoCount: Number(tag(m, 'videoCount') ?? 0),
    recording: tag(m, 'recording') === 'true',
    isBreakout: tag(m, 'isBreakout') === 'true',
    createTime: Number(tag(m, 'createTime') ?? 0),
  }));
}

/** Parses getRecordings: per recording its id, state, published flag and the start of its meeting. */
export function parseRecordings(xml: string): Recording[] {
  if (tag(xml, 'returncode') !== 'SUCCESS') throw new Error(`getRecordings: ${tag(xml, 'messageKey') ?? 'no SUCCESS'}`);
  return blocks(xml, 'recording').map((r) => ({ recordID: tag(r, 'recordID') ?? '', state: tag(r, 'state') ?? '?', published: tag(r, 'published') === 'true', startTime: Number(tag(r, 'startTime') ?? 0) }));
}

export class ScaleliteApi {
  private readonly base: string;
  private readonly secret: string;
  private readonly fetchFn: Fetch;

  constructor(base: string, secret: string, fetchFn: Fetch = fetch) {
    this.base = base;
    this.secret = secret;
    this.fetchFn = fetchFn;
  }

  private async call(call: string, params: Record<string, string>): Promise<string> {
    const r = await this.fetchFn(signedUrl(this.base, call, params, this.secret));
    if (r.status !== 200) throw new Error(`${call}: HTTP ${r.status}`);
    return r.text();
  }

  async meetings(): Promise<Meeting[]> {
    return parseMeetings(await this.call('getMeetings', {}));
  }

  async meetingByName(name: string): Promise<Meeting | undefined> {
    return (await this.meetings()).find((m) => m.meetingName === name);
  }

  async recordings(meetingID: string): Promise<Recording[]> {
    return parseRecordings(await this.call('getRecordings', { meetingID, state: 'any' }));
  }

  /** Ends a meeting. Only for the meeting this run started. */
  async end(meetingID: string): Promise<boolean> {
    return tag(await this.call('end', { meetingID }), 'returncode') === 'SUCCESS';
  }
}
