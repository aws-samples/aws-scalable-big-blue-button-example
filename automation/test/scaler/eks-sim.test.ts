// End-to-end simulation of the scaler on platform eks (landing E07): the real handler index.scalerEks (observe-eks,
// decide, act-eks) once a minute against the world of fake-eks.ts, whose kube function is the real src/kube.ts against a
// fake Kubernetes API on 127.0.0.1. The promises of scaler-sim.test.ts hold here too: nobody is on a host when it ends,
// no recording in processing is lost, no step repeats; and the ones of eks-design.md 16.6: a swap in the maintenance
// window and a node that expires while a meeting runs on it keep that meeting running.
// owner-order: 2026-11-18 (O-9 to O-11, eks-design.md 16), 2026-11-10 (A4: never end a meeting)
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { runScalerEks } from '../../src/handlers/scaler-eks.ts';
import type { ScalerParams } from '../../src/scaler-types.ts';
import { HOUR, params, seeded, T0 } from '../scaler-world.ts';
import { DOMAIN, MIN } from './fake-cloud.ts';
import type { FakeMeeting } from './fake-cloud.ts';
import { EKS_ENV, FakeEks } from './fake-eks.ts';

const SLOTS = [{ slot: 'g1-1', az: 'eu-central-1a' }, { slot: 'g1-2', az: 'eu-central-1b' }, { slot: 'g1-3', az: 'eu-central-1a' }, { slot: 'g1-4', az: 'eu-central-1b' }];
// Platform eks needs maintenance (config loader); a window that never opens unless a test sets one.
const NEVER = { timeZone: 'Europe/Berlin', windows: [{ days: ['sun' as const], fromHour: 3, toHour: 4 }], hostMaxAgeHours: 168 };
const P = params({ minHosts: 1, maxHosts: 4, maintenance: NEVER, urgentAgeHours: 420 });

const worlds: FakeEks[] = [];
after(async () => { for (const w of worlds) await w.stop(); });

interface Sim { cloud: FakeEks; errors: string[]; logs: string[]; tick: (gen?: (c: FakeEks) => void) => Promise<void> }
async function sim(p: ScalerParams = P, random = seeded(1).next): Promise<Sim> {
  const cloud = await new FakeEks(SLOTS, random).start();
  worlds.push(cloud);
  const errors: string[] = [];
  const logs: string[] = [];
  return {
    cloud, errors, logs,
    tick: async (gen) => {
      cloud.advance(gen as never);
      try {
        await runScalerEks({}, () => 50_000, { env: EKS_ENV, params: p }, cloud.eksDeps((l) => logs.push(`${cloud.time()} ${l}`)));
      } catch (e) {
        errors.push(`${cloud.time()} ${(e as Error).message}`);
      }
    },
  };
}
const serverOf = (s: Sim, slot: string) => s.cloud.servers.find((x) => x.url === `https://${slot}.bbb.${DOMAIN}/bigbluebutton/api`);
const assertPromises = (s: Sim) => {
  assert.deepEqual(s.cloud.violations, [], 'nobody on a host when it ends');
  assert.deepEqual(s.cloud.repeated, [], 'no step repeated');
  assert.equal(s.cloud.lostRecordings, 0, 'no recording lost');
};
const running = (s: Sim, m: FakeMeeting) => s.cloud.meetings.some((x) => x.id === m.id);

test('eks: cold start, scale-out for load, scale-in with a participant: the meeting runs to its end, the idle pod gets one DELETE with 30 s', async () => {
  const s = await sim();
  for (let t = 0; t < 12; t++) await s.tick();
  assert.equal(s.cloud.replicas('g1-1'), 1);
  assert.equal(serverOf(s, 'g1-1')?.state, 'enabled');
  assert.ok(s.cloud.annotations('g1-1')['bbb-scaler/startedAt'], 'the start time is an annotation of the Deployment');
  const big = s.cloud.createMeeting(70, 600, false)!;
  s.cloud.createMeeting(10, 3000, false);
  for (let t = 0; t < 14; t++) await s.tick();
  const second = SLOTS.find((x) => x.slot !== 'g1-1' && s.cloud.replicas(x.slot) === 1)!.slot;
  assert.equal(serverOf(s, second)?.state, 'enabled', 'a second host for load');
  const small = s.cloud.createMeeting(3, 40, true)!;
  assert.equal(small.instance, s.cloud.hostOf(second)!.id, 'the new meeting is on the new host');
  big.endsAt = s.cloud.now + MIN;
  let cordonedAt = 0;
  let releasedAt = 0;
  for (let t = 0; t < 120; t++) {
    await s.tick();
    if (!cordonedAt && serverOf(s, second)?.state === 'cordoned') {
      cordonedAt = s.cloud.now;
      assert.ok(running(s, small), 'the participant is still in the meeting when the host is cordoned');
    }
    if (!releasedAt && s.cloud.replicas(second) === 0) releasedAt = s.cloud.now;
  }
  if (process.env.EKS_DEBUG) console.log(JSON.stringify({ cordonedAt, releasedAt, ends: small.endsAt, second, errors: s.errors.slice(0, 5), logs: s.logs.filter((l) => /done|failed|decided|skipped/.test(l)).slice(-30) }, null, 1));
  assert.ok(cordonedAt > 0 && releasedAt > small.endsAt, 'released only after the meeting ended');
  assert.equal(s.cloud.hostOf(second), undefined, 'its pod and node are gone');
  assert.deepEqual(s.cloud.podDeletes.map(({ instance, ...d }) => d), [{ slot: second, graceSeconds: 30, meetings: 0, by: 'scaler' }], 'one DELETE, by the scaler, short grace, nobody on it');
  assert.equal(s.cloud.replicas('g1-1'), 1, 'the minimum stays');
  assert.ok(s.cloud.listChanges.length >= 2, 'the own-hosts list followed the nodes');
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

// Landing E12b (E09b-verify point 2): a node without ExternalIP leaves the own-hosts list, so OwnHostsDrift stays 0;
// NodesWithoutExternalIp counts it in the same run's metrics.
test('eks: a slot pod\'s node without ExternalIP is left out of the own-hosts list with drift 0 and counted in NodesWithoutExternalIp', async () => {
  const s = await sim();
  for (let t = 0; t < 12; t++) await s.tick();
  const last = (name: string) => s.cloud.metrics.at(-1)!.find((m) => m.MetricName === name)?.Value;
  assert.equal(s.cloud.replicas('g1-1'), 1);
  assert.equal(last('NodesWithoutExternalIp'), 0);
  assert.equal(last('OwnHostsDrift'), 0);
  const host = s.cloud.hostOf('g1-1')!;
  delete host.publicIp;
  await s.tick();
  assert.equal(last('NodesWithoutExternalIp'), 1);
  assert.equal(last('OwnHostsDrift'), 0, 'the list follows the target, which leaves the node out');
  // Landing T15 (E12b verifier mutant V07): the unit is Count, as for the other counts of the scaler.
  assert.equal(s.cloud.metrics.at(-1)!.find((m) => m.MetricName === 'NodesWithoutExternalIp')?.Unit, 'Count');
  assert.ok(s.logs.some((l) => l.includes(`own hosts: g1-1 ${host.id} has no public IPv4 yet, not in the list`)));
  assert.deepEqual(s.errors, []);
});

test('eks: a failed own-hosts list read fails the run and leaves OwnHostsDrift out, NodesWithoutExternalIp is still written', async () => {
  const s = await sim();
  for (let t = 0; t < 12; t++) await s.tick();
  delete s.cloud.hostOf('g1-1')!.publicIp;
  const send = s.cloud.ec2.send;
  s.cloud.ec2.send = async (cmd: any) => {
    if (cmd.constructor.name === 'DescribeManagedPrefixListsCommand') throw Object.assign(new Error('not authorized'), { name: 'UnauthorizedOperation' });
    return send(cmd);
  };
  await s.tick();
  assert.match(s.errors.at(-1)!, /1 step\(s\) failed: own hosts: not authorized/);
  const last = s.cloud.metrics.at(-1)!;
  assert.ok(!last.some((m) => m.MetricName === 'OwnHostsDrift'));
  assert.equal(last.find((m) => m.MetricName === 'NodesWithoutExternalIp')?.Value, 1);
});

// owner-order: 2026-11-18 (O-9, O-10): eks-design.md 16.3 and 16.6, the swap in the window on eks.
test('eks: maintenance window swap with a running meeting: the replacement serves first, the meeting runs to its end, then the old pod leaves', async () => {
  const PM = params({ minHosts: 1, maxHosts: 4, maintenance: { timeZone: 'Europe/Berlin', windows: [{ days: ['thu'], fromHour: 13, toHour: 15 }], hostMaxAgeHours: 1 }, urgentAgeHours: 420 });
  const s = await sim(PM, seeded(7).next);
  for (let t = 0; t < 12; t++) await s.tick();
  const first = s.cloud.hostOf('g1-1')!.id;
  const long = s.cloud.createMeeting(5, 180, false)!;
  assert.equal(long.instance, first);
  while (s.cloud.now < T0 + 2 * HOUR - MIN) await s.tick();
  assert.equal(serverOf(s, 'g1-1')?.state, 'enabled', 'outside the window the old host stays');
  let cordonedAt = 0;
  let replacementEnabled = 0;
  let releasedAt = 0;
  for (let t = 0; t < 4 * 60; t++) {
    await s.tick();
    const replacement = SLOTS.find((x) => x.slot !== 'g1-1' && s.cloud.replicas(x.slot) === 1);
    if (!replacementEnabled && replacement && serverOf(s, replacement.slot)?.state === 'enabled') replacementEnabled = s.cloud.now;
    if (!cordonedAt && serverOf(s, 'g1-1')?.state === 'cordoned') {
      cordonedAt = s.cloud.now;
      assert.ok(running(s, long), 'the meeting still runs when its host is cordoned');
    }
    if (!releasedAt && s.cloud.replicas('g1-1') === 0) releasedAt = s.cloud.now;
  }
  assert.ok(replacementEnabled > 0 && replacementEnabled <= cordonedAt, 'the replacement serves before the old host is cordoned');
  assert.ok(cordonedAt >= T0 + 2 * HOUR && cordonedAt < T0 + 4 * HOUR, 'cordoned inside the window');
  assert.ok(releasedAt >= long.endsAt + PM.quietMin * MIN, 'released only after the meeting and the quiet time');
  assert.deepEqual(s.cloud.podDeletes.filter((d) => d.instance === first).map((d) => [d.by, d.graceSeconds, d.meetings]), [['scaler', 30, 0]], 'the old pod: one DELETE, short grace, empty');
  assert.ok(s.cloud.podDeletes.every((d) => d.meetings === 0 && d.by === 'scaler'), 'no pod deleted with a meeting, none with its full grace');
  assertPromises(s);
});

// owner-order: 2026-11-18, eks-design.md 16.6 (E10 PE1 in the fake): expireAfter 45 min, terminationGracePeriod 30 min.
async function expiry(deregister: boolean) {
  const s = await sim();
  s.cloud.expireAfterMs = 45 * MIN;
  s.cloud.terminationGracePeriodMs = 30 * MIN;
  s.cloud.deregisterTerminating = deregister;
  for (let t = 0; t < 12; t++) await s.tick();
  const host = s.cloud.hostOf('g1-1')!;
  // A meeting of 20 minutes that starts 5 minutes before the node expires.
  while (s.cloud.now - host.createdAt < 40 * MIN) await s.tick();
  const meeting = s.cloud.createMeeting(1, 20, false)!;
  assert.equal(meeting.instance, host.id);
  let drainedAt = 0;
  let replaced = false;
  let lostAt = 0;
  for (let t = 0; t < 60; t++) {
    await s.tick();
    if (!drainedAt && s.cloud.podDeletes.some((d) => d.by === 'expiry')) drainedAt = s.cloud.now;
    if (!lostAt && s.cloud.now < meeting.endsAt && !running(s, meeting)) lostAt = s.cloud.now;
    if (drainedAt && SLOTS.some((x) => serverOf(s, x.slot)?.state === 'enabled' && s.cloud.hostOf(x.slot) && s.cloud.hostOf(x.slot)!.id !== host.id)) replaced = true;
  }
  assert.ok(drainedAt > 0 && drainedAt < meeting.endsAt, 'the expiry came while the meeting ran');
  assert.equal(s.cloud.podDeletes.filter((d) => d.by === 'scaler' && d.instance === host.id).length, 0, 'the scaler sent no DELETE of its own to the expiring pod (F-3: it could not shorten its drain)');
  assert.ok(s.cloud.podDeletes.every((d) => d.by !== 'scaler' || d.meetings === 0), 'the scaler deleted only empty pods');
  assert.ok(replaced, 'a replacement host serves new meetings');
  assert.notEqual(s.cloud.hostOf('g1-1')?.id, host.id, 'the expired node is gone after its grace');
  assert.deepEqual(s.cloud.repeated, []);
  return { s, lostAt, drainedAt };
}

test('eks: simulated node expiry with a running meeting, the binding keeping the pod registered (eks-design.md 16.6): the meeting runs to its end', async () => {
  const { s, lostAt } = await expiry(false);
  assert.equal(lostAt, 0, 'the meeting ran through the drain');
  assertPromises(s);
});

test('eks: simulated node expiry when the binding deregisters the draining pod: the ALB path ends, Scalelite takes the host offline within 2 polls (known limit, E10 measures it)', async () => {
  const { s, lostAt, drainedAt } = await expiry(true);
  assert.ok(lostAt > 0 && lostAt - drainedAt <= 3 * MIN, `lost ${(lostAt - drainedAt) / MIN} min after the drain`);
  assert.equal(s.cloud.violations.length, 1);
  assert.match(s.cloud.violations[0], /Scalelite took .*g1-1.* offline and ended 1 meeting/);
});

// regression: PE2f finding F3 (stage pe2, 2026-12-07, landing F16): node terminationGracePeriod 2h, pod grace 1h. The
// node got the taint karpenter.sh/disrupted at its expiry, the pod kept no deletionTimestamp for an hour, and the scaler
// saw nothing until Karpenter deleted the pod: g1-2 stayed enabled in Scalelite and took new meetings. The values here
// are PE2f's, the expiry at 45 min of age.
async function optionC(meetingMin: number) {
  const s = await sim();
  s.cloud.expireAfterMs = 45 * MIN;
  s.cloud.podGraceMs = HOUR;
  s.cloud.terminationGracePeriodMs = 2 * HOUR;
  for (let t = 0; t < 12; t++) await s.tick();
  const host = s.cloud.hostOf('g1-1')!;
  while (s.cloud.now - host.createdAt < 40 * MIN) await s.tick();
  const meeting = s.cloud.createMeeting(1, meetingMin, false)!;
  assert.equal(meeting.instance, host.id);
  let cordonedAt = 0;
  let lostAt = 0;
  let later: FakeMeeting | undefined;
  const deleteAt: Record<string, number> = {};
  for (let t = 0; t < 150; t++) {
    const before = s.cloud.podDeletes.length;
    await s.tick();
    for (const d of s.cloud.podDeletes.slice(before)) if (d.instance === host.id) deleteAt[d.by] = s.cloud.now;
    if (!cordonedAt && serverOf(s, 'g1-1')?.state === 'cordoned') {
      cordonedAt = s.cloud.now;
      assert.ok(running(s, meeting), 'the meeting still runs when its host is cordoned');
    }
    if (cordonedAt && !later && s.cloud.now - cordonedAt >= 5 * MIN) later = s.cloud.createMeeting(2, 10, false);
    if (!lostAt && s.cloud.now < meeting.endsAt && !running(s, meeting)) lostAt = s.cloud.now;
  }
  const expiredAt = s.cloud.expiredAt.get(host.id)!;
  assert.ok(expiredAt > 0 && expiredAt < meeting.endsAt, 'the node expired while the meeting ran');
  assert.ok(cordonedAt >= expiredAt && cordonedAt - expiredAt <= 2 * MIN, `cordoned ${(cordonedAt - expiredAt) / MIN} min after the taint`);
  assert.ok(later && later.instance !== host.id, 'a meeting created after the cordon goes to another host');
  assert.ok(s.cloud.podDeletes.every((d) => d.by !== 'scaler' || d.meetings === 0), 'the scaler deleted only empty pods');
  return { s, host, meeting, expiredAt, cordonedAt, lostAt, deleteAt };
}

test('eks F16: the node of a running meeting expires (option C): the scaler cordons the slot at once, the meeting runs to its end, then the scaler deletes the empty pod with 30 s, before Karpenter would', async () => {
  const { s, host, meeting, expiredAt, lostAt, deleteAt } = await optionC(20);
  assert.equal(lostAt, 0, 'the meeting ran to its end');
  assert.deepEqual(s.cloud.podDeletes.filter((d) => d.instance === host.id).map((d) => [d.by, d.graceSeconds, d.meetings]), [['scaler', 30, 0]], 'one DELETE, by the scaler, short grace, empty');
  assert.ok(deleteAt.scaler >= meeting.endsAt + P.quietMin * MIN, 'after the meeting and the quiet time');
  assert.ok(deleteAt.scaler < expiredAt + HOUR, 'before Karpenter deletes the pod (node deadline minus pod grace)');
  assert.notEqual(s.cloud.hostOf('g1-1')?.id, host.id, 'the Deployment started the successor on another node');
  // The released pod's targets go with it (decide.ts step()): no Enable of the slot before its successor is up, which
  // took the successor for broken 5 minutes later (seen before that fix in this simulation).
  assert.ok(!s.logs.some((l) => /decided: .*MarkBroken\(g1-1\)/.test(l)), 'the successor is not marked broken');
  assert.ok(!s.logs.some((l) => /decided: CompleteHook\(g1-1\) Enable\(g1-1\)/.test(l)), 'no Enable in the run that releases the old pod');
  assertPromises(s);
  assert.deepEqual(s.errors, []);
});

test('eks F16: a meeting that outlasts the expiry by more than eks.forcedDrainHours: cordoned at once, never deleted by the scaler, Karpenter deletes the pod at node deadline minus pod grace (known limit)', async () => {
  const { s, host, expiredAt, lostAt, deleteAt } = await optionC(180);
  assert.deepEqual(s.cloud.podDeletes.filter((d) => d.instance === host.id).map((d) => [d.by, d.graceSeconds, d.meetings]), [['expiry', 3600, 1]], 'only Karpenter deleted it');
  // The world reads the clock before it plays its minute: the DELETE is seen one tick after its minute.
  assert.ok(deleteAt.expiry - expiredAt >= HOUR && deleteAt.expiry - expiredAt <= HOUR + MIN, 'one hour after the expiry, so that the pod grace ends at the node deadline');
  assert.ok(lostAt >= deleteAt.expiry, 'the meeting ran until Karpenter deleted the pod');
  assert.equal(s.cloud.violations.length, 1);
  assert.match(s.cloud.violations[0], /Scalelite took .*g1-1.* offline and ended 1 meeting/);
});

test('eks: a node older than urgentAgeHours is replaced outside any window, its meeting runs to its end, before the node expires', async () => {
  const PU = params({ minHosts: 1, maxHosts: 4, maintenance: NEVER, urgentAgeHours: 1 });
  const s = await sim(PU, seeded(3).next);
  s.cloud.expireAfterMs = 4 * HOUR;
  s.cloud.terminationGracePeriodMs = 30 * MIN;
  for (let t = 0; t < 12; t++) await s.tick();
  const host = s.cloud.hostOf('g1-1')!;
  const meeting = s.cloud.createMeeting(4, 90, false)!;
  let cordonedAt = 0;
  for (let t = 0; t < 3 * 60; t++) {
    await s.tick();
    if (!cordonedAt && serverOf(s, 'g1-1')?.state === 'cordoned') {
      cordonedAt = s.cloud.now;
      assert.ok(running(s, meeting), 'the meeting runs when its host is cordoned');
    }
  }
  assert.ok(cordonedAt >= host.createdAt + HOUR && cordonedAt < host.createdAt + 2 * HOUR, 'cordoned soon after one hour of age');
  assert.equal(s.cloud.podDeletes.filter((d) => d.by === 'expiry').length, 0, 'gone before its expiry');
  assert.deepEqual(s.cloud.podDeletes.filter((d) => d.instance === host.id).map((d) => [d.by, d.meetings]), [['scaler', 0]], 'the old pod went empty, by the scaler');
  assertPromises(s);
});

for (const seed of [11, 23, 47]) {
  test(`eks: a day of random load, seed ${seed}: no meeting or recording lost, no step repeated, never more than maxHosts`, async () => {
    const random = seeded(seed).next;
    // The scaler replaces every node from 3 hours of age on (urgentAgeHours), all day long. No node expires within the
    // day: at full load with every slot taken the swap waits (eks-design.md 16.4, "kein Slot frei"), and an expiry
    // then is the case of the two expiry tests above.
    const s = await sim(params({ minHosts: 1, maxHosts: 4, maintenance: NEVER, urgentAgeHours: 3 }), random);
    s.cloud.expireAfterMs = 30 * HOUR;
    s.cloud.terminationGracePeriodMs = 2 * HOUR;
    let most = 0;
    for (let t = 0; t < 24 * 60; t++) {
      await s.tick((c) => {
        const hour = new Date(c.now).getUTCHours();
        const rate = hour >= 7 && hour < 17 ? 0.25 : 0.03;
        if (random() < rate) c.createMeeting(1 + Math.floor(random() * 40), 10 + Math.floor(random() * 120), random() < 0.3, Math.floor(random() * 5));
      });
      most = Math.max(most, SLOTS.filter((x) => s.cloud.replicas(x.slot) === 1).length);
    }
    assert.ok(most <= P.maxHosts);
    assert.ok(s.cloud.podDeletes.length >= 4, `hosts came and went (${s.cloud.podDeletes.length})`);
    for (const d of s.cloud.podDeletes.filter((x) => x.by === 'scaler')) assert.equal(d.meetings, 0, 'the scaler deleted only empty pods');
    assertPromises(s);
    assert.deepEqual(s.errors, []);
  });
}
