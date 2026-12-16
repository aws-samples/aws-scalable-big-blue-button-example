// CB-1: the callbacks from BigBlueButton through Scalelite to Greenlight, judged on the one value only they write:
// the room's recordings_processing counter (GET /api/v1/rooms/<id>/recordings_processing.json). Greenlight's
// meeting-ended callback raises it by 1 for a meeting with recording marks; its recording-ready callback lowers it
// again. The room's online flag is not used: Greenlight's own room read sets it false for an ended meeting, so it
// turns offline without any callback (V-L2b finding 1).
// Without a recording the meeting-ended callback leaves the counter alone, so CB-1 is then skipped with that reason.
// shortcut: CB-1's recording-ready half (and REC-3) is valid only while Greenlight's poller is not run (rake task
// poller:run_all, lib/tasks/poller.rake in release-3.9.1): its recordings_poller creates the recording from
// getRecordings and lowers recordings_processing itself, as the callback would. Its meetings_poller only clears the
// online flag. Nothing but the meeting-ended callback raises the counter, so that half holds either way. This
// deployment does not schedule the poller; one that does needs another proof of the recording-ready callback.
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';
import { glApi } from '../core/greenlight.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const END_LIMIT_MS = 60_000;
const TITLE = 'callbacks reach Greenlight: meeting ended, recording ready';

/** The room's recordings_processing counter; undefined when Greenlight does not answer with a number. */
export const processingCount = async (gl: Page, friendlyId: string): Promise<number | undefined> => {
  const r = await glApi(gl, 'GET', `rooms/${friendlyId}/recordings_processing.json`);
  return r.status === 200 && typeof r.data === 'number' ? r.data : undefined;
};

/** Polls until the counter is above `before`; returns the ms after `endedAt`, undefined when it does not rise.
 * An unreadable counter never counts as raised. */
export async function raisedAfter(gl: Page, friendlyId: string, before: number, endedAt: number, limitMs = END_LIMIT_MS, pollMs = 2000): Promise<number | undefined> {
  do {
    const n = await processingCount(gl, friendlyId).catch(() => undefined);
    if (n !== undefined && n > before) return Date.now() - endedAt;
    await sleep(pollMs);
  } while (Date.now() - endedAt < limitMs);
  return undefined;
}

export interface CallbackFacts {
  /** The counter while the meeting ran, read just before the end. */
  before?: number;
  /** ms after the end until the counter rose above `before` (meeting-ended callback). */
  raisedMs?: number;
  /** The counter after REC-3 found the recording (recording-ready callback lowers it again). */
  afterReady?: number;
  /** REC-3's status. */
  recordingReady?: CheckResult['status'];
}

/** Pure. A value that was not read never counts as proof. */
export function judgeCallbacks(f: CallbackFacts): CheckResult {
  const problems: string[] = [];
  if (f.before === undefined) problems.push("Greenlight's recordings_processing counter could not be read before the end");
  else {
    if (f.raisedMs === undefined) problems.push(`the meeting-ended callback did not reach Greenlight within ${END_LIMIT_MS} ms (recordings_processing stayed at ${f.before})`);
    if (f.recordingReady !== 'pass') problems.push('the recording-ready callback did not reach Greenlight (REC-3)');
    else if (f.afterReady !== f.before) problems.push(`recordings_processing is ${f.afterReady ?? 'not readable'} after the recording arrived, want ${f.before} again`);
  }
  return result('CB-1', TITLE, 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, {
    'recordings_processing before the end': f.before ?? 'not read',
    'raised after the end ms': f.raisedMs ?? 'not raised',
    'recordings_processing after the recording arrived': f.afterReady ?? 'not read',
    'recording ready (REC-3)': f.recordingReady ?? 'not run',
  });
}

/** CB-1 when the target turns recording off: no recording marks, so no callback changes the counter. */
export const callbacksWithoutRecording = (): CheckResult => result('CB-1', TITLE, 'full', 'skip', 'disabled in target: without a recording no callback writes a value the suite can read');
