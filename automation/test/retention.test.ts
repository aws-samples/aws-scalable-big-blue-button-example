// Which recordings the retention run deletes (src/retention.ts): a decision table, then properties over
// seeded random lists. Pure, no clock: `now` is a parameter.
// owner-order: 2026-11-10 (recording retention as a scaler mode)
// RecordingsStored, the metric RecordingsStored the operator reads before setting bbb.recordingsDeleted.
// owner-order: 2026-11-15
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DAY_MS, RECORD_ID, recordingsStored, selectExpired } from '../src/retention.ts';
import type { RecordingSummary } from '../src/retention.ts';
import { seeded } from './scaler-world.ts';

const NOW = Date.UTC(2026, 10, 13, 2, 15);
const id = (n: number) => `${createHash('sha1').update(`meeting-${n}`).digest('hex')}-${String(1_700_000_000_000 + n).padStart(13, '0')}`;
const rec = (n: number, endTime: number | undefined, state = 'published', published = state === 'published'): RecordingSummary => ({ id: id(n), state, published, endTime });
const S = { days: 30, maxPerRun: 100 };
const ids = (list: readonly RecordingSummary[]) => list.map((r) => r.id);

test('table: the age counts from the end, in days of 86,400,000 ms, and only strictly older than the period goes', () => {
  const rows: [string, number | undefined, string, boolean][] = [
    // name, endTime, state, deleted
    ['ended 30 days + 1 ms ago', NOW - 30 * DAY_MS - 1, 'published', true],
    ['ended exactly 30 days ago', NOW - 30 * DAY_MS, 'published', false],
    ['ended 30 days - 1 ms ago', NOW - 30 * DAY_MS + 1, 'published', false],
    ['ended 29 days ago', NOW - 29 * DAY_MS, 'published', false],
    ['ended 31 days ago, unpublished', NOW - 31 * DAY_MS, 'unpublished', true],
    ['ended a year ago', NOW - 365 * DAY_MS, 'published', true],
    ['ended 30 seconds ago (30 taken as seconds would delete it)', NOW - 30_000, 'published', false],
    ['ended 31 days ago but still processing', NOW - 31 * DAY_MS, 'processing', false],
    ['ended 31 days ago, processed, not yet imported', NOW - 31 * DAY_MS, 'processed', false],
    ['ended 31 days ago, deleted already', NOW - 31 * DAY_MS, 'deleted', false],
    ['ended 31 days ago, unknown state', NOW - 31 * DAY_MS, '', false],
    ['no end time (Scalelite writes 0)', 0, 'published', false],
    ['end time missing', undefined, 'published', false],
    ['end time negative', -5, 'published', false],
    ['end time in the future (a wrong clock)', NOW + DAY_MS, 'published', false],
    ['end time not a whole number', NOW - 31 * DAY_MS + 0.5, 'published', false],
  ];
  rows.forEach(([name, endTime, state, deleted], n) => {
    const plan = selectExpired([rec(n, endTime, state)], S, NOW);
    assert.equal(plan.toDelete.length === 1, deleted, name);
    assert.equal(plan.held, false, name);
  });
  // A deletable state without a usable time is counted, never deleted; other states are not counted.
  assert.equal(selectExpired([rec(1, 0), rec(2, undefined), rec(3, NOW + 1), rec(4, 0, 'processing')], S, NOW).undated, 3);
  // One day is 86,400,000 ms: retention 1 day keeps a recording that ended 23 hours ago and deletes one of 25 hours.
  const one = selectExpired([rec(1, NOW - 23 * 3_600_000), rec(2, NOW - 25 * 3_600_000)], { days: 1, maxPerRun: 100 }, NOW);
  assert.deepEqual(ids(one.toDelete), [id(2)]);
});

test('table: only IDs of BigBlueButton\'s form, each once', () => {
  const old = NOW - 40 * DAY_MS;
  const bad = ['', 'x', `${id(1)},${id(2)}`, `${id(1)} `, id(1).toUpperCase(), `${id(1).slice(0, 39)}-1700000000001`, `${id(1)}0`, '../x', `${id(1).slice(0, 41)}170000000000`];
  for (const b of bad) {
    assert.ok(!RECORD_ID.test(b), b);
    const plan = selectExpired([{ id: b, state: 'published', published: true, endTime: old }], S, NOW);
    assert.deepEqual([plan.toDelete.length, plan.undated], [0, 1], b);
  }
  const twice = selectExpired([rec(1, old), rec(1, old), rec(2, old)], S, NOW);
  assert.deepEqual(ids(twice.toDelete), [id(1), id(2)].sort());
});

test('table: the cap holds the whole run when more are due; 0 only reports; oldest first otherwise', () => {
  const due = (n: number) => Array.from({ length: n }, (_, i) => rec(i, NOW - (31 + i) * DAY_MS));
  const at = (n: number, maxPerRun: number) => selectExpired(due(n), { days: 30, maxPerRun }, NOW);
  assert.deepEqual([at(100, 100).toDelete.length, at(100, 100).held], [100, false]);
  assert.deepEqual([at(101, 100).toDelete.length, at(101, 100).held, at(101, 100).expired.length], [0, true, 101]);
  assert.deepEqual([at(1, 0).toDelete.length, at(1, 0).held], [0, true]);
  assert.deepEqual([at(0, 0).toDelete.length, at(0, 0).held], [0, false]);
  // Recent ones do not count toward the cap.
  const mixed = selectExpired([...due(3), ...Array.from({ length: 50 }, (_, i) => rec(100 + i, NOW - DAY_MS))], { days: 30, maxPerRun: 3 }, NOW);
  assert.deepEqual([mixed.toDelete.length, mixed.held], [3, false]);
  assert.deepEqual(ids(at(5, 100).toDelete), [4, 3, 2, 1, 0].map(id));
  // Equal end times: by ID, so that two runs choose alike.
  const tie = selectExpired([rec(2, NOW - 40 * DAY_MS), rec(1, NOW - 40 * DAY_MS)], S, NOW);
  assert.deepEqual(ids(tie.toDelete), [id(1), id(2)].sort());
});

test('table: RecordingsStored counts each listed ID once, less the removed ones; 0 for an empty list; unknown, never 0, when the listing was incomplete', () => {
  const list = [rec(1, NOW - 40 * DAY_MS), rec(2, NOW - DAY_MS, 'unpublished'), rec(2, NOW - DAY_MS, 'unpublished'), rec(3, 0)];
  const rows: [string, readonly RecordingSummary[], string[], boolean, number | undefined][] = [
    // name, listed, removed (deleted or gone), listing complete, stored
    ['nothing removed: every distinct ID', list, [], true, 3],
    ['after the deletions: the removed ones do not count', list, [id(1)], true, 2],
    ['all removed: 0', list, [id(1), id(2), id(3)], true, 0],
    ['an empty list: 0', [], [], true, 0],
    ['a removed ID that was not listed changes nothing', list, [id(9)], true, 3],
    ['a slice failed: unknown', list, [], false, undefined],
    ['a slice failed and the rest is empty: unknown, not 0', [], [], false, undefined],
  ];
  for (const [name, listed, removed, complete, stored] of rows) assert.equal(recordingsStored(listed, new Set(removed), complete), stored, name);
});

test('properties over 2,000 random lists: nothing younger than the period, nothing outside the two states, never more than the cap, all due ones when within it', () => {
  const random = seeded(12).next;
  const states = ['published', 'unpublished', 'processing', 'processed', 'deleted'];
  for (let k = 0; k < 2000; k++) {
    const days = 1 + Math.floor(random() * 60);
    const maxPerRun = Math.floor(random() * 20);
    const list = Array.from({ length: Math.floor(random() * 40) }, (_, i) => rec(k * 100 + i, random() < 0.05 ? 0 : NOW - Math.floor(random() * 2 * days * DAY_MS), states[Math.floor(random() * states.length)]));
    const plan = selectExpired(list, { days, maxPerRun }, NOW);
    for (const r of plan.toDelete) {
      assert.ok(NOW - r.endTime! > days * DAY_MS, 'younger than the period');
      assert.ok(r.state === 'published' || r.state === 'unpublished', r.state);
    }
    assert.ok(plan.toDelete.length <= maxPerRun);
    const due = new Set(list.filter((r) => (r.state === 'published' || r.state === 'unpublished') && r.endTime! > 0 && NOW - r.endTime! > days * DAY_MS).map((r) => r.id));
    assert.equal(plan.expired.length, due.size);
    assert.equal(plan.held, due.size > maxPerRun);
    if (!plan.held) assert.deepEqual(new Set(ids(plan.toDelete)), due);
    // A second run on what is left deletes nothing more.
    const after = list.filter((r) => !plan.toDelete.some((d) => d.id === r.id));
    assert.equal(plan.held || selectExpired(after, { days, maxPerRun }, NOW).toDelete.length === 0, true);
  }
});
