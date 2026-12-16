// observe() and act() of the scaler against the fake clients of fake-cloud.ts, and the handler's
// configuration and probe call (src/handlers/scaler.ts). The warm pool, the warm-up hook and the CPU signal.
// The metrics RetiringHosts and BrokenSlots.
// owner-order: 2026-11-10 (scaler rules for a generation change)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, MARGIN_MS } from '../../src/act.ts';
import { decide } from '../../src/decide.ts';
import { HANDOFF_CALL_MIN_MS, HANDOFF_CALL_MS, HANDOFF_RESERVE_MS, handedOffInvoker, handoffFilesFunction, PROBE_HOST_CALLS, PROBE_PARALLEL, probeInvoker, runScaler, SCALER_ENV, scalerSettings, trigger } from '../../src/handlers/scaler.ts';
import { CPU_PERIOD_S, CPU_WINDOW_MS, lifecycle, meetingHash, observe, readSlotTags, slotInstance, TAG_PREFIX } from '../../src/observe.ts';
import type { World } from '../../src/observe.ts';
import type { Action } from '../../src/scaler-types.ts';
import { DOMAIN, ENV, FakeCloud, MIN, roomOf } from './fake-cloud.ts';
import { params } from '../scaler-world.ts';

const SLOTS = [{ slot: 'g1-1', az: 'eu-central-1a' }, { slot: 'g1-2', az: 'eu-central-1b' }];
const settings = { project: ENV.PROJECT, stage: ENV.STAGE, domain: DOMAIN, scaleliteSecret: 'scalelite-test-secret', bbbSecret: 'bbb-test-secret', parallel: 2 };
const groupOf = (c: FakeCloud, slot: string) => [...c.groups.values()].find((g) => g.slot === slot)!;

/** g1-1 running and registered (enabled), g1-2 off. */
function running(): FakeCloud {
  const c = new FakeCloud(SLOTS, () => 0.5);
  groupOf(c, 'g1-1').desired = 1;
  for (let t = 0; t < 8; t++) c.advance();
  c.servers.push({ id: 'srv-1', url: `https://g1-1.bbb.${DOMAIN}/bigbluebutton/api`, secret: 'bbb-test-secret', state: 'enabled', online: true, load: 0, fails: 0 });
  c.advance();
  return c;
}
const observeIn = (c: FakeCloud, log: string[] = []) => observe({ ...c.deps((l) => log.push(l)), probe: probeInvoker(c.lambda, ENV.PROBE_FUNCTION) }, settings);

test('lifecycle states map onto the five decide() knows; a warm-pool state is none; a waiting instance comes before its replacement', () => {
  assert.deepEqual(['Pending', 'Pending:Wait', 'Pending:Proceed', 'Warmed:Running', 'Warmed:Stopped', 'Warmed:Pending:Wait', 'Warmed:Terminating:Wait', 'InService', 'Standby', 'Detaching', 'Terminating:Wait', 'Terminating', 'Terminating:Proceed', 'Terminated', undefined].map(lifecycle),
    ['Pending', 'Pending:Wait', 'Pending', undefined, undefined, undefined, undefined, 'InService', 'InService', 'InService', 'Terminating:Wait', 'Terminating', 'Terminating', 'Terminating', 'Terminating']);
  assert.deepEqual(slotInstance([{ InstanceId: 'i-2', LifecycleState: 'Pending' }, { InstanceId: 'i-1', LifecycleState: 'Terminating:Wait' }]), { id: 'i-1', lifecycle: 'Terminating:Wait' });
  assert.equal(slotInstance([]), undefined);
  // A warm-pool instance is never the slot's instance, even if Auto Scaling listed it with the group.
  assert.equal(slotInstance([{ InstanceId: 'i-w', LifecycleState: 'Warmed:Stopped' }]), undefined);
  assert.deepEqual(slotInstance([{ InstanceId: 'i-w', LifecycleState: 'Warmed:Running' }, { InstanceId: 'i-3', LifecycleState: 'Pending:Wait' }]), { id: 'i-3', lifecycle: 'Pending:Wait' });
});

test('observe: only the slot groups of this project and stage; desired, instance, health, Scalelite and the host by name', async () => {
  const c = running();
  c.groups.set('other-stage', { ...groupOf(c, 'g1-2'), name: 'other-stage', tags: new Map([['project', ENV.PROJECT], ['stage', 'prod'], ['bbb:slot', 'g1-9']]) });
  c.groups.set('no-slot-name', { ...groupOf(c, 'g1-2'), name: 'no-slot-name', tags: new Map([['project', ENV.PROJECT], ['stage', ENV.STAGE], ['bbb:slot', 'turn']]) });
  const m = c.createMeeting(7, 60, false, 2)!;
  const log: string[] = [];
  const w = await observeIn(c, log);
  assert.deepEqual(w.observation.slots.map((s) => s.slot), ['g1-1', 'g1-2']);
  assert.ok(log.some((l) => l.includes('"turn" is not a slot name')));
  const [one, two] = w.observation.slots;
  assert.deepEqual({ ...one, tags: undefined }, {
    slot: 'g1-1', az: 'eu-central-1a', desired: 1, instance: { id: c.instances[0].id, lifecycle: 'InService' }, warm: false, targetHealthy: true, anyTargetHealthy: true,
    launchedAt: c.instances[0].createdAt,
    server: { state: 'enabled', online: true, load: 7 }, bbb: { meetings: [{ id: m.id, meetingId: roomOf(m), startedAt: m.startedAt, participants: 7, videos: 2 }], processingRecordings: 0 }, cpuPercent: 8.5, tags: undefined,
  });
  assert.deepEqual(two, { slot: 'g1-2', az: 'eu-central-1b', desired: 0, warm: false, targetHealthy: false, anyTargetHealthy: false, tags: {} });
  assert.equal(w.observation.scaleliteReachable, true);
  assert.equal(w.slots['g1-1'].serverId, 'srv-1');
  assert.equal(w.marksGroup, groupOf(c, 'g1-1').name);
});

test('observe: a host in Terminating:Wait is asked under its private address; the notified tag maps back to meeting ids', async () => {
  const c = running();
  const m = c.createMeeting(3, 600, false)!;
  const g = groupOf(c, 'g1-1');
  g.tags.set(`${TAG_PREFIX}notified`, `${meetingHash(m.id)},deadbeef,NOTHEX`);
  g.tags.set(`${TAG_PREFIX}drainSince`, String(c.now - 5 * MIN));
  g.tags.set(`${TAG_PREFIX}idleSince`, 'yesterday');
  g.tags.set(`${TAG_PREFIX}shortSince`, String(c.now - MIN));
  c.terminateByHand(g.name);
  const w = await observeIn(c);
  const s = w.observation.slots[0];
  assert.equal(s.instance?.lifecycle, 'Terminating:Wait');
  assert.equal(s.targetHealthy, false, 'deregistered');
  assert.deepEqual(s.bbb?.meetings.map((x) => x.id), [m.id], 'asked at 10.20.x.x:8443');
  assert.deepEqual(s.tags, { drainSince: c.now - 5 * MIN, notified: [m.id] });
  assert.deepEqual(w.observation.marks, { shortSince: c.now - MIN });
  assert.ok(c.calls.includes('DescribeInstancesCommand'));
});

// owner-order: 2026-11-18 (O-9, O-10): the age of a host counts from its first start, also through a stop in the warm pool.
test('observe: a host\'s first start is the attach time of its root volume, else its LaunchTime; nothing known, nothing set', async () => {
  const c = running();
  const at = (instances: unknown[]) => observe({ ...c.deps(() => {}), ec2: { send: async () => ({ Reservations: [{ Instances: instances as never }] }) }, probe: probeInvoker(c.lambda, ENV.PROBE_FUNCTION) }, settings)
    .then((w) => w.observation.slots[0].launchedAt);
  const id = c.instances[0].id;
  const root = { RootDeviceName: '/dev/xvda', BlockDeviceMappings: [{ DeviceName: '/dev/sdb', Ebs: { AttachTime: new Date(1000) } }, { DeviceName: '/dev/xvda', Ebs: { AttachTime: new Date(2000) } }] };
  assert.equal(await at([{ InstanceId: id, LaunchTime: new Date(9000), ...root }]), 2000, 'the root volume, not the data volume or the last start');
  assert.equal(await at([{ InstanceId: id, LaunchTime: new Date(9000), RootDeviceName: '/dev/xvda', BlockDeviceMappings: [] }]), 9000, 'no root volume listed: LaunchTime');
  assert.equal(await at([{ InstanceId: id }]), undefined);
  assert.equal(await at([{ InstanceId: id, LaunchTime: 'not a time' }]), undefined);
  assert.equal(await at([{ LaunchTime: new Date(9000) }]), undefined, 'an answer without an instance id is ignored');
});

// Regression (verification of !119): DescribeInstances runs every minute for every running slot instance, and EC2 can
// answer InvalidInstanceID.NotFound for one launched seconds before. That instance is unknown for this run; the run goes on.
test('observe: an instance EC2 does not list yet is unknown in this run (no first start, so never aged); the others keep theirs', async () => {
  const c = running();
  groupOf(c, 'g1-2').desired = 1;
  c.advance();
  const fresh = c.instances.find((i) => i.group === groupOf(c, 'g1-2').name)!.id;
  const notFound = (ids: string[]) => Object.assign(new Error(`The instance ID '${ids.join(', ')}' does not exist`), { name: 'InvalidInstanceID.NotFound' });
  const sent: string[][] = [];
  const ec2 = (fail: (ids: string[]) => Error | undefined) => ({ send: async (cmd: any) => {
    // The own-hosts read (by tags, landing S1-05b) is not the read by ids under test.
    if (!cmd.input.InstanceIds) return c.ec2.send(cmd);
    sent.push(cmd.input.InstanceIds);
    const e = fail(cmd.input.InstanceIds);
    if (e) throw e;
    return c.ec2.send(cmd);
  } });
  const log: string[] = [];
  const at = (fail: (ids: string[]) => Error | undefined) => observe({ ...c.deps((l) => log.push(l)), ec2: ec2(fail), probe: probeInvoker(c.lambda, ENV.PROBE_FUNCTION) }, settings);
  const w = await at((ids) => (ids.includes(fresh) ? notFound([fresh]) : undefined));
  const [one, two] = w.observation.slots;
  assert.equal(two.instance?.id, fresh);
  assert.equal(one.launchedAt, c.instances[0].createdAt, 'the instance EC2 lists keeps its first start');
  assert.equal(two.launchedAt, undefined, 'not listed: first start unknown');
  assert.deepEqual(sent.map((x) => x.length).sort(), [1, 1, 2], 'one call for both, then one per instance');
  assert.ok(log.includes(`${fresh}: not yet listed by EC2, address and first start unknown in this run`), log.join('\n'));
  // Any other EC2 error still ends the run, also on the second try.
  await assert.rejects(at(() => Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded' })), /Rate exceeded/);
  await assert.rejects(at((ids) => (ids.length > 1 ? notFound([fresh]) : Object.assign(new Error('boom'), { name: 'InternalError' }))), /boom/);
});

test('observe: Scalelite or a host not answering is unknown; an AWS read that fails ends the run', async () => {
  const c = running();
  c.faults = { probeTimeout: 1, scalelite5xx: 0, throttle: 0, lostAnswer: 0 };
  const w = await observeIn(c);
  assert.equal(w.observation.scaleliteReachable, false);
  assert.equal(w.observation.slots[0].bbb, undefined);
  assert.equal(w.observation.slots[0].server, undefined);
  c.faults = { probeTimeout: 0, scalelite5xx: 0, throttle: 1, lostAnswer: 0 };
  await assert.rejects(observeIn(c), /Rate exceeded/);
});

test('observe: healthy only when every target group of the slot says so; an ELB read that fails ends the run', async () => {
  const c = running();
  const elb = c.elb.send;
  const internalUnhealthy = { send: async (cmd: any) => {
    const answer = await elb(cmd);
    if (!cmd.input.TargetGroupArn.endsWith('-int/1')) return answer;
    return { TargetHealthDescriptions: answer.TargetHealthDescriptions.map((d: any) => ({ ...d, TargetHealth: { State: 'unhealthy' } })) };
  } };
  const probe = probeInvoker(c.lambda, ENV.PROBE_FUNCTION);
  const internal = (await observe({ ...c.deps(), elb: internalUnhealthy, probe }, settings)).observation.slots[0];
  // The public group still healthy: not every one, but one; such a host is never gone.
  assert.deepEqual([internal.targetHealthy, internal.anyTargetHealthy], [false, true]);
  const none = { send: async (cmd: any) => ({ TargetHealthDescriptions: (await elb(cmd)).TargetHealthDescriptions.map((d: any) => ({ ...d, TargetHealth: { State: 'unhealthy' } })) }) };
  const down = (await observe({ ...c.deps(), elb: none, probe }, settings)).observation.slots[0];
  assert.deepEqual([down.targetHealthy, down.anyTargetHealthy], [false, false]);
  assert.equal((await observe({ ...c.deps(), probe }, settings)).observation.slots[0].targetHealthy, true);
  const failing = { send: async () => { throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }); } };
  await assert.rejects(observe({ ...c.deps(), elb: failing, probe }, settings), /Rate exceeded/);
});

test('observe: unparsable tag values count as missing marks', () => {
  assert.deepEqual(readSlotTags(new Map([[`${TAG_PREFIX}startedAt`, '1700000000000'], [`${TAG_PREFIX}brokenAt`, '-1'], [`${TAG_PREFIX}heartbeatAt`, '1e12']])), { startedAt: 1700000000000 });
});

test('observe: a waiting instance without a private address is unknown, never empty', async () => {
  const c = running();
  c.terminateByHand(groupOf(c, 'g1-1').name);
  const log: string[] = [];
  const w = await observe({ ...c.deps((l) => log.push(l)), ec2: { send: async () => ({ Reservations: [] }) }, probe: probeInvoker(c.lambda, ENV.PROBE_FUNCTION) }, settings);
  assert.equal(w.observation.slots[0].bbb, undefined);
  assert.ok(log.some((l) => l.endsWith('has no private address, host unknown')));
});

test('observe: the warm pool of each slot, read only where the group has one; ready means Warmed:Stopped; never capacity', async () => {
  const c = new FakeCloud([{ slot: 'g1-1', az: 'eu-central-1a', warm: true }, { slot: 'g1-2', az: 'eu-central-1b' }], () => 0.5);
  c.advance(); // the pool launches its instance, which boots in the warm-up hook (Warmed:Pending:Wait)
  const warming = await observeIn(c);
  assert.deepEqual(warming.observation.slots.map((x) => [x.slot, x.warm, x.instance, x.warmWaiting]), [['g1-1', false, undefined, undefined], ['g1-2', false, undefined, undefined]]);
  assert.equal(c.calls.filter((x) => x === 'DescribeWarmPoolCommand').length, 1, 'only g1-1 has a warm pool');
  for (let t = 0; t < 5; t++) c.advance();
  assert.equal(c.pool(groupOf(c, 'g1-1').name)[0].state, 'Warmed:Stopped');
  const ready = await observeIn(c);
  assert.deepEqual(ready.observation.slots.map((x) => [x.slot, x.warm, x.desired, x.instance]), [['g1-1', true, 0, undefined], ['g1-2', false, 0, undefined]]);
  assert.deepEqual(ready.observation.slots.map((x) => x.warmSlot), [true, undefined], 'the slot with a warm pool, ready or not (landing B09e)');
  assert.deepEqual(ready.slots['g1-1'].warmWaiting, []);
  // The pool goes (bbb.warmPool lowered): its instance waits in the termination hook.
  c.removeWarmPool(groupOf(c, 'g1-1').name);
  const leaving = await observeIn(c);
  const id = c.pool(groupOf(c, 'g1-1').name)[0].id;
  assert.deepEqual([leaving.observation.slots[0].warm, leaving.observation.slots[0].warmWaiting, leaving.slots['g1-1'].warmWaiting], [false, [id], [id]]);
  assert.equal(leaving.observation.slots[1].warmWaiting, undefined);
});

test('observe: the warm pool is read page by page; a failed read ends the run', async () => {
  const c = new FakeCloud([{ slot: 'g1-1', az: 'eu-central-1a', warm: true }], () => 0.5);
  for (let t = 0; t < 6; t++) c.advance();
  const send = c.autoscaling.send;
  const pages = { send: async (cmd: any) => {
    if (cmd.constructor.name !== 'DescribeWarmPoolCommand') return send(cmd);
    if (!cmd.input.NextToken) return { Instances: [{ InstanceId: 'i-pending', LifecycleState: 'Warmed:Pending' }], NextToken: 'p2' };
    return send(cmd);
  } };
  const probe = probeInvoker(c.lambda, ENV.PROBE_FUNCTION);
  assert.equal((await observe({ ...c.deps(), autoscaling: pages, probe }, settings)).observation.slots[0].warm, true, 'the ready instance is on page 2');
  const failing = { send: async (cmd: any) => {
    if (cmd.constructor.name === 'DescribeWarmPoolCommand') throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
    return send(cmd);
  } };
  await assert.rejects(observe({ ...c.deps(), autoscaling: failing, probe }, settings), /Rate exceeded/);
});

test('observe: the CPU of each instance in service, by its own id, 1-minute averages of the last 5 minutes; none is unknown, not 0', async () => {
  const c = running();
  groupOf(c, 'g1-2').desired = 1;
  for (let t = 0; t < 4; t++) c.advance();
  const [one, two] = [c.instances[0].id, c.instances[1].id];
  c.cpuOf = (i) => (i.id === one ? 81.5 : 12);
  const w = await observeIn(c);
  assert.deepEqual(w.observation.slots.map((x) => [x.slot, x.cpuPercent]), [['g1-1', 81.5], ['g1-2', 12]]);
  const q = c.cpuQueries.at(-1);
  assert.equal(q.EndTime.getTime(), c.now);
  assert.equal(q.EndTime.getTime() - q.StartTime.getTime(), CPU_WINDOW_MS);
  assert.equal(CPU_WINDOW_MS, 5 * MIN);
  assert.equal(q.ScanBy, 'TimestampDescending');
  assert.deepEqual(q.MetricDataQueries.map((x: any) => [x.MetricStat.Metric.Namespace, x.MetricStat.Metric.MetricName, x.MetricStat.Metric.Dimensions, x.MetricStat.Period, x.MetricStat.Stat, x.ReturnData]), [
    ['AWS/EC2', 'CPUUtilization', [{ Name: 'InstanceId', Value: one }], 60, 'Average', true],
    ['AWS/EC2', 'CPUUtilization', [{ Name: 'InstanceId', Value: two }], 60, 'Average', true],
  ]);
  assert.equal(CPU_PERIOD_S, 60);
  // No data point for g1-2: its CPU is unknown, the field is left out.
  c.cpuOf = (i) => (i.id === one ? 50 : undefined);
  const missing = await observeIn(c);
  assert.equal(missing.observation.slots[0].cpuPercent, 50);
  assert.ok(!('cpuPercent' in missing.observation.slots[1]));
  // Odd answers count as no value: an id the query did not send, no id, a value that is not a number, no results.
  const probe = probeInvoker(c.lambda, ENV.PROBE_FUNCTION);
  for (const MetricDataResults of [[{ Id: 'cpu7', Values: [50] }, { Values: [1] }, { Id: 'cpu0', Values: [Number.NaN] }, { Id: 'cpu1' }], undefined]) {
    const odd = { send: async () => ({ MetricDataResults }) };
    const o = await observe({ ...c.deps(), cloudwatch: odd as any, probe }, settings);
    assert.deepEqual(o.observation.slots.map((x) => x.cpuPercent), [undefined, undefined]);
  }
});

test('observe: CPU only for instances in service, no call without one; a failed CPU read is logged and leaves every CPU unknown', async () => {
  const c = new FakeCloud(SLOTS, () => 0.5);
  await observeIn(c);
  assert.equal(c.calls.filter((x) => x === 'GetMetricDataCommand').length, 0);
  const r = running();
  r.terminateByHand(groupOf(r, 'g1-1').name);
  r.advance(); // the waiting host and its replacement, Pending: neither is in service
  await observeIn(r);
  assert.equal(r.calls.filter((x) => x === 'GetMetricDataCommand').length, 0);
  const f = running();
  f.cloudwatch.send = async () => { throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }); };
  const log: string[] = [];
  const w = await observeIn(f, log);
  assert.equal(w.observation.slots[0].cpuPercent, undefined);
  assert.equal(w.observation.slots[0].targetHealthy, true, 'the run goes on');
  assert.ok(log.includes('cpu: unknown (Rate exceeded)'));
});

const actSettings = { stage: ENV.STAGE, domain: DOMAIN, scaleliteSecret: 'scalelite-test-secret', bbbSecret: 'bbb-test-secret', topicArn: ENV.TOPIC_ARN, hookName: ENV.HOOK_NAME, launchHookName: ENV.LAUNCH_HOOK_NAME, namespace: ENV.METRIC_NAMESPACE };
const actIn = (c: FakeCloud, w: World, actions: Action[], remaining = () => 50_000, log: string[] = []) =>
  act(actions, w, { ...c.deps((l) => log.push(l)), probe: probeInvoker(c.lambda, ENV.PROBE_FUNCTION), remainingMs: remaining }, actSettings, c.now);

test('act: each step reaches its API; tags carry the prefix, times as numbers and meetings as hashes; metrics per stage', async () => {
  const c = running();
  const w = await observeIn(c);
  const r = await actIn(c, w, [
    { kind: 'AddServer', slot: 'g1-2' }, { kind: 'Enable', slot: 'g1-2' }, { kind: 'Cordon', slot: 'g1-1' },
    { kind: 'SetDesired', slot: 'g1-2', desired: 1 },
    { kind: 'Tag', slot: 'g1-1', tags: { drainSince: 5, idleSince: null, notified: ['m-1', 'm-2'] } },
    { kind: 'Notify', slot: 'g1-1', topic: 'longMeeting', meetingId: 'm-1', hours: 13, participants: 4, meetings: 1 },
    { kind: 'SetMarks', marks: { shortSince: 7, surplusSince: null } },
    { kind: 'MarkBroken', slot: 'g1-2', reason: 'start-timeout' },
    { kind: 'PutMetrics', metrics: { ScalerHeartbeat: 1, ActiveHosts: 1, CordonedHosts: 0, StartingHosts: 0, ProcessingRecordings: 0, DrainHours: 1.5, RegistrationSeconds: 300, RetiringHosts: 0, BrokenSlots: 1 } },
  ]);
  assert.deepEqual(r, { done: 9, failed: [], stopped: false });
  assert.deepEqual(c.servers.map((s) => [s.url.split('.')[0], s.state]), [['https://g1-1', 'cordoned'], ['https://g1-2', 'enabled']]);
  assert.equal(groupOf(c, 'g1-2').desired, 1);
  const tags = groupOf(c, 'g1-1').tags;
  assert.equal(tags.get(`${TAG_PREFIX}drainSince`), '5');
  assert.equal(tags.get(`${TAG_PREFIX}notified`), `${meetingHash('m-1')},${meetingHash('m-2')}`);
  assert.equal(tags.get(`${TAG_PREFIX}shortSince`), '7');
  assert.match(c.published[0].Subject!, /^BigBlueButton test: a meeting on g1-1 runs 13 hours$/);
  assert.match(c.published[0].Message!, /Nobody is removed from a meeting/);
  const metrics = c.metrics[0];
  assert.deepEqual(metrics.map((m: any) => [m.MetricName, m.Unit, m.Dimensions[0].Value]).find((x) => x[0] === 'RegistrationSeconds'), ['RegistrationSeconds', 'Seconds', 'test']);
  // The generation change and the broken slots reach CloudWatch as counts.
  assert.deepEqual(metrics.filter((m: any) => ['RetiringHosts', 'BrokenSlots'].includes(m.MetricName)).map((m: any) => [m.MetricName, m.Value, m.Unit]), [['RetiringHosts', 0, 'Count'], ['BrokenSlots', 1, 'Count']]);
  assert.equal(metrics.length, 9);
});

// M02, owner-order: 2026-11-18 (O-11).
test('act: Chat posts maintenance.chatMessage through the probe by the host\'s name; a meeting that ended is logged; no text or a refused text fails the step', async () => {
  const c = running();
  const m = c.createMeeting(4, 60, false)!;
  const w = await observeIn(c);
  const MESSAGE = 'Maintenance notice';
  c.chatMessage = MESSAGE;
  const log: string[] = [];
  const act2 = (actions: Action[], over: Partial<typeof actSettings> & { chatMessage?: string }) =>
    act(actions, w, { ...c.deps((l) => log.push(l)), probe: probeInvoker(c.lambda, ENV.PROBE_FUNCTION), remainingMs: () => 50_000 }, { ...actSettings, ...over }, c.now);
  assert.deepEqual(await act2([{ kind: 'Chat', slot: 'g1-1', meetingId: roomOf(m) }, { kind: 'Chat', slot: 'g1-1', meetingId: 'room-gone' }], { chatMessage: MESSAGE }), { done: 2, failed: [], stopped: false });
  assert.deepEqual(c.chats.map((x) => [x.meeting, x.message]), [[m.id, MESSAGE]]);
  assert.ok(log.includes('g1-1: the meeting ended before its chat message'));
  const none = await act2([{ kind: 'Chat', slot: 'g1-1', meetingId: roomOf(m) }], {});
  assert.match(none.failed[0], /without maintenance.chatMessage/);
  const other = await act2([{ kind: 'Chat', slot: 'g1-1', meetingId: roomOf(m) }], { chatMessage: 'Click here' });
  assert.match(other.failed[0], /^Chat g1-1: probe: sendChatMessage: only the configured message$/);
  assert.equal(c.chats.length, 1);
});

// Landing S1-06j (mutant A12): the hand-off counts of recording.offHost reach CloudWatch as counts, per stage.
test('act: PendingHandoffs, HandoffSlow and HandoffHoldExpired go to the namespace as counts with the stage', async () => {
  const c = running();
  const w = await observeIn(c);
  await actIn(c, w, [{ kind: 'PutMetrics', metrics: { ScalerHeartbeat: 1, ActiveHosts: 1, CordonedHosts: 0, StartingHosts: 0, ProcessingRecordings: 0, BrokenSlots: 0, PendingHandoffs: 3, HandoffSlow: 2, HandoffHoldExpired: 1 } }]);
  assert.deepEqual(c.metrics[0].filter((m: any) => /Handoff/.test(m.MetricName)).map((m: any) => [m.MetricName, m.Value, m.Unit, m.Dimensions]),
    [['PendingHandoffs', 3, 'Count', [{ Name: 'Stage', Value: 'test' }]], ['HandoffSlow', 2, 'Count', [{ Name: 'Stage', Value: 'test' }]], ['HandoffHoldExpired', 1, 'Count', [{ Name: 'Stage', Value: 'test' }]]]);
});

test('act: a failed step skips the rest of its slot (never Desired 0 after a failed Disable); other slots go on', async () => {
  const c = running();
  const w = await observeIn(c);
  c.faults = { probeTimeout: 1, scalelite5xx: 0, throttle: 0, lostAnswer: 0 };
  const log: string[] = [];
  const r = await actIn(c, w, [
    { kind: 'Disable', slot: 'g1-1' }, { kind: 'SetDesired', slot: 'g1-1', desired: 0 }, { kind: 'Tag', slot: 'g1-1', tags: { startedAt: null } },
    { kind: 'SetDesired', slot: 'g1-2', desired: 1 },
    { kind: 'PutMetrics', metrics: { ScalerHeartbeat: 1, ActiveHosts: 1, CordonedHosts: 0, StartingHosts: 0, ProcessingRecordings: 0, BrokenSlots: 0 } },
  ], () => 50_000, log);
  assert.equal(groupOf(c, 'g1-1').desired, 1);
  assert.equal(groupOf(c, 'g1-2').desired, 1);
  assert.deepEqual([r.done, r.failed.length], [2, 1]);
  assert.match(r.failed[0], /^Disable g1-1: probe: no answer within 8000 ms$/);
  assert.equal(log.filter((l) => l.startsWith('skipped')).length, 2);
});

test('act: hook steps only for the instance waiting in the hook, Scalelite steps only for a listed server, state checked', async () => {
  const c = running();
  const w = await observeIn(c);
  const id = c.instances[0].id;
  let r = await actIn(c, w, [{ kind: 'CompleteHook', slot: 'g1-1', instanceId: id, result: 'CONTINUE' }, { kind: 'HeartbeatHook', slot: 'g1-2', instanceId: 'i-x' }]);
  assert.deepEqual(r.failed.map((f) => f.split(':')[0]), ['CompleteHook g1-1', 'HeartbeatHook g1-2']);
  assert.match(r.failed[0], /which is not the instance waiting in its hook/);
  assert.ok(!c.calls.includes('CompleteLifecycleActionCommand') && !c.calls.includes('RecordLifecycleActionHeartbeatCommand'), 'refused before any call');
  r = await actIn(c, w, [{ kind: 'Enable', slot: 'g1-2' }]);
  assert.match(r.failed[0], /^Enable g1-2: Enable on g1-2, which Scalelite does not list$/);
  assert.equal(c.instances[0].state, 'InService');
  const lying = { ...c.lambda, send: async () => ({ StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify({ status: 200, body: JSON.stringify({ id: 'srv-1', url: 'u', state: 'enabled', online: 'online', load: '0' }) })) }) };
  r = await act([{ kind: 'Cordon', slot: 'g1-1' }], w, { ...c.deps(), probe: probeInvoker(lying, ENV.PROBE_FUNCTION), remainingMs: () => 50_000 }, actSettings, c.now);
  assert.match(r.failed[0], /answered state enabled, not cordoned/);
  await assert.rejects(actIn(c, w, [{ kind: 'Cordon', slot: 'g9-9' }]).then((x) => { throw new Error(x.failed[0]); }), /unknown slot g9-9/);
});

test('act: ProceedHook only for the instance in that very hook: the warm-up hook of Pending:Wait, the termination hook of a warm-pool instance', async () => {
  const c = new FakeCloud([{ slot: 'g1-1', az: 'eu-central-1a', warm: true }, { slot: 'g1-2', az: 'eu-central-1b', warm: true }], () => 0.5);
  for (let t = 0; t < 6; t++) c.advance();
  groupOf(c, 'g1-1').desired = 1;
  c.advance(); // g1-1's pooled instance starts and waits in the warm-up hook
  const started = c.instances.find((i) => i.group === groupOf(c, 'g1-1').name && i.state === 'Pending:Wait')!;
  c.removeWarmPool(groupOf(c, 'g1-2').name);
  const pooled = c.pool(groupOf(c, 'g1-2').name)[0];
  const w = await observeIn(c);
  assert.equal(w.observation.slots[0].instance?.lifecycle, 'Pending:Wait');
  const sent: any[] = [];
  const send = c.autoscaling.send;
  c.autoscaling.send = async (cmd: any) => { sent.push([cmd.constructor.name, cmd.input]); return send(cmd); };
  let r = await actIn(c, w, [
    { kind: 'ProceedHook', slot: 'g1-1', instanceId: pooled.id, hook: 'launch' },
    { kind: 'ProceedHook', slot: 'g1-2', instanceId: started.id, hook: 'warm' },
  ]);
  assert.deepEqual(r.failed.map((f) => f.replace(/ for .*/, '')), ['ProceedHook g1-1: ProceedHook launch', 'ProceedHook g1-2: ProceedHook warm']);
  assert.equal(sent.length, 0, 'refused before any call');
  r = await actIn(c, w, [
    { kind: 'ProceedHook', slot: 'g1-1', instanceId: started.id, hook: 'launch' },
    { kind: 'ProceedHook', slot: 'g1-2', instanceId: pooled.id, hook: 'warm' },
  ]);
  assert.deepEqual(r, { done: 2, failed: [], stopped: false });
  assert.deepEqual(sent.map(([k, i]) => [k, i.AutoScalingGroupName, i.LifecycleHookName, i.InstanceId, i.LifecycleActionResult]), [
    ['CompleteLifecycleActionCommand', groupOf(c, 'g1-1').name, 'bbb-warm-up', started.id, 'CONTINUE'],
    ['CompleteLifecycleActionCommand', groupOf(c, 'g1-2').name, 'bbb-drain', pooled.id, 'CONTINUE'],
  ]);
  assert.deepEqual([started.state, pooled.state], ['Pending', 'Terminated']);
  assert.deepEqual(c.violations, []);
  // An instance in Terminating:Wait never gets a ProceedHook: that one may hold people.
  const d = running();
  d.terminateByHand(groupOf(d, 'g1-1').name);
  const dw = await observeIn(d);
  const waiting = d.waiting(groupOf(d, 'g1-1').name)[0];
  for (const hook of ['launch', 'warm'] as const) {
    const refused = await actIn(d, dw, [{ kind: 'ProceedHook', slot: 'g1-1', instanceId: waiting.id, hook }]);
    assert.match(refused.failed[0], new RegExp(`ProceedHook ${hook} for ${waiting.id} on g1-1, which is not waiting in that hook`));
  }
  assert.ok(!d.calls.includes('CompleteLifecycleActionCommand'), 'refused before any call');
  assert.equal(waiting.state, 'Terminating:Wait');
});

test('act: with less than MARGIN_MS left nothing more starts', async () => {
  const c = running();
  const w = await observeIn(c);
  let left = MARGIN_MS + 1;
  const log: string[] = [];
  const r = await actIn(c, w, [{ kind: 'SetDesired', slot: 'g1-2', desired: 1 }, { kind: 'Cordon', slot: 'g1-1' }], () => { const now = left; left = 10; return now; }, log);
  assert.deepEqual({ done: r.done, stopped: r.stopped }, { done: 1, stopped: true });
  assert.equal(c.servers[0].state, 'enabled');
  assert.match(log.at(-1)!, /^stopped before Cordon g1-1/);
});

test('handler settings: every variable required, SCALER_PARAMS checked against the config shape', () => {
  const full = { ...ENV, SCALER_PARAMS: JSON.stringify(params()) };
  assert.deepEqual(scalerSettings(full).params, params());
  assert.deepEqual(Object.keys(SCALER_ENV).sort(), Object.keys(ENV).sort());
  assert.throws(() => scalerSettings({ ...full, TOPIC_ARN: '' }), /TOPIC_ARN missing/);
  assert.throws(() => scalerSettings({ ...full, SCALER_PARAMS: '{' }), /not JSON/);
  assert.throws(() => scalerSettings({ ...full, SCALER_PARAMS: JSON.stringify({ ...params(), quietMin: '10', generation: 'one', maxHosts: -1, minHostsSchedule: {} }) }),
    /quietMin must be a whole number; minHostsSchedule needs timeZone and windows; generation must look like g1; maxHosts must be a whole number/);
  const maintenance = { timeZone: 'Europe/Berlin', windows: [{ days: ['mon' as const], fromHour: 2, toHour: 5 }], hostMaxAgeHours: 168 };
  assert.deepEqual(scalerSettings({ ...full, SCALER_PARAMS: JSON.stringify(params({ maintenance })) }).params.maintenance, maintenance);
  for (const bad of [null, {}, { ...maintenance, timeZone: 1 }, { ...maintenance, windows: 'nightly' }, { ...maintenance, hostMaxAgeHours: 1.5 }]) {
    assert.throws(() => scalerSettings({ ...full, SCALER_PARAMS: JSON.stringify({ ...params(), maintenance: bad }) }), /maintenance needs timeZone, windows and hostMaxAgeHours/, JSON.stringify(bad));
  }
  // recording.offHost (landing S1-06d): recordingHoldMin, whole minutes from 1.
  assert.equal(scalerSettings({ ...full, SCALER_PARAMS: JSON.stringify(params({ recordingHoldMin: 60 })) }).params.recordingHoldMin, 60);
  for (const bad of [0, 1.5, '60', -1]) {
    assert.throws(() => scalerSettings({ ...full, SCALER_PARAMS: JSON.stringify({ ...params(), recordingHoldMin: bad }) }), /recordingHoldMin must be a whole number of minutes/, JSON.stringify(bad));
  }
});

test('hand-off question (landing S1-06d): mode handed with the keys to the function of the stage; an error or an odd answer becomes an error', async () => {
  const sent: any[] = [];
  const client = (answer: any) => ({ send: async (cmd: any) => { sent.push(cmd.input); return answer; } });
  const enc = (x: unknown) => new TextEncoder().encode(JSON.stringify(x));
  assert.equal(handoffFilesFunction('test'), 'bbb-test-recording-handoff-files');
  assert.deepEqual(await handedOffInvoker(client({ Payload: enc({ handed: ['aaaaaaaa'] }) }), 'f', () => 50_000)(['aaaaaaaa', 'bbbbbbbb']), ['aaaaaaaa']);
  assert.deepEqual([sent[0].FunctionName, sent[0].InvocationType, JSON.parse(new TextDecoder().decode(sent[0].Payload))], ['f', 'RequestResponse', { mode: 'handed', keys: ['aaaaaaaa', 'bbbbbbbb'] }]);
  await assert.rejects(handedOffInvoker(client({ FunctionError: 'Unhandled', Payload: enc({}) }), 'f', () => 50_000)(['aaaaaaaa']), /hand-off files: Unhandled/);
  await assert.rejects(handedOffInvoker(client({ Payload: enc({ handed: [1] }) }), 'f', () => 50_000)(['aaaaaaaa']), /without handed/);
  await assert.rejects(handedOffInvoker(client({ Payload: enc({}) }), 'f', () => 50_000)(['aaaaaaaa']), /without handed/);
  await assert.rejects(handedOffInvoker(client({}), 'f', () => 50_000)(['aaaaaaaa']));
});

test('hand-off question: an answer in time clears the deadline, so its timer never aborts the finished call (mutant W06 of S1-06e-verify)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  const client = { send: async (_: unknown, options?: { abortSignal?: AbortSignal }) => { signal = options?.abortSignal; return { Payload: new TextEncoder().encode(JSON.stringify({ handed: [] })) }; } };
  assert.deepEqual(await handedOffInvoker(client as never, 'f', () => 50_000)(['aaaaaaaa']), []);
  t.mock.timers.tick(HANDOFF_CALL_MS + 1);
  assert.equal(signal?.aborted, false);
});

test('hand-off question (landing S1-06e): a call that never answers is an error after min(10 s, remaining time - 15 s); with less than 1 s for it nothing is asked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  // Never answers and ignores the abort, like a client stuck on an NFS hang behind the function: only the race ends it.
  const hanging = { send: (_cmd: any, options?: { abortSignal?: AbortSignal }) => { signals.push(options!.abortSignal!); return new Promise<never>(() => {}); } };
  const state = (p: Promise<unknown>) => {
    const s = {} as { error?: Error };
    p.catch((e: Error) => { s.error = e; });
    return s;
  };
  const flush = () => new Promise((r) => setImmediate(r));
  for (const [remaining, ms] of [[50_000, HANDOFF_CALL_MS], [25_000, HANDOFF_CALL_MS], [20_000, 5_000], [16_000, HANDOFF_CALL_MIN_MS]] as const) {
    const s = state(handedOffInvoker(hanging, 'f', () => remaining)(['aaaaaaaa']));
    t.mock.timers.tick(ms - 1);
    await flush();
    assert.equal(s.error, undefined, `still waiting just before ${ms} ms (remaining ${remaining})`);
    t.mock.timers.tick(1);
    await flush();
    assert.match(String((s as { error?: Error }).error?.message), new RegExp(`no answer within ${ms} ms`), `remaining ${remaining}`);
    assert.equal(signals.at(-1)!.aborted, true, 'and the call is aborted');
  }
  assert.equal(signals.length, 4);
  await assert.rejects(handedOffInvoker(hanging, 'f', () => 15_999)(['aaaaaaaa']), /not asked, 15999 ms left/);
  assert.equal(signals.length, 4, 'no call with less than HANDOFF_CALL_MIN_MS for it');
  assert.deepEqual([HANDOFF_CALL_MS, HANDOFF_RESERVE_MS, HANDOFF_CALL_MIN_MS], [10_000, 15_000, 1_000]);
});

test('the recordings tag: record keys as they are, anything else left out', () => {
  assert.deepEqual(readSlotTags(new Map([[`${TAG_PREFIX}recordings`, 'aaaaaaa1,bad,bbbbbbb2']])).recordings, ['aaaaaaa1', 'bbbbbbb2']);
  assert.equal(readSlotTags(new Map([[`${TAG_PREFIX}recordings`, 'x']])).recordings, undefined);
  assert.equal(readSlotTags(new Map()).recordings, undefined);
});

test('probe call: the payload goes as JSON; a function error or an odd answer becomes an error', async () => {
  const sent: any[] = [];
  const client = (answer: any) => ({ send: async (cmd: any) => { sent.push(cmd.input); return answer; } });
  const enc = (x: unknown) => new TextEncoder().encode(JSON.stringify(x));
  assert.deepEqual(await probeInvoker(client({ Payload: enc({ status: 200, body: 'b' }) }), 'p')({ url: 'u', method: 'GET' }), { status: 200, body: 'b' });
  assert.deepEqual([sent[0].FunctionName, sent[0].InvocationType, JSON.parse(new TextDecoder().decode(sent[0].Payload))], ['p', 'RequestResponse', { url: 'u', method: 'GET' }]);
  await assert.rejects(probeInvoker(client({ FunctionError: 'Unhandled', Payload: enc({ errorMessage: 'host evil.com is not allowed' }) }), 'p')({ url: 'u', method: 'GET' }), /^Error: probe: host evil.com is not allowed$/);
  await assert.rejects(probeInvoker(client({ FunctionError: 'Unhandled', Payload: new TextEncoder().encode('oops') }), 'p')({ url: 'u', method: 'GET' }), /probe: Unhandled/);
  await assert.rejects(probeInvoker(client({ Payload: enc({ status: '200' }) }), 'p')({ url: 'u', method: 'GET' }), /without status and body/);
});

test('trigger: the schedule or the lifecycle event; a run with a failed step fails after writing its metrics', async () => {
  assert.equal(trigger({}), 'schedule');
  assert.equal(trigger({ 'detail-type': 'EC2 Instance-terminate Lifecycle Action', detail: { AutoScalingGroupName: 'g', EC2InstanceId: 'i-1' } }), 'EC2 Instance-terminate Lifecycle Action g i-1');
  const c = new FakeCloud(SLOTS, () => 0.5);
  c.faults = { probeTimeout: 0, scalelite5xx: 0, throttle: 0, lostAnswer: 0 };
  const sendDesired = c.autoscaling.send;
  c.autoscaling.send = async (cmd: any) => {
    if (cmd.constructor.name === 'SetDesiredCapacityCommand') throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
    return sendDesired(cmd);
  };
  await assert.rejects(runScaler({}, () => 50_000, { env: ENV, params: params({ maxHosts: 2 }) }, c.deps()), /1 step\(s\) failed: SetDesired g1-1: Rate exceeded/);
  assert.equal(c.metrics.length, 1, 'metrics written before the run fails');
  await assert.rejects(runScaler({}, () => 50_000, { env: { ...ENV, BBB_SECRET_ARN: 'arn:missing' }, params: params() }, c.deps()), /not found/);
});

// Faults found by a review of the scaler, owner-order: 2026-11-16.

test('with 8 hosts and slow answers, at most PROBE_PARALLEL × PROBE_HOST_CALLS = 4 probe calls are in flight (reserved concurrency 5)', async () => {
  const slots = Array.from({ length: 8 }, (_, i) => ({ slot: `g1-${i + 1}`, az: i % 2 === 0 ? 'eu-central-1a' : 'eu-central-1b' }));
  const c = new FakeCloud(slots, () => 0.5);
  for (const g of c.groups.values()) g.desired = 1;
  for (let t = 0; t < 8; t++) c.advance();
  let inFlight = 0;
  let most = 0;
  const send = c.lambda.send;
  c.lambda.send = async (cmd: any) => {
    most = Math.max(most, ++inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return await send(cmd);
    } finally {
      inFlight--;
    }
  };
  await runScaler({}, () => 50_000, { env: ENV, params: params({ minHosts: 8, maxHosts: 8 }) }, c.deps());
  assert.equal(PROBE_PARALLEL * PROBE_HOST_CALLS, 4);
  assert.equal(most, 4, `${most} probe calls in flight at once`);
});

test('a failed Cordon of a host in its termination hook does not skip its heartbeat', async () => {
  const c = running();
  c.createMeeting(3, 600, false);
  const g = groupOf(c, 'g1-1');
  c.terminateByHand(g.name);
  const w = await observeIn(c);
  const actions = decide(w.observation, params({ maxHosts: 2 }), c.now);
  assert.deepEqual(actions.filter((a) => 'slot' in a && a.slot === 'g1-1').map((a) => a.kind), ['Cordon', 'HeartbeatHook', 'Tag']);
  c.faults = { probeTimeout: 0, scalelite5xx: 1, throttle: 0, lostAnswer: 0 };
  const log: string[] = [];
  const r = await actIn(c, w, actions, () => 50_000, log);
  assert.match(r.failed[0], /^Cordon g1-1: /);
  assert.ok(c.calls.includes('RecordLifecycleActionHeartbeatCommand'), 'heartbeat sent');
  assert.ok(log.includes('done HeartbeatHook g1-1'));
  assert.ok(log.includes('skipped Tag g1-1: an earlier step of g1-1 failed'), 'its tag waits for the next run');
});

test('a slot name on two groups skips both; the other slots are scaled, the instance waiting in either hook gets its heartbeat', async () => {
  const c = new FakeCloud([...SLOTS, { slot: 'g1-3', az: 'eu-central-1a' }], () => 0.5);
  groupOf(c, 'g1-1').desired = 1;
  groupOf(c, 'g1-3').desired = 1;
  for (let t = 0; t < 8; t++) c.advance();
  const waiting = c.live(groupOf(c, 'g1-1').name)[0];
  c.enterHook(waiting);
  groupOf(c, 'g1-2').tags.set('bbb:slot', 'g1-1');
  const log: string[] = [];
  const w = await observeIn(c, log);
  assert.deepEqual(w.observation.slots.map((s) => s.slot), ['g1-3']);
  assert.deepEqual(w.skippedWaiting, [{ groupName: groupOf(c, 'g1-1').name, instanceId: waiting.id }]);
  assert.ok(log.some((l) => l.startsWith(`bbb:slot=g1-1 is on ${groupOf(c, 'g1-1').name}, `) && l.endsWith('all of them skipped; remove the one that is not the stack\'s')), log.join('\n'));
  const before = waiting.hookDeadline;
  c.now += 30 * MIN;
  const runLog: string[] = [];
  await runScaler({}, () => 50_000, { env: ENV, params: params({ maxHosts: 3 }) }, c.deps((l) => runLog.push(l)));
  assert.ok(waiting.hookDeadline > before, 'the hook got a heartbeat');
  assert.ok(runLog.includes(`done HeartbeatHook ${waiting.id} of the skipped group ${groupOf(c, 'g1-1').name}`));
  assert.ok(runLog.includes('done AddServer g1-3') && runLog.includes('done Enable g1-3'), 'g1-3 is scaled as usual');
  // A heartbeat that fails is a failed step of the run, and the run goes on with the others.
  const lost = { ...w, skippedWaiting: [{ groupName: 'no-such-group', instanceId: 'i-x' }] };
  const r = await actIn(c, lost, [{ kind: 'PutMetrics', metrics: { ScalerHeartbeat: 1, ActiveHosts: 0, CordonedHosts: 0, StartingHosts: 0, ProcessingRecordings: 0, BrokenSlots: 0 } }]);
  assert.deepEqual([r.done, r.failed.length], [1, 1]);
  assert.match(r.failed[0], /^HeartbeatHook i-x of no-such-group: /);
});

test('a host in its hook that does not answer is held with heartbeats; EC2 reporting it stopped releases it', async () => {
  const c = running();
  const g = groupOf(c, 'g1-1');
  c.createMeeting(3, 30, true);
  for (let t = 0; t < 35; t++) {
    c.advance();
    await runScaler({}, () => 50_000, { env: ENV, params: params({ maxHosts: 2 }) }, c.deps());
  }
  assert.equal(c.recordings.length, 1, 'a recording in processing');
  const host = c.live(g.name)[0];
  c.recordings[0].readyAt = c.now + 24 * 60 * MIN; // a long processing
  c.terminateByHand(g.name);
  host.crashed = true; // bbb-web silent: the probe gets no answer from the host
  for (let t = 0; t < 120; t++) {
    c.advance();
    await runScaler({}, () => 50_000, { env: ENV, params: params({ maxHosts: 2 }) }, c.deps());
  }
  assert.equal(host.state, 'Terminating:Wait', 'held two hours without an answer');
  assert.deepEqual(c.violations, []);
  const w = await observeIn(c);
  assert.equal(w.observation.slots[0].ec2Stopped, undefined);
  // EC2 stops it: the recording is lost with the instance, and the hook is released.
  host.ec2State = 'stopped';
  c.recordings = [];
  assert.equal((await observeIn(c)).observation.slots[0].ec2Stopped, true);
  const log: string[] = [];
  c.advance();
  await runScaler({}, () => 50_000, { env: ENV, params: params({ maxHosts: 2 }) }, c.deps((l) => log.push(l)));
  assert.equal(host.state, 'Terminated');
  assert.ok(log.includes('g1-1: BROKEN (offline)'));
});

test('40 long meetings on a draining host: one mail each for 28, the tag fits in 256 characters, no mail twice; a failed tag sends none', async () => {
  const c = running();
  const g = groupOf(c, 'g1-1');
  const ms = Array.from({ length: 40 }, () => c.createMeeting(2, 30 * 60, false)!);
  for (const m of ms) m.startedAt = c.now - 13 * 60 * MIN;
  c.servers[0].state = 'cordoned';
  g.tags.set(`${TAG_PREFIX}drainSince`, String(c.now - 60 * MIN));
  const p = params({ minHosts: 0, maxHosts: 2, reserveSeats: 0 }); // neither minimum nor seats take the host back
  // The tag write fails first: no mail goes out in that run.
  const send = c.autoscaling.send;
  c.autoscaling.send = async (cmd: any) => {
    if (cmd.constructor.name === 'CreateOrUpdateTagsCommand' && cmd.input.Tags.some((t: any) => t.Key.endsWith('notified'))) throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
    return send(cmd);
  };
  await assert.rejects(runScaler({}, () => 50_000, { env: ENV, params: p }, c.deps()), /Tag g1-1: Rate exceeded/);
  assert.equal(c.published.length, 0);
  c.autoscaling.send = send;
  for (let run = 0; run < 3; run++) await runScaler({}, () => 50_000, { env: ENV, params: p }, c.deps());
  assert.equal(c.published.length, 28);
  assert.equal(new Set(c.published.map((x) => x.Message)).size, 28, 'no meeting mailed twice');
  const value = g.tags.get(`${TAG_PREFIX}notified`)!;
  assert.ok(value.length <= 256, `${value.length} characters`);
  assert.equal(value.split(',').length, 28);
});
