// recording.offHost (landing S1-06d): the scaler keeps a drained host until the hand-off holds every recording of it
// (ready/, queued/ or done/ of the access point /handoff), or recordingHoldMin after it became empty. The rows below
// are decide() alone; the simulation "host goes before processing ends" is in test/scaler/scaler-sim.test.ts.
// owner-order: 2026-11-24 (S1 plan as landings, S1-06d)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, HANDOFF_SLOW_MIN } from '../src/decide.ts';
import type { Action, Observation, ScalerParams } from '../src/scaler-types.ts';
import { recordEntry, TAG_VALUE_MAX } from '../src/scaler-types.ts';
import { active, apply, cordoned, HOUR, meeting, metrics, MIN, observe, params, steps, T0 } from './scaler-world.ts';

const HOLD = 60;
const P = params({ recordingHoldMin: HOLD });
const K1 = 'aaaaaaa1';
const K2 = 'bbbbbbb2';
/** A cordoned host without meetings, empty since `idleMin` minutes, with record keys in its tag; each carries the
 *  minute its meeting ended, when the host became empty (landing S1-06e). */
const drained = (idleMin: number, keys: string[], handedOff?: string[]) =>
  cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - idleMin * MIN, ...(keys.length ? { recordings: keys.map((k) => recordEntry(k, T0 - idleMin * MIN)) } : {}) }, handedOff ? { handedOff } : {});
const ended = (k: string, min: number) => recordEntry(k, T0 - min * MIN);
const release: Action[] = [{ kind: 'Disable', slot: 'g1-1' }, { kind: 'SetDesired', slot: 'g1-1', desired: 0 }];

interface Row { name: string; o: Observation; p?: ScalerParams; want: Action[]; pending?: number | 'absent'; expired?: number | 'absent' }
const rows: Row[] = [
  { name: 'a key not yet handed off holds the host after quietMin', o: observe([drained(10, [K1], []), active('g1-2', 'b')]), want: [], pending: 1, expired: 0 },
  { name: 'the hand-off holds the key: the host goes, its tag with it', o: observe([drained(10, [K1], [K1]), active('g1-2', 'b')]),
    want: [...release, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, drainSince: null, recordings: null } }], pending: 0, expired: 0 },
  { name: 'handed off, but quietMin not over: the host stays and only the tag shrinks', o: observe([drained(9, [K1, K2], [K1]), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: [ended(K2, 9)] } }], pending: 1, expired: 0 },
  { name: 'the hand-off unknown: every key pending, PendingHandoffs left out', o: observe([drained(30, [K1]), active('g1-2', 'b')]), want: [], pending: 'absent', expired: 0 },
  { name: 'recordingHoldMin over with a key pending: the key leaves, the host goes, HandoffHoldExpired 1', o: observe([drained(HOLD, [K1], []), active('g1-2', 'b')]),
    want: [...release, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, drainSince: null, recordings: null } }], pending: 0, expired: 1 },
  { name: 'the hold of a key counts from its meeting\'s end: one minute before it, the host stays', o: observe([drained(HOLD - 1, [K1], []), active('g1-2', 'b')]), want: [], pending: 1, expired: 0 },
  { name: 'a meeting seen ended for the first time: its key gets this minute', o: observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - MIN, recordings: [K1] }, { handedOff: [] }), active('g1-2', 'b')]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: [recordEntry(K1, T0)] } }], pending: 1, expired: 0 },
  { name: 'a running meeting\'s key has no end, even with one in the tag', o: observe([active('g1-1', 'a', [meeting('m1', 5, { recordKey: K1 })], { tags: { startedAt: T0 - HOUR, recordings: [ended(K1, 5)] }, handedOff: [] })]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: [K1] } }], pending: 1, expired: 0 },
  { name: 'a serving host: an ended key past the hold leaves the tag (HandoffHoldExpired 1), the running meeting\'s key stays', o: observe([active('g1-1', 'a', [meeting('m2', 5, { recordKey: K2 })], { tags: { startedAt: T0 - 3 * HOUR, recordings: [ended(K1, HOLD + 30), K2] }, handedOff: [] })]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: [K2] } }], pending: 1, expired: 1 },
  { name: 'a recordable meeting puts its key into the tag; one that is not recordable does not', o: observe([active('g1-1', 'a', [meeting('m1', 5, { recordKey: K1 }), meeting('m2', 5)])]),
    want: [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: [K1] } }], pending: 'absent', expired: 0 },
  { name: 'without recording.offHost a recordings tag holds nothing, and the release clears it', o: observe([drained(10, [K1], []), active('g1-2', 'b')]), p: params(),
    want: [...release, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null, drainSince: null, recordings: null } }], pending: 'absent', expired: 'absent' },
];

for (const row of rows) {
  test(row.name, () => {
    const p = row.p ?? P;
    const got = decide(row.o, p, T0);
    assert.deepEqual(steps(got), row.want);
    const m = metrics(got);
    if (row.pending !== undefined) assert.equal(m.PendingHandoffs, row.pending === 'absent' ? undefined : row.pending);
    if (row.expired !== undefined) assert.equal(m.HandoffHoldExpired, row.expired === 'absent' ? undefined : row.expired);
    // Idempotent: on the state its own steps make, only the metrics.
    assert.deepEqual(steps(decide(apply(row.o, got), p, T0)), []);
  });
}

test('a host in its termination hook with a key pending gets heartbeats, and CONTINUE only once it is handed off or the hold is over', () => {
  const waiting = (idleMin: number, handedOff: string[]) => active('g1-1', 'a', [], {
    instance: { id: 'i-g1-1', lifecycle: 'Terminating:Wait' }, targetHealthy: false, server: { state: 'cordoned', online: true, load: 0 }, handedOff,
    tags: { startedAt: T0 - 5 * HOUR, drainSince: T0 - HOUR, idleSince: T0 - idleMin * MIN, heartbeatAt: T0 - 5 * MIN, recordings: [K1] },
  });
  const held = steps(decide(observe([waiting(20, []), active('g1-2', 'b')]), P, T0));
  assert.ok(held.every((a) => a.kind !== 'CompleteHook'), JSON.stringify(held));
  const done = decide(observe([waiting(20, [K1]), active('g1-2', 'b')]), P, T0);
  assert.ok(steps(done).some((a) => a.kind === 'CompleteHook'));
  assert.equal(metrics(done).HandoffHoldExpired, 0);
  const over = decide(observe([waiting(HOLD, []), active('g1-2', 'b')]), P, T0);
  assert.ok(steps(over).some((a) => a.kind === 'CompleteHook'));
  assert.equal(metrics(over).HandoffHoldExpired, 1);
});

test('a host gone (marked BROKEN) with a key pending counts as released before its hand-off', () => {
  const gone = active('g1-1', 'a', [], { server: { state: 'enabled', online: false, load: 0 }, bbb: undefined, targetHealthy: false, handedOff: [], tags: { startedAt: T0 - 5 * HOUR, offlineSince: T0 - HOUR, recordings: [K1] } });
  const got = decide(observe([gone, active('g1-2', 'b'), active('g1-3', 'a')]), P, T0);
  assert.ok(steps(got).some((a) => a.kind === 'MarkBroken'));
  assert.equal(metrics(got).HandoffHoldExpired, 1);
});

const hex = (n: number) => n.toString(16).padStart(8, '0');

test('more recordable meetings at once than the tag holds: the first 28 keys, sorted, 251 characters (AWS: 256 at most)', () => {
  const keys = Array.from({ length: 32 }, (_, n) => hex(n));
  const got = steps(decide(observe([active('g1-1', 'a', keys.map((k, n) => meeting(`m${n}`, 1, { recordKey: k })).reverse())]), P, T0));
  assert.deepEqual(got, [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: keys.slice(0, 28) } }]);
  assert.equal(keys.slice(0, 28).join(',').length, 251);
  // The 4 that do not fit leave unanswered: the host counts in HandoffHoldExpired (landing S1-06f).
  assert.equal(metrics(decide(observe([active('g1-1', 'a', keys.map((k, n) => meeting(`m${n}`, 1, { recordKey: k })))]), P, T0)).HandoffHoldExpired, 1);
  assert.equal(metrics(decide(observe([active('g1-1', 'a', keys.slice(0, 28).map((k, n) => meeting(`m${n}`, 1, { recordKey: k })))]), P, T0)).HandoffHoldExpired, 0);
  assert.equal(TAG_VALUE_MAX, 256);
});

test('ended keys carry their minute: the tag holds the oldest 17 of them, never above 256 characters (mutant V04 of S1-06d-verify)', () => {
  const tags = Array.from({ length: 30 }, (_, n) => ended(hex(n), 30 - n));
  const got = steps(decide(observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - MIN, recordings: tags }, { handedOff: [] }), active('g1-2', 'b')]), P, T0));
  const kept = (got[0] as unknown as { tags: { recordings: string[] } }).tags.recordings;
  assert.deepEqual(kept, tags.slice(0, 17));
  // The other 13 drop at once, before their hold: counted, no longer silent (S1-06e-verify, bad news 1).
  assert.equal(metrics(decide(observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - MIN, recordings: tags }, { handedOff: [] }), active('g1-2', 'b')]), P, T0)).HandoffHoldExpired, 1);
  assert.ok(kept.join(',').length <= TAG_VALUE_MAX && [...kept, tags[17]].join(',').length > TAG_VALUE_MAX, `${kept.join(',').length} characters`);
});

test('28 keys of meetings long over that the hand-off never got leave the tag, so a new recordable meeting gets its key (S1-06d-verify finding 3)', () => {
  const stale = Array.from({ length: 28 }, (_, n) => ended(hex(n), HOLD + 5 + n));
  const host = active('g1-1', 'a', [meeting('live', 5, { recordKey: 'ffffffff' })], { tags: { startedAt: T0 - 10 * HOUR, recordings: stale }, handedOff: [] });
  const got = decide(observe([host]), P, T0);
  assert.deepEqual(steps(got), [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: ['ffffffff'] } }]);
  assert.equal(metrics(got).HandoffHoldExpired, 1);
  assert.equal(metrics(got).PendingHandoffs, 1);
  assert.deepEqual(steps(decide(apply(observe([host]), got), P, T0)), []);
});

test('a host that does not answer stamps no end on its keys; an end it carries still runs out', () => {
  const quiet = (recordings: string[]) => active('g1-1', 'a', [], { bbb: undefined, server: { state: 'enabled', online: true, load: 3 }, tags: { startedAt: T0 - 3 * HOUR, recordings }, handedOff: [] });
  const tagged = (o: Observation) => steps(decide(o, P, T0)).filter((a) => a.kind === 'Tag' && 'recordings' in a.tags);
  assert.deepEqual(tagged(observe([quiet([K1]), active('g1-2', 'b')])), []);
  assert.deepEqual(tagged(observe([quiet([K1, ended(K2, HOLD)]), active('g1-2', 'b')])), [{ kind: 'Tag', slot: 'g1-1', tags: { recordings: [K1] } }]);
});

// Landing S1-06g (S1-06f2-verify, bad news 2 and 3): the overflow at its edge, a host counted once, and its log line.
const running = (slot: string, az: 'a' | 'b', keys: string[]) => active(slot, az, keys.map((k, n) => meeting(`${slot}-m${n}`, 1, { recordKey: k })), { handedOff: [] });
const drainedWith = (recordings: string[]) => cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - MIN, recordings }, { handedOff: [] });

test('one running key too many (29) counts the host, 28 do not (mutant M02 of S1-06f2-verify)', () => {
  const keys = Array.from({ length: 29 }, (_, n) => hex(n));
  assert.equal(metrics(decide(observe([running('g1-1', 'a', keys)]), P, T0)).HandoffHoldExpired, 1);
  assert.equal(metrics(decide(observe([running('g1-1', 'a', keys.slice(0, 28))]), P, T0)).HandoffHoldExpired, 0);
});

test('one ended key too many (18) counts the host, 17 do not: the edge is what fits the tag, not 28 keys (mutant M03)', () => {
  for (const n of [17, 18]) {
    const tags = Array.from({ length: n }, (_, i) => ended(hex(i), 30 - i));
    const got = decide(observe([drainedWith(tags), active('g1-2', 'b')]), P, T0);
    assert.equal(metrics(got).HandoffHoldExpired, n - 17, `${n} ended keys`);
  }
});

test('a hold that ran out and an overflow on one host count it once (mutant M04)', () => {
  const stale = Array.from({ length: 10 }, (_, n) => ended(hex(100 + n), HOLD + 5 + n));
  const fresh = Array.from({ length: 18 }, (_, n) => ended(hex(n), 30 - n));
  const got = decide(observe([drainedWith([...stale, ...fresh]), active('g1-2', 'b')]), P, T0);
  assert.equal(metrics(got).HandoffHoldExpired, 1);
});

test('every run that counts hosts in HandoffHoldExpired names their slots in one log line; a run that counts none, none', () => {
  const lines = (o: Observation) => {
    const got: string[] = [];
    decide(o, P, T0, (l) => got.push(l));
    return got.filter((l) => l.startsWith('HandoffHoldExpired'));
  };
  const keys = Array.from({ length: 29 }, (_, n) => hex(n));
  let o = observe([running('g1-1', 'a', keys), running('g1-2', 'b', keys.slice(0, 28)), running('g1-3', 'a', keys.map((k) => `f${k.slice(1)}`))]);
  // The tag of a host that stays full is written once; the line comes in each run all the same.
  for (let run = 0; run < 3; run++) {
    assert.deepEqual(lines(o), ['HandoffHoldExpired: g1-1, g1-3 (a record key left the tag, or its host went, before its hand-off)'], `run ${run}`);
    o = apply(o, decide(o, P, T0));
  }
  assert.deepEqual(lines(observe([running('g1-1', 'a', keys.slice(0, 28))])), []);
  // One host counted is a line too (mutant K09 of S1-06g).
  assert.deepEqual(lines(observe([running('g1-1', 'a', keys)])), ['HandoffHoldExpired: g1-1 (a record key left the tag, or its host went, before its hand-off)']);
});

// Landing S1-06j (REC-1, recommendation on recording_norecord): HandoffSlow counts the record keys whose meeting ended
// HANDOFF_SLOW_MIN or more ago and that the hand-off does not hold yet (ready/, queued/, done/ or norecord/, which the
// hand-off files function answers alike as handed off).
const slowOf = (o: Observation, at = T0, p: ScalerParams = P) => metrics(decide(o, p, at)).HandoffSlow;
const SEC = 1000;

test('HandoffSlow: a key not handed off counts from 10 minutes after its meeting\'s end: 9:59 no, 10:00 and 10:01 yes', () => {
  const o = observe([drainedWith([ended(K1, 10)]), active('g1-2', 'b')]);
  assert.equal(HANDOFF_SLOW_MIN, 10);
  assert.equal(slowOf(o, T0 - SEC), 0);
  assert.equal(slowOf(o, T0), 1);
  assert.equal(slowOf(o, T0 + SEC), 1);
  // The same edge on a serving host: an ended key beside a running meeting.
  const serving = observe([active('g1-1', 'a', [meeting('m2', 5, { recordKey: K2 })], { tags: { startedAt: T0 - 3 * HOUR, recordings: [ended(K1, 10), K2] }, handedOff: [] })]);
  assert.equal(slowOf(serving, T0 - SEC), 0);
  assert.equal(slowOf(serving, T0 + SEC), 1);
});

test('HandoffSlow: several keys on several hosts each count; a key handed off (also by its norecord marker) and a running meeting\'s key do not', () => {
  const k = (n: number) => hex(200 + n);
  const o = observe([
    drainedWith([ended(k(1), 11), ended(k(2), 25), ended(k(3), 40), ended(k(4), 9)]),
    active('g1-2', 'b', [meeting('live', 5, { recordKey: k(5) })], { tags: { startedAt: T0 - 3 * HOUR, recordings: [ended(k(6), 30), ended(k(7), 12), k(5)] }, handedOff: [k(7)] }),
    active('g1-3', 'a', [], { tags: { startedAt: T0 - 3 * HOUR, recordings: [ended(k(8), 50)] }, handedOff: [k(8)] }),
  ]);
  assert.equal(slowOf(o), 4); // k1, k2, k3 on g1-1 and k6 on g1-2
  assert.equal(metrics(decide(o, P, T0)).PendingHandoffs, 6); // and k4, k5 (not yet slow)
  // A running meeting's key never counts, even with an old end in the tag (the meeting was seen ended, then again running).
  assert.equal(slowOf(observe([active('g1-1', 'a', [meeting('m1', 5, { recordKey: K1 })], { tags: { startedAt: T0 - HOUR, recordings: [ended(K1, 30)] }, handedOff: [] })])), 0);
  // Every key handed off: 0, written (not left out).
  assert.equal(slowOf(observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - MIN, recordings: [ended(K1, 30), ended(K2, 20)] }, { handedOff: [K1, K2] }), active('g1-2', 'b')])), 0);
});

test('HandoffSlow: past recording.handoffHoldMin a key counts in HandoffHoldExpired, not here; a host that does not answer still counts its stamped keys', () => {
  const got = decide(observe([drainedWith([ended(K1, HOLD), ended(K2, HOLD - 1)]), active('g1-2', 'b')]), P, T0);
  assert.equal(metrics(got).HandoffSlow, 1);
  assert.equal(metrics(got).HandoffHoldExpired, 1);
  const quiet = active('g1-1', 'a', [], { bbb: undefined, server: { state: 'enabled', online: true, load: 3 }, tags: { startedAt: T0 - 3 * HOUR, recordings: [ended(K1, 15), K2] }, handedOff: [] });
  assert.equal(slowOf(observe([quiet, active('g1-2', 'b')])), 1);
  // With the smallest hold the schema allows (10), a key leaves the tag at 10 minutes: HandoffSlow never counts it.
  const p10 = params({ recordingHoldMin: 10 });
  const o = observe([drainedWith([ended(K1, 10)]), active('g1-2', 'b')]);
  assert.deepEqual([slowOf(o, T0, p10), metrics(decide(o, p10, T0)).HandoffHoldExpired], [0, 1]);
});

test('HandoffSlow is left out while the hand-off is unknown for a slot with keys, and without recording.offHost', () => {
  assert.equal(slowOf(observe([cordoned('g1-1', 'a', [], { drainSince: T0 - 2 * HOUR, idleSince: T0 - MIN, recordings: [ended(K1, 30)] }), active('g1-2', 'b')])), undefined);
  assert.equal(slowOf(observe([drainedWith([ended(K1, 30)]), active('g1-2', 'b')]), T0, params()), undefined);
  // No keys anywhere: 0, so that the alarm sees a data point each run.
  assert.equal(slowOf(observe([active('g1-1', 'a'), active('g1-2', 'b')])), 0);
});

test('HandoffSlow: each run that counts a key names its slot and key in one log line; a run that counts none, none', () => {
  const lines = (o: Observation) => {
    const got: string[] = [];
    decide(o, P, T0, (l) => got.push(l));
    return got.filter((l) => l.startsWith('HandoffSlow'));
  };
  const o = observe([drainedWith([ended(K1, 12), ended(K2, 3)]), active('g1-2', 'b', [], { tags: { startedAt: T0 - 3 * HOUR, recordings: [ended(K2, 20)] }, handedOff: [] })]);
  assert.deepEqual(lines(o), [`HandoffSlow: g1-1 ${K1}, g1-2 ${K2} (ended 10 minutes ago or more, not in the hand-off)`]);
  assert.deepEqual(lines(observe([drainedWith([ended(K1, 9)]), active('g1-2', 'b')])), []);
  // One key counted is a line too (mutant A10 of S1-06j).
  assert.deepEqual(lines(observe([drainedWith([ended(K1, 12)]), active('g1-2', 'b')])), [`HandoffSlow: g1-1 ${K1} (ended 10 minutes ago or more, not in the hand-off)`]);
});
