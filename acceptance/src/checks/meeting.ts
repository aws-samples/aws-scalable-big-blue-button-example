// MEET-1 and END-1, and the meeting the other browser checks use: the administrator starts the suite's room as
// moderator, a guest joins through the room link, both join audio and share a camera from the generated sources;
// then two getStats readings, 15 s apart, for AUD-1 and VID-1 (media.ts).
import type { Browser, BrowserContext, Page } from 'playwright';
import type { ScaleliteApi } from '../core/bbb-api.ts';
import { type CheckResult, errored, result } from '../core/check.ts';
import { endMeeting, joinAudio, readStats, recordPeerConnections, shareCamera, waitForClient } from '../core/client.ts';
import { windowFacts } from '../core/evaluate.ts';
import { joinAsGuest, startMeeting } from '../core/greenlight.ts';
import { audioCheck, type BotMedia, videoCheck } from './media.ts';
import { ROOM } from './greenlight.ts';

const JOIN_LIMIT_MS = 30_000;
/** The name the meeting shows for the guest (POLL-1 finds its answer by it). */
export const GUEST_NAME = 'acceptance-guest';
const TIMEOUT = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Session {
  bots: (BotMedia & { page: Page })[];
  clientHosts: string[];
  meet: CheckResult;
}

/** `watch` gets the guest's context before its first page (landing F16: evidence.ts traces it). */
export async function openMeeting(browser: Browser, url: string, moderatorPage: Page, friendlyId: string, api?: ScaleliteApi, windowS = 15, relay = false, watch?: (ctx: BrowserContext) => Promise<void>): Promise<Session> {
  const bots: Session['bots'] = [];
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = {};
  // The moderator's context is the one that signed in (GL-1).
  let t = Date.now();
  await startMeeting(moderatorPage, url, friendlyId, TIMEOUT);
  await waitForClient(moderatorPage, TIMEOUT);
  m['moderator join ms'] = Date.now() - t;
  bots.push({ name: 'moderator', page: moderatorPage });
  // A guest who comes while the moderator still starts the meeting waits in Greenlight (L1); the client is up now.
  const guestCtx = await browser.newContext({ viewport: { width: 1600, height: 1000 } }); // WB-1 needs 1600x1000
  await recordPeerConnections(guestCtx, relay);
  await watch?.(guestCtx);
  const guest = await guestCtx.newPage();
  t = Date.now();
  await joinAsGuest(guest, url, friendlyId, GUEST_NAME, TIMEOUT);
  await waitForClient(guest, TIMEOUT);
  m['guest join ms'] = Date.now() - t;
  bots.push({ name: 'guest', page: guest });
  for (const k of ['moderator join ms', 'guest join ms']) if ((m[k] as number) > JOIN_LIMIT_MS) problems.push(`${k.split(' ')[0]} took ${m[k]} ms`);
  for (const b of bots) {
    b.audioMs = await joinAudio(b.page, TIMEOUT);
    b.videoMs = await shareCamera(b.page, TIMEOUT);
  }
  await sleep(8000);
  const s1 = await Promise.all(bots.map((b) => readStats(b.page)));
  await sleep(windowS * 1000);
  const s2 = await Promise.all(bots.map((b) => readStats(b.page)));
  bots.forEach((b, i) => (b.facts = windowFacts(s1[i], s2[i])));
  if (api) {
    const meeting = await api.meetingByName(ROOM);
    m.participantCount = meeting?.participantCount ?? 'not listed';
    m.voiceParticipantCount = meeting?.voiceParticipantCount ?? 'not listed';
    m.videoCount = meeting?.videoCount ?? 'not listed';
    if (meeting?.participantCount !== 2) problems.push(`getMeetings lists ${m.participantCount} participants, want 2`);
  } else m.getMeetings = 'not checked (no API secret in the target)';
  const clientHosts = [...new Set(bots.map((b) => new URL(b.page.url()).host))];
  m.hosts = clientHosts.join(', ');
  return { bots, clientHosts, meet: result('MEET-1', 'start as moderator, join as guest through the room link', 'smoke', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m) };
}

/** END-1: the moderator ends the meeting in the client; with the API secret, it must leave getMeetings within 60 s.
 * The suite ends every meeting it starts: what the client did not end, the API's end call ends (END-1 then fails). */
export async function closeMeeting(session: Session, api?: ScaleliteApi, timeoutMs = TIMEOUT): Promise<CheckResult> {
  const t = Date.now();
  const clientError = await endMeeting(session.bots[0].page, timeoutMs).then(
    () => undefined,
    (e) => String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200),
  );
  if (!api) {
    if (clientError) throw new Error(clientError);
    return result('END-1', 'the moderator ends the meeting', 'smoke', 'pass', 'ended in the client; getMeetings not checked (no API secret)', { ms: Date.now() - t });
  }
  for (let i = 0; !clientError && i < 60; i++) {
    if (!(await api.meetingByName(ROOM))) return result('END-1', 'the moderator ends the meeting', 'smoke', 'pass', undefined, { goneFromGetMeetingsMs: Date.now() - t });
    await sleep(1000);
  }
  const left = await api.meetingByName(ROOM);
  const ended = left ? await api.end(left.meetingID) : false;
  const why = clientError ? `the client could not end it (${clientError})` : 'still in getMeetings 60 s after the end';
  return result('END-1', 'the moderator ends the meeting', 'smoke', 'fail', `${why}; ${ended ? 'ended with the API end call' : left ? 'the API end call failed' : 'no longer in getMeetings'}`);
}

const MEET_TITLE = 'start as moderator, join as guest through the room link';

export interface MeetingSteps {
  open: () => Promise<Session>;
  chat: (s: Session) => Promise<CheckResult>;
  close: (s: Session) => Promise<CheckResult>;
  screenshot?: (s: Session) => Promise<unknown>;
  /** Ends what a failed open may have started (the suite ends every meeting it starts). */
  abandon?: () => Promise<unknown>;
  /** Landing F16: writes the evidence of the failed checks named (evidence.ts), while their pages are still open. */
  capture?: (id: string) => Promise<unknown>;
  /** The full tier: checks in the meeting after the chat, and after the end (its time is passed in). A phase that
   * throws stops the full tier there; the run reports the checks it did not reach as errors (cli.ts). */
  inMeeting?: (s: Session) => Promise<CheckResult[]>;
  afterEnd?: (s: Session, endedAt: number) => Promise<CheckResult[]>;
}

/** The smoke tier's meeting. A step that throws becomes an error of its own check, never a second MEET-1; the checks
 * that need a meeting that did not open are skipped with that reason. */
export async function runMeeting(steps: MeetingSteps): Promise<{ checks: CheckResult[]; session?: Session; stopped?: string }> {
  let session: Session;
  // The failed checks of one step, named together (SCR-1_WB-1): one capture per step, before the next step changes the pages.
  const capture = async (results: CheckResult[]) => {
    const failed = results.filter((c) => c.status === 'fail' || c.status === 'error').map((c) => c.id);
    if (failed.length > 0) await steps.capture?.(failed.join('_')).catch(() => undefined);
  };
  try {
    session = await steps.open();
  } catch (e) {
    // Before the abandon: the pages still show where the open stopped.
    await steps.capture?.('MEET-1').catch(() => undefined);
    await steps.abandon?.().catch(() => undefined);
    const skip = (id: string, title: string) => result(id, title, 'smoke', 'skip', 'MEET-1 erred: no meeting');
    return { checks: [errored('MEET-1', MEET_TITLE, 'smoke', e), skip('AUD-1', 'audio'), skip('VID-1', 'camera'), skip('CHAT-1', 'public chat'), skip('END-1', 'end')] };
  }
  const checks = [session.meet, audioCheck(session.bots), videoCheck(session.bots)];
  await capture(checks);
  let stopped: string | undefined;
  const phase = async (f: (() => Promise<CheckResult[]>) | undefined) => {
    if (!f || stopped) return;
    const done = await f().catch((e) => ((stopped = String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200)), [] as CheckResult[]));
    checks.push(...done);
    await capture(done);
  };
  await steps.screenshot?.(session).catch(() => undefined);
  const chat = await steps.chat(session).catch((e) => errored('CHAT-1', 'public chat reaches everyone', 'smoke', e));
  checks.push(chat);
  await capture([chat]);
  await phase(steps.inMeeting && (() => steps.inMeeting!(session)));
  const endedAt = Date.now();
  const end = await steps.close(session).catch((e) => errored('END-1', 'the moderator ends the meeting', 'smoke', e));
  checks.push(end);
  await capture([end]);
  await phase(steps.afterEnd && (() => steps.afterEnd!(session, endedAt)));
  return { checks, session, ...(stopped ? { stopped } : {}) };
}

/** The full tier's checks of the meeting, in the order they run. */
export const FULL_IN_MEETING: Record<string, string> = {
  'REC-1': 'recording start and stop',
  'SCR-1': 'screen sharing',
  'PRES-1': 'upload, convert and show a presentation',
  'WB-1': 'whiteboard',
  'PRES-2': 'export with annotations',
  'PRES-3': 'upload an office file, convert and show it',
  'POLL-1': 'poll',
  'NOTES-1': 'shared notes',
  'BRK-1': 'breakout rooms',
  'REC-2': 'processing and listing',
  'REC-3': 'appears in Greenlight',
  'REC-4': 'publish and protected playback',
  'CB-1': 'callbacks reach Greenlight',
};

/** Pure: a result for every full-tier check of the meeting that has none. A skip only when the meeting never opened
 * (MEET-1 erred or was skipped, and the run fails by that); once it opened, a check not reached is an error, since a
 * skip would let the run pass without it. */
export function notReached(checks: CheckResult[], stopped?: string): CheckResult[] {
  const opened = checks.some((c) => c.id === 'MEET-1' && (c.status === 'pass' || c.status === 'fail'));
  const why = opened ? `did not run: the full tier stopped early${stopped ? ` (${stopped})` : ''}` : 'the meeting of MEET-1 did not open';
  return Object.entries(FULL_IN_MEETING)
    .filter(([id]) => !checks.some((c) => c.id === id))
    .map(([id, title]) => result(id, title, 'full', opened ? 'error' : 'skip', why));
}
