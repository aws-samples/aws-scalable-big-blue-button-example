// The recording chain of the suite's one recording.
// REC-1: the moderator starts the recording in the client and stops it before the end; the client shows both, and
//   getMeetings lists the meeting as recordable (with the API secret). That flag is set at create, not by the start:
//   that a recording ran is proven by REC-2, which needs a processed recording of this run.
// REC-2: getRecordings lists the meeting's recording as published or unpublished within 15 min after the end.
// REC-3: Greenlight lists it in the room, with the visibility of features.recordingDefault, without a resync: only the
//   recording-ready callback puts it there.
// REC-4: through Greenlight the administrator publishes it, then protects it; Greenlight's playback link opens the
//   player; a media file of the recording loads with the cookie the link set and is refused without it. At the end
//   the visibility goes back to the default.
import type { Browser, Page } from 'playwright';
import type { Recording, ScaleliteApi } from '../core/bbb-api.ts';
import { type CheckResult, result } from '../core/check.ts';
import { toggleRecording } from '../core/client.ts';
import { glApi } from '../core/greenlight.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export type Visibility = 'unpublished' | 'published' | 'protected';
/** Greenlight's names of the visibilities. */
export const GL_VISIBILITY: Record<Visibility, string> = { unpublished: 'Unpublished', published: 'Published', protected: 'Protected' };

const indicator = (page: Page) => page.locator('[data-test=recordingIndicator]').first().innerText().catch(() => '');
/** The indicator says "Start recording" before the start; a running recording shows something else (its timer). */
export const isRecordingText = (t: string) => t !== '' && !/start recording/i.test(t);
/** Stopped: the indicator offers to start or resume again, or its timer stands still for 3 s. */
export const isStopped = (t1: string, t2: string) => /start|resume/i.test(t1) || (t1 !== '' && t1 === t2);

export interface RecordingRun {
  startedText?: string;
  stoppedText?: string;
  stoppedText2?: string;
  apiRecording?: boolean;
  meetingID?: string;
}

/** Starts the recording; returns what the client and getMeetings say. */
export async function startRecording(moderator: Page, meetingName: string, api?: ScaleliteApi, timeoutMs = 30_000): Promise<RecordingRun> {
  const run: RecordingRun = {};
  await toggleRecording(moderator, timeoutMs);
  const t0 = Date.now();
  do {
    run.startedText = (await indicator(moderator)).replace(/\s+/g, ' ').trim();
    if (isRecordingText(run.startedText)) break;
    await sleep(500);
  } while (Date.now() - t0 < 15_000);
  if (api) {
    const m = await api.meetingByName(meetingName);
    run.apiRecording = m?.recording;
    run.meetingID = m?.meetingID;
  }
  return run;
}

export async function stopRecording(moderator: Page, run: RecordingRun, timeoutMs = 30_000): Promise<void> {
  await toggleRecording(moderator, timeoutMs);
  await sleep(2000);
  run.stoppedText = (await indicator(moderator)).replace(/\s+/g, ' ').trim();
  await sleep(3000);
  run.stoppedText2 = (await indicator(moderator)).replace(/\s+/g, ' ').trim();
}

/** Pure. */
export function judgeRecordingStartStop(run: RecordingRun, withApi: boolean): CheckResult {
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = { 'client after start': run.startedText ?? 'not read', 'client after stop': run.stoppedText ?? 'not stopped' };
  if (!run.startedText || !isRecordingText(run.startedText)) problems.push('the client does not show a running recording after the start');
  if (run.stoppedText === undefined || !isStopped(run.stoppedText, run.stoppedText2 ?? '')) problems.push('the client still shows a running recording after the stop');
  if (withApi) {
    m['getMeetings recordable'] = run.apiRecording ?? 'meeting not listed';
    if (run.apiRecording !== true) problems.push('getMeetings does not list the meeting as recordable (recording=false)');
  } else m.getMeetings = 'not checked (no API secret in the target)';
  return result('REC-1', 'recording start and stop', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

/** Pure: the processed recording of this run. A Greenlight room keeps its meeting ID, so older recordings share it. */
export const processedSince = (recs: Recording[], since: number): Recording | undefined => recs.find((r) => r.startTime >= since && (r.state === 'published' || r.state === 'unpublished'));

/** REC-2 without a meeting ID: with the API secret the recording did not start (REC-1), which is an error, never a
 * skip that could let the run pass. */
export const processingWithoutMeeting = (withApi: boolean): CheckResult =>
  withApi
    ? result('REC-2', 'processing and listing', 'full', 'error', 'no meeting ID: the recording did not start or the meeting was not in getMeetings (REC-1)')
    : result('REC-2', 'processing and listing', 'full', 'skip', 'no API secret in the target');

/** REC-2: polls getRecordings of the meeting until this run's recording is published or unpublished. */
export async function processingCheck(api: ScaleliteApi, meetingID: string, since: number, endedAt: number, limitMs = 15 * 60_000): Promise<{ check: CheckResult; recording?: Recording }> {
  let recs: Recording[] = [];
  do {
    recs = (await api.recordings(meetingID).catch(() => recs)).filter((r) => r.startTime >= since);
    const done = processedSince(recs, since);
    if (done) return { check: result('REC-2', 'the recording is processed and listed', 'full', 'pass', undefined, { state: done.state, 'minutes after the end': Math.round((Date.now() - endedAt) / 6000) / 10 }), recording: done };
    await sleep(20_000);
  } while (Date.now() - endedAt < limitMs);
  return { check: result('REC-2', 'the recording is processed and listed', 'full', 'fail', `getRecordings shows ${recs.map((r) => r.state).join(', ') || 'no recording'} ${limitMs / 60_000} min after the end`) };
}

export interface GlRecording {
  record_id: string;
  visibility: string;
  protectable?: boolean;
  recorded_at?: string;
}

const roomRecordings = async (gl: Page, friendlyId: string): Promise<GlRecording[]> => {
  const r = await glApi(gl, 'GET', `rooms/${friendlyId}/recordings.json`);
  if (r.status !== 200) throw new Error(`Greenlight room recordings: HTTP ${r.status}`);
  return r.data as GlRecording[];
};

/** Pure: the recording Greenlight lists, matched by record id, or else the newest one recorded since `startedAt`. */
export function findRecording(list: GlRecording[], recordID: string | undefined, startedAt: number): GlRecording | undefined {
  if (recordID) return list.find((r) => r.record_id === recordID);
  return list.filter((r) => Date.parse(r.recorded_at ?? '') >= startedAt).sort((a, b) => String(b.recorded_at).localeCompare(String(a.recorded_at)))[0];
}

export function judgeGreenlightRecording(found: GlRecording | undefined, expected: Visibility, ms: number): CheckResult {
  if (!found) return result('REC-3', 'Greenlight lists the recording', 'full', 'fail', `not in the room's recordings ${Math.round(ms / 1000)} s after the end (the recording-ready callback did not arrive)`);
  const ok = found.visibility.toLowerCase() === GL_VISIBILITY[expected].toLowerCase();
  return result('REC-3', 'Greenlight lists the recording', 'full', ok ? 'pass' : 'fail', ok ? undefined : `visibility ${found.visibility}, want ${GL_VISIBILITY[expected]} (features.recordingDefault)`, { visibility: found.visibility, 'seconds after the end': Math.round(ms / 1000) });
}

/** REC-3: polls the room's recordings in Greenlight, never a resync. */
export async function greenlightRecordingCheck(gl: Page, friendlyId: string, recordID: string | undefined, startedAt: number, endedAt: number, expected: Visibility, limitMs: number): Promise<{ check: CheckResult; recording?: GlRecording }> {
  let found: GlRecording | undefined;
  do {
    found = findRecording(await roomRecordings(gl, friendlyId), recordID, startedAt);
    if (found) break;
    await sleep(10_000);
  } while (Date.now() - endedAt < limitMs);
  return { check: judgeGreenlightRecording(found, expected, Date.now() - endedAt), recording: found };
}

export interface PlaybackFacts {
  publishStatus: number;
  listedAfterPublish?: string;
  apiPublished?: boolean;
  protectable: boolean;
  protectStatus?: number;
  linkHasToken?: boolean;
  playerStatus?: number;
  playerPath?: string;
  mediaWithCookie?: number;
  mediaWithout?: number;
  restoreStatus?: number;
}

/** Pure. */
export function judgePlayback(f: PlaybackFacts, withApi: boolean): CheckResult {
  const problems: string[] = [];
  if (f.publishStatus !== 200) problems.push(`publish answered HTTP ${f.publishStatus}`);
  if (f.listedAfterPublish !== 'Published') problems.push(`after publishing Greenlight lists ${f.listedAfterPublish ?? 'nothing'}`);
  if (withApi && f.apiPublished !== true) problems.push('getRecordings does not say published after publishing');
  if (!f.protectable) problems.push('Greenlight says the recording cannot be protected (Scalelite protected recordings off)');
  else {
    if (f.protectStatus !== 200) problems.push(`protect answered HTTP ${f.protectStatus}`);
    if (!f.linkHasToken) problems.push("Greenlight's playback link carries no token");
    if (f.playerStatus !== 200 || !/\/playback\//.test(f.playerPath ?? '')) problems.push(`the playback link did not open the player (HTTP ${f.playerStatus}, ${f.playerPath})`);
    if (f.mediaWithCookie !== 200) problems.push(`a media file with the link's cookie answered HTTP ${f.mediaWithCookie}`);
    if (f.mediaWithout === undefined || f.mediaWithout === 200 || f.mediaWithout < 400) problems.push(`the media file without the link's cookie answered HTTP ${f.mediaWithout}, want a refusal`);
  }
  if (f.restoreStatus !== 200) problems.push(`setting the default visibility back answered HTTP ${f.restoreStatus}`);
  const m = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v ?? 'not read'])) as Record<string, string | number | boolean>;
  if (!withApi) m.getRecordings = 'not checked (no API secret in the target)';
  return result('REC-4', 'publish, protect, play back through Greenlight', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

const visibility = (gl: Page, id: string, v: string) => glApi(gl, 'POST', 'recordings/update_visibility.json', { visibility: v, id }).then((r) => r.status);

/** REC-4. `browser` opens two fresh contexts: the viewer with the link, and one without anything. The visibility goes
 * back to the default in a finally, so an error never leaves the recording published or protected. */
export async function playbackCheck(browser: Browser, gl: Page, friendlyId: string, rec: GlRecording, expected: Visibility, api?: ScaleliteApi, meetingID?: string): Promise<CheckResult> {
  const f: PlaybackFacts = { publishStatus: 0, protectable: rec.protectable === true };
  try {
    f.publishStatus = await visibility(gl, rec.record_id, 'Published');
    await probePlayback(browser, gl, friendlyId, rec, f, api, meetingID);
  } finally {
    f.restoreStatus = await visibility(gl, rec.record_id, GL_VISIBILITY[expected]).catch(() => undefined);
  }
  return judgePlayback(f, !!api);
}

async function probePlayback(browser: Browser, gl: Page, friendlyId: string, rec: GlRecording, f: PlaybackFacts, api?: ScaleliteApi, meetingID?: string): Promise<void> {
  f.listedAfterPublish = (await roomRecordings(gl, friendlyId)).find((r) => r.record_id === rec.record_id)?.visibility;
  if (api && meetingID) {
    for (let i = 0; i < 15 && f.apiPublished !== true; i++) {
      f.apiPublished = (await api.recordings(meetingID)).find((r) => r.recordID === rec.record_id)?.published;
      if (f.apiPublished !== true) await sleep(2000);
    }
  }
  if (f.protectable) {
    f.protectStatus = await visibility(gl, rec.record_id, 'Protected');
    const link = await glApi(gl, 'POST', 'recordings/recording_url.json', { id: rec.record_id, recording_format: 'presentation' });
    const url = String(link.data ?? '');
    f.linkHasToken = /[?&]token=/.test(url);
    const viewer = await browser.newContext();
    const outsider = await browser.newContext();
    try {
      if (url.startsWith('https://')) {
        const page = await viewer.newPage();
        f.playerStatus = (await page.goto(url))?.status();
        f.playerPath = new URL(page.url()).pathname.replace(/[0-9a-f]{40}-\d+/g, '<record id>');
        const media = `${new URL(url).origin}/presentation/${rec.record_id}/metadata.xml`;
        f.mediaWithCookie = (await viewer.request.get(media, { maxRedirects: 0 })).status();
        f.mediaWithout = (await outsider.request.get(media, { maxRedirects: 0 })).status();
      }
    } finally {
      await viewer.close();
      await outsider.close();
    }
  }
}
