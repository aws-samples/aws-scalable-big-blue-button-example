import path from 'node:path';
import { DAY_MS, RECORD_ID } from './retention.ts';
import type { RecordingSummary } from './retention.ts';

/**
 * Which recording directories the recording files function removes from EFS. Pure: no I/O, no clock of
 * its own. Scalelite 1.8.7's deleteRecordings removes only RECORDING_PUBLISH_DIR/<format>/<record id>; the files of a
 * recording deleted while unpublished stay under RECORDING_UNPUBLISH_DIR/<format>/<record id>
 * (bigbluebutton_api_controller.rb delete_recordings, its TODO "check the unpublished dir"). The function sees only that
 * directory, through its own access point (/recordings/unpublished), and removes a directory only when all of this holds:
 *
 * - its path is <root>/<format>/<record id>: the format a plain name (FORMAT_NAME), the record id exactly BigBlueButton's
 *   form (RECORD_ID), both real directories (lstat: a symbolic link is never followed and never removed as a tree);
 * - it has not changed for more than FILES_WAIT_MS (dirOld on lastChange: its mtime and ctime);
 * - Scalelite listed this record id as deleted in the same run (confirmDeleted, by the retention run through its probe).
 *
 * Scalelite's confirmation is what makes a removal safe, so a confirmed directory waits only FILES_WAIT_MS,
 * not bbb.recordingRetentionDays: a recording a user deletes in Greenlight loses its files within a night or two. The
 * list holds at most FILES_LIST_MAX ids, oldest first; a removal at most FILES_MAX_PER_RUN.
 */

/** A playback format directory: presentation, video, podcast, notes, screenshare and the like. */
export const FORMAT_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
/** Recordings one run checks at Scalelite and removes at most (the schema's maximum of bbb.recordingRetentionMaxPerRun). */
export const FILES_MAX_PER_RUN = 1000;
/**
 * How long a recording directory must have been left unchanged before it may be removed, Scalelite's
 * confirmation given. One day guards against races, not against a user: an import writing the directory, or a re-import
 * of the same record id (the importer removes both old copies and moves in the one it has just extracted). Measured on
 * the later of its mtime and ctime (lastChange), not on mtime alone: Scalelite 1.8.7 extracts with GNU tar, which sets a
 * directory's mtime back to the archive's (the time BigBlueButton processed it), and then moves the directory, which
 * keeps it (recording_importer.rb). ctime cannot be set back: it is at least the time the directory was created on EFS.
 */
export const FILES_WAIT_MS = DAY_MS;
/**
 * The most ids one listing returns (about 57 bytes each: 2.9 MB of Lambda's 6 MB answer). Every unpublished
 * recording older than a day is listed now; the retention run leaves out those its own listing shows alive.
 * shortcut: beyond 50,000 unpublished recordings the newest are not seen; then let the run pass its alive ids to the list.
 */
export const FILES_LIST_MAX = 50_000;

export type EntryKind = 'directory' | 'symlink' | 'other';
/** A directory entry under <root>/<format>/, as lstat saw it. */
export interface DirEntry {
  readonly format: string;
  readonly name: string;
  readonly kind: EntryKind;
  /** Its last change in milliseconds since the epoch (lastChange of what lstat saw). */
  readonly changedMs: number;
}

/** The later of mtime and ctime: when the directory last changed, whatever set its mtime back. NaN when either is. */
export function lastChange(s: { readonly mtimeMs: number; readonly ctimeMs: number }): number {
  return Math.max(s.mtimeMs, s.ctimeMs);
}

/**
 * Where tonight's listing starts in its sorted list of `n` entries, so that a listing the budget
 * cuts off does not examine the same head every night. The position is the binary radical inverse (van der Corput) of
 * the UTC day number: over any 2^k nights in a row the starts fall one into each k-th part of the list, so no gap
 * between two starts exceeds 2n / 2^k. A night that examines c entries therefore reaches every entry within
 * 2^ceil(log2(2n / c)) nights, at most 4n / c. No state is kept between nights.
 */
export function walkStart(now: number, n: number): number {
  let day = Math.floor(now / DAY_MS) >>> 0;
  let reversed = 0;
  for (let bit = 0; bit < 32; bit++) {
    reversed = reversed * 2 + (day & 1);
    day >>>= 1;
  }
  return Math.floor((reversed / 2 ** 32) * n);
}

/** A real recording directory: the names of both levels in their form, a directory and not a link to one. */
export function recordingDir(e: DirEntry): boolean {
  return FORMAT_NAME.test(e.format) && RECORD_ID.test(e.name) && e.kind === 'directory';
}

/** Unchanged for more than FILES_WAIT_MS; a time that is missing, not a number or in the future never is. */
export function dirOld(e: DirEntry, now: number): boolean {
  return Number.isFinite(e.changedMs) && e.changedMs > 0 && now - e.changedMs > FILES_WAIT_MS;
}

export interface Candidates {
  /** Record ids with at least one old recording directory, oldest first, at most FILES_LIST_MAX. */
  readonly ids: readonly string[];
  /** More record ids qualified than the cap allows. */
  readonly more: boolean;
  /** Recording directories not old enough yet. */
  readonly young: number;
  /** Entries that are no recording directory (another name, a link, a file): never touched. */
  readonly skipped: number;
}

export function selectCandidates(entries: readonly DirEntry[], now: number, max = FILES_LIST_MAX): Candidates {
  const oldest = new Map<string, number>();
  let young = 0;
  let skipped = 0;
  for (const e of entries) {
    if (!recordingDir(e)) skipped++;
    else if (!dirOld(e, now)) young++;
    else oldest.set(e.name, Math.min(oldest.get(e.name) ?? Infinity, e.changedMs));
  }
  const ids = [...oldest].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1)).map(([id]) => id);
  return { ids: ids.slice(0, max), more: ids.length > max, young, skipped };
}

/**
 * Scalelite's answer to getRecordings?recordID=<id>&state=deleted lists exactly this record id as deleted. When it gives
 * an end time, that end must be more than FILES_WAIT_MS ago too (an end of 0 means Scalelite has none; the directory's
 * own time decides then). Not bbb.recordingRetentionDays: a user may delete a recording at any age.
 */
export function confirmDeleted(listed: readonly RecordingSummary[], id: string, now: number): boolean {
  const r = listed.find((x) => x.id === id);
  if (!RECORD_ID.test(id) || r === undefined || r.state !== 'deleted') return false;
  const end = r.endTime ?? 0;
  return end === 0 || (Number.isSafeInteger(end) && end > 0 && now - end > FILES_WAIT_MS);
}

/** The ids of a delete request: a list of at most FILES_MAX_PER_RUN distinct record ids, or nothing is done at all. */
export function requestedIds(input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error('ids must be a list');
  if (input.length > FILES_MAX_PER_RUN) throw new Error(`at most ${FILES_MAX_PER_RUN} ids`);
  if (!input.every((id) => typeof id === 'string' && RECORD_ID.test(id))) throw new Error('every id must be a recording ID');
  if (new Set(input).size !== input.length) throw new Error('an id twice');
  return input as string[];
}

/** <root>/<format>/<id>, checked to stay two levels below the root whatever the names; throws otherwise. */
export function recordPath(root: string, format: string, id: string): string {
  if (!FORMAT_NAME.test(format) || !RECORD_ID.test(id)) throw new Error('not a recording directory name');
  const p = path.join(root, format, id);
  if (p !== path.resolve(p) || path.dirname(path.dirname(p)) !== root) throw new Error('outside the mount');
  return p;
}

/** For the log: the record id shortened (no name or title ever goes into it). */
export function shortId(id: string): string {
  return `${id.slice(0, 8)}…`;
}
