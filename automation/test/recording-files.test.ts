// Which recording directories the recording files function may remove (src/recording-files.ts), against
// tables: the names of both levels, links, the wait by the directory's last change (mtime and ctime), the
// cap and its order, Scalelite's confirmation, the delete request's ids and the path guard.
// owner-order: 2026-11-10 (recording files on EFS removed after retention)
// owner-order: 2026-11-10 (short wait for recordings Scalelite confirmed deleted)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmDeleted, dirOld, FILES_LIST_MAX, FILES_MAX_PER_RUN, FILES_WAIT_MS, lastChange, recordingDir, recordPath, requestedIds, selectCandidates, shortId, walkStart } from '../src/recording-files.ts';
import type { DirEntry } from '../src/recording-files.ts';
import { DAY_MS } from '../src/retention.ts';

const NOW = Date.UTC(2026, 10, 13, 2, 15);
const ID = `${'a'.repeat(40)}-1762992000000`;
const id = (n: number) => `${n.toString(16).padStart(40, '0')}-1762992000000`;
const HOUR = 3_600_000;
const entry = (over: Partial<DirEntry> = {}): DirEntry => ({ format: 'presentation', name: ID, kind: 'directory', changedMs: NOW - 31 * DAY_MS, ...over });

test('a recording directory: a plain format name, exactly a record id, a real directory', () => {
  const table: [Partial<DirEntry>, boolean][] = [
    [{}, true],
    [{ format: 'video' }, true],
    [{ format: 'screenshare' }, true],
    [{ format: 'my_format-2' }, true],
    [{ kind: 'symlink' }, false],
    [{ kind: 'other' }, false],
    [{ format: '..' }, false],
    [{ format: '.trash' }, false],
    [{ format: 'Presentation' }, false],
    [{ format: '' }, false],
    [{ format: 'a/b' }, false],
    [{ format: `p${'x'.repeat(64)}` }, false],
    [{ name: '..' }, false],
    [{ name: '*' }, false],
    [{ name: `${ID}\n` }, false],
    [{ name: `${ID}/` }, false],
    [{ name: `../${ID}` }, false],
    [{ name: `/${ID}` }, false],
    [{ name: ID.toUpperCase() }, false],
    [{ name: ID.slice(1) }, false],
    [{ name: `${ID}0` }, false],
    [{ name: `${ID.slice(0, 40)}_1762992000000` }, false],
    [{ name: `${ID}.tar` }, false],
    [{ name: `x${ID}` }, false],
  ];
  for (const [over, want] of table) assert.equal(recordingDir(entry(over)), want, JSON.stringify(over));
});

test('old: unchanged for strictly more than one day (FILES_WAIT_MS, in milliseconds), whatever the retention period', () => {
  assert.equal(FILES_WAIT_MS, 86_400_000);
  const table: [number, boolean][] = [
    [NOW - 40 * DAY_MS, true],
    [NOW - 2 * DAY_MS, true],
    [NOW - 25 * HOUR, true],
    [NOW - DAY_MS - 1, true],
    [NOW - DAY_MS, false],
    [NOW - 23 * HOUR, false],
    [NOW - 86_401, false],
    [NOW - 30 * 1000, false],
    [NOW - 2, false],
    [NOW, false],
    [NOW + DAY_MS, false],
    [0, false],
    [-5, false],
    [Number.NaN, false],
    [Number.POSITIVE_INFINITY, false],
  ];
  for (const [changedMs, want] of table) assert.equal(dirOld(entry({ changedMs }), NOW), want, `${(NOW - changedMs) / HOUR} h`);
});

test('the last change is the later of mtime and ctime: an mtime set back by tar does not make a fresh directory old', () => {
  const table: [number, number, number][] = [
    [NOW - 40 * DAY_MS, NOW - HOUR, NOW - HOUR],
    [NOW - HOUR, NOW - 40 * DAY_MS, NOW - HOUR],
    [NOW - 3 * DAY_MS, NOW - 3 * DAY_MS, NOW - 3 * DAY_MS],
  ];
  for (const [mtimeMs, ctimeMs, want] of table) assert.equal(lastChange({ mtimeMs, ctimeMs }), want);
  assert.ok(Number.isNaN(lastChange({ mtimeMs: Number.NaN, ctimeMs: NOW - 3 * DAY_MS })));
  assert.equal(dirOld(entry({ changedMs: lastChange({ mtimeMs: NOW - 40 * DAY_MS, ctimeMs: NOW - HOUR }) }), NOW), false);
});

test('candidates: record ids with an old real directory, oldest first by their oldest directory, each once; the rest counted', () => {
  const c = selectCandidates([
    entry({ name: id(3), changedMs: NOW - 40 * DAY_MS }),
    entry({ name: id(1), changedMs: NOW - 35 * DAY_MS }),
    entry({ name: id(1), format: 'video', changedMs: NOW - 50 * DAY_MS }),
    entry({ name: id(2), changedMs: NOW - 40 * DAY_MS }),
    entry({ name: id(7), changedMs: NOW - 2 * DAY_MS }),
    entry({ name: id(4), changedMs: NOW - 20 * HOUR }),
    entry({ name: id(5), kind: 'symlink', changedMs: NOW - 90 * DAY_MS }),
    entry({ name: 'notes.txt', kind: 'other' }),
    entry({ name: id(6), format: 'BAD' }),
  ], NOW);
  assert.deepEqual(c, { ids: [id(1), id(2), id(3), id(7)], more: false, young: 1, skipped: 3 });
  assert.deepEqual(selectCandidates([], NOW), { ids: [], more: false, young: 0, skipped: 0 });
});

test('the cap: at most max ids, the oldest, and "more"; the default is FILES_LIST_MAX', () => {
  const many = Array.from({ length: 12 }, (_, i) => entry({ name: id(i), changedMs: NOW - (2 + i) * DAY_MS }));
  const c = selectCandidates(many, NOW, 5);
  assert.deepEqual(c.ids, [id(11), id(10), id(9), id(8), id(7)]);
  assert.equal(c.more, true);
  assert.equal(selectCandidates(many, NOW, 12).more, false);
  const huge = Array.from({ length: FILES_LIST_MAX + 1 }, (_, i) => entry({ name: id(i), changedMs: NOW - 2 * DAY_MS - i }));
  const d = selectCandidates(huge, NOW);
  assert.deepEqual([d.ids.length, d.more, d.ids[0]], [FILES_LIST_MAX, true, id(FILES_LIST_MAX)]);
  assert.deepEqual([FILES_LIST_MAX, FILES_MAX_PER_RUN], [50_000, 1000]);
});

test('Scalelite\'s confirmation: exactly this record id, state deleted, and an end, when given, more than the wait ago', () => {
  const r = (over: object = {}) => [{ id: ID, state: 'deleted', published: false, endTime: NOW - 31 * DAY_MS, ...over }];
  const table: [ReturnType<typeof r> | [], string, boolean][] = [
    [r(), ID, true],
    [r({ endTime: 0 }), ID, true],
    [r({ endTime: undefined }), ID, true],
    [r({ endTime: NOW - 2 * DAY_MS }), ID, true],
    [r({ endTime: NOW - DAY_MS - 1 }), ID, true],
    [r({ endTime: NOW - DAY_MS }), ID, false],
    [r({ endTime: NOW - 23 * HOUR }), ID, false],
    [r({ endTime: NOW + DAY_MS }), ID, false],
    [r({ endTime: -1 }), ID, false],
    [r({ endTime: 1.5 }), ID, false],
    [r({ state: 'unpublished' }), ID, false],
    [r({ state: 'published' }), ID, false],
    [r({ state: 'processing' }), ID, false],
    [r({ id: id(7) }), ID, false],
    [r({ id: `${ID}x` }), ID, false],
    [[], ID, false],
    [r({ id: 'x' }), 'x', false],
  ];
  for (const [listed, which, want] of table) assert.equal(confirmDeleted(listed, which, NOW), want, JSON.stringify([listed, which]));
});

test('a delete request: a list of distinct record ids, at most FILES_MAX_PER_RUN; anything else refuses the whole request', () => {
  assert.deepEqual(requestedIds([ID, id(1)]), [ID, id(1)]);
  assert.deepEqual(requestedIds([]), []);
  for (const [input, why] of [
    [ID, /must be a list/], [{ 0: ID }, /must be a list/], [null, /must be a list/],
    [[ID, '*'], /every id/], [[`../${ID}`], /every id/], [['/etc'], /every id/], [[`${ID}/..`], /every id/], [[7], /every id/], [[''], /every id/],
    [[ID, ID], /twice/],
    [Array.from({ length: FILES_MAX_PER_RUN + 1 }, (_, i) => id(i)), /at most 1000/],
  ] as const) assert.throws(() => requestedIds(input), why, JSON.stringify(input).slice(0, 80));
  assert.equal(requestedIds(Array.from({ length: FILES_MAX_PER_RUN }, (_, i) => id(i))).length, FILES_MAX_PER_RUN);
});

test('the path: two levels below the root, whatever the names; the shortened id for the log', () => {
  assert.equal(recordPath('/mnt/unpublished', 'presentation', ID), `/mnt/unpublished/presentation/${ID}`);
  for (const [format, name] of [['..', ID], ['presentation', '..'], ['presentation', `../../${ID}`], ['/etc', ID], ['presentation', `/${ID}`], ['.', ID], ['presentation', `${ID}/x`]]) {
    assert.throws(() => recordPath('/mnt/unpublished', format, name), /not a recording directory name/, `${format} ${name}`);
  }
  for (const root of ['/mnt/unpublished/', '/mnt/../unpublished', 'mnt/unpublished']) assert.throws(() => recordPath(root, 'presentation', ID), /outside the mount/, root);
  assert.equal(shortId(ID), 'aaaaaaaa…');
});

// The listing's start moves each night; over any 2^k nights in a row one start falls into each
// k-th part of the list, so no two starts are more than 2n / 2^k apart.
// owner-order: 2026-11-16
test('walkStart: inside the list, the same all day, one start in each 2^k-th part over any 2^k nights in a row', () => {
  assert.deepEqual([walkStart(0, 1000), walkStart(DAY_MS, 1000), walkStart(2 * DAY_MS, 1000), walkStart(3 * DAY_MS, 1000)], [0, 500, 250, 750]);
  assert.equal(walkStart(NOW, 0), 0);
  assert.equal(walkStart(NOW, 1), 0);
  assert.equal(walkStart(NOW, 200_000), walkStart(NOW - (NOW % DAY_MS) + DAY_MS - 1, 200_000));
  const n = 2 ** 20;
  for (const k of [1, 4, 8]) {
    for (const first of [0, 20_405, 20_408, 65_535]) {
      const parts = Array.from({ length: 2 ** k }, (_, d) => Math.floor((walkStart((first + d) * DAY_MS, n) * 2 ** k) / n)).sort((a, b) => a - b);
      assert.deepEqual(parts, Array.from({ length: 2 ** k }, (_, j) => j), `k ${k}, from day ${first}`);
      for (let d = 0; d < 2 ** k; d++) assert.ok(walkStart((first + d) * DAY_MS, n) < n);
    }
  }
});
