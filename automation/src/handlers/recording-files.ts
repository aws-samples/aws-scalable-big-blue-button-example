import { FORMAT_NAME, dirOld, lastChange, recordPath, recordingDir, requestedIds, selectCandidates, shortId, walkStart } from '../recording-files.ts';
import type { DirEntry, EntryKind } from '../recording-files.ts';
import { RECORD_ID } from '../retention.ts';

/**
 * The recording files function: inside the VPC, with the EFS access point /recordings/unpublished mounted
 * at FILES_ROOT and nothing else. No network path to Scalelite or to any AWS API (its security group allows NFS to EFS
 * only); the retention run calls it twice a night, after its deleteRecordings:
 *
 * - {"mode":"list","budgetMs":n}: the record ids with a recording directory unchanged for more than FILES_WAIT_MS
 *   (src/recording-files.ts selectCandidates), oldest first. Reads only. The walk starts each night at another place of
 *   the sorted entries (walkStart), so a budget that ends it early does not starve the tail.
 * - {"mode":"delete","ids":[...],"budgetMs":n}: the ids Scalelite listed as deleted in this run. Each directory
 *   <root>/<format>/<id> is checked again (form, real directory, unchanged for the wait) and removed entry by entry,
 *   never following a link. The wait is a constant of this code, not of the event or the environment.
 *   shortcut: when the budget ends inside a directory, the removals have changed it (its ctime cannot be put back), so
 *   it waits a day again and is finished a night or two later; measure the time per recording in a proof run before splitting.
 *
 * Every id is its own try: one that fails is counted and the others go on. The log and the answer carry counts and
 * shortened ids, never a path below the id (file names can carry a presentation's title) or an error message (it holds
 * the path); only the error code.
 */

export const RECORDING_FILES_ENV = {
  FILES_ROOT: 'where the access point /recordings/unpublished is mounted (the function\'s file system local mount path, /mnt/...)',
} as const;

/** No step starts with less time left than this in the function (its timeout is 300 s). */
export const FILES_FN_MARGIN_MS = 10_000;
/** The most a caller may grant one call. */
export const FILES_MAX_BUDGET_MS = 280_000;

export interface FilesSettings {
  readonly root: string;
}

export function recordingFilesSettings(env: Readonly<Record<string, string | undefined>>): FilesSettings {
  const missing = Object.keys(RECORDING_FILES_ENV).filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`recording files environment: ${missing.join(', ')} missing`);
  if (!/^\/mnt\/[a-z][a-z0-9-]{0,62}$/.test(env.FILES_ROOT!)) throw new Error('recording files environment: FILES_ROOT must be /mnt/<name>');
  return { root: env.FILES_ROOT! };
}

/** What the function needs of node:fs/promises (tests pass the real module on a temporary directory). */
export interface FilesFs {
  readdir(p: string): Promise<string[]>;
  lstat(p: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean; mtimeMs: number; ctimeMs: number }>;
  unlink(p: string): Promise<void>;
  rmdir(p: string): Promise<void>;
}

export interface FilesDeps {
  readonly fs: FilesFs;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export interface ListAnswer {
  readonly ids: readonly string[];
  readonly more: boolean;
  readonly young: number;
  readonly skipped: number;
}
export interface DeleteAnswer {
  /** Ids whose every recording directory is gone now (it removed at least one). */
  readonly removed: number;
  /** Ids without any recording directory (gone already, or published only). */
  readonly gone: number;
  /** Ids with a directory not old enough (kept), or one that is no real directory (never touched). */
  readonly kept: number;
  /** Ids left for the next run because the budget ended. */
  readonly left: number;
  /** "<short id>: <error code>" per failed id. */
  readonly errors: readonly string[];
}

const code = (e: unknown) => ((e as { code?: unknown })?.code && typeof (e as { code: unknown }).code === 'string' ? (e as { code: string }).code : 'error');
const missing = (e: unknown) => code(e) === 'ENOENT';
const kindOf = (s: { isDirectory(): boolean; isSymbolicLink(): boolean }): EntryKind => (s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'directory' : 'other');

/** The format directories directly under the root: real directories with a plain name, never a link. */
async function formats(fs: FilesFs, root: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await fs.readdir(root)).sort()) {
    if (!FORMAT_NAME.test(name)) continue;
    if (kindOf(await fs.lstat(`${root}/${name}`)) === 'directory') out.push(name);
  }
  return out;
}

/** Removes everything below `dir` (not `dir` itself): links and files are unlinked, directories emptied and removed. */
async function emptyTree(fs: FilesFs, dir: string, out: () => boolean): Promise<'done' | 'partial'> {
  for (const name of await fs.readdir(dir)) {
    if (out()) return 'partial';
    const p = `${dir}/${name}`;
    let kind: EntryKind;
    try {
      kind = kindOf(await fs.lstat(p));
    } catch (e) {
      if (missing(e)) continue;
      throw e;
    }
    try {
      if (kind === 'directory') {
        if ((await emptyTree(fs, p, out)) === 'partial') return 'partial';
        await fs.rmdir(p);
      } else await fs.unlink(p);
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }
  return 'done';
}

export async function runRecordingFiles(event: unknown, remainingMs: () => number, settings: FilesSettings, deps: FilesDeps): Promise<ListAnswer | DeleteAnswer> {
  const e = event as { mode?: unknown; budgetMs?: unknown; ids?: unknown } | null;
  if (e?.mode !== 'list' && e?.mode !== 'delete') throw new Error('recording files: mode must be list or delete; nothing done');
  if (!Number.isInteger(e.budgetMs) || (e.budgetMs as number) < 1000 || (e.budgetMs as number) > FILES_MAX_BUDGET_MS) throw new Error(`recording files: budgetMs must be a whole number from 1000 to ${FILES_MAX_BUDGET_MS}; nothing done`);
  const ids = e.mode === 'delete' ? requestedIds(e.ids) : [];
  const floor = Math.max(FILES_FN_MARGIN_MS, remainingMs() - (e.budgetMs as number));
  const out = () => remainingMs() < floor;
  const { fs, log } = deps;
  const { root } = settings;
  const now = deps.now();
  const formatDirs = await formats(fs, root);

  if (e.mode === 'list') {
    // Every record id name of every format, sorted (name, then format), and examined from
    // tonight's walkStart round to its end, so that a listing the budget cuts off sees another part each night.
    const names: string[] = [];
    let skipped = 0;
    for (const format of formatDirs) {
      for (const name of await fs.readdir(`${root}/${format}`)) {
        if (RECORD_ID.test(name)) names.push(`${name}/${format}`);
        else skipped++;
      }
    }
    names.sort();
    const entries: DirEntry[] = [];
    let more = false;
    const start = walkStart(now, names.length);
    for (let i = 0; i < names.length; i++) {
      if (out()) {
        more = true;
        break;
      }
      const [name, format] = names[(start + i) % names.length].split('/');
      try {
        const s = await fs.lstat(recordPath(root, format, name));
        entries.push({ format, name, kind: kindOf(s), changedMs: lastChange(s) });
      } catch (err) {
        if (!missing(err)) throw err;
      }
    }
    const c = selectCandidates(entries, now);
    const answer = { ids: c.ids, more: more || c.more, young: c.young, skipped: skipped + c.skipped };
    log(`recording files: ${formatDirs.length} format(s), ${answer.ids.length} recording(s) unchanged for more than a day${answer.more ? ' (more for the next run)' : ''}, ${answer.young} younger, ${answer.skipped} other entr(ies) left alone`);
    return answer;
  }

  let removed = 0;
  let gone = 0;
  let kept = 0;
  let left = 0;
  const errors: string[] = [];
  for (const id of ids) {
    if (out()) {
      left++;
      continue;
    }
    try {
      let found = 0;
      let blocked = false;
      let partial = false;
      for (const format of formatDirs) {
        const p = recordPath(root, format, id);
        let s;
        try {
          s = await fs.lstat(p);
        } catch (err) {
          if (missing(err)) continue;
          throw err;
        }
        found++;
        const entry: DirEntry = { format, name: id, kind: kindOf(s), changedMs: lastChange(s) };
        if (!recordingDir(entry) || !dirOld(entry, now)) {
          blocked = true;
          continue;
        }
        if ((await emptyTree(fs, p, out)) === 'partial') {
          partial = true;
          break;
        }
        await fs.rmdir(p);
      }
      if (partial) left++;
      else if (blocked) kept++;
      else if (found === 0) gone++;
      else removed++;
    } catch (err) {
      errors.push(`${shortId(id)}: ${code(err)}`);
    }
  }
  log(`recording files: ${ids.length} asked, ${removed} removed, ${gone} gone already, ${kept} kept (young or not a directory), ${left} left for time, ${errors.length} error(s)${errors.length > 0 ? `: ${errors.slice(0, 5).join(', ')}` : ''}`);
  return { removed, gone, kept, left, errors };
}
