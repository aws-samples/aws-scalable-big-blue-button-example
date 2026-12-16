/**
 * Which recordings the retention run deletes (a recording is deleted after its retention
 * period). Pure: no I/O, no clock of its own. The handler (src/handlers/retention.ts) lists the recordings through
 * Scalelite's getRecordings, asks selectExpired() and deletes what it returns, one recording per deleteRecordings call.
 *
 * - Age counts from the recording's end (Scalelite's endTime, milliseconds). Scalelite 1.8.7 writes 0 when it has no
 *   end time; such a recording, and one with any other unusable time, is never deleted (`undated`).
 * - Only the states published and unpublished are deleted. Scalelite also knows processing and processed (not yet
 *   imported) and deleted (already gone); none of them is touched.
 * - A recording ID must have the form BigBlueButton gives it (40 hex digits, a dash, 13 digits of milliseconds); any
 *   other is never deleted (`undated` too): the probe would refuse it anyway.
 * - At most `maxPerRun` per run, and when more than that are due, none: an unusual number means a wrong clock, a
 *   wrong retentionDays or a backlog after switching retention on, and a person should look first. 0 reports only.
 */

export const DAY_MS = 86_400_000;
/** A BigBlueButton recording ID: the internal meeting ID, sha1 of the meeting ID and the start in milliseconds. */
export const RECORD_ID = /^[0-9a-f]{40}-[0-9]{13}$/;
export const DELETABLE_STATES = ['published', 'unpublished'] as const;

export interface RecordingSummary {
  readonly id: string;
  /** Scalelite's state: processing, processed, published, unpublished or deleted. */
  readonly state: string;
  readonly published: boolean;
  /** End of the recording, milliseconds since the epoch; 0 or absent when Scalelite has none. */
  readonly endTime?: number;
}

export interface RetentionSettings {
  /** bbb.recordingRetentionDays: a recording older than this many days after its end is deleted. */
  readonly days: number;
  /** bbb.recordingRetentionMaxPerRun: the most one run deletes; 0 deletes nothing and only reports. */
  readonly maxPerRun: number;
}

export interface RetentionPlan {
  /** Every deletable recording older than the retention period, oldest first. */
  readonly expired: readonly RecordingSummary[];
  /** What this run deletes: `expired`, or nothing when it is held. */
  readonly toDelete: readonly RecordingSummary[];
  /** More recordings are due than maxPerRun allows (always so with maxPerRun 0 and something due). */
  readonly held: boolean;
  /** Recordings in a deletable state without a usable end time or ID: never deleted, reported. */
  readonly undated: number;
}

export function selectExpired(recordings: readonly RecordingSummary[], settings: RetentionSettings, now: number): RetentionPlan {
  const limit = settings.days * DAY_MS;
  const seen = new Set<string>();
  const expired: RecordingSummary[] = [];
  let undated = 0;
  for (const r of recordings) {
    if (!(DELETABLE_STATES as readonly string[]).includes(r.state)) continue;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const end = r.endTime;
    if (!RECORD_ID.test(r.id) || end === undefined || !Number.isSafeInteger(end) || end <= 0 || end > now) {
      undated++;
      continue;
    }
    if (now - end > limit) expired.push(r);
  }
  expired.sort((a, b) => a.endTime! - b.endTime! || (a.id < b.id ? -1 : 1));
  const held = expired.length > settings.maxPerRun;
  return { expired, toDelete: held ? [] : expired, held, undated };
}

/**
 * How many recordings Scalelite still stores after a run, the metric RecordingsStored: every distinct ID
 * the run's listing showed, less those it deleted or found gone. Undefined when the listing was not complete (a slice
 * failed): an unknown number is never reported, least of all as 0, which tells the operator that nothing is stored.
 */
export function recordingsStored(listed: readonly RecordingSummary[], removed: ReadonlySet<string>, complete: boolean): number | undefined {
  if (!complete) return undefined;
  return new Set(listed.map((r) => r.id).filter((id) => !removed.has(id))).size;
}
