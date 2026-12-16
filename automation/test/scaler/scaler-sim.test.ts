// End-to-end simulation of the scaler: the real handler (observe, decide, act) runs once a minute against
// the in-memory world of fake-cloud.ts, with Scalelite's semantics and meetings that end by themselves. The promise
// under test: nobody is ever on a host that gets Desired 0 or is terminated, no recording in processing is lost, and
// no step is repeated on a state it has already made, also with failures injected. With warm pools (a
// stopped instance per warm slot, the warm-up hook the scaler completes), the CPU signal and the
// generation change: forward on random days, with a generation that never starts, and back in the middle.
// owner-order: 2026-11-10 (scaler rules for a generation change)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runScaler } from '../../src/handlers/scaler.ts';
import type { ScalerParams } from '../../src/scaler-types.ts';
import { DOMAIN, ENV, FakeCloud, MIN } from './fake-cloud.ts';
import type { Faults } from './fake-cloud.ts';
import { HOUR, params, seeded, T0 } from '../scaler-world.ts';

const mulberry32 = (seed: number) => seeded(seed).next;

const SLOTS = [{ slot: 'g1-1', az: 'eu-central-1a' }, { slot: 'g1-2', az: 'eu-central-1b' }, { slot: 'g1-3', az: 'eu-central-1a' }, { slot: 'g1-4', az: 'eu-central-1b' }];
const P = params({ minHosts: 1, maxHosts: 4 });
const settings = { env: ENV, params: P };

interface Sim { cloud: FakeCloud; errors: string[]; logs: string[]; tick: (opts?: { runs?: number; gen?: (c: FakeCloud) => void }) => Promise<void> }

function sim(random = mulberry32(1), opts: { killAfterCordon?: number; slots?: readonly { slot: string; az: string; warm?: boolean }[]; params?: () => ScalerParams; remainingMs?: number } = {}): Sim {
  const cloud = new FakeCloud(opts.slots ?? SLOTS, random);
  const errors: string[] = [];
  const logs: string[] = [];
  let remaining = 50_000;
  cloud.onUpdate = (state) => {
    // The scaler is killed right after a cordon: its time ends there, the next run must continue the drain.
    if (state === 'cordoned' && opts.killAfterCordon !== undefined && random() < opts.killAfterCordon) remaining = 0;
  };
  const run = async () => {
    remaining = opts.remainingMs ?? 50_000;
    try {
      await runScaler({}, () => remaining, opts.params ? { env: ENV, params: opts.params() } : settings, cloud.deps((l) => logs.push(`${cloud.time()} ${l}`)));
    } catch (e) {
      errors.push(`${cloud.time()} ${(e as Error).message}`);
    }
  };
  return {
    cloud, errors, logs,
    tick: async ({ runs = 1, gen } = {}) => {
      const hooks = cloud.hookEvents.length;
      cloud.advance(gen);
      for (let r = 0; r < runs; r++) await run();
      // A lifecycle event starts an extra run, and EventBridge may deliver it twice (at least once).
      for (let e = hooks; e < cloud.hookEvents.length; e++) { await run(); await run(); }
    },
  };
}

const assertPromises = (s: Sim) => {
  assert.deepEqual(s.cloud.violations, [], 'nobody left on a released host');
  assert.deepEqual(s.cloud.repeated, [], 'no step repeated');
  assert.equal(s.cloud.lostRecordings, 0, 'no recording lost');
};
const desiredOf = (s: Sim, slot: string) => [...s.cloud.groups.values()].find((g) => g.slot === slot)!.desired;
const serverOf = (s: Sim, slot: string) => s.cloud.servers.find((x) => x.url === `https://${slot}.bbb.${DOMAIN}/bigbluebutton/api`);
const hostOf = (s: Sim, slot: string) => s.cloud.instances.find((i) => i.group.includes(`-${slot}-`) && i.state !== 'Terminated');

test('cold start: the minimum host starts, is registered once with the shared secret and enabled when healthy', async () => {
  const s = sim();
  for (let t = 0; t < 12; t++) await s.tick();
  assert.equal(desiredOf(s, 'g1-1'), 1);
  assert.equal(s.cloud.servers.length, 1);
  assert.equal(serverOf(s, 'g1-1')?.state, 'enabled');
  assert.equal(serverOf(s, 'g1-1')?.online, true);
  const registration = s.cloud.metrics.flat().filter((m) => m.MetricName === 'RegistrationSeconds');
  assert.equal(registration.length, 1);
  assert.ok(registration[0].Value! >= 5 * 60 && registration[0].Value! <= 8 * 60, `RegistrationSeconds ${registration[0].Value}`);
  // Every run writes the heartbeat metric; the scaler only reads and writes its own tags.
  assert.ok(s.cloud.metrics.length >= 12);
  assert.ok(s.cloud.metrics.every((batch) => batch.some((m) => m.MetricName === 'ScalerHeartbeat' && m.Value === 1)));
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

/** Two hosts serving, then load falls: the scale-in step order on the host with a meeting and a recording. */
async function twoHostsThenDrain(s: Sim, longMeeting = false) {
  for (let t = 0; t < 12; t++) await s.tick();
  // Load for a second host: 80 participants leave fewer than reserveSeats free on one host.
  const big = s.cloud.createMeeting(70, 600, false)!;
  s.cloud.createMeeting(10, 3000, false);
  for (let t = 0; t < 14; t++) await s.tick();
  assert.equal(desiredOf(s, 'g1-2'), 1, 'second host started');
  assert.equal(serverOf(s, 'g1-2')?.state, 'enabled');
  // A meeting with a recording on the new, empty host; then the big meeting ends and surplus begins.
  const small = s.cloud.createMeeting(3, longMeeting ? 14 * 60 : 40, true)!;
  assert.equal(s.cloud.instances.find((i) => i.id === small.instance)!.group.includes('g1-2'), true);
  big.endsAt = s.cloud.now + MIN;
  return small;
}

test('scale-in: cordon, wait for the meeting, its recording and the quiet time, then disable, desired 0, hook CONTINUE', async () => {
  const s = sim();
  const small = await twoHostsThenDrain(s);
  const order: string[] = [];
  let cordonedAt = 0;
  let releasedAt = 0;
  let recordedAt = 0;
  for (let t = 0; t < 120; t++) {
    await s.tick();
    if (s.cloud.published_recordings === 1 && !recordedAt) recordedAt = s.cloud.now;
    const server = serverOf(s, 'g1-2');
    if (server?.state === 'cordoned' && !cordonedAt) { cordonedAt = s.cloud.now; order.push('cordon'); }
    if (desiredOf(s, 'g1-2') === 0 && !releasedAt) { releasedAt = s.cloud.now; order.push(`desired 0 (${server?.state})`); }
    if (releasedAt && !hostOf(s, 'g1-2') && !order.includes('terminated')) order.push('terminated');
  }
  assert.deepEqual(order, ['cordon', 'desired 0 (disabled)', 'terminated']);
  // The meeting ran to its end, the recording was processed, and quietMin passed before the release.
  assert.ok(recordedAt > small.endsAt && releasedAt >= recordedAt + P.quietMin * MIN, 'released only after the meeting, its recording and then the quiet time');
  assert.equal(s.cloud.published_recordings, 1);
  assert.equal(desiredOf(s, 'g1-1'), 1, 'the minimum stays');
  assertPromises(s);
});

test('a meeting longer than drainNotifyHours on a draining host is reported once and never cut', async () => {
  const s = sim();
  const long = await twoHostsThenDrain(s, true);
  for (let t = 0; t < 15 * 60; t++) await s.tick();
  const reports = s.cloud.published.filter((p) => p.Message?.includes(long.id));
  assert.equal(reports.length, 1);
  assert.match(reports[0].Subject!, /g1-2 runs 12 hours/);
  // It ended by itself after 14 hours, then the host left.
  assert.ok(s.cloud.metrics.flat().some((m) => m.MetricName === 'DrainHours' && m.Value! > 12));
  assert.equal(hostOf(s, 'g1-2'), undefined);
  assertPromises(s);
});

test('killed right after the cordon: the next run continues the drain without repeating a step', async () => {
  const s = sim(mulberry32(7), { killAfterCordon: 1 });
  await twoHostsThenDrain(s);
  for (let t = 0; t < 120; t++) await s.tick();
  assert.ok(s.logs.some((l) => l.includes('stopped before')), 'the run stopped after the cordon');
  assert.equal(hostOf(s, 'g1-2'), undefined, 'drained and released all the same');
  assertPromises(s);
});

test('terminated by hand while a recording is in processing: heartbeats until it is done, then CONTINUE', async () => {
  const s = sim();
  for (let t = 0; t < 12; t++) await s.tick();
  const m = s.cloud.createMeeting(4, 10, true)!;
  for (let t = 0; t < 11; t++) await s.tick();
  assert.equal(s.cloud.recordings.length, 1, 'recording in processing');
  const host = s.cloud.instances.find((i) => i.id === m.instance)!;
  s.cloud.terminateByHand(host.group);
  const before = s.cloud.calls.filter((c) => c === 'RecordLifecycleActionHeartbeatCommand').length;
  for (let t = 0; t < 2; t++) await s.tick();
  assert.equal(host.state, 'Terminating:Wait', 'held while the recording is processed');
  assert.ok(s.cloud.calls.filter((c) => c === 'RecordLifecycleActionHeartbeatCommand').length > before, 'heartbeat sent');
  for (let t = 0; t < 60; t++) await s.tick();
  assert.equal(host.state, 'Terminated');
  assert.equal(s.cloud.published_recordings, 1);
  assert.equal(desiredOf(s, 'g1-1'), 1, 'its replacement keeps the slot');
  assertPromises(s);
});

test('Scalelite answering 5xx or the probe timing out while a host drains: no release until it answers again', async () => {
  const s = sim();
  await twoHostsThenDrain(s);
  for (let t = 0; t < 30 && serverOf(s, 'g1-2')?.state !== 'cordoned'; t++) await s.tick();
  assert.equal(serverOf(s, 'g1-2')?.state, 'cordoned');
  s.cloud.meetings = s.cloud.meetings.filter((x) => !s.cloud.instances.find((i) => i.id === x.instance)?.group.includes('g1-2'));
  s.cloud.recordings = [];
  s.cloud.faults = { probeTimeout: 0, scalelite5xx: 1, throttle: 0, lostAnswer: 0 };
  for (let t = 0; t < 40; t++) await s.tick();
  assert.equal(desiredOf(s, 'g1-2'), 1, 'held while Scalelite is unknown');
  s.cloud.faults = { probeTimeout: 1, scalelite5xx: 0, throttle: 0, lostAnswer: 0 };
  for (let t = 0; t < 40; t++) await s.tick();
  assert.equal(desiredOf(s, 'g1-2'), 1, 'held while nothing answers');
  s.cloud.faults = { probeTimeout: 0, scalelite5xx: 0, throttle: 0, lostAnswer: 0 };
  for (let t = 0; t < 20; t++) await s.tick();
  assert.equal(desiredOf(s, 'g1-2'), 0, 'released once the world answers again');
  assertPromises(s);
});

const WARM_SLOTS = SLOTS.map((x, i) => ({ ...x, warm: i < 2 }));
const registrations = (s: Sim) => s.cloud.metrics.flat().filter((m) => m.MetricName === 'RegistrationSeconds').map((m) => m.Value!);

test('warm start: a stopped instance waits in the pool and counts for nothing; the start takes it, the warm-up hook goes on in the same minute, it serves sooner than a cold start', async () => {
  // No minimum and no reserve at first: nothing starts while the pools warm up.
  let p = params({ minHosts: 0, reserveSeats: 0, maxHosts: 4 });
  const s = sim(mulberry32(3), { slots: WARM_SLOTS, params: () => p });
  for (let t = 0; t < 7; t++) await s.tick();
  const g = [...s.cloud.groups.values()].find((x) => x.slot === 'g1-1')!;
  const [pooled] = s.cloud.pool(g.name);
  assert.equal(pooled.state, 'Warmed:Stopped');
  assert.equal(s.cloud.pool([...s.cloud.groups.values()].find((x) => x.slot === 'g1-3')!.name).length, 0, 'only the first two slots have a warm pool');
  const last = s.cloud.metrics.at(-1)!;
  assert.deepEqual(['ActiveHosts', 'StartingHosts'].map((n) => last.find((m) => m.MetricName === n)?.Value), [0, 0], 'a warm instance is no capacity');
  assert.ok(!s.cloud.calls.includes('CompleteLifecycleActionCommand'), 'the warm-up into the pool is never cut short');
  p = params({ minHosts: 0, maxHosts: 4 });
  await s.tick(); // short of seats for the first time: only the mark
  await s.tick(); // still short: the start for load takes the warm slot
  assert.equal(desiredOf(s, 'g1-1'), 1);
  await s.tick(); // Auto Scaling takes the pooled instance: Pending:Wait in the warm-up hook, and its event starts a run
  assert.equal(pooled.state, 'Pending', 'started from the pool, out of the warm-up hook within the minute');
  assert.equal(s.cloud.instances.filter((i) => i.group === g.name && i.state !== 'Terminated').length, 1, 'no second instance for the slot');
  for (let t = 0; t < 10; t++) await s.tick();
  assert.equal(serverOf(s, 'g1-1')?.state, 'enabled');
  const cold = sim(mulberry32(3));
  for (let t = 0; t < 12; t++) await cold.tick();
  assert.ok(registrations(s)[0] < registrations(cold)[0], `warm ${registrations(s)[0]} s, cold ${registrations(cold)[0]} s`);
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

// Landing S1-05b: the prefix list bbb-<stage>-own-hosts follows the running hosts. owner-order: 2026-11-24 (S1 landing plan)
test('own hosts: a warm-pool host leaves the pool and its new address is in the list in the same run; the list follows every start, stop and TURN host', async () => {
  let p = params({ minHosts: 0, reserveSeats: 0, maxHosts: 4 });
  const s = sim(mulberry32(3), { slots: WARM_SLOTS, params: () => p });
  s.cloud.turn.push({ id: 'i-turn0000000000001', publicIp: s.cloud.nextPublicIp(), state: 'running' }, { id: 'i-turn0000000000002', publicIp: s.cloud.nextPublicIp(), state: 'running' });
  const listed = () => [...s.cloud.ownHosts.entries.keys()].map((c) => c.replace(/\/32$/, '')).sort();
  for (let t = 0; t < 7; t++) {
    await s.tick();
    assert.deepEqual(listed(), s.cloud.runningPublicIps(), `t${t}: the list holds the running hosts' addresses`);
  }
  const g = [...s.cloud.groups.values()].find((x) => x.slot === 'g1-1')!;
  const [pooled] = s.cloud.pool(g.name);
  assert.equal(pooled.state, 'Warmed:Stopped');
  assert.equal(pooled.publicIp, undefined, 'a stopped instance holds no public address');
  assert.equal(listed().length, 2, 'only the TURN hosts: the pool instances stopped, their warm-up addresses left the list');
  p = params({ minHosts: 0, maxHosts: 4 });
  await s.tick();
  await s.tick();
  assert.equal(desiredOf(s, 'g1-1'), 1);
  const mark = s.logs.length;
  await s.tick(); // out of the pool: Pending:Wait with a new address; the run completes the warm-up hook
  assert.equal(pooled.state, 'Pending');
  const runLogs = s.logs.slice(mark);
  const proceed = runLogs.findIndex((l) => l.includes('done ProceedHook g1-1'));
  const start = runLogs.slice(0, proceed).findLastIndex((l) => l.includes(' run: '));
  assert.ok(proceed > 0 && start >= 0, runLogs.join('\n'));
  assert.ok(runLogs.slice(start, proceed).some((l) => l.includes('own hosts:') && l.includes(`${pooled.publicIp}/32 (g1-1 ${pooled.id})`)), `the address is added in the run that completes the hook:\n${runLogs.join('\n')}`);
  // A TURN host is replaced: the old address goes, the new one comes, in the next run.
  s.cloud.turn[0].state = 'terminated';
  s.cloud.turn.push({ id: 'i-turn0000000000003', publicIp: s.cloud.nextPublicIp(), state: 'running' });
  for (let t = 0; t < 30; t++) {
    await s.tick();
    assert.deepEqual(listed(), s.cloud.runningPublicIps(), `t${t}: after the TURN change`);
  }
  // Every change named the version it read, and none was refused.
  assert.deepEqual(s.cloud.listChanges.map((c) => c.version), s.cloud.listChanges.map((_, n) => n + 2));
  assert.ok(s.cloud.metrics.every((batch) => batch.some((m) => m.MetricName === 'OwnHostsDrift' && m.Value === 0)), 'drift 0 in every run');
  // Landing T15 (E12b verifier mutant V06): only the eks scaler writes NodesWithoutExternalIp; ECS has no such alarm.
  assert.ok(s.cloud.metrics.every((batch) => !batch.some((m) => m.MetricName === 'NodesWithoutExternalIp')), 'ECS writes no NodesWithoutExternalIp');
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

test('the warm pool goes: its stopped instance waits in the termination hook and leaves in the same minute, with no meeting check', async () => {
  const s = sim(mulberry32(4), { slots: WARM_SLOTS, params: () => params({ minHosts: 0, reserveSeats: 0, maxHosts: 4 }) });
  for (let t = 0; t < 7; t++) await s.tick();
  const g = [...s.cloud.groups.values()].find((x) => x.slot === 'g1-2')!;
  const [pooled] = s.cloud.pool(g.name);
  assert.equal(pooled.state, 'Warmed:Stopped');
  const [probes, runs] = [s.cloud.calls.filter((c) => c === 'Invoke').length, s.logs.filter((l) => l.includes(' run: ')).length];
  s.cloud.removeWarmPool(g.name);
  await s.tick();
  assert.equal(pooled.state, 'Terminated');
  assert.ok(s.logs.some((l) => l.includes('done ProceedHook g1-2')));
  // Each run asks Scalelite once and no host: nobody asks the stopped instance about meetings.
  assert.equal(s.cloud.calls.filter((c) => c === 'Invoke').length - probes, s.logs.filter((l) => l.includes(' run: ')).length - runs);
  assert.equal(desiredOf(s, 'g1-2'), 0);
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

// MinHosts 1, maxHosts 2 and a warm pool on g1-1, as in the sandbox stage. The pool of a
// running slot is empty, so the minimum host must not take the warm slot: it starts cold on g1-2, the rise takes the
// stopped instance of g1-1, and the scale-in lets g1-1 go first, so that its pool fills again for the next rise.
// owner-order: 2026-11-15
test('warm pool with minHosts 1: the minimum host starts cold, every rise starts from the pool, the scale-in refills it', async () => {
  const p = params({ minHosts: 1, maxHosts: 2 });
  const s = sim(mulberry32(6), { slots: [{ slot: 'g1-1', az: 'eu-central-1a', warm: true }, { slot: 'g1-2', az: 'eu-central-1b' }], params: () => p });
  const warmGroup = [...s.cloud.groups.values()].find((x) => x.slot === 'g1-1')!.name;
  const until = async (what: string, done: () => boolean, minutes = 240) => {
    for (let t = 0; t < minutes && !done(); t++) await s.tick();
    assert.ok(done(), `${what} within ${minutes} min`);
  };
  const ready = () => s.cloud.pool(warmGroup).find((i) => i.state === 'Warmed:Stopped');
  await until('the minimum host serves and the pool is ready', () => serverOf(s, 'g1-2')?.state === 'enabled' && serverOf(s, 'g1-2')!.online && ready() !== undefined);
  assert.equal(desiredOf(s, 'g1-1'), 0, 'the warm slot stays off for the minimum');
  for (const rise of [1, 2]) {
    const pooled = ready()!;
    assert.ok(s.cloud.createMeeting(p.seatsPerHost, 30, false), `rise ${rise}: a meeting on g1-2`);
    await until(`rise ${rise}: g1-1 starts`, () => desiredOf(s, 'g1-1') === 1, 5);
    await until(`rise ${rise}: the pooled instance serves`, () => pooled.state === 'InService', 10);
    assert.ok(pooled.warmed, `rise ${rise} started from the pool`);
    // The meeting ends; both hosts are empty, and the warm slot leaves first although it started last.
    await until(`rise ${rise}: g1-1 released`, () => desiredOf(s, 'g1-1') === 0);
    assert.equal(desiredOf(s, 'g1-2'), 1, 'the minimum host stays');
    await until(`rise ${rise}: the pool is ready again`, () => ready() !== undefined && ready() !== pooled, 30);
  }
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

test('CPU signal: few participants but the only host above cpuTargetPercent starts a second host after two runs; a missing metric starts nothing', async () => {
  for (const [cpu, started] of [[90, true], [undefined, false]] as const) {
    const s = sim(mulberry32(5));
    for (let t = 0; t < 12; t++) await s.tick();
    s.cloud.createMeeting(10, 600, false);
    s.cloud.cpuOf = () => cpu;
    for (let t = 0; t < 4; t++) await s.tick();
    assert.equal(desiredOf(s, 'g1-2'), started ? 1 : 0, `CPU ${cpu}`);
    assertPromises(s);
  }
});

/** Meetings arriving on a day curve: about 0 to 5 hosts of load, 1 in 50 recorded meetings, 1 in 200 longer than 12 h. */
const arrivals = (random: () => number) => (c: FakeCloud) => {
  const minute = Math.round((c.now - 0) / MIN);
  const rate = 0.2 * (1 + Math.sin((2 * Math.PI * minute) / (12 * 60)));
  if (random() < rate) {
    const long = random() < 0.005;
    c.createMeeting(2 + Math.floor(random() * 40), long ? 13 * 60 : 10 + Math.floor(random() * 110), random() < 0.3, Math.floor(random() * 5));
  }
};

for (const [name, faults, kill, warm] of [
  ['without failures', { probeTimeout: 0, scalelite5xx: 0, throttle: 0, lostAnswer: 0 }, 0, false],
  ['with probe timeouts, Scalelite 5xx, throttling, lost answers and kills after cordon', { probeTimeout: 0.03, scalelite5xx: 0.03, throttle: 0.02, lostAnswer: 0.05 }, 0.3, false],
  ['with warm pools on g1-1 and g1-2, CPU spikes and gaps, and the same failures', { probeTimeout: 0.03, scalelite5xx: 0.03, throttle: 0.02, lostAnswer: 0.05 }, 0.3, true],
] as [string, Faults, number, boolean][]) {
  test(`random days ${name}: nobody on a released host, no recording lost, no step repeated`, async () => {
    let outs = 0;
    let ins = 0;
    let meetings = 0;
    let warmStarts = 0;
    for (const seed of [11, 12, 13, 14, 15]) {
      const random = mulberry32(seed);
      const s = sim(random, { killAfterCordon: kill, ...(warm ? { slots: WARM_SLOTS } : {}) });
      s.cloud.faults = faults;
      if (warm) {
        // Now and then a CPU spike above the target, now and then no data point at all.
        const cpu = s.cloud.cpuOf;
        s.cloud.cpuOf = (i) => (random() < 0.05 ? undefined : random() < 0.02 ? 95 : cpu(i));
      }
      const gen = arrivals(random);
      const before = new Map(SLOTS.map((x) => [x.slot, 0]));
      for (let t = 0; t < 2 * 24 * 60; t++) {
        // Now and then two runs in the same minute (a lifecycle event next to the schedule).
        await s.tick({ gen, runs: random() < 0.05 ? 2 : 1 });
        for (const { slot } of SLOTS) {
          const d = desiredOf(s, slot);
          if (d > before.get(slot)!) outs++;
          if (d < before.get(slot)!) ins++;
          before.set(slot, d);
        }
      }
      meetings += s.cloud.published_recordings;
      warmStarts += s.cloud.instances.filter((i) => i.warmed && i.inServiceAt !== undefined).length;
      assertPromises(s);
      if (faults.throttle === 0 && faults.probeTimeout === 0) assert.deepEqual(s.errors, [], `seed ${seed}`);
    }
    // The days did scale: hosts started and released many times, recordings were processed.
    assert.ok(outs >= 10 && ins >= 10, `scale-outs ${outs}, scale-ins ${ins}`);
    assert.ok(meetings > 50, `recordings ${meetings}`);
    if (warm) assert.ok(warmStarts >= 10, `warm starts ${warmStarts}`);
  });
}

// A generation change on a running day. Four slots of g1 and four of g2; the scaler first runs with
// generation g1, then the config (its SCALER_PARAMS) says g2.
const CHANGE_SLOTS = ['g1-1', 'g1-2', 'g1-3', 'g1-4', 'g2-1', 'g2-2', 'g2-3', 'g2-4'].map((slot, i) => ({ slot, az: i % 2 === 0 ? 'eu-central-1a' : 'eu-central-1b' }));
const CHANGE_P = { minHosts: 1, maxHosts: 4 };
const on = (s: Sim, generation?: string) => [...s.cloud.groups.values()].filter((g) => g.desired === 1 && (generation === undefined || g.slot.startsWith(`${generation}-`))).length;
const running = (s: Sim, generation: string) => s.cloud.instances.filter((i) => i.state !== 'Terminated' && i.group.includes(`-${generation}-`)).length;
const lastMetric = (s: Sim, name: string) => s.cloud.metrics.at(-1)!.find((m) => m.MetricName === name)?.Value;

/** Runs `minutes` minutes of the day curve; returns the most slots with desired 1 seen after any minute. */
async function day(s: Sim, minutes: number, gen: (c: FakeCloud) => void): Promise<number> {
  let peak = 0;
  for (let t = 0; t < minutes; t++) {
    await s.tick({ gen });
    peak = Math.max(peak, on(s));
  }
  return peak;
}

test('generation change g1 -> g2 on random days: one host after the other, at most maxHosts + 1, no g1 host left, nobody removed from a meeting; RetiringHosts reaches 0', async () => {
  let replaced = 0;
  for (const seed of [21, 22, 23]) {
    const random = mulberry32(seed);
    let generation = 'g1';
    const s = sim(random, { slots: CHANGE_SLOTS, params: () => params({ ...CHANGE_P, generation }) });
    const gen = arrivals(random);
    await day(s, 4 * 60, gen);
    const before = on(s, 'g1');
    assert.ok(before >= 2, `seed ${seed}: ${before} g1 hosts serve before the change`);
    generation = 'g2';
    // A day of meetings goes on; g1 hosts leave during it, not only once it is quiet.
    let peak = await day(s, 24 * 60, gen);
    assert.ok(on(s, 'g1') < before, `seed ${seed}: no g1 host replaced during the day`);
    replaced += before - on(s, 'g1');
    // Then no new meetings: the last ones (at most 13 hours) end by themselves.
    peak = Math.max(peak, await day(s, 14 * 60, () => {}));
    // Never more than maxHosts + 1, and the one more was used (rule 9a: the g1 hosts were all on at the change).
    assert.equal(peak, CHANGE_P.maxHosts + 1, `seed ${seed}: peak ${peak}`);
    assert.equal(on(s, 'g1'), 0, `seed ${seed}: a g1 slot still on`);
    assert.equal(running(s, 'g1'), 0, `seed ${seed}: a g1 host still runs`);
    assert.ok(on(s, 'g2') >= 1, `seed ${seed}: g2 serves`);
    assert.equal(lastMetric(s, 'RetiringHosts'), 0);
    assertPromises(s);
    assert.deepEqual(s.errors, [], `seed ${seed}`);
  }
  assert.ok(replaced >= 3, `${replaced} g1 hosts replaced during the days`);
});

test('generation change with a g2 that never starts: g1 serves on, BrokenSlots above 0, at most one g2 start at a time; back to g1, the g2 slots stay off', async () => {
  const random = mulberry32(31);
  let generation = 'g1';
  const s = sim(random, { slots: CHANGE_SLOTS, params: () => params({ ...CHANGE_P, generation }) });
  const gen = arrivals(random);
  await day(s, 4 * 60, gen);
  const before = on(s, 'g1');
  s.cloud.failing.add('g2');
  generation = 'g2';
  let g1Min = before;
  let g2Max = 0;
  for (let t = 0; t < 4 * 60; t++) {
    await s.tick({ gen });
    g1Min = Math.min(g1Min, [...s.cloud.groups.values()].filter((g) => g.slot.startsWith('g1-') && g.desired === 1).length);
    g2Max = Math.max(g2Max, on(s, 'g2'));
  }
  assert.ok(g1Min >= 1 && on(s, 'g1') >= 1, `g1 hosts on: at least ${g1Min}, now ${on(s, 'g1')}`);
  assert.equal(g2Max, 1, 'one g2 start at a time');
  assert.ok(s.logs.some((l) => /g2-\d: BROKEN \(start-timeout\)/.test(l)));
  assert.ok(s.cloud.metrics.flat().some((m) => m.MetricName === 'BrokenSlots' && m.Value! > 0), 'BrokenSlots above 0');
  assert.ok(!s.cloud.servers.some((x) => x.url.includes('://g1-') && x.state === 'cordoned'), 'no g1 host cordoned for a replacement that never came');
  // The owner swaps back: g1 active again, g2 the old one. Its slots stay off, g1 serves.
  s.cloud.failing.delete('g2');
  generation = 'g1';
  await day(s, 3 * 60, gen);
  assert.equal(on(s, 'g2'), 0);
  assert.equal(running(s, 'g2'), 0);
  assert.ok(on(s, 'g1') >= 1);
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

test('back in the middle of a change: g2 hosts with meetings drain, g1 replaces them, nobody removed from a meeting', async () => {
  const random = mulberry32(41);
  let generation = 'g1';
  const s = sim(random, { slots: CHANGE_SLOTS, params: () => params({ ...CHANGE_P, generation }) });
  const gen = arrivals(random);
  await day(s, 4 * 60, gen);
  generation = 'g2';
  for (let t = 0; t < 6 * 60 && on(s, 'g2') < 2; t++) await s.tick({ gen });
  assert.ok(on(s, 'g2') >= 2, 'g2 hosts serve');
  assert.ok(s.cloud.meetings.some((m) => s.cloud.instances.find((i) => i.id === m.instance)!.group.includes('-g2-')), 'a meeting on a g2 host');
  generation = 'g1';
  const peak = Math.max(await day(s, 24 * 60, gen), await day(s, 14 * 60, () => {}));
  assert.ok(peak <= CHANGE_P.maxHosts + 1, `peak ${peak}`);
  assert.equal(on(s, 'g2'), 0);
  assert.equal(running(s, 'g2'), 0);
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

// A design goal: at flat load the change must not stand still. A meeting of 22 to 28 participants starts every
// 6 minutes and lasts 55 to 65 minutes: about 250 participants at any time. Three hosts carry it with room (110 free,
// above reserveSeats 60) but without a surplus (one host less would leave fewer than 60), so the scale-in never
// starts and every g1 host stays on. Only the replacement host, one more than maxHosts, makes the surplus that lets
// 9b cordon a g1 host; the change has to end while the load stays where it is.
const FLAT_SLOTS = ['g1-1', 'g1-2', 'g1-3', 'g2-1', 'g2-2', 'g2-3'].map((slot, i) => ({ slot, az: i % 2 === 0 ? 'eu-central-1a' : 'eu-central-1b' }));
const FLAT_SEEDS = [51, 52, 53, 54, 55];
const participantsNow = (c: FakeCloud) => c.meetings.reduce((n, m) => n + m.participants, 0);

test(`generation change at flat load (${FLAT_SEEDS.length} seeded runs): the replacement host brings its own capacity, every g1 host leaves while the load stays, at most maxHosts + 1`, async () => {
  for (const seed of FLAT_SEEDS) {
    const random = mulberry32(seed);
    let generation = 'g1';
    const s = sim(random, { slots: FLAT_SLOTS, params: () => params({ minHosts: 1, maxHosts: 3, generation }) });
    let minute = 0;
    const gen = (c: FakeCloud) => { if (minute++ % 6 === 0) c.createMeeting(22 + Math.floor(random() * 7), 55 + Math.floor(random() * 11), false); };
    await day(s, 3 * 60, gen);
    assert.equal(on(s, 'g1'), 3, `seed ${seed}: the flat load holds all three g1 hosts`);
    assert.ok(!s.logs.slice(-60 * 4).some((l) => l.includes('done Cordon')), `seed ${seed}: no scale-in at flat load before the change`);
    generation = 'g2';
    let peak = 0;
    let [low, high] = [Infinity, 0];
    let doneAfter: number | undefined;
    for (let t = 1; t <= 12 * 60 && doneAfter === undefined; t++) {
      await s.tick({ gen });
      peak = Math.max(peak, on(s));
      [low, high] = [Math.min(low, participantsNow(s.cloud)), Math.max(high, participantsNow(s.cloud))];
      if (on(s, 'g1') === 0 && running(s, 'g1') === 0) doneAfter = t;
    }
    assert.ok(doneAfter !== undefined, `seed ${seed}: g1 hosts still on after 12 hours of flat load`);
    assert.ok(low >= 180 && high <= 320, `seed ${seed}: the load was not flat (${low} to ${high} participants)`);
    assert.equal(peak, 4, `seed ${seed}: peak ${peak}, not maxHosts + 1`);
    assert.equal(on(s, 'g2'), 3, `seed ${seed}: g2 carries the load`);
    assertPromises(s);
    assert.deepEqual(s.errors, [], `seed ${seed}`);
  }
});

// Burst scenarios: many participants join within minutes, with the example scaler
// values but seatsPerHost 120 (pinned in params(), scaler-world.ts). Before the fix one host started at a time, each after the previous one was ACTIVE: in A the third host was
// enabled 17 minutes after the burst began, in D the eighth after 36. Now a start for load starts what the missing
// seats need in one run. What the burst already put on the running host stays there (Scalelite never moves a
// meeting); reserveSeats has to cover the arrivals during one start (cdk/README.md, Scaler).
// owner-order: 2026-11-16
async function burst(slots: { slot: string; az: string; warm?: boolean }[], p: ScalerParams, classes: number, perMinute: number) {
  const s = sim(mulberry32(7), { slots, params: () => p });
  for (let t = 0; t < 30; t++) await s.tick(); // the minimum serves, the warm pools are full
  const startedAt: Record<string, number> = {};
  const enabledAt: Record<string, number> = {};
  const before = new Set(slots.filter((x) => desiredOf(s, x.slot) === 1).map((x) => x.slot));
  let queue = classes;
  let refused = 0;
  for (let t = 1; t <= 20; t++) {
    await s.tick({ gen: (c) => { for (let k = 0; k < perMinute && queue > 0; k++, queue--) if (!c.createMeeting(30, 90, false, 8)) refused++; } });
    for (const { slot } of slots) {
      if (before.has(slot)) continue;
      if (desiredOf(s, slot) === 1) startedAt[slot] ??= t;
      if (serverOf(s, slot)?.state === 'enabled' && serverOf(s, slot)!.online) enabledAt[slot] ??= t;
    }
  }
  assertPromises(s);
  assert.deepEqual(s.errors, []);
  return { startedAt, enabledAt, refused };
}

test('burst A: 10 classes of 30 in 2 minutes on the example stage (one host, maxHosts 3): both other hosts start in the same run', async () => {
  const slots = [{ slot: 'g1-1', az: 'eu-central-1a', warm: true }, { slot: 'g1-2', az: 'eu-central-1b' }, { slot: 'g1-3', az: 'eu-central-1a' }];
  const { startedAt, enabledAt, refused } = await burst(slots, params({ minHosts: 1, maxHosts: 3 }), 10, 5);
  assert.equal(refused, 0);
  assert.deepEqual(Object.keys(startedAt).sort(), ['g1-1', 'g1-3']);
  assert.equal(startedAt['g1-1'], startedAt['g1-3'], `started at t+${startedAt['g1-1']} and t+${startedAt['g1-3']}`);
  assert.ok(startedAt['g1-1'] <= 2, `first start at t+${startedAt['g1-1']}`);
  assert.ok(Math.max(...Object.values(enabledAt)) <= 10, `enabled at ${JSON.stringify(enabledAt)} (17 before the fix)`);
});

test('burst D: 900 participants in 3 minutes, maxHosts 8 with warm pools: all 8 hosts on within 4 minutes, enabled within 10', async () => {
  const slots = Array.from({ length: 8 }, (_, i) => ({ slot: `g1-${i + 1}`, az: i % 2 === 0 ? 'eu-central-1a' : 'eu-central-1b', warm: true }));
  const { startedAt, enabledAt } = await burst(slots, params({ minHosts: 1, maxHosts: 8 }), 30, 10);
  assert.equal(Object.keys(startedAt).length, 7);
  assert.ok(Math.max(...Object.values(startedAt)) <= 4, `started at ${JSON.stringify(startedAt)}`);
  assert.equal(Object.keys(enabledAt).length, 7);
  assert.ok(Math.max(...Object.values(enabledAt)) <= 10, `enabled at ${JSON.stringify(enabledAt)} (36 before the fix)`);
});

// owner-order: 2026-11-18 (O-9, O-10): hosts replaced by their age, only inside a maintenance window, the meeting runs on.
test('maintenance: an old host with a meeting is replaced only inside the window; the replacement serves first, the meeting runs to its end, then the old host leaves', async () => {
  // T0 is Thursday 11:00 Berlin; the window is Thursday 13:00 to 15:00; a host is old after one hour.
  const PM = params({ minHosts: 1, maxHosts: 4, maintenance: { timeZone: 'Europe/Berlin', windows: [{ days: ['thu'], fromHour: 13, toHour: 15 }], hostMaxAgeHours: 1 } });
  const s = sim(mulberry32(7), { params: () => PM });
  for (let t = 0; t < 12; t++) await s.tick();
  assert.equal(serverOf(s, 'g1-1')?.state, 'enabled');
  const first = hostOf(s, 'g1-1')!.id;
  const long = s.cloud.createMeeting(5, 180, false)!;
  assert.equal(long.instance, first);
  const on = () => [...s.cloud.groups.values()].filter((g) => g.desired === 1).length;
  let most = 0;
  // Old from about 12:00, but the window opens at 13:00: nothing moves before.
  while (s.cloud.now < T0 + 2 * HOUR - MIN) {
    await s.tick();
    most = Math.max(most, on());
  }
  assert.deepEqual([serverOf(s, 'g1-1')?.state, on()], ['enabled', 1], 'outside the window the old host stays and nothing starts');
  let cordonedAt = 0;
  let replacementEnabled = 0;
  let releasedAt = 0;
  let later: ReturnType<FakeCloud['createMeeting']>;
  for (let t = 0; t < 4 * 60; t++) {
    await s.tick();
    most = Math.max(most, on());
    const replacement = [...s.cloud.groups.values()].find((g) => g.slot !== 'g1-1' && g.desired === 1);
    if (!replacementEnabled && replacement && serverOf(s, replacement.slot)?.state === 'enabled') replacementEnabled = s.cloud.now;
    if (!cordonedAt && serverOf(s, 'g1-1')?.state === 'cordoned') {
      cordonedAt = s.cloud.now;
      assert.ok(s.cloud.meetings.some((m) => m.id === long.id), 'the meeting still runs when its host is cordoned');
      later = s.cloud.createMeeting(3, 30, false);
    }
    if (!releasedAt && desiredOf(s, 'g1-1') === 0) releasedAt = s.cloud.now;
  }
  assert.ok(replacementEnabled > 0 && replacementEnabled <= cordonedAt, 'the replacement serves before the old host is cordoned');
  assert.ok(cordonedAt >= T0 + 2 * HOUR && cordonedAt < T0 + 4 * HOUR, 'cordoned inside the window');
  assert.notEqual(later!.instance, first, 'a new meeting goes to the replacement');
  assert.ok(releasedAt >= long.endsAt + PM.quietMin * MIN, 'released only after the meeting ended and the quiet time passed');
  assert.ok(most <= 2, `at most one replacement at a time, ${most} hosts on`);
  assert.ok(s.logs.some((l) => l.includes('done Cordon g1-1')));
  assertPromises(s);
});

// M02, owner-order: 2026-11-18 (O-11): the meetings on a host closed for its age hear it once, in their public chat.
test('maintenance with chatMessage: when the old host is cordoned, each of its meetings gets the configured text once; the meetings run on', async () => {
  const MESSAGE = 'Maintenance notice: this server is being replaced. The meeting continues.';
  const PM = params({ minHosts: 1, maxHosts: 4, maintenance: { timeZone: 'Europe/Berlin', windows: [{ days: ['thu'], fromHour: 13, toHour: 15 }], hostMaxAgeHours: 1, chatMessage: MESSAGE } });
  const s = sim(mulberry32(11), { params: () => PM });
  s.cloud.chatMessage = MESSAGE;
  for (let t = 0; t < 12; t++) await s.tick();
  const first = hostOf(s, 'g1-1')!.id;
  const a = s.cloud.createMeeting(5, 300, false)!;
  const b = s.cloud.createMeeting(2, 300, false)!;
  let cordonedAt = 0;
  for (let t = 0; t < 3 * 60 && !cordonedAt; t++) {
    await s.tick();
    if (serverOf(s, 'g1-1')?.state === 'cordoned') cordonedAt = s.cloud.now;
  }
  assert.ok(cordonedAt > 0, 'the old host was cordoned inside the window');
  for (let t = 0; t < 60; t++) await s.tick();
  assert.deepEqual(s.cloud.chats.map((c) => [c.meeting, c.instance, c.message, c.at]).sort(), [[a.id, first, MESSAGE, cordonedAt], [b.id, first, MESSAGE, cordonedAt]].sort());
  assert.equal(s.cloud.meetings.filter((m) => m.instance === first).length, 2, 'both meetings run on');
  assert.ok(s.logs.filter((l) => l.includes('done Chat g1-1')).length === 2);
  assertPromises(s);
});

// recording.offHost (landing S1-06d): archive, sanity and the copy to ready/ run on the host after the meeting, and the
// host's API shows none of them. quietMin alone lets the host go while they run; recordingHoldMin keeps it until the
// hand-off holds the recording (ready/, queued/ or done/), or until the hold is over.
const HOLD_P = { ...P, recordingHoldMin: 60 };
const offHostSim = (random = mulberry32(1), hold = true) => {
  const s = sim(random, { params: () => (hold ? HOLD_P : P) });
  s.cloud.offHost = true;
  return s;
};
/** The drain of twoHostsThenDrain, with the recording's archive and copy taking `archiveMin` minutes after its meeting. */
async function drainWithArchive(s: Sim, archiveMin: number) {
  const small = await twoHostsThenDrain(s);
  while (s.cloud.meetings.some((m) => m.id === small.id)) await s.tick();
  const r = s.cloud.recordings.find((x) => x.meeting === small.id && x.archiving)!;
  assert.ok(r, 'the recording is archived on its host');
  r.readyAt = s.cloud.now + archiveMin * MIN;
  let releasedAt = 0;
  for (let t = 0; t < 150; t++) {
    await s.tick();
    if (desiredOf(s, 'g1-2') === 0 && !releasedAt) releasedAt = s.cloud.now;
  }
  return { readyAt: r.readyAt, releasedAt };
}

test('host goes before processing ends: with quietMin alone the host leaves while its recording is archived, and the recording is lost', async () => {
  const s = offHostSim(mulberry32(1), false);
  const { readyAt, releasedAt } = await drainWithArchive(s, 35);
  assert.ok(releasedAt > 0 && releasedAt < readyAt, `released ${releasedAt}, ready ${readyAt}`);
  assert.equal(s.cloud.lostRecordings, 1);
  assert.equal(s.cloud.handedOff, 0);
  // Without recordingHoldMin the scaler never asks the hand-off (mutant V19 of S1-06d-verify).
  assert.deepEqual(s.cloud.handedQuestions, []);
});

test('host goes before processing ends: recordingHoldMin keeps the host until ready/<id> exists, then it leaves; nothing lost', async () => {
  const s = offHostSim();
  const { readyAt, releasedAt } = await drainWithArchive(s, 35);
  assert.ok(releasedAt >= readyAt, `released ${releasedAt}, ready ${readyAt}`);
  assert.ok(releasedAt - readyAt <= 3 * MIN, 'and goes within minutes of the hand-off');
  assert.equal(s.cloud.handedOff, 1);
  assert.ok(s.cloud.handedQuestions.length > 0 && s.cloud.handedQuestions.every((keys) => keys.length > 0), 'asked only with keys');
  assert.ok(s.cloud.metrics.flat().every((m) => m.MetricName !== 'HandoffHoldExpired' || m.Value === 0));
  assertPromises(s);
});

test('host goes before processing ends: a hand-off that never answers holds the host for recordingHoldMin, then it leaves (HandoffHoldExpired 1)', async () => {
  const s = offHostSim();
  s.cloud.handoffDown = true;
  const { readyAt, releasedAt } = await drainWithArchive(s, 20);
  assert.ok(releasedAt >= readyAt, 'the archive ended before the hold');
  const expired = s.cloud.metrics.flat().filter((m) => m.MetricName === 'HandoffHoldExpired' && m.Value! > 0);
  assert.equal(expired.length, 1);
  assert.ok(s.cloud.metrics.flat().every((m) => m.MetricName !== 'PendingHandoffs' || m.Value === 0), 'PendingHandoffs left out while a key is pending and the hand-off unknown');
  assertPromises(s);
});

test('host goes before processing ends: a hand-off function that hangs (landing S1-06e) ends each run at its deadline, and the host stays while its recording is archived', { timeout: 120_000 }, async () => {
  // 16 s left at the question: its deadline is 1 s (HANDOFF_RESERVE_MS 15 s). quietMin 1, so that a run that took the
  // timeout for "handed" would release the host within these minutes.
  const s = sim(mulberry32(1), { params: () => ({ ...HOLD_P, quietMin: 1 }), remainingMs: 16_000 });
  s.cloud.offHost = true;
  const small = await twoHostsThenDrain(s);
  while (s.cloud.meetings.some((m) => m.id === small.id)) await s.tick();
  const r = s.cloud.recordings.find((x) => x.meeting === small.id && x.archiving)!;
  r.readyAt = s.cloud.now + 30 * MIN;
  s.cloud.handoffHang = true;
  for (let t = 0; t < 6; t++) {
    const started = Date.now();
    await s.tick();
    assert.ok(Date.now() - started < 8_000, `minute ${t}: the runs end at their deadline`);
  }
  assert.equal(desiredOf(s, 'g1-2'), 1, 'held while the hand-off is unknown');
  assert.ok(s.logs.some((l) => l.includes('hand-off: unknown (hand-off files: no answer within 1000 ms)')));
  s.cloud.handoffHang = false;
  let releasedAt = 0;
  for (let t = 0; t < 40 && !releasedAt; t++) {
    await s.tick();
    if (desiredOf(s, 'g1-2') === 0) releasedAt = s.cloud.now;
  }
  assert.ok(releasedAt >= r.readyAt, 'released only after ready/<id>');
  assert.equal(s.cloud.handedOff, 1);
  assertPromises(s);
});

// Greenlight 3.9.1 creates every room recordable (S1-06d-verify finding 2): most meetings carry <recording>true</recording>
// without anyone starting the recording. The evening scale-in from 4 hosts to the minimum of 1, every meeting
// recordable and none recorded; each host's archive takes the fake's 2 to 40 minutes. Scale-in is serial (a draining
// host holds back the next cordon), so every minute a host is held is paid once per host.
async function evening(hold: boolean, markers: boolean) {
  const s = sim(mulberry32(7), { params: () => (hold ? HOLD_P : P) });
  s.cloud.offHost = true;
  s.cloud.norecordMarkers = markers;
  const on = () => [...s.cloud.groups.values()].filter((g) => g.desired === 1).length;
  const day = (c: FakeCloud) => { if (c.meetings.reduce((n, m) => n + m.participants, 0) < 330) c.createMeeting(30, 600, true, 0, false); };
  for (let t = 0; t < 180; t++) await s.tick({ gen: day });
  const peak = on();
  for (const m of s.cloud.meetings) m.endsAt = s.cloud.now + MIN;
  let minutes = 0;
  let hostMinutes = 0;
  while (on() > 1 && minutes < 24 * 60) {
    await s.tick();
    minutes++;
    hostMinutes += on();
  }
  return { peak, minutes, hostMinutes, marked: s.cloud.norecordMarked, expired: s.cloud.metrics.flat().filter((m) => m.MetricName === 'HandoffHoldExpired').reduce((n, m) => n + m.Value!, 0), s };
}

test('evening scale-in 4 -> 1, recordable meetings nobody recorded (landing S1-06e): with the norecord markers recordingHoldMin no longer holds each host its full hold', async () => {
  const alone = await evening(false, true);
  const unmarked = await evening(true, false);
  const marked = await evening(true, true);
  console.log(`evening 4 -> 1: quietMin alone ${alone.minutes} min / ${alone.hostMinutes} host-min; recordingHoldMin 60 without markers ${unmarked.minutes} / ${unmarked.hostMinutes} (HandoffHoldExpired ${unmarked.expired}); with markers ${marked.minutes} / ${marked.hostMinutes} (${marked.marked} markers, HandoffHoldExpired ${marked.expired})`);
  for (const r of [alone, unmarked, marked]) assert.equal(r.peak, 4);
  // Without markers each key waits its hold from its meeting's end (S1-06d: from the host's idleSince, 426 host-min).
  assert.ok(unmarked.hostMinutes - alone.hostMinutes >= 120, 'without markers every scale-in waits the hold');
  // With them a host waits for its archive only (the fake's 2 to 40 minutes): less than half the extra cost.
  assert.ok(marked.hostMinutes - alone.hostMinutes <= (unmarked.hostMinutes - alone.hostMinutes) / 2, 'with markers the hold ends when the archive does');
  assert.equal(marked.expired, 0, 'no hold ran out: every key was handed or marked');
  assert.ok(marked.marked >= 3);
  assertPromises(marked.s);
});

test('host goes before processing ends, random days (seeds 31-35) with failures: no recording lost on a released host, the hand-off gets them all', async () => {
  let handed = 0;
  let unmarked = 0;
  for (const seed of [31, 32, 33, 34, 35]) {
    const random = mulberry32(seed);
    const s = offHostSim(random);
    s.cloud.faults = { probeTimeout: 0.03, scalelite5xx: 0.03, throttle: 0.02, lostAnswer: 0.05 };
    const gen = (c: FakeCloud) => {
      const minute = Math.round(c.now / MIN);
      if (random() < 0.2 * (1 + Math.sin((2 * Math.PI * minute) / (12 * 60)))) {
        // Recordable meetings, one in five without a recording started (nothing to hand off).
        const marks = random() >= 0.2;
        if (c.createMeeting(2 + Math.floor(random() * 40), 10 + Math.floor(random() * 110), random() < 0.5, Math.floor(random() * 5), marks) && !marks) unmarked++;
      }
      // Now and then the hand-off files function does not answer.
      c.handoffDown = random() < 0.05;
    };
    for (let t = 0; t < 24 * 60; t++) await s.tick({ gen });
    handed += s.cloud.handedOff;
    assertPromises(s);
  }
  assert.ok(handed > 100, `handed off ${handed}`);
  assert.ok(unmarked > 0);
});

// Landing S1-06j (REC-1): a recordable meeting nobody recorded, its archive done 1 minute after the end (REC-1: the
// marker comes 6 to 15 s after archive). With its marker norecord/<id> HandoffSlow stays 0; with the host's program
// recording_norecord dead (no marker) it counts the key from about 10 minutes after the end, 50 minutes before
// HandoffHoldExpired, while the drained host is still held.
async function unrecorded(markers: boolean) {
  const s = offHostSim();
  s.cloud.norecordMarkers = markers;
  const small = await twoHostsThenDrain(s);
  small.marks = false;
  while (s.cloud.meetings.some((m) => m.id === small.id)) await s.tick();
  const endedAt = s.cloud.now;
  s.cloud.recordings.find((x) => x.meeting === small.id && x.archiving)!.readyAt = endedAt + MIN;
  const seen: { at: number; name: string; value: number }[] = [];
  let releasedAt = 0;
  for (let t = 0; t < 90; t++) {
    const before = s.cloud.metrics.length;
    await s.tick();
    for (const m of s.cloud.metrics.slice(before).flat()) seen.push({ at: (s.cloud.now - endedAt) / MIN, name: m.MetricName!, value: m.Value! });
    if (desiredOf(s, 'g1-2') === 0 && !releasedAt) releasedAt = (s.cloud.now - endedAt) / MIN;
  }
  const first = (name: string) => seen.find((m) => m.name === name && m.value > 0)?.at;
  return { s, seen, releasedAt, firstSlow: first('HandoffSlow'), firstExpired: first('HandoffHoldExpired') };
}

test('a dead recording_norecord shows in HandoffSlow about 10 minutes after the meeting, long before HandoffHoldExpired; with its marker HandoffSlow stays 0', async () => {
  const marked = await unrecorded(true);
  assert.equal(marked.s.cloud.norecordMarked, 1);
  assert.equal(marked.firstSlow, undefined, 'with the marker no key is slow');
  assert.ok(marked.seen.some((m) => m.name === 'HandoffSlow' && m.value === 0), 'HandoffSlow is written as 0');
  assert.ok(marked.releasedAt > 0 && marked.releasedAt <= HOLD_P.quietMin + 2, `released ${marked.releasedAt} min after the end`);
  const dead = await unrecorded(false);
  console.log(`unrecorded meeting: with marker released ${marked.releasedAt} min after the end, HandoffSlow never above 0; without marker first HandoffSlow ${dead.firstSlow} min, first HandoffHoldExpired ${dead.firstExpired} min, released ${dead.releasedAt} min`);
  assert.equal(dead.s.cloud.norecordMarked, 0);
  assert.ok(dead.firstSlow !== undefined && dead.firstSlow >= 10 && dead.firstSlow <= 12, `first HandoffSlow ${dead.firstSlow} min after the end`);
  assert.ok(dead.firstExpired !== undefined && dead.firstExpired - dead.firstSlow! >= 45, `HandoffHoldExpired ${dead.firstExpired} min after the end`);
  // Counted every run in between (the alarm's 5-minute Maximum never sees a gap), and 0 again once the key left the tag.
  const between = dead.seen.filter((m) => m.name === 'HandoffSlow' && m.at >= dead.firstSlow! && m.at < dead.firstExpired!);
  assert.ok(between.length >= 45 && between.every((m) => m.value === 1), JSON.stringify(between.filter((m) => m.value !== 1)));
  assert.ok(dead.seen.filter((m) => m.name === 'HandoffSlow' && m.at > dead.firstExpired!).every((m) => m.value === 0));
  assertPromises(dead.s);
});
