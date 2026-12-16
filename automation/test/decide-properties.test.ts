// Safety invariants of decide() over many random observations (seeded, so every failure names a reproducible seed).
// The ProceedHook rule (warm-up hook and warm-pool termination hook).
// The generation change (rules 9a to 9d): maxHosts + 1 only while an old host serves, no start outside
// the active generation, no old host left with desired 1 in its hook, an old host back only when nothing can start.
// owner-order: 2026-11-10 (scaler rules for a generation change)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, decide, inMaintenanceWindow, minimumHosts, SILENT_RELEASE_HOURS } from '../src/decide.ts';
import type { Action, Observation, ScalerParams, SlotObservation } from '../src/scaler-types.ts';
import { ACTION_KINDS } from '../src/scaler-types.ts';
import { apply, changeCase, maintenanceCase, MIN, randomCase, steps } from './scaler-world.ts';

const CASES = 3000;
const CHANGES = 1000;
const MAINTENANCE = 2000;
// Seeds from 1000: any random state; from 50000: a state in the middle of a generation change; from 70000: one
// generation with a maintenance block, hosts young and old (rule 10, owner-order: 2026-11-18, O-9 and O-10).
const cases = [
  ...Array.from({ length: CASES }, (_, i) => ({ seed: 1000 + i, ...randomCase(1000 + i) })),
  ...Array.from({ length: CHANGES }, (_, i) => ({ seed: 50000 + i, ...changeCase(50000 + i) })),
  ...Array.from({ length: MAINTENANCE }, (_, i) => ({ seed: 70000 + i, ...maintenanceCase(70000 + i) })),
];
const maintenanceCases = cases.slice(CASES + CHANGES);
/** Rule 10: inside a window, a host of the active generation at least hostMaxAgeHours old by its first start. */
const agedNow = (s: SlotObservation, p: ScalerParams, now: number) => p.maintenance !== undefined && inMaintenanceWindow(p.maintenance, now)
  && s.slot.startsWith(`${p.generation}-`) && s.launchedAt !== undefined && now - s.launchedAt >= p.maintenance.hostMaxAgeHours * 60 * MIN;
const slotOf = (o: Observation, slot: string) => o.slots.find((s) => s.slot === slot)!;

/** A host may be released only when its own API reports it idle since quietMin, or when it is gone (a serving host
 *  is gone only with no target group healthy and no CPU at the target; a host in its termination hook only when EC2
 *  reports it stopped or after SILENT_RELEASE_HOURS of silence). */
function mayRelease(s: SlotObservation, o: Observation, p: ScalerParams, now: number): boolean {
  if (!s.instance) return true; // no host, nobody on it
  const quietOver = s.tags.idleSince === undefined || now - s.tags.idleSince >= p.quietMin * MIN;
  const idle = s.bbb !== undefined && s.bbb.meetings.length === 0 && s.bbb.processingRecordings === 0
    && s.tags.idleSince !== undefined && quietOver;
  if (s.instance.lifecycle === 'Terminating:Wait') {
    const silentLong = s.tags.offlineSince !== undefined && now - s.tags.offlineSince >= SILENT_RELEASE_HOURS * 60 * MIN;
    return idle || (s.bbb === undefined && o.scaleliteReachable && (s.ec2Stopped === true || silentLong));
  }
  const silent = s.bbb === undefined && !s.targetHealthy && o.scaleliteReachable && quietOver
    && !(s.server !== undefined && s.server.state !== 'disabled' && s.server.online);
  const gone = silent && !s.anyTargetHealthy && !(s.cpuPercent !== undefined && s.cpuPercent >= p.cpuTargetPercent)
    && s.tags.offlineSince !== undefined && now - s.tags.offlineSince >= p.offlineBrokenMin * MIN;
  const startTimedOut = s.desired === 1 && s.server?.state !== 'enabled' && s.server?.state !== 'cordoned' && s.tags.drainSince === undefined
    && s.tags.startedAt !== undefined && now - s.tags.startedAt >= p.startTimeoutMin * MIN;
  return idle || gone || (silent && startTimedOut);
}

const releases = (actions: Action[], o: Observation, p: ScalerParams) => actions.filter((a) => ((a.kind === 'SetDesired' && a.desired === 0) && !holdsOld(o, p, a.slot)) || a.kind === 'Disable' || a.kind === 'CompleteHook');
/** Rule 9c: desired 0 for an old host in its termination hook releases nobody (the hook still holds it). */
const terminating = (s: SlotObservation) => s.instance?.lifecycle === 'Terminating:Wait' || s.instance?.lifecycle === 'Terminating';
const holdsOld = (o: Observation, p: ScalerParams, slot: string) => { const s = slotOf(o, slot); return !slot.startsWith(`${p.generation}-`) && s.desired === 1 && terminating(s); };
/** A host of another generation than the active one serves: during a generation change one more host may run (9a). */
const oldServing = (o: Observation, p: ScalerParams, now: number) => o.slots.some((s) => !s.slot.startsWith(`${p.generation}-`)
  && ['ACTIVE', 'STARTING', 'READY'].includes(classify(s, o.scaleliteReachable, p, now)));

test(`never releases a host with a meeting, a recording in processing or inside quietMin (${CASES} random states, ${CHANGES} in a generation change)`, () => {
  let released = 0;
  for (const { seed, observation, p, now } of cases) {
    for (const a of releases(decide(observation, p, now), observation, p) as { slot: string }[]) {
      const s = slotOf(observation, a.slot);
      assert.ok(s.bbb === undefined || (s.bbb.meetings.length === 0 && s.bbb.processingRecordings === 0) || !s.instance, `seed ${seed}: ${JSON.stringify(a)} on a host with meetings`);
      assert.ok(mayRelease(s, observation, p, now), `seed ${seed}: ${JSON.stringify(a)} not allowed for ${JSON.stringify(s)}`);
      released++;
    }
  }
  assert.ok(released > 100, `only ${released} releases: the generator no longer reaches the rule`);
});

// owner-order: 2026-11-16.
test('desired 0 never for a slot whose host in service lists a meeting; on a host in its hook only through rule 9c or a release', () => {
  let checked = 0;
  for (const { seed, observation, p, now } of cases) {
    for (const a of decide(observation, p, now)) {
      if (a.kind !== 'SetDesired' || a.desired !== 0) continue;
      const s = slotOf(observation, a.slot);
      checked++;
      if (s.instance === undefined || terminating(s)) continue; // out of its target groups already: desired 0 cuts nobody
      assert.ok(s.bbb === undefined || s.bbb.meetings.length === 0, `seed ${seed}: desired 0 on ${a.slot} with ${s.bbb?.meetings.length} meeting(s)`);
    }
  }
  assert.ok(checked > 100, `only ${checked} desired-0 steps: the generator no longer reaches the rule`);
});

test('at most one serving host marked BROKEN for offline per run, none while two or more and more than half look gone', () => {
  let marked = 0;
  let held = 0;
  for (const { seed, observation, p, now } of cases.filter((c) => c.observation.scaleliteReachable)) {
    const serving = observation.slots.filter((s) => ['ACTIVE', 'READY', 'CORDONED'].includes(classify(s, true, p, now)));
    const lookGone = serving.filter((s) => s.bbb === undefined && !s.anyTargetHealthy && !(s.server !== undefined && s.server.state !== 'disabled' && s.server.online)
      && !(s.cpuPercent !== undefined && s.cpuPercent >= p.cpuTargetPercent));
    const shared = lookGone.length >= 2 && lookGone.length * 2 > serving.length;
    const offline = decide(observation, p, now).filter((a) => a.kind === 'MarkBroken' && a.reason === 'offline' && !terminating(slotOf(observation, a.slot)));
    assert.ok(offline.length <= (shared ? 0 : 1), `seed ${seed}: ${offline.length} offline marks, ${lookGone.length} of ${serving.length} look gone`);
    marked += offline.length;
    if (shared) held++;
  }
  assert.ok(marked > 20 && held > 5, `${marked} marks, ${held} shared faults: the generator no longer reaches the rule`);
});

test('with Scalelite unreachable: no Scalelite step, no release, no cordon', () => {
  let unknown = 0;
  for (const { seed, observation, p, now } of cases.filter((c) => !c.observation.scaleliteReachable)) {
    unknown++;
    for (const a of decide(observation, p, now)) {
      assert.ok(!['AddServer', 'Enable', 'Cordon', 'Disable', 'CompleteHook', 'MarkBroken'].includes(a.kind), `seed ${seed}: ${a.kind}`);
      assert.ok(!(a.kind === 'SetDesired' && a.desired === 0 && !holdsOld(observation, p, a.slot)), `seed ${seed}: SetDesired 0`);
    }
  }
  assert.ok(unknown > 200);
});

test('never above maxHosts (maxHosts + 1 only while a host of another generation serves), at most one scale-in, at most one start unless the minimum needs more', () => {
  let scaleIns = 0;
  let beyond = 0;
  for (const { seed, observation, p, now } of cases) {
    const actions = decide(observation, p, now);
    const after = apply(observation, actions);
    const on = (o: Observation) => o.slots.filter((s) => s.desired === 1).length;
    const cap = p.maxHosts + (oldServing(observation, p, now) || oldServing(after, p, now) ? 1 : 0);
    assert.ok(on(after) <= Math.max(cap, on(observation)), `seed ${seed}: ${on(after)} hosts on, maxHosts ${p.maxHosts}`);
    if (on(after) > Math.max(p.maxHosts, on(observation))) beyond++;
    // A scale-in: the cordon of a host that takes meetings, or desired 0 for a host that is not broken (9c is none).
    const broken = new Set(actions.flatMap((a) => (a.kind === 'MarkBroken' ? [a.slot] : [])));
    const ins = actions.filter((a) => (a.kind === 'Cordon' && slotOf(observation, a.slot).desired === 1 && slotOf(observation, a.slot).instance?.lifecycle === 'InService')
      || (a.kind === 'SetDesired' && a.desired === 0 && !broken.has(a.slot) && !holdsOld(observation, p, a.slot)));
    assert.ok(ins.length <= 1, `seed ${seed}: ${ins.length} scale-ins`);
    scaleIns += ins.length;
    const states = observation.slots.map((s) => classify(s, observation.scaleliteReachable, p, now));
    // A slot that goes BROKEN in this run no longer serves (with 9c freeing a desired slot, the minimum may then need two).
    const serving = states.filter((s, i) => (s === 'ACTIVE' || s === 'STARTING' || s === 'READY') && !broken.has(observation.slots[i].slot)).length;
    const starts = actions.filter((a) => a.kind === 'SetDesired' && a.desired === 1).length;
    // A start for load starts what the missing seats need, measured as the run's FreeSeats.
    const free = (actions.find((a) => a.kind === 'PutMetrics') as Extract<Action, { kind: 'PutMetrics' }>).metrics.FreeSeats;
    const forSeats = free === undefined || free >= p.reserveSeats ? 1 : Math.ceil((p.reserveSeats - free) / p.seatsPerHost);
    assert.ok(starts <= Math.max(1, forSeats, minimumHosts(p, now) - serving), `seed ${seed}: ${starts} starts`);
    for (const a of actions.filter((x) => x.kind === 'Cordon')) {
      const s = slotOf(observation, (a as { slot: string }).slot);
      if (classify(s, true, p, now) !== 'ACTIVE') continue;
      const activeHosts = observation.slots.filter((x) => classify(x, true, p, now) === 'ACTIVE' && x.server?.online).length;
      assert.ok(activeHosts - 1 >= minimumHosts(p, now), `seed ${seed}: cordon below the minimum`);
    }
  }
  assert.ok(scaleIns > 20, `only ${scaleIns} scale-ins: the generator no longer reaches the rule`);
  assert.ok(beyond > 20, `only ${beyond} runs beyond maxHosts: the generator no longer reaches rule 9a`);
});

test('generation change: no start outside the active generation; a cordon before scaleInHoldMin only of an old host beside an ACTIVE new one; an old host in its termination hook never keeps desired 1; an old host comes back only when the active generation cannot start enough', () => {
  let held = 0;
  let back = 0;
  let early = 0;
  for (const { seed, observation, p, now } of cases) {
    const actions = decide(observation, p, now);
    const after = apply(observation, actions);
    const active = (slot: string) => slot.startsWith(`${p.generation}-`);
    // The hosts the cluster keeps: of the active generation and not aged (rule 10 treats an aged host like an old one).
    const kept = (slot: string) => active(slot) && !agedNow(slotOf(observation, slot), p, now);
    for (const a of actions) if (a.kind === 'SetDesired' && a.desired === 1) assert.ok(active(a.slot), `seed ${seed}: start of ${a.slot}, generation ${p.generation}`);
    for (const s of observation.slots.filter((x) => !active(x.slot) && terminating(x))) {
      assert.equal(slotOf(after, s.slot).desired, 0, `seed ${seed}: ${s.slot} terminating with desired 1`);
      if (s.desired === 1) held++;
    }
    // 9b: a cordon of a serving host before scaleInHoldMin is over takes an old host, and only beside an ACTIVE new one.
    const holdOver = observation.marks.surplusSince !== undefined && now - observation.marks.surplusSince >= p.scaleInHoldMin * MIN;
    for (const a of actions) {
      if (a.kind !== 'Cordon' || holdOver || classify(slotOf(observation, a.slot), true, p, now) !== 'ACTIVE') continue;
      assert.ok(!kept(a.slot), `seed ${seed}: ${a.slot} of the active generation cordoned before scaleInHoldMin`);
      assert.ok(observation.slots.some((s) => kept(s.slot) && classify(s, true, p, now) === 'ACTIVE' && s.server?.online), `seed ${seed}: old ${a.slot} cordoned with no new host ACTIVE`);
      early++;
    }
    const broken = new Set(actions.flatMap((a) => (a.kind === 'MarkBroken' ? [a.slot] : [])));
    const released = actions.filter((a) => a.kind === 'SetDesired' && a.desired === 0 && !broken.has(a.slot) && !holdsOld(observation, p, a.slot)).length;
    for (const a of actions) {
      if (a.kind !== 'Enable' || kept(a.slot) || classify(slotOf(observation, a.slot), true, p, now) !== 'CORDONED') continue;
      // 9d: what step 5 could still start in the active generation is used up (desired counted before step 4's release).
      const offActive = after.slots.filter((s) => active(s.slot) && classify(s, true, p, now) === 'OFF').length;
      const onBeforeRelease = after.slots.filter((s) => s.desired === 1).length + released;
      assert.ok(offActive === 0 || onBeforeRelease >= p.maxHosts, `seed ${seed}: old ${a.slot} back while ${offActive} active slots could start`);
      back++;
    }
  }
  assert.ok(held > 20 && back > 20 && early > 20, `9c ${held}, 9d ${back}, 9b ${early}: the generator no longer reaches the rules`);
});

test('below the minimum with Scalelite known, it starts or takes back a host when a slot is free', () => {
  let checked = 0;
  for (const { seed, observation, p, now } of cases.filter((c) => c.observation.scaleliteReachable)) {
    const states = observation.slots.map((s) => classify(s, true, p, now));
    const serving = states.filter((s) => s === 'ACTIVE' || s === 'STARTING' || s === 'READY').length;
    const free = observation.slots.some((s, i) => states[i] === 'OFF' && s.slot.startsWith(`${p.generation}-`));
    const on = observation.slots.filter((s) => s.desired === 1).length;
    if (serving >= minimumHosts(p, now) || !free || on >= p.maxHosts) continue;
    const actions = decide(observation, p, now);
    if (actions.some((a) => a.kind === 'MarkBroken')) continue; // a slot going BROKEN changes the count of this run
    // A hook CONTINUE with desired 1 makes the slot STARTING in this run (Auto Scaling launches its replacement): it
    // counts as serving, so nothing more starts. Seen first with seed 2330 after the warm pools changed the random stream.
    if (actions.some((a) => a.kind === 'CompleteHook' && slotOf(observation, a.slot).desired === 1)) continue;
    checked++;
    assert.ok(actions.some((a) => (a.kind === 'SetDesired' && a.desired === 1) || a.kind === 'Enable'), `seed ${seed}: below the minimum and nothing starts`);
  }
  assert.ok(checked > 50);
});

test('ProceedHook exactly for an instance in Pending:Wait and each warm-pool instance in the termination hook, never for Terminating:Wait, Scalelite known or not', () => {
  let proceeded = 0;
  for (const { seed, observation, p, now } of cases) {
    const want = observation.slots.flatMap((s) => [
      ...(s.instance?.lifecycle === 'Pending:Wait' ? [`${s.slot} ${s.instance.id} launch`] : []),
      ...(s.warmWaiting ?? []).map((id) => `${s.slot} ${id} warm`),
    ]);
    const got = decide(observation, p, now).flatMap((a) => (a.kind === 'ProceedHook' ? [`${a.slot} ${a.instanceId} ${a.hook}`] : []));
    assert.deepEqual(got, want, `seed ${seed}`);
    for (const a of decide(observation, p, now)) {
      if (a.kind === 'ProceedHook') assert.notEqual(slotOf(observation, a.slot).instance?.id === a.instanceId && slotOf(observation, a.slot).instance?.lifecycle, 'Terminating:Wait', `seed ${seed}`);
    }
    proceeded += got.length;
  }
  assert.ok(proceeded > 300, `only ${proceeded} ProceedHook steps: the generator no longer reaches the rule`);
});

test('every step is a known kind, the hook only ever gets CONTINUE, and nothing ends a meeting', () => {
  for (const { seed, observation, p, now } of cases) {
    for (const a of decide(observation, p, now)) {
      assert.ok((ACTION_KINDS as readonly string[]).includes(a.kind), `seed ${seed}: ${a.kind}`);
      assert.doesNotMatch(a.kind, /end|panic|delete|abandon|stop|terminate/i);
      if (a.kind === 'CompleteHook') assert.equal(a.result, 'CONTINUE');
    }
  }
});

test('deterministic and idempotent: the same input gives the same steps, and the state they produce gives none', () => {
  const freeze = (x: any): any => { if (x && typeof x === 'object') { Object.values(x).forEach(freeze); Object.freeze(x); } return x; };
  for (const { seed, observation, p, now } of cases) {
    const frozen = freeze(structuredClone(observation));
    const first = decide(frozen, p, now);
    assert.deepEqual(decide(frozen, p, now), first, `seed ${seed}: not deterministic`);
    assert.deepEqual(frozen, observation, `seed ${seed}: changed its input`);
    assert.deepEqual(steps(decide(apply(observation, first), p, now)), [], `seed ${seed}: second run on its own result has steps`);
  }
});

test('over 30 runs in a row: a long meeting on a draining host is reported once per host and meeting, and no run releases a busy host', () => {
  let notices = 0;
  for (const { seed, observation, p, now } of cases.slice(0, 600)) {
    let o = observation;
    const seen = new Map<string, number>();
    for (let run = 0; run < 30; run++) {
      const actions = decide(o, p, now + run * MIN);
      for (const a of releases(actions, o, p) as { slot: string }[]) assert.ok(mayRelease(slotOf(o, a.slot), o, p, now + run * MIN), `seed ${seed} run ${run}: ${JSON.stringify(a)}`);
      for (const a of actions) {
        if (a.kind !== 'Notify') continue;
        const key = `${a.slot} ${a.meetingId}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
        assert.ok(observation.slots.some((s) => s.slot === a.slot && s.tags.notified?.includes(a.meetingId)) === false, `seed ${seed}: ${key} was reported before`);
        notices++;
      }
      o = apply(o, actions);
    }
    for (const [key, n] of seen) assert.equal(n, 1, `seed ${seed}: ${key} reported ${n} times`);
  }
  assert.ok(notices > 20, `only ${notices} notices: the generator no longer reaches the rule`);
});

test(`maintenance (rule 10, ${MAINTENANCE} random states): outside every window it changes no step; inside, a host leaves for its age only by a cordon, and nothing starts beyond maxHosts`, () => {
  let outside = 0;
  let cordons = 0;
  let replacements = 0;
  let chats = 0;
  for (const { seed, observation, p, now } of maintenanceCases) {
    const { maintenance, ...without } = p;
    const actions = decide(observation, p, now);
    // 10e (M02): a chat message goes only with the cordon of an aged host in the same run, once per meeting it holds.
    for (const a of actions.filter((x) => x.kind === 'Chat')) {
      const s = slotOf(observation, a.slot);
      assert.ok(agedNow(s, p, now) && actions.some((x) => x.kind === 'Cordon' && x.slot === a.slot), `seed ${seed}: Chat on ${a.slot} without the cordon of an aged host`);
      assert.ok(s.bbb?.meetings.some((m) => m.meetingId === a.meetingId), `seed ${seed}: Chat for a meeting the host does not hold`);
      assert.equal(actions.filter((x) => x.kind === 'Chat' && x.slot === a.slot && x.meetingId === a.meetingId).length, 1, `seed ${seed}: two chats for one meeting`);
      chats++;
    }
    if (!inMaintenanceWindow(maintenance!, now)) {
      assert.deepEqual(steps(actions), steps(decide(observation, without, now)), `seed ${seed}: maintenance changed a step outside its windows`);
      outside++;
      continue;
    }
    const plain = steps(decide(observation, without, now));
    const on = (o: Observation) => o.slots.filter((s) => s.desired === 1).length;
    assert.ok(on(apply(observation, actions)) <= Math.max(p.maxHosts, on(observation)), `seed ${seed}: above maxHosts`);
    for (const a of actions) {
      if (a.kind === 'Cordon' && agedNow(slotOf(observation, a.slot), p, now) && !plain.some((x) => x.kind === 'Cordon' && x.slot === a.slot)) cordons++;
      if (a.kind === 'SetDesired' && a.desired === 1 && !plain.some((x) => x.kind === 'SetDesired' && x.slot === a.slot)) {
        // 10c: where the rules without the block take an aged host back, a free slot starts instead.
        if (plain.some((x) => x.kind === 'Enable' && agedNow(slotOf(observation, x.slot), p, now))) continue;
        // 10a: the replacement start comes with an aged host serving and nothing on its way in or out.
        assert.ok(observation.slots.some((s) => agedNow(s, p, now) && classify(s, true, p, now) === 'ACTIVE'), `seed ${seed}: a start for age without an aged host`);
        assert.ok(observation.slots.every((s) => !['STARTING', 'READY', 'TERMINATING', 'RETIRING'].includes(classify(s, true, p, now))), `seed ${seed}: a start for age while a host comes or goes`);
        replacements++;
      }
    }
  }
  assert.ok(chats > 20, `only ${chats} chat messages: the generator no longer reaches rule 10e`);
  assert.ok(outside > 200 && cordons > 20 && replacements > 20, `outside ${outside}, cordons ${cordons}, replacements ${replacements}: the generator no longer reaches rule 10`);
});
