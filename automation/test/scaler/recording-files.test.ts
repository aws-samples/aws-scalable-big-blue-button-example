// The recording files function (src/handlers/recording-files.ts) on a real temporary directory standing
// for the access point /recordings/unpublished: what it lists, what it removes and what never, links that point out of
// the mount, the budget and its continuation, one failure among many, and what its log and answer may say.
// The wait of one day on the directory's last change, with the real ctime of a directory whose mtime is
// set back (as tar does). The clock NOW lies 100 days after the wall clock, so that a directory's mtime, set to NOW minus
// its age, is later than its real ctime and decides; the ctime test uses the wall clock itself.
// owner-order: 2026-11-10 (recording files on EFS removed after retention)
// owner-order: 2026-11-10 (short wait for recordings Scalelite confirmed deleted)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { FILES_FN_MARGIN_MS, FILES_MAX_BUDGET_MS, recordingFilesSettings, runRecordingFiles } from '../../src/handlers/recording-files.ts';
import type { DeleteAnswer, FilesFs, ListAnswer } from '../../src/handlers/recording-files.ts';
import { DAY_MS } from '../../src/retention.ts';

const NOW = Date.now() + 100 * DAY_MS;
const HOUR = 3_600_000;
const id = (n: number) => `${n.toString(16).padStart(40, '0')}-1762992000000`;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bbb-files-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
let worlds = 0;

/** A fresh mount root and, beside it, a directory outside the mount that must survive everything. */
function world() {
  const base = path.join(scratch, `w${++worlds}`);
  const root = path.join(base, 'unpublished');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(outside, 'keep'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'keep', 'secret.txt'), 'outside the mount');
  fs.mkdirSync(path.join(root, 'presentation'), { recursive: true });
  return { root, outside };
}
const age = (p: string, days: number) => {
  const t = (NOW - days * DAY_MS) / 1000;
  fs.utimesSync(p, t, t);
};
/** A recording directory <root>/<format>/<id> with a few files, `days` (a fraction too) old by its own time. */
function recording(root: string, rid: string, days: number, format = 'presentation', files = 3) {
  const dir = path.join(root, format, rid);
  fs.mkdirSync(path.join(dir, 'presentation', 'slides'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'metadata.xml'), '<recording><meta><meetingName>Quarterly Board Meeting</meetingName></meta></recording>');
  for (let i = 1; i <= files; i++) fs.writeFileSync(path.join(dir, 'presentation', 'slides', `Board-Plan ${i}.png`), 'png');
  age(dir, days);
  return dir;
}
async function call<T>(root: string, event: unknown, opts: { now?: number; remaining?: () => number; fs?: FilesFs } = {}) {
  const logs: string[] = [];
  const answer = await runRecordingFiles(event, opts.remaining ?? (() => 290_000), { root }, { fs: opts.fs ?? fsp, now: () => opts.now ?? NOW, log: (l) => logs.push(l) });
  return { answer: answer as T, logs };
}
const list = (root: string, opts = {}) => call<ListAnswer>(root, { mode: 'list', budgetMs: 60_000 }, opts);
const del = (root: string, ids: string[], opts = {}) => call<DeleteAnswer>(root, { mode: 'delete', ids, budgetMs: 240_000 }, opts);

test('settings: FILES_ROOT required, a /mnt path; nothing else (the wait is the code\'s)', () => {
  assert.throws(() => recordingFilesSettings({}), /FILES_ROOT missing/);
  for (const root of ['/tmp/x', '/mnt/', '/mnt/../etc', '/mnt/a/b', 'mnt/x', '/mnt/X']) assert.throws(() => recordingFilesSettings({ FILES_ROOT: root }), /FILES_ROOT must be/, root);
  assert.deepEqual(recordingFilesSettings({ FILES_ROOT: '/mnt/unpublished', RETENTION_DAYS: '3653' }), { root: '/mnt/unpublished' });
});

test('an event other than list or delete with a budget does nothing at all', async () => {
  const { root } = world();
  const dir = recording(root, id(1), 40);
  for (const event of [{}, null, 'delete', { mode: 'remove', budgetMs: 60_000 }, { mode: 'list' }, { mode: 'list', budgetMs: 999 }, { mode: 'list', budgetMs: FILES_MAX_BUDGET_MS + 1 }, { mode: 'delete', budgetMs: 1.5, ids: [id(1)] }]) {
    await assert.rejects(call(root, event), /nothing done/, JSON.stringify(event));
  }
  for (const ids of [id(1), [id(1), '*'], [`../${id(1)}`], [id(1), id(1)]]) await assert.rejects(del(root, ids as string[]), /must be a list|every id|twice/);
  assert.ok(fs.existsSync(path.join(dir, 'metadata.xml')));
});

test('list: the record ids with an old real directory, oldest first; young ones, links, files and other names are left alone', async () => {
  const { root, outside } = world();
  recording(root, id(1), 35);
  recording(root, id(2), 50, 'video');
  recording(root, id(2), 31);
  recording(root, id(3), 0.9);
  fs.symlinkSync(path.join(outside, 'keep'), path.join(root, 'presentation', id(4)));
  fs.writeFileSync(path.join(root, 'presentation', id(5)), 'a file with a record id as its name');
  fs.mkdirSync(path.join(root, 'presentation', 'lost+found'));
  fs.mkdirSync(path.join(root, 'BadFormat', id(6)), { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'podcast'));
  fs.writeFileSync(path.join(root, 'notes'), 'a file where a format would be');
  const { answer, logs } = await list(root);
  assert.deepEqual(answer, { ids: [id(2), id(1)], more: false, young: 1, skipped: 3 });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^recording files: 2 format\(s\), 2 recording\(s\) unchanged for more than a day, 1 younger, 3 other entr\(ies\) left alone$/);
  // Listing changes nothing.
  assert.ok(fs.existsSync(path.join(root, 'presentation', id(1), 'metadata.xml')) && fs.existsSync(path.join(outside, 'keep', 'secret.txt')));
});

test('list: the budget ends the listing early and says so', async () => {
  const { root } = world();
  for (let i = 0; i < 4; i++) recording(root, id(i), 40 + i);
  let asked = 0;
  // The first reading sets the floor (budget 60 s below 290 s); after two entries the time is below it.
  const { answer } = await list(root, { remaining: () => (asked++ < 3 ? 290_000 : 229_999) });
  assert.equal(answer.more, true);
  assert.equal(answer.ids.length, 2);
});

test('delete: removes exactly the asked real recording directories unchanged for a day, in every format; keeps younger ones; a second run finds them gone', async () => {
  const { root } = world();
  const old = recording(root, id(1), 2);
  const oldVideo = recording(root, id(1), 45, 'video');
  const other = recording(root, id(2), 40);
  const young = recording(root, id(3), 23 / 24);
  const { answer, logs } = await del(root, [id(1), id(3), id(9)]);
  assert.deepEqual(answer, { removed: 1, gone: 1, kept: 1, left: 0, errors: [] });
  assert.ok(!fs.existsSync(old) && !fs.existsSync(oldVideo));
  assert.ok(fs.existsSync(path.join(other, 'metadata.xml')), 'not asked: kept');
  assert.ok(fs.existsSync(path.join(young, 'metadata.xml')), 'too young: kept');
  assert.ok(fs.existsSync(path.join(root, 'presentation')) && fs.existsSync(path.join(root, 'video')), 'the format directories stay');
  assert.match(logs[0], /^recording files: 3 asked, 1 removed, 1 gone already, 1 kept \(young or not a directory\), 0 left for time, 0 error\(s\)$/);
  const again = await del(root, [id(1)]);
  assert.deepEqual(again.answer, { removed: 0, gone: 1, kept: 0, left: 0, errors: [] });
  // The event cannot shorten the wait; two hours later the young one is past it.
  assert.equal((await call<DeleteAnswer>(root, { mode: 'delete', ids: [id(3)], budgetMs: 240_000, waitMs: 0, days: 0 })).answer.kept, 1);
  assert.equal((await del(root, [id(3)], { now: NOW + 2 * HOUR })).answer.removed, 1);
});

test('the wait runs from the last change, ctime included: a directory whose mtime is set back (tar) waits a day from its arrival', async () => {
  const { root } = world();
  const dir = recording(root, id(1), 0);
  const arrived = fs.lstatSync(dir).ctimeMs;
  const back = (Date.now() - 40 * DAY_MS) / 1000;
  fs.utimesSync(dir, back, back);
  assert.ok(fs.lstatSync(dir).mtimeMs < arrived - 39 * DAY_MS, 'the mtime is 40 days back');
  const soon = arrived + 23 * HOUR;
  assert.deepEqual((await list(root, { now: soon })).answer, { ids: [], more: false, young: 1, skipped: 0 });
  assert.deepEqual((await del(root, [id(1)], { now: soon })).answer, { removed: 0, gone: 0, kept: 1, left: 0, errors: [] });
  assert.ok(fs.existsSync(path.join(dir, 'metadata.xml')));
  const later = fs.lstatSync(dir).ctimeMs + DAY_MS + 60_000;
  assert.deepEqual((await list(root, { now: later })).answer.ids, [id(1)]);
  assert.deepEqual((await del(root, [id(1)], { now: later })).answer, { removed: 1, gone: 0, kept: 0, left: 0, errors: [] });
});

test('links are never followed: a record id that is a link out of the mount, a link inside a recording, a format that is a link', async () => {
  const { root, outside } = world();
  // The link itself is old, so that only the check of its kind keeps it (lutimes: the link, not its target).
  fs.symlinkSync(path.join(outside, 'keep'), path.join(root, 'presentation', id(1)));
  const linkTime = (NOW - 40 * DAY_MS) / 1000;
  fs.lutimesSync(path.join(root, 'presentation', id(1)), linkTime, linkTime);
  const dir = recording(root, id(2), 40);
  fs.symlinkSync(path.join(outside, 'keep'), path.join(dir, 'presentation', 'escape'));
  fs.symlinkSync(path.join(outside, 'keep', 'secret.txt'), path.join(dir, 'file-link'));
  age(dir, 40);
  fs.mkdirSync(path.join(outside, 'fmt', id(3)), { recursive: true });
  fs.writeFileSync(path.join(outside, 'fmt', id(3), 'x'), 'x');
  age(path.join(outside, 'fmt', id(3)), 40);
  fs.symlinkSync(path.join(outside, 'fmt'), path.join(root, 'video'));
  const { answer } = await del(root, [id(1), id(2), id(3)]);
  assert.deepEqual(answer, { removed: 1, gone: 1, kept: 1, left: 0, errors: [] });
  assert.ok(fs.lstatSync(path.join(root, 'presentation', id(1))).isSymbolicLink(), 'the link itself is not removed');
  assert.ok(!fs.existsSync(dir), 'the recording with links inside is removed, links unlinked');
  assert.equal(fs.readFileSync(path.join(outside, 'keep', 'secret.txt'), 'utf8'), 'outside the mount');
  assert.ok(fs.existsSync(path.join(outside, 'fmt', id(3), 'x')), 'a format that is a link is never entered');
});

test('the budget: a recording cut off is left for a later run, which finishes it', async () => {
  const { root } = world();
  const dir = recording(root, id(1), 40, 'presentation', 20);
  recording(root, id(2), 41);
  let asked = 0;
  const { answer } = await del(root, [id(1), id(2)], { remaining: () => (asked++ < 8 ? 290_000 : FILES_FN_MARGIN_MS - 1) });
  assert.deepEqual(answer, { removed: 0, gone: 0, kept: 0, left: 2, errors: [] });
  assert.ok(fs.existsSync(dir));
  assert.ok(fs.readdirSync(path.join(dir, 'presentation', 'slides')).length < 20, 'part of it is removed');
  // The removals changed the directory (in a deployment it now waits a day again: its ctime is new).
  const next = await del(root, [id(1), id(2)]);
  assert.deepEqual(next.answer, { removed: 2, gone: 0, kept: 0, left: 0, errors: [] });
});

test('one failure stops nothing else; the answer and the log name only a shortened id and the error code, never a path or file name', async () => {
  const { root } = world();
  const ids = [id(1), id(2), id(3)];
  for (const r of ids) recording(root, r, 40);
  const failing: FilesFs = { ...fsp, unlink: async (p) => (p.includes(id(2)) ? Promise.reject(Object.assign(new Error(`EACCES: permission denied, unlink '${p}'`), { code: 'EACCES' })) : fsp.unlink(p)) };
  const { answer, logs } = await del(root, ids, { fs: failing });
  assert.deepEqual(answer, { removed: 2, gone: 0, kept: 0, left: 0, errors: [`${id(2).slice(0, 8)}…: EACCES`] });
  assert.ok(fs.existsSync(path.join(root, 'presentation', id(2))));
  for (const text of [...logs, JSON.stringify(answer)]) assert.doesNotMatch(text, /Board|Quarterly|slides|metadata|\/presentation\/|unpublished|[0-9a-f]{40}/);
  // An error without a code still counts, as "error".
  const odd: FilesFs = { ...fsp, rmdir: async () => { throw new Error('odd'); } };
  assert.deepEqual((await del(root, [id(2)], { fs: odd })).answer.errors, [`${id(2).slice(0, 8)}…: error`]);
});

test('entries vanishing while it works (Scalelite moving a recording) are no error; other errors are', async () => {
  const { root } = world();
  const dir = recording(root, id(1), 40);
  const enoent = (p: string) => Object.assign(new Error(`ENOENT: no such file or directory, lstat '${p}'`), { code: 'ENOENT' });
  const racing: FilesFs = {
    ...fsp,
    lstat: async (p) => (p.endsWith('metadata.xml') ? Promise.reject(enoent(p)) : fsp.lstat(p)),
    unlink: async (p) => (p.endsWith('Board-Plan 1.png') ? Promise.reject(enoent(p)) : fsp.unlink(p)),
  };
  // metadata.xml "vanished" for lstat but is still there: the directory cannot be removed, which is an error of this id.
  const first = await del(root, [id(1)], { fs: racing });
  assert.deepEqual(first.answer.errors, [`${id(1).slice(0, 8)}…: ENOTEMPTY`]);
  assert.deepEqual((await del(root, [id(1)])).answer, { removed: 1, gone: 0, kept: 0, left: 0, errors: [] });
  assert.ok(!fs.existsSync(dir));
  // A listing that fails below the root is an error of the run (the caller counts it), not a silent empty list.
  const { root: r2 } = world();
  recording(r2, id(2), 40);
  const broken: FilesFs = { ...fsp, readdir: async (p) => (p.endsWith('presentation') ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) : fsp.readdir(p)) };
  await assert.rejects(list(r2, { fs: broken }), /EIO/);
  const lstatFails: FilesFs = { ...fsp, lstat: async (p) => (p.includes(id(2)) ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })) : fsp.lstat(p)) };
  await assert.rejects(list(r2, { fs: lstatFails }), /EIO/);
  assert.deepEqual((await del(r2, [id(2)], { fs: lstatFails })).answer.errors, [`${id(2).slice(0, 8)}…: EIO`]);
  const vanished: FilesFs = { ...fsp, lstat: async (p) => (p.includes(id(2)) ? Promise.reject(enoent(p)) : fsp.lstat(p)) };
  assert.deepEqual((await list(r2, { fs: vanished })).answer.ids, []);
});

// A stage with more entries than one listing's budget covers. Before, every night walked from the
// same first entry and stopped at the budget, so the tail was never examined. In memory: 200,000 recording directories
// (empty, a day old long ago), 1,000 of them of recordings Scalelite deleted, every lstat 0.5 ms on the function's clock,
// a 1 s listing budget: about 2,000 entries a night, so walkStart's bound is 2^ceil(log2(2 × 200,000 / 2,000)) = 256.
// owner-order: 2026-11-16
test('200,000 entries, lstat 0.5 ms, a 1 s budget: every deleted recording\'s directory is removed within 256 nights', async (t) => {
  const root = '/mnt/unpublished';
  const format = `${root}/presentation`;
  const old = NOW - 40 * DAY_MS;
  const live = new Set(Array.from({ length: 200_000 }, (_, i) => id(i * 7919)));
  const all = [...live];
  const deleted = new Set<string>();
  let x = 12345;
  while (deleted.size < 1000) {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    deleted.add(all[x % all.length]);
  }
  let clock = 0;
  const dir = { isDirectory: () => true, isSymbolicLink: () => false, mtimeMs: old, ctimeMs: old };
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const memory: FilesFs = {
    readdir: async (p) => (p === root ? ['presentation'] : p === format ? [...live] : []),
    lstat: async (p) => {
      clock += 0.5;
      if (p === format || live.has(p.slice(format.length + 1))) return dir;
      throw enoent();
    },
    unlink: async () => { throw new Error('nothing to unlink'); },
    rmdir: async (p) => { if (!live.delete(p.slice(format.length + 1))) throw enoent(); },
  };
  const remaining = () => 290_000 - clock;
  let nights = 0;
  let examined = 0;
  while ([...deleted].some((d) => live.has(d)) && nights < 256) {
    const now = NOW + nights * DAY_MS;
    nights++;
    clock = 0;
    const listed = (await call<ListAnswer>(root, { mode: 'list', budgetMs: 1000 }, { now, remaining, fs: memory })).answer;
    examined = Math.max(examined, clock * 2);
    assert.equal(listed.more, true);
    // What the retention run sends back: the ids Scalelite confirms deleted, at most FILES_MAX_PER_RUN.
    const ids = listed.ids.filter((i) => deleted.has(i)).slice(0, 1000);
    clock = 0;
    if (ids.length > 0) assert.equal((await call<DeleteAnswer>(root, { mode: 'delete', ids, budgetMs: 240_000 }, { now, remaining, fs: memory })).answer.removed, ids.length);
  }
  assert.deepEqual([...deleted].filter((d) => live.has(d)), [], `after ${nights} nights`);
  assert.equal(live.size, 200_000 - 1000, 'only the deleted recordings\' directories went');
  assert.ok(examined > 1900 && examined < 2100, `about 2,000 entries a night: ${examined}`);
  t.diagnostic(`BH2-11: every deleted recording's directory removed after ${nights} nights (bound 256)`);
});
