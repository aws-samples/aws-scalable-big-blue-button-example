// L2c part 3: SCALE-2's sentinel verdict, the scaler values of the target, FAIL-1's guards and verdict, MAIL-1's
// verdict from SES metrics, and the --allow switch. Pure functions and one CLI usage call; no AWS, no browser.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { afterRoom, type FailDeps, failureCheck, type Host, isOwn, isOwnBeforeEnd, judgeFail1, pickSlotInstance, placedOn, serves, slotOf } from '../src/checks/failure.ts';
import type { Meeting } from '../src/core/bbb-api.ts';
import { judgeMail } from '../src/checks/mail.ts';
import { judgeScaleIn, type SampleRecord, scaleOut, scalingLimits, servingInstances, type StageReading } from '../src/load/plan.ts';

const ACCOUNT = '123456789012';
const reading = (min: number, hosts: number, inRoom: number): StageReading => ({ t: min * 60_000, hosts, participants: { 'loadtest-01': inRoom } });
const sample = (min: number, name: string, sound: number, video: number): SampleRecord => ({ t: min * 60_000, name, room: 'loadtest-01', task: 0, inAudioWithSound: sound, inVideoRising: video } as unknown as SampleRecord);
const sentinels = [{ name: 's0', role: 'moderator', joined: true }, { name: 's1', role: 'viewer', joined: true }, { name: 's2', role: 'viewer', joined: true }];
const base = { room: 'loadtest-01', minHosts: 1, viewerVideoPageSize: 5, sentinels };
const good = (min: number) => sentinels.map((s) => sample(min, s.name, 2, 2));

// owner-order: 2026-11-19 (L2c part 3: SCALE-1/2, FAIL-1, MAIL-1, offline until the review)
test('SCALE-2: sentinels keep sound and picture while the hosts come down to minHosts', () => {
  const readings = [reading(0, 3, 3), reading(1, 2, 3), reading(2, 1, 3), reading(3, 1, 3)];
  const ok = judgeScaleIn({ ...base, readings, samples: [...good(1), ...good(2)] });
  assert.equal(ok?.pass, true);
  assert.equal(ok?.value, '3 -> 1 hosts in 2 min; 6 of 6 sentinel samples with sound and picture');
  // Nothing to release: no verdict.
  assert.equal(judgeScaleIn({ ...base, readings: [reading(0, 1, 3)], samples: good(1) }), undefined);
  assert.equal(judgeScaleIn({ ...base, readings: [], samples: [] }), undefined);
  // A phase that broke before its first reading, or could not count the hosts, fails.
  assert.match(judgeScaleIn({ ...base, readings: [], samples: [], stopped: 'the sentinel task was not started' })?.value ?? '', /ended before its first reading: the sentinel task was not started/);
  assert.equal(judgeScaleIn({ ...base, readings: [], samples: [], stopped: 'x' })?.pass, false);
  assert.equal(judgeScaleIn({ ...base, readings: [reading(0, -1, 3)], samples: good(1) })?.value, 'the host count could not be read');
  const why = (x: Parameters<typeof judgeScaleIn>[0]) => judgeScaleIn(x)?.value ?? '';
  assert.match(why({ ...base, readings: [reading(0, 3, 3), reading(1, 2, 3)], samples: good(1) }), /hosts did not come down to 1 \(last 2\)/);
  assert.match(why({ ...base, readings, samples: [...good(1), sample(2, 's1', 1, 2)] }), /1 of 4 sentinel samples lack sound or picture \(first s1\)/);
  assert.match(why({ ...base, readings, samples: [...good(1), sample(2, 's2', 2, 1)] }), /lack sound or picture \(first s2\)/);
  assert.match(why({ ...base, readings: [reading(0, 3, 3), reading(1, 1, 2)], samples: good(1) }), /getMeetings counted 2 of 3 sentinels in loadtest-01/);
  assert.match(why({ ...base, readings, samples: good(1).slice(0, 2) }), /sentinel s2 wrote no sample/);
  assert.match(why({ ...base, readings, samples: good(1), sentinels: [...sentinels.slice(0, 2), { name: 's2', role: 'viewer', joined: false }] }), /sentinel s2 never joined/);
  assert.match(why({ ...base, readings, samples: good(1), stopped: 'the sentinel task stopped: OOM' }), /the phase ended early: the sentinel task stopped: OOM/);
  // A viewer sees one page of cameras; the moderator sees all.
  const many = Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, role: i ? 'viewer' : 'moderator', joined: true }));
  const room = (min: number) => many.map((s) => sample(min, s.name, 7, s.role === 'moderator' ? 7 : 5));
  const r8 = [reading(0, 2, 8), reading(1, 1, 8)];
  assert.equal(judgeScaleIn({ ...base, sentinels: many, readings: r8, samples: room(1) })?.pass, true);
  assert.equal(judgeScaleIn({ ...base, sentinels: many, readings: r8, samples: [...room(1), sample(1, 's0', 7, 5)] })?.pass, false);
  assert.equal(judgeScaleIn({ ...base, sentinels: many, readings: r8, samples: room(1), viewerVideoPageSize: 0 })?.pass, false);

  // SCALE-1 with slot tags: a slot that already ran at the short reading is not new, even if no bot had reached it.
  const sr = (min: number, hosts: number, n: number, slots: string[]): StageReading => ({ t: min * 60_000, hosts, participants: { r: n }, slots });
  const join = (name: string, min: number, host: string) => ({ name, room: 'r', role: 'viewer', task: 0, joinAt: min * 60_000, joinedAt: min * 60_000, host });
  const grow = [sr(0, 3, 330, ['g1-1', 'g1-2', 'g1-3']), sr(5, 4, 340, ['g1-1', 'g1-2', 'g1-3', 'g1-4'])];
  assert.equal(scaleOut(grow, undefined, [join('a', 1, 'g1-1.bbb.example.com'), join('b', 6, 'g1-3.bbb.example.com')])?.pass, false);
  assert.equal(scaleOut(grow, undefined, [join('a', 1, 'g1-1.bbb.example.com'), join('b', 6, 'g1-4.bbb.example.com')])?.pass, true);

  // A warm-pool instance warming up is running but no host; one Auto Scaling does not know counts.
  const inst = [{ id: 'i-a' }, { id: 'i-b' }, { id: 'i-c' }, { id: 'i-d' }, { id: 'i-e' }];
  assert.deepEqual(servingInstances(inst, { 'i-a': 'InService', 'i-b': 'Warmed:Pending', 'i-c': 'Warmed:Pending:Wait', 'i-d': 'Pending' }).map((x) => x.id), ['i-a', 'i-d', 'i-e']);

  // The scaler's values come from the target, then from the flags, then the defaults.
  assert.deepEqual(((l) => [l.seatsPerHost, l.reserveSeats, l.maxScaleOutMin])(scalingLimits({ seatsPerHost: 80, reserveSeats: 40, startTimeoutMin: 12 }, { seatsPerHost: 120, reserveSeats: 60 })), [80, 40, 12]);
  assert.deepEqual(((l) => [l.seatsPerHost, l.reserveSeats, l.maxScaleOutMin])(scalingLimits(undefined, { seatsPerHost: 90, reserveSeats: 30 })), [90, 30, 20]);
  assert.deepEqual(((l) => [l.seatsPerHost, l.reserveSeats])(scalingLimits({}, {})), [100, 60]);
});

// Landing S1-06h: the suite's example and its defaults carry the scaler values of config/example.json (seatsPerHost
// 100 since landing S1-01d, measured on c6a.2xlarge in load test S1-01c).
test('acceptance/config/example.json and the default limits have the scaler values of config/example.json', () => {
  const read = (p: string) => JSON.parse(readFileSync(join(import.meta.dirname, p), 'utf8'));
  const { scaler } = read('../../config/example.json');
  const { scaling } = read('../config/example.json');
  const pick = (x: { seatsPerHost: number; reserveSeats: number; startTimeoutMin?: number; maxScaleOutMin?: number }) => [x.seatsPerHost, x.reserveSeats, x.startTimeoutMin ?? x.maxScaleOutMin];
  assert.deepEqual(pick(scaling), pick(scaler));
  assert.deepEqual(pick(scalingLimits(undefined, {})), pick(scaler));
});

test('FAIL-1 finds the host by its slot, in aws.account, never a TURN host, and judges the new meeting', () => {
  const t0 = 1_000_000;
  assert.equal(isOwn({ meetingName: 'acceptance-fail1', createTime: t0 }, t0), true);
  assert.equal(isOwn({ meetingName: afterRoom('abc', 3), createTime: t0 - 60_000 }, t0), true);
  assert.equal(afterRoom('abc', 3), 'acceptance-fail1-after-abc-3');
  // The bare name of the earlier single room is no longer FAIL-1's.
  assert.equal(isOwn({ meetingName: 'acceptance-fail1-after', createTime: t0 }, t0), false);
  // A meeting of the same name that began before FAIL-1 is someone else's; so is the suite's main room.
  assert.equal(isOwn({ meetingName: 'acceptance-fail1', createTime: t0 - 60_001 }, t0), false);
  assert.equal(isOwn({ meetingName: 'acceptance', createTime: t0 }, t0), false);
  // Before the end of the host only the meeting of acceptance-fail1 is FAIL-1's own: no try room exists yet.
  assert.equal(isOwnBeforeEnd({ meetingName: 'acceptance-fail1', createTime: t0 }, t0), true);
  assert.equal(isOwnBeforeEnd({ meetingName: afterRoom('abc', 1), createTime: t0 }, t0), false);
  assert.equal(isOwnBeforeEnd({ meetingName: 'acceptance-fail1', createTime: t0 - 60_001 }, t0), false);
  // Only an InService instance with a slot tag serves; a warm-pool instance warming up, or one Auto Scaling does not know, does not.
  assert.deepEqual([{ lifecycle: 'InService' }, { lifecycle: 'Warmed:Pending' }, { lifecycle: 'Pending' }, {}].map((x) => serves({ id: 'i', slot: 'g1-1', state: 'running', ...x })), [true, false, false, false]);
  assert.equal(serves({ id: 'i', state: 'running', lifecycle: 'InService' }), false);
  assert.equal(serves({ id: 'i', slot: 'g1-1', state: 'stopping', lifecycle: 'InService' }), false);
  // A warming instance in a slot is neither picked nor a placement.
  assert.deepEqual(placedOn([{ id: 'i-w', slot: 'g1-1', state: 'running', lifecycle: 'Warmed:Pending' }], 'g1-1.bbb.example.com', ['i-w']), { id: undefined, survivor: false });
  assert.equal(slotOf('g1-2.bbb.example.com'), 'g1-2');
  const hosts = [{ id: 'i-1', slot: 'g1-1', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }, { id: 'i-2', slot: 'g1-2', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }, { id: 'i-3', slot: 'g1-3', state: 'stopping', ownerId: ACCOUNT }];
  assert.deepEqual(pickSlotInstance(hosts, 'g1-2', ACCOUNT), { id: 'i-2' });
  // A warming pool instance beside the serving one in the same slot is not a second candidate.
  assert.deepEqual(pickSlotInstance([...hosts, { id: 'i-w', slot: 'g1-2', state: 'running', lifecycle: 'Warmed:Pending', ownerId: ACCOUNT }], 'g1-2', ACCOUNT), { id: 'i-2' });
  assert.match(JSON.stringify(pickSlotInstance(hosts, 'g1-3', ACCOUNT)), /0 serving instances carry the slot tag g1-3/);
  assert.match(JSON.stringify(pickSlotInstance([...hosts, { id: 'i-4', slot: 'g1-1', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }], 'g1-1', ACCOUNT)), /2 serving instances/);
  assert.match(JSON.stringify(pickSlotInstance(hosts, 'g1-1', '210987654321')), /not in aws.account/);
  assert.match(JSON.stringify(pickSlotInstance([{ id: 'i-9', slot: 'turn', role: 'turn', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }], 'turn', ACCOUNT)), /a TURN host/);
  // Placement by instance ID: the slot's current instance must be one that ran before the end.
  const now = [{ id: 'i-new', slot: 'g1-1', state: 'running', lifecycle: 'InService' }, { id: 'i-2', slot: 'g1-2', state: 'running', lifecycle: 'InService' }, { id: 'i-3', slot: 'g1-3', state: 'running', lifecycle: 'InService' }];
  assert.deepEqual(placedOn(now, 'g1-2.bbb.example.com', ['i-2']), { id: 'i-2', survivor: true });
  assert.deepEqual(placedOn(now, 'g1-1.bbb.example.com', ['i-2']), { id: 'i-new', survivor: false });
  assert.deepEqual(placedOn(now, 'g1-3.bbb.example.com', ['i-2']), { id: 'i-3', survivor: false });
  assert.deepEqual(placedOn([...now, { id: 'i-2b', slot: 'g1-2', state: 'running', lifecycle: 'InService' }], 'g1-2.bbb.example.com', ['i-2']), { id: undefined, survivor: false });
  const ended = { hostsBefore: 2, failedHost: 'g1-1.example.com', failedId: 'i-1', survivors: ['i-2'], terminated: true, attempts: 2, lostStillListed: true };
  const pass = judgeFail1({ ...ended, newHost: 'g1-2.example.com', newId: 'i-2', afterMs: 95_000, replacedMs: 240_000, replaceWaitMs: 1_200_000, notSurvivor: 1 });
  assert.equal(pass.status, 'pass');
  assert.deepEqual(pass.measurements, { 'hosts before': 2, 'ended host': 'g1-1.example.com', attempts: 2, 'lost meeting still listed by getMeetings': true, 'lost meeting': 'acceptance-fail1 on the ended host (counted as lost, not as a failure)', 'new meeting on': 'g1-2.example.com (a surviving instance)', 'new meeting after, s': 95, 'tries placed on no surviving instance': 1, 'replacement of the slot': 'after 240 s' });
  assert.equal(judgeFail1({ ...ended, newHost: 'g1-2.example.com', newId: 'i-2', afterMs: 1, replaceWaitMs: 1_200_000 }).measurements?.['replacement of the slot'], 'none within 20 min');
  // A name is not an instance: the replacement of the ended slot and an instance not in the survivors fail.
  assert.equal(judgeFail1({ ...ended, newHost: 'g1-2.example.com', newId: 'i-new', afterMs: 95_000 }).status, 'fail');
  assert.equal(judgeFail1({ ...ended, newHost: 'g1-2.example.com', newId: 'i-1', afterMs: 95_000, survivors: ['i-1', 'i-2'] }).status, 'fail');
  assert.equal(judgeFail1({ ...ended, newHost: 'g1-2.example.com', afterMs: 95_000 }).status, 'fail');
  assert.equal(judgeFail1({ ...ended, newHost: 'g1-2.example.com', newId: 'i-2', afterMs: 300_001 }).status, 'fail');
  assert.equal(judgeFail1({ ...ended, newHost: 'g1-2.example.com', newId: 'i-2', afterMs: 300_000 }).status, 'pass');
  assert.match(judgeFail1(ended).reason ?? '', /no new meeting opened on a surviving host within 5 min/);
  assert.equal(judgeFail1({ ...ended, terminated: false }).status, 'error');
});

/** Stand-ins for Scalelite, EC2 and the browser; `foreignAt` adds a meeting of others at that getMeetings call (1-based). */
function fakes(o: { hosts?: Host[]; foreignAt?: number; foreignName?: string; failOpen?: boolean; afterHost?: (attempt: number) => string; emptyList?: boolean; endedStaysListed?: boolean; afterTerminate?: (hosts: Host[]) => Host[] } = {}) {
  let clock = 1_000_000;
  const calls = { meetings: 0, terminated: [] as string[], ended: [] as string[], closed: 0, opened: [] as string[], openWhilePreviousTryRuns: 0 };
  let running: Meeting[] = [];
  let replaceAt = 0;
  let hosts: Host[] = o.hosts ?? [{ id: 'i-1', slot: 'g1-1', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }, { id: 'i-2', slot: 'g1-2', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }];
  const meeting = (name: string, id: string, createTime: number): Meeting => ({ meetingID: id, meetingName: name, participantCount: 1, voiceParticipantCount: 0, videoCount: 0, recording: false, isBreakout: false, createTime });
  const deps: FailDeps = {
    async meetings() {
      calls.meetings++;
      if (calls.meetings === o.foreignAt) running.push(meeting(o.foreignName ?? 'Team weekly', 'other', clock));
      // Scalelite leaves out the meetings of servers it holds offline, or lists nothing at all.
      return o.emptyList ? [] : running;
    },
    async end(id) {
      calls.ended.push(id);
      running = running.filter((m) => m.meetingID !== id);
    },
    hosts: async () => (replaceAt && clock >= replaceAt ? [...hosts, { id: 'i-new', slot: 'g1-1', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }] : hosts),
    async terminate(id) {
      calls.terminated.push(id);
      // EC2 may still list the ended instance as running for a while.
      if (!o.endedStaysListed) hosts = hosts.filter((h) => h.id !== id);
      if (o.afterTerminate) hosts = o.afterTerminate(hosts);
      replaceAt = clock + 120_000;
    },
    async open(room) {
      const previous = calls.opened.filter((r) => r !== 'acceptance-fail1').at(-1);
      if (previous && room !== 'acceptance-fail1' && running.some((m) => m.meetingName === previous)) calls.openWhilePreviousTryRuns++;
      calls.opened.push(room);
      if (o.failOpen) throw new Error('client did not load');
      // A room has one meeting: opening it again joins the running one.
      if (!running.some((m) => m.meetingID === `own-${room}`)) running.push(meeting(room, `own-${room}`, clock));
      const tries = calls.opened.filter((r) => r !== 'acceptance-fail1').length;
      return room === 'acceptance-fail1' ? 'g1-1.bbb.example.com' : (o.afterHost?.(tries) ?? 'g1-2.bbb.example.com');
    },
    async close() {
      calls.closed++;
    },
    async sleep(ms) {
      clock += ms;
    },
    now: () => (clock += 1000),
  };
  return { deps, calls };
}

test('FAIL-1 never ends a host while a meeting of others runs, and always cleans up', async () => {
  const run = (f: ReturnType<typeof fakes>) => failureCheck({ account: ACCOUNT, deps: f.deps, log: () => undefined, replaceWaitMs: 600_000 });
  // A meeting of others at the first read: nothing is opened, nothing ended.
  const first = fakes({ foreignAt: 1 });
  assert.match((await run(first)).reason ?? '', /1 meeting\(s\) run on the stage/);
  assert.deepEqual([first.calls.opened, first.calls.terminated, first.calls.ended], [[], [], []]);
  assert.equal(first.calls.closed, 1);
  // A meeting of others that starts while FAIL-1 opens its own: no terminate, the own meeting is ended.
  const late = fakes({ foreignAt: 2 });
  assert.match((await run(late)).reason ?? '', /1 meeting\(s\) of others started; no host was ended/);
  assert.deepEqual(late.calls.terminated, []);
  assert.deepEqual(late.calls.ended, ['own-acceptance-fail1']);
  // One host: FAIL-1 says why it does not run.
  const one = fakes({ hosts: [{ id: 'i-1', slot: 'g1-1', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }] });
  assert.match((await run(one)).reason ?? '', /1 BigBlueButton host\(s\) serve .* at least 2 serving hosts/);
  // The reviewer's probe: g1-2 serves, g1-1's warm-pool instance runs while it warms up. One serving host: skip, no terminate.
  const warming = fakes({ hosts: [{ id: 'i-2', slot: 'g1-2', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }, { id: 'i-w', slot: 'g1-1', state: 'running', lifecycle: 'Warmed:Pending', ownerId: ACCOUNT }] });
  assert.match((await run(warming)).reason ?? '', /1 BigBlueButton host\(s\) serve/);
  assert.deepEqual([warming.calls.terminated, warming.calls.opened], [[], []]);
  // A host without a lifecycle state (Auto Scaling does not know it) is no serving host either.
  const unknown = fakes({ hosts: [{ id: 'i-1', slot: 'g1-1', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }, { id: 'i-2', slot: 'g1-2', state: 'running', ownerId: ACCOUNT }] });
  assert.deepEqual([(await run(unknown)).status, unknown.calls.terminated], ['skip', []]);
  // A meeting in a try room at the read right before the end is someone else's: no try room exists yet. No terminate.
  const tryRoom = fakes({ foreignAt: 2, foreignName: 'acceptance-fail1-after-x-1' });
  assert.match((await run(tryRoom)).reason ?? '', /1 meeting\(s\) of others started; no host was ended/);
  assert.deepEqual(tryRoom.calls.terminated, []);
  assert.deepEqual(one.calls.terminated, []);
  // The host is in another account: an error, no terminate, cleanup.
  const foreign = fakes({ hosts: [{ id: 'i-1', slot: 'g1-1', state: 'running', lifecycle: 'InService', ownerId: '210987654321' }, { id: 'i-2', slot: 'g1-2', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }] });
  await assert.rejects(run(foreign), /not in aws.account/);
  assert.deepEqual(foreign.calls.terminated, []);
  assert.deepEqual([foreign.calls.ended, foreign.calls.closed], [['own-acceptance-fail1'], 1]);
  // The client does not open: the error comes through, the context is closed.
  const broken = fakes({ failOpen: true });
  await assert.rejects(run(broken), /client did not load/);
  assert.deepEqual([broken.calls.terminated, broken.calls.closed], [[], 1]);
  // The whole way: one terminate of the meeting's slot, a new meeting on another host, the replacement, cleanup.
  const ok = fakes();
  const r = await run(ok);
  assert.equal(r.status, 'pass');
  assert.deepEqual(ok.calls.terminated, ['i-1']);
  assert.equal(r.measurements?.['new meeting on'], 'g1-2.bbb.example.com (a surviving instance)');
  assert.match(String(r.measurements?.['lost meeting']), /^acceptance-fail1 on the ended host/);
  // The replacement comes 120 s after the terminate in the stand-in; the wait must see it then, not before.
  assert.ok(Number(/^after (\d+) s$/.exec(String(r.measurements?.['replacement of the slot']))?.[1]) >= 120);
  assert.deepEqual(ok.calls.ended.map((x) => x.replace(/-[0-9a-z]+-1$/, '-<run>-1')).sort(), ['own-acceptance-fail1', 'own-acceptance-fail1-after-<run>-1']);
  // getMeetings that never lists FAIL-1's own meeting proves nothing about others: no terminate.
  const blind = fakes({ emptyList: true });
  await assert.rejects(run(blind), /getMeetings does not list the meeting of acceptance-fail1/);
  assert.deepEqual([blind.calls.terminated, blind.calls.closed], [[], 1]);
  // The ended instance, still listed as running, is not its slot's replacement.
  // A warming instance in the ended slot is not its replacement; the InService one 120 s later is.
  const warmFirst = fakes({ afterTerminate: (h) => [...h, { id: 'i-w', slot: 'g1-1', state: 'running', lifecycle: 'Warmed:Pending', ownerId: ACCOUNT }] });
  const r6 = await run(warmFirst);
  assert.ok(Number(/^after (\d+) s$/.exec(String(r6.measurements?.['replacement of the slot']))?.[1]) >= 120);
  const stale = fakes({ endedStaysListed: true });
  const r3 = await run(stale);
  assert.equal(r3.status, 'pass');
  assert.ok(Number(/^after (\d+) s$/.exec(String(r3.measurements?.['replacement of the slot']))?.[1]) >= 120);
  // A new meeting on the ended host's name (its replacement) does not count; each try has a room of its own and is ended.
  const same = fakes({ afterHost: () => 'g1-1.bbb.example.com' });
  const s2 = await run(same);
  assert.equal(s2.status, 'fail');
  const tries = same.calls.opened.filter((x) => x !== 'acceptance-fail1');
  assert.ok(tries.length >= 2);
  assert.equal(new Set(tries).size, tries.length);
  assert.ok(same.calls.ended.filter((x) => x.startsWith('own-acceptance-fail1-after-')).length >= 2);
  // Each try's meeting is ended before the next try opens.
  assert.equal(same.calls.openWhilePreviousTryRuns, 0);
  // The ended instance, still listed in its slot, is no survivor: a try on its name is not the new meeting.
  const ghost = fakes({ endedStaysListed: true, afterHost: (k) => (k === 1 ? 'g1-1.bbb.example.com' : 'g1-2.bbb.example.com') });
  const r5 = await run(ghost);
  assert.equal(r5.measurements?.['new meeting on'], 'g1-2.bbb.example.com (a surviving instance)');
  assert.equal(r5.measurements?.['tries placed on no surviving instance'], 1);
  // The surviving slot's name on a new instance (it was replaced too) is no survivor; nor is a slot started after the end.
  const swapped = fakes({ afterTerminate: (h) => h.map((x) => (x.slot === 'g1-2' ? { ...x, id: 'i-2b' } : x)) });
  assert.equal((await run(swapped)).status, 'fail');
  const fresh = fakes({ afterTerminate: (h) => [...h, { id: 'i-3', slot: 'g1-3', state: 'running', lifecycle: 'InService', ownerId: ACCOUNT }], afterHost: (k) => (k === 1 ? 'g1-3.bbb.example.com' : 'g1-2.bbb.example.com') });
  const r4 = await run(fresh);
  assert.equal(r4.status, 'pass');
  assert.equal(r4.measurements?.['tries placed on no surviving instance'], 1);
  assert.equal(r4.measurements?.attempts, 2);
});

test('MAIL-1 passes on one SES delivery within 5 minutes, and only then', () => {
  const at = 10 * 60_000;
  const p = (min: number, v = 1) => ({ t: at + min * 60_000, v });
  const ok = judgeMail({ Send: [p(0)], Delivery: [p(1)] }, at);
  assert.equal(ok.status, 'pass');
  assert.deepEqual(ok.measurements, { 'SES Send': 1, 'SES Delivery': 1, 'SES Bounce': 0, 'SES Complaint': 0, 'SES Reject': 0 });
  assert.match(judgeMail({ Send: [p(0)] }, at).reason ?? '', /no SES delivery within 5 min \(sends 1\)/);
  // Another mail of the account delivered in the window while Greenlight sent none: not this mail.
  assert.match(judgeMail({ Delivery: [p(0.5)] }, at).reason ?? '', /SES counted no send in the window/);
  assert.equal(judgeMail({ Send: [p(0)], Delivery: [p(6)] }, at).status, 'fail');
  assert.equal(judgeMail({ Send: [p(0)], Delivery: [p(-2)] }, at).status, 'fail');
  assert.match(judgeMail({ Send: [p(0), p(1)], Delivery: [p(1), p(2)] }, at).reason ?? '', /SES counted 2 sends in the window/);
  assert.match(judgeMail({ Send: [p(0)], Delivery: [p(1)], Bounce: [p(2)] }, at).reason ?? '', /1 bounce\(s\) and 0 reject\(s\)/);
  assert.equal(judgeMail({ Send: [p(0)], Delivery: [p(1)], Reject: [p(1)] }, at).status, 'fail');
  assert.equal(judgeMail({ Send: [p(0)], Delivery: [p(1)], Complaint: [p(1)] }, at).status, 'pass');
  // An unknown --allow value stops the run before any check.
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'src', 'cli.ts'), '--target', 'example', '--out', join(import.meta.dirname, '..', 'results', 'usage'), '--allow', 'everything'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--allow mail\] \[--allow host-failure\]/);
});
