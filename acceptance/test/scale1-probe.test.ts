// SCALE-1's probe rooms: the trigger and the scale-out that start them (scaleOutRise), the probe task, and a pass
// that comes only from a meeting started after the scale-out. Pure functions; no AWS, no browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateSteps, type JoinRecord, type Plan, PROBE_ROOMS, probeTask, scaleOut, scaleOutRise, type StageReading } from '../src/load/plan.ts';

const S = { scalerSeats: true };
const r = (min: number, hosts: number, n: number, free?: number, slots?: string[], atMin?: number): StageReading => ({
  t: min * 60_000, hosts, participants: { 'loadtest-01': n },
  ...(free === undefined ? {} : { scalerFreeSeats: free }), ...(slots ? { slots } : {}), ...(atMin === undefined ? {} : { scalerAt: atMin * 60_000 }),
});
const j = (name: string, room: string, min: number, host: string): JoinRecord => ({ name, room, role: 'viewer', task: 0, joinAt: min * 60_000, joinedAt: min * 60_000, host });

// regression: SCALE-1 on test1 (2026-11-20) had no meeting on the new host because every room started before the scale-out
test('SCALE-1 probe: due once the scale-out is seen; its rooms start after it and pass SCALE-1', () => {
  // Not due before the trigger, nor between the trigger and the new host.
  assert.equal(scaleOutRise([r(0, 1, 40, 100, ['g1-3'])], undefined, S).grown, undefined);
  assert.equal(scaleOutRise([r(0, 1, 40, 100, ['g1-3']), r(1, 1, 50, 45, ['g1-3'])], undefined, S).grown, undefined);
  const due = scaleOutRise([r(0, 1, 40, 100, ['g1-3']), r(1, 1, 50, 45, ['g1-3']), r(3, 2, 60, 150, ['g1-3', 'g1-1'])], undefined, S);
  assert.equal(due.grown?.t, 3 * 60_000);
  assert.equal(due.short, 1);
  // With the late metric the host that already runs at the trigger reading counts as the new one.
  assert.equal(scaleOutRise([r(0, 1, 40, 100), r(1, 1, 50, 100), r(2, 2, 52, 45, undefined, 1)], undefined, S).grown?.t, 2 * 60_000);
  // A reading without a host count never triggers.
  assert.equal(scaleOutRise([r(0, -1, 60, 10), r(1, 2, 60, 100)], undefined, S).short, -1);

  // The probe task: per probe room a moderator, then a viewer 15 s later.
  const task = probeTask(7, 1_000_000);
  assert.equal(task.no, 7);
  assert.equal(task.step, -1);
  assert.deepEqual(task.bots.map((b) => `${b.room} ${b.role} ${b.joinAt}`), [
    `${PROBE_ROOMS[0]} moderator 1000000`, `${PROBE_ROOMS[0]} viewer 1015000`,
    `${PROBE_ROOMS[1]} moderator 1002000`, `${PROBE_ROOMS[1]} viewer 1017000`,
  ]);
  assert.ok(PROBE_ROOMS.every((x) => /^loadtest-probe-\d\d$/.test(x)));

  // The test1 case: every room of the ramp was on g1-3 before g1-1 came; only the probe room's meeting on g1-1 passes.
  const readings = [r(0, 1, 40, 100, ['g1-3']), r(1, 1, 50, 45, ['g1-3']), r(3, 2, 60, 150, ['g1-3', 'g1-1']), r(7, 2, 64, 140, ['g1-3', 'g1-1'])];
  const ramp = [j('a', 'loadtest-01', 0, 'g1-3.bbb.example.com'), j('b', 'loadtest-06', 4, 'g1-3.bbb.example.com')];
  assert.equal(scaleOut(readings, undefined, ramp, S)?.pass, false);
  const probe = [j('p0', PROBE_ROOMS[0], 6, 'g1-1.bbb.example.com'), j('p1', PROBE_ROOMS[0], 6, 'g1-1.bbb.example.com')];
  const pass = scaleOut(readings, undefined, [...ramp, ...probe], S);
  assert.equal(pass?.pass, true);
  assert.match(pass?.value ?? '', /new meetings on g1-1\.bbb\.example\.com$/);

  // The probe bots are no planned bots: the steps' verdicts do not count them, and getMeetings counts their room.
  const plan: Plan = { steps: [{ bots: 1, launchAt: 0, start: 0, rampEnd: 0, end: 600_000 }], tasks: [{ step: 0, no: 0, bots: [{ name: 'a', room: 'loadtest-01', role: 'moderator', joinAt: 0 }] }], rooms: ['loadtest-01'], endAt: 600_000 };
  const joins: JoinRecord[] = [{ ...j('a', 'loadtest-01', 0, 'g1-3.bbb.example.com'), role: 'moderator', joinMs: 1000, audioMs: 1000 }, { ...j('p0', PROBE_ROOMS[0], 2, 'g1-1.bbb.example.com'), role: 'moderator' }];
  const step = evaluateSteps(plan, joins, [], [], [{ t: 500_000, hosts: 2, participants: { 'loadtest-01': 1, [PROBE_ROOMS[0]]: 1 } }], 60)[0];
  assert.equal(step.checks.find((c) => c.check === 'join success rate')?.value, '100 % (1 of 1)');
  assert.equal(step.checks.find((c) => c.check === 'getMeetings counts per room')?.pass, true);
});
